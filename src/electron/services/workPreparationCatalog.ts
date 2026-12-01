import {createHash} from "node:crypto";
import {readFileSync} from "node:fs";
import {Worker} from "node:worker_threads";
import {isDeepStrictEqual} from "node:util";
import {performScopedOperation,noToolAuthority} from "../agent/invocation";
import {workSourceMimeType} from "../workTypes";
import {WORK_CAPTURE_MAX_BYTES} from "../workSourceLimits";
import type {PreparationRevision,PreparationResult,PreparedContent} from "../preparationTypes";
import type {PreparationEntry,PreparationPin} from "../preparationPolicyTypes";
import * as prior from "./preparationInvocation";

// Keep 1.0 and 1.1 installed at their original digests. A larger source uses the
// same byte/line parser, with a separately versioned contract and worker envelope.
const limits=Object.freeze({maxBytes:WORK_CAPTURE_MAX_BYTES,maxLineBytes:WORK_CAPTURE_MAX_BYTES,maxLines:65536,timeoutMs:120000,concurrency:1});
const version="1.2.0";
const parent=prior.currentPreparationModule;
function modernSchema(schema:object) {
  return JSON.parse(JSON.stringify(schema,(key,value)=>{
    if(key==="maximum"&&value===parent.limits.maxBytes)return limits.maxBytes;
    if(key==="maxLength"&&value===parent.limits.maxLineBytes)return limits.maxLineBytes;
    if(key==="maxItems"&&value===parent.limits.maxLines+1)return limits.maxLines+1;
    return key==="const"&&value===parent.version?version:value;
  }),(key,value)=>value&&typeof value==="object"?Object.freeze(value):value);
}
let digest:string|undefined;
let active=false;
const {digest:parentDigest,...descriptors}=Object.getOwnPropertyDescriptors(parent);
const base=Object.defineProperties({},descriptors) as Omit<typeof parent,"digest">;
export const workPreparationModule=Object.freeze({
  ...base,version,limits,inputSchema:modernSchema(parent.inputSchema),outputSchema:modernSchema(parent.outputSchema),
  get digest(){
    return digest??=createHash("sha256").update(parent.digest).update(JSON.stringify(limits))
      .update(readFileSync(__filename,"utf8").replace(/\r\n/g,"\n")).digest("hex");
  },
});
export function installedPreparationModule(v:string,hash:string) {
  return v===version&&hash===workPreparationModule.digest?workPreparationModule:prior.installedPreparationModule(v,hash);
}
const issued=new WeakMap<PreparationResult,Readonly<PreparationRevision>>();
type Host=Parameters<typeof prior.invokePreparation>[3];
function revisionOf(input:PreparationRevision):Readonly<PreparationRevision>{
  const keys=["projectId","taskId","sourceId","revisionId","name","mimeType","size","sha256"] as const;
  if(!input||![Object.prototype,null].includes(Object.getPrototypeOf(input))||Reflect.ownKeys(input).length!==keys.length||
    keys.some(k=>{const d=Object.getOwnPropertyDescriptor(input,k);return !d?.enumerable||!("value" in d);}))throw Error("Choose the exact stored source revision.");
  const r=Object.freeze({...input});
  if(![r.projectId,r.taskId,r.sourceId,r.revisionId].every(id=>typeof id==="string"&&/^[a-zA-Z0-9_-]{1,128}$/.test(id))||
    !Number.isSafeInteger(r.size)||r.size<0||r.size>limits.maxBytes||typeof r.sha256!=="string"||!/^[a-f0-9]{64}$/.test(r.sha256)||
    workSourceMimeType(r.name)!==r.mimeType)throw Error("Choose the exact stored source revision.");
  return r;
}
async function readLines(bytes:Uint8Array,sha256:string,signal:AbortSignal):Promise<PreparedContent>{
  signal.throwIfAborted();
  const copy=Uint8Array.from(bytes);
  const worker=new Worker(require.resolve("./sourcePreparationWorker"),{
    workerData:{kind:"work-source-prepare",bytes:copy.buffer,sha256,limits},transferList:[copy.buffer],
    resourceLimits:{maxOldGenerationSizeMb:256,maxYoungGenerationSizeMb:32},env:{},execArgv:[],
  });
  let stop:()=>void;
  try{
    return await new Promise<PreparedContent>((resolve,reject)=>{
      stop=()=>reject(signal.reason);
      signal.addEventListener("abort",stop,{once:true});
      worker.once("message",({value,error})=>value?resolve(value):reject(Error(error||"Local preparation failed.")));
      worker.once("error",reject);
      worker.once("exit",()=>reject(Error("The local source parser exited before returning coverage.")));
      if(signal.aborted)stop();
    });
  }finally{signal.removeEventListener("abort",stop!);await worker.terminate();}
}
export async function invokePreparation(pin:PreparationPin,entry:PreparationEntry,source:PreparationRevision,host:Host):Promise<PreparationResult>{
  if(pin?.moduleVersion!==version)return prior.invokePreparation(pin,entry,source,host);
  if(pin.moduleId!=="source.prepare"||pin.moduleDigest!==workPreparationModule.digest||!["command","event","model"].includes(entry))throw Error("The approved preparation version is unavailable.");
  const revision=revisionOf(source);
  const moduleDigest=pin.moduleDigest;
  const signal=AbortSignal.any([host.signal,AbortSignal.timeout(limits.timeoutMs)]);
  const allows=()=>host.allows(revision)===true;
  return performScopedOperation({...noToolAuthority,signal,allows},"source.prepare",{revisionId:revision.revisionId},async()=>{
    const bytes=host.read(revision);
    if(!(bytes instanceof Uint8Array)||bytes.length!==revision.size)throw Error("Source bytes differ from the selected revision.");
    if(active)throw Error("The local source parser is busy.");
    active=true;
    let parsed:PreparedContent;
    try{parsed=await readLines(bytes,revision.sha256,signal);}finally{active=false;}
    signal.throwIfAborted();
    if(!allows()||parsed.byteLength!==revision.size||parsed.sourceSha256!==revision.sha256)throw Error("The source or preparation grant changed.");
    const {projectId,taskId,sourceId,revisionId}=revision;
    for(const unit of parsed.units)Object.freeze(unit);
    Object.freeze(parsed.units);Object.freeze(parsed.coverage);
    const result:PreparationResult=Object.freeze({...parsed,format:1,moduleId:"source.prepare",moduleVersion:version,moduleDigest,
      scope:Object.freeze({projectId,taskId,sourceId,revisionId}),mimeType:revision.mimeType});
    issued.set(result,revision);
    return result;
  });
}
export function assertInstalledPreparationResult(revision:PreparationRevision,result:PreparationResult):void{
  if(result.moduleVersion!==version)return prior.assertInstalledPreparationResult(revision,result);
  if(!issued.has(result)||!isDeepStrictEqual(issued.get(result),revision))throw Error("Preparation result does not belong to this revision.");
}
export const requestPreparationProposal:typeof prior.requestPreparationProposal=async(pin,source,route,control,allows,manager)=>{
  if(pin.moduleVersion!==version)return prior.requestPreparationProposal(pin,source,route,control,allows,manager);
  const target=revisionOf(source);
  const authorized=()=>pin.moduleId==="source.prepare"&&pin.moduleDigest===workPreparationModule.digest&&allows(target)===true;
  control.assertLive();control.signal.throwIfAborted();
  if(!authorized())throw Error("The preparation proposal is outside the approved scope.");
  const accepted=await manager.proposePreparation(route,target.revisionId,control,authorized);
  control.assertLive();control.signal.throwIfAborted();
  if(!authorized())throw Error("The preparation scope changed.");
  return accepted;
};
