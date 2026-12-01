import { lstatSync } from "node:fs";
import { opendir } from "node:fs/promises";
import { basename, isAbsolute, join, parse, resolve } from "node:path";
import { hashed, plainDirectory } from "../store/profileFiles";
import { workSourceMimeType, type WorkSelectedFile } from "../workTypes";
import { WORK_CAPTURE_SIZE_LABEL } from "../workSourceLimits";
import { WORK_FOLDER_LIMITS as limits, type WorkFolderMember, type WorkFolderSnapshot } from "../workFolderTypes";

type Skips=WorkFolderSnapshot["skipped"];
type Included={relativePath:string;bytes:Buffer};
const projectMetadata=new Set([".git",".hg",".svn","node_modules"]);
type Sample={sourceLine:number;text:string;truncated:boolean};
const safeName=(name:string)=>!!name&&name!=="."&&name!==".."&&name.length<=255&&!/[\\/\x00-\x1f\x7f-\x9f\u061c\u200e\u200f\u202a-\u202e\u2066-\u2069]/.test(name);
const header=(path:string)=>Buffer.from("File: "+path+"\n");
const charged=(path:string,size:number)=>header(path).length+size+1;
const decoder=new TextDecoder("utf-8",{fatal:true});
function prefix(text:string,maxBytes:number):string {
  let bytes=0,result="";
  for(const char of text){bytes+=Buffer.byteLength(char);if(bytes>maxBytes)break;result+=char;}
  return result;
}
function representative(bytes:Buffer):Sample[]{
  // Count eligible lines first, then retain only the deterministic sample positions.
  // This keeps memory bounded even for millions of tiny lines.
  function visit(wanted?:Set<number>,collect?:Map<number,Sample>):number {
    let index=0,line=0,count=0;
    while(index<bytes.length){
      const start=index;
      while(index<bytes.length&&bytes[index]!==10&&bytes[index]!==13)index++;
      const end=index;index+=bytes[index]===13&&bytes[index+1]===10?2:1;line++;
      if(start===end||end-start>16384)continue;
      let text:string;try{text=decoder.decode(bytes.subarray(start,end));}catch{continue;}
      if(!text.trim()||/[\x00-\x08\x0b\x0c\x0e-\x1f\x7f]/.test(text))continue;
      if(wanted?.has(count)){const excerpt=prefix(text,300);collect!.set(count,{sourceLine:line,text:excerpt,truncated:excerpt!==text});}
      count++;
    }
    return count;
  }
  const count=visit();if(!count)return [];
  const last=count-1,positions=last?[0,last]:[0],ranges=last>1?[[0,last]]:[];
  for(let i=0;i<ranges.length&&positions.length<64;i++){
    const [lo,hi]=ranges[i],mid=Math.floor((lo+hi)/2);positions.push(mid);
    if(mid-lo>1)ranges.push([lo,mid]);if(hi-mid>1)ranges.push([mid,hi]);
  }
  const found=new Map<number,Sample>();
  visit(new Set(positions),found);return positions.map(i=>found.get(i)!);
}
function overviewFor(included:Included[],samples:Map<Buffer,Sample[]>){
  const lists: {relativePath:string;bytes:Buffer;sourceLine:number;text:string;truncated:boolean}[][]=[];
  for(const [i,f] of included.entries()){
    const values=samples.get(f.bytes)??representative(f.bytes);samples.set(f.bytes,values);
    const label=Buffer.byteLength(f.relativePath)<=170?f.relativePath:"File "+(i+1);
    if(values.length)lists.push(values.map(s=>({...s,relativePath:f.relativePath,bytes:Buffer.from(label+" \u00b7 line "+s.sourceLine+" | "+s.text+"\n")})));
    if(lists.length===64)break;
  }
  const selected:typeof lists[number]=[];
  for(let pass=0;pass<64&&selected.length<64;pass++)for(const list of lists){
    if(list[pass])selected.push(list[pass]);if(selected.length===64)break;
  }
  return selected;
}

function lineCount(bytes:Buffer):number {
  let lines=0;
  for(let i=0;i<bytes.length;i++) {
    if(bytes[i]===13){lines++;if(bytes[i+1]===10)i++;}
    else if(bytes[i]===10)lines++;
  }
  return lines+(bytes.length&&![10,13].includes(bytes[bytes.length-1])?1:0);
}

/** File payloads are byte-exact spans. Only framing and separators are synthetic. */
function assemble(name:string,included:Included[],skipped:Skips):WorkSelectedFile {
  const inventory=hashed(JSON.stringify([name,included.map(f=>[f.relativePath,hashed(f.bytes)]),skipped]));
  const samples=overviewFor(included,new Map()),overview=samples.map((s,i)=>({line:i+1,relativePath:s.relativePath,sourceLine:s.sourceLine,truncated:s.truncated}));
  const blocks:Buffer[]=[...samples.map(s=>s.bytes),Buffer.from("Folder snapshot "+inventory+"\n")],files:WorkFolderMember[]=[];
  let position=blocks.reduce((n,b)=>n+b.length,0),line=samples.length+2,sourceBytes=0;
  for(const {relativePath,bytes} of included){
    const label=header(relativePath),count=lineCount(bytes);
    blocks.push(label,bytes);position+=label.length;
    files.push({relativePath,size:bytes.length,sha256:hashed(bytes),byteStart:position,headerLine:line,firstLine:line+1,lastLine:line+count});
    line+=count+1;position+=bytes.length;sourceBytes+=bytes.length;
    if(bytes.length&&![10,13].includes(bytes[bytes.length-1])){blocks.push(Buffer.from("\n"));position++;}
  }
  const bytes=Buffer.concat(blocks);
  if(bytes.length>limits.bytes)throw Error(`The folder snapshot exceeds its ${WORK_CAPTURE_SIZE_LABEL} local limit.`);
  return {name:"Folder snapshot.md",mimeType:"text/markdown",bytes,folder:{format:1,name,sourceBytes,files,skipped,overview,snapshotSha256:hashed(bytes)}};
}

export function validateFolder(source:WorkSelectedFile):void {
  const f=source.folder;
  if(!f)return;
  if(f.format!==1||!safeName(f.name)||!Array.isArray(f.files)||!f.files.length||f.files.length>limits.files||
    !Array.isArray(f.skipped)||f.skipped.length>2*limits.entries+1||source.bytes.length>limits.bytes)throw Error("Invalid folder snapshot.");
  const seen=new Set<string>(),material:Included[]=[];
  for(const item of f.files){
    if(!item||typeof item.relativePath!=="string"||item.relativePath.length>limits.relativeName||
      !item.relativePath.split("/").every(safeName)||seen.has(item.relativePath)||!Number.isSafeInteger(item.size)||item.size<0||
      !Number.isSafeInteger(item.byteStart)||item.byteStart<0||item.byteStart+item.size>source.bytes.length)throw Error("Invalid folder member identity.");
    workSourceMimeType(item.relativePath.slice(item.relativePath.lastIndexOf("/")+1));
    seen.add(item.relativePath);material.push({relativePath:item.relativePath,bytes:Buffer.from(source.bytes.subarray(item.byteStart,item.byteStart+item.size))});
  }
  const expected=assemble(f.name,material,f.skipped);
  if(JSON.stringify(expected.folder)!==JSON.stringify(f)||source.name!==expected.name||f.snapshotSha256!==hashed(source.bytes))throw Error("The folder inventory and source bytes differ.");
}

export async function readWorkFolder(root:string,capture:(path:string)=>WorkSelectedFile):Promise<WorkSelectedFile>{
  if(!isAbsolute(root)||root!==resolve(root)||root===parse(root).root||!safeName(basename(root)))throw Error("Choose a named local folder with the native picker.");
  if(process.platform==="win32"&&(/^\\\\[?.]\\/.test(root)||root.slice(parse(root).root.length).includes(":")))throw Error("Choose an ordinary folder outside device namespaces.");
  plainDirectory(root);
  const start=lstatSync(root,{bigint:true}),files:Included[]=[],skipped:Skips=[];
  const samples=new Map<Buffer,Sample[]>();
  let chargedBytes=Buffer.byteLength("Folder snapshot "+"0".repeat(64)+"\n");
  async function scan(directory:string,parent:string,depth:number,allowance:number):Promise<number>{
    plainDirectory(directory);
    const before=lstatSync(directory,{bigint:true});
    if(!before.isDirectory()||before.dev!==start.dev)throw Error("The source folder changed during selection. Choose it again.");
    const names:string[]=[];
    let reader;
    try{reader=await opendir(directory);}
    catch{if(!parent)throw Error("The selected folder cannot be read.");skipped.push({relativePath:parent,reason:"unreadable"});return 0;}
    for await(const item of reader){
      if(names.length>=allowance){skipped.push({relativePath:parent||".",reason:"entries"});break;}
      names.push(item.name);
    }
    let used=names.length;
    const children:{path:string;relativePath:string}[]=[];
    for(const name of names.sort()){
      const relativePath=parent?parent+"/"+name:name,path=join(directory,name);
      const skip=(reason:Skips[number]["reason"])=>skipped.push({relativePath,reason});
      if(!safeName(name)||relativePath.length>limits.relativeName){
        skipped.push({relativePath:relativePath.replace(/[\x00-\x1f\x7f-\x9f\u061c\u200e\u200f\u202a-\u202e\u2066-\u2069]/g,"�"),reason:"name"});continue;
      }
      let stat;try{stat=lstatSync(path,{bigint:true});}catch{skip("unreadable");continue;}
      if(stat.isSymbolicLink()||stat.isFile()&&stat.nlink!==1n){skip("linked");continue;}
      if(stat.dev!==start.dev){skip("other-volume");continue;}
      if(stat.isDirectory()){
        if(projectMetadata.has(name))skip("project-metadata");
        else if(depth>=limits.depth)skip("depth");else children.push({path,relativePath});
        continue;
      }
      try{workSourceMimeType(name);}catch{skip("unsupported");continue;}
      if(!stat.isFile()){skip("unsupported");continue;}
      if(files.length>=limits.files){skip("files");continue;}
      if(stat.size>BigInt(limits.bytes)||chargedBytes+charged(relativePath,Number(stat.size))>limits.bytes){skip("bytes");continue;}
      try{
        const bytes=Buffer.from(capture(path).bytes);
        if(bytes.length!==Number(stat.size)){skip("unreadable");continue;}
        const next={relativePath,bytes};
        // At most 64 nonempty members contribute to the overview.
        const values=representative(bytes);samples.set(bytes,values);
        // Labels for long names use the index among all included files, so calculate
        // the exact preview in sorted order while limiting selected sample lists.
        const ordered=[...files,next].sort((a,b)=>a.relativePath<b.relativePath?-1:a.relativePath>b.relativePath?1:0);
        const total=chargedBytes+charged(relativePath,bytes.length)+overviewFor(ordered,samples).reduce((n,s)=>n+s.bytes.length,0);
        if(total>limits.bytes){samples.delete(bytes);skip("bytes");continue;}
        files.push(next);chargedBytes+=charged(relativePath,bytes.length);
      }catch{skip("unreadable");}
    }
    // Inspect this folder's own files first. Split the remaining enumeration budget
    // across siblings, so a large first subtree cannot hide every later document.
    for(const [index,child] of children.entries()){
      const share=Math.ceil((allowance-used)/(children.length-index));
      if(share>0)used+=await scan(child.path,child.relativePath,depth+1,share);
      else skipped.push({relativePath:child.relativePath,reason:"entries"});
    }
    plainDirectory(directory);
    const after=lstatSync(directory,{bigint:true});
    if(after.dev!==before.dev||after.ino!==before.ino||after.ctimeNs!==before.ctimeNs||after.mtimeNs!==before.mtimeNs)
      throw Error("The selected folder changed during capture. Choose it again.");
    return used;
  }
  await scan(root,"",0,limits.entries);
  if(!files.length)throw Error("No .txt or .md files could be included. "+skipped.length+" entries were skipped. Choose a smaller folder containing readable regular files.");
  const compare=(a:{relativePath:string},b:{relativePath:string})=>a.relativePath<b.relativePath?-1:a.relativePath>b.relativePath?1:0;
  files.sort(compare);skipped.sort(compare);
  return assemble(basename(root),files,skipped);
}
