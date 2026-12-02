import { WORK_CAPTURE_MAX_BYTES } from "../workSourceLimits";
import * as fs from "node:fs";
import { createHash, randomUUID } from "node:crypto";
import { execFileSync } from "node:child_process";
import { basename, dirname, isAbsolute, join, parse, relative, resolve, sep } from "node:path";


export function hashed(bytes: Uint8Array | string): string {
  return createHash("sha256").update(bytes).digest("hex");
}

export function entry(path: string): fs.Stats | undefined {
  try { return fs.lstatSync(path); }
  catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return;
    throw error;
  }
}

export function plainDirectory(path: string): void {
  const full = resolve(path);
  for (let at = full; ; at = dirname(at)) {
    const stat = fs.lstatSync(at);
    // macOS places the system temp directory under the root-owned /var and
    // /tmp aliases. Profile-owned ancestors and resources must be physical.
    const systemAlias = process.platform === "darwin" && (at === "/var" || at === "/tmp") &&
      stat.uid === 0 && stat.isSymbolicLink() && fs.realpathSync(at) === "/private" + at;
    if (!systemAlias && (!stat.isDirectory() || stat.isSymbolicLink())) throw Error("Profile directory is not a physical directory");
    if (at === parse(at).root) break;
  }
}

export function ensureDirectory(path: string): void {
  if (!entry(path)) {
    if (dirname(path) === path) throw Error("Profile volume is unavailable");
    ensureDirectory(dirname(path));
    fs.mkdirSync(path, { mode: 0o700 });
  }
  plainDirectory(path);
}

const localWindowsVolumes = new Map<string, number>();
const remoteFilesystems = new Set([0x6969, 0x517b, 0xff534d42, 0xfe534d42, 0x5346414f, 0x01021997]);

export function localVolume(directory: string): void {
  if (process.platform === "win32") {
    const volume = parse(resolve(directory)).root;
    if (!/^[a-z]:\\$/i.test(volume)) throw Error("Use a local drive for the active profile");
    const device = fs.statSync(volume).dev;
    if (localWindowsVolumes.get(volume) === device) return;
    const shell = join(process.env.SystemRoot || "C:\\Windows", "System32", "WindowsPowerShell", "v1.0", "powershell.exe");
    const type = execFileSync(shell, ["-NoLogo", "-NoProfile", "-NonInteractive", "-Command",
      "([System.IO.DriveInfo]::new($env:BROWSER_CHAT_CHECK_VOLUME).DriveType).ToString()"],
      { encoding: "utf8", windowsHide: true, env: { ...process.env, BROWSER_CHAT_CHECK_VOLUME: volume } }).trim();
    if (!["Fixed", "Removable", "Ram"].includes(type)) throw Error("Use a writable local drive for the active profile");
    localWindowsVolumes.set(volume, device);
  } else {
    let parent = directory;
    while (!entry(parent) && parent !== dirname(parent)) parent = dirname(parent);
    if (remoteFilesystems.has(fs.statfsSync(parent).type >>> 0)) throw Error("Use a local volume for the active profile");
  }
}

export function syncDirectory(path: string): void {
  // Windows' Node filesystem API cannot open a directory for FlushFileBuffers.
  if (process.platform === "win32") return;
  const fd = fs.openSync(path, "r");
  try { fs.fsyncSync(fd); } finally { fs.closeSync(fd); }
}

export function privateDirectory(path: string): void {
  plainDirectory(dirname(path));
  fs.mkdirSync(path, { mode: 0o700 });
  if (process.platform === "win32") {
    const system = join(process.env.SystemRoot || "C:\\Windows", "System32");
    const identity = execFileSync(join(system, "whoami.exe"), ["/user", "/fo", "csv", "/nh"],
      { encoding: "utf8", windowsHide: true });
    const sid = identity.match(/S-1-[0-9-]+/i)?.[0];
    if (!sid) throw Error("Cannot protect the local profile copy for this account");
    execFileSync(join(system, "icacls.exe"), [path, "/inheritance:r", "/grant:r", "*" + sid + ":(OI)(CI)F", "*S-1-5-18:(OI)(CI)F"],
      { windowsHide: true, stdio: "pipe" });
  } else if ((fs.statSync(path).mode & 0o077) !== 0) {
    throw Error("The selected filesystem could not create a private directory for the profile copy.");
  }
  syncDirectory(dirname(path));
}

function physicalFile(path: string): number {
  plainDirectory(dirname(path));
  const before = fs.lstatSync(path);
  if (!before.isFile() || before.nlink !== 1) throw Error("Profile resource must be a regular, unlinked file");
  const fd = fs.openSync(path, fs.constants.O_RDONLY | (fs.constants.O_NOFOLLOW || 0));
  try {
    const stat = fs.fstatSync(fd);
    if (!stat.isFile() || stat.nlink !== 1 || stat.dev !== before.dev || stat.ino !== before.ino) {
      throw Error("Profile resource changed while opening");
    }
    return fd;
  } catch (error) { fs.closeSync(fd); throw error; }
}

export function readPhysical(path: string, byteLimit?: number): Buffer {
  const fd = physicalFile(path);
  try {
    if (byteLimit === undefined) return fs.readFileSync(fd);
    const size = fs.fstatSync(fd).size;
    if (size > byteLimit) throw Error("Profile resource exceeds the configured byte limit.");
    const bytes = Buffer.alloc(size);
    let offset = 0;
    while (offset < size) {
      const count = fs.readSync(fd,bytes,offset,size-offset,null);
      if (!count) throw Error("Profile resource changed while reading.");
      offset += count;
    }
    if (fs.fstatSync(fd).size !== size) throw Error("Profile resource changed while reading.");
    return bytes;
  } finally { fs.closeSync(fd); }
}

export function writeAtomic(path: string, bytes: Uint8Array | string): void {
  plainDirectory(dirname(path));
  const old = entry(path);
  if (old && (!old.isFile() || old.nlink !== 1)) throw Error("Invalid existing profile file");
  replaceFileAtomically(path,bytes);
}

// Publish complete bytes in the chosen directory, including user-selected export destinations.
export function replaceFileAtomically(path: string, bytes: Uint8Array | string): void {
  const tmp = join(dirname(path), "." + basename(path) + "." + randomUUID() + ".tmp");
  const fd = fs.openSync(tmp, "wx", 0o600);
  try {
    try { fs.writeFileSync(fd, bytes); fs.fsyncSync(fd); } finally { fs.closeSync(fd); }
    fs.renameSync(tmp, path);
    syncDirectory(dirname(path));
  } finally {
    if (entry(tmp)) fs.unlinkSync(tmp);
  }
}

interface FileDigest { name: string; size: number; sha256: string }
export interface ProfileInventory {
  files: FileDigest[];
  directories: string[];
  externalConfig?: string;
  missingDatabase?: string;
  unverifiedWorkObjects?: {name:string;expectedSha256:string;observedSha256:string}[];
}
export interface WorkObject {sha256:string;size:number}

export function verifyCopyEntries(root: string, expected: ProfileInventory): void {
  const children = new Map<string, string[]>();
  for (const path of [...expected.directories, ...expected.files.map(file => file.name)]) {
    const parent = dirname(path);
    const names = children.get(parent) ?? [];
    names.push(basename(path));
    children.set(parent, names);
  }
  for (const name of [".", ...expected.directories]) {
    const directory = join(root, name);
    plainDirectory(directory);
    const names = children.get(name)?.sort() ?? [];
    if (JSON.stringify(fs.readdirSync(directory).sort()) !== JSON.stringify(names)) {
      throw Error("Protected copy contains missing or unexpected resources");
    }
  }
}

function copyAndHash(path: string, destination?: string): Omit<FileDigest, "name"> {
  const input = physicalFile(path);
  let output: number | undefined;
  try {
    const before = fs.fstatSync(input);
    if (destination) output = fs.openSync(destination, "wx", 0o600);
    const digest = createHash("sha256");
    const buffer = Buffer.allocUnsafe(128 * 1024);
    let total = 0;
    for (;;) {
      const count = fs.readSync(input, buffer, 0, buffer.length, null);
      if (!count) break;
      digest.update(buffer.subarray(0, count));
      if (output !== undefined) {
        let offset = 0;
        while (offset < count) offset += fs.writeSync(output, buffer, offset, count - offset);
      }
      total += count;
    }
    const after = fs.fstatSync(input);
    if (total !== before.size || total !== after.size || before.mtimeMs !== after.mtimeMs || after.nlink !== 1) {
      throw Error("Profile resource changed while being copied");
    }
    if (output !== undefined) {
      fs.futimesSync(output, before.atime, before.mtime);
      fs.fsyncSync(output);
    }
    return { size: total, sha256: digest.digest("hex") };
  } finally {
    if (output !== undefined) fs.closeSync(output);
    fs.closeSync(input);
  }
}

// Walk only the known local surfaces. Never traverse a configured external
// directory, nor use a path from a backup manifest as a filesystem argument.
export function inventory(databasePath: string, configPath: string, destination?: string, referenceOnly = false,
  work: readonly WorkObject[] | "recovery" = []): ProfileInventory {
  const root = dirname(databasePath);
  plainDirectory(root);
  if (destination) plainDirectory(destination);
  const config = relative(root, configPath);
  const external = referenceOnly || !config || isAbsolute(config) || config === ".." || config.startsWith(".." + sep);
  const databaseName = basename(databasePath);
  const missingDatabase = work === "recovery" && !entry(databasePath);
  const files = new Set<string>(missingDatabase ? [] : [databaseName]);
  const directories = new Set<string>();
  function directory(name: string): void {
    if (directories.has(name) || name === ".") return;
    directory(dirname(name));
    plainDirectory(join(root, name));
    directories.add(name);
  }
  function walk(name: string): void {
    directory(name);
    for (const leaf of fs.readdirSync(join(root, name)).sort()) {
      const child = join(name, leaf);
      const stat = fs.lstatSync(join(root, child));
      if (stat.isDirectory() && !stat.isSymbolicLink()) walk(child);
      else if (stat.isFile() && stat.nlink === 1) files.add(child);
      else throw Error("Scratch contains an unsupported linked or special resource");
    }
  }
  if (entry(join(root, "scratch"))) walk("scratch");
  // Normal exports follow database-owned immutable references. When the live
  // database itself is unreadable, preserve recognizable digest-addressed
  // objects in the explicitly requested recovery copy for later inspection.
  const workRoot = join(root,"work-content");
  const workFiles = new Map<string,WorkObject>();
  let objects: readonly WorkObject[] = [];
  if (work === "recovery" && entry(workRoot)) {
    plainDirectory(workRoot);
    objects = fs.readdirSync(workRoot).filter(sha256=>/^[0-9a-f]{64}$/.test(sha256))
      .map(sha256=>({sha256,size:fs.lstatSync(join(workRoot,sha256)).size}));
  } else if (work !== "recovery") objects = work;
  for (const object of objects) {
    if (!/^[0-9a-f]{64}$/.test(object.sha256) || !Number.isSafeInteger(object.size) || object.size<0 || object.size>WORK_CAPTURE_MAX_BYTES) {
      throw Error("Invalid Work source in physical profile inventory.");
    }
    directory("work-content");
    const name=join("work-content",object.sha256);
    if (fs.lstatSync(join(root,name)).size !== object.size) throw Error("Work source size changed.");
    workFiles.set(name,object);
    files.add(name);
  }
  if (!external && entry(configPath)) {
    directory(dirname(config));
    files.add(config);
  }
  const dirs = [...directories].sort();
  if (destination) for (const name of dirs) fs.mkdirSync(join(destination, name), { mode: 0o700 });
  const rows = [...files].sort().map(name => ({
    name, ...copyAndHash(join(root, name), destination ? join(destination, name) : undefined),
  }));
  const unverifiedWorkObjects: NonNullable<ProfileInventory["unverifiedWorkObjects"]> = [];
  for (const file of rows) {
    const ref = workFiles.get(file.name);
    if (ref && (ref.sha256 !== file.sha256 || ref.size !== file.size)) {
      if (work !== "recovery") throw Error("Work source checksum failed.");
      unverifiedWorkObjects.push({name:file.name,expectedSha256:ref.sha256,observedSha256:file.sha256});
    }
  }
  if (destination) {
    for (const name of dirs.reverse()) syncDirectory(join(destination, name));
    syncDirectory(destination);
  }
  return { files: rows, directories: [...directories].sort(), externalConfig: external ? configPath : undefined,
    ...(missingDatabase ? {missingDatabase:databaseName} : {}),
    ...(unverifiedWorkObjects.length ? {unverifiedWorkObjects} : {}) };
}
