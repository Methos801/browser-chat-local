import { WORK_CAPTURE_MAX_BYTES } from "../workSourceLimits";
// Local scratch storage for selected uploads and generated artifacts.
import {
  closeSync, constants, copyFileSync, fstatSync, linkSync, lstatSync, mkdirSync, openSync,
  readSync, readdirSync, realpathSync, unlinkSync, writeFileSync, type BigIntStats,
} from "node:fs";
import { createHash, randomUUID } from "node:crypto";
import { basename, dirname, extname, join, relative } from "node:path";
import { fetchScopedBytes } from "../agent/invocation";

import type { FileMeta } from "../ipc";
import { workSourceMimeType, type WorkSelectedFile } from "../workTypes";
export type { FileMeta } from "../ipc";

const MAX_FILE_BYTES = 25 * 1024 * 1024;

export function scratchFileName(name: string): string {
  if (typeof name !== "string" || !name || name.startsWith(".") || /[. ]$/.test(name) ||
      /[\\/\x00-\x1f\x7f<>:"|?*]/.test(name) ||
      /^(?:con|prn|aux|nul|com[1-9]|lpt[1-9])(?:\.|$)/i.test(name)) {
    throw Error("Expected an exact scratch file name");
  }
  return name;
}

function sameFile(before: BigIntStats, after: BigIntStats): boolean {
  return before.dev === after.dev && before.ino === after.ino;
}

function fileRevision(stat:BigIntStats):string {
  return createHash("sha256").update([stat.dev,stat.ino,stat.birthtimeNs,stat.ctimeNs,stat.mtimeNs,stat.size].join(":")).digest("hex");
}

export function scratchMimeType(file: string): string {
  const types: Record<string, string> = {
    ".pdf": "application/pdf",
    ".md": "text/markdown",
    ".docx": "application/vnd.openxmlformats-officedocument.wordprocessingml.document",
    ".xlsx": "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet",
    ".png": "image/png", ".jpg": "image/jpeg", ".jpeg": "image/jpeg", ".gif": "image/gif",
    ".txt": "text/plain",
  };
  return types[extname(file).toLowerCase()] ?? "application/octet-stream";
}

export class ScratchPad {
  private readonly dir: string;
  private readonly rootIdentity: BigIntStats;

  constructor(appDataDir: string) {
    mkdirSync(appDataDir, { recursive: true });
    this.dir = join(realpathSync.native(appDataDir), "scratch");
    mkdirSync(this.dir, { recursive: true, mode: 0o700 });
    this.rootIdentity = lstatSync(this.dir,{bigint:true});
    this.checkRoot();
  }

  private checkRoot(): void {
    const current = lstatSync(this.dir,{bigint:true});
    if (!current.isDirectory() || !sameFile(this.rootIdentity, current) ||
        relative(this.dir, realpathSync.native(this.dir)) !== "") {
      throw Error("Scratch directory identity changed");
    }
  }

  private inspect(name: string): { path: string; stat: BigIntStats } | undefined {
    const path = join(this.dir, scratchFileName(name));
    const stat = lstatSync(path, { bigint:true,throwIfNoEntry: false });
    if (!stat?.isFile() || stat.nlink !== 1n) return undefined;
    const actual = realpathSync.native(path);
    if (relative(this.dir, dirname(actual)) !== "" || basename(actual) !== name) return undefined;
    return { path, stat };
  }

  list(names?: readonly string[]): FileMeta[] {
    this.checkRoot();
    const selected = names === undefined ? readdirSync(this.dir) : [...new Set(names)];
    const files: FileMeta[] = [];
    for (const name of selected) {
      if (name.startsWith(".")) continue;
      // An old, manually added nonportable name must not hide the rest of the shelf.
      try { scratchFileName(name); } catch { continue; }
      const entry = this.inspect(name);
      if (entry) files.push({ name, size: Number(entry.stat.size), type: scratchMimeType(name), mtime: entry.stat.mtime.toISOString(),
        path: entry.path,revision:fileRevision(entry.stat) });
    }
    return files.sort((a, b) => b.mtime.localeCompare(a.mtime));
  }

  save(name: string, mime: string, data: ArrayBuffer | Uint8Array, exactName = false): FileMeta {
    this.checkRoot();
    scratchFileName(name);
    if (data.byteLength > MAX_FILE_BYTES) throw Error("Scratch file exceeds the configured byte limit");
    const suppliedExt = extname(name);
    const subtype = mime.split(";")[0].split("/")[1];
    const fallback = subtype && /^[A-Za-z0-9+-]+$/.test(subtype) ? subtype : "bin";
    const extension = suppliedExt || `.${fallback}`;
    const rawStem = suppliedExt ? name.slice(0, -suppliedExt.length) : name;
    const stem = rawStem.replace(/[^a-zA-Z0-9._-]/g, "_").slice(0, 100);
    const temp = join(this.dir, `.save-${randomUUID()}.tmp`);
    const fd = openSync(temp, "wx", 0o600);
    let savedName: string;
    try {
      try { writeFileSync(fd, data instanceof Uint8Array ? data : new Uint8Array(data)); }
      finally { closeSync(fd); }
      // Publishing a complete staged file with link() atomically refuses to replace
      // an existing entry, including a dangling link or a concurrent producer's output.
      for (let suffix = 0; ; suffix++) {
        savedName = exactName ? name : scratchFileName(`${stem}${suffix ? `_${suffix}` : ""}${extension}`);
        try { publishNewFile(temp, join(this.dir, savedName)); break; }
        catch (error) { if (exactName || (error as NodeJS.ErrnoException).code !== "EEXIST") throw error; }
      }
    } finally {
      unlinkSync(temp);
    }
    const saved = this.list([savedName])[0];
    if (!saved) throw Error("Could not verify the saved scratch file");
    return saved;
  }

  async fetchToScratch(url: string, authorize: (destination: string) => boolean): Promise<string> {
    const response = await fetchScopedBytes(url, { authorize, maxBytes: MAX_FILE_BYTES, timeoutMs: 30000 });
    if (!authorize(response.url)) throw Error("Destination grant was revoked");
    const name = basename(new URL(response.url).pathname) || "download";
    return this.save(name, response.contentType, response.bytes).path;
  }

  captureSource(reference:FileMeta):WorkSelectedFile {
    if (!reference||typeof reference.revision!=="string"||!/^[a-f0-9]{64}$/.test(reference.revision)) throw Error("Choose the current Chat file revision.");
    const mimeType=workSourceMimeType(reference.name);
    const bytes=this.read(reference.name,reference.revision,WORK_CAPTURE_MAX_BYTES);
    if (bytes.length!==reference.size||mimeType!==reference.type) throw Error("The selected Chat source changed.");
    return {name:reference.name,mimeType,bytes};
  }

  read(name: string,expectedRevision?:string,maxBytes=MAX_FILE_BYTES): Buffer {
    this.checkRoot();
    const entry = this.inspect(name);
    if (!entry) throw Error("Scratch file unavailable");
    const revision=fileRevision(entry.stat);
    if (expectedRevision!==undefined&&expectedRevision!==revision) throw Error("The selected Chat source revision changed.");
    const fd = openSync(entry.path, constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0));
    try {
      const opened = fstatSync(fd,{bigint:true});
      if (!opened.isFile() || opened.nlink !== 1n || fileRevision(opened)!==revision) throw Error("Scratch file changed");
      if (expectedRevision!==undefined && opened.ino===0n) throw Error("This filesystem does not identify file revisions. Choose the source with the native picker.");
      if (opened.size > Math.min(MAX_FILE_BYTES,maxBytes)) throw Error("Scratch file exceeds the configured byte limit");
      const bytes = Buffer.allocUnsafe(Number(opened.size));
      let offset = 0;
      while (offset < bytes.length) {
        const count = readSync(fd, bytes, offset, bytes.length - offset, null);
        if (!count) throw Error("Scratch file changed during read");
        offset += count;
      }
      const final = fstatSync(fd,{bigint:true});
      this.checkRoot();
      const leaf=this.inspect(name);
      if (final.nlink !== 1n || fileRevision(final)!==revision || !leaf || fileRevision(leaf.stat)!==revision) throw Error("Scratch file changed during read");
      return bytes;
    } finally {
      closeSync(fd);
    }
  }

  delete(name: string): void {
    this.checkRoot();
    const entry = this.inspect(name);
    if (!entry) {
      if (!lstatSync(join(this.dir, scratchFileName(name)), { throwIfNoEntry: false })) return;
      throw Error("Scratch file unavailable");
    }
    unlinkSync(entry.path);
  }

  async cleanup(maxBytes = 512 * 1024 * 1024) {
    const all = this.list();
    let total = all.reduce((sum, file) => sum + file.size, 0);
    for (const file of all.reverse()) {
      if (total <= maxBytes) break;
      this.delete(file.name);
      total -= file.size;
    }
  }
}

function publishNewFile(staged: string, destination: string): void {
  try { linkSync(staged, destination); }
  catch (error) {
    const code = (error as NodeJS.ErrnoException).code;
    if (code !== "ENOTSUP" && code !== "EPERM" && code !== "ENOSYS") throw error;
    // Some local volumes do not implement hard links. Copy from the completed
    // staging file with exclusive creation so an existing file is still protected.
    copyFileSync(staged, destination, constants.COPYFILE_EXCL);
  }
}
