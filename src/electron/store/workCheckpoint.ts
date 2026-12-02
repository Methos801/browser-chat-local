import { createHash, randomUUID } from "node:crypto";
import { isDeepStrictEqual } from "node:util";
import type { Database } from "sql.js";
import type { PreparationResult } from "../preparationTypes";
import type { CheckpointEffect, WorkCheckpointAnnotation, WorkCheckpointPacket, WorkCheckpointView, WorkContinueInput } from "../workCheckpointTypes";
import type { WorkAnswerRun, WorkAskInput } from "../workAnswerTypes";
import type { WorkRoute } from "../workTypes";
import type { WorkAnswerStore } from "./workAnswer";
import type { AppDb } from "./db";
import type { WorkStore } from "./work";
import { hashed } from "./profileFiles";
import { RunLedger } from "./runLedger";

const schema=[
  `CREATE TABLE IF NOT EXISTS work_checkpoints(
    id TEXT PRIMARY KEY,task_id TEXT NOT NULL REFERENCES work_assignments(id),version_id TEXT NOT NULL REFERENCES work_answer_versions(id),
    parent_id TEXT REFERENCES work_checkpoints(id),kind TEXT NOT NULL CHECK(kind IN('milestone','annotation')),created_at TEXT NOT NULL,
    packet_json TEXT NOT NULL,packet_sha256 TEXT NOT NULL)`,
  "CREATE UNIQUE INDEX IF NOT EXISTS work_checkpoint_milestone ON work_checkpoints(version_id) WHERE kind='milestone'",
  "CREATE TABLE IF NOT EXISTS work_checkpoint_heads(task_id TEXT PRIMARY KEY REFERENCES work_assignments(id),checkpoint_id TEXT NOT NULL REFERENCES work_checkpoints(id))",
  `CREATE TABLE IF NOT EXISTS work_checkpoint_annotations(task_id TEXT NOT NULL,client_key TEXT NOT NULL,request_hash TEXT NOT NULL,
     checkpoint_id TEXT NOT NULL REFERENCES work_checkpoints(id),PRIMARY KEY(task_id,client_key))`,
  `CREATE TABLE IF NOT EXISTS work_checkpoint_continuations(task_id TEXT NOT NULL,client_key TEXT NOT NULL,request_hash TEXT NOT NULL,
     checkpoint_id TEXT NOT NULL REFERENCES work_checkpoints(id),packet_sha256 TEXT NOT NULL,run_id TEXT NOT NULL UNIQUE REFERENCES branch_runs(id),
     route_json TEXT NOT NULL,PRIMARY KEY(task_id,client_key))`,
  "CREATE TRIGGER IF NOT EXISTS work_checkpoint_content_immutable BEFORE UPDATE ON work_checkpoints BEGIN SELECT RAISE(ABORT,'Accepted checkpoints are immutable'); END",
  "CREATE TRIGGER IF NOT EXISTS work_continuation_immutable BEFORE UPDATE ON work_checkpoint_continuations BEGIN SELECT RAISE(ABORT,'Accepted continuations are immutable'); END",
];
const exists=(db:AppDb,name="work_checkpoints")=>!!db.get("SELECT 1 FROM sqlite_master WHERE type='table' AND name=?",[name]);
const install=(db:AppDb)=>{if (!exists(db)) for (const sql of schema) db.run(sql);};
const issued=new WeakMap<WorkCheckpointPacket,string>();
function freeze(value:object) {
  for (const item of Object.values(value)) if (item && typeof item==="object" && !Object.isFrozen(item)) freeze(item);
  Object.freeze(value);
}
export function assertCheckpointPacket(packet:WorkCheckpointPacket):void {
  if (!issued.has(packet)) throw Error("Use the saved checkpoint issued for this continuation.");
}
const head=(db:AppDb,taskId:string)=>db.get<{id:string}>("SELECT checkpoint_id AS id FROM work_checkpoint_heads WHERE task_id=?",[taskId])?.id;
function packetById(db:AppDb,taskId:string,id:string):WorkCheckpointPacket {
  const saved=db.get<{raw:string;digest:string;version:string;parent:string|null}>("SELECT packet_json AS raw,packet_sha256 AS digest,version_id AS version,parent_id AS parent FROM work_checkpoints WHERE task_id=? AND id=?",[taskId,id]);
  if (!saved || hashed(saved.raw)!==saved.digest) throw Error("The selected checkpoint is missing or differs from its accepted digest.");
  const packet:WorkCheckpointPacket=JSON.parse(saved.raw);
  if (packet.schema!==1 || packet.id!==id || packet.taskId!==taskId || packet.output.versionId!==saved.version || (packet.parentId??null)!==saved.parent) throw Error("Checkpoint ownership or provenance is inconsistent.");
  freeze(packet);issued.set(packet,saved.digest);
  return packet;
}
interface MessageRow {id:string;position:number;role:string;json:string}
function prefix(db:AppDb,session:string,branch:string,count:number,branchRevision:number):WorkCheckpointPacket["prefix"] {
  if (!Number.isSafeInteger(count) || count<2) throw Error("The accepted branch prefix is unavailable.");
  const sha=createHash("sha256").update("browser-chat:work-prefix:v1\n");
  let first="",last="",position=0;
  while (position<count) {
    const batch=db.all<MessageRow>(`SELECT message_id AS id,position,role,json FROM branch_transcript
      WHERE session_id=? AND branch_id=? AND position>=? AND position<? ORDER BY position LIMIT 128`,[session,branch,position,count]);
    if (!batch.length) throw Error("The represented Work branch has missing messages.");
    for (const row of batch) {
      if (row.position!==position) throw Error("The represented Work branch has a gap.");
      if (position===0) first=row.id;
      sha.update(JSON.stringify([row.position,row.id,row.role,row.json])).update("\n");
      last=row.id;position++;
    }
  }
  return {firstMessageId:first,lastMessageId:last,count,branchRevision,sha256:sha.digest("hex")};
}
function pending(ledger:RunLedger,session:string,branch:string,owner?:string,capture=false):CheckpointEffect[] {
  const effects:CheckpointEffect[]=[];
  for (const run of ledger.receipts(session,branch)) for (const effect of run.effects) {
    if (capture && run.runId!==owner) continue;
    if (effect.state!=="prepared" && effect.state!=="submitted" && !(effect.state==="unknown"&&!effect.reconciliation)) continue;
    if (run.runId===owner && effect.state!=="unknown" && (!capture || effect.operation==="work.saveMarkdown" && effect.kind==="file")) continue;
    effects.push({runId:run.runId,key:effect.key,state:effect.state});
  }
  return effects;
}
function insertPacket(db:AppDb,packet:WorkCheckpointPacket,kind:"milestone"|"annotation"):void {
  const body=JSON.stringify(packet);
  db.run("INSERT INTO work_checkpoints(id,task_id,version_id,parent_id,kind,created_at,packet_json,packet_sha256) VALUES(?,?,?,?,?,?,?,?)",
    [packet.id,packet.taskId,packet.output.versionId,packet.parentId??null,kind,packet.createdAt,body,hashed(body)]);
  if (packet.parentId) {
    if (db.run("UPDATE work_checkpoint_heads SET checkpoint_id=? WHERE task_id=? AND checkpoint_id=?",[packet.id,packet.taskId,packet.parentId])!==1) throw Error("The checkpoint changed during publication.");
  } else db.run("INSERT INTO work_checkpoint_heads(task_id,checkpoint_id) VALUES(?,?)",[packet.taskId,packet.id]);
}

/** Appended inside the transaction publishing the answer. Reconciliation of older versions uses the same branch proof. */
export function checkpointSavedAnswer(db:AppDb,work:WorkStore,answers:WorkAnswerStore,taskId:string):void {
  if (!exists(db,"work_answer_versions") || !db.get("SELECT 1 FROM work_answer_versions WHERE task_id=?",[taskId])) return;
  install(db);
  const missing=db.all<{id:string}>(`SELECT v.id FROM work_answer_versions v WHERE v.task_id=? AND NOT EXISTS(
    SELECT 1 FROM work_checkpoints cp WHERE cp.version_id=v.id AND cp.kind='milestone') ORDER BY v.sequence`,[taskId]);
  for (const item of missing) {
    const task=work.get(taskId),version=answers.version(taskId,item.id);
    if (!task) throw Error("The saved Work owner is missing.");
    const run=db.get<{position:number;expected:number;accepted:number;owned:number;taskRevision:number}>(`SELECT m.position,r.expected_revision AS expected,
      r.accepted_revision AS accepted,r.owned_revision AS owned,t.revision AS taskRevision FROM branch_runs r
      JOIN branch_tasks t ON t.id=r.task_id AND t.session_id=r.session_id AND t.branch_id=r.branch_id
      JOIN branch_transcript m ON m.session_id=r.session_id AND m.branch_id=r.branch_id AND m.message_id=r.user_message_id AND m.role='user'
      WHERE r.id=? AND r.task_id=? AND r.session_id=? AND r.branch_id=?`,[version.runId,taskId,task.sessionId,task.branchId]);
    if (!run || run.accepted!==run.expected+1 || run.owned!==run.accepted+1) throw Error("Unable to anchor the saved answer to its accepted Work run.");
    const messages=db.all<MessageRow>(`SELECT message_id AS id,position,role,json FROM branch_transcript WHERE session_id=? AND branch_id=?
      AND position BETWEEN ? AND ? ORDER BY position`,[task.sessionId,task.branchId,run.position,run.position+1]);
    const recent=messages.map(row=>({messageId:row.id,role:row.role as "user"|"assistant",content:JSON.parse(row.json).content as string}));
    if (recent.length!==2 || recent[0].role!=="user" || recent[0].content!==version.question || recent[1].role!=="assistant" || recent[1].content!==version.markdown ||
      messages.some((row,i)=>!isDeepStrictEqual(JSON.parse(row.json),{role:recent[i].role,content:recent[i].content}))) throw Error("The saved question or answer differs from its accepted exchange.");
    const request=db.get<{first:number;last:number}>("SELECT first_line AS first,last_line AS last FROM work_answer_requests WHERE task_id=? AND run_id=? AND source_id=? AND revision_id=?",
      [taskId,version.runId,version.source.id,version.revisionId]);
    if (!request || version.read.firstLine!==request.first || version.read.lastLine!==request.last ||
      version.read.firstLine<1 || version.read.firstLine>version.read.lastLine || version.read.firstLine>version.read.totalLines) throw Error("The source range differs from the accepted question.");
    const prep=db.get<{job:string;raw:string;digest:string}>(`SELECT p.job_id AS job,p.result_json AS raw,rc.result_sha256 AS digest FROM work_prepared_results p
      JOIN work_preparation_jobs j ON j.id=p.job_id JOIN work_preparation_receipts rc ON rc.job_id=j.id AND rc.result_sha256=p.result_sha256
      WHERE j.task_id=? AND j.revision_id=? AND rc.result_sha256=?`,[taskId,version.revisionId,version.read.resultSha256]);
    if (!prep || hashed(prep.raw)!==prep.digest) throw Error("Unable to anchor the saved source coverage.");
    const result=JSON.parse(prep.raw) as PreparationResult;
    if (result.scope.taskId!==taskId||result.scope.projectId!==task.projectId||result.scope.revisionId!==version.revisionId||result.scope.sourceId!==version.source.id||
      result.sourceSha256!==version.source.sha256||result.coverage.totalLines!==version.read.totalLines) throw Error("The accepted source preparation has inconsistent ownership.");
    const check=db.get<{id:string}>("SELECT id FROM work_answer_checks WHERE version_id=? AND origin='draft'",[version.id]);
    if (!check) throw Error("The initial citation check is missing.");
    const parentId=head(db,taskId),previous=parentId?packetById(db,taskId,parentId):undefined;
    if (previous && previous.output.sequence>=version.sequence) throw Error("The checkpoint sequence requires recovery.");
    const sameSource=previous?.source.id===version.source.id && previous.source.revisionId===version.revisionId;
    const packet:WorkCheckpointPacket={schema:1,id:"checkpoint_"+randomUUID(),...(parentId?{parentId}:{}),taskId,projectId:task.projectId,sessionId:task.sessionId,
      branchId:task.branchId,taskRevision:run.taskRevision,createdAt:version.createdAt,objective:task.objective,completionCriterion:task.completionCriterion,
      instructionHash:hashed(JSON.stringify([task.objective,task.completionCriterion,run.taskRevision])),
      source:{...version.source,resultSha256:prep.digest,firstLine:version.read.firstLine,lastLine:version.read.lastLine,totalLines:version.read.totalLines,
        coverage:result.coverage,readUnitIds:version.read.unitIds,citedUnitIds:version.read.citedUnitIds},
      output:{versionId:version.id,sequence:version.sequence,sha256:version.sha256,route:version.route,question:version.question,markdown:version.markdown,
        ...(version.finishReason?{finishReason:version.finishReason}:{}),...(version.budget?{budget:version.budget}:{})},
      prefix:prefix(db,task.sessionId,task.branchId,run.position+2,run.owned),decisions:sameSource?previous!.decisions:[],
      ...(sameSource&&previous?.openQuestion?{openQuestion:previous.openQuestion}:{}),
      steps:[{id:"prepare",state:"completed",reference:prep.job},{id:"answer",state:"completed",reference:version.id},{id:"check",state:"completed",reference:check.id}],
      pendingEffects:pending(new RunLedger(db),task.sessionId,task.branchId,version.runId,true),recent};
    insertPacket(db,packet,"milestone");
  }
}

/** Prove an unrepresented tail contains only settled unanswered handoff attempts on this exact represented milestone. */
function acceptedTail(db:AppDb,packet:WorkCheckpointPacket,currentHead:number,ownRun?:string):boolean {
  const before=ownRun?db.get<{n:number}>("SELECT expected_revision n FROM branch_runs WHERE id=? AND task_id=? AND session_id=? AND branch_id=? AND status='running'",
    [ownRun,packet.taskId,packet.sessionId,packet.branchId])?.n:currentHead;
  if (before===undefined || before<packet.prefix.branchRevision || currentHead<before) return false;
  const liveCount=db.get<{n:number}>("SELECT COUNT(*) n FROM branch_messages WHERE session_id=? AND branch_id=?",[packet.sessionId,packet.branchId])!.n;
  if (liveCount!==packet.prefix.count+currentHead-packet.prefix.branchRevision) return false;
  const count=before-packet.prefix.branchRevision;
  if (!count) return true;
  // An explicit annotation can preserve an already verified tail of its parent.
  const lineage=db.all<{id:string;kind:string}>(`WITH RECURSIVE lineage(id,parent_id,kind) AS (
    SELECT id,parent_id,kind FROM work_checkpoints WHERE id=? AND task_id=?
    UNION SELECT p.id,p.parent_id,p.kind FROM lineage c JOIN work_checkpoints p ON p.id=c.parent_id
    WHERE c.kind='annotation' AND p.task_id=? AND p.version_id=?) SELECT id,kind FROM lineage`,[packet.id,packet.taskId,packet.taskId,packet.output.versionId]);
  if (!lineage.some(row=>row.kind==="milestone")) return false;
  const ancestry=new Set(lineage.map(row=>row.id));
  const rows=db.all<{position:number;json:string;checkpoint:string;expected:number;accepted:number;owned:number;question:string}>(`SELECT m.position,m.json,c.checkpoint_id AS checkpoint,
    r.expected_revision AS expected,r.accepted_revision AS accepted,r.owned_revision AS owned,q.question FROM branch_transcript m
    JOIN branch_runs r ON r.user_message_id=m.message_id AND r.session_id=m.session_id AND r.branch_id=m.branch_id AND r.task_id=?
    JOIN work_answer_requests q ON q.run_id=r.id AND q.task_id=r.task_id AND q.request_hash=r.request_hash
    JOIN work_checkpoint_continuations c ON c.run_id=r.id AND c.task_id=r.task_id AND c.route_json=q.route_json
    WHERE m.session_id=? AND m.branch_id=? AND m.role='user' AND m.position>=? AND m.position<?
    AND r.status IN ('failed','cancelled','interrupted') AND q.source_id=? AND q.revision_id=? AND q.first_line=? AND q.last_line=?
    AND NOT EXISTS(SELECT 1 FROM work_answer_versions v WHERE v.run_id=r.id) ORDER BY m.position`,
    [packet.taskId,packet.sessionId,packet.branchId,packet.prefix.count,packet.prefix.count+count,packet.source.id,packet.source.revisionId,packet.source.firstLine,packet.source.lastLine]);
  return rows.length===count && rows.every((r,i)=>r.position===packet.prefix.count+i && ancestry.has(r.checkpoint) &&
    r.expected===packet.prefix.branchRevision+i && r.accepted===r.expected+1 && r.owned===r.accepted && r.json===JSON.stringify({role:"user",content:r.question}));
}

function readiness(db:AppDb,work:WorkStore,ledger:RunLedger,packet:WorkCheckpointPacket,ownRun?:string):WorkCheckpointView {
  const livePending=pending(ledger,packet.sessionId,packet.branchId,ownRun);
  const report=(ready:boolean,reason:string)=>({packet,ready,reason,livePending:livePending.slice(0,32)});
  const current=head(db,packet.taskId);
  if (current!==packet.id) {
    // The owning run can finish its local save after its own successor becomes the new checkpoint.
    if (!ownRun || !db.get(`SELECT 1 FROM work_checkpoints cp JOIN work_answer_versions v ON v.id=cp.version_id
      WHERE cp.id=? AND cp.parent_id=? AND cp.task_id=? AND cp.kind='milestone' AND v.run_id=?`,[current??"",packet.id,packet.taskId,ownRun])) return report(false,"A newer checkpoint is active.");
  }
  if (livePending.length) return report(false,"A pending or uncertain effect needs reconciliation.");
  const task=work.get(packet.taskId);
  if (!task || task.projectId!==packet.projectId || task.sessionId!==packet.sessionId || task.branchId!==packet.branchId ||
    task.source.id!==packet.source.id || task.source.revisionId!==packet.source.revisionId || task.source.sha256!==packet.source.sha256 || !task.allowLocalPreparation) return report(false,"The selected source revision or its permission changed.");
  const owner=db.get<{revision:number;taskRevision:number}>(`SELECT h.revision,t.revision AS taskRevision FROM branch_heads h JOIN branch_tasks t
    ON t.id=? AND t.session_id=h.session_id AND t.branch_id=h.id WHERE h.session_id=? AND h.id=?`,[task.id,task.sessionId,task.branchId]);
  if (!owner || owner.taskRevision!==packet.taskRevision || hashed(JSON.stringify([task.objective,task.completionCriterion,owner.taskRevision]))!==packet.instructionHash) return report(false,"The task objective or instructions changed.");
  if ((!ownRun && db.get("SELECT 1 FROM branch_runs WHERE session_id=? AND branch_id=? AND status='running'",[task.sessionId,task.branchId])) ||
    !acceptedTail(db,packet,owner.revision,ownRun)) return report(false,"The Work branch changed or another answer is active.");
  try {
    if (!isDeepStrictEqual(prefix(db,task.sessionId,task.branchId,packet.prefix.count,packet.prefix.branchRevision),packet.prefix)) return report(false,"The represented conversation prefix differs from its accepted digest.");
  } catch {return report(false,"The represented conversation prefix has missing or inconsistent messages.");}
  const provenance=db.get<{markdown:string;sha:string;source:string;prep:string;route:string;question:string;first:number;last:number;sourceId:string;revisionId:string}>(`SELECT v.markdown,v.sha256 AS sha,q.source_sha256 AS source,q.prepared_sha256 AS prep,q.route_json AS route,q.question,
    q.first_line AS first,q.last_line AS last,q.source_id AS sourceId,q.revision_id AS revisionId
    FROM work_answer_versions v JOIN work_answer_requests q ON q.run_id=v.run_id AND q.task_id=v.task_id WHERE v.task_id=? AND v.id=?`,[task.id,packet.output.versionId]);
  if (!provenance || hashed(provenance.markdown)!==packet.output.sha256 || provenance.sha!==packet.output.sha256 || provenance.question!==packet.output.question ||
    provenance.source!==packet.source.sha256 || provenance.prep!==packet.source.resultSha256 || provenance.first!==packet.source.firstLine ||
    provenance.last!==packet.source.lastLine || provenance.sourceId!==packet.source.id || provenance.revisionId!==packet.source.revisionId ||
    !isDeepStrictEqual(JSON.parse(provenance.route),packet.output.route)) return report(false,"The saved answer or its source provenance changed.");
  try {
    work.readSource(task.projectId,task.id,task.source.id,task.source.revisionId);
    const prepared=db.get<{raw:string;digest:string}>(`SELECT p.result_json AS raw,rc.result_sha256 AS digest FROM work_prepared_results p
      JOIN work_preparation_receipts rc ON rc.job_id=p.job_id AND rc.result_sha256=p.result_sha256 JOIN work_preparation_jobs j ON j.id=p.job_id
      WHERE j.task_id=? AND j.revision_id=? AND rc.result_sha256=?`,[task.id,task.source.revisionId,packet.source.resultSha256]);
    if (!prepared || hashed(prepared.raw)!==prepared.digest) return report(false,"The prepared evidence differs from its accepted digest.");
  } catch {return report(false,"The saved source bytes are missing or changed.");}
  return report(true,"Ready to continue from the accepted answer.");
}

export interface ContinuationApproval {route:WorkRoute;checkpointId:string;digest:string;resultSha256:string;attach(runId:string):void}
const approvals=new WeakSet<ContinuationApproval>();
export function assertContinuationApproval(approval:ContinuationApproval):void {
  if (!approvals.has(approval)) throw Error("The continuation route requires an explicit approval for this checkpoint.");
}
export function allowsContinuation(db:AppDb,work:WorkStore,run:WorkAnswerRun,routeJson:string):boolean {
  if (!run.checkpointId || !exists(db)) return false;
  const consent=db.get<{route:string;digest:string}>(`SELECT route_json AS route,packet_sha256 AS digest FROM work_checkpoint_continuations
    WHERE task_id=? AND run_id=? AND checkpoint_id=?`,[run.taskId,run.runId,run.checkpointId]);
  if (!consent || consent.route!==routeJson || consent.digest!==run.checkpointSha256) return false;
  try {
    const packet=packetById(db,run.taskId,run.checkpointId);
    return issued.get(packet)===consent.digest && run.sourceId===packet.source.id && run.revisionId===packet.source.revisionId &&
      run.firstLine===packet.source.firstLine && run.lastLine===packet.source.lastLine &&
      readiness(db,work,new RunLedger(db),packet,run.runId).ready;
  } catch {return false;}
}

const validText=(value:unknown,max:number):value is string=>typeof value==="string"&&value.length<=max&&!value.includes("\0")&&!!value.trim();
export class WorkCheckpointStore {
  constructor(private readonly db:AppDb,private readonly work:WorkStore,private readonly answers:WorkAnswerStore,private readonly ledger:RunLedger) {}

  /** Only a previously submitted, interrupted local save with independently verified durable bytes can be reconciled here. */
  async recoverLocalArtifacts():Promise<void> {
    if (!exists(this.db)) return;
    let after="";
    for (;;) {
      // Stable ledger keys support one-at-a-time verification even when reconciliation replaces a meta row.
      const found=this.db.get<{key:string;session:string;branch:string;runId:string;taskId:string;versionId:string;checkpointId:string;effect:string}>(`WITH entries AS (
        SELECT key,CASE WHEN json_valid(value) THEN value ELSE '{}' END AS data FROM meta
        WHERE key GLOB 'run-ledger:v1:*' AND key>?)
        SELECT m.key,r.session_id AS session,r.branch_id AS branch,r.id AS runId,r.task_id AS taskId,
          v.id AS versionId,cp.id AS checkpointId,json_extract(e.value,'$.key') AS effect
        FROM entries m JOIN json_each(m.data,'$.effects') e
        JOIN branch_runs r ON r.id=json_extract(m.data,'$.runId') AND r.session_id=json_extract(m.data,'$.sessionId')
          AND r.branch_id=json_extract(m.data,'$.branchId') AND r.status='interrupted'
        JOIN work_answer_versions v ON v.run_id=r.id AND v.task_id=r.task_id
        JOIN work_checkpoints cp ON cp.task_id=v.task_id AND cp.version_id=v.id AND cp.kind='milestone'
        WHERE json_extract(m.data,'$.kind')='work-answer' AND json_extract(m.data,'$.state')='interrupted'
          AND json_extract(e.value,'$.kind')='file' AND json_extract(e.value,'$.operation')='work.saveMarkdown'
          AND json_extract(e.value,'$.state')='unknown' AND json_type(e.value,'$.reconciliation') IS NULL
          AND json_type(e.value,'$.submittedAt')='text'
          AND 1=(SELECT COUNT(*) FROM json_each(m.data,'$.effects') x WHERE json_extract(x.value,'$.kind')='file' AND json_extract(x.value,'$.operation')='work.saveMarkdown')
        ORDER BY m.key LIMIT 1`,[after]);
      if (!found) return;
      after=found.key;
      try {
        const packet=packetById(this.db,found.taskId,found.checkpointId),version=this.answers.version(found.taskId,found.versionId);
        if (version.runId!==found.runId || packet.sessionId!==found.session || packet.branchId!==found.branch || packet.output.versionId!==version.id ||
          packet.output.sha256!==version.sha256 || packet.output.markdown!==version.markdown || packet.output.question!==version.question || packet.output.finishReason!==version.finishReason ||
          !isDeepStrictEqual(packet.output.budget,version.budget) || !isDeepStrictEqual(packet.output.route,version.route) ||
          !isDeepStrictEqual(prefix(this.db,found.session,found.branch,packet.prefix.count,packet.prefix.branchRevision),packet.prefix)) continue;
        const assistant=packet.recent[1],saved=this.db.get<{json:string}>("SELECT json FROM branch_transcript WHERE session_id=? AND branch_id=? AND message_id=? AND position=? AND role='assistant'",
          [found.session,found.branch,packet.prefix.lastMessageId,packet.prefix.count-1]);
        if (!saved || assistant.messageId!==packet.prefix.lastMessageId || assistant.content!==version.markdown ||
          !isDeepStrictEqual(JSON.parse(saved.json),{role:"assistant",content:version.markdown})) continue;
      } catch {continue;} // A damaged local record cannot establish that the save completed.
      await this.ledger.reconcileSavedWorkArtifact(found.session,found.branch,found.runId,found.effect);
    }
  }

  private ensure(taskId:string):void {
    if (!this.work.get(taskId)) throw Error("This Work assignment is unavailable.");
    this.db.transaction(()=>checkpointSavedAnswer(this.db,this.work,this.answers,taskId));
  }
  async current(taskId:string):Promise<WorkCheckpointView|undefined> {
    this.ensure(taskId);
    await this.db.flush();
    const id=exists(this.db)&&head(this.db,taskId);
    if (!id) return;
    return readiness(this.db,this.work,this.ledger,packetById(this.db,taskId,id));
  }
  async get(taskId:string,checkpointId:string):Promise<WorkCheckpointView> {
    this.ensure(taskId);await this.db.flush();
    if (!exists(this.db)) throw Error("No checkpoint has been saved.");
    return readiness(this.db,this.work,this.ledger,packetById(this.db,taskId,checkpointId));
  }
  async annotate(input:WorkCheckpointAnnotation):Promise<WorkCheckpointView> {
    if (!input || !Object.keys(input).every(k=>["taskId","checkpointId","clientIntentId","decision","openQuestion"].includes(k)) ||
      !validText(input.taskId,128)||!validText(input.checkpointId,128)||!validText(input.clientIntentId,256) ||
      (input.decision===undefined&&input.openQuestion===undefined) || (input.decision!==undefined&&!validText(input.decision,1024)) ||
      (input.openQuestion!==undefined&&input.openQuestion!==""&&!validText(input.openQuestion,1024))) throw Error("Provide a bounded decision or open question for this checkpoint.");
    this.ensure(input.taskId);
    if (!exists(this.db)) throw Error("No checkpoint has been saved.");
    const key=hashed(input.clientIntentId),request=hashed(JSON.stringify([input.checkpointId,input.decision??null,input.openQuestion??null]));
    const prior=this.db.get<{id:string;request:string}>("SELECT checkpoint_id AS id,request_hash AS request FROM work_checkpoint_annotations WHERE task_id=? AND client_key=?",[input.taskId,key]);
    if (prior) {
      if (prior.request!==request) throw Error("This annotation intent belongs to another decision.");
      return this.get(input.taskId,prior.id);
    }
    const previous=packetById(this.db,input.taskId,input.checkpointId),state=readiness(this.db,this.work,this.ledger,previous);
    if (!state.ready) throw Error(state.reason);
    const decisions=[...previous.decisions];
    if (input.decision && !decisions.includes(input.decision)) decisions.push(input.decision);
    if (decisions.length>8) throw Error("This checkpoint already contains eight accepted decisions.");
    const {openQuestion:old,...copy}=previous, question=input.openQuestion??old;
    const packet:WorkCheckpointPacket={...copy,id:"checkpoint_"+randomUUID(),parentId:previous.id,createdAt:new Date().toISOString(),decisions,...(question?{openQuestion:question}:{})};
    this.db.transaction(()=>{
      insertPacket(this.db,packet,"annotation");
      this.db.run("INSERT INTO work_checkpoint_annotations(task_id,client_key,request_hash,checkpoint_id) VALUES(?,?,?,?)",[input.taskId,key,request,packet.id]);
    });
    await this.db.flush();
    return readiness(this.db,this.work,this.ledger,packetById(this.db,input.taskId,packet.id));
  }

  async begin(input:WorkContinueInput,approve:()=>WorkRoute):Promise<{run:WorkAnswerRun;packet:WorkCheckpointPacket;route:WorkRoute}> {
    const keys=["taskId","checkpointId","clientIntentId","connectionId","modelId","routeGeneration","question"] as const;
    if (!input || Object.keys(input).length!==keys.length || !Object.keys(input).every(k=>keys.some(key=>key===k)) ||
      !validText(input.taskId,128)||!validText(input.checkpointId,128)||!validText(input.clientIntentId,256)||!validText(input.connectionId,1024) ||
      !validText(input.modelId,2048)||!validText(input.question,4096)||!/^[a-f0-9]{64}$/.test(input.routeGeneration)) throw Error("Review the checkpoint, continuation question and selected model.");
    this.ensure(input.taskId);
    if (!exists(this.db)) throw Error("No checkpoint has been saved.");
    const key=hashed(input.clientIntentId),request=hashed(JSON.stringify(keys.map(k=>input[k])));
    const packet=packetById(this.db,input.taskId,input.checkpointId),digest=issued.get(packet)!;
    const ask:WorkAskInput={taskId:input.taskId,branchId:packet.branchId,expectedRevision:packet.prefix.branchRevision,clientIntentId:"handoff:"+key,
      revisionId:packet.source.revisionId,routeGeneration:input.routeGeneration,question:input.question,firstLine:packet.source.firstLine,lastLine:packet.source.lastLine};
    const prior=this.db.get<{hash:string;route:string;digest:string;runId:string;expected:number;versionId:string|null}>(`SELECT c.request_hash AS hash,c.route_json AS route,c.packet_sha256 AS digest,c.run_id AS runId,r.expected_revision AS expected,v.id AS versionId
      FROM work_checkpoint_continuations c JOIN branch_runs r ON r.id=c.run_id LEFT JOIN work_answer_versions v ON v.run_id=c.run_id WHERE c.task_id=? AND c.client_key=?`,[input.taskId,key]);
    if (prior) {
      if (prior.hash!==request||prior.digest!==digest) throw Error("This continuation intent belongs to another checkpoint or route.");
      await this.db.flush();
      return {packet,route:JSON.parse(prior.route),run:Object.freeze({...ask,resultSha256:packet.source.resultSha256,expectedRevision:prior.expected,checkpointId:packet.id,checkpointSha256:digest,projectId:packet.projectId,
        sessionId:packet.sessionId,sourceId:packet.source.id,runId:prior.runId,duplicate:true,...(prior.versionId?{versionId:prior.versionId}:{})})};
    }
    const live=()=>{const state=readiness(this.db,this.work,this.ledger,packet);if (!state.ready) throw Error(state.reason);};
    live();
    ask.expectedRevision=this.db.get<{revision:number}>("SELECT revision FROM branch_heads WHERE session_id=? AND id=?",[packet.sessionId,packet.branchId])!.revision;
    const selected=approve();
    if (!selected || selected.connectionId!==input.connectionId || selected.modelId!==input.modelId || selected.accountGeneration!==input.routeGeneration ||
      !["openai","anthropic","ollama"].includes(selected.protocol)) throw Error("The selected continuation route changed.");
    const destination=new URL(selected.destination);
    if (!["http:","https:"].includes(destination.protocol)||destination.username||destination.password||destination.search||destination.hash) throw Error("Invalid continuation destination.");
    const route=Object.freeze({connectionId:selected.connectionId,modelId:selected.modelId,protocol:selected.protocol,destination:selected.destination,accountGeneration:selected.accountGeneration});
    const approval=Object.freeze({route,checkpointId:packet.id,digest,resultSha256:packet.source.resultSha256,attach:(runId:string)=>{
      this.db.run("INSERT INTO work_checkpoint_continuations(task_id,client_key,request_hash,checkpoint_id,packet_sha256,run_id,route_json) VALUES(?,?,?,?,?,?,?)",
        [input.taskId,key,request,packet.id,digest,runId,JSON.stringify(route)]);
    }});
    approvals.add(approval);
    const run=await this.answers.begin(ask,live,approval);
    if (run.duplicate) throw Error("This continuation conflicts with an existing submission.");
    return {run,packet,route};
  }
}

/** Archive the frozen copy, including superseded decisions and the exact per-intent destination. */
export function archivedCheckpoints(db:Database,taskId:string) {
  if (!db.exec("SELECT 1 FROM sqlite_master WHERE type='table' AND name='work_checkpoints'")[0]) return {checkpoints:[],continuations:[]};
  const saved=db.prepare(`SELECT c.id,c.kind,c.packet_json,c.packet_sha256,h.checkpoint_id=c.id AS active FROM work_checkpoints c
    JOIN work_checkpoint_heads h ON h.task_id=c.task_id WHERE c.task_id=? ORDER BY c.rowid`,[taskId]);
  const checkpoints:{packet:WorkCheckpointPacket;sha256:string;kind:string;active:boolean}[]=[];
  try {
    while (saved.step()) {
      const row=saved.getAsObject(),raw=String(row.packet_json),sha256=String(row.packet_sha256);
      const packet=JSON.parse(raw) as WorkCheckpointPacket;
      if (hashed(raw)!==sha256 || packet.id!==row.id || packet.taskId!==taskId) throw Error("Checkpoint export could not verify its original digest and owner.");
      checkpoints.push({packet,sha256,kind:String(row.kind),active:!!row.active});
    }
  } finally {saved.free();}
  const approvals=db.prepare("SELECT run_id,checkpoint_id,packet_sha256,route_json FROM work_checkpoint_continuations WHERE task_id=? ORDER BY rowid",[taskId]);
  const continuations:{runId:string;checkpointId:string;packetSha256:string;route:WorkRoute}[]=[];
  try {while (approvals.step()) {const row=approvals.getAsObject();continuations.push({runId:String(row.run_id),checkpointId:String(row.checkpoint_id),packetSha256:String(row.packet_sha256),route:JSON.parse(String(row.route_json))});}}
  finally {approvals.free();}
  return {checkpoints,continuations};
}
