import { randomUUID } from "node:crypto";
import type { Database } from "sql.js";
import { sourcePreparationModule } from "../services/sourcePreparation";
import {workPreparationModule,assertInstalledPreparationResult,installedPreparationModule} from "../services/workPreparationCatalog";
import type { PreparationAdmission,PreparationConfigureInput,PreparationEntry,PreparationPolicyDraft,PreparationRequest,PreparationScope } from "../preparationPolicyTypes";
import { admit,admissionPolicy,canonicalDraft,currentScope,installPolicies,originOf,policyInstalled,preparationPins,readPolicy,writePolicy,type StoredOrigin } from "./preparationPolicy";
import type { PreparationResult, PreparationRevision } from "../preparationTypes";
import type { PreparationClaim, PreparationReceipt, PreparationState, WorkPreparationView } from "../workTypes";
import type { AppDb } from "./db";
import type { WorkStore } from "./work";
import { hashed } from "./profileFiles";
import { jobBinding, recoverBindingSettings, sealJobBinding } from "./preparationBinding";

const schema = [
  "CREATE TABLE IF NOT EXISTS work_attachment_events (id TEXT PRIMARY KEY NOT NULL,kind TEXT NOT NULL,producer TEXT NOT NULL,parent_event_id TEXT,"+
    "project_id TEXT NOT NULL,task_id TEXT NOT NULL,source_id TEXT NOT NULL,revision_id TEXT NOT NULL,name TEXT NOT NULL,mime_type TEXT NOT NULL,"+
    "source_sha256 TEXT NOT NULL,byte_length INTEGER NOT NULL,created_at TEXT NOT NULL,UNIQUE(task_id,source_id,revision_id))",
  "CREATE TABLE IF NOT EXISTS work_preparation_bindings (id TEXT PRIMARY KEY NOT NULL,task_id TEXT NOT NULL UNIQUE,project_id TEXT NOT NULL,"+
    "source_id TEXT NOT NULL,revision_id TEXT NOT NULL,event_kind TEXT NOT NULL,module_id TEXT NOT NULL,module_version TEXT NOT NULL,module_digest TEXT NOT NULL,"+
    "revision INTEGER NOT NULL,enabled INTEGER NOT NULL CHECK(enabled IN (0,1)),created_at TEXT NOT NULL)",
  "CREATE TABLE IF NOT EXISTS work_preparation_jobs (id TEXT PRIMARY KEY NOT NULL,task_id TEXT NOT NULL,event_id TEXT NOT NULL REFERENCES work_attachment_events(id),"+
    "binding_id TEXT NOT NULL REFERENCES work_preparation_bindings(id),binding_revision INTEGER NOT NULL,revision_id TEXT NOT NULL,module_id TEXT NOT NULL,"+
    "module_version TEXT NOT NULL,module_digest TEXT NOT NULL,state TEXT NOT NULL,generation INTEGER NOT NULL DEFAULT 0,attempt INTEGER NOT NULL DEFAULT 0,"+
    "lease_until INTEGER,created_at TEXT NOT NULL,started_at TEXT,finished_at TEXT,reason TEXT NOT NULL,summary_json TEXT,"+
    "UNIQUE(binding_id,binding_revision,revision_id),UNIQUE(binding_id,event_id))",
  "CREATE INDEX IF NOT EXISTS work_preparation_ready ON work_preparation_jobs(state,created_at)",
  "CREATE TABLE IF NOT EXISTS work_preparation_attempts (job_id TEXT NOT NULL REFERENCES work_preparation_jobs(id),generation INTEGER NOT NULL,"+
    "started_at TEXT NOT NULL,finished_at TEXT,state TEXT NOT NULL,bytes_read INTEGER NOT NULL DEFAULT 0,reason TEXT,PRIMARY KEY(job_id,generation))",
  "CREATE TABLE IF NOT EXISTS work_preparation_receipts (id TEXT PRIMARY KEY NOT NULL,job_id TEXT NOT NULL UNIQUE REFERENCES work_preparation_jobs(id),"+
    "generation INTEGER NOT NULL,state TEXT NOT NULL,reason TEXT NOT NULL,finished_at TEXT NOT NULL,bytes_read INTEGER NOT NULL,"+
    "destination TEXT NOT NULL,model_calls INTEGER NOT NULL,external_requests INTEGER NOT NULL,result_sha256 TEXT)",
  "CREATE TABLE IF NOT EXISTS work_prepared_results (job_id TEXT PRIMARY KEY NOT NULL REFERENCES work_preparation_jobs(id),result_sha256 TEXT NOT NULL,result_json TEXT NOT NULL)",
  "CREATE TRIGGER IF NOT EXISTS work_receipt_immutable BEFORE UPDATE ON work_preparation_receipts BEGIN SELECT RAISE(ABORT,'Accepted preparation receipt is immutable'); END",
  "CREATE TRIGGER IF NOT EXISTS work_result_immutable BEFORE UPDATE ON work_prepared_results BEGIN SELECT RAISE(ABORT,'Accepted source evidence is immutable'); END",
];
const now = () => new Date().toISOString();
const maximumAttempts = 2;
const leaseMs = 30_000;
const installed = (db:AppDb) => !!db.get("SELECT 1 FROM sqlite_master WHERE name='work_preparation_jobs' AND type='table'");

interface EventSource {
  project_id:string;task_id:string;source_id:string;revision_id:string;name:string;mime_type:string;sha256:string;size:number;granted:number;offline:number;
}

/** Accept only the persisted original event. Re-delivery does not reactivate a retired binding. */
export function queueCommittedEvent(db: AppDb, eventId: string,destination="local"): boolean {
  if (typeof eventId!=="string" || destination!=="local") return false;
  // An upgraded policy can honor a host event only at the original commit. Changing a setting never replays that attachment.
  if (policyInstalled(db) && db.get("SELECT 1 FROM work_attachment_events e JOIN work_preparation_policy p ON p.task_id=e.task_id AND p.revision_id=e.revision_id WHERE e.id=?",[eventId])) return false;
  if (typeof eventId!=="string" || !installed(db) || !db.get("SELECT 1 FROM work_attachment_events e JOIN work_preparation_bindings b "+
    "ON b.task_id=e.task_id AND b.enabled=1 WHERE e.id=? AND NOT EXISTS(SELECT 1 FROM work_preparation_jobs j WHERE j.event_id=e.id AND j.binding_id=b.id)",[eventId])) return false;
  const pin=sourcePreparationModule;
  const jobId="prepare_"+randomUUID();
  let inserted=false;
  db.transaction(()=>{
    inserted=db.run("INSERT OR IGNORE INTO work_preparation_jobs(id,task_id,event_id,binding_id,binding_revision,revision_id,module_id,module_version,module_digest,state,created_at,reason) "+
    "SELECT ?,e.task_id,e.id,b.id,b.revision,e.revision_id,b.module_id,b.module_version,b.module_digest,'queued',?,'Waiting for local preparation.' "+
    "FROM work_attachment_events e JOIN work_preparation_bindings b ON b.project_id=e.project_id AND b.task_id=e.task_id AND b.source_id=e.source_id AND b.revision_id=e.revision_id "+
    "JOIN work_preparation_grants g ON g.project_id=e.project_id AND g.task_id=e.task_id AND g.source_id=e.source_id AND g.revision_id=e.revision_id "+
    "JOIN work_sources s ON s.project_id=e.project_id AND s.task_id=e.task_id AND s.id=e.source_id AND s.selected_revision=e.revision_id "+
    "WHERE e.id=? AND e.kind='source.attached' AND e.producer='user-attachment' AND e.parent_event_id IS NULL AND b.event_kind=e.kind AND b.enabled=1 "+
    "AND b.module_id=? AND b.module_version=? AND b.module_digest=?",
    [jobId,now(),eventId,pin.id,pin.version,pin.digest])===1;
    if (inserted) sealJobBinding(db,jobId);
  });
  return inserted;
}

/** Called inside the transaction that first inserts the user's assignment and its selected revision. */
export function recordCommittedAttachment(db: AppDb, taskId: string, bind: boolean,policyDraft?:PreparationPolicyDraft): void {
  if (!installed(db)) for (const sql of schema) db.run(sql);
  const e=db.get<EventSource>("SELECT a.project_id,a.id AS task_id,s.id AS source_id,s.selected_revision AS revision_id,s.name,s.mime_type,r.sha256,r.size,a.route_json='null' AS offline,"+
    "g.revision_id IS NOT NULL AS granted FROM work_assignments a JOIN work_sources s ON s.task_id=a.id AND s.project_id=a.project_id "+
    "JOIN work_revisions r ON r.source_id=s.id AND r.id=s.selected_revision LEFT JOIN work_preparation_grants g ON g.project_id=a.project_id "+
    "AND g.task_id=a.id AND g.source_id=s.id AND g.revision_id=r.id WHERE a.id=?",[taskId]);
  if (!e || (!policyDraft && bind && !e.granted)) throw Error("Preparation requires an attached revision and its local grant.");
  // Offline creation and larger captures did not exist in the original API.
  // Legacy callers with an ordinary routed source retain their accepted event semantics.
  if(!policyDraft && e.granted && (e.offline || e.size>sourcePreparationModule.limits.maxBytes)){
    policyDraft={preset:bind?"automatic":"manual",commandEnabled:true,modelEnabled:false,eventEnabled:bind,
      paused:false,suggestLocal:false,moduleVersion:workPreparationModule.version,moduleDigest:workPreparationModule.digest};
  }
  const eventId="attached_"+hashed(JSON.stringify([e.project_id,taskId,e.source_id,e.revision_id]));
  const created=now();
  const inserted=db.run("INSERT OR IGNORE INTO work_attachment_events(id,kind,producer,project_id,task_id,source_id,revision_id,name,mime_type,source_sha256,byte_length,created_at) "+
    "VALUES(?,'source.attached','user-attachment',?,?,?,?,?,?,?,?,?)",[eventId,e.project_id,taskId,e.source_id,e.revision_id,e.name,e.mime_type,e.sha256,e.size,created]);
  if (policyDraft) {
    if (!inserted) return;
    const draft=canonicalDraft(policyDraft);
    installPolicies(db);
    const scope={projectId:e.project_id,taskId,sourceId:e.source_id,revisionId:e.revision_id};
    writePolicy(db,scope,draft,1);
    const policy=readPolicy(db,taskId);
    admit(db,policy,{...scope,clientIntentId:eventId,moduleDigest:draft.moduleDigest,expectedPolicyRevision:1},"event",eventId);
    return;
  }
  if (!bind) return;
  if (inserted) {
    const pin=sourcePreparationModule;
    db.run("INSERT INTO work_preparation_bindings(id,task_id,project_id,source_id,revision_id,event_kind,module_id,module_version,module_digest,revision,enabled,created_at) "+
      "VALUES(?,?,?,?,?,'source.attached',?,?,?,1,1,?)"+(policyInstalled(db)?"":" ON CONFLICT(task_id) DO UPDATE SET revision_id=excluded.revision_id,"+
      "revision=revision+1,module_id=excluded.module_id,module_version=excluded.module_version,module_digest=excluded.module_digest,enabled=1"),
      ["binding_"+randomUUID(),taskId,e.project_id,e.source_id,e.revision_id,pin.id,pin.version,pin.digest,created]);
  }
  queueCommittedEvent(db,eventId);
}

type Job = PreparationClaim & {state:PreparationState;reason:string;leaseUntil:number|null;createdAt:string;startedAt:string|null;finishedAt:string|null;
  summary:string|null;bindingLive:number;receiptId:string|null;bytesRead:number|null;resultDigest:string|null};
const selectJob = "SELECT j.id AS jobId,j.task_id AS taskId,e.project_id AS projectId,e.source_id AS sourceId,j.revision_id AS revisionId,e.name,e.mime_type AS mimeType,"+
  "e.byte_length AS size,e.source_sha256 AS sha256,t.session_id AS sessionId,t.branch_id AS branchId,j.event_id AS eventId,j.binding_id AS bindingId,"+
  "j.module_id AS moduleId,j.module_version AS moduleVersion,j.module_digest AS moduleDigest,j.generation,j.attempt,j.state,j.reason,j.lease_until AS leaseUntil,"+
  "j.created_at AS createdAt,j.started_at AS startedAt,j.finished_at AS finishedAt,j.summary_json AS summary,rc.id AS receiptId,rc.bytes_read AS bytesRead,rc.result_sha256 AS resultDigest,"+
  "(b.enabled=1 AND b.revision=j.binding_revision AND b.event_kind=e.kind AND ((e.kind='source.attached' AND e.producer='user-attachment') OR "+
  "(e.kind='source.selected' AND e.producer='user-permission')) AND e.parent_event_id IS NULL "+
  "AND b.task_id=j.task_id AND e.task_id=j.task_id AND b.source_id=e.source_id AND b.project_id=e.project_id AND b.revision_id=j.revision_id AND e.revision_id=j.revision_id "+
  "AND b.module_id=j.module_id AND b.module_version=j.module_version AND b.module_digest=j.module_digest) AS bindingLive "+
  "FROM work_preparation_jobs j JOIN work_attachment_events e ON e.id=j.event_id JOIN work_preparation_bindings b ON b.id=j.binding_id "+
  "JOIN branch_tasks t ON t.id=j.task_id AND t.controller_id='work:v1' LEFT JOIN work_preparation_receipts rc ON rc.job_id=j.id ";

function revision(job: PreparationClaim): PreparationRevision {
  const {projectId,taskId,sourceId,revisionId,name,mimeType,size,sha256}=job;
  return {projectId,taskId,sourceId,revisionId,name,mimeType,size,sha256};
}
function claim(job: Job,entry:PreparationEntry): PreparationClaim {
  const {jobId,eventId,bindingId,moduleId,moduleVersion,moduleDigest,generation,attempt,sessionId,branchId}=job;
  return Object.freeze({...revision(job),entry,jobId,eventId,bindingId,moduleId,moduleVersion,moduleDigest,generation,attempt,sessionId,branchId});
}
function publicView(job: Job,stored?:StoredOrigin,effective?:WorkPreparationView["effective"]): WorkPreparationView {
  const {jobId,taskId,sourceId,revisionId,eventId,bindingId,moduleId,moduleVersion,moduleDigest,state,attempt,reason,createdAt}=job;
  const origin=originOf(job,stored);
  if (effective) origin.bindingSettingsId=effective.id;
  const receipt:PreparationReceipt|undefined=job.receiptId && job.finishedAt ? {id:job.receiptId,finishedAt:job.finishedAt,destination:"local",origin,
    modelCalls:0,externalRequests:0,bytesRead:job.bytesRead??0,...(job.resultDigest?{resultSha256:job.resultDigest}:{})} : undefined;
  return {jobId,taskId,sourceId,revisionId,eventId,bindingId,moduleId,moduleVersion,moduleDigest,state,attempt,reason,createdAt,origin,effective,
    ...(job.startedAt?{startedAt:job.startedAt}:{}),...(job.finishedAt?{finishedAt:job.finishedAt}:{}),
    skippedRanges:[],moreSkippedRanges:0,...(job.summary?JSON.parse(job.summary):{}),...(receipt?{receipt}:{})};
}

export function archivedPreparations(db: Database): WorkPreparationView[] {
  if (!db.exec("SELECT 1 FROM sqlite_master WHERE name='work_preparation_jobs' AND type='table'")[0]) return [];
  const st=db.prepare(selectJob+" ORDER BY j.rowid"), views:WorkPreparationView[]=[];
  const causes=db.exec("SELECT 1 FROM sqlite_master WHERE type='table' AND name='work_preparation_origins'")[0]?db.prepare("SELECT * FROM work_preparation_origins WHERE job_id=?"):undefined;
  try { while (st.step()) {const job=st.getAsObject() as unknown as Job;causes?.bind([job.jobId]);
    views.push(publicView(job,causes?.step()?causes.getAsObject() as StoredOrigin:undefined,jobBinding(db,job.jobId)));causes?.reset();
  }} finally { st.free();causes?.free(); }
  return views;
}

function coverageSummary(result: PreparationResult) {
  const {coverage,units}=result;
  const module=installedPreparationModule(result.moduleVersion,result.moduleDigest);
  if (!module || units.length>module.limits.maxLines+1 || !Number.isSafeInteger(coverage.totalLines) || coverage.totalLines>result.byteLength) throw Error("Invalid local coverage limits.");
  const counts={extracted:0,blank:0,skipped:0};
  const skippedRanges:WorkPreparationView["skippedRanges"]=[];
  let end=0, lastLine=0, skippedCount=0;
  for (const unit of units) {
    if (!Number.isSafeInteger(unit.firstLine) || !Number.isSafeInteger(unit.lastLine) || unit.firstLine!==lastLine+1 || unit.lastLine<unit.firstLine ||
        !Number.isSafeInteger(unit.byteStart) || !Number.isSafeInteger(unit.byteEnd) || unit.byteStart<end || unit.byteEnd<unit.byteStart ||
        unit.byteEnd>result.byteLength || !/^[0-9a-f]{64}$/.test(unit.sha256)) throw Error("Invalid local source unit.");
    counts[unit.status]+=unit.lastLine-unit.firstLine+1;
    if (unit.status==="skipped") {
      skippedCount++;
      if (skippedRanges.length<12) skippedRanges.push({firstLine:unit.firstLine,lastLine:unit.lastLine,reason:unit.reason});
    }
    lastLine=unit.lastLine; end=unit.byteEnd;
  }
  if (lastLine!==coverage.totalLines || counts.blank!==coverage.blankLines || counts.extracted!==coverage.extractedLines ||
      counts.skipped!==coverage.skippedLines || (result.status==="partial")!==(counts.skipped>0)) throw Error("Local source coverage does not add up.");
  const reading:WorkPreparationView["reading"]=result.byteLength===0 ? "empty" : counts.skipped===coverage.totalLines ? "unreadable" :
    counts.skipped ? "partial" : counts.blank===coverage.totalLines ? "blank" : "readable";
  return {coverage,reading,skippedRanges,moreSkippedRanges:skippedCount-skippedRanges.length};
}

export class WorkPreparationStore {
  private readonly issued = new Map<string,PreparationClaim>();
  constructor(private readonly db:AppDb, private readonly work:WorkStore) {}

  versions() {return preparationPins();}
  policy(taskId:string) {
    if (!this.work.get(taskId)) throw Error("Unknown Work assignment.");
    return readPolicy(this.db,taskId);
  }
  private cause(jobId:string):StoredOrigin {
    return policyInstalled(this.db)?this.db.get<NonNullable<StoredOrigin>>("SELECT * FROM work_preparation_origins WHERE job_id=?",[jobId]):undefined;
  }
  advertises(scope:PreparationScope&Partial<PreparationRequest>):boolean {
    if (!scope || (scope.destination!==undefined&&scope.destination!=="local") ||
      Object.keys(scope).some(key=>!["projectId","taskId","sourceId","revisionId","expectedPolicyRevision","moduleDigest","clientIntentId","destination"].includes(key)) ||
      !this.work.get(scope.taskId)) return false;
    const policy=this.policy(scope.taskId);
    return currentScope(scope,policy) && (scope.expectedPolicyRevision===undefined||scope.expectedPolicyRevision===policy.policyRevision) &&
      (scope.moduleDigest===undefined||scope.moduleDigest===policy.moduleDigest) && admissionPolicy(policy,"model")==="allow" && !!installedPreparationModule(policy.moduleVersion,policy.moduleDigest);
  }
  async request(input:PreparationRequest,entry:"command"|"model"):Promise<PreparationAdmission> {
    const task=input&&this.work.get(input.taskId);
    if (!task || !["command","model"].includes(entry)) return {status:"denied",reason:"Select a Work source with a current preparation permission."};
    const policy=readPolicy(this.db,task.id);
    if (!policy.policyRevision||!currentScope(input,policy)||!policyInstalled(this.db)) return {status:"denied",reason:"Review the exact module and source before preparing it."};
    const event=this.db.get<{id:string}>("SELECT id FROM work_attachment_events WHERE task_id=? AND source_id=? AND revision_id=?",[task.id,input.sourceId,input.revisionId]);
    if (!event) return {status:"denied",reason:"The selected source is unavailable."};
    let admission!:PreparationAdmission;
    this.db.transaction(()=>{admission=admit(this.db,policy,input,entry,event.id);});
    await this.db.flush();return admission;
  }
  async configure(input:PreparationConfigureInput) {
    const task=input&&this.work.get(input.taskId);
    if (!task || task.source.revisionId!==input.revisionId || typeof input.granted!=="boolean" ||
      !Number.isSafeInteger(input.expectedPolicyRevision) || !["finish","cancel"].includes(input.running)) throw Error("Review the current source permission.");
    const {taskId,revisionId,expectedPolicyRevision,running,granted,...fields}=input;
    const draft=canonicalDraft(fields),prior=readPolicy(this.db,taskId);
    if (prior.policyRevision!==expectedPolicyRevision) throw Error("This preparation policy changed. Review it again.");
    this.db.transaction(()=>{
      if (!installed(this.db)) for (const sql of schema) this.db.run(sql);
      installPolicies(this.db);
      const source=task.source;
      const old=this.db.get("SELECT 1 FROM work_attachment_events WHERE task_id=? AND revision_id=?",[taskId,revisionId]);
      if (!old) this.db.run(`INSERT INTO work_attachment_events(id,kind,producer,project_id,task_id,source_id,revision_id,name,mime_type,source_sha256,byte_length,created_at)
        VALUES(?,'source.selected','user-permission',?,?,?,?,?,?,?,?,?)`,["selected_"+randomUUID(),task.projectId,taskId,source.id,revisionId,source.name,source.mimeType,source.sha256,source.size,now()]);
      if (granted) this.db.run("INSERT OR IGNORE INTO work_preparation_grants(project_id,task_id,source_id,revision_id) VALUES(?,?,?,?)",[task.projectId,taskId,source.id,revisionId]);
      else this.db.run("DELETE FROM work_preparation_grants WHERE project_id=? AND task_id=? AND source_id=? AND revision_id=?",[task.projectId,taskId,source.id,revisionId]);
      for (const job of this.db.all<Job>(selectJob+" WHERE j.task_id=? AND j.revision_id=? AND j.state IN ('queued','running')",[taskId,revisionId])) {
        if (granted && prior.granted && running==="finish" && job.state==="running") this.db.run(
          "INSERT OR IGNORE INTO work_preparation_finish(job_id,generation,expires_at) VALUES(?,?,?)",[job.jobId,job.generation,prior.expiresAt??null]);
        else this.finish(job,granted?"cancelled":"denied",granted?"The local preparation policy changed.":"The local source permission was revoked.");
      }
      writePolicy(this.db,prior,draft,prior.policyRevision+1);
    });
    await this.db.flush();return this.policy(taskId);
  }
  get(taskId:string): WorkPreparationView|undefined {
    if (!installed(this.db)) return;
    const job=this.db.get<Job>(selectJob+" JOIN work_sources current ON current.task_id=j.task_id AND current.selected_revision=j.revision_id WHERE j.task_id=? ORDER BY j.rowid DESC LIMIT 1",[taskId]);
    return job && publicView(job,this.cause(job.jobId),jobBinding(this.db,job.jobId));
  }

  private owner(handle:PreparationClaim): Job|undefined {
    if (!handle || this.issued.get(handle.jobId)!==handle) return;
    return this.db.get<Job>(selectJob+" WHERE j.id=? AND j.generation=? AND j.state='running'",[handle.jobId,handle.generation]);
  }

  private eligible(job:Job): boolean {
    const pin=installedPreparationModule(job.moduleVersion,job.moduleDigest);
    if (!job.bindingLive || job.moduleId!==pin?.id) return false;
    const task=this.work.get(job.taskId);
    if (!(task?.preparationGrant && task.projectId===job.projectId &&
      task.sessionId===job.sessionId && task.branchId===job.branchId && task.source.id===job.sourceId && task.source.revisionId===job.revisionId &&
      task.source.name===job.name && task.source.sha256===job.sha256 && task.source.mimeType===job.mimeType && task.source.size===job.size)) return false;
    if (policyInstalled(this.db) && job.state==="running" && this.db.get("SELECT 1 FROM work_preparation_finish WHERE job_id=? AND generation=? AND (expires_at IS NULL OR expires_at>?)",[job.jobId,job.generation,now()])) return true;
    const cause=this.cause(job.jobId);
    if (!cause) return task.prepareOnAttach && pin?.version===sourcePreparationModule.version;
    const policy=readPolicy(this.db,job.taskId);
    return policy.policyRevision===cause.policy_revision && policy.moduleDigest===job.moduleDigest && admissionPolicy(policy,cause.entry)==="allow";
  }

  allows(handle:PreparationClaim): boolean {
    const job=this.owner(handle);
    return !!job && (job.leaseUntil??0)>Date.now() && this.eligible(job);
  }

  noteRead(handle:PreparationClaim,byteLength:number): void {
    if (!this.allows(handle) || byteLength!==handle.size) throw Error("The source read does not match the live preparation.");
    this.db.run("UPDATE work_preparation_attempts SET bytes_read=? WHERE job_id=? AND generation=? AND state='running'",
      [byteLength,handle.jobId,handle.generation]);
    this.db.flushSync();
  }

  /** The caller's transaction publishes one immutable terminal observation for this job. */
  private finish(job:Job,state:Exclude<PreparationState,"running"|"queued">,reason:string,summary?:ReturnType<typeof coverageSummary>,resultHash?:string): void {
    const at=now();
    const changed=this.db.run("UPDATE work_preparation_jobs SET state=?,reason=?,finished_at=?,lease_until=NULL,summary_json=? "+
      "WHERE id=? AND generation=? AND state IN ('queued','running')",[state,reason,at,summary?JSON.stringify(summary):null,job.jobId,job.generation]);
    if (!changed) throw Error("This local preparation was already settled.");
    this.db.run("UPDATE work_preparation_attempts SET state=?,reason=?,finished_at=? WHERE job_id=? AND generation=? AND state='running'",
      [state,reason,at,job.jobId,job.generation]);
    this.db.run("INSERT INTO work_preparation_receipts(id,job_id,generation,state,reason,finished_at,bytes_read,destination,model_calls,external_requests,result_sha256) "+
      "SELECT ?,?,?,?,?,?,COALESCE(SUM(bytes_read),0),'local',0,0,? FROM work_preparation_attempts WHERE job_id=?",
      ["receipt_"+randomUUID(),job.jobId,job.generation,state,reason,at,resultHash??null,job.jobId]);
  }

  private interrupted(job:Job): void {
    if (!this.eligible(job) || (policyInstalled(this.db) && this.db.get("SELECT 1 FROM work_preparation_finish WHERE job_id=? AND generation=?",[job.jobId,job.generation]))) {
      this.finish(job,"denied","The saved scope, binding, or parser version changed.");
    } else if (job.attempt>=maximumAttempts) {
      this.finish(job,"failed","Local preparation stopped twice before finishing.");
    } else {
      this.db.run("UPDATE work_preparation_attempts SET state='interrupted',finished_at=?,reason='Interrupted before publication.' "+
        "WHERE job_id=? AND generation=? AND state='running'",[now(),job.jobId,job.generation]);
      this.db.run("UPDATE work_preparation_jobs SET state='queued',lease_until=NULL,reason='Waiting to resume interrupted local preparation.' "+
        "WHERE id=? AND generation=? AND state='running'",[job.jobId,job.generation]);
    }
  }

  /** Startup alone may reclaim a lease from a previous main process before its timeout. */
  async recover(): Promise<void> {
    if (!installed(this.db)) return;
    this.db.transaction(()=>{
      recoverBindingSettings(this.db);
      for (const job of this.db.all<Job>(selectJob+" WHERE j.state IN ('queued','running')")) {
        if (job.state==="running") {
          if (this.issued.get(job.jobId)?.generation===job.generation && (job.leaseUntil??0)>Date.now()) continue;
          this.interrupted(job);
        } else if (!this.eligible(job)) this.finish(job,"denied","The saved scope, binding, or parser version changed.");
      }
    });
    await this.db.flush();
  }

  async next(): Promise<PreparationClaim|undefined> {
    if (!installed(this.db)) return;
    let handle:PreparationClaim|undefined;
    this.db.transaction(()=>{
      for (const expired of this.db.all<Job>(selectJob+" WHERE j.state='running' AND j.lease_until<=?",[Date.now()])) this.interrupted(expired);
      if (this.db.get("SELECT 1 FROM work_preparation_jobs WHERE state='running' LIMIT 1")) return;
      for (const job of this.db.all<Job>(selectJob+" WHERE j.state='queued' ORDER BY j.created_at,j.id")) {
        if (!this.eligible(job)) {
          this.finish(job,"denied","The saved scope, binding, or parser version changed.");
          continue;
        }
        const at=now();
        const changed=this.db.run("UPDATE work_preparation_jobs SET state='running',attempt=attempt+1,generation=generation+1,lease_until=?,started_at=?,"+
          "reason='Preparing the selected source locally.' WHERE id=? AND state='queued'",[Date.now()+Math.max(leaseMs,(installedPreparationModule(job.moduleVersion,job.moduleDigest)?.limits.timeoutMs??0)+5000),at,job.jobId]);
        if (!changed) continue;
        this.db.run("INSERT INTO work_preparation_attempts(job_id,generation,started_at,state) VALUES(?,?,?,'running')",[job.jobId,job.generation+1,at]);
        handle=claim({...job,generation:job.generation+1,attempt:job.attempt+1},this.cause(job.jobId)?.entry??"event");
        break;
      }
    });
    await this.db.flush();
    if (handle) {
      this.issued.set(handle.jobId,handle);
      if (this.allows(handle)) return handle;
      await this.fail(handle,"denied");
    }
  }

  async complete(handle:PreparationClaim,result:PreparationResult): Promise<void> {
    const job=this.owner(handle);
    if (!job) throw Error("This local preparation no longer owns the selected revision.");
    if ((job.leaseUntil??0)<=Date.now() || !this.eligible(job)) {
      await this.fail(handle,"denied");
      throw Error("The source or its preparation authority changed.");
    }
    assertInstalledPreparationResult(revision(handle),result);
    if (result.moduleVersion!==job.moduleVersion||result.moduleDigest!==job.moduleDigest) throw Error("Prepared result uses another module pin.");
    const summary=coverageSummary(result);
    const body=JSON.stringify(result), digest=hashed(body);
    this.db.transaction(()=>{
      this.db.run("INSERT INTO work_prepared_results(job_id,result_sha256,result_json) VALUES(?,?,?)",[job.jobId,digest,body]);
      const reason=summary.reading==="unreadable" ? "No source line could be read." : result.status==="partial" ?
        "Some source lines could not be prepared." : summary.reading==="empty" ? "The source is empty." :
        summary.reading==="blank" ? "The source contains only blank lines." : "The selected source was prepared locally.";
      this.finish(job,result.status,reason,summary,digest);
    });
    this.issued.delete(job.jobId);
    await this.db.flush();
  }

  async fail(handle:PreparationClaim,state:"failed"|"cancelled"|"denied",reason?:string): Promise<void> {
    const job=this.owner(handle);
    if (!job) return;
    const knownReasons=["Local preparation timed out.","The saved bytes no longer match the selected source revision.",
      "The local source parser could not run.","The approved parser version changed."];
    const safeReason=reason && knownReasons.includes(reason) ? reason : state==="failed" ?
      "Could not prepare the saved source. Check the selected revision and its local copy." :
      state==="denied" ? "The source, parser version, or preparation permission changed." : "Local preparation was stopped.";
    this.db.transaction(()=>this.finish(job,state,safeReason));
    this.issued.delete(job.jobId);
    await this.db.flush();
  }

  private async stop(taskId:string|undefined,action:"cancel"|"disable"|"revoke"): Promise<void> {
    const present=installed(this.db);
    if (taskId!==undefined && !this.work.get(taskId)) throw Error("Unknown Work assignment.");
    const policy=taskId && policyInstalled(this.db)?readPolicy(this.db,taskId):undefined;
    const jobs=present ? this.db.all<Job>(selectJob+" WHERE j.state IN ('queued','running')"+(taskId!==undefined?" AND j.task_id=?":""),taskId!==undefined?[taskId]:[]) : [];
    this.db.transaction(()=>{
      if (taskId && action==="revoke") this.db.run("DELETE FROM work_preparation_grants WHERE task_id=? AND revision_id=(SELECT selected_revision FROM work_sources WHERE task_id=?)",[taskId,taskId]);
      if (policy && policy.policyRevision && action!=="cancel") {
        const {preset,commandEnabled,modelEnabled,suggestLocal,paused,moduleVersion,moduleDigest,expiresAt,notifyOnCompletion}=policy;
        writePolicy(this.db,policy,{preset,commandEnabled,modelEnabled,eventEnabled:false,suggestLocal,paused,moduleVersion,moduleDigest,expiresAt,notifyOnCompletion},policy.policyRevision+1);
      }
      if (present && taskId && action!=="cancel") this.db.run("UPDATE work_preparation_bindings SET enabled=0,revision=revision+1 WHERE task_id=? AND enabled=1",[taskId]);
      for (const job of jobs) this.finish(job,action==="revoke"?"denied":"cancelled",action==="revoke" ?
        "Permission to prepare this source was revoked." : action==="disable" ? "The attachment trigger was disabled." : "Local preparation was stopped.");
    });
    for (const job of jobs) this.issued.delete(job.jobId);
    await this.db.flush();
  }

  /** Inside source replacement's transaction. The previous revision retains its historical local review grant. */
  retireRevision(taskId:string,revisionId:string): void {
    if (!installed(this.db)) return;
    for (const job of this.db.all<Job>(selectJob+" WHERE j.task_id=? AND j.revision_id=? AND j.state IN ('queued','running')",[taskId,revisionId])) {
      this.finish(job,"denied","The selected source revision changed.");
    }
    this.db.run("UPDATE work_preparation_bindings SET enabled=0,revision=revision+1 WHERE task_id=? AND revision_id=? AND enabled=1",[taskId,revisionId]);
  }

  cancel(taskId:string): Promise<void> { return this.stop(taskId??"", "cancel"); }
  disable(taskId:string): Promise<void> { return this.stop(taskId??"", "disable"); }
  revoke(taskId:string): Promise<void> { return this.stop(taskId??"", "revoke"); }
  stopAll(): Promise<void> { return this.stop(undefined,"cancel"); }
}
