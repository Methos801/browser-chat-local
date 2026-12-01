import { randomUUID } from "node:crypto";
import { isDeepStrictEqual } from "node:util";
import type { RolePin, RoleTextResult } from "../modelRoleTypes";
import type { BroadcastComparison, BroadcastComparisonMember, BroadcastConflictInput, ConflictInput, ConflictNote,
  ReviewConflictInput, ReviewLead, ReviewScope, RoleReviewPanelView, RoleReviewRequest, RoleReviewView } from "../roleComparisonTypes";
import type { WorkRoute } from "../workTypes";
import { ChatBranchRoutes } from "../store/chatBranchRoutes";
import type { ChatPanes } from "../store/chatPanes";
import type { AppDb } from "../store/db";
import { hashed } from "../store/profileFiles";

const now=()=>new Date().toISOString();
const maximumAnswerBytes=128*1024,maximumEvidenceBytes=32768,maximumQuestionBytes=4096;
type ReviewRow={run_id:string;session_id:string;branch_id:string;message_id:string;branch_revision:number;client_key:string;request_hash:string;
  pin:string;answer_hash:string;evidence:string;question:string;state:RoleReviewView["state"];created_at:string;finished_at:string|null;critique:string|null;reported_model:string|null};
type RunRow={id:string;branch_id:string;status:"running"|"completed"|"cancelled"|"failed"|"interrupted";user_message_id:string;accepted_revision:number;owned_revision:number};
const schema=[
  `CREATE TABLE role_reviews(run_id TEXT PRIMARY KEY,session_id TEXT NOT NULL,branch_id TEXT NOT NULL,message_id TEXT NOT NULL,branch_revision INTEGER NOT NULL,
    client_key TEXT NOT NULL,request_hash TEXT NOT NULL,pin TEXT NOT NULL,answer_hash TEXT NOT NULL,evidence TEXT NOT NULL,question TEXT NOT NULL,
    state TEXT NOT NULL,created_at TEXT NOT NULL,finished_at TEXT,critique TEXT,reported_model TEXT,UNIQUE(session_id,branch_id,client_key),
    FOREIGN KEY(session_id,branch_id) REFERENCES branch_heads(session_id,id),FOREIGN KEY(session_id,message_id) REFERENCES session_messages(session_id,id))`,
  `CREATE TABLE role_conflict_notes(id TEXT PRIMARY KEY,target TEXT NOT NULL,client_key TEXT NOT NULL,evidence_quote TEXT NOT NULL,reason TEXT NOT NULL,
    created_at TEXT NOT NULL,UNIQUE(target,client_key))`,
  "CREATE INDEX role_review_by_answer ON role_reviews(session_id,branch_id,message_id)",
  `CREATE TRIGGER role_review_inputs_immutable BEFORE UPDATE OF run_id,session_id,branch_id,message_id,branch_revision,client_key,request_hash,pin,answer_hash,evidence,question,created_at
    ON role_reviews BEGIN SELECT RAISE(ABORT,'Review input is immutable'); END`,
  "CREATE TRIGGER role_review_result_immutable BEFORE UPDATE ON role_reviews WHEN OLD.state!='pending' BEGIN SELECT RAISE(ABORT,'Review result is immutable'); END",
  "CREATE TRIGGER role_conflict_immutable BEFORE UPDATE ON role_conflict_notes BEGIN SELECT RAISE(ABORT,'Recorded conflict note is immutable'); END",
  `CREATE TRIGGER role_review_delete_owner BEFORE DELETE ON branch_heads BEGIN
    DELETE FROM role_conflict_notes WHERE target IN (SELECT run_id FROM role_reviews WHERE session_id=OLD.session_id AND branch_id=OLD.id);
    DELETE FROM role_reviews WHERE session_id=OLD.session_id AND branch_id=OLD.id; END`,
];
function bounded(value:unknown,bytes:number):value is string {
  return typeof value==="string"&&value.trim().length>0&&Buffer.byteLength(value,"utf8")<=bytes;
}
function routeIdentity(route:WorkRoute) {return [route.connectionId,route.modelId,route.protocol,route.destination,route.accountGeneration];}
function keys(input:object,allowed:string[]):boolean {return !!input&&Object.keys(input).every(k=>allowed.includes(k));}
function firstDifference(left:string,right:string) {
  let index=0,line=1;
  while(index<left.length&&left[index]===right[index]){
    if(left[index]==="\n"||(left[index]==="\r"&&left[index+1]!=="\n"))line++;
    index++;
  }
  const start=Math.max(0,index-64),end=index+192;
  return {line,baselineExcerpt:left.slice(start,end),comparedExcerpt:right.slice(start,end)};
}

export class RoleComparisons {
  private readonly routes:ChatBranchRoutes;
  constructor(private readonly db:AppDb,private readonly panes:ChatPanes) {this.routes=new ChatBranchRoutes(db);}
  private table(name:string):boolean {return !!this.db.get("SELECT 1 FROM sqlite_master WHERE type='table' AND name=?",[name]);}
  private install():void {if (!this.table("role_reviews")) for(const sql of schema)this.db.run(sql);}
  private head(sessionId:string,branchId:string):number {
    const row=this.db.get<{revision:number}>(`SELECT h.revision FROM branch_heads h WHERE h.session_id=? AND h.id=?
      AND NOT EXISTS(SELECT 1 FROM branch_tasks t WHERE t.session_id=h.session_id AND t.controller_id='work:v1')`,[sessionId,branchId]);
    if (!row)throw Error("Choose an existing Chat branch.");
    return row.revision;
  }
  /** Find the first final assistant response inside this run's user exchange, excluding subsequent user turns. */
  private response(sessionId:string,run:RunRow):{id:string;text:string}|undefined {
    if (run.status!=="completed"||run.owned_revision<=run.accepted_revision)return;
    return this.db.get<{id:string;text:string}>(`SELECT a.message_id AS id,json_extract(a.json,'$.content') AS text
      FROM branch_transcript u JOIN branch_transcript a ON a.session_id=u.session_id AND a.branch_id=u.branch_id AND a.position>u.position
      WHERE u.session_id=? AND u.branch_id=? AND u.message_id=? AND u.role='user' AND a.role='assistant'
      AND a.position-u.position<=? AND COALESCE(json_array_length(a.json,'$.toolCalls'),0)=0 AND json_type(a.json,'$.content')='text'
      AND NOT EXISTS(SELECT 1 FROM branch_transcript following WHERE following.session_id=u.session_id AND following.branch_id=u.branch_id
        AND following.position>u.position AND following.position<a.position AND following.role='user') ORDER BY a.position LIMIT 1`,
      [sessionId,run.branch_id,run.user_message_id,run.owned_revision-run.accepted_revision]);
  }
  private lead(scope:ReviewScope):ReviewLead {
    const {sessionId,branchId,messageId}=scope;
    this.head(sessionId,branchId);
    const selection=this.db.get<{text:string;userId:string|null}>(`SELECT json_extract(a.json,'$.content') AS text,
      (SELECT u.message_id FROM branch_transcript u WHERE u.session_id=a.session_id AND u.branch_id=a.branch_id AND u.position<a.position AND u.role='user'
        ORDER BY u.position DESC LIMIT 1) AS userId FROM branch_transcript a WHERE a.session_id=? AND a.branch_id=? AND a.message_id=?
        AND a.role='assistant' AND COALESCE(json_array_length(a.json,'$.toolCalls'),0)=0 AND json_type(a.json,'$.content')='text'`,[sessionId,branchId,messageId]);
    if (!selection?.userId || !bounded(selection.text,maximumAnswerBytes))throw Error("Choose a completed text answer within the review size limit.");
    const run=this.db.get<RunRow>("SELECT * FROM branch_runs WHERE session_id=? AND user_message_id=?",[sessionId,selection.userId]);
    const result:ReviewLead={messageId,text:selection.text};
    if(run) {
      if(this.response(sessionId,run)?.id!==messageId)throw Error("Choose the completed response from its original turn.");
      result.runId=run.id;result.requestedRoute=this.routes.run(sessionId,run.branch_id,run.id);result.reportedModel=this.routes.observation(sessionId,run.branch_id,run.id);
    }
    return result;
  }
  private notes(target:string):ConflictNote[] {
    if(!this.table("role_conflict_notes"))return [];
    return this.db.all<ConflictNote>(`SELECT id,evidence_quote AS evidenceQuote,reason,created_at AS createdAt,'user' AS author,'unresolved' AS state
      FROM role_conflict_notes WHERE target=? ORDER BY rowid`,[target]);
  }
  private view(row:ReviewRow,answer:string):RoleReviewView {
    if(hashed(answer)!==row.answer_hash)throw Error("The archived answer no longer matches its review input.");
    return {runId:row.run_id,sessionId:row.session_id,branchId:row.branch_id,messageId:row.message_id,expectedRevision:row.branch_revision,
      answer,evidence:row.evidence,question:row.question,pin:JSON.parse(row.pin),state:row.state,createdAt:row.created_at,
      ...(row.finished_at?{finishedAt:row.finished_at}:{}),...(row.critique!==null?{text:row.critique}:{}),
      ...(row.reported_model?{reportedModel:row.reported_model}:{}),notes:this.notes(row.run_id),verification:"unverified"};
  }
  review(sessionId:string,branchId:string,messageId:string,offset=0):RoleReviewPanelView {
    if(!Number.isSafeInteger(offset)||offset<0)throw Error("Invalid critique page.");
    const lead=this.lead({sessionId,branchId,messageId});
    const rows=this.table("role_reviews")?this.db.all<ReviewRow>(
      "SELECT * FROM role_reviews WHERE session_id=? AND branch_id=? AND message_id=? ORDER BY rowid DESC LIMIT 16 OFFSET ?",[sessionId,branchId,messageId,offset]):[];
    const total=this.table("role_reviews")?this.db.get<{n:number}>("SELECT count(*) AS n FROM role_reviews WHERE session_id=? AND branch_id=? AND message_id=?",[sessionId,branchId,messageId])!.n:0;
    return {lead,reviews:rows.map(row=>this.view(row,lead.text)),total};
  }
  async begin(input:RoleReviewRequest,pinProvider:()=>RolePin):Promise<{view:RoleReviewView;duplicate:boolean}> {
    if(!keys(input,["sessionId","branchId","messageId","role","expectedRevision","clientIntentId","roleVersion","route","evidence","question"])||
      (input.role!==undefined&&input.role!=="reviewer"&&input.role!=="worker")||
      ![input.sessionId,input.branchId,input.messageId].every(s=>bounded(s,2048))||!bounded(input.clientIntentId,256)||
      !Number.isSafeInteger(input.expectedRevision)||input.expectedRevision<0||!Number.isSafeInteger(input.roleVersion)||!input.route||
      !bounded(input.evidence,maximumEvidenceBytes)||!bounded(input.question,maximumQuestionBytes))throw Error("Choose a review question, evidence excerpt and reviewer route within the limits.");
    const role=input.role??"reviewer",lead=this.lead(input),key=hashed(input.clientIntentId),fingerprint=hashed(JSON.stringify([
      input.messageId,input.expectedRevision,input.roleVersion,routeIdentity(input.route),input.question,input.evidence,hashed(lead.text),
      ...(role==="worker"?[role]:[])]));
    let row!:ReviewRow,duplicate=false,issued:RolePin|undefined;
    this.db.transaction(()=>{
      this.install();
      const prior=this.db.get<ReviewRow>("SELECT * FROM role_reviews WHERE session_id=? AND branch_id=? AND client_key=?",[input.sessionId,input.branchId,key]);
      if(prior){
        if(prior.request_hash!==fingerprint)throw Error("This review intent belongs to a different bundle.");
        row=prior;duplicate=true;return;
      }
      if(this.head(input.sessionId,input.branchId)!==input.expectedRevision)throw Error("The Chat branch changed. Review its current answer and evidence.");
      if(this.db.get("SELECT 1 FROM role_reviews WHERE session_id=? AND branch_id=? AND state='pending'",[input.sessionId,input.branchId]))throw Error("A critique is already active on this branch.");
      issued=pinProvider();
      const required=role==="reviewer"?["user-text","model-output","source-excerpts"]:["user-text","source-excerpts"];
      if(issued.role!==role||issued.version!==input.roleVersion||!isDeepStrictEqual(issued.route,input.route)||
        !required.every(kind=>issued!.permittedData.some(r=>r===kind)))throw Error("The approved role or permitted data changed.");
      const bytes=Buffer.byteLength(input.evidence)+Buffer.byteLength(input.question)+(role==="reviewer"?Buffer.byteLength(lead.text):0);
      if(bytes>issued.limits.maxInputBytes)throw Error("The selected bundle exceeds this role's input budget.");
      const id="review_"+randomUUID();
      this.db.run(`INSERT INTO role_reviews(run_id,session_id,branch_id,message_id,branch_revision,client_key,request_hash,pin,answer_hash,evidence,question,state,created_at)
        VALUES(?,?,?,?,?,?,?,?,?,?,?,'pending',?)`,[id,input.sessionId,input.branchId,input.messageId,input.expectedRevision,key,fingerprint,
        JSON.stringify(issued),hashed(lead.text),input.evidence,input.question,now()]);
      row=this.db.get<ReviewRow>("SELECT * FROM role_reviews WHERE run_id=?",[id])!;
    });
    await this.db.flush();
    const view=this.view(row,lead.text);if(issued)view.pin=issued;
    return {view,duplicate};
  }
  private owned(view:RoleReviewView):ReviewRow|undefined {
    return this.db.get<ReviewRow>("SELECT * FROM role_reviews WHERE run_id=? AND session_id=? AND branch_id=? AND message_id=?",
      [view.runId,view.sessionId,view.branchId,view.messageId]);
  }
  allows(view:RoleReviewView):boolean {
    const row=this.owned(view);
    if(!row||!["pending","completed"].includes(row.state)||row.branch_revision!==view.expectedRevision||row.answer_hash!==hashed(view.answer)||row.question!==view.question||row.evidence!==view.evidence||
       !isDeepStrictEqual(JSON.parse(row.pin),view.pin))return false;
    try{return this.head(view.sessionId,view.branchId)===row.branch_revision && hashed(this.lead(view).text)===row.answer_hash;}catch{return false;}
  }
  async save(view:RoleReviewView,result:RoleTextResult):Promise<RoleReviewView> {
    if(!this.allows(view)||!bounded(result.text,maximumAnswerBytes)||(result.reportedModel!==undefined&&
      (!bounded(result.reportedModel,1024)||/[\x00-\x1f\x7f]/.test(result.reportedModel))))throw Error("The review scope or result is unavailable.");
    const row=this.owned(view)!;
    if(row.state==="completed"){
      if(row.critique!==result.text||row.reported_model!==(result.reportedModel??null))throw Error("The saved critique is immutable.");
    }else this.db.run("UPDATE role_reviews SET state='completed',finished_at=?,critique=?,reported_model=? WHERE run_id=? AND state='pending'",
      [now(),result.text,result.reportedModel??null,view.runId]);
    await this.db.flush();return this.view(this.owned(view)!,view.answer);
  }
  async stop(view:RoleReviewView,state:"failed"|"cancelled"|"interrupted"):Promise<void> {
    if(!["failed","cancelled","interrupted"].includes(state)||!this.owned(view))throw Error("Unknown review owner.");
    this.db.run("UPDATE role_reviews SET state=?,finished_at=? WHERE run_id=? AND state='pending'",[state,now(),view.runId]);await this.db.flush();
  }
  async recover():Promise<void> {
    if(!this.table("role_reviews")||!this.db.get("SELECT 1 FROM role_reviews WHERE state='pending' LIMIT 1"))return;
    this.db.run("UPDATE role_reviews SET state='interrupted',finished_at=? WHERE state='pending'",[now()]);await this.db.flush();
  }
  comparison(sessionId:string,branchId:string):BroadcastComparison|undefined {
    this.head(sessionId,branchId);
    if(!this.table("chat_broadcast_recipients"))return;
    const member=this.db.get<{id:string}>("SELECT group_id AS id FROM chat_broadcast_recipients WHERE session_id=? AND branch_id=?",[sessionId,branchId]);
    if(!member)return;
    const group=this.panes.broadcastGroup(member.id);
    if(!group)throw Error("The original broadcast is unavailable.");
    const answers=new Map<string,string>();
    const recipients=group.recipients.map(target=>{
      const {sessionId,branchId,route}=target;
      const view:BroadcastComparisonMember={sessionId,branchId,route,state:target.claimed?"awaiting-result":"unsubmitted"};
      try{this.head(sessionId,branchId);}catch{return {...view,state:"unavailable" as const};}
      const run=this.db.get<RunRow>("SELECT * FROM branch_runs WHERE session_id=? AND branch_id=? AND client_send_id=?",[sessionId,branchId,target.clientSendId]);
      if(!run)return view;
      view.runId=run.id;view.state=run.status;
      const pin=this.routes.run(sessionId,branchId,run.id);
      const user=this.db.get<{text:string}>(`SELECT json_extract(json,'$.content') AS text FROM branch_transcript WHERE session_id=? AND branch_id=?
        AND position=0 AND message_id=? AND role='user'`,[sessionId,branchId,run.user_message_id]);
      const expected=group.context?group.prompt+"\n\nSelected context:\n"+group.context:group.prompt;
      if(!target.claimed||!isDeepStrictEqual(pin,route)||user?.text!==expected){view.state="unavailable";return view;}
      view.reportedModel=this.routes.observation(sessionId,branchId,run.id);
      if(run.status!=="completed")return view;
      const reply=this.response(sessionId,run);
      if(!reply){view.state="unavailable";return view;}
      view.messageId=reply.id;view.answerSha256=hashed(reply.text);view.answer=reply.text.slice(0,32768);view.truncated=view.answer.length<reply.text.length;
      answers.set(sessionId,reply.text);
      return view;
    });
    const hashes=recipients.map(row=>row.answerSha256);
    const wording=hashes.length<2||hashes.some(value=>!value)?"insufficient":new Set(hashes).size===1?"identical":"different";
    const baseline=recipients.find(row=>answers.has(row.sessionId)),differences:BroadcastComparison["differences"]=[];
    if(baseline)for(const row of recipients){
      const text=answers.get(row.sessionId);
      if(text!==undefined&&row.answerSha256!==baseline.answerSha256)differences.push({baselineSessionId:baseline.sessionId,
        comparedSessionId:row.sessionId,...firstDifference(answers.get(baseline.sessionId)!,text)});
    }
    return {groupId:group.groupId,groupDigest:group.digest,prompt:group.prompt,evidence:group.context,
      verification:"unverified",wording,recipients,notes:this.notes(group.groupId),differences};
  }
  private async record(target:string,evidence:string,input:ConflictInput):Promise<void> {
    if(!bounded(input.clientIntentId,256)||!bounded(input.evidenceQuote,4096)||!bounded(input.reason,4096)||!evidence.includes(input.evidenceQuote))throw Error("Quote part of the selected evidence and explain the unresolved conflict.");
    const key=hashed(input.clientIntentId);
    this.db.transaction(()=>{
      this.install();
      const previous=this.db.get<{evidence_quote:string;reason:string}>("SELECT evidence_quote,reason FROM role_conflict_notes WHERE target=? AND client_key=?",[target,key]);
      if(previous){
        if(previous.evidence_quote!==input.evidenceQuote||previous.reason!==input.reason)throw Error("This note intent already recorded a different observation.");
        return;
      }
      const count=this.db.get<{n:number}>("SELECT count(*) AS n FROM role_conflict_notes WHERE target=?",[target])!.n;
      if(count>=32)throw Error("This comparison already has 32 saved conflict notes.");
      this.db.run("INSERT INTO role_conflict_notes(id,target,client_key,evidence_quote,reason,created_at) VALUES(?,?,?,?,?,?)",
        ["conflict_"+randomUUID(),target,key,input.evidenceQuote,input.reason,now()]);
    });await this.db.flush();
  }
  async conflict(input:BroadcastConflictInput):Promise<BroadcastComparison> {
    if(!keys(input,["sessionId","branchId","groupDigest","evidenceQuote","reason","clientIntentId"]))throw Error("Invalid evidence note.");
    const group=this.comparison(input.sessionId,input.branchId);
    if(!group||group.groupDigest!==input.groupDigest)throw Error("The selected broadcast or evidence changed.");
    await this.record(group.groupId,group.evidence,input);
    return this.comparison(input.sessionId,input.branchId)!;
  }
  async reviewConflict(input:ReviewConflictInput):Promise<RoleReviewView> {
    if(!keys(input,["sessionId","branchId","runId","evidenceQuote","reason","clientIntentId"]))throw Error("Invalid evidence note.");
    this.head(input.sessionId,input.branchId);
    const row=this.table("role_reviews")&&this.db.get<ReviewRow>("SELECT * FROM role_reviews WHERE run_id=? AND session_id=? AND branch_id=? AND state='completed'",
      [input.runId,input.sessionId,input.branchId]);
    if(!row)throw Error("Choose a completed critique on this branch.");
    const lead=this.lead({sessionId:input.sessionId,branchId:input.branchId,messageId:row.message_id});
    await this.record(row.run_id,row.evidence,input);
    return this.view(row,lead.text);
  }
}
