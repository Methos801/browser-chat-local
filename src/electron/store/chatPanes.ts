import { randomUUID } from "node:crypto";
import type { ChatBroadcastGroup,ChatBroadcastInput,ChatBroadcastRecipient,ChatPaneAttachment,ChatPaneLayout,ChatPaneRevision,ChatPaneSave,ChatPaneSummary,ChatPaneView } from "../chatPaneTypes";
import type { WorkRoute } from "../workTypes";
import { defaultBranchId } from "./branchSchema";
import type { ConversationStore } from "./conversations";
import type { AppDb } from "./db";
import { hashed } from "./profileFiles";

const maxFiles=16,maxFileBytes=25*1024*1024,maxPaneBytes=32*1024*1024;
const id=(prefix:string)=>prefix+"_"+randomUUID();
const installed=(db:AppDb)=>!!db.get("SELECT 1 FROM sqlite_master WHERE type='table' AND name='chat_panes'");
const schema=[
  `CREATE TABLE chat_pane_states(id TEXT PRIMARY KEY,session_id TEXT,branch_id TEXT,draft TEXT NOT NULL DEFAULT '',
    route_json TEXT,error TEXT NOT NULL DEFAULT '',status TEXT NOT NULL DEFAULT '',scroll_top REAL NOT NULL DEFAULT 0,
    skills_json TEXT,tools INTEGER NOT NULL DEFAULT 1,reasoning INTEGER NOT NULL DEFAULT 0,edit_target TEXT,
    CHECK((session_id IS NULL)=(branch_id IS NULL)),UNIQUE(session_id,branch_id),
    FOREIGN KEY(session_id,branch_id) REFERENCES branch_heads(session_id,id))`,
  `CREATE TABLE chat_panes(id TEXT PRIMARY KEY,state_id TEXT UNIQUE REFERENCES chat_pane_states(id),opened INTEGER NOT NULL,
    revision INTEGER NOT NULL DEFAULT 0)`,
  `CREATE TABLE chat_pane_attachments(state_id TEXT NOT NULL REFERENCES chat_pane_states(id),position INTEGER NOT NULL,
    name TEXT NOT NULL,mime TEXT NOT NULL,bytes BLOB NOT NULL,sha256 TEXT NOT NULL,PRIMARY KEY(state_id,position))`,
  "CREATE TABLE chat_pane_layout(singleton INTEGER PRIMARY KEY CHECK(singleton=1),active_id TEXT,split_id TEXT)",
  "INSERT INTO chat_pane_layout VALUES(1,NULL,NULL)",
  `CREATE TABLE chat_broadcast_groups(id TEXT PRIMARY KEY,client_id TEXT NOT NULL UNIQUE,digest TEXT NOT NULL,
    prompt TEXT NOT NULL,context TEXT NOT NULL,created_at TEXT NOT NULL)`,
  `CREATE TABLE chat_broadcast_recipients(group_id TEXT NOT NULL REFERENCES chat_broadcast_groups(id),position INTEGER NOT NULL,
    route_json TEXT NOT NULL,pane_id TEXT NOT NULL,session_id TEXT NOT NULL,branch_id TEXT NOT NULL,
    client_send_id TEXT NOT NULL UNIQUE,claimed_at TEXT,PRIMARY KEY(group_id,position),UNIQUE(group_id,pane_id))`,
  "CREATE TRIGGER chat_broadcast_group_immutable BEFORE UPDATE ON chat_broadcast_groups BEGIN SELECT RAISE(ABORT,'Broadcast input is immutable'); END",
  `CREATE TRIGGER chat_broadcast_recipient_immutable BEFORE UPDATE OF group_id,position,route_json,pane_id,session_id,branch_id,client_send_id
    ON chat_broadcast_recipients BEGIN SELECT RAISE(ABORT,'Broadcast recipient is immutable'); END`,
  `CREATE TRIGGER chat_broadcast_claim_once BEFORE UPDATE OF claimed_at ON chat_broadcast_recipients WHEN OLD.claimed_at IS NOT NULL OR NEW.claimed_at IS NULL
    BEGIN SELECT RAISE(ABORT,'A broadcast claim cannot be reopened'); END`,
];

type Projection={id:string;sessionId:string|null;branchId:string|null;sessionTitle:string|null;forkNumber:number;revision:number;draftPreview:string;routeJson:string|null;skillsJson:string|null;
  tools:number;reasoning:number;editTarget:string|null;error:string;status:string;scrollTop:number;attachmentCount:number};
const projections=`SELECT p.id,s.session_id AS sessionId,s.branch_id AS branchId,p.revision,substr(s.draft,1,120) AS draftPreview,s.route_json AS routeJson,
  s.error,s.status,s.scroll_top AS scrollTop,s.skills_json AS skillsJson,s.tools,s.reasoning,s.edit_target AS editTarget,
  c.title AS sessionTitle,CASE WHEN b.parent_id IS NULL THEN 0 ELSE (SELECT count(*) FROM branch_heads h
    WHERE h.session_id=b.session_id AND h.parent_id IS NOT NULL AND h.rowid<=b.rowid) END AS forkNumber,
  (SELECT count(*) FROM chat_pane_attachments a WHERE a.state_id=s.id) AS attachmentCount FROM chat_panes p JOIN chat_pane_states s ON s.id=p.state_id
  LEFT JOIN conversations c ON c.id=s.session_id LEFT JOIN branch_heads b ON b.session_id=s.session_id AND b.id=s.branch_id`;

function summary(row:Projection):ChatPaneSummary {
  const {routeJson,skillsJson,tools,reasoning,sessionTitle,forkNumber,...values}=row;
  const title=sessionTitle&&forkNumber?sessionTitle+" · Branch "+forkNumber:sessionTitle;
  return {...values,...(title?{title}:{}),route:routeJson?JSON.parse(routeJson):null,skillIds:skillsJson?JSON.parse(skillsJson):null,tools:!!tools,reasoning:!!reasoning};
}
function sized(value:unknown,max:number):value is string {return typeof value==="string" && value.length<=max;}
function routePin(route:WorkRoute):WorkRoute {
  if (!route || Object.keys(route).some(k=>!["connectionId","modelId","protocol","destination","accountGeneration"].includes(k))||
      !sized(route.connectionId,256)||!route.connectionId.trim()||!sized(route.modelId,512)||!route.modelId.trim()||
      !["openai","anthropic","ollama"].includes(route.protocol)||!sized(route.destination,2048)||!/^[a-f0-9]{64}$/.test(route.accountGeneration)) throw Error("Choose a reviewed provider route.");
  const url=new URL(route.destination);
  if (!["http:","https:"].includes(url.protocol)||url.username||url.password||/[?#]/.test(route.destination)||
      (route.destination!==url.href&&route.destination!==url.origin)) throw Error("Choose a reviewed provider endpoint.");
  return {connectionId:route.connectionId,modelId:route.modelId,protocol:route.protocol,destination:route.destination,accountGeneration:route.accountGeneration};
}
export function validateAttachments(files:ChatPaneAttachment[]):void {
  if (!Array.isArray(files)||files.length>maxFiles) throw Error("Keep at most 16 draft attachments in one pane.");
  let total=0;
  for (const f of files) {
    if (!f||Object.keys(f).some(k=>!["name","type","data"].includes(k))||!sized(f.name,255)||!f.name.trim()||/[\\/\x00-\x1f\x7f]/.test(f.name)||
        !sized(f.type,255)||/[\x00-\x1f\x7f]/.test(f.type)||!(f.data instanceof ArrayBuffer)||f.data.byteLength>maxFileBytes) throw Error("Choose a named draft file of up to 25 MiB.");
    total+=f.data.byteLength;
  }
  if (total>maxPaneBytes) throw Error("Keep draft attachments below 32 MiB per pane.");
}
function locators(db:AppDb) {return db.get<{activePaneId:string|null;splitPaneId:string|null}>("SELECT active_id AS activePaneId,split_id AS splitPaneId FROM chat_pane_layout WHERE singleton=1")!;}

/** Delete only the removed session's pane content. Original broadcast recipient IDs remain spent after deletion. */
export function dropChatPaneSession(db:AppDb,sessionId:string):void {
  if (!installed(db)) return;
  const scope="SELECT id FROM chat_pane_states WHERE session_id=?";
  db.run("DELETE FROM chat_pane_attachments WHERE state_id IN ("+scope+")",[sessionId]);
  db.run("DELETE FROM chat_panes WHERE state_id IN ("+scope+")",[sessionId]);
  db.run("DELETE FROM chat_pane_states WHERE session_id=?",[sessionId]);
  normalizeLayout(db);
}
function normalizeLayout(db:AppDb):void {
  let {activePaneId,splitPaneId}=locators(db);
  const open=(pane:string|null)=>pane&&db.get("SELECT 1 FROM chat_panes WHERE id=? AND opened=1",[pane]);
  if (!open(splitPaneId)) splitPaneId=null;
  if (!open(activePaneId)) activePaneId=splitPaneId??db.get<{id:string}>("SELECT id FROM chat_panes WHERE opened=1 ORDER BY rowid LIMIT 1")?.id??null;
  if (activePaneId===splitPaneId) splitPaneId=null;
  db.run("UPDATE chat_pane_layout SET active_id=?,split_id=? WHERE singleton=1",[activePaneId,splitPaneId]);
}

export class ChatPanes {
  constructor(private readonly db:AppDb,private readonly history:ConversationStore) {}
  private install():void {
    if (!installed(this.db)) this.db.transaction(()=>{for (const statement of schema) this.db.run(statement);});
  }
  private owner(sessionId:string,branchId:string):void {
    if (!this.history.get(sessionId)||!this.db.get("SELECT 1 FROM branch_heads WHERE session_id=? AND id=?",[sessionId,branchId])) throw Error("Select a branch in its own Chat conversation.");
  }
  private opened(paneId:string):{stateId:string;sessionId:string|null;branchId:string|null;revision:number} {
    const pane=this.db.get<{stateId:string;sessionId:string|null;branchId:string|null;revision:number}>(`SELECT p.state_id AS stateId,p.revision,s.session_id AS sessionId,s.branch_id AS branchId
      FROM chat_panes p JOIN chat_pane_states s ON s.id=p.state_id WHERE p.id=? AND p.opened=1`,[paneId]);
    if (!pane) throw Error("This Chat pane is closed or unavailable.");
    if (pane.sessionId!==null) this.owner(pane.sessionId,pane.branchId!);
    return pane;
  }
  private stateId(sessionId:string|null,branchId:string|null):string {
    const stateId=id("panestate");
    this.db.run("INSERT INTO chat_pane_states(id,session_id,branch_id) VALUES(?,?,?)",[stateId,sessionId,branchId]);
    return stateId;
  }
  private paneId(stateId:string,opened:boolean):string {
    const paneId=id("pane");
    this.db.run("INSERT INTO chat_panes(id,state_id,opened) VALUES(?,?,?)",[paneId,stateId,opened?1:0]);
    return paneId;
  }
  private activate(paneId:string):void {
    const {activePaneId,splitPaneId}=locators(this.db);
    this.db.run("UPDATE chat_pane_layout SET active_id=?,split_id=? WHERE singleton=1",[paneId,paneId===splitPaneId?activePaneId:splitPaneId]);
  }
  state():ChatPaneLayout {
    this.install();
    return {...locators(this.db),panes:this.db.all<Projection>(projections+" WHERE p.opened=1 ORDER BY p.rowid").map(summary)};
  }
  get(paneId:string):ChatPaneView {
    this.install();
    const {stateId}=this.opened(paneId);
    const {draftPreview,...view}=summary(this.db.get<Projection>(projections+" WHERE p.id=?",[paneId])!);
    const sizes=this.db.get<{size:number;largest:number}>(`SELECT COALESCE(sum(length(bytes)),0) AS size,COALESCE(max(length(bytes)),0) AS largest
      FROM chat_pane_attachments WHERE state_id=?`,[stateId])!;
    if (view.attachmentCount>maxFiles||sizes.size>maxPaneBytes||sizes.largest>maxFileBytes) throw Error("Stored draft files exceed their accepted limits.");
    const attachments=this.db.all<{name:string;mime:string;bytes:Uint8Array;sha256:string}>(
      "SELECT name,mime,bytes,sha256 FROM chat_pane_attachments WHERE state_id=? ORDER BY position",[stateId]).map(f=>{
        if (hashed(f.bytes)!==f.sha256) throw Error("Draft attachment bytes differ from the selected file.");
        return {name:f.name,type:f.mime,data:Uint8Array.from(f.bytes).buffer};
      });
    const draft=this.db.get<{draft:string}>("SELECT draft FROM chat_pane_states WHERE id=?",[stateId])!.draft;
    return {...view,draft,attachments};
  }
  revision(paneId:string):ChatPaneRevision {
    this.install();
    const {sessionId,branchId,revision}=this.opened(paneId);
    return {id:paneId,sessionId,branchId,revision};
  }
  openDraft():ChatPaneView {
    this.install();
    let paneId="";
    this.db.transaction(()=>{paneId=this.paneId(this.stateId(null,null),true);this.activate(paneId);});
    return this.get(paneId);
  }
  open(sessionId:string,branchId=defaultBranchId(sessionId)):ChatPaneView {
    this.install();this.owner(sessionId,branchId);
    let paneId="";
    this.db.transaction(()=>{
      const existing=this.db.get<{id:string}>("SELECT p.id FROM chat_panes p JOIN chat_pane_states s ON s.id=p.state_id WHERE s.session_id=? AND s.branch_id=?",[sessionId,branchId]);
      paneId=existing?.id??this.paneId(this.stateId(sessionId,branchId),true);
      this.db.run("UPDATE chat_panes SET opened=1 WHERE id=?",[paneId]);
      this.activate(paneId);
    });
    return this.get(paneId);
  }
  bind(paneId:string,sessionId:string,branchId=defaultBranchId(sessionId)):ChatPaneView {
    this.install();this.owner(sessionId,branchId);
    const current=this.opened(paneId);
    if (current.sessionId===sessionId && current.branchId===branchId) {
      this.db.flushSync();
      return this.get(paneId);
    }
    const undo=this.db.transaction(()=>{
      const target=this.db.get<{paneId:string;stateId:string;opened:number}>(`SELECT p.id AS paneId,s.id AS stateId,p.opened FROM chat_pane_states s
        JOIN chat_panes p ON p.state_id=s.id WHERE s.session_id=? AND s.branch_id=?`,[sessionId,branchId]);
      if (target?.opened) throw Error("The selected branch already has an open pane.");
      const restoreOwner=()=>this.db.run("UPDATE chat_panes SET state_id=?,revision=? WHERE id=?",[current.stateId,current.revision,paneId]);
      if (target) {
        this.db.run("UPDATE chat_panes SET state_id=NULL WHERE id=?",[target.paneId]);
        this.db.run("UPDATE chat_panes SET state_id=?,revision=revision+1 WHERE id=?",[target.stateId,paneId]);
        this.db.run("UPDATE chat_panes SET state_id=?,revision=revision+1 WHERE id=?",[current.stateId,target.paneId]);
        return ()=>{
          this.db.run("UPDATE chat_panes SET state_id=NULL WHERE id=?",[target.paneId]);
          restoreOwner();
          this.db.run("UPDATE chat_panes SET state_id=?,revision=revision-1 WHERE id=?",[target.stateId,target.paneId]);
        };
      }
      if (current.sessionId===null) {
        this.db.run("UPDATE chat_pane_states SET session_id=?,branch_id=? WHERE id=?",[sessionId,branchId,current.stateId]);
        this.db.run("UPDATE chat_panes SET revision=revision+1 WHERE id=?",[paneId]);
        return ()=>{
          this.db.run("UPDATE chat_pane_states SET session_id=NULL,branch_id=NULL WHERE id=?",[current.stateId]);
          restoreOwner();
        };
      }
      const next=this.stateId(sessionId,branchId);
      this.db.run("UPDATE chat_panes SET state_id=?,revision=revision+1 WHERE id=?",[next,paneId]);
      const previous=this.paneId(current.stateId,false);
      return ()=>{
        this.db.run("DELETE FROM chat_panes WHERE id=?",[previous]);
        restoreOwner();
        this.db.run("DELETE FROM chat_pane_states WHERE id=?",[next]);
      };
    });
    try {
      const pane=this.get(paneId);
      this.db.flushSync();
      return pane;
    } catch(error){
      // A rejected bind must leave the same pane owner available for retry.
      this.db.transaction(undo);
      throw error;
    }
  }
  select(paneId:string):ChatPaneLayout {
    this.install();this.opened(paneId);this.activate(paneId);
    return this.state();
  }
  split(paneId:string|null):ChatPaneLayout {
    this.install();
    if (paneId!==null) {
      this.opened(paneId);
      if (paneId===locators(this.db).activePaneId) throw Error("Choose another open Chat pane for split view.");
    }
    this.db.run("UPDATE chat_pane_layout SET split_id=? WHERE singleton=1",[paneId]);
    return this.state();
  }
  close(paneId:string):ChatPaneLayout {
    this.install();
    const {revision}=this.opened(paneId);
    const {activePaneId,splitPaneId}=locators(this.db);
    this.db.transaction(()=>{
      const unbound=this.db.get(`SELECT 1 FROM chat_panes p JOIN chat_pane_states s ON s.id=p.state_id WHERE p.id=? AND p.opened=1 AND s.session_id IS NULL
        AND (length(s.draft)>0 OR EXISTS(SELECT 1 FROM chat_pane_attachments a WHERE a.state_id=s.id))`,[paneId]);
      if (unbound) throw Error("Send this draft, or clear its text and remove its attachments before closing the tab.");
      this.db.run("UPDATE chat_panes SET opened=0,revision=revision+1 WHERE id=? AND opened=1",[paneId]);
      normalizeLayout(this.db);
    });
    try {
      const layout=this.state();
      this.db.flushSync();
      return layout;
    } catch(error){
      this.db.transaction(()=>{
        this.db.run("UPDATE chat_panes SET opened=1,revision=? WHERE id=?",[revision,paneId]);
        this.db.run("UPDATE chat_pane_layout SET active_id=?,split_id=? WHERE singleton=1",[activePaneId,splitPaneId]);
      });
      throw error;
    }
  }
  save(input:ChatPaneSave):ChatPaneRevision {
    this.install();
    if (!input||!input.patch||Object.keys(input).some(k=>!["paneId","sessionId","branchId","expectedRevision","patch"].includes(k))) throw Error("Invalid Chat pane update.");
    const current=this.opened(input.paneId);
    if (current.sessionId!==input.sessionId||current.branchId!==input.branchId||current.revision!==input.expectedRevision) throw Error("This Chat pane changed. Reload its current draft.");
    const patch=input.patch;
    const values:unknown[]=[],columns:string[]=[];
    const set=(column:string,value:unknown)=>{columns.push(column+"=?");values.push(value);};
    for (const field of Object.keys(patch)) {
      switch (field) {
        case "draft": case "error": case "status": {
          const value=patch[field];
          if (!sized(value,field==="draft"?262144:4096)) throw Error("The pane text exceeds its accepted length.");
          set(field,value);
          break;
        }
        case "tools": case "reasoning":
          if (typeof patch[field]!=="boolean") throw Error("Invalid pane option.");
          set(field,patch[field]?1:0);
          break;
        case "route": set("route_json",patch.route===null?null:JSON.stringify(routePin(patch.route!)));break;
        case "scrollTop":
          if (typeof patch.scrollTop!=="number"||!Number.isFinite(patch.scrollTop)||patch.scrollTop<0||patch.scrollTop>1e9) throw Error("Invalid pane scroll position.");
          set("scroll_top",patch.scrollTop);
          break;
        case "skillIds":
          if (patch.skillIds!==null && (!Array.isArray(patch.skillIds)||patch.skillIds.length>64||patch.skillIds.some(v=>!sized(v,256)||!v.trim())||
              new Set(patch.skillIds).size!==patch.skillIds.length)) throw Error("Invalid selected pane skills.");
          set("skills_json",patch.skillIds===null?null:JSON.stringify(patch.skillIds));
          break;
        case "editTarget":
          if (patch.editTarget!==null&&!this.db.get("SELECT 1 FROM branch_transcript WHERE session_id=? AND branch_id=? AND message_id=? AND role='user'",
            [current.sessionId,current.branchId,patch.editTarget])) throw Error("Choose a user message from this Chat pane.");
          set("edit_target",patch.editTarget);
          break;
        case "attachments":validateAttachments(patch.attachments!);break;
        default:throw Error("Unknown Chat pane field.");
      }
    }
    this.db.transaction(()=>{
      if (columns.length) this.db.run("UPDATE chat_pane_states SET "+columns.join(",")+" WHERE id=?",[...values,current.stateId]);
      if (patch.attachments) {
        this.db.run("DELETE FROM chat_pane_attachments WHERE state_id=?",[current.stateId]);
        patch.attachments.forEach((file,position)=>{
          const bytes=new Uint8Array(file.data);
          this.db.run("INSERT INTO chat_pane_attachments(state_id,position,name,mime,bytes,sha256) VALUES(?,?,?,?,?,?)",
            [current.stateId,position,file.name,file.type,bytes,hashed(bytes)]);
        });
      }
      if (this.db.run("UPDATE chat_panes SET revision=revision+1 WHERE id=? AND state_id=? AND revision=? AND opened=1",
        [input.paneId,current.stateId,input.expectedRevision])!==1) throw Error("The pane changed before saving.");
    });
    return {id:input.paneId,sessionId:current.sessionId,branchId:current.branchId,revision:current.revision+1};
  }
  broadcast(input:ChatBroadcastInput):ChatBroadcastGroup {
    this.install();
    if (!input||Object.keys(input).some(k=>!["clientIntentId","prompt","context","recipients"].includes(k))||
        !sized(input.clientIntentId,256)||!input.clientIntentId.trim()||!sized(input.prompt,16384)||!input.prompt.trim()||
        !sized(input.context,32768)||!Array.isArray(input.recipients)||input.recipients.length<1||input.recipients.length>4) throw Error("Choose a prompt and 1–4 explicit broadcast recipients.");
    const routes=input.recipients.map(routePin);
    if (new Set(routes.map(route=>JSON.stringify([route.connectionId,route.modelId]))).size!==routes.length) throw Error("Choose each broadcast recipient once.");
    const digest=hashed(JSON.stringify([input.prompt,input.context,routes]));
    let groupId="";
    this.db.transaction(()=>{
      const prior=this.db.get<{id:string;digest:string}>("SELECT id,digest FROM chat_broadcast_groups WHERE client_id=?",[input.clientIntentId]);
      if (prior) {
        if (prior.digest!==digest) throw Error("The original broadcast had a different input or recipient.");
        groupId=prior.id;
        return;
      }
      groupId=id("broadcast");
      this.db.run("INSERT INTO chat_broadcast_groups(id,client_id,digest,prompt,context,created_at) VALUES(?,?,?,?,?,?)",
        [groupId,input.clientIntentId,digest,input.prompt,input.context,new Date().toISOString()]);
      routes.forEach((route,position)=>{
        const sessionId=this.history.create(route.connectionId,route.modelId).id,branchId=defaultBranchId(sessionId);
        const stateId=this.stateId(sessionId,branchId),paneId=this.paneId(stateId,true),routeJson=JSON.stringify(route);
        this.db.run("UPDATE chat_pane_states SET route_json=?,skills_json='[]',tools=0 WHERE id=?",[routeJson,stateId]);
        this.db.run(`INSERT INTO chat_broadcast_recipients(group_id,position,route_json,pane_id,session_id,branch_id,client_send_id)
          VALUES(?,?,?,?,?,?,?)`,[groupId,position,routeJson,paneId,sessionId,branchId,id("broadcastsend")]);
      });
      normalizeLayout(this.db);
    });
    return this.broadcastGroup(groupId)!;
  }
  broadcastGroup(groupId:string):ChatBroadcastGroup|undefined {
    this.install();
    const group=this.db.get<Omit<ChatBroadcastGroup,"recipients">>("SELECT id AS groupId,digest,prompt,context FROM chat_broadcast_groups WHERE id=?",[groupId]);
    if (!group) return;
    const recipients=this.db.all<{paneId:string;sessionId:string;branchId:string;clientSendId:string;routeJson:string;claimed:number}>(
      `SELECT pane_id AS paneId,session_id AS sessionId,branch_id AS branchId,client_send_id AS clientSendId,
        route_json AS routeJson,claimed_at IS NOT NULL AS claimed FROM chat_broadcast_recipients WHERE group_id=? ORDER BY position`,[groupId]
    ).map(({routeJson,claimed,...r}):ChatBroadcastRecipient=>({...r,route:routePin(JSON.parse(routeJson)),claimed:!!claimed}));
    if (!recipients.length||group.digest!==hashed(JSON.stringify([group.prompt,group.context,recipients.map(r=>r.route)]))) throw Error("The pinned broadcast package changed.");
    return {...group,recipients};
  }
  /** Main flushes this claim before dispatching. Recovery never claims or sends an unfinished recipient. */
  claimBroadcast(groupId:string,paneId:string):ChatBroadcastRecipient|undefined {
    const recipient=this.broadcastGroup(groupId)?.recipients.find(r=>r.paneId===paneId);
    if (!recipient) throw Error("This pane is outside the reviewed broadcast.");
    if (recipient.claimed) return;
    const pane=this.opened(paneId);
    const display=this.db.get<{route:string|null}>("SELECT route_json AS route FROM chat_pane_states WHERE id=?",[pane.stateId]);
    if (display?.route!==JSON.stringify(recipient.route)) throw Error("The selected broadcast recipient route changed.");
    const revision=this.db.get<{revision:number}>("SELECT revision FROM branch_heads WHERE session_id=? AND id=?",[recipient.sessionId,recipient.branchId])?.revision;
    if (pane.sessionId!==recipient.sessionId||pane.branchId!==recipient.branchId||revision!==0) throw Error("The original broadcast result pane is no longer empty.");
    const changed=this.db.run("UPDATE chat_broadcast_recipients SET claimed_at=? WHERE group_id=? AND pane_id=? AND claimed_at IS NULL",[new Date().toISOString(),groupId,paneId]);
    return changed===1?{...recipient,claimed:true}:undefined;
  }
}
