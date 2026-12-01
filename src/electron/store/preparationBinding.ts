import type { Database } from "sql.js";
import type { PreparationBindingSettings, PreparationPolicyDraft, PreparationScope } from "../preparationPolicyTypes";
import type { WorkRoute } from "../workTypes";
import {currentPreparationModule} from "../services/preparationInvocation";
import {installedPreparationModule} from "../services/workPreparationCatalog";
import type { AppDb } from "./db";
import { hashed } from "./profileFiles";

type Reader=AppDb|Database;
type Basis=PreparationBindingSettings["provenance"];
type ScopePin=PreparationScope & {moduleVersion:string;moduleDigest:string;policyRevision:number};
type PolicyHistory=PreparationScope & {policyRevision:number;draft:string;granted:number};

function row<T>(db:Reader,query:string,params:unknown[]=[]):T|undefined {
  if ("all" in db) return db.get<T>(query,params);
  const s=db.prepare(query,params);
  try {return s.step()?s.getAsObject() as T:undefined;} finally {s.free();}
}
function table(db:Reader,name:string):boolean {return !!row(db,"SELECT 1 FROM sqlite_master WHERE type='table' AND name=?",[name]);}
function identity(pin:ScopePin):string {
  return "settings_"+hashed(JSON.stringify([1,pin.projectId,pin.taskId,pin.sourceId,pin.revisionId,pin.policyRevision,pin.moduleVersion,pin.moduleDigest]));
}

function install(db:AppDb):void {
  if (table(db,"work_preparation_settings")) return;
  db.run(`CREATE TABLE work_preparation_settings(id TEXT PRIMARY KEY,task_id TEXT NOT NULL,source_id TEXT NOT NULL,
    revision_id TEXT NOT NULL,policy_revision INTEGER NOT NULL,module_digest TEXT NOT NULL,settings_json TEXT NOT NULL,settings_sha256 TEXT NOT NULL)`);
  db.run(`CREATE TABLE work_preparation_settings_jobs(job_id TEXT PRIMARY KEY REFERENCES work_preparation_jobs(id),
    settings_id TEXT NOT NULL REFERENCES work_preparation_settings(id))`);
  db.run("CREATE TRIGGER work_preparation_settings_immutable BEFORE UPDATE ON work_preparation_settings BEGIN SELECT RAISE(ABORT,'Effective binding settings are immutable'); END");
  db.run("CREATE TRIGGER work_preparation_settings_job_immutable BEFORE UPDATE ON work_preparation_settings_jobs BEGIN SELECT RAISE(ABORT,'Preparation evidence bindings are immutable'); END");
}
function saved(db:Reader,id:string):PreparationBindingSettings|undefined {
  if (!table(db,"work_preparation_settings")) return;
  const stored=row<{body:string;digest:string}>(db,"SELECT settings_json AS body,settings_sha256 AS digest FROM work_preparation_settings WHERE id=?",[id]);
  if (!stored) return;
  const settings:PreparationBindingSettings=JSON.parse(stored.body);
  if (hashed(stored.body)!==stored.digest || settings.format!==1 || settings.id!==id || identity(settings)!==id) throw Error("Saved binding settings differ from their accepted digest or scope.");
  return settings;
}
function pinnedRoute(db:Reader,scope:PreparationScope):WorkRoute | null {
  const found=row<{route:string}>(db,`SELECT a.route_json AS route FROM work_assignments a JOIN work_sources s ON s.task_id=a.id AND s.project_id=a.project_id
    JOIN work_revisions r ON r.source_id=s.id WHERE a.id=? AND a.project_id=? AND s.id=? AND r.id=?`,[scope.taskId,scope.projectId,scope.sourceId,scope.revisionId]);
  if (!found) throw Error("The preparation binding does not own this source revision.");
  const r=JSON.parse(found.route) as WorkRoute | null;
  if (!r) return null;
  const destination=new URL(r.destination);
  if (!r.connectionId||!r.modelId||!["openai","anthropic","ollama"].includes(r.protocol)||!/^[a-f0-9]{64}$/.test(r.accountGeneration)||
      !["http:","https:"].includes(destination.protocol)||destination.username||destination.password||destination.search||destination.hash) throw Error("The stored proposal route cannot be identified safely.");
  return {connectionId:r.connectionId,modelId:r.modelId,protocol:r.protocol,destination:r.destination,accountGeneration:r.accountGeneration};
}
export function effectiveBinding(db:Reader,pin:ScopePin,policy:Pick<PreparationPolicyDraft,"preset"|"modelEnabled"|"suggestLocal"|"paused"|"notifyOnCompletion">,granted:boolean,provenance:Basis):PreparationBindingSettings|undefined {
  const id=identity(pin),stored=saved(db,id);
  if (stored) return stored;
  const module=installedPreparationModule(pin.moduleVersion,pin.moduleDigest);
  if (!module) return;
  const proposal="proposal" in module && granted && policy.modelEnabled && !policy.paused &&
    (policy.preset==="automatic" || policy.preset==="suggest" && policy.suggestLocal);
  const route=proposal?pinnedRoute(db,pin):null;
  const {maxBytes,maxLineBytes,maxLines,timeoutMs,concurrency}=module.limits;
  const {taskId,projectId,sourceId,revisionId,moduleVersion,moduleDigest,policyRevision}=pin;
  return {id,format:1,provenance,taskId,projectId,sourceId,revisionId,moduleId:"source.prepare",moduleVersion,moduleDigest,policyRevision,
    debounceMs:0,cooldownMs:0,coalescing:"source-revision-module",workerConcurrency:concurrency,timeoutMs,maxSourceBytes:maxBytes,maxLineBytes,maxLines,
    maxResultUnits:(module.outputSchema.properties as Record<string,{maxItems:number}>).units.maxItems,
    extraction:{destination:"local",maxModelCalls:module.cost.modelCalls,maxNetworkRequests:module.cost.networkRequests},
    proposal:route?{requiresExplicitRequest:true,maxModelCalls:currentPreparationModule.proposal.maximumModelCalls,route}:
      {requiresExplicitRequest:true,maxModelCalls:0},resultLocation:"local-work-database",notification:policy.notifyOnCompletion?"in-app":"activity"};
}
function persist(db:AppDb,settings:PreparationBindingSettings):void {
  const body=JSON.stringify(settings);
  db.run(`INSERT OR IGNORE INTO work_preparation_settings(id,task_id,source_id,revision_id,policy_revision,module_digest,settings_json,settings_sha256)
    VALUES(?,?,?,?,?,?,?,?)`,[settings.id,settings.taskId,settings.sourceId,settings.revisionId,settings.policyRevision,settings.moduleDigest,body,hashed(body)]);
}
export function savePolicyBinding(db:AppDb,scope:PreparationScope,draft:PreparationPolicyDraft,revision:number,granted:boolean,provenance:Basis):void {
  install(db);
  const settings=effectiveBinding(db,{...scope,moduleVersion:draft.moduleVersion,moduleDigest:draft.moduleDigest,policyRevision:revision},draft,granted,provenance);
  if (settings) persist(db,settings);
}
const legacy={preset:"automatic",modelEnabled:false,suggestLocal:false,paused:false} as const;
function scopeForJob(db:Reader,jobId:string):ScopePin|undefined {
  return row<ScopePin>(db,`SELECT e.project_id AS projectId,j.task_id AS taskId,e.source_id AS sourceId,j.revision_id AS revisionId,
    j.module_version AS moduleVersion,j.module_digest AS moduleDigest,0 AS policyRevision FROM work_preparation_jobs j JOIN work_attachment_events e
    ON e.id=j.event_id AND e.task_id=j.task_id AND e.revision_id=j.revision_id WHERE j.id=?`,[jobId]);
}
function fromJob(db:Reader,jobId:string,legacyBasis:Basis):PreparationBindingSettings|undefined {
  const scope=scopeForJob(db,jobId);
  if (!scope) return;
  if (table(db,"work_preparation_origins")) {
    const original=row<{revision:number}>(db,"SELECT policy_revision AS revision FROM work_preparation_origins WHERE job_id=?",[jobId]);
    if (original) {
      const h=row<{draft:string;granted:number}>(db,"SELECT draft_json AS draft,granted FROM work_preparation_policy_revisions WHERE task_id=? AND revision_id=? AND policy_revision=?",
        [scope.taskId,scope.revisionId,original.revision]);
      if (!h) return;
      const draft=JSON.parse(h.draft) as PreparationPolicyDraft;
      if (draft.moduleVersion!==scope.moduleVersion || draft.moduleDigest!==scope.moduleDigest) return;
      return effectiveBinding(db,{...scope,policyRevision:original.revision},draft,!!h.granted,"reconstructed-policy");
    }
  }
  // Before policy revisions were introduced, the only installed binding was the native v1.0 local attachment trigger.
  if (scope.moduleVersion==="1.0.0") return effectiveBinding(db,scope,legacy,true,legacyBasis);
}
export function jobBinding(db:Reader,jobId:string):PreparationBindingSettings|undefined {
  const link=table(db,"work_preparation_settings_jobs")&&row<{id:string}>(db,"SELECT settings_id AS id FROM work_preparation_settings_jobs WHERE job_id=?",[jobId]);
  if (link) {
    const settings=saved(db,link.id);
    const scope=scopeForJob(db,jobId);
    const origin=table(db,"work_preparation_origins") && row<{revision:number}>(db,"SELECT policy_revision AS revision FROM work_preparation_origins WHERE job_id=?",[jobId]);
    if (!settings || !scope || identity({...scope,policyRevision:origin?origin.revision:0})!==settings.id) throw Error("The preparation receipt is missing its scoped binding settings.");
    return settings;
  }
  return fromJob(db,jobId,"legacy-defaults");
}
export function sealJobBinding(db:AppDb,jobId:string,legacyBasis:Basis="recorded"):void {
  install(db);
  const settings=fromJob(db,jobId,legacyBasis);
  if (!settings) return;
  persist(db,settings);
  db.run("INSERT OR IGNORE INTO work_preparation_settings_jobs(job_id,settings_id) VALUES(?,?)",[jobId,settings.id]);
}
/** Called inside the startup recovery transaction. Unsupported historic digests remain unproved. */
export function recoverBindingSettings(db:AppDb):void {
  install(db);
  if (table(db,"work_preparation_policy_revisions")) {
    for (const h of db.all<PolicyHistory>(`SELECT s.project_id AS projectId,s.task_id AS taskId,s.id AS sourceId,h.revision_id AS revisionId,h.policy_revision AS policyRevision,
      h.draft_json AS draft,h.granted FROM work_preparation_policy_revisions h JOIN work_sources s ON s.task_id=h.task_id
      JOIN work_revisions r ON r.id=h.revision_id AND r.source_id=s.id WHERE NOT EXISTS(SELECT 1 FROM work_preparation_settings a
        WHERE a.task_id=h.task_id AND a.revision_id=h.revision_id AND a.policy_revision=h.policy_revision AND a.module_digest=json_extract(h.draft_json,'$.moduleDigest'))`)) {
      savePolicyBinding(db,h,JSON.parse(h.draft),h.policyRevision,!!h.granted,"reconstructed-policy");
    }
  }
  for (const job of db.all<{id:string}>(`SELECT j.id FROM work_preparation_jobs j LEFT JOIN work_preparation_settings_jobs s ON s.job_id=j.id WHERE s.job_id IS NULL`)) sealJobBinding(db,job.id,"legacy-defaults");
}
