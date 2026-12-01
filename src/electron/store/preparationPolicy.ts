import { randomUUID } from "node:crypto";
import type { Database } from "sql.js";
import type { PreparationAdmission,PreparationEntry,PreparationOrigin,PreparationPin,PreparationPolicyDraft,PreparationPolicyView,PreparationRequest,PreparationScope } from "../preparationPolicyTypes";
import { currentPreparationModule } from "../services/preparationInvocation";
import {workPreparationModule,installedPreparationModule} from "../services/workPreparationCatalog";
import { sourcePreparationModule } from "../services/sourcePreparation";
import type { AppDb } from "./db";
import { hashed } from "./profileFiles";
import { effectiveBinding, savePolicyBinding, sealJobBinding } from "./preparationBinding";

const now=()=>new Date().toISOString();
export const policyInstalled=(db:AppDb)=>!!db.get("SELECT 1 FROM sqlite_master WHERE type='table' AND name='work_preparation_policy'");
export const liveGrants=(query:string,withPolicy:boolean)=>withPolicy?query.replaceAll("work_preparation_grants","work_live_preparation_grants"):query;
export function preparationPins():PreparationPin[] {
  return [workPreparationModule,currentPreparationModule,sourcePreparationModule].map(module=>({moduleId:"source.prepare",moduleVersion:module.version,moduleDigest:module.digest}));
}
export function canonicalDraft(input:PreparationPolicyDraft,requireInstalled=true):PreparationPolicyDraft {
  const keys=["preset","commandEnabled","modelEnabled","eventEnabled","suggestLocal","paused","moduleVersion","moduleDigest"] as const;
  if (!input || Object.keys(input).some(k=>k!=="expiresAt"&&k!=="notifyOnCompletion"&&!keys.some(key=>key===k)) || !keys.every(k=>Object.prototype.hasOwnProperty.call(input,k)) ||
      (input.notifyOnCompletion!==undefined && typeof input.notifyOnCompletion!=="boolean") ||
      !["off","manual","suggest","automatic"].includes(input.preset) ||
      ![input.commandEnabled,input.modelEnabled,input.eventEnabled,input.suggestLocal,input.paused].every(v=>typeof v==="boolean") ||
      typeof input.moduleVersion!=="string"||!input.moduleVersion||input.moduleVersion.length>64||!/^[0-9a-f]{64}$/.test(input.moduleDigest)||
      (requireInstalled&&!installedPreparationModule(input.moduleVersion,input.moduleDigest))) throw Error("Choose an installed preparation version and valid channels.");
  if (input.moduleVersion===sourcePreparationModule.version && (input.modelEnabled || input.commandEnabled)) throw Error("The original parser contract only permits attachment events. Approve version 1.1 for other channels.");
  if (input.expiresAt!==undefined && (typeof input.expiresAt!=="string" || !/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{3}Z$/.test(input.expiresAt) ||
    !Number.isFinite(Date.parse(input.expiresAt)) || new Date(input.expiresAt).toISOString()!==input.expiresAt)) throw Error("Choose a valid UTC expiration for this permission.");
  return {...Object.fromEntries(keys.map(k=>[k,input[k]])),...(input.expiresAt?{expiresAt:input.expiresAt}:{}),
    ...(input.notifyOnCompletion?{notifyOnCompletion:true}:{})} as unknown as PreparationPolicyDraft;
}
/** Make room for independent immutable pins on one task without rewriting its existing jobs or receipts. Caller owns transaction. */
export function installPolicies(db:AppDb):void {
  if (policyInstalled(db)) return;
  const current=db.get<{sql:string}>("SELECT sql FROM sqlite_master WHERE type='table' AND name='work_preparation_bindings'");
  if (!current) throw Error("The preparation journal is missing.");
  if (current.sql.includes("task_id TEXT NOT NULL UNIQUE")) {
    db.run(current.sql.replace("work_preparation_bindings","work_preparation_bindings_p15").replace("task_id TEXT NOT NULL UNIQUE","task_id TEXT NOT NULL"));
    db.run("INSERT INTO work_preparation_bindings_p15 SELECT * FROM work_preparation_bindings");
    db.run("PRAGMA defer_foreign_keys=ON");
    db.run("DROP TABLE work_preparation_bindings");
    db.run("ALTER TABLE work_preparation_bindings_p15 RENAME TO work_preparation_bindings");
    if (db.get("PRAGMA foreign_key_check('work_preparation_jobs')")) throw Error("The original preparation job lost its binding.");
  }
  for (const sql of [
    "CREATE INDEX IF NOT EXISTS work_binding_scope ON work_preparation_bindings(task_id,revision_id)",
    `CREATE TABLE work_preparation_policy(task_id TEXT NOT NULL,revision_id TEXT NOT NULL,policy_revision INTEGER NOT NULL,
      draft_json TEXT NOT NULL,suggestion_id TEXT,PRIMARY KEY(task_id,revision_id))`,
    `CREATE TABLE work_preparation_policy_revisions(task_id TEXT NOT NULL,revision_id TEXT NOT NULL,policy_revision INTEGER NOT NULL,
      draft_json TEXT NOT NULL,granted INTEGER NOT NULL,changed_at TEXT NOT NULL,PRIMARY KEY(task_id,revision_id,policy_revision))`,
    `CREATE TABLE work_preparation_admissions(task_id TEXT NOT NULL,revision_id TEXT NOT NULL,entry TEXT NOT NULL,client_key TEXT NOT NULL,
      request_hash TEXT NOT NULL,status TEXT NOT NULL,reason TEXT NOT NULL,job_id TEXT,created_at TEXT NOT NULL,
      PRIMARY KEY(task_id,entry,client_key))`,
    `CREATE TABLE work_preparation_origins(job_id TEXT PRIMARY KEY REFERENCES work_preparation_jobs(id),entry TEXT NOT NULL,cause_id TEXT NOT NULL,
      grant_id TEXT NOT NULL,policy_revision INTEGER NOT NULL,preset TEXT NOT NULL)`,
    "CREATE TABLE work_preparation_finish(job_id TEXT PRIMARY KEY REFERENCES work_preparation_jobs(id),generation INTEGER NOT NULL,expires_at TEXT)",
    `CREATE VIEW work_live_preparation_grants AS SELECT g.* FROM work_preparation_grants g
      LEFT JOIN work_preparation_policy p ON p.task_id=g.task_id AND p.revision_id=g.revision_id
      WHERE json_extract(p.draft_json,'$.expiresAt') IS NULL OR json_extract(p.draft_json,'$.expiresAt')>strftime('%Y-%m-%dT%H:%M:%fZ','now')`,
    "CREATE TRIGGER work_preparation_origin_immutable BEFORE UPDATE ON work_preparation_origins BEGIN SELECT RAISE(ABORT,'Preparation authority is immutable'); END",
  ]) db.run(sql);
}

type PolicyRow={draft_json:string;policy_revision:number;suggestion_id:string|null};
export function readPolicy(db:AppDb,taskId:string):PreparationPolicyView {
  const scope=db.get<PreparationScope&{name:string;granted:number}>(`SELECT s.project_id AS projectId,s.task_id AS taskId,s.id AS sourceId,
    s.selected_revision AS revisionId,s.name,g.task_id IS NOT NULL AS granted FROM work_sources s LEFT JOIN work_preparation_grants g
    ON g.project_id=s.project_id AND g.task_id=s.task_id AND g.source_id=s.id AND g.revision_id=s.selected_revision WHERE s.task_id=?`,[taskId]);
  if (!scope) throw Error("Unknown Work assignment.");
  const row=policyInstalled(db)&&db.get<PolicyRow>("SELECT * FROM work_preparation_policy WHERE task_id=? AND revision_id=?",[taskId,scope.revisionId]);
  const hasBindings=!!db.get("SELECT 1 FROM sqlite_master WHERE type='table' AND name='work_preparation_bindings'");
  const old=!row&&hasBindings&&db.get<{enabled:number;module_version:string;module_digest:string}>(`SELECT enabled,module_version,module_digest FROM work_preparation_bindings
    WHERE task_id=? AND revision_id=? ORDER BY rowid DESC LIMIT 1`,[taskId,scope.revisionId]);
  const draft:PreparationPolicyDraft=row?JSON.parse(row.draft_json):{preset:old&&old.enabled?"automatic":"manual",commandEnabled:false,modelEnabled:false,
    eventEnabled:!!(old&&old.enabled),suggestLocal:false,paused:false,moduleVersion:old?old.module_version:sourcePreparationModule.version,moduleDigest:old?old.module_digest:sourcePreparationModule.digest};
  const {name,granted,...subject}=scope;
  const policyRevision=row?row.policy_revision:0;
  const effective=effectiveBinding(db,{...subject,moduleVersion:draft.moduleVersion,moduleDigest:draft.moduleDigest,policyRevision},
    draft,!!granted,row?"reconstructed-policy":old?"legacy-defaults":"unbound-defaults");
  return {...subject,...draft,granted:!!granted&&(!draft.expiresAt||Date.parse(draft.expiresAt)>Date.now()),policyRevision,moduleId:"source.prepare",versions:preparationPins(),effective,
    ...(row&&row.suggestion_id?{suggestion:{id:row.suggestion_id,reason:"Only source metadata was prepared. Prepare this revision locally to read its lines.",
      operation:"source.prepare",destination:"local",sourceName:name,expectedModelCalls:0,expectedExternalRequests:0}}:{})};
}
export function writePolicy(db:AppDb,scope:PreparationScope,draft:PreparationPolicyDraft,revision:number) {
  const granted=!!db.get("SELECT 1 FROM work_preparation_grants WHERE project_id=? AND task_id=? AND source_id=? AND revision_id=?",[scope.projectId,scope.taskId,scope.sourceId,scope.revisionId]);
  db.run("INSERT INTO work_preparation_policy_revisions(task_id,revision_id,policy_revision,draft_json,granted,changed_at) VALUES(?,?,?,?,?,?)",[scope.taskId,scope.revisionId,revision,JSON.stringify(draft),granted?1:0,now()]);
  db.run(`INSERT INTO work_preparation_policy(task_id,revision_id,policy_revision,draft_json,suggestion_id) VALUES(?,?,?,?,NULL)
    ON CONFLICT(task_id,revision_id) DO UPDATE SET policy_revision=excluded.policy_revision,draft_json=excluded.draft_json,suggestion_id=NULL`,
    [scope.taskId,scope.revisionId,revision,JSON.stringify(draft)]);
  savePolicyBinding(db,scope,draft,revision,granted,"recorded");
}
export function currentScope(scope:PreparationScope,policy:PreparationPolicyView):boolean {
  return scope.projectId===policy.projectId&&scope.taskId===policy.taskId&&scope.sourceId===policy.sourceId&&scope.revisionId===policy.revisionId;
}
export function admissionPolicy(policy:PreparationPolicyView,entry:PreparationEntry):"allow"|"suggested"|"denied" {
  if (policy.expiresAt&&Date.parse(policy.expiresAt)<=Date.now()) return "denied";
  if (policy.preset==="off"||(entry!=="command"&&policy.paused) || !(entry==="command"?policy.commandEnabled:entry==="model"?policy.modelEnabled:policy.eventEnabled)) return "denied";
  if (entry!=="event" && policy.moduleVersion===sourcePreparationModule.version) return "denied";
  if (entry!=="command" && policy.preset==="manual") return "denied";
  if (entry!=="command" && policy.preset==="suggest" && !policy.suggestLocal) return "suggested";
  return policy.granted?"allow":"denied";
}
const refuse=(reason:string):PreparationAdmission=>({status:"denied",reason});
export function admit(db:AppDb,policy:PreparationPolicyView,input:PreparationRequest,entry:PreparationEntry,eventId:string):PreparationAdmission {
  if ((input.destination!==undefined && input.destination!=="local") ||
    Object.keys(input).some(key=>!["projectId","taskId","sourceId","revisionId","clientIntentId","moduleDigest","expectedPolicyRevision","destination"].includes(key))) return refuse("Only the selected source and local preparation destination are authorized.");
  if (!currentScope(input,policy)||input.expectedPolicyRevision!==policy.policyRevision||input.moduleDigest!==policy.moduleDigest) return refuse("The approved source or preparation policy changed.");
  if (!installedPreparationModule(policy.moduleVersion,policy.moduleDigest)) return refuse("The approved preparation version is unavailable. Review the installed packages.");
  if (typeof input.clientIntentId!=="string"||!input.clientIntentId.trim()||input.clientIntentId.length>256) return refuse("Invalid preparation intent.");
  const source=db.get<{kind:string;producer:string;parent_event_id:string|null}>(`SELECT kind,producer,parent_event_id FROM work_attachment_events WHERE id=?
    AND project_id=? AND task_id=? AND source_id=? AND revision_id=?`,[eventId,input.projectId,input.taskId,input.sourceId,input.revisionId]);
  if (!source || source.parent_event_id!==null || !(source.kind==="source.attached"&&source.producer==="user-attachment" ||
      entry!=="event"&&source.kind==="source.selected"&&source.producer==="user-permission")) return refuse("No trusted source event owns this preparation.");
  const key=hashed(input.clientIntentId),fingerprint=hashed(JSON.stringify([input.projectId,input.taskId,input.sourceId,input.revisionId,input.expectedPolicyRevision,input.moduleDigest]));
  const previous=db.get<{request_hash:string;status:PreparationAdmission["status"];reason:string;job_id:string|null}>(
    "SELECT * FROM work_preparation_admissions WHERE task_id=? AND entry=? AND client_key=?",[policy.taskId,entry,key]);
  if (previous) {
    if (previous.request_hash!==fingerprint) return refuse("This preparation intent was already used for another permission.");
    if (previous.job_id) {
      const job=db.get<{state:string}>("SELECT state FROM work_preparation_jobs WHERE id=?",[previous.job_id]);
      if (!job || ["failed","denied","cancelled"].includes(job.state)) return refuse("The earlier preparation stopped; replay cannot restart it.");
      if (job.state==="success" || job.state==="partial") return {status:"reused",reason:"The original preparation already completed.",jobId:previous.job_id};
    }
    return {status:previous.status,reason:previous.reason,...(previous.job_id?{jobId:previous.job_id}:{})};
  }
  const decision=admissionPolicy(policy,entry);
  let result:PreparationAdmission;
  if (decision==="denied") result=refuse("This channel is disabled, paused, or outside the current local grant.");
  else if (decision==="suggested") {
    db.run("UPDATE work_preparation_policy SET suggestion_id=COALESCE(suggestion_id,?) WHERE task_id=? AND revision_id=?",
      ["suggest_"+randomUUID(),policy.taskId,policy.revisionId]);
    result={status:"suggested",reason:"Only metadata was prepared. A direct command can start local extraction."};
  } else {
    const prior=db.get<{id:string;state:string;policy_revision:number}>(`SELECT j.id,j.state,COALESCE(o.policy_revision,0) AS policy_revision FROM work_preparation_jobs j
      LEFT JOIN work_preparation_origins o ON o.job_id=j.id WHERE j.task_id=? AND j.revision_id=? AND j.module_version=? AND j.module_digest=? ORDER BY j.rowid DESC LIMIT 1`,
      [policy.taskId,policy.revisionId,policy.moduleVersion,policy.moduleDigest]);
    if (prior&&["success","partial","queued","running"].includes(prior.state)) result={status:"reused",reason:"Using the existing preparation for this pinned revision.",jobId:prior.id};
    else if (prior&&(entry!=="command"||prior.policy_revision>=policy.policyRevision)) result=refuse("This preparation was stopped. Review its local permission before a new direct request.");
    else {
      const jobId="prepare_"+randomUUID(),bindingId="binding_"+randomUUID(),at=now();
      db.run(`INSERT INTO work_preparation_bindings(id,task_id,project_id,source_id,revision_id,event_kind,module_id,module_version,module_digest,revision,enabled,created_at)
        VALUES(?,?,?,?,?,?,?,?,?,?,1,?)`,[bindingId,policy.taskId,policy.projectId,policy.sourceId,policy.revisionId,source.kind,"source.prepare",policy.moduleVersion,policy.moduleDigest,policy.policyRevision,at]);
      db.run(`INSERT INTO work_preparation_jobs(id,task_id,event_id,binding_id,binding_revision,revision_id,module_id,module_version,module_digest,state,created_at,reason)
        VALUES(?,?,?,?,?,?,?,?,?,'queued',?,'Waiting for local preparation.')`,[jobId,policy.taskId,eventId,bindingId,policy.policyRevision,policy.revisionId,"source.prepare",policy.moduleVersion,policy.moduleDigest,at]);
      const causeId=entry==="event"?eventId:entry==="model"?input.clientIntentId:"command_"+key;
      const grantId="grant_"+hashed(JSON.stringify([policy.projectId,policy.taskId,policy.sourceId,policy.revisionId,policy.moduleDigest,policy.policyRevision]));
      db.run("INSERT INTO work_preparation_origins(job_id,entry,cause_id,grant_id,policy_revision,preset) VALUES(?,?,?,?,?,?)",[jobId,entry,causeId,grantId,policy.policyRevision,policy.preset]);
      sealJobBinding(db,jobId);
      result={status:"queued",reason:"Queued for local preparation.",jobId};
    }
    db.run("UPDATE work_preparation_policy SET suggestion_id=NULL WHERE task_id=? AND revision_id=?",[policy.taskId,policy.revisionId]);
  }
  db.run("INSERT INTO work_preparation_admissions(task_id,revision_id,entry,client_key,request_hash,status,reason,job_id,created_at) VALUES(?,?,?,?,?,?,?,?,?)",
    [policy.taskId,policy.revisionId,entry,key,fingerprint,result.status,result.reason,result.jobId??null,now()]);
  return result;
}
export function originOf(source:Pick<PreparationOrigin,"projectId"|"taskId"|"sourceId"|"revisionId"|"moduleId"|"moduleVersion"|"moduleDigest">&{eventId:string;bindingId:string},
  stored?:{entry:PreparationEntry;cause_id:string;grant_id:string;policy_revision:number;preset:PreparationPolicyDraft["preset"]}):PreparationOrigin {
  const {projectId,taskId,sourceId,revisionId,moduleId,moduleVersion,moduleDigest}=source;
  return {projectId,taskId,sourceId,revisionId,moduleId,moduleVersion,moduleDigest,entry:stored?.entry??"event",preset:stored?.preset??"automatic",
    causeId:stored?.cause_id??source.eventId,policyRevision:stored?.policy_revision??0,grantId:stored?.grant_id??source.bindingId};
}
export type StoredOrigin=Parameters<typeof originOf>[1];
export function archivePolicy(db:Database,taskId:string,revisionId:string) {
  if (!db.exec("SELECT 1 FROM sqlite_master WHERE type='table' AND name='work_preparation_policy'")[0]) return;
  const row=db.exec("SELECT policy_revision,draft_json,suggestion_id FROM work_preparation_policy WHERE task_id=? AND revision_id=?",[taskId,revisionId])[0]?.values[0];
  if (!row) return;
  const revisions=db.exec("SELECT policy_revision,draft_json,granted,changed_at FROM work_preparation_policy_revisions WHERE task_id=? AND revision_id=? ORDER BY policy_revision",
    [taskId,revisionId])[0]?.values??[];
  const source=db.exec("SELECT s.project_id,s.id FROM work_sources s JOIN work_revisions r ON r.source_id=s.id WHERE s.task_id=? AND r.id=?",[taskId,revisionId])[0]?.values[0];
  if (!source) throw Error("The historical preparation policy has no scoped revision.");
  const scope={taskId,revisionId,projectId:String(source[0]),sourceId:String(source[1])};
  const history=revisions.map(([number,raw,granted,changedAt])=>{
    const policyRevision=Number(number),draft:PreparationPolicyDraft=JSON.parse(String(raw));
    const effective=effectiveBinding(db,{...scope,moduleVersion:draft.moduleVersion,moduleDigest:draft.moduleDigest,policyRevision},
      draft,!!granted,"reconstructed-policy");
    return {policyRevision,...draft,granted:!!granted,changedAt,effective};
  });
  return {policyRevision:row[0],...JSON.parse(String(row[1])),suggestionId:row[2],effective:history.find(v=>v.policyRevision===row[0])?.effective,history};
}
