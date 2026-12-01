import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";
import type { RunControl } from "../agent/runControl";
import { toolArguments } from "../agent/invocation";
import type { ChatMessage, ToolSpec } from "../ipc";
import type { PreparationEntry, PreparationPin } from "../preparationPolicyTypes";
import type { PreparationResult, PreparationRevision } from "../preparationTypes";
import type { ConnectionManager } from "../store/connection";
import { workSourceMimeType, type WorkRoute } from "../workTypes";
import { assertPreparedResult, prepareWorkSource, sourcePreparationModule as legacy } from "./sourcePreparation";

const version="1.1.0";
const wireName="source_prepare";
const eligibility=Object.freeze({
  workspace:"Work",event:"source.attached",command:"Prepare",model:wireName,
  requires:"Exact enabled entry, live task and revision grant, current binding and installed module pin",
});
const outputSchema=Object.freeze({...legacy.outputSchema,properties:Object.freeze({
  ...legacy.outputSchema.properties,moduleVersion:Object.freeze({const:version}),
})});
let digest:string|undefined;
// Copy catalog fields without opening the installed parser files on ordinary Chat startup.
const {digest:legacyDigestProperty,...legacyProperties}=Object.getOwnPropertyDescriptors(legacy);
const parserDefinition=Object.defineProperties({},legacyProperties) as Omit<typeof legacy,"digest">;
export const currentPreparationModule=Object.freeze({
  ...parserDefinition, version, eligibility, outputSchema,
  // The parser has no model dependency. A user can explicitly ask a model on the approved route to propose its invocation.
  proposal:Object.freeze({tool:wireName,allowedMetadata:"revisionId",maximumModelCalls:1,returnToModel:false}),
  get digest(){
    return digest??=createHash("sha256").update(legacy.digest).update("\0")
      .update(readFileSync(__filename,"utf8").replace(/\r\n/g,"\n")).digest("hex");
  },
});

export function installedPreparationModule(moduleVersion:string,moduleDigest:string) {
  return [currentPreparationModule,legacy].find(item=>item.version===moduleVersion && item.digest===moduleDigest);
}

function eligible(pin:PreparationPin,entry:PreparationEntry) {
  if (!pin || pin.moduleId!==legacy.id || !["command","model","event"].includes(entry)) return false;
  const installed=installedPreparationModule(pin.moduleVersion,pin.moduleDigest);
  return installed===currentPreparationModule || (entry==="event" && installed===legacy);
}

type PreparationHost=Parameters<typeof prepareWorkSource>[1];
const originals=new WeakMap<PreparationResult,PreparationResult>();

/** All entries execute the same bounded CPU worker, including its live checks before opening and after parsing. */
export async function invokePreparation(pin:PreparationPin,entry:PreparationEntry,revision:PreparationRevision,host:PreparationHost):Promise<PreparationResult> {
  const snapshot=Object.freeze({...pin});
  if (!eligible(snapshot,entry)) throw Error("This preparation entry is unavailable for the approved module version.");
  const target=approvedRevision(revision);
  const result=await prepareWorkSource(target,host);
  host.signal.throwIfAborted();
  if (host.allows(target)!==true) throw Error("The preparation scope changed before publication.");
  if (snapshot.moduleVersion===legacy.version) return result;
  const issued=Object.freeze({...result,moduleVersion:currentPreparationModule.version,moduleDigest:currentPreparationModule.digest});
  originals.set(issued,result);
  return issued;
}

export function assertInstalledPreparationResult(revision:PreparationRevision,result:PreparationResult):void {
  assertPreparedResult(revision,originals.get(result)??result);
}

const ids=["projectId","taskId","sourceId","revisionId"] as const;
const idPattern=/^[a-zA-Z0-9_-]{1,128}$/;
const revisionFields=[...ids,"name","mimeType","size","sha256"] as const;
function approvedRevision(input:PreparationRevision):Readonly<PreparationRevision> {
  const proto=input && Object.getPrototypeOf(input);
  if (!input || (proto!==Object.prototype && proto!==null) || Reflect.ownKeys(input).length!==revisionFields.length ||
      revisionFields.some(key=>{const d=Object.getOwnPropertyDescriptor(input,key);return !d?.enumerable || !("value" in d);})) {
    throw Error("Choose the exact stored source revision.");
  }
  const revision=Object.freeze({...input});
  if (ids.some(key=>typeof revision[key]!=="string" || !idPattern.test(revision[key])) ||
      typeof revision.sha256!=="string" || !/^[0-9a-f]{64}$/.test(revision.sha256) ||
      !Number.isSafeInteger(revision.size) || revision.size<0 || revision.size>legacy.limits.maxBytes ||
      workSourceMimeType(revision.name)!==revision.mimeType) throw Error("Choose the exact stored source revision.");
  return revision;
}

/** Wire-compatible alias. The model can choose this revision or decline, never supply a path, route, or executable name. */
export function preparationProposalTool(revisionId:string):ToolSpec {
  if (typeof revisionId!=="string" || !idPattern.test(revisionId)) throw Error("Invalid proposal revision.");
  return {name:wireName,description:"Propose local preparation of this exact source revision.",
    parameters:{type:"object",properties:{revisionId:{type:"string",enum:[revisionId]}},required:["revisionId"],additionalProperties:false}};
}

export function acceptsPreparationProposal(revisionId:string,response:ChatMessage):boolean {
  if (!response.toolCalls?.length) return false;
  const [call]=response.toolCalls;
  if (response.toolCalls.length!==1 || call.name!==wireName || typeof call.id!=="string" || !call.id.trim() || call.id.length>256) {
    throw Error("The model returned an unexpected preparation proposal.");
  }
  const args=toolArguments(call.arguments);
  if (Object.keys(args).length!==1 || !Object.prototype.hasOwnProperty.call(args,"revisionId") || args.revisionId!==revisionId) {
    throw Error("The model proposed a different preparation scope.");
  }
  return true;
}

/** The host checks its exact binding, preset, grant, head and proposal approval every time allows runs. */
export async function requestPreparationProposal(pin:PreparationPin,revision:PreparationRevision,route:WorkRoute,control:RunControl,
  allows:(candidate:PreparationRevision)=>boolean,manager:ConnectionManager):Promise<boolean> {
  const target=approvedRevision(revision), approved=Object.freeze({...pin});
  const allowed=()=>eligible(approved,"model") && allows(target)===true;
  control.assertLive();
  control.signal.throwIfAborted();
  if (!allowed()) throw Error("The preparation proposal is outside the approved scope.");
  const accepted=await manager.proposePreparation(route,target.revisionId,control,allowed);
  control.assertLive();
  control.signal.throwIfAborted();
  if (!allowed()) throw Error("The preparation scope changed before the model proposal could be accepted.");
  return accepted;
}
