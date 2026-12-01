import {legacyClippedAttachment} from "../services/attachmentCoverage";
import { createHash, randomUUID } from "node:crypto";
import { isDeepStrictEqual } from "node:util";
import type { AcceptedTurn, BranchInfo, BranchMessage, BranchSnapshot, PartialReply, ChatSearchHit, RunStatus, TurnIntent } from "../branchTypes";
import type { ChatMessage, Conversation } from "../ipc";
import type { AppDb } from "./db";
import { defaultBranchId } from "./branchSchema";
import { dropChatPaneSession } from "./chatPanes";
import { ChatBranchRoutes } from "./chatBranchRoutes";

interface ConvRow {
  id: string;
  connection_id: string;
  model_id: string;
  title: string;
  created_at: string;
  updated_at: string;
}

type Head = {id: string; revision: number};
/** Host callers verify their Chat or Work owner before appending to an expected branch head. */
export function appendBranchMessage(db:AppDb,sessionId:string,head:Head,message:ChatMessage): string {
  const id = "msg_" + randomUUID();
  db.run("INSERT INTO session_messages(id,session_id,role,json) VALUES (?,?,?,?)", [id,sessionId,message.role,JSON.stringify(message)]);
  db.run(`INSERT INTO branch_messages(session_id,branch_id,position,message_id)
    SELECT ?,?,COALESCE(MAX(position),-1)+1,? FROM branch_messages WHERE branch_id=? AND session_id=?`,[sessionId,head.id,id,head.id,sessionId]);
  if (db.run("UPDATE branch_heads SET revision=revision+1 WHERE session_id=? AND id=? AND revision=?",[sessionId,head.id,head.revision])!==1) {
    throw Error("The branch changed. Reload its current revision.");
  }
  return id;
}
export const WORK_CONTROLLER = "work:v1";
const chatScope = "NOT EXISTS (SELECT 1 FROM branch_tasks w WHERE w.session_id=conversations.id AND w.controller_id=?)";
type Run = {
  id: string; branch_id: string; status: RunStatus; request_hash: string;
  owned_revision: number; accepted_revision: number;
};

export class ConversationStore {
  constructor(private readonly db: AppDb) {}

  list(connectionId?: string): Conversation[] {
    const rows = connectionId
      ? this.db.all<ConvRow>("SELECT * FROM conversations WHERE connection_id = ? AND "+chatScope+" ORDER BY updated_at DESC", [connectionId,WORK_CONTROLLER])
      : this.db.all<ConvRow>("SELECT * FROM conversations WHERE "+chatScope+" ORDER BY updated_at DESC",[WORK_CONTROLLER]);
    return rows.map(toConversation);
  }

  get(sessionId: string): Conversation | undefined {
    const row = this.db.get<ConvRow>("SELECT * FROM conversations WHERE id = ? AND "+chatScope, [sessionId,WORK_CONTROLLER]);
    return row && toConversation(row);
  }

  isWorkSession(sessionId: string): boolean {
    return !!this.db.get("SELECT 1 FROM branch_tasks WHERE session_id=? AND controller_id=?",[sessionId,WORK_CONTROLLER]);
  }

  private requireChat(sessionId: string): void {
    if (this.isWorkSession(sessionId)) throw Error("Open this assignment in Work.");
  }

  create(connectionId: string, modelId: string): Conversation {
    const id = "conv_" + randomUUID();
    const now = new Date().toISOString();
    const title = "new conversation";
    this.db.transaction(() => {
      this.db.run("INSERT INTO conversations (id,connection_id,model_id,title,created_at,updated_at) VALUES (?,?,?,?,?,?)",
        [id, connectionId, modelId, title, now, now]);
      this.db.run("INSERT INTO branch_heads (id,session_id,revision,created_at) VALUES (?,?,0,?)", [defaultBranchId(id), id, now]);
    });
    return {id, connectionId, modelId, title, createdAt: now, updatedAt: now};
  }

  private head(sessionId: string, branchId: string): Head {
    this.requireChat(sessionId);
    const head = this.db.get<Head>("SELECT id,revision FROM branch_heads WHERE session_id=? AND id=?", [sessionId, branchId]);
    if (!head) throw Error("This conversation branch is unavailable. Reload its history.");
    return head;
  }

  private messages(sessionId: string, branchId: string): BranchMessage[] {
    this.requireChat(sessionId);
    const attached=this.db.get("SELECT 1 FROM sqlite_master WHERE name='chat_attachment_questions' AND type='table'");
    const query=attached?"SELECT t.message_id,t.json,q.view_json FROM branch_transcript t LEFT JOIN branch_runs r ON r.session_id=t.session_id AND r.user_message_id=t.message_id LEFT JOIN chat_attachment_questions q ON q.run_id=r.id WHERE t.session_id=? AND t.branch_id=? ORDER BY t.position":
      "SELECT message_id,json FROM branch_transcript WHERE session_id=? AND branch_id=? ORDER BY position";
    return this.db.all<{message_id:string;json:string;view_json?:string}>(query,[sessionId,branchId]
    ).map(row => {
      let message: ChatMessage;
      try { message = JSON.parse(row.json); } catch { message = {role: "user", content: row.json}; }
      let attachments:BranchMessage["attachments"]=row.view_json?JSON.parse(row.view_json):undefined;
      if(!attachments&&message.role==="user"&&message.content){
        const old=legacyClippedAttachment(message.content);
        if(old)attachments={legacy:true,prompt:old.prompt,files:[{name:old.name,coverage:"partial",start:old.start,end:old.end}]};
      }
      return {id:row.message_id,message,...(attachments?{attachments}:{})};
    });
  }

  snapshot(sessionId: string, branchId = defaultBranchId(sessionId)): BranchSnapshot {
    const {revision} = this.head(sessionId, branchId);
    const explicit=this.db.get("SELECT 1 FROM sqlite_master WHERE name='chat_explicit_forks' AND type='table'");
    const branches = this.db.all<{id:string; parent_id:string|null; fork_message_id:string|null; created_at:string; retained:number}>(
      "SELECT id,parent_id,fork_message_id,created_at,"+(explicit?"EXISTS(SELECT 1 FROM chat_explicit_forks f WHERE f.branch_id=h.id)":"0")+
      " AS retained FROM branch_heads h WHERE session_id=? ORDER BY parent_id IS NOT NULL,created_at,rowid", [sessionId]
    ).map((b): BranchInfo => ({id:b.id,...(b.parent_id===null?{}:{parentId:b.parent_id,forkMessageId:b.fork_message_id!,forkKind:b.retained?"after":"edit"}),createdAt:b.created_at}));
    const partialReplies=this.db.get("SELECT 1 FROM sqlite_master WHERE name='chat_partial_replies'") ?
      this.db.all<PartialReply>("SELECT p.run_id AS runId,r.user_message_id AS afterMessageId,p.text,p.reason FROM chat_partial_replies p JOIN branch_runs r ON r.id=p.run_id WHERE r.session_id=? AND r.branch_id=? ORDER BY r.rowid",[sessionId,branchId]) : [];
    return {branchId, revision, branches, messages: this.messages(sessionId, branchId),...(partialReplies.length?{partialReplies}:{})};
  }

  savePartial(session:string,branch:string,run:string,text:string,reason:PartialReply["reason"]):void {
    if(!text.trim())return;
    this.db.transaction(()=>{
      this.db.run("CREATE TABLE IF NOT EXISTS chat_partial_replies(run_id TEXT PRIMARY KEY REFERENCES branch_runs(id) ON DELETE CASCADE,text TEXT NOT NULL,reason TEXT NOT NULL)");
      this.db.run("INSERT OR IGNORE INTO chat_partial_replies(run_id,text,reason) SELECT id,?,? FROM branch_runs WHERE id=? AND session_id=? AND branch_id=? AND task_id IS NULL AND status IN ('failed','cancelled','interrupted')",[text,reason,run,session,branch]);
    });
  }

  /** Keep an accepted exchange through its final response. No run, send, or grant is created. */
  forkAfter(sessionId:string,branchId:string,expectedRevision:number,messageId:string,clientIntentId:string):BranchSnapshot {
    this.requireChat(sessionId);
    if (!Number.isSafeInteger(expectedRevision)||expectedRevision<0||typeof clientIntentId!=="string"||!clientIntentId.trim()||clientIntentId.length>256) throw Error("Invalid conversation branch intent.");
    const digest=createHash("sha256").update(JSON.stringify([branchId,expectedRevision,messageId])).digest("hex");
    let target="";
    this.db.transaction(()=>{
      this.db.run(`CREATE TABLE IF NOT EXISTS chat_explicit_forks(session_id TEXT NOT NULL,client_id TEXT NOT NULL,request_hash TEXT NOT NULL,
        branch_id TEXT NOT NULL UNIQUE,PRIMARY KEY(session_id,client_id),
        FOREIGN KEY(session_id,branch_id) REFERENCES branch_heads(session_id,id) ON DELETE CASCADE)`);
      const prior=this.db.get<{branch_id:string;request_hash:string}>("SELECT branch_id,request_hash FROM chat_explicit_forks WHERE session_id=? AND client_id=?",[sessionId,clientIntentId]);
      if (prior) {
        if (prior.request_hash!==digest) throw Error("This branch intent already belongs to another exchange.");
        target=prior.branch_id;
        return;
      }
      const head=this.head(sessionId,branchId);
      if (head.revision!==expectedRevision) throw Error("The branch changed. Review the selected exchange.");
      const selected=this.db.get<{position:number}>(`SELECT position FROM branch_transcript WHERE session_id=? AND branch_id=? AND message_id=?
        AND role='assistant' AND COALESCE(json_array_length(json,'$.toolCalls'),0)=0`,[sessionId,branchId,messageId]);
      if (!selected) throw Error("Choose a completed assistant response from the selected branch.");
      const producing=this.db.get<{status:RunStatus}>(`SELECT status FROM branch_runs WHERE session_id=? AND user_message_id=(
        SELECT message_id FROM branch_transcript WHERE session_id=? AND branch_id=? AND role='user' AND position<? ORDER BY position DESC LIMIT 1)`,
        [sessionId,sessionId,branchId,selected.position]);
      if (producing&&producing.status!=="completed") throw Error("Wait for the selected exchange to finish before branching.");
      const turns=this.db.all<{role:string;calls:string|null;reply:string|null}>(`SELECT role,json_extract(json,'$.toolCalls') AS calls,json_extract(json,'$.toolCallId') AS reply
        FROM branch_transcript WHERE session_id=? AND branch_id=? AND position<=? ORDER BY position`,[sessionId,branchId,selected.position]);
      const pending:(string|null)[]=[];
      let hasUser=false;
      for (const turn of turns) {
        if (turn.role==="tool") {
          const index=pending.indexOf(turn.reply);
          if (index<0) throw Error("The selected history contains an unmatched tool result.");
          pending.splice(index,1);
        } else {
          if (pending.length) throw Error("The selected history contains an incomplete tool exchange.");
          if (turn.role==="user") hasUser=true;
          if (turn.role==="assistant"&&turn.calls) {
            const calls:NonNullable<ChatMessage["toolCalls"]>=JSON.parse(turn.calls);
            for (const call of calls) pending.push(call.id??null);
          }
        }
      }
      if (!hasUser) throw Error("Choose an exchange with a user question.");
      target="branch_"+randomUUID();
      this.db.run("INSERT INTO branch_heads(id,session_id,parent_id,fork_message_id,revision,created_at) VALUES(?,?,?,?,?,?)",
        [target,sessionId,branchId,messageId,selected.position+1,new Date().toISOString()]);
      this.db.run(`INSERT INTO branch_messages(session_id,branch_id,position,message_id) SELECT session_id,?,position,message_id
        FROM branch_messages WHERE session_id=? AND branch_id=? AND position<=?`,[target,sessionId,branchId,selected.position]);
      this.db.run("INSERT INTO chat_explicit_forks(session_id,client_id,request_hash,branch_id) VALUES(?,?,?,?)",[sessionId,clientIntentId,digest,target]);
    });
    return this.snapshot(sessionId,target);
  }

  /** Literal title and complete textual message search. Images remain binary attachments. */
  search(query:string,limit=50):ChatSearchHit[] {
    if (typeof query!=="string"||query.length>512||!Number.isSafeInteger(limit)||limit<1||limit>100) throw Error("Use a search query of up to 512 characters and 1–100 results.");
    const term=query.trim();
    if (!term) return [];
    return this.db.all<ChatSearchHit>(`WITH sources AS (
      SELECT c.id AS sessionId,h.id AS branchId,NULL AS messageId,c.title,c.title AS body,c.updated_at,-1 AS position
      FROM conversations c JOIN branch_heads h ON h.session_id=c.id WHERE NOT EXISTS(SELECT 1 FROM branch_tasks w WHERE w.session_id=c.id AND w.controller_id=?)
      UNION ALL SELECT c.id,b.branch_id,b.message_id,c.title,
        COALESCE(json_extract(b.json,'$.content'),'')||char(10)||COALESCE(json_extract(b.json,'$.toolResult'),'')||char(10)||COALESCE(json_extract(b.json,'$.toolCalls'),''),
        c.updated_at,b.position FROM branch_transcript b JOIN conversations c ON c.id=b.session_id
        WHERE NOT EXISTS(SELECT 1 FROM branch_tasks w WHERE w.session_id=c.id AND w.controller_id=?)
      ), matches AS (SELECT *,instr(lower(body),lower(?)) AS hit FROM sources)
      SELECT sessionId,branchId,messageId,title,substr(body,max(1,hit-48),200) AS snippet FROM matches WHERE hit>0
      ORDER BY updated_at DESC,sessionId,branchId,position DESC LIMIT ?`,[WORK_CONTROLLER,WORK_CONTROLLER,term,limit]);
  }

  /** Compatibility reader for default history and consumers that only need provider messages. */
  load(sessionId: string, branchId = defaultBranchId(sessionId)): ChatMessage[] {
    return this.messages(sessionId, branchId).map(row => row.message);
  }

  findSubmission(sessionId: string, clientSendId: string): {branchId: string; runId: string} | undefined {
    this.requireChat(sessionId);
    return this.db.get<{branchId:string;runId:string}>(
      "SELECT branch_id AS branchId,id AS runId FROM branch_runs WHERE session_id=? AND client_send_id=?", [sessionId, clientSendId]);
  }

  acceptTurn(sessionId: string, intent: TurnIntent, user: ChatMessage): AcceptedTurn {
    this.requireChat(sessionId);
    const digest = intentDigest(intent, user);
    let receipt!: AcceptedTurn;
    this.db.transaction(() => {
      const previous = this.db.get<Run>("SELECT * FROM branch_runs WHERE session_id=? AND client_send_id=?", [sessionId, intent.clientSendId]);
      if (previous) {
        if (previous.request_hash !== digest) throw Error("This send ID already belongs to a different submission. Reload the conversation.");
        receipt = {branchId: previous.branch_id, runId: previous.id, revision: previous.accepted_revision, duplicate: true};
        return;
      }

      const source = this.head(sessionId, intent.branchId);
      if (source.revision !== intent.expectedRevision) throw Error("The branch changed. Reload its current revision and send again.");
      const now = new Date().toISOString();
      let head = source;
      if (intent.forkAt !== undefined) {
        const fork = this.db.get<{position:number}>(
          "SELECT position FROM branch_transcript WHERE session_id=? AND branch_id=? AND message_id=? AND role='user'", [sessionId, source.id, intent.forkAt]);
        if (!fork) throw Error("Choose a user message from this branch to retry or edit.");
        head = {id: "branch_" + randomUUID(), revision: fork.position};
        this.db.run("INSERT INTO branch_heads (id,session_id,parent_id,fork_message_id,revision,created_at) VALUES (?,?,?,?,?,?)",
          [head.id, sessionId, source.id, intent.forkAt, head.revision, now]);
        this.db.run(`INSERT INTO branch_messages(session_id,branch_id,position,message_id)
          SELECT session_id,?,position,message_id FROM branch_messages WHERE branch_id=? AND session_id=? AND position<?`, [head.id, source.id, sessionId, fork.position]);
        // Fork creation changes the source head. Its active writer can only finish on that source.
        this.advance(sessionId, source);
        this.db.run("UPDATE branch_runs SET owned_revision=? WHERE branch_id=? AND status='running' AND owned_revision=?",
          [source.revision + 1, source.id, source.revision]);
      } else {
        this.requireIdle(source.id);
      }
      const userId = this.insertMessage(sessionId, head, user);
      const revision = head.revision + 1;
      const runId = "run_" + randomUUID();
      this.db.run(`INSERT INTO branch_runs(id,session_id,branch_id,source_branch_id,client_send_id,request_hash,user_message_id,
        expected_revision,accepted_revision,owned_revision,status,started_at) VALUES (?,?,?,?,?,?,?,?,?,?,'running',?)`,
        [runId, sessionId, head.id, source.id, intent.clientSendId, digest, userId, source.revision, revision, revision, now]);
      this.touch(sessionId, now, user);
      receipt = {branchId: head.id, runId, revision, duplicate: false};
    });
    return receipt;
  }

  appendForRun(sessionId: string, branchId: string, runId: string, message: ChatMessage): number {
    if (message?.role !== "assistant" && message?.role !== "tool") throw Error("A model run can append assistant and tool messages only.");
    let revision!: number;
    this.db.transaction(() => {
      const head = this.ownedHead(sessionId, branchId, runId);
      this.insertMessage(sessionId, head, message);
      revision = head.revision + 1;
      this.db.run("UPDATE branch_runs SET owned_revision=? WHERE id=?", [revision, runId]);
      this.touch(sessionId, new Date().toISOString());
    });
    return revision;
  }

  finishRun(sessionId: string, branchId: string, runId: string, status: "completed" | "failed" | "cancelled"): void {
    if (!["completed", "failed", "cancelled"].includes(status)) throw Error("Invalid final run status.");
    this.db.transaction(() => {
      this.ownedHead(sessionId, branchId, runId);
      this.db.run("UPDATE branch_runs SET status=?,ended_at=? WHERE id=?", [status, new Date().toISOString(), runId]);
    });
  }

  private ownedHead(sessionId: string, branchId: string, runId: string): Head {
    this.requireChat(sessionId);
    const head = this.db.get<Head>(`SELECT h.id,h.revision FROM branch_heads h JOIN branch_runs r
      ON h.session_id=r.session_id AND h.id=r.branch_id AND h.revision=r.owned_revision
      WHERE h.session_id=? AND h.id=? AND r.id=? AND r.status='running'`, [sessionId, branchId, runId]);
    if (!head) throw Error("This run no longer owns the branch. Reload its current history.");
    return head;
  }

  private requireIdle(branchId: string): void {
    if (this.db.get("SELECT 1 FROM branch_runs WHERE branch_id=? AND status='running'", [branchId]))
      throw Error("This branch already has an active response. Wait for it to finish or fork an earlier message.");
  }

  private advance(sessionId: string, head: Head): void {
    if (this.db.run("UPDATE branch_heads SET revision=revision+1 WHERE session_id=? AND id=? AND revision=?", [sessionId, head.id, head.revision]) !== 1)
      throw Error("The branch changed. Reload its current revision.");
  }

  private insertMessage(sessionId: string, head: Head, message: ChatMessage): string {
    return appendBranchMessage(this.db,sessionId,head,message);
  }

  /** Trusted legacy fixture/seed entry point. A changed accepted prefix must use a sibling branch. */
  replaceMessages(sessionId: string, messages: ChatMessage[]): void {
    this.db.transaction(() => {
      const head = this.head(sessionId, defaultBranchId(sessionId));
      this.requireIdle(head.id);
      const original = this.load(sessionId, head.id);
      if (original.length > messages.length || original.some((message, i) => !isDeepStrictEqual(message, messages[i])))
        throw Error("Stored history has changed. Fork the earlier user message to edit it.");
      for (const message of messages.slice(original.length)) {
        this.insertMessage(sessionId, head, message);
        head.revision++;
      }
      this.touch(sessionId, new Date().toISOString(), messages.find(m => m.role === "user"));
    });
  }

  /** Trusted append for import/fixtures; all running model responses use appendForRun. */
  append(sessionId: string, msg: ChatMessage): void {
    this.db.transaction(() => {
      const head = this.head(sessionId, defaultBranchId(sessionId));
      this.requireIdle(head.id);
      this.insertMessage(sessionId, head, msg);
      this.touch(sessionId, new Date().toISOString(), msg);
    });
  }

  rename(sessionId: string, title: string): void {
    this.requireChat(sessionId);
    if (!title.trim() || title.length > 120) throw Error("Use a title of 1–120 characters");
    this.db.run("UPDATE conversations SET title=?,updated_at=? WHERE id=?", [title.trim(), new Date().toISOString(), sessionId]);
  }

  delete(sessionId: string): void {
    this.requireChat(sessionId);
    this.db.transaction(() => {
      dropChatPaneSession(this.db,sessionId);
      if(this.db.get("SELECT 1 FROM sqlite_master WHERE name='chat_partial_replies'"))this.db.run("DELETE FROM chat_partial_replies WHERE run_id IN (SELECT id FROM branch_runs WHERE session_id=?)",[sessionId]);
      new ChatBranchRoutes(this.db).dropSession(sessionId);
      if (this.db.get("SELECT 1 FROM sqlite_master WHERE name='chat_explicit_forks' AND type='table'")) this.db.run("DELETE FROM chat_explicit_forks WHERE session_id=?",[sessionId]);
      for (const table of ["branch_runs", "branch_tasks", "branch_messages", "branch_heads", "session_messages"])
        this.db.run("DELETE FROM " + table + " WHERE session_id=?", [sessionId]);
      this.db.run("DELETE FROM messages WHERE conversation_id=?", [sessionId]);
      this.db.run("DELETE FROM conversations WHERE id=?", [sessionId]);
    });
  }

  private touch(sessionId: string, now: string, user?: ChatMessage): void {
    this.db.run("UPDATE conversations SET updated_at=? WHERE id=?", [now, sessionId]);
    if (user?.role === "user" && user.content)
      this.db.run("UPDATE conversations SET title=? WHERE id=? AND title='new conversation'", [user.content.slice(0, 70), sessionId]);
  }
}

function intentDigest(intent: TurnIntent, user: ChatMessage): string {
  const onlyKeys = (object: object, keys: string[]) => Object.keys(object).every(key => keys.includes(key));
  if (!intent || typeof intent !== "object" || !onlyKeys(intent, ["branchId","expectedRevision","clientSendId","forkAt","useOriginalAttachment"]) ||
      typeof intent.branchId !== "string" || !intent.branchId || !Number.isSafeInteger(intent.expectedRevision) || intent.expectedRevision < 0 ||
      typeof intent.clientSendId !== "string" || !intent.clientSendId.trim() || intent.clientSendId.length > 256 ||
      (intent.useOriginalAttachment!==undefined&&(intent.useOriginalAttachment!==true||!intent.forkAt)) ||
      (intent.forkAt !== undefined && (typeof intent.forkAt !== "string" || !intent.forkAt))) throw Error("Invalid conversation send intent.");
  if (!user || user.role !== "user" || !onlyKeys(user, ["role","content","images"]) ||
      (user.content !== undefined && typeof user.content !== "string") ||
      (user.images !== undefined && (!Array.isArray(user.images) || user.images.some(i => !i || i.type !== "image" ||
        !onlyKeys(i, ["type","data","mimeType"]) || typeof i.data !== "string" || typeof i.mimeType !== "string"))))
    throw Error("A send must contain a user message with text or images.");
  return createHash("sha256").update(JSON.stringify([intent.branchId, intent.expectedRevision, intent.forkAt ?? null, user.content ?? null,
    user.images?.map(i => [i.mimeType, i.data]) ?? null,...(intent.useOriginalAttachment?["original-attachment"]:[])])).digest("hex");
}

function toConversation(r: ConvRow): Conversation {
  return {id: r.id, connectionId: r.connection_id, modelId: r.model_id, title: r.title, createdAt: r.created_at, updatedAt: r.updated_at};
}
