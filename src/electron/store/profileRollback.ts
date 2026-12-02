import { mkdirSync, realpathSync, renameSync, unlinkSync } from "node:fs";
import { basename, dirname, isAbsolute, join, relative, resolve, sep } from "node:path";
import initSqlJs, { type Database, type SqlJsStatic } from "sql.js";
import type { AppDb } from "./db";
import type { ChatMessage } from "../ipc";
import { matchedRollbackSource } from "./profileMigration";
import { entry, hashed, inventory, plainDirectory, privateDirectory, readPhysical, syncDirectory, verifyCopyEntries, writeAtomic,
  type ProfileInventory, type WorkObject } from "./profileFiles";
import { archivedWorkTasks } from "./work";
import { archivedPreparations } from "./workPreparation";
import { archivePolicy } from "./preparationPolicy";
import { archivedAnswers } from "./workAnswer";
import { archivedCheckpoints } from "./workCheckpoint";
import { defaultBranchId, validateBranches } from "./branchSchema";
import type { RunActivity } from "../runTypes";

function match(actual: unknown, expected: unknown, message: string): void {
  if (JSON.stringify(actual) !== JSON.stringify(expected)) throw Error(message);
}

function located(db: AppDb, dbPath: string): string {
  const path = resolve(dbPath);
  if (!db.ownsFile(path)) throw Error("The selected database is not the active profile.");
  return path;
}

function sqlRuntime() {
  return initSqlJs({locateFile:()=>require.resolve("sql.js/dist/sql-wasm.wasm")});
}

function paired(SQL: SqlJsStatic, db: AppDb, database: string, config: string, pending: Uint8Array | undefined) {
  const source = matchedRollbackSource(SQL,database,config,pending);
  const bound = !!db.get("SELECT 1 FROM sqlite_master WHERE type='table' AND name='profile_migration_origin'");
  if (bound !== source.bound) throw Error("The loaded and physical profiles have different migration identities.");
  if (bound) {
    match(db.all("SELECT id,manifest_hash FROM profile_migration_origin"),[{id:source.origin,manifest_hash:source.manifestHash}],
      "The loaded profile does not match the protected snapshot.");
  }
  return source;
}

export async function rollbackAvailability(db: AppDb, dbPath: string, configPath: string): Promise<{available:boolean;reason?:string}> {
  try {
    const SQL = await sqlRuntime();
    paired(SQL,db,located(db,dbPath),resolve(configPath),db.pendingSnapshot());
    return {available:true};
  } catch (error) {
    return {available:false,reason:error instanceof Error ? error.message : "The v1 snapshot could not be verified."};
  }
}

function destinationFor(source: string, target: string): string {
  const absolute = resolve(target);
  const parent = dirname(absolute);
  plainDirectory(parent);
  const destination = join(realpathSync.native(parent),basename(absolute));
  const within = relative(realpathSync.native(dirname(source)),destination);
  if (!within || (!isAbsolute(within) && within !== ".." && !within.startsWith(".." + sep))) {
    throw Error("Choose a new export directory outside the active profile.");
  }
  if (entry(destination)) throw Error("Choose a new export directory. That destination already exists.");
  return destination;
}

function copyProfile(sourceDb: string, config: string, target: string, external: boolean, expected?: ProfileInventory, pending?: Uint8Array,
  work: readonly WorkObject[] = []) {
  mkdirSync(target,{mode:0o700});
  const physical = inventory(sourceDb,config,target,external,work);
  if (expected) match(physical,expected,"The verified v1 snapshot changed during export.");
  const targetDb = join(target,basename(sourceDb));
  // The on-disk image stays untouched. If the current app has accepted newer
  // edits, install its committed in-memory image only in the destination copy.
  const copied = pending ? {...physical,files:physical.files.map(file=>file.name === basename(sourceDb)
    ? {...file,size:pending.byteLength,sha256:hashed(pending)} : file)} : physical;
  if (pending) writeAtomic(targetDb,pending);
  const targetConfig = copied.externalConfig ?? join(target,relative(dirname(sourceDb),config));
  match(inventory(targetDb,targetConfig,undefined,!!copied.externalConfig,work),copied,"Exported profile checksum failed.");
  verifyCopyEntries(target,copied);
  match(inventory(sourceDb,config,undefined,external,work),physical,"Source profile changed during export.");
  return {database:targetDb,contents:copied};
}

function rows<T>(db: Database, query: string,params?:unknown[]): T[] {
  const result = db.exec(query,params)[0];
  return result?.values.map(values=>Object.fromEntries(result.columns.map((key,i)=>[key,values[i]])) as T) ?? [];
}
type Origin = "pre-upgrade" | "post-upgrade";
interface PortableMessage { id: string; position: number; origin: Origin; message: ChatMessage }
interface Branch { partialReplies?:import("../branchTypes").PartialReply[]; id: string; parentId: string|null; forkMessageId: string|null; revision: number; createdAt: string; messages: PortableMessage[] }
interface Session { id: string; title: string; connectionId: string; modelId: string; createdAt: string; updatedAt: string; workspace: "chat"|"work"; origin: Origin; branches: Branch[] }
interface Unresolved {kind:string;name?:string;path?:string;profile?:"legacy"|"current";sessionId?:string;branchId?:string;runId?:string;effectKey?:string;taskId?:string}

function portableHistory(db: Database, originalSessions: string[]): Session[] {
  const old = new Set(originalSessions);
  const sessions = rows<Omit<Session,"branches"|"origin">>(db,"SELECT id,title,connection_id AS connectionId,model_id AS modelId," +
    "CASE WHEN EXISTS (SELECT 1 FROM branch_tasks t WHERE t.session_id=conversations.id AND t.controller_id='work:v1') THEN 'work' ELSE 'chat' END AS workspace,"+
    "created_at AS createdAt,updated_at AS updatedAt FROM conversations ORDER BY created_at,id")
    .map((s):Session => ({...s,origin:old.has(s.id)?"pre-upgrade":"post-upgrade",branches:[]}));
  const bySession = new Map(sessions.map(s=>[s.id,s]));
  const byBranch = new Map<string,Branch>();
  for (const {session,...head} of rows<Omit<Branch,"messages">&{session:string}>(db,"SELECT session_id AS session,id,parent_id AS parentId,"+
    "fork_message_id AS forkMessageId,revision,created_at AS createdAt FROM branch_heads ORDER BY session_id,parent_id IS NOT NULL,created_at,id")) {
    const branch = {...head,messages:[]};
    bySession.get(session)!.branches.push(branch);
    byBranch.set(head.id,branch);
  }
  for (const r of rows<{branch:string;id:string;position:number;json:string;imported:number}>(db,"SELECT t.branch_id AS branch," +
    "t.message_id AS id,t.position,t.json,m.legacy_position IS NOT NULL AS imported FROM branch_transcript t " +
    "JOIN session_messages m ON m.id=t.message_id ORDER BY t.branch_id,t.position")) {
    byBranch.get(r.branch)!.messages.push({id:r.id,position:r.position,origin:r.imported?"pre-upgrade":"post-upgrade",message:JSON.parse(r.json)});
  }
  if(db.exec("SELECT 1 FROM sqlite_master WHERE name='chat_partial_replies'")[0]){
    for(const {branch,...partial} of rows<import("../branchTypes").PartialReply&{branch:string}>(db,
      "SELECT r.branch_id AS branch,p.run_id AS runId,r.user_message_id AS afterMessageId,p.text,p.reason FROM chat_partial_replies p JOIN branch_runs r ON r.id=p.run_id ORDER BY r.rowid")){
      const target=byBranch.get(branch);
      if(target)(target.partialReplies??=[]).push(partial);
    }
  }
  return sessions;
}

function portableArtifacts(db: Database, current: ProfileInventory, legacy: ProfileInventory, sessions: Session[]) {
  const ids = new Set(sessions.map(s=>s.id));
  const originalFiles = new Map(legacy.files.map(file=>[file.name,file.sha256]));
  const owners = new Map(rows<{name:string;sessionId:string;branchId:string|null}>(db,
    "SELECT substr(f.key,length('chat-access:v1:file:')+1) AS name,f.value AS sessionId,b.value AS branchId "+
    "FROM meta f LEFT JOIN meta b ON b.key='chat-access:v2:file-branch:'||substr(f.key,length('chat-access:v1:file:')+1) "+
    "WHERE f.key GLOB 'chat-access:v1:file:*'")
    .map(({name,sessionId,branchId})=>[name,{sessionId,branchId:branchId??(ids.has(sessionId)?defaultBranchId(sessionId):undefined)}]));
  const unresolved: Unresolved[] = [];
  const artifacts = current.files.filter(file=>file.name.startsWith("scratch"+sep)).map(file=>{
    const name = file.name.slice("scratch".length+1).split(sep).join("/");
    const owner = owners.get(name);
    owners.delete(name);
    const scope = owner === undefined ? "unassigned" : ids.has(owner.sessionId) ? "session" : "retired";
    const path = "current-v2/scratch/"+name;
    if (scope !== "session") unresolved.push({kind:scope+"-file",name,path,...owner});
    const before = originalFiles.get(file.name);
    return {name,path,scope,...owner,size:file.size,sha256:file.sha256,
      changeSinceSnapshot:before === undefined ? "added" : before === file.sha256 ? "unchanged" : "modified"};
  });
  for (const [name,owner] of owners) unresolved.push({kind:"missing-file",name,...owner});
  if (current.externalConfig) unresolved.push({kind:"external-config-reference",profile:"current",path:current.externalConfig});
  if (legacy.externalConfig) unresolved.push({kind:"external-config-reference",profile:"legacy",path:legacy.externalConfig});
  for (const row of rows<{value:string}>(db,"SELECT value FROM meta WHERE key GLOB 'run-ledger:v1:*' ORDER BY key")) {
    const run: RunActivity & {sessionId:string} = JSON.parse(row.value);
    if (["queued","claimed","running"].includes(run.state)) throw Error("Finish or stop active runs before exporting rollback copies.");
    const owner = {sessionId:run.sessionId,branchId:run.branchId,runId:run.runId};
    if (run.state === "interrupted") unresolved.push({kind:"interrupted-run",...owner});
    for (const effect of run.effects) if (effect.state === "unknown" && !effect.reconciliation) {
      unresolved.push({kind:"unverified-effect",...owner,effectKey:effect.key});
    }
  }
  for (const task of rows<{sessionId:string;branchId:string;taskId:string}>(db,
    "SELECT session_id AS sessionId,branch_id AS branchId,id AS taskId FROM branch_tasks WHERE status NOT IN ('completed','failed','cancelled','canceled') ORDER BY id")) {
    unresolved.push({kind:"unfinished-task",...task});
  }
  return {format:1,artifacts,unresolved};
}

export interface RollbackExport {
  directory:string;
  legacyProfile:string;
  currentProfile:string;
  handoffPath:string;
}

function portableInventory(contents: ProfileInventory, database: string, config: string) {
  const portable = (name:string) => name.split(sep).join("/");
  return {database:basename(database),configuration:contents.externalConfig ? {external:contents.externalConfig} : {local:portable(relative(dirname(database),config))},
    files:contents.files.map(file=>({...file,name:portable(file.name)})),directories:contents.directories.map(portable)};
}

function plainLine(value: string): string {
  return value.replace(/[\r\n\t]+/g," ").replace(/([\\[\]_*<>#|~])/g,"\\$1").replaceAll(String.fromCharCode(96),"'").slice(0,180);
}

export async function exportRollback(db: AppDb, dbPath: string, configPath: string, newDirectory: string): Promise<RollbackExport> {
  const database = located(db,dbPath), config = resolve(configPath);
  const directory = destinationFor(database,newDirectory);
  const SQL = await sqlRuntime();
  if (db.get("SELECT 1 FROM branch_runs WHERE status='running' LIMIT 1") ||
      (db.get("SELECT 1 FROM sqlite_master WHERE type='table' AND name='work_preparation_jobs'") &&
       db.get("SELECT 1 FROM work_preparation_jobs WHERE state IN ('queued','running') LIMIT 1")) ||
      db.get("SELECT 1 FROM meta WHERE key GLOB 'run-ledger:v1:*' AND json_extract(value,'$.state') IN ('queued','claimed','running') LIMIT 1")) {
    throw Error("Finish or stop active runs before exporting rollback copies.");
  }
  const pending = db.pendingSnapshot();
  const backup = paired(SQL,db,database,config,pending);
  const legacyProfile = join(directory,"legacy-v1"), currentProfile = join(directory,"current-v2");
  const handoffPath = join(directory,"handoff.md");
  // Reserve the requested directory exclusively. Never remove someone else's
  // files after failure. The incomplete marker also survives a process exit.
  privateDirectory(directory);
  const incomplete = join(directory,"INCOMPLETE.txt");
  writeAtomic(incomplete,"This rollback export has not completed verification.\n");
  let published = false;
  try {
    const legacy = copyProfile(backup.backupDb,backup.config,legacyProfile,!!backup.manifest.config.external,backup.manifest.contents);
    const refs = db.get("SELECT 1 FROM sqlite_master WHERE type='table' AND name='work_revisions'") ?
      db.all<WorkObject>("SELECT DISTINCT sha256,size FROM work_revisions ORDER BY sha256,size") : [];
    const current = copyProfile(database,config,currentProfile,false,undefined,pending,refs);
    const copy = new SQL.Database(readPhysical(current.database));
    const portable: {name:string;sha256:string;size:number}[] = [];
    const write = (name:string,value:string) => {
      const bytes = Buffer.from(value,"utf8");
      writeAtomic(join(directory,name),bytes);
      const digest = hashed(bytes);
      if (hashed(readPhysical(join(directory,name))) !== digest) throw Error("Portable export checksum failed.");
      portable.push({name,sha256:digest,size:bytes.length});
    };
    try {
      match(copy.exec("PRAGMA integrity_check")[0]?.values,[["ok"]],"The current profile copy failed its integrity check.");
      validateBranches(copy);
      const copiedRefs=copy.exec("SELECT 1 FROM sqlite_master WHERE type='table' AND name='work_revisions'")[0] ?
        rows<WorkObject>(copy,"SELECT DISTINCT sha256,size FROM work_revisions ORDER BY sha256,size") : [];
      match(copiedRefs,refs,"Archived source revisions differ from the captured Work records.");
      const work=archivedWorkTasks(copy);
      const preparations=archivedPreparations(copy);
      if (preparations.some(view=>view.state==="queued" || view.state==="running")) throw Error("Finish or stop local preparation before exporting rollback copies.");
      let answerNumber=0;
      if (work.length) write("work.json",JSON.stringify({format:1,tasks:work.map(task=>{
        const previous=preparations.filter(view=>view.taskId===task.id);
        const answers=archivedAnswers(copy,task.id,task.source.revisionId).map(({markdown,...meta})=>{
          const markdownPath="work-answer-"+(++answerNumber)+"-v"+meta.sequence+".md";
          write(markdownPath,markdown);
          return {...meta,markdownPath,source:{...meta.source,path:"current-v2/work-content/"+meta.source.sha256}};
        });
        const named=copy.exec("SELECT 1 FROM sqlite_master WHERE type='table' AND name='work_revision_names'")[0];
        const revisions=rows<{revisionId:string;sha256:string;size:number;name:string;mimeType:string}>(copy,
          "SELECT r.id AS revisionId,r.sha256,r.size,"+(named?"coalesce(n.name,s.name) AS name,coalesce(n.mime_type,s.mime_type) AS mimeType":"s.name,s.mime_type AS mimeType")+
          " FROM work_sources s JOIN work_revisions r ON r.source_id=s.id "+(named?"LEFT JOIN work_revision_names n ON n.revision_id=r.id ":"")+
          "WHERE s.task_id=? ORDER BY r.rowid",[task.id]);
        return {...task,preparation:previous.slice().reverse().find(view=>view.revisionId===task.source.revisionId),preparations:previous,
          preparationPolicy:archivePolicy(copy,task.id,task.source.revisionId),answers,...archivedCheckpoints(copy,task.id),
          revisions:revisions.map(source=>{
            const folder=rows<{value:string}>(copy,"SELECT value FROM meta WHERE key=?",["work-folder:v1:"+source.revisionId])[0];
            return {...source,...(folder?{folder:JSON.parse(folder.value)}:{}),path:"current-v2/work-content/"+source.sha256,preparationPolicy:archivePolicy(copy,task.id,source.revisionId)};
          }),
          source:{...task.source,path:"current-v2/work-content/"+task.source.sha256}};
      })},null,2));
      if (copy.exec("SELECT 1 FROM branch_runs WHERE status='running' LIMIT 1")[0]) throw Error("Finish or stop active runs before exporting rollback copies.");
      const sessions = portableHistory(copy,backup.sessions);
      const files = portableArtifacts(copy,current.contents,legacy.contents,sessions);
      write("conversations.json",JSON.stringify({format:1,sessions},null,2));
      write("artifacts.json",JSON.stringify(files,null,2));
      const messages = new Set(sessions.flatMap(s=>s.branches.flatMap(b=>b.messages.filter(m=>m.origin==="post-upgrade").map(m=>m.id))));
      const branches = sessions.flatMap(s=>s.branches);
      const changed = sessions.flatMap(session=>session.branches.flatMap(branch=>{
        const latest = branch.messages.slice().reverse().find(message=>message.origin==="post-upgrade");
        if (!latest && session.origin!=="post-upgrade") return [];
        return ["- "+plainLine(session.title)+" · branch "+plainLine(branch.id)+" · revision "+branch.revision+
          (latest ? " · latest new message "+plainLine(latest.id)+" ("+latest.message.role+")" : " · empty branch")];
      }));
      const outstanding = new Map<string,number>();
      for (const item of files.unresolved) outstanding.set(item.kind,(outstanding.get(item.kind)??0)+1);
      write("handoff.md",[
        "# Browser Chat rollback handoff", "",
        "The matched legacy profile is in **legacy-v1/**. The current profile is in **current-v2/**. Each directory contains a separate runnable data copy.","",
        "1. Keep this verified bundle. Make a working copy of the profile directory you intend to open on a local drive.",
        "2. Close Browser Chat. Set the matching executable's Electron user-data directory to that working copy before opening it. Use v0.2.2 with the legacy copy and a compatible v2 build with the current copy.",
        "3. Check the profile path, history and chosen connector accounts. An external MCP configuration needs its recorded location. A new profile folder or a different OS account can require credential re-entry. Use **Reconnect account** on the affected connection.","",
        "## Work preserved","",
        "The portable history in **conversations.json** contains "+sessions.length+" sessions, "+branches.length+" branches and "+messages.size+" distinct post-upgrade messages. Each branch retains its ordered transcript, message identities, images and tool exchanges.",
        "The artifact index in **artifacts.json** locates "+files.artifacts.length+" files under **current-v2/scratch/** and records their ownership and checksums.",
        ...(work.length?["**work.json** records "+work.length+" Work assignments, their approved routes, preparation decisions and source revisions. Each source points to its verified bytes under **current-v2/work-content/**. "+
          "The inventory includes earlier source revisions, local preparation receipts and full answer provenance. Each saved answer has a Markdown file and its separate citation checks. The copied current database retains the full prepared source units."]:[]),
        "Historical output cards preserve their original paths. If a card reports an unresolved path after moving the profile, open **Files & outputs** in its owning chat. Match the filename, session ID, branch ID and SHA-256 in **artifacts.json** to locate the verified export bytes.","",
        ...changed, "",
        "## Items to review","",
        files.unresolved.length ? "The unresolved list in **artifacts.json** identifies "+files.unresolved.length+" items by owner or file. Review unassigned files and check uncertain submissions at their destination before considering a new action." : "The exported records contain no unresolved ownership, run or effect entries.",
        "", ...[...outstanding].map(([kind,count])=>"- "+kind.replaceAll("-"," ")+" ("+count+")"), "",
        "The manifest records both physical inventories and portable file hashes. A complete bundle has **manifest.json** and no **INCOMPLETE.txt**.", ""
      ].join("\n"));
    } finally { copy.close(); }
    const manifest = JSON.stringify({format:1,completedAt:new Date().toISOString(),migration:backup.origin,
      verifiedV1ManifestSha256:backup.manifestHash,legacy:{directory:"legacy-v1",schema:1,...portableInventory(legacy.contents,backup.backupDb,backup.config)},
      current:{directory:"current-v2",schema:2,...portableInventory(current.contents,database,config)},portable},null,2);
    const draft = join(directory,"manifest.pending.json");
    writeAtomic(draft,manifest);
    if (hashed(readPhysical(draft)) !== hashed(manifest)) throw Error("Export manifest verification failed.");
    renameSync(draft,join(directory,"manifest.json"));
    published = true;
    syncDirectory(directory);
    unlinkSync(incomplete);
    syncDirectory(directory);
    return {directory,legacyProfile,currentProfile,handoffPath};
  } catch (error) {
    try {
      if (!entry(incomplete)) writeAtomic(incomplete,"This rollback export has not completed verification.\n");
      if (published) renameSync(join(directory,"manifest.json"),join(directory,"manifest.pending.json"));
    } catch { /* An unavailable filesystem may retain only the uncommitted files. */ }
    throw Error("Rollback export is incomplete at " + directory + ". " + (error instanceof Error ? error.message : "Verification failed."));
  }
}
