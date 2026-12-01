import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";
import { Worker } from "node:worker_threads";
import { performance } from "node:perf_hooks";
import { noToolAuthority, performScopedOperation } from "../agent/invocation";
import type { ModuleExecutionBackend, ModulePackageForm, PreparationRevision, PreparedContent, PreparationResult } from "../preparationTypes";
import { WORK_SOURCE_MAX_BYTES, workSourceMimeType } from "../workTypes";

const limits=Object.freeze({maxBytes:WORK_SOURCE_MAX_BYTES,maxLineBytes:16*1024,maxLines:2048,timeoutMs:5000,concurrency:1});
const identifier={type:"string",pattern:"^[a-zA-Z0-9_-]{1,128}$"};
const hashSchema={type:"string",pattern:"^[a-f0-9]{64}$"};
const count={type:"integer",minimum:0,maximum:limits.maxBytes};
const media={enum:["text/plain","text/markdown"]};
const scopeProperties={projectId:identifier,taskId:identifier,sourceId:identifier,revisionId:identifier};
function record(properties:Record<string,object>) {
  return {type:"object",required:Object.keys(properties),properties,additionalProperties:false};
}
const span={unitId:{type:"string",pattern:"^L[1-9][0-9]*(-L[1-9][0-9]*)?$"},
  firstLine:{...count,minimum:1},lastLine:{...count,minimum:1},byteStart:count,byteEnd:count,sha256:hashSchema};
const unitSchema={oneOf:[
  record({...span,status:{const:"extracted"},text:{type:"string",maxLength:limits.maxLineBytes}}),
  record({...span,status:{const:"blank"}}),
  record({...span,status:{const:"skipped"},reason:{enum:["invalid-utf8","binary-control","line-byte-limit","unit-limit"]}}),
]};
const definition={
  id:"source.prepare", version:"1.0.0", origin:"Browser Chat built-in", license:"MIT",
  description:"Extract UTF-8 text or Markdown into numbered source lines and report coverage.",
  hostCompatibility:{api:"work-preparation",minimum:1,maximum:1,schema:2},
  form:"native-function" satisfies ModulePackageForm, executor:"native" satisfies ModuleExecutionBackend,
  operations:["source.prepare"], supportedMedia:["text/plain","text/markdown"],
  inputSchema:record({...scopeProperties,name:{type:"string",maxLength:255},mimeType:media,size:count,sha256:hashSchema}),
  outputSchema:record({format:{const:1},moduleId:{const:"source.prepare"},moduleVersion:{const:"1.0.0"},moduleDigest:hashSchema,
    scope:record(scopeProperties),mimeType:media,sourceSha256:hashSchema,byteLength:count,status:{enum:["success","partial"]},
    coverage:record({totalLines:count,extractedLines:count,blankLines:count,skippedLines:count}),
    units:{type:"array",maxItems:limits.maxLines+1,items:unitSchema}}),
  locators:{lines:"1-based inclusive",byteOffsets:"0-based half-open",encoding:"UTF-8",lineBreaks:["LF","CRLF","CR"]},
  dependencies:{runtime:"Bundled Node worker_threads and crypto",requiredModels:[],requiredServices:[],externalPackages:[]},
  resources:{source:"exact immutable revision",destination:"local",credentials:[],network:[]},
  effects:{reads:["selected source bytes"],writes:["local derived text, coverage and receipt through main"],external:[],undo:"original bytes preserved"},
  limits, cost:{modelCalls:0,networkRequests:0}, retry:"idempotent within the approved source and module revision",
  eligibility:{workspace:"Work",event:"source.attached",requires:"live local preparation grant and enabled binding",command:false,model:false},
  activity:{status:"Preparing selected source",card:"Source coverage",notification:"Work activity"},
} as const;

let installedDigest:string|undefined;
/** Hash the installed implementation and contract, including the parser worker. */
function moduleDigest():string {
  if (!installedDigest) {
    const hash=createHash("sha256").update(JSON.stringify(definition));
    for (const path of [__filename,require.resolve("./sourcePreparationWorker"),require.resolve("../workTypes")]) {
      hash.update("\0").update(readFileSync(path,"utf8").replace(/\r\n/g,"\n"));
    }
    installedDigest=hash.digest("hex");
  }
  return installedDigest;
}

function freezeDefinition(value:object):void {
  for (const child of Object.values(value)) if (child && typeof child==="object" && !Object.isFrozen(child)) freezeDefinition(child);
  Object.freeze(value);
}
freezeDefinition(definition);
export const nativeWorkCatalog=Object.freeze({
  "source.prepare":Object.freeze({...definition,get digest(){return moduleDigest();}}),
});
export const sourcePreparationModule=nativeWorkCatalog["source.prepare"];

interface PreparationHost {
  signal:AbortSignal;
  allows(revision:PreparationRevision):boolean;
  read(revision:PreparationRevision):Uint8Array;
}

let parserBusy=false;
const issued=new WeakMap<PreparationResult,Readonly<PreparationRevision>>();
const ids=["projectId","taskId","sourceId","revisionId"] as const;
const revisionFields=[...ids,"name","mimeType","size","sha256"] as const;

function exactRevision(input:PreparationRevision):Readonly<PreparationRevision> {
  const prototype=input && Object.getPrototypeOf(input);
  if (!input || (prototype!==Object.prototype && prototype!==null) ||
      Reflect.ownKeys(input).length!==revisionFields.length || revisionFields.some(key=>{
        const property=Object.getOwnPropertyDescriptor(input,key);
        return !property?.enumerable || !Object.prototype.hasOwnProperty.call(property,"value");
      })) throw Error("Choose an exact stored source revision.");
  const r=Object.freeze({...input});
  if (ids.some(key=>typeof r[key]!=="string" || !/^[a-zA-Z0-9_-]{1,128}$/.test(r[key])) ||
      !Number.isSafeInteger(r.size) || r.size<0 || r.size>limits.maxBytes ||
      typeof r.sha256!=="string" || !/^[a-f0-9]{64}$/.test(r.sha256) || r.mimeType!==workSourceMimeType(r.name)) {
    throw Error("Choose an exact stored source revision.");
  }
  return r;
}

function extract(bytes:ArrayBuffer,sha256:string,signal:AbortSignal):Promise<PreparedContent> {
  signal.throwIfAborted();
  return new Promise((resolve,reject)=>{
    const worker=new Worker(require.resolve("./sourcePreparationWorker"),{
      workerData:{kind:"work-source-prepare",bytes,sha256,limits},transferList:[bytes],
      resourceLimits:{maxOldGenerationSizeMb:48,maxYoungGenerationSizeMb:12,stackSizeMb:2},env:{},execArgv:[],
    });
    let finished=false;
    const finish=(done:()=>void)=>{
      if (finished) return;
      finished=true;
      signal.removeEventListener("abort",cancel);
      void worker.terminate().then(()=>signal.aborted?reject(signal.reason):done(),reject);
    };
    const cancel=()=>finish(()=>reject(signal.reason));
    signal.addEventListener("abort",cancel,{once:true});
    worker.once("message",(reply:{value?:PreparedContent;error?:string})=>finish(()=>{
      if (reply.value) resolve(reply.value);
      else reject(Error(reply.error || "Source preparation failed."));
    }));
    worker.once("error",()=>finish(()=>reject(Error("The local source parser could not run."))));
    worker.once("exit",()=>finish(()=>reject(Error("The local source parser stopped without a result."))));
  });
}

/** Only immutable results from this installed module can enter the preparation journal. */
export function assertPreparedResult(revision:PreparationRevision,result:PreparationResult):void {
  const original=issued.get(result);
  if (!original || revisionFields.some(key=>original[key]!==revision[key])) throw Error("Preparation result does not belong to the selected revision.");
}

export async function prepareWorkSource(input:PreparationRevision,host:PreparationHost):Promise<PreparationResult> {
  const revision=exactRevision(input);
  const deadline=performance.now()+limits.timeoutMs;
  const signal=AbortSignal.any([host.signal,AbortSignal.timeout(limits.timeoutMs)]);
  const allowed=()=>{
    signal.throwIfAborted();
    if (performance.now()>=deadline) throw Error("Local source preparation timed out.");
    return host.allows(revision)===true;
  };
  const result=await performScopedOperation({...noToolAuthority,signal,allows:allowed},definition.id,{revisionId:revision.revisionId},async()=>{
    if (parserBusy) throw Error("The local source parser is busy.");
    parserBusy=true;
    try {
      const bytes=host.read(revision);
      if (!(bytes instanceof Uint8Array) || bytes.byteLength!==revision.size) throw Error("Source bytes differ from the selected revision.");
      if (!allowed()) throw Error("The preparation grant changed before parsing.");
      // The worker receives an owned snapshot. No shared Buffer pool, file handle or capability crosses the boundary.
      const copy=new Uint8Array(bytes.byteLength);
      copy.set(bytes);
      const parsed=await extract(copy.buffer,revision.sha256,signal);
      if (parsed.sourceSha256!==revision.sha256 || parsed.byteLength!==revision.size) throw Error("The parser returned a different revision.");
      const {projectId,taskId,sourceId,revisionId}=revision;
      const receipt:PreparationResult={...parsed,format:1,moduleId:definition.id,moduleVersion:definition.version,moduleDigest:moduleDigest(),
        scope:Object.freeze({projectId,taskId,sourceId,revisionId}),mimeType:revision.mimeType};
      for (const unit of receipt.units) Object.freeze(unit);
      Object.freeze(receipt.units);Object.freeze(receipt.coverage);
      return Object.freeze(receipt);
    } finally { parserBusy=false; }
  });
  if (!allowed()) throw Error("The preparation grant changed before publication.");
  issued.set(result,revision);
  return result;
}
