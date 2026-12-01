import type { WorkRoute } from "./workTypes";

export type PreparationEntry="command"|"model"|"event";
export type PreparationPreset="manual"|"suggest"|"automatic"|"off";
export interface PreparationPolicyDraft {
  preset:PreparationPreset;
  commandEnabled:boolean;
  modelEnabled:boolean;
  eventEnabled:boolean;
  suggestLocal:boolean;
  paused:boolean;
  moduleVersion:string;
  moduleDigest:string;
  expiresAt?:string;
  notifyOnCompletion?:boolean;
}
export interface PreparationPin {moduleId:"source.prepare";moduleVersion:string;moduleDigest:string}
export interface PreparationScope {projectId:string;taskId:string;sourceId:string;revisionId:string}
export interface PreparationSuggestion {id:string;reason:string;operation:"source.prepare";destination:"local";sourceName:string;expectedModelCalls:0;expectedExternalRequests:0}
export interface PreparationPolicyView extends PreparationScope,PreparationPolicyDraft {
  policyRevision:number;granted:boolean;moduleId:"source.prepare";versions:PreparationPin[];suggestion?:PreparationSuggestion;
  effective?:PreparationBindingSettings;
}
export interface PreparationConfigureInput extends PreparationPolicyDraft {
  taskId:string;revisionId:string;expectedPolicyRevision:number;granted:boolean;running:"finish"|"cancel";
}
export interface PreparationRequest extends PreparationScope {clientIntentId:string;expectedPolicyRevision:number;moduleDigest:string;destination?:"local"}
export interface PreparationAdmission {status:"queued"|"reused"|"suggested"|"denied";reason:string;jobId?:string}
export interface PreparationOrigin extends PreparationScope,PreparationPin {
  entry:PreparationEntry;preset:PreparationPreset;policyRevision:number;causeId:string;grantId:string;
  bindingSettingsId?:string;
}

export interface PreparationBindingSettings extends PreparationScope,PreparationPin {
  id:string;format:1;policyRevision:number;
  provenance:"recorded"|"reconstructed-policy"|"legacy-defaults"|"unbound-defaults";
  debounceMs:0;cooldownMs:0;coalescing:"source-revision-module";
  workerConcurrency:number;timeoutMs:number;maxSourceBytes:number;maxLineBytes:number;maxLines:number;maxResultUnits:number;
  extraction:{destination:"local";maxModelCalls:0;maxNetworkRequests:0};
  proposal:{requiresExplicitRequest:true;maxModelCalls:0|1;route?:WorkRoute};
  resultLocation:"local-work-database";notification:"activity"|"in-app";
}
