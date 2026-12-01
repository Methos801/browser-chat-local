import { randomUUID } from "node:crypto";
import { isDeepStrictEqual } from "node:util";
import type { Database } from "sql.js";
import type { WorkCitationCheck, WorkEvidence, WorkEvidenceRequest } from "../answerTypes";
import type { PreparationResult } from "../preparationTypes";
import { assertWorkEvidence, checkWorkCitations, workCitationChecker } from "../services/workAnswer";
import type { WorkAnswerBudget, WorkAnswerCheckView, WorkAnswerOutput, WorkAnswerRun, WorkAnswerState, WorkAnswerVersionSummary, WorkAnswerVersionView, WorkAskInput } from "../workAnswerTypes";
import type { WorkTaskView } from "../workTypes";
import { appendBranchMessage } from "./conversations";
import type { AppDb } from "./db";
import { hashed } from "./profileFiles";
import type { WorkStore } from "./work";
import { liveGrants,policyInstalled } from "./preparationPolicy";
import { allowsContinuation, assertContinuationApproval, checkpointSavedAnswer, type ContinuationApproval } from "./workCheckpoint";

const schema=[
  `CREATE TABLE IF NOT EXISTS work_answer_requests(
    run_id TEXT PRIMARY KEY REFERENCES branch_runs(id), task_id TEXT NOT NULL REFERENCES work_assignments(id),
    client_key TEXT NOT NULL, request_hash TEXT NOT NULL, source_id TEXT NOT NULL, revision_id TEXT NOT NULL,
    source_name TEXT NOT NULL, source_sha256 TEXT NOT NULL, prepared_sha256 TEXT NOT NULL, route_json TEXT NOT NULL,
    question TEXT NOT NULL,first_line INTEGER NOT NULL,last_line INTEGER NOT NULL,UNIQUE(task_id,client_key))`,
  `CREATE TABLE IF NOT EXISTS work_answer_versions(
    id TEXT PRIMARY KEY,task_id TEXT NOT NULL REFERENCES work_assignments(id),run_id TEXT NOT NULL UNIQUE REFERENCES work_answer_requests(run_id),
    sequence INTEGER NOT NULL,created_at TEXT NOT NULL,filename TEXT NOT NULL,markdown TEXT NOT NULL,sha256 TEXT NOT NULL,
    read_json TEXT NOT NULL,UNIQUE(task_id,sequence))`,
  `CREATE TABLE IF NOT EXISTS work_answer_checks(
    id TEXT PRIMARY KEY,version_id TEXT NOT NULL REFERENCES work_answer_versions(id),client_key TEXT NOT NULL,
    created_at TEXT NOT NULL,origin TEXT NOT NULL,checker_id TEXT NOT NULL,checker_version TEXT NOT NULL,checker_digest TEXT NOT NULL,
    check_json TEXT NOT NULL,check_sha256 TEXT NOT NULL,UNIQUE(version_id,client_key))`,
  "CREATE TRIGGER IF NOT EXISTS work_answer_version_immutable BEFORE UPDATE ON work_answer_versions BEGIN SELECT RAISE(ABORT,'Saved answer versions are immutable'); END",
  "CREATE TRIGGER IF NOT EXISTS work_answer_check_immutable BEFORE UPDATE ON work_answer_checks BEGIN SELECT RAISE(ABORT,'Saved citation checks are immutable'); END",
  "CREATE TRIGGER IF NOT EXISTS work_answer_request_immutable BEFORE UPDATE ON work_answer_requests BEGIN SELECT RAISE(ABORT,'Accepted answer requests are immutable'); END",
];
const installed=(db:AppDb,name="work_answer_requests")=>!!db.get("SELECT 1 FROM sqlite_master WHERE type='table' AND name=?",[name]);
const textId=(value:unknown):value is string=>typeof value==="string"&&value.length>0&&value.length<=256&&!value.includes("\0");
const currentTime=()=>new Date().toISOString();

function askIdentity(input:WorkAskInput) {
  const keys=["taskId","branchId","expectedRevision","clientIntentId","revisionId","routeGeneration","question","firstLine","lastLine"];
  if (!input || Object.keys(input).length!==keys.length || !Object.keys(input).every(key=>keys.includes(key)) ||
      ![input.taskId,input.branchId,input.clientIntentId,input.revisionId].every(textId) || !/^[a-f0-9]{64}$/.test(input.routeGeneration) ||
      typeof input.question!=="string" || !input.question.trim() || input.question.includes("\0") || input.question.length>4096 ||
      !Number.isSafeInteger(input.expectedRevision)||input.expectedRevision<0 || !validRange(input)) throw Error("Invalid Work question or source line range.");
  return {client:hashed(input.clientIntentId),request:hashed(JSON.stringify(keys.map(key=>input[key as keyof WorkAskInput])))};
}
function validRange(range:{firstLine:number;lastLine:number}):boolean {
  return Number.isSafeInteger(range.firstLine)&&Number.isSafeInteger(range.lastLine)&&range.firstLine>=1&&range.lastLine>=range.firstLine;
}

const preparationFrom=`FROM work_sources s
  JOIN work_revisions r ON r.source_id=s.id
  JOIN work_preparation_grants g ON g.project_id=s.project_id AND g.task_id=s.task_id AND g.source_id=s.id AND g.revision_id=r.id
  JOIN work_preparation_jobs j ON j.task_id=s.task_id AND j.revision_id=r.id AND j.state IN ('success','partial')
  JOIN work_preparation_receipts rc ON rc.job_id=j.id AND rc.state=j.state
  JOIN work_prepared_results p ON p.job_id=j.id AND p.result_sha256=rc.result_sha256
  WHERE s.project_id=? AND s.task_id=? AND s.id=? AND r.id=?`;
const scopeValues=(q:WorkEvidenceRequest)=>[q.projectId,q.taskId,q.sourceId,q.revisionId];
const requestOf=(run:WorkAnswerRun):WorkEvidenceRequest=>({projectId:run.projectId,taskId:run.taskId,sourceId:run.sourceId,revisionId:run.revisionId,firstLine:run.firstLine,lastLine:run.lastLine});

interface VersionRow {
  id:string;task_id:string;run_id:string;sequence:number;created_at:string;filename:string;markdown:string;sha256:string;read_json:string;
  revision_id:string;source_id:string;source_name:string;source_sha256:string;prepared_sha256:string;route_json:string;question:string;qa_status:WorkCitationCheck["status"];can_review:number;
  finish_reason:WorkAnswerOutput["finishReason"]|null;
}
const versionFrom=`FROM work_answer_versions v JOIN work_answer_requests q ON q.run_id=v.run_id AND q.task_id=v.task_id`;
const versionFields=`v.id,v.task_id,v.run_id,v.sequence,v.created_at,v.sha256,q.revision_id,q.question,
  json_extract(v.read_json,'$.finishReason') AS finish_reason,
  (SELECT json_extract(c.check_json,'$.status') FROM work_answer_checks c WHERE c.version_id=v.id ORDER BY c.rowid DESC LIMIT 1) AS qa_status`;
const checkFields="id,created_at AS createdAt,origin,checker_id AS checkerId,checker_version AS checkerVersion,checker_digest AS checkerDigest,check_json AS payload,check_sha256 AS digest";
type CheckRow=Omit<WorkAnswerCheckView,"check">&{payload:string;digest:string};
function summary(row:VersionRow,selected:string):WorkAnswerVersionSummary {
  return {id:row.id,sequence:row.sequence,createdAt:row.created_at,revisionId:row.revision_id,stale:row.revision_id!==selected,question:row.question,sha256:row.sha256,qaStatus:row.qa_status,
    ...(row.finish_reason?{finishReason:row.finish_reason}:{})};
}
function view(row:VersionRow,current:string,checks:CheckRow[]):WorkAnswerVersionView {
  if (hashed(row.markdown)!==row.sha256) throw Error("The saved Markdown content differs from its accepted digest.");
  const {finishReason:_,budget,...read}=JSON.parse(row.read_json);
  return {...summary(row,current),taskId:row.task_id,runId:row.run_id,fileName:row.filename,markdown:row.markdown,canReviewSource:!!row.can_review,route:JSON.parse(row.route_json),
    source:{id:row.source_id,revisionId:row.revision_id,name:row.source_name,sha256:row.source_sha256},read,...(budget?{budget}:{}),
    checks:checks.map(({payload,digest,...meta})=>{
      if (hashed(payload)!==digest) throw Error("The saved citation diagnostics differ from their accepted digest.");
      return {...meta,check:JSON.parse(payload)};
    })};
}
const fullFields=versionFields+",v.filename,v.markdown,v.read_json,q.source_id,q.source_name,q.source_sha256,q.prepared_sha256,q.route_json,"+
  "EXISTS(SELECT 1 FROM work_preparation_grants g WHERE g.task_id=q.task_id AND g.source_id=q.source_id AND g.revision_id=q.revision_id) AS can_review";

export class WorkAnswerStore {
  private readonly issued=new WeakSet<WorkAnswerRun>();
  constructor(private readonly db:AppDb,private readonly work:WorkStore) {}

  private task(taskId:string):WorkTaskView {
    const task=this.work.get(taskId);
    if (!task) throw Error("This Work assignment is unavailable.");
    return task;
  }

  state(taskId:string,offset=0):WorkAnswerState {
    if (!Number.isSafeInteger(offset)||offset<0) throw Error("Invalid version offset.");
    const task=this.task(taskId);
    const head=this.db.get<{revision:number}>("SELECT revision FROM branch_heads WHERE session_id=? AND id=?",[task.sessionId,task.branchId]);
    if (!head) throw Error("The Work branch is unavailable.");
    const base={taskId,branchId:task.branchId,headRevision:head.revision};
    if (!installed(this.db)) return {...base,versions:[],attempts:[],totalVersions:0};
    const versions=this.db.all<VersionRow>("SELECT "+versionFields+" "+versionFrom+" WHERE v.task_id=? ORDER BY v.sequence DESC LIMIT 25 OFFSET ?",[taskId,offset]);
    const total=this.db.get<{n:number;latest:string}>("SELECT COUNT(*) n,(SELECT id FROM work_answer_versions WHERE task_id=? ORDER BY sequence DESC LIMIT 1) latest FROM work_answer_versions WHERE task_id=?",[taskId,taskId])!;
    const attempts=this.db.all<{runId:string;state:string;createdAt:string;question:string;versionId:string|null}>(`SELECT q.run_id AS runId,r.status AS state,r.started_at AS createdAt,q.question,v.id AS versionId
      FROM work_answer_requests q JOIN branch_runs r ON r.id=q.run_id LEFT JOIN work_answer_versions v ON v.run_id=r.id WHERE q.task_id=? ORDER BY r.rowid DESC LIMIT 25`,[taskId]);
    const active=attempts.find(a=>a.state==="running");
    return {...base,totalVersions:total.n,...(total.latest?{latestVersionId:total.latest}:{}),...(active?{activeRunId:active.runId}:{}),
      versions:versions.map(row=>summary(row,task.source.revisionId)),attempts:attempts.map(({versionId,...rest})=>({...rest,...(versionId?{versionId}:{})}))};
  }

  version(taskId:string,versionId:string):WorkAnswerVersionView {
    const task=this.task(taskId);
    const row=installed(this.db)&&this.db.get<VersionRow>("SELECT "+liveGrants(fullFields,policyInstalled(this.db))+" "+versionFrom+" WHERE v.task_id=? AND v.id=?",[taskId,versionId]);
    if (!row) throw Error("This saved answer does not belong to the assignment.");
    const checks=this.db.all<CheckRow>("SELECT "+checkFields+" FROM work_answer_checks WHERE version_id=? ORDER BY rowid DESC LIMIT 25",[versionId]);
    return view(row,task.source.revisionId,checks);
  }

  private preparedDigest(req:WorkEvidenceRequest,current:boolean,expected?:string,withinCoverage=false):string|undefined {
    if (!req || !validRange(req) || !installed(this.db,"work_prepared_results")) return;
    const latest="SELECT p.result_sha256 AS digest"+(withinCoverage?",json_extract(p.result_json,'$.coverage.totalLines') AS total_lines":"")+" "+
      liveGrants(preparationFrom,policyInstalled(this.db))+(current?" AND s.selected_revision=r.id":"")+
      (expected!==undefined?" AND p.result_sha256=?":"")+" ORDER BY j.rowid DESC LIMIT 1";
    return this.db.get<{digest:string}>(withinCoverage?"SELECT digest FROM ("+latest+") WHERE total_lines>=?":latest,
      [...scopeValues(req),...(expected!==undefined?[expected]:[]),...(withinCoverage?[req.lastLine]:[])])?.digest;
  }

  canRead(req:WorkEvidenceRequest,expected?:string):boolean { return !!this.preparedDigest(req,true,expected); }
  canReadPinned(taskId:string,versionId:string,req:WorkEvidenceRequest):boolean {
    if (!req || taskId!==req.taskId || !installed(this.db)) return false;
    const pin=this.db.get<{digest:string}>(`SELECT q.prepared_sha256 AS digest FROM work_answer_versions v JOIN work_answer_requests q ON q.run_id=v.run_id
      JOIN work_assignments a ON a.id=v.task_id AND a.project_id=? WHERE v.task_id=? AND v.id=? AND q.source_id=? AND q.revision_id=?
      AND q.first_line<=? AND q.last_line>=?`,[req.projectId,taskId,versionId,req.sourceId,req.revisionId,req.firstLine,req.lastLine]);
    return !!pin && pin.digest===this.preparedDigest(req,false,pin.digest);
  }

  private readPrepared(req:WorkEvidenceRequest,expected:string):{result:PreparationResult;resultSha256:string} {
    const row=this.db.get<{raw:string;digest:string;source:string;moduleId:string;moduleVersion:string;moduleDigest:string}>(
      "SELECT p.result_json AS raw,p.result_sha256 AS digest,r.sha256 AS source,j.module_id AS moduleId,j.module_version AS moduleVersion,j.module_digest AS moduleDigest "+liveGrants(preparationFrom,policyInstalled(this.db))+
      " AND p.result_sha256=? ORDER BY j.rowid DESC LIMIT 1",[...scopeValues(req),expected]);
    if (!row || hashed(row.raw)!==row.digest) throw Error("The saved preparation differs from its receipt.");
    this.work.readRetainedSource(req.projectId,req.taskId,req.sourceId,req.revisionId);
    const result=JSON.parse(row.raw) as PreparationResult;
    if (result.format!==1 || result.sourceSha256!==row.source || result.moduleId!==row.moduleId || result.moduleVersion!==row.moduleVersion ||
      result.moduleDigest!==row.moduleDigest || result.scope.projectId!==req.projectId || result.scope.taskId!==req.taskId ||
      result.scope.sourceId!==req.sourceId || result.scope.revisionId!==req.revisionId) throw Error("The prepared evidence does not match the owned revision.");
    return {result,resultSha256:row.digest};
  }
  prepared(req:WorkEvidenceRequest,expected?:string) {
    const pin=this.preparedDigest(req,true,expected);
    if (!pin) throw Error("Select an authorized, prepared source revision.");
    return this.readPrepared(req,pin);
  }
  pinnedPrepared(taskId:string,versionId:string,req:WorkEvidenceRequest) {
    if (!this.canReadPinned(taskId,versionId,req)) throw Error("The saved answer has no local review permission for that revision and range.");
    return this.readPrepared(req,this.version(taskId,versionId).read.resultSha256);
  }

  async revokePinned(taskId:string,versionId:string):Promise<void> {
    const task=this.task(taskId),version=this.version(taskId,versionId);
    if (task.source.revisionId===version.revisionId) throw Error("Use the current source permission to revoke this revision.");
    this.db.run("DELETE FROM work_preparation_grants WHERE project_id=? AND task_id=? AND source_id=? AND revision_id=?",
      [task.projectId,taskId,version.source.id,version.revisionId]);
    await this.db.flush();
  }

  async begin(input:WorkAskInput,preflight?:()=>void,continuation?:ContinuationApproval):Promise<WorkAnswerRun> {
    const identity=askIdentity(input),task=this.task(input.taskId);
    if (continuation) assertContinuationApproval(continuation);
    const route=continuation?.route??task.route;
    const material={...input,projectId:task.projectId,sessionId:task.sessionId,sourceId:task.source.id};
    const previous=installed(this.db)&&this.db.get<{digest:string;runId:string;versionId:string|null}>(`SELECT q.request_hash AS digest,q.run_id AS runId,v.id AS versionId
      FROM work_answer_requests q LEFT JOIN work_answer_versions v ON v.run_id=q.run_id WHERE q.task_id=? AND q.client_key=?`,[task.id,identity.client]);
    if (previous) {
      if (previous.digest!==identity.request) throw Error("This question intent belongs to a different request.");
      await this.db.flush();
      return Object.freeze({...material,runId:previous.runId,duplicate:true,...(previous.versionId?{versionId:previous.versionId}:{})});
    }
    const base={...material,runId:"run_"+randomUUID(),duplicate:false};
    const scope=requestOf(base),prepared=this.preparedDigest(scope,true,continuation?.resultSha256,!continuation);
    const handle=Object.freeze({...base,resultSha256:prepared,...(continuation?{checkpointId:continuation.checkpointId,checkpointSha256:continuation.digest}:{})});
    if (!prepared || !route || task.branchId!==input.branchId || route.accountGeneration!==input.routeGeneration) throw Error("Review the current Work branch, prepared source line range and approved route.");
    const head=this.db.get<{revision:number}>(`SELECT h.revision FROM branch_heads h WHERE h.id=? AND h.session_id=?
      AND NOT EXISTS(SELECT 1 FROM branch_runs r WHERE r.branch_id=h.id AND r.status='running')`,[task.branchId,task.sessionId]);
    if (!head || head.revision!==input.expectedRevision) throw Error("The Work branch changed or already has an active answer.");
    preflight?.();
    this.db.transaction(()=>{
      if (!installed(this.db)) for (const statement of schema) this.db.run(statement);
      if (this.preparedDigest(scope,true,prepared)!==prepared || !isDeepStrictEqual(this.task(task.id).route,task.route)) throw Error("The approved source or route changed.");
      const userMessageId=appendBranchMessage(this.db,task.sessionId,{id:task.branchId,revision:head.revision},{role:"user",content:input.question});
      const revision=head.revision+1;
      this.db.run(`INSERT INTO branch_runs(id,session_id,branch_id,source_branch_id,task_id,client_send_id,request_hash,user_message_id,
        expected_revision,accepted_revision,owned_revision,status,started_at) VALUES (?,?,?,?,?,?,?,?,?,?,?,'running',?)`,
        [handle.runId,task.sessionId,task.branchId,task.branchId,task.id,identity.client,identity.request,userMessageId,head.revision,revision,revision,currentTime()]);
      this.db.run(`INSERT INTO work_answer_requests(run_id,task_id,client_key,request_hash,source_id,revision_id,source_name,source_sha256,
        prepared_sha256,route_json,question,first_line,last_line) VALUES(?,?,?,?,?,?,?,?,?,?,?,?,?)`,[handle.runId,task.id,identity.client,identity.request,
        task.source.id,task.source.revisionId,task.source.name,task.source.sha256,prepared,JSON.stringify(route),input.question,input.firstLine,input.lastLine]);
      continuation?.attach(handle.runId);
    });
    try { await this.db.flush(); }
    catch (error) {
      // No effects began. An identical repeat can persist this failed acceptance and display its outcome.
      this.db.run("UPDATE branch_runs SET status='failed',ended_at=? WHERE id=? AND status='running'",[currentTime(),handle.runId]);
      throw error;
    }
    this.issued.add(handle);
    return handle;
  }

  allows(run:WorkAnswerRun):boolean {
    if (!run || !this.issued.has(run)) return false;
    const task=this.work.get(run.taskId);
    if (!task || task.source.revisionId!==run.revisionId || (!run.checkpointId && task.route?.accountGeneration!==run.routeGeneration)) return false;
    const pin=this.db.get<{prepared:string;route:string}>(`SELECT q.prepared_sha256 AS prepared,q.route_json AS route FROM work_answer_requests q
      JOIN branch_runs r ON r.id=q.run_id AND r.task_id=q.task_id JOIN branch_heads h ON r.session_id=h.session_id AND r.branch_id=h.id AND h.revision=r.owned_revision
      WHERE r.status='running' AND r.id=? AND r.session_id=? AND r.branch_id=? AND q.task_id=?`,[run.runId,run.sessionId,run.branchId,run.taskId]);
    return !!pin && pin.prepared===run.resultSha256 && pin.prepared===this.preparedDigest(requestOf(run),true,run.resultSha256) &&
      (run.checkpointId?allowsContinuation(this.db,this.work,run,pin.route):pin.route===JSON.stringify(task.route));
  }

  async abandon(run:WorkAnswerRun,state:"failed"|"cancelled"):Promise<void> {
    if (!run || !this.issued.has(run) || !["failed","cancelled"].includes(state)) return;
    this.db.run("UPDATE branch_runs SET status=?,ended_at=? WHERE id=? AND task_id=? AND session_id=? AND branch_id=? AND status='running'",
      [state,currentTime(),run.runId,run.taskId,run.sessionId,run.branchId]);
    await this.db.flush();
  }

  private recordCheck(versionId:string,clientKey:string,origin:"draft"|"on-demand",check:WorkCitationCheck):void {
    const diagnostics=JSON.stringify(check);
    this.db.run(`INSERT INTO work_answer_checks(id,version_id,client_key,created_at,origin,checker_id,checker_version,checker_digest,check_json,check_sha256)
      VALUES(?,?,?,?,?,?,?,?,?,?)`,["qa_"+randomUUID(),versionId,clientKey,currentTime(),origin,workCitationChecker.id,workCitationChecker.version,workCitationChecker.digest,diagnostics,hashed(diagnostics)]);
  }

  async save(run:WorkAnswerRun,markdown:string,evidence:WorkEvidence,check:WorkCitationCheck,finishReason?:WorkAnswerOutput["finishReason"],budget?:WorkAnswerBudget):Promise<WorkAnswerVersionView> {
    if (!this.allows(run)) throw Error("This answer no longer owns the approved branch, source and route.");
    if (typeof markdown!=="string"||!markdown.trim()||markdown.includes("\0")||(finishReason!==undefined&&finishReason!=="length")) throw Error("The Work answer or its completion status is invalid.");
    const scope=requestOf(run);
    assertWorkEvidence(scope,evidence);
    if (run.resultSha256!==evidence.resultSha256 || this.preparedDigest(scope,true,run.resultSha256)!==evidence.resultSha256 || this.task(run.taskId).source.sha256!==evidence.sourceSha256 ||
      !isDeepStrictEqual(check,checkWorkCitations(markdown,evidence))) throw Error("The answer check does not match the pinned evidence.");
    this.work.readRetainedSource(scope.projectId,scope.taskId,scope.sourceId,scope.revisionId);
    const prior=this.db.get<{id:string;sha256:string;finishReason:string|null;budget:string|null}>(`SELECT id,sha256,
      json_extract(read_json,'$.finishReason') AS finishReason,json_extract(read_json,'$.budget') AS budget
      FROM work_answer_versions WHERE run_id=?`,[run.runId]);
    const sha256=hashed(markdown);
    if (prior) {
      if (prior.sha256!==sha256||prior.finishReason!==(finishReason??null)||prior.budget!==(budget?JSON.stringify(budget):null)) throw Error("This run already saved a different answer.");
      await this.db.flush();
      return this.version(run.taskId,prior.id);
    }
    const cited=new Set<string>();
    for(const citation of check.citations)if(citation.valid)for(const id of citation.unitIds)cited.add(id);
    const read={firstLine:evidence.firstLine,lastLine:evidence.lastLine,totalLines:evidence.totalLines,
      unitIds:evidence.lines.filter(line=>line.status==="extracted").map(line=>line.unitId),resultSha256:evidence.resultSha256,
      units:evidence.lines.map(({unitId,firstLine,lastLine,sha256,status})=>({unitId,firstLine,lastLine,sha256,status})),
      citedUnitIds:[...cited],...(finishReason?{finishReason}:{}),...(budget?{budget}:{})};
    const versionId="answer_"+randomUUID();
    this.db.transaction(()=>{
      const sequence=this.db.get<{n:number}>("SELECT COALESCE(MAX(sequence),0)+1 n FROM work_answer_versions WHERE task_id=?",[run.taskId])!.n;
      const filename="answer-v"+sequence+".md";
      const head=this.db.get<{revision:number}>("SELECT owned_revision AS revision FROM branch_runs WHERE id=? AND task_id=?",[run.runId,run.taskId])!;
      appendBranchMessage(this.db,run.sessionId,{id:run.branchId,revision:head.revision},{role:"assistant",content:markdown});
      this.db.run("UPDATE branch_runs SET owned_revision=owned_revision+1 WHERE id=?",[run.runId]);
      this.db.run(`INSERT INTO work_answer_versions(id,task_id,run_id,sequence,created_at,filename,markdown,sha256,read_json) VALUES(?,?,?,?,?,?,?,?,?)`,
        [versionId,run.taskId,run.runId,sequence,currentTime(),filename,markdown,sha256,JSON.stringify(read)]);
      this.recordCheck(versionId,"draft","draft",check);
      checkpointSavedAnswer(this.db,this.work,this,run.taskId);
    });
    await this.db.flush();
    return this.version(run.taskId,versionId);
  }

  async saveCheck(taskId:string,versionId:string,clientIntentId:string,evidence:WorkEvidence,check:WorkCitationCheck):Promise<WorkAnswerVersionView> {
    if (!textId(clientIntentId)) throw Error("Invalid local check intent.");
    const version=this.version(taskId,versionId),task=this.task(taskId);
    const scope={projectId:task.projectId,taskId,sourceId:version.source.id,revisionId:version.revisionId,firstLine:version.read.firstLine,lastLine:version.read.lastLine};
    assertWorkEvidence(scope,evidence);
    if (!this.canReadPinned(taskId,versionId,scope) || evidence.resultSha256!==version.read.resultSha256 || evidence.sourceSha256!==version.source.sha256 ||
        !isDeepStrictEqual(check,checkWorkCitations(version.markdown,evidence))) throw Error("The local check does not match the saved answer and pinned evidence.");
    this.work.readRetainedSource(scope.projectId,scope.taskId,scope.sourceId,scope.revisionId);
    const key=hashed(clientIntentId);
    if (!this.db.get("SELECT 1 FROM work_answer_checks WHERE version_id=? AND client_key=?",[versionId,key])) this.recordCheck(versionId,key,"on-demand",check);
    await this.db.flush();
    return this.version(taskId,versionId);
  }
}

/** Export every saved version/check from the frozen physical copy; renderer paging does not truncate an archive. */
export function archivedAnswers(db:Database,taskId:string,selectedRevision:string):WorkAnswerVersionView[] {
  if (!db.exec("SELECT 1 FROM sqlite_master WHERE type='table' AND name='work_answer_versions'")[0]) return [];
  const policyPresent=!!db.exec("SELECT 1 FROM sqlite_master WHERE type='table' AND name='work_preparation_policy'")[0];
  const st=db.prepare("SELECT "+liveGrants(fullFields,policyPresent)+" "+versionFrom+" WHERE v.task_id=? ORDER BY v.sequence");
  const checks=db.prepare("SELECT "+checkFields+" FROM work_answer_checks WHERE version_id=? ORDER BY rowid DESC");
  const versions:WorkAnswerVersionView[]=[];
  try {
    st.bind([taskId]);
    while (st.step()) {
      const row=st.getAsObject() as unknown as VersionRow;
      checks.bind([row.id]);
      const accepted:CheckRow[]=[];
      while (checks.step()) accepted.push(checks.getAsObject() as unknown as CheckRow);
      checks.reset();versions.push(view(row,selectedRevision,accepted));
    }
  } finally { st.free();checks.free(); }
  return versions;
}
