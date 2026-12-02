import * as fs from "node:fs";
import { createHash, randomUUID } from "node:crypto";
import { basename, dirname, join, relative, resolve, sep, isAbsolute } from "node:path";
import type { Database, SqlJsStatic } from "sql.js";
import { initializeBranches, validateBranches } from "./branchSchema";
import { ensureDirectory, entry, hashed, inventory, localVolume, plainDirectory, privateDirectory, readPhysical, syncDirectory, verifyCopyEntries, writeAtomic } from "./profileFiles";
import type { ProfileInventory } from "./profileFiles";

export type MigrationPhase = "before-backup" | "backup-verified" | "stage-written" | "stage-verified" |
  "before-switch" | "after-switch" | "first-reopen";
export interface MigrationPaths { databasePath: string; backupPath: string; stagePath: string; markerPath: string }
export interface MigrationOptions {
  mcpConfigPath?: string;
  migrationCheckpoint?: (phase: MigrationPhase, paths: MigrationPaths) => void;
}

type RecoverySnapshot =
  | {status:"verified";directory:string;manifestHash:string;contents:ProfileInventory}
  | {status:"unavailable";reason:string;incompleteDirectory?:string};

export class ProfileRecoveryError extends Error {
  constructor(readonly kind: "future" | "corrupt" | "migration", readonly profilePath: string,
    private readonly configPath: string, message: string, readonly backupPath?: string,
    private readonly recoverSnapshot?: (destination:string)=>RecoverySnapshot) {
    super(message);
    this.name = "ProfileRecoveryError";
  }

  exportTo(newDirectory: string): void {
    const destination = resolve(newDirectory);
    const fromProfile = relative(dirname(this.profilePath), destination);
    if (!fromProfile || (!isAbsolute(fromProfile) && fromProfile !== ".." && !fromProfile.startsWith(".." + sep))) {
      throw Error("Choose a new directory outside the active profile");
    }
    privateDirectory(destination);
    const captured = inventory(this.profilePath, this.configPath, destination,false,"recovery");
    verifyCopyEntries(destination, captured);
    const configCopy = captured.externalConfig ?? join(destination, relative(dirname(this.profilePath), this.configPath));
    equal(inventory(join(destination, basename(this.profilePath)), configCopy,undefined,!!captured.externalConfig,"recovery"), captured, "Recovery export verification failed");
    const note = join(destination, "recovery-inventory-" + randomUUID() + ".json");
    const saveInventory = (legacySnapshot?: RecoverySnapshot) =>
      writeAtomic(note, JSON.stringify({ format: 1, ...captured, legacySnapshot }, null, 2));
    if (!this.recoverSnapshot) {
      saveInventory();
      return;
    }
    // Publish the companion receipt while there is still room for it.
    saveInventory({status:"unavailable",reason:"The optional legacy snapshot was not recorded."});
    const legacySnapshot = this.recoverSnapshot(destination);
    try { saveInventory(legacySnapshot); }
    catch (error) {
      // A full destination can prevent replacing the already published receipt.
      if (legacySnapshot.status === "verified") throw error;
    }
  }
}

interface Marker {
  format: 1;
  id: string;
  phase: "backup" | "stage" | "complete";
  manifestHash: string;
  originalHash: string;
  stagedHash?: string;
}
interface TableDigest { name: string; rows: number; hash: string }
interface Manifest {
  format: 1;
  schema: 1;
  config: { local?: string; external?: string };
  contents: ProfileInventory;
  tables: TableDigest[];
}

const tables = [
  ["meta", "key", "key,value"],
  ["connections", "id", "id,name,url,protocol,auth,models_json,created_at"],
  ["conversations", "id", "id,connection_id,model_id,title,created_at,updated_at"],
  ["messages", "conversation_id,position", "conversation_id,position,role,json"],
  ["facts", "id", "id,text,source,created_at"],
  ["skills", "name", "name,enabled,config_json"],
];

function validateBaseSchema(db: Database): void {
  for (const [name, , columns] of tables) {
    if (db.exec("SELECT type FROM sqlite_master WHERE name='" + name + "'")[0]?.values[0]?.[0] !== "table") {
      throw Error("Missing legacy table " + name);
    }
    const physical = db.exec("PRAGMA table_info(" + name + ")")[0]?.values.map(row => row[1]);
    if (!columns.split(",").every(field => physical?.includes(field))) throw Error("Incomplete legacy table " + name);
  }
}

function legacyTables(db: Database): TableDigest[] {
  validateBaseSchema(db);
  return tables.map(([name, order]) => {
    const where = name === "meta" ? " WHERE key <> 'schema_version'" : "";
    const statement = db.prepare("SELECT * FROM " + name + where + " ORDER BY " + order);
    const hash = createHash("sha256");
    let rows = 0;
    try {
      while (statement.step()) {
        hash.update(JSON.stringify(statement.get()) + "\n");
        rows++;
      }
    } finally { statement.free(); }
    return { name, rows, hash: hash.digest("hex") };
  });
}

function openBytes(SQL: SqlJsStatic, bytes: Uint8Array): Database {
  if (bytes.length < 100 || Buffer.from(bytes.subarray(0, 16)).toString("ascii") !== "SQLite format 3\0") {
    throw Error("The file does not contain an intact SQLite header");
  }
  const db = new SQL.Database(bytes);
  try {
    if (db.exec("PRAGMA integrity_check")[0]?.values[0]?.[0] !== "ok") throw Error("SQLite integrity check failed");
    return db;
  } catch (error) { db.close(); throw error; }
}

function version(db: Database): number {
  const rows = db.exec("SELECT value FROM meta WHERE key='schema_version'")[0]?.values;
  const raw = rows?.[0]?.[0];
  if (rows?.length !== 1 || typeof raw !== "string" || !/^[1-9]\d*$/.test(raw)) throw Error("Invalid profile schema version");
  return Number(raw);
}

function equal(actual: unknown, expected: unknown, message: string): void {
  if (JSON.stringify(actual) !== JSON.stringify(expected)) throw Error(message);
}

function readMarker(path: string): Marker | undefined {
  if (!entry(path)) return;
  const item: Marker = JSON.parse(readPhysical(path).toString("utf8"));
  if (item.format !== 1 || !/^[0-9a-f-]{36}$/.test(item.id) || !["backup", "stage", "complete"].includes(item.phase) ||
      !/^[0-9a-f]{64}$/.test(item.manifestHash) || !/^[0-9a-f]{64}$/.test(item.originalHash) ||
      (item.phase !== "backup" && !/^[0-9a-f]{64}$/.test(item.stagedHash ?? ""))) throw Error("Invalid migration marker");
  return item;
}

function buildStage(SQL: SqlJsStatic, raw: Uint8Array, tablesBefore: TableDigest[], marker: Marker): Uint8Array {
  const db = openBytes(SQL, raw);
  try {
    if (version(db) !== 1) throw Error("Expected a v1 migration source");
    db.run("BEGIN IMMEDIATE");
    try {
      initializeBranches(db);
      db.run("CREATE TABLE profile_migration_origin (id TEXT PRIMARY KEY, manifest_hash TEXT NOT NULL)");
      db.run("INSERT INTO profile_migration_origin(id,manifest_hash) VALUES(?,?)", [marker.id,marker.manifestHash]);
      db.run("UPDATE meta SET value='2' WHERE key='schema_version'");
      const sizes = db.exec("SELECT (SELECT COUNT(*) FROM branch_heads)=(SELECT COUNT(*) FROM conversations), " +
        "(SELECT COUNT(*) FROM session_messages)=(SELECT COUNT(*) FROM messages), " +
        "(SELECT COUNT(*) FROM branch_messages)=(SELECT COUNT(*) FROM messages), " +
        "(SELECT COUNT(*) FROM branch_tasks)=0, (SELECT COUNT(*) FROM branch_runs)=0")[0]?.values[0];
      equal(sizes, [1, 1, 1, 1, 1], "Unexpected rows in staged branch or ownership tables");
      equal(legacyTables(db), tablesBefore, "Legacy profile rows changed in staging");
      validateBranches(db);
      db.run("COMMIT");
    } catch (error) { db.run("ROLLBACK"); throw error; }
    return db.export();
  } finally { db.close(); }
}

// Validate backup bytes and legacy row content independently of the active
// connection. An archived external config is a reference only, even if the
// directory layout has changed since the snapshot was taken.
function verifiedBackup(SQL: SqlJsStatic, databasePath: string, marker: Marker, expectedConfig?: string) {
  const root = dirname(databasePath);
  const attempt = join(databasePath + ".migration-v2",marker.id);
  const profile = join(attempt,"profile");
  const backupDb = join(profile,basename(databasePath));
  const raw = readPhysical(join(attempt,"manifest.json"));
  if (hashed(raw) !== marker.manifestHash) throw Error("Backup manifest checksum failed");
  const manifest: Manifest = JSON.parse(raw.toString("utf8"));
  if (manifest.format !== 1 || manifest.schema !== 1 || hashed(JSON.stringify(manifest.contents)) !== marker.originalHash) {
    throw Error("Unexpected backup inventory");
  }
  const {external,local} = manifest.config;
  if (external !== undefined) {
    if (typeof external !== "string" || !isAbsolute(external) || external !== manifest.contents.externalConfig || local !== undefined) {
      throw Error("Invalid external configuration reference");
    }
  } else if (!local || isAbsolute(local) || local.split(/[\\/]/).some(part => !part || part === ".." || part === ".") || manifest.contents.externalConfig !== undefined) {
    throw Error("Invalid local configuration reference");
  }
  const config = external ?? join(profile,local!);
  if (expectedConfig && relative(expectedConfig,external ?? join(root,local!)) !== "") throw Error("Configured MCP path changed during migration");
  equal(inventory(backupDb,config,undefined,!!external),manifest.contents,"Backup files differ from their recorded checksums");
  verifyCopyEntries(profile,manifest.contents);
  const reopened = openBytes(SQL,readPhysical(backupDb));
  try {
    if (version(reopened) !== 1) throw Error("Backup must open as v1");
    equal(legacyTables(reopened),manifest.tables,"Backup rows differ from the original");
    const sessions = reopened.exec("SELECT id FROM conversations")[0]?.values.map(row=>String(row[0])) ?? [];
    return {profile,backupDb,config,manifest,sessions,manifestHash:marker.manifestHash,origin:marker.id};
  } finally { reopened.close(); }
}

function recoverCompletedBackup(SQL: SqlJsStatic, databasePath: string, marker: Marker, destination: string): RecoverySnapshot {
  let source: ReturnType<typeof verifiedBackup>;
  try { source = verifiedBackup(SQL,databasePath,marker); }
  catch (error) {
    return {status:"unavailable",reason:error instanceof Error ? error.message : "Snapshot verification failed."};
  }
  const directory = "legacy-v1-" + randomUUID();
  const stagedDirectory = "incomplete-" + directory;
  const target = join(destination,stagedDirectory);
  let created = false;
  try {
    fs.mkdirSync(target,{mode:0o700});
    created = true;
    const external = source.manifest.config.external;
    const copied = inventory(source.backupDb,source.config,target,!!external);
    equal(copied,source.manifest.contents,"The protected snapshot changed during recovery export");
    verifyCopyEntries(target,copied);
    const configCopy = external ?? join(target,source.manifest.config.local!);
    equal(inventory(join(target,basename(databasePath)),configCopy,undefined,!!external),copied,"The copied snapshot failed verification");
    fs.renameSync(target,join(destination,directory));
    return {status:"verified",directory,manifestHash:source.manifestHash,contents:copied};
  } catch (error) {
    return {status:"unavailable",reason:error instanceof Error ? error.message : "Snapshot copy failed.",
      ...(created ? {incompleteDirectory:stagedDirectory} : {})};
  }
}

export function matchedRollbackSource(SQL: SqlJsStatic, databasePath: string, config: string, pending?: Uint8Array) {
  const marker = readMarker(join(databasePath + ".migration-v2","state.json"));
  if (!marker || marker.phase !== "complete") throw Error("A completed v1 migration snapshot is unavailable for this profile.");
  const liveBytes = readPhysical(databasePath);
  const live = openBytes(SQL,liveBytes);
  try {
    if (version(live) !== 2) throw Error("Rollback export requires an active v2 profile.");
    validateBaseSchema(live);
    validateBranches(live);
    const bound = !!live.exec("SELECT 1 FROM sqlite_master WHERE type='table' AND name='profile_migration_origin'")[0];
    if (bound) {
      equal(live.exec("SELECT id,manifest_hash FROM profile_migration_origin")[0]?.values,[[marker.id,marker.manifestHash]],
        "The protected v1 snapshot does not match this active profile.");
    } else if (hashed(liveBytes) !== marker.stagedHash || (pending && hashed(pending) !== marker.stagedHash)) {
      throw Error("This earlier v2 profile changed before snapshot identity was recorded. Preserve the current profile and verify the original v1 backup manually.");
    }
    const source = verifiedBackup(SQL,databasePath,marker);
    if (!bound) {
      const companions = (contents: ProfileInventory) => ({...contents,files:contents.files.filter(file=>file.name!==basename(databasePath))});
      equal(companions(inventory(databasePath,config)),companions(source.manifest.contents),
        "The earlier v2 companion files changed before snapshot identity was recorded. Preserve both copies for manual recovery.");
    }
    return {...source,bound};
  } finally { live.close(); }
}

function openStage(SQL: SqlJsStatic, bytes: Uint8Array, expected: string, manifest: Manifest): Database {
  if (hashed(bytes) !== expected) throw Error("The v2 candidate checksum changed");
  const db = openBytes(SQL, bytes);
  try {
    if (version(db) !== 2) throw Error("Expected a v2 candidate");
    equal(legacyTables(db), manifest.tables, "Reopened candidate differs from original legacy rows");
    validateBranches(db);
    return db;
  } catch (error) { db.close(); throw error; }
}

export function openProfile(SQL: SqlJsStatic, dbPath: string, baseSchema: string, options: MigrationOptions): Database {
  const databasePath = resolve(dbPath);
  const root = dirname(databasePath);
  const config = resolve(options.mcpConfigPath ?? join(root, "mcp.config.json"));
  const recovery = databasePath + ".migration-v2";
  const markerPath = join(recovery, "state.json");
  let source: Database | undefined;
  let backupPath: string | undefined;
  let kind: ProfileRecoveryError["kind"] = "corrupt";
  try {
    // Only a missing file denotes a new profile. A zero-byte or unreadable file
    // can still be the user's sole recoverable copy.
    localVolume(root);
    ensureDirectory(root);
    if (entry(recovery)) plainDirectory(recovery);
    const previous = readMarker(markerPath);
    if (!entry(databasePath) && !previous) {
      const fresh = new SQL.Database();
      try {
        fresh.exec(baseSchema);
        fresh.run("INSERT INTO meta(key,value) VALUES('schema_version','2')");
        fresh.run("INSERT INTO skills(name,enabled,config_json) VALUES('settings',1,?)",[JSON.stringify({chatTimeoutMs:0})]);
        initializeBranches(fresh);
        validateBranches(fresh);
        writeAtomic(databasePath, fresh.export());
        return fresh;
      } catch (error) { fresh.close(); throw error; }
    }
    if (entry(databasePath)) source = openBytes(SQL, readPhysical(databasePath));
    const activeVersion = source && version(source);
    if (activeVersion && activeVersion > 2) {
      throw new ProfileRecoveryError("future", databasePath, config, "This profile needs a newer Browser Chat. Export a recovery copy or open it with the matching version.");
    }
    if (activeVersion === 2 && source && (!previous || previous.phase === "complete")) {
      validateBaseSchema(source);
      validateBranches(source);
      const result = source;
      source = undefined;
      return result;
    }

    kind = "migration";
    // A completed migration followed by an explicitly restored old profile
    // starts a separate snapshot. Earlier snapshots remain available.
    const pending = previous && previous.phase !== "complete" ? previous : undefined;
    if (!source && previous?.phase === "complete") {
      throw new ProfileRecoveryError("migration",databasePath,config,
        "Browser Chat could not open this profile safely. Missing active profile after a completed migration.",
        join(recovery,previous.id,"profile"),destination=>recoverCompletedBackup(SQL,databasePath,previous,destination));
    }
    if (!source && !pending) throw Error("The active profile is missing.");
    const id = pending?.id ?? randomUUID();
    const attempt = join(recovery, id);
    backupPath = join(attempt, "profile");
    const backupDb = join(backupPath, basename(databasePath));
    const stagePath = join(attempt, "candidate.sqlite");
    const paths = { databasePath, backupPath, stagePath, markerPath };
    const checkpoint = (phase: MigrationPhase) => options.migrationCheckpoint?.(phase, paths);
    const manifestPath = join(attempt, "manifest.json");
    const saveMarker = (marker: Marker) => writeAtomic(markerPath, JSON.stringify(marker));
    let marker: Marker;
    if (pending) {
      marker = pending;
    } else {
      if (!source || activeVersion !== 1) throw Error("Expected a recognized v1 profile");
      const originalTables = legacyTables(source);
      checkpoint("before-backup");
      if (!entry(recovery)) privateDirectory(recovery);
      privateDirectory(attempt);
      fs.mkdirSync(backupPath, { mode: 0o700 });
      const contents = inventory(databasePath, config, backupPath);
      const manifest: Manifest = { format: 1, schema: 1, contents, tables: originalTables,
        config: contents.externalConfig ? { external: config } : { local: relative(root, config) } };
      const manifestBytes = JSON.stringify(manifest, null, 2);
      writeAtomic(manifestPath, manifestBytes);
      marker = { format: 1, id, phase: "backup", manifestHash: hashed(manifestBytes), originalHash: hashed(JSON.stringify(contents)) };
    }

    // Verify the snapshot independently using its actual bytes and a fresh
    // SQLite instance. Untrusted path strings in a manifest never select an
    // external file to read, write or restore.
    const verifyBackup = () => verifiedBackup(SQL,databasePath,marker,config).manifest;
    let manifest: Manifest;
    try { manifest = verifyBackup(); }
    catch (error) {
      if (!pending || activeVersion !== 1 || hashed(JSON.stringify(inventory(databasePath, config))) !== marker.originalHash) throw error;
      // The intact original independently matches the durable marker. Preserve
      // the suspect attempt and make a new protected snapshot from that source.
      // A crash after moving this marker also selects the intact v1 on restart.
      const archived = join(recovery, "superseded-" + id + "-" + randomUUID() + ".json");
      fs.renameSync(markerPath, archived);
      syncDirectory(recovery);
      source?.close();
      source = undefined;
      return openProfile(SQL, databasePath, baseSchema, options);
    }
    if (!pending) saveMarker(marker);
    checkpoint("backup-verified");

    if (activeVersion === 2) {
      if (marker.phase !== "stage" || !marker.stagedHash) throw Error("Unexpected v2 profile during recovery");
      const active = openStage(SQL, readPhysical(databasePath), marker.stagedHash, manifest);
      try { saveMarker({ ...marker, phase: "complete" }); return active; }
      catch (error) { active.close(); throw error; }
    }
    // An absent active file during an interrupted switch can be restored only
    // from the already verified v1 backup. An unexpected existing file is
    // never replaced on this path.
    if (!source) writeAtomic(databasePath, readPhysical(backupDb));
    equal(inventory(databasePath, config), manifest.contents, "Live v1 profile differs from the verified snapshot");
    const candidate = buildStage(SQL, readPhysical(backupDb), manifest.tables, marker);
    const stagedHash = hashed(candidate);
    writeAtomic(stagePath, candidate);
    checkpoint("stage-written");
    openStage(SQL, readPhysical(stagePath), stagedHash, manifest).close();
    checkpoint("stage-verified");
    marker = { ...marker, phase: "stage", stagedHash };
    saveMarker(marker);
    checkpoint("before-switch");
    verifyBackup();
    equal(inventory(databasePath, config), manifest.contents, "The active profile changed before switching");
    // Recheck the candidate after recording intent, immediately before the
    // same-volume rename. The active file always selects one complete image.
    if (hashed(readPhysical(stagePath)) !== stagedHash) throw Error("Staged bytes changed before switch");
    fs.renameSync(stagePath, databasePath);
    syncDirectory(root);
    syncDirectory(attempt);
    checkpoint("after-switch");
    checkpoint("first-reopen");
    let active: Database;
    try { active = openStage(SQL, readPhysical(databasePath), stagedHash, manifest); }
    catch (error) {
      // The sole writer has just installed this candidate and has accepted no
      // new work. Preserve the failed candidate and restore the verified v1
      // image. On an unrelated later open, an unknown corrupt file is retained.
      verifyBackup();
      writeAtomic(join(attempt, "failed-candidate-" + randomUUID() + ".sqlite"), readPhysical(databasePath));
      writeAtomic(databasePath, readPhysical(backupDb));
      saveMarker({ format: 1, id, phase: "backup", manifestHash: marker.manifestHash, originalHash: marker.originalHash });
      throw error;
    }
    try { saveMarker({ ...marker, phase: "complete" }); return active; }
    catch (error) { active.close(); throw error; }
  } catch (error) {
    if (error instanceof ProfileRecoveryError) throw error;
    throw new ProfileRecoveryError(kind, databasePath, config,
      "Browser Chat could not open this profile safely. " + (error instanceof Error ? error.message : "Profile verification failed."), backupPath);
  } finally { source?.close(); }
}
