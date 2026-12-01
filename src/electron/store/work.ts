import { WORK_CAPTURE_MAX_BYTES, WORK_CAPTURE_SIZE_LABEL } from "../workSourceLimits";
import { isDeepStrictEqual } from "node:util";
import { randomUUID } from "node:crypto";
import { readdirSync, unlinkSync } from "node:fs";
import { join, resolve } from "node:path";
import { workSourceMimeType, type ChatOrigin, type WorkCreateInput, type WorkMimeType, type WorkRoute, type WorkSelectedFile, type WorkTaskView } from "../workTypes";
import { defaultBranchId } from "./branchSchema";
import { ConversationStore, WORK_CONTROLLER } from "./conversations";
import type { AppDb } from "./db";
import type { Database } from "sql.js";
import { entry, hashed, localVolume, plainDirectory, privateDirectory, readPhysical, syncDirectory, writeAtomic } from "./profileFiles";
import { recordCommittedAttachment, WorkPreparationStore } from "./workPreparation";
import { canonicalDraft,liveGrants,policyInstalled } from "./preparationPolicy";
import type { WorkReplaceInput } from "../workAnswerTypes";
import { validateFolder } from "../services/workFolder";
import type { WorkFolderSnapshot } from "../workTypes";

// Additive v2 records are installed only when the first Work assignment is
// created. Existing Chat profiles open without creating a content directory.
const schema = [
  "CREATE TABLE IF NOT EXISTS work_projects (id TEXT PRIMARY KEY NOT NULL, created_at TEXT NOT NULL)",
  "CREATE TABLE IF NOT EXISTS work_assignments (id TEXT PRIMARY KEY NOT NULL REFERENCES branch_tasks(id), project_id TEXT NOT NULL REFERENCES work_projects(id), " +
    "client_key TEXT NOT NULL UNIQUE, request_hash TEXT NOT NULL, selection_key TEXT NOT NULL UNIQUE, objective TEXT NOT NULL, criterion TEXT NOT NULL, " +
    "route_json TEXT NOT NULL, created_at TEXT NOT NULL, UNIQUE(project_id,id))",
  "CREATE TABLE IF NOT EXISTS work_sources (id TEXT PRIMARY KEY NOT NULL, project_id TEXT NOT NULL, task_id TEXT NOT NULL UNIQUE, name TEXT NOT NULL, " +
    "mime_type TEXT NOT NULL, selected_revision TEXT NOT NULL, UNIQUE(project_id,task_id,id), FOREIGN KEY(project_id,task_id) REFERENCES work_assignments(project_id,id))",
  "CREATE TABLE IF NOT EXISTS work_revisions (id TEXT PRIMARY KEY NOT NULL, source_id TEXT NOT NULL REFERENCES work_sources(id), sha256 TEXT NOT NULL, " +
    "size INTEGER NOT NULL CHECK(size>=0), UNIQUE(source_id,id))",
  "CREATE INDEX IF NOT EXISTS work_revision_digest ON work_revisions(sha256)",
  "CREATE TABLE IF NOT EXISTS work_preparation_grants (project_id TEXT NOT NULL, task_id TEXT NOT NULL, source_id TEXT NOT NULL, revision_id TEXT NOT NULL, " +
    "PRIMARY KEY(task_id,source_id,revision_id), FOREIGN KEY(project_id,task_id,source_id) REFERENCES work_sources(project_id,task_id,id), " +
    "FOREIGN KEY(source_id,revision_id) REFERENCES work_revisions(source_id,id))",
];

type Row = {id:string;project:string;session:string;branch:string;objective:string;criterion:string;route:string;created:string;
  source:string;revision:string;name:string;mime:WorkMimeType;sha256:string;size:number;approved:number;origin:string|null;folder:string|null};
const selectView = "SELECT a.id,a.project_id AS project,t.session_id AS session,t.branch_id AS branch,a.objective,a.criterion,a.route_json AS route,"+
  "a.created_at AS created,s.id AS source,r.id AS revision,s.name,s.mime_type AS mime,r.sha256,r.size,g.revision_id IS NOT NULL AS approved,"+
  "(SELECT value FROM meta WHERE key='work-chat-origin:v1:'||a.id) AS origin,(SELECT value FROM meta WHERE key='work-folder:v1:'||r.id) AS folder "+
  "FROM work_assignments a JOIN work_projects p ON p.id=a.project_id JOIN branch_tasks t ON t.id=a.id AND t.controller_id='work:v1' "+
  "JOIN branch_heads b ON b.session_id=t.session_id AND b.id=t.branch_id JOIN work_sources s ON s.project_id=a.project_id AND s.task_id=a.id "+
  "JOIN work_revisions r ON r.source_id=s.id AND r.id=s.selected_revision "+
  "LEFT JOIN work_preparation_grants g ON g.project_id=a.project_id AND g.task_id=a.id AND g.source_id=s.id AND g.revision_id=r.id";

function view(row: Row, prepareOnAttach: boolean): WorkTaskView {
  return { id:row.id,projectId:row.project,sessionId:row.session,branchId:row.branch,objective:row.objective,completionCriterion:row.criterion,
    allowLocalPreparation:!!row.approved,prepareOnAttach,route:JSON.parse(row.route),createdAt:row.created,status:"ready",
    ...(row.origin?{chatOrigin:JSON.parse(row.origin) as ChatOrigin}:{}),
    source:{id:row.source,revisionId:row.revision,name:row.name,mimeType:row.mime,size:row.size,sha256:row.sha256,...(row.folder?{folder:JSON.parse(row.folder) as WorkFolderSnapshot}:{})},
    ...(row.approved ? {preparationGrant:{operation:"source.prepare",destination:"local",projectId:row.project,taskId:row.id,sourceId:row.source,revisionId:row.revision}} : {}) };
}

/** Export from the frozen physical v2 copy, including each task's scoped source identity. */
export function archivedWorkTasks(db: Database): WorkTaskView[] {
  if (!db.exec("SELECT 1 FROM sqlite_master WHERE type='table' AND name='work_assignments'")[0]) return [];
  const policyPresent=!!db.exec("SELECT 1 FROM sqlite_master WHERE type='table' AND name='work_preparation_policy'")[0];
  const statement=db.prepare(liveGrants(selectView,policyPresent)+" ORDER BY a.created_at,a.id");
  const bound = new Set(db.exec("SELECT 1 FROM sqlite_master WHERE type='table' AND name='work_preparation_bindings'")[0] ?
    db.exec("SELECT task_id FROM work_preparation_bindings WHERE enabled=1")[0]?.values.map(r=>String(r[0])) : []);
  if (db.exec("SELECT 1 FROM sqlite_master WHERE type='table' AND name='work_preparation_policy'")[0]) for (const [task,enabled] of db.exec(
    "SELECT p.task_id,json_extract(p.draft_json,'$.eventEnabled') FROM work_preparation_policy p JOIN work_sources s ON s.task_id=p.task_id AND s.selected_revision=p.revision_id")[0]?.values??[]) {
    if (enabled) bound.add(String(task));else bound.delete(String(task));
  }
  const tasks: WorkTaskView[]=[];
  try { while (statement.step()) {const row=statement.getAsObject() as Row; tasks.push(view(row,bound.has(row.id)));} }
  finally { statement.free(); }
  return tasks;
}

function required(value: unknown, limit: number): value is string {
  return typeof value === "string" && !!value.trim() && value.length <= limit && !value.includes("\0");
}

function requestIdentity(input: WorkCreateInput) {
  const fields = ["clientIntentId","selectionId","connectionId","modelId","routeGeneration","objective","completionCriterion","allowLocalPreparation","prepareOnAttach","preparationPolicy","chatOrigin"];
  if (!input || typeof input !== "object" || Object.keys(input).some(k=>!fields.includes(k)) ||
      !required(input.clientIntentId,256) || !required(input.selectionId,256) || !required(input.objective,16384) || !required(input.completionCriterion,16384) ||
      typeof input.allowLocalPreparation !== "boolean" ||
      !((input.connectionId === undefined && input.modelId === undefined && input.routeGeneration === undefined) ||
        (required(input.connectionId,1024) && required(input.modelId,2048) && typeof input.routeGeneration === "string" && /^[0-9a-f]{64}$/.test(input.routeGeneration))) || (input.prepareOnAttach !== undefined && typeof input.prepareOnAttach !== "boolean") ||
      (!input.preparationPolicy && input.prepareOnAttach && !input.allowLocalPreparation)) throw Error("Invalid Work assignment.");
  const origin=input.chatOrigin;
  if(origin!==undefined&&(!origin||Object.keys(origin).length!==4||!required(origin.sessionId,1024)||!required(origin.branchId,2048)||
    !required(origin.headMessageId,2048)||!Number.isSafeInteger(origin.revision)||origin.revision<1))throw Error("Choose a saved Chat exchange.");
  return {client:hashed(input.clientIntentId),selection:hashed(input.selectionId),request:hashed(JSON.stringify([
    input.selectionId,input.connectionId,input.modelId,input.routeGeneration,input.objective,input.completionCriterion,input.allowLocalPreparation,
    ...(input.prepareOnAttach ? ["source.attached:source.prepare"] : []),...(input.preparationPolicy!==undefined?[canonicalDraft(input.preparationPolicy,false)]:[]),
    ...(origin?[[origin.sessionId,origin.branchId,origin.revision,origin.headMessageId]]:[])]))};
}

function validateRoute(input: WorkCreateInput, route: WorkRoute): WorkRoute {
  if (!route || !required(route.connectionId,1024) || !required(route.modelId,2048) || !/^[0-9a-f]{64}$/.test(route.accountGeneration) || route.connectionId !== input.connectionId || route.modelId !== input.modelId ||
      route.accountGeneration !== input.routeGeneration || !["openai","anthropic","ollama"].includes(route.protocol)) {
    throw Error("The approved answer route changed. Review it again.");
  }
  const url = new URL(route.destination);
  if (!["http:","https:"].includes(url.protocol) || url.username || url.password || url.search || url.hash) throw Error("Invalid Work answer destination.");
  return {connectionId:route.connectionId,modelId:route.modelId,protocol:route.protocol,destination:route.destination,accountGeneration:route.accountGeneration};
}

export class WorkStore {
  private readonly directory: string;
  constructor(private readonly db: AppDb, private readonly userData: string, private readonly history: ConversationStore) {
    if (!db.inDirectory(userData)) throw Error("Work content must belong to the active local profile.");
    this.directory = join(resolve(userData),"work-content");
    this.recoverPublications();
  }

  private installed(): boolean {
    return !!this.db.get("SELECT 1 FROM sqlite_master WHERE type='table' AND name='work_assignments'");
  }

  list(): WorkTaskView[] {
    if (!this.installed()) return [];
    const bound = new Set(this.hasBindings() ? this.db.all<{task_id:string}>("SELECT task_id FROM work_preparation_bindings WHERE enabled=1").map(r=>r.task_id) : []);
    if (policyInstalled(this.db)) for (const row of this.db.all<{id:string;enabled:number}>(
      "SELECT p.task_id AS id,json_extract(p.draft_json,'$.eventEnabled') AS enabled FROM work_preparation_policy p JOIN work_sources s ON s.task_id=p.task_id AND s.selected_revision=p.revision_id")) {
      if (row.enabled) bound.add(row.id);else bound.delete(row.id);
    }
    return this.db.all<Row>(liveGrants(selectView,policyInstalled(this.db))+" ORDER BY a.created_at DESC,a.id").map(row=>view(row,bound.has(row.id)));
  }

  private hasBindings(): boolean {
    return !!this.db.get("SELECT 1 FROM sqlite_master WHERE type='table' AND name='work_preparation_bindings'");
  }

  get(taskId: string): WorkTaskView | undefined {
    if (!this.installed()) return;
    const row = this.db.get<Row>(liveGrants(selectView,policyInstalled(this.db))+" WHERE a.id=?",[taskId]);
    if (!row) return;
    const selected=policyInstalled(this.db)&&this.db.get<{enabled:number}>("SELECT json_extract(draft_json,'$.eventEnabled') AS enabled FROM work_preparation_policy WHERE task_id=? AND revision_id=?",[taskId,row.revision]);
    return view(row,selected?!!selected.enabled:this.hasBindings() && !!this.db.get("SELECT 1 FROM work_preparation_bindings WHERE task_id=? AND revision_id=? AND enabled=1",[taskId,row.revision]));
  }

  isWorkSession(sessionId: string): boolean { return this.history.isWorkSession(sessionId); }

  folderAt(taskId:string,revisionId:string):WorkFolderSnapshot|undefined {
    if(!this.installed())return;
    const row=this.db.get<{value:string;project:string;source:string}>(`SELECT m.value,s.project_id AS project,s.id AS source FROM work_sources s JOIN work_revisions r ON r.source_id=s.id
      JOIN meta m ON m.key='work-folder:v1:'||r.id WHERE s.task_id=? AND r.id=?`,[taskId,revisionId]);
    if(!row)return;
    const folder:WorkFolderSnapshot=JSON.parse(row.value);
    validateFolder({name:"Folder snapshot.md",mimeType:"text/markdown",bytes:this.readRetainedSource(row.project,taskId,row.source,revisionId),folder});
    return folder;
  }

  private bindFolder(revision:string,selected:WorkSelectedFile):void {
    if(selected.folder)this.db.run("INSERT INTO meta(key,value) VALUES(?,?)",["work-folder:v1:"+revision,JSON.stringify(selected.folder)]);
  }

  private pending(digest: string): string { return join(this.directory,".pending-"+digest); }

  private clearPending(digest: string): void {
    if (!entry(this.directory)?.isDirectory()) return;
    plainDirectory(this.directory);
    const marker=entry(this.pending(digest));
    if (marker?.isFile() && marker.nlink===1 && marker.size===64 && readPhysical(this.pending(digest),64).toString()===digest) {
      unlinkSync(this.pending(digest));
      syncDirectory(this.directory);
    }
  }

  private recoverPublications(): void {
    if (!entry(this.directory)?.isDirectory()) return;
    plainDirectory(this.directory);
    const names = readdirSync(this.directory);
    for (const name of names) {
      const digest = /^\.pending-([0-9a-f]{64})$/.exec(name)?.[1];
      if (!digest) continue;
      const marker=entry(this.pending(digest));
      if (!marker?.isFile() || marker.nlink !== 1 || marker.size !== 64 || readPhysical(this.pending(digest),64).toString() !== digest) continue;
      const committed=this.installed() && this.db.get("SELECT 1 FROM work_revisions WHERE sha256=?",[digest]);
      const path=join(this.directory,digest), object=entry(path);
      if (!committed && object && object.isFile() && object.nlink===1 && object.size<=WORK_CAPTURE_MAX_BYTES && hashed(readPhysical(path,WORK_CAPTURE_MAX_BYTES)) === digest) {
        unlinkSync(path);
      }
      // A crash during atomic publication may have left our exclusively named
      // staging file. A matching durable publication marker identifies its owner.
      for (const staged of names) if (staged.startsWith("."+digest+".") && /^[0-9a-f-]{36}\.tmp$/.test(staged.slice(digest.length+2))) {
        const temp=join(this.directory,staged), stat=entry(temp);
        if (stat?.isFile() && stat.nlink===1) unlinkSync(temp);
      }
      this.clearPending(digest);
    }
  }

  private prior(client: string, request: string): WorkTaskView | undefined {
    if (!this.installed()) return;
    const row = this.db.get<{id:string;request_hash:string}>("SELECT id,request_hash FROM work_assignments WHERE client_key=?",[client]);
    if (!row) return;
    if (row.request_hash !== request) throw Error("This creation ID belongs to a different assignment.");
    const task = this.get(row.id);
    if (!task) throw Error("The saved Work assignment requires recovery.");
    return task;
  }

  async replay(input: WorkCreateInput): Promise<WorkTaskView | undefined> {
    const {client,request} = requestIdentity(input);
    const task = this.prior(client,request);
    if (task) { await this.db.flush(); this.clearPending(task.source.sha256); }
    return task;
  }

  private readObject(digest: string, size: number): Buffer {
    if (!/^[0-9a-f]{64}$/.test(digest) || !Number.isSafeInteger(size) || size < 0 || size > WORK_CAPTURE_MAX_BYTES) {
      throw Error("Invalid stored Work source identity.");
    }
    const bytes = readPhysical(join(this.directory,digest),WORK_CAPTURE_MAX_BYTES);
    if (bytes.byteLength !== size || hashed(bytes) !== digest) throw Error("Work source bytes differ from the selected revision.");
    return bytes;
  }

  readSource(projectId: string, taskId: string, sourceId: string, revisionId: string): Uint8Array {
    const grant = this.get(taskId);
    if (!grant?.preparationGrant || grant.projectId !== projectId || grant.source.id !== sourceId || grant.source.revisionId !== revisionId) {
      throw Error("This source revision is outside the approved local preparation scope.");
    }
    return this.readObject(grant.source.sha256,grant.source.size);
  }

  /** Only WorkAnswerStore's local review of a saved, pinned version can request a former revision. */
  readRetainedSource(projectId:string,taskId:string,sourceId:string,revisionId:string): Uint8Array {
    const row=this.db.get<{sha256:string;size:number}>(liveGrants(`SELECT r.sha256,r.size FROM work_preparation_grants g
      JOIN work_sources s ON s.task_id=g.task_id AND s.project_id=g.project_id AND s.id=g.source_id
      JOIN work_revisions r ON r.id=g.revision_id AND r.source_id=s.id
      WHERE g.project_id=? AND g.task_id=? AND g.source_id=? AND g.revision_id=?`,policyInstalled(this.db)),[projectId,taskId,sourceId,revisionId]);
    if (!row) throw Error("This source revision is outside the approved local review scope.");
    return this.readObject(row.sha256,row.size);
  }

  private replacementIdentity(input:WorkReplaceInput) {
    if (!input || Object.keys(input).some(key=>!["taskId","expectedRevisionId","selectionId","clientIntentId","allowLocalPreparation","prepareOnAttach","preparationPolicy"].includes(key)) ||
      !required(input.taskId,128) || !required(input.expectedRevisionId,128) || !required(input.clientIntentId,256) || !required(input.selectionId,256) ||
      typeof input.allowLocalPreparation!=="boolean" || typeof input.prepareOnAttach!=="boolean" || !input.preparationPolicy&&input.prepareOnAttach&&!input.allowLocalPreparation) {
      throw Error("Invalid source replacement.");
    }
    return {client:hashed(input.clientIntentId),selection:hashed(input.selectionId),request:hashed(JSON.stringify([input.taskId,input.expectedRevisionId,input.selectionId,input.allowLocalPreparation,input.prepareOnAttach,
      ...(input.preparationPolicy!==undefined?[canonicalDraft(input.preparationPolicy,false)]:[])]))};
  }

  private previousReplacement(input:WorkReplaceInput) {
    const identity=this.replacementIdentity(input);
    if (!this.db.get("SELECT 1 FROM sqlite_master WHERE name='work_source_replacements' AND type='table'")) return;
    const row=this.db.get<{request_hash:string;revision_id:string}>("SELECT request_hash,revision_id FROM work_source_replacements WHERE client_key=?",[identity.client]);
    if (!row) return;
    if (row.request_hash!==identity.request) throw Error("This replacement intent belongs to a different request.");
    const task=this.get(input.taskId);
    if (task?.source.revisionId!==row.revision_id) throw Error("This source replacement was previously applied and has since been superseded.");
    return task;
  }

  async replayReplacement(input:WorkReplaceInput): Promise<WorkTaskView|undefined> {
    const task=this.previousReplacement(input);
    if (task) { await this.db.flush(); this.clearPending(task.source.sha256); }
    return task;
  }

  async replaceSource(input:WorkReplaceInput,selected:WorkSelectedFile): Promise<WorkTaskView> {
    const prior=this.previousReplacement(input);
    const {name,mimeType}=selected;
    if (!(selected.bytes instanceof Uint8Array) || selected.bytes.byteLength>WORK_CAPTURE_MAX_BYTES || workSourceMimeType(name)!==mimeType) throw Error(`Choose a text or Markdown source of up to ${WORK_CAPTURE_SIZE_LABEL}.`);
    validateFolder(selected);
    const bytes=Buffer.from(selected.bytes), digest=hashed(bytes);
    if (prior) {
      if (prior.source.sha256!==digest || prior.source.mimeType!==mimeType) throw Error("The original replacement selection differed.");
      await this.db.flush();this.clearPending(digest);return prior;
    }
    const task=this.get(input.taskId), identity=this.replacementIdentity(input);
    if (!task || input.expectedRevisionId!==task.source.revisionId) throw Error("The selected source changed. Review the current revision.");
    if (this.db.get("SELECT 1 FROM work_assignments WHERE selection_key=?",[identity.selection])) throw Error("Select a source specifically for this replacement.");
    const unchanged=task.source.sha256===digest && task.source.mimeType===mimeType && !!task.source.folder===!!selected.folder;
    const revisionId=unchanged?task.source.revisionId:"revision_"+randomUUID();
    this.publish(bytes,digest,()=>{
      this.db.run(`CREATE TABLE IF NOT EXISTS work_source_replacements(client_key TEXT PRIMARY KEY,selection_key TEXT NOT NULL UNIQUE,
        request_hash TEXT NOT NULL,task_id TEXT NOT NULL,revision_id TEXT NOT NULL,created_at TEXT NOT NULL)`);
      this.db.run("INSERT INTO work_source_replacements VALUES(?,?,?,?,?,?)",[identity.client,identity.selection,identity.request,task.id,revisionId,new Date().toISOString()]);
      if (unchanged) {
        if (input.preparationPolicy) {
          const policy=new WorkPreparationStore(this.db,this).policy(task.id),draft=canonicalDraft(input.preparationPolicy);
          if (Object.entries(draft).some(([key,value])=>policy[key as keyof typeof draft]!==value)) throw Error("Use the preparation controls to change permission for these unchanged bytes.");
        }
        if (input.allowLocalPreparation!==task.allowLocalPreparation || input.prepareOnAttach!==task.prepareOnAttach) throw Error("The selected bytes and revision are unchanged. Keep the current permissions or choose a different source.");
        return;
      }
      new WorkPreparationStore(this.db,this).retireRevision(task.id,task.source.revisionId);
      this.db.run(`CREATE TABLE IF NOT EXISTS work_revision_names(revision_id TEXT PRIMARY KEY REFERENCES work_revisions(id),
        name TEXT NOT NULL,mime_type TEXT NOT NULL)`);
      this.db.run("INSERT OR IGNORE INTO work_revision_names VALUES(?,?,?)",[task.source.revisionId,task.source.name,task.source.mimeType]);
      this.db.run("INSERT INTO work_revisions(id,source_id,sha256,size) VALUES(?,?,?,?)",[revisionId,task.source.id,digest,bytes.length]);
      this.bindFolder(revisionId,selected);
      this.db.run("INSERT INTO work_revision_names VALUES(?,?,?)",[revisionId,name,mimeType]);
      if (this.db.run("UPDATE work_sources SET name=?,mime_type=?,selected_revision=? WHERE id=? AND task_id=? AND selected_revision=?",
        [name,mimeType,revisionId,task.source.id,task.id,input.expectedRevisionId])!==1) throw Error("The selected source changed before saving.");
      if (input.allowLocalPreparation) this.db.run("INSERT INTO work_preparation_grants(project_id,task_id,source_id,revision_id) VALUES(?,?,?,?)",[task.projectId,task.id,task.source.id,revisionId]);
      recordCommittedAttachment(this.db,task.id,input.prepareOnAttach,input.preparationPolicy);
    });
    await this.db.flush();this.clearPending(digest);
    return this.get(task.id)!;
  }

  async create(input: WorkCreateInput, selected: WorkSelectedFile, route: WorkRoute | null, bindRole?:(session:string,branch:string)=>void): Promise<WorkTaskView> {
    const {client,selection,request} = requestIdentity(input);
    const approved = route ? validateRoute(input,route) : null;
    if (!approved && input.connectionId !== undefined) throw Error("The approved answer route changed. Review it again.");
    const name = selected.name;
    if (!(selected.bytes instanceof Uint8Array) || selected.bytes.byteLength > WORK_CAPTURE_MAX_BYTES ||
        selected.mimeType !== workSourceMimeType(name)) {
      throw Error(`Choose a text or Markdown document of up to ${WORK_CAPTURE_SIZE_LABEL}.`);
    }
    validateFolder(selected);
    const bytes = Buffer.from(selected.bytes), digest = hashed(bytes);
    const prior = this.prior(client,request);
    if (prior) {
      if (prior.source.sha256 !== digest || prior.source.name !== name || prior.source.mimeType !== selected.mimeType) {
        throw Error("The original selection does not match this creation ID.");
      }
      await this.db.flush();
      this.clearPending(digest);
      return prior;
    }
    if ((this.installed() && this.db.get("SELECT 1 FROM work_assignments WHERE selection_key=?",[selection])) ||
      (this.db.get("SELECT 1 FROM sqlite_master WHERE name='work_source_replacements' AND type='table'") && this.db.get("SELECT 1 FROM work_source_replacements WHERE selection_key=?",[selection]))) {
      throw Error("Select a source specifically for this assignment.");
    }
    const id="task_"+randomUUID(), project="project_"+randomUUID(), source="source_"+randomUUID(), revision="revision_"+randomUUID();
    const now = new Date().toISOString();
    this.publish(bytes,digest,()=>{
        if(input.chatOrigin){
          const origin=input.chatOrigin;
          const branch=this.history.snapshot(origin.sessionId,origin.branchId);
          if(branch.revision!==origin.revision||branch.messages[branch.messages.length-1]?.id!==origin.headMessageId)throw Error("The originating Chat changed. Review its current branch before creating Work.");
          this.db.run("INSERT INTO meta(key,value) VALUES(?,?)",["work-chat-origin:v1:"+id,JSON.stringify(origin)]);
        }
        if (!this.installed()) for (const statement of schema) this.db.run(statement);
        const session = this.history.create(approved?.connectionId ?? "",approved?.modelId ?? "");
        this.history.rename(session.id,input.objective.trim().slice(0,120));
        bindRole?.(session.id,defaultBranchId(session.id));
        this.db.run("INSERT INTO branch_tasks(id,session_id,branch_id,controller_id,revision,status) VALUES(?,?,?,?,1,'ready')",
          [id,session.id,defaultBranchId(session.id),WORK_CONTROLLER]);
        this.db.run("INSERT INTO work_projects(id,created_at) VALUES(?,?)",[project,now]);
        this.db.run("INSERT INTO work_assignments(id,project_id,client_key,request_hash,selection_key,objective,criterion,route_json,created_at) VALUES(?,?,?,?,?,?,?,?,?)",
          [id,project,client,request,selection,input.objective,input.completionCriterion,JSON.stringify(approved),now]);
        this.db.run("INSERT INTO work_sources(id,project_id,task_id,name,mime_type,selected_revision) VALUES(?,?,?,?,?,?)",
          [source,project,id,name,selected.mimeType,revision]);
        this.db.run("INSERT INTO work_revisions(id,source_id,sha256,size) VALUES(?,?,?,?)",[revision,source,digest,bytes.length]);
        this.bindFolder(revision,selected);
        if (input.allowLocalPreparation) this.db.run("INSERT INTO work_preparation_grants(project_id,task_id,source_id,revision_id) VALUES(?,?,?,?)",
          [project,id,source,revision]);
        recordCommittedAttachment(this.db,id,input.prepareOnAttach === true,input.preparationPolicy);
    });
    // Identical replays flush their original assignment after a failed write.
    await this.db.flush();
    this.clearPending(digest);
    return this.get(id)!;
  }

  async setRoute(taskId:string, route:WorkRoute, bindRole?:(session:string,branch:string)=>void):Promise<WorkTaskView> {
    const task=this.get(taskId);
    if (!task) throw Error("This Work assignment is unavailable.");
    const approved=validateRoute({connectionId:route?.connectionId,modelId:route?.modelId,routeGeneration:route?.accountGeneration} as WorkCreateInput,route);
    if (task.route && isDeepStrictEqual(task.route,approved)) { await this.db.flush(); return task; }
    this.db.transaction(()=>{
      const current=this.get(taskId);
      if (!current || current.route) throw Error("This assignment already has an answer route. Reopen it to review the saved route.");
      this.db.run("UPDATE work_assignments SET route_json=? WHERE id=? AND route_json='null'",[JSON.stringify(approved),taskId]);
      this.db.run("UPDATE conversations SET connection_id=?,model_id=? WHERE id=?",[approved.connectionId,approved.modelId,current.sessionId]);
      bindRole?.(current.sessionId,current.branchId);
    });
    await this.db.flush();
    return this.get(taskId)!;
  }

  private publish(bytes:Uint8Array,digest:string,commit:()=>void): void {
    localVolume(this.userData);
    plainDirectory(this.userData);
    if (!entry(this.directory)) privateDirectory(this.directory);
    plainDirectory(this.directory);
    const path=join(this.directory,digest), newObject=!entry(path);
    if (newObject) {
      writeAtomic(this.pending(digest),digest);
      writeAtomic(path,bytes);
    }
    this.readObject(digest,bytes.length);
    try {
      this.db.transaction(commit);
    } catch (error) {
      if (newObject && (!this.installed() || !this.db.get("SELECT 1 FROM work_revisions WHERE sha256=?",[digest]))) {
        this.readObject(digest,bytes.length);
        unlinkSync(path);
        this.clearPending(digest);
      }
      throw error;
    }
  }
}
