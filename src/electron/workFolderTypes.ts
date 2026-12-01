import {WORK_CAPTURE_MAX_BYTES} from "./workSourceLimits";

export const WORK_FOLDER_LIMITS = {files:256,entries:4096,depth:16,relativeName:768,bytes:WORK_CAPTURE_MAX_BYTES} as const;
export type FolderSkipReason = "unsupported"|"linked"|"unreadable"|"name"|"depth"|"files"|"bytes"|"other-volume"|"project-metadata"|"entries";
export interface WorkFolderMember {
  relativePath:string;size:number;sha256:string;byteStart:number;headerLine:number;firstLine:number;lastLine:number;
}
export interface WorkFolderSnapshot {
  format:1;name:string;files:WorkFolderMember[];skipped:{relativePath:string;reason:FolderSkipReason}[];sourceBytes:number;snapshotSha256:string;
  overview:{line:number;relativePath:string;sourceLine:number;truncated:boolean}[];
}
export function folderLine(folder:WorkFolderSnapshot|undefined,first:number,last=first) {
  const sample=first===last?folder?.overview.find(row=>row.line===first):undefined;
  if(sample)return {relativePath:sample.relativePath,firstLine:sample.sourceLine,lastLine:sample.sourceLine};
  const file=folder?.files.find(f=>first>=f.headerLine&&last<=Math.max(f.headerLine,f.lastLine));
  if(!file)return;
  return {relativePath:file.relativePath,firstLine:Math.max(0,first-file.firstLine+1),lastLine:Math.max(0,last-file.firstLine+1)};
}
