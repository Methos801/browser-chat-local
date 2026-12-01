import { WORK_CAPTURE_MAX_BYTES, WORK_CAPTURE_SIZE_LABEL } from "../workSourceLimits";
import { randomUUID } from "node:crypto";
import { closeSync, constants, fstatSync, lstatSync, openSync, readSync, type BigIntStats } from "node:fs";
import { basename, dirname, isAbsolute, parse, resolve } from "node:path";
import { plainDirectory } from "../store/profileFiles";
import { readWorkFolder,validateFolder } from "./workFolder";
import { workSourceMimeType, type ChatOrigin, type WorkSelectedFile, type WorkSelectionView } from "../workTypes";

const LIFETIME_MS = 10 * 60 * 1000;

type Pending = { id:string; expires:number; source:WorkSelectedFile; timer:NodeJS.Timeout; allows?:(origin?:ChatOrigin)=>boolean };

function unchanged(a:BigIntStats, b:BigIntStats):boolean {
  return b.isFile() && b.nlink === 1n && a.dev === b.dev && a.ino === b.ino &&
    a.size === b.size && a.mtimeNs === b.mtimeNs && a.ctimeNs === b.ctimeNs;
}

function captureBytes(path:string):WorkSelectedFile {
  const name=basename(path);
  if (!isAbsolute(path) || resolve(path) !== path) throw Error("Choose a file with the native picker.");
  if (process.platform === "win32") {
    const root=parse(path).root, tail=path.slice(root.length);
    const ordinaryVolume=/^[a-z]:\\$/i.test(root) || /^\\\\(?![?.]\\)[^\\/:*?"<>|]+\\[^\\/:*?"<>|]+\\$/.test(root);
    if (!ordinaryVolume || tail.includes(":") || /(?:^|\\)(?:con|prn|aux|nul|com[1-9¹²³]|lpt[1-9¹²³])(?:\.|\\|$)/i.test(tail)) {
      throw Error("Choose a regular file outside device namespaces and alternate streams.");
    }
  }
  const mimeType=workSourceMimeType(name);
  const directory=dirname(path);
  try {
    plainDirectory(directory);
    const chosen=lstatSync(path,{bigint:true});
    if (!chosen.isFile() || chosen.nlink !== 1n) throw Error("unsupported file");
    if (chosen.size > BigInt(WORK_CAPTURE_MAX_BYTES)) throw new RangeError();
    // Nonblocking open also avoids waiting on a FIFO swapped into place after lstat.
    const fd=openSync(path,constants.O_RDONLY | (constants.O_NONBLOCK || 0) | (constants.O_NOFOLLOW || 0));
    try {
      const opened=fstatSync(fd,{bigint:true});
      if (!unchanged(chosen,opened)) throw Error("changed file");
      const bytes=Buffer.alloc(Number(opened.size));
      let offset=0;
      while (offset < bytes.length) {
        const count=readSync(fd,bytes,offset,bytes.length-offset,offset);
        if (!count) throw Error("short file");
        offset+=count;
      }
      plainDirectory(directory);
      if (!unchanged(opened,fstatSync(fd,{bigint:true})) || !unchanged(opened,lstatSync(path,{bigint:true}))) throw Error("changed file");
      return {name,mimeType,bytes};
    } finally { closeSync(fd); }
  } catch (error) {
    if (error instanceof RangeError) throw Error(`Choose a source of ${WORK_CAPTURE_SIZE_LABEL} or smaller.`);
    throw Error("Choose a readable regular file outside linked folders. Re-select it if it changed.");
  }
}

/** Native-dialog paths enter here in main. Only the opaque handle and display metadata cross IPC. */
export class WorkSelections {
  private readonly pending=new Map<number,Pending>();
  constructor(private readonly now:()=>number = Date.now) {}

  capture(owner:number, nativeDialogPath:string, allows?:(origin?:ChatOrigin)=>boolean):WorkSelectionView {
    return this.captureSource(owner,captureBytes(nativeDialogPath),allows);
  }
  async captureFolder(owner:number,nativePath:string,current=()=>true):Promise<WorkSelectionView>{
    const source=await readWorkFolder(nativePath,captureBytes);
    if(!current())throw Error("The folder picker is no longer active.");
    return this.captureSource(owner,source);
  }

  captureSource(owner:number,source:WorkSelectedFile,allows?:(origin?:ChatOrigin)=>boolean):WorkSelectionView {
    if (!(source.bytes instanceof Uint8Array) || source.bytes.length>WORK_CAPTURE_MAX_BYTES || source.mimeType!==workSourceMimeType(source.name)) throw Error(`Choose a text or Markdown source of up to ${WORK_CAPTURE_SIZE_LABEL}.`);
    validateFolder(source);
    const folder=source.folder?structuredClone(source.folder):undefined;
    this.retire(owner);
    const id=randomUUID();
    const timer=setTimeout(()=>this.retire(owner),LIFETIME_MS);
    timer.unref();
    this.pending.set(owner,{id,source:{...source,...(folder?{folder}:{}),bytes:Buffer.from(source.bytes)},allows,expires:this.now()+LIFETIME_MS,timer});
    return {selectionId:id,name:source.name,mimeType:source.mimeType,size:source.bytes.byteLength,...(folder?{folder:structuredClone(folder)}:{})};
  }

  consume(owner:number, selectionId:string, origin?:ChatOrigin):WorkSelectedFile {
    const chosen=this.pending.get(owner);
    if (chosen && this.now() >= chosen.expires) this.retire(owner);
    else if (chosen && selectionId === chosen.id) {
      this.retire(owner);
      if(chosen.allows&&!chosen.allows(origin))throw Error("The Chat source permission or originating branch changed.");
      return chosen.source;
    }
    throw Error("Choose the source again in this window.");
  }

  retire(owner:number):void {
    const chosen=this.pending.get(owner);
    if (chosen) clearTimeout(chosen.timer);
    this.pending.delete(owner);
  }
}
