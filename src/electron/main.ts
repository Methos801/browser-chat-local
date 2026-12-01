/**
 * Electron main process — owns all logic:
 *  - HTTP to model servers (via the ConnectionManager + protocol adapters)
 *  - The bounded tool loop
 *  - File I/O (scratch pad) & machine-info probing
 *
 * The renderer never touches Node / fs / ports / secrets.
 */

import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { app, BrowserWindow, ipcMain, shell, dialog, safeStorage, clipboard, MessageChannelMain } from "electron";
import { existsSync, copyFileSync, writeFileSync, readFileSync } from "node:fs";
import { AppDb } from "./store/db";
import { RunLedger } from "./store/runLedger";
import { replaceFileAtomically } from "./store/profileFiles";
import { RunScheduler, runEffect, type RunControl } from "./agent/runControl";
import { ProfileRecoveryError } from "./store/profileMigration";
import { exportRollback, rollbackAvailability } from "./store/profileRollback";
import { WorkStore } from "./store/work";
import { WorkPreparationStore } from "./store/workPreparation";
import { WorkAnswerStore } from "./store/workAnswer";
import { WorkCheckpointStore } from "./store/workCheckpoint";
import { continueWorkFromCheckpoint } from "./services/workHandoff";
import type { WorkContinueInput,WorkCheckpointPacket } from "./workCheckpointTypes";
import type { WorkAskInput,WorkReplaceInput,WorkAnswerRun } from "./workAnswerTypes";
import { answerFromWorkSource, checkWorkCitations, openWorkCitation, readWorkEvidence } from "./services/workAnswer";
import type { WorkEvidenceRequest } from "./answerTypes";
import type { WorkAnswerVersionView } from "./workAnswerTypes";
import { WorkPreparationQueue } from "./services/workPreparationQueue";
import { requestPreparationProposal } from "./services/workPreparationCatalog";
import { WorkSelections } from "./services/workSelection";
import { ChatEditFileStore, prepareEditFiles, admitSavedEvidence } from "./services/chatEditFiles";
import { ChatSubmissions } from "./services/chatSubmissions";
import type { ChatEditFiles } from "./chatPaneTypes";
import {defaultBranchId} from "./store/branchSchema";
import {ModelRoles,assertRoleData,roleChatData} from "./store/modelRoles";
import {RoleComparisons} from "./services/roleComparisons";
import type {ModelRole,RoleData,RolePin,RoleUpdate} from "./modelRoleTypes";
import type {RoleReviewRequest,ReviewConflictInput,BroadcastConflictInput} from "./roleComparisonTypes";
import {ChatPanes} from "./store/chatPanes";
import {ChatBranchRoutes} from "./store/chatBranchRoutes";
import type {ChatBroadcastInput, ChatPaneSave} from "./chatPaneTypes";
import type {ChatOrigin, WorkCreateInput,WorkSelectedFile,WorkRoute,WorkTaskView } from "./workTypes";
import {folderLine} from "./workFolderTypes";
import type { WorkHandoffSelection,WorkHandoffPreview } from "./ipc";
import type { PreparationRequest } from "./preparationPolicyTypes";
import type { WorkPreparationChange } from "./ipc";
import { ConversationStore } from "./store/conversations";
import { SecretStore } from "./store/secrets";
import { SkillLibrary,parseSkill,readSkillFolder } from "./store/skillLibrary";
import { localRunner } from "./services/localRunner";
import { ContextStore } from "./store/context";
import { escapeXml } from "./services/documentAssemble";
import { SettingsStore,chatMemoryScope } from "./store/settings";
import { parseDocumentBytes } from "./services/documentParse";
import { optimizeSettings, skillTools } from "./agent/skills";
import { basename, join, resolve } from "node:path";
import { pathToFileURL } from "node:url";
import { createHash, randomUUID } from "node:crypto";
import { isDeepStrictEqual } from "node:util";
import { ChatAccessStore } from "./store/chatAccess";
import { ChatPolicy } from "./store/chatPolicy";
import { ConnectionManager } from "./store/connection";
import { ScratchPad } from "./services/scratchPad";
import { probeMachineInfo } from "./services/machineInfo";
import { ToolsRegistry } from "./agent/registry";
import { noToolAuthority, performScopedOperation, readScratchForCommand } from "./agent/invocation";
import { buildInternalTools } from "./agent/internalTools";
import { McpManager } from "./agent/mcp";
import type {
  ChatEvent,
  ChatMessage,
  ChatRequest,
  ModelConnectionInput,
  Conversation,
  FileMeta,
  MachineInfo,
} from "./ipc";

// __dirname is provided by Node in the CommonJS main process.
const UI_DIR = join(__dirname, "..", "src", "ui");

// Per-stream abort controllers, hoisted so runStream() can reach them.
const streams = new Map<string, AbortController>();
const submissions=new ChatSubmissions();
let editedFiles: ChatEditFileStore;
interface OwnedRun {session:string; branch:string; run:string; controller:AbortController}
const ownedRuns = new Map<string,OwnedRun>();
const draining = new Set<Promise<unknown>>();
const scheduler = new RunScheduler();
let ledger:RunLedger;
let closing = false;

function track<T>(work:Promise<T>):Promise<T> {
  draining.add(work);
  void work.then(()=>draining.delete(work),()=>draining.delete(work));
  return work;
}

async function stopOwned(session:string,branch:string,run:string) {
  const active=ownedRuns.get(run);
  if (!active || active.session!==session || active.branch!==branch) return;
  active.controller.abort(Error("Run stopped."));
  await ledger.cancel(session,branch,run);
}

async function stopAll() {
  streams.forEach(controller=>controller.abort(Error("Run stopped.")));
  await Promise.all([preparationQueue?.stopAll(), ...[...ownedRuns.values()].map(item=>stopOwned(item.session,item.branch,item.run))]);
  notifyWorkChange();
}

async function runOwned<T>(owner:OwnedRun, kind:import("./runTypes").RunActivity["kind"], endpoint:string,
  ready:()=>void, execute:(control:RunControl)=>Promise<T>, isAuthorized?:()=>boolean,
  limit?:number|import("./runTypes").ChatWait):Promise<T> {
  const {session,branch,run,controller}=owner;
  if(closing)controller.abort(Error("Browser Chat is shutting down."));
  ownedRuns.set(run,owner);
  let lease:Awaited<ReturnType<RunLedger["start"]>>|undefined;
  const options=settings.get();
  let claimed=false;
  const chatWait=typeof limit==="object"?limit:undefined;
  const duration=chatWait?.timeoutMs??Math.min(typeof limit==="number"?limit:options.timeoutMs,options.timeoutMs);
  try {
    lease=await ledger.start(session,branch,run,{kind,signal:controller.signal,isAuthorized,
      ...(chatWait?{chatWait}:{deadlineMs:Date.now()+duration}),
      maxEffects:kind==="chat"?Math.max(4,4*(1+options.maxToolIterations)):2});
    const active=lease;
    ready();
    const result=await scheduler.schedule(endpoint,"foreground",active.signal,async()=>{
      await active.claim();
      claimed=true;
      active.assertLive();
      const result=await execute(active);
      active.assertLive();
      return result;
    });
    await active.finish("completed");
    active.signal.throwIfAborted();
    return result;
  } catch(error) {
    const state=controller.signal.aborted||lease?.signal.aborted?"cancelled":"failed";
    const timedOut=lease?.signal.reason?.name==="TimeoutError";
    if(lease)await lease.finish(state);
    else if(kind==="chat"){history.finishRun(session,branch,run,state);await db.flush();}
    if((kind==="chat"||(kind==="work-answer"&&chatWait))&&timedOut){
      const seconds=(lease?.chatWait?.timeoutMs??duration)/1000;
      const label=kind==="work-answer"?"Work question":"Chat";
      throw Error(claimed?`${label} timed out after ${seconds} seconds from the start of the run. You can change Chat wait time and retry.`:
        `${label} timed out after ${seconds} seconds in the queue. The model had not received this request.`);
    }
    throw error;
  } finally {ownedRuns.delete(run);}
}

// MCP clients, closed at app quit.
let mcp: McpManager | null = null;
let db: AppDb;
let access: ChatAccessStore;
let policy: ChatPolicy;
let history: ConversationStore;
let chatRoutes:ChatBranchRoutes;
let panes:ChatPanes;
let roles:ModelRoles;
let comparisons:RoleComparisons;
function configuredPrimary(route:WorkRoute,required:RoleData[]):RolePin|undefined {
  const setting=roles.get("primary");
  if(![setting.route,...setting.fallbacks].some(candidate=>candidate?.connectionId===route.connectionId&&candidate?.modelId===route.modelId))return;
  return roles.pin("primary",setting.version,required,route);
}
let work:WorkStore;
let answers:WorkAnswerStore;
let checkpoints:WorkCheckpointStore;
let preparations:WorkPreparationStore;
let preparationQueue:WorkPreparationQueue;
const workSelections=new WorkSelections();
let pickerGeneration=0;
let handoffGeneration=0;
let pendingHandoff:{owner:number;selection:WorkHandoffSelection;preview:WorkHandoffPreview;expires:number}|undefined;

function retireSelection(owner:number){
  pickerGeneration++;
  workSelections.retire(owner);
  if(pendingHandoff?.owner===owner)pendingHandoff=undefined;
}
let settings: SettingsStore;
let configPath: string;
let machine: MachineInfo;
let secrets: SecretStore;
let library: SkillLibrary;
let context: ContextStore;
let registry: ToolsRegistry;
let mcpChanging=false;
let startupMcp:Promise<void>=Promise.resolve();
const busyConversations = new Map<string,string>();
const activeSessions = new Map<string, string>();
if (!app.requestSingleInstanceLock()) app.quit();

let mainWindow: BrowserWindow | null = null;

function notifyWorkChange(taskId?:string) {
  if(closing)return;
  const contents=mainWindow?.webContents;
  if (contents && !contents.isDestroyed()) contents.send("workPreparationChanged",taskId);
}

function invalidateConnectorGrants(name: string) {
  db.run("INSERT OR REPLACE INTO meta(key,value) VALUES(?,?)", ["connectorGeneration:" + name, randomUUID()]);
}

function searchAccountGeneration(credential?: string): string {
  const key = "native-search-identity";
  const previous = secrets.get(key);
  if (!credential) {
    secrets.delete(key);
    return "connector-only";
  }
  const digest = createHash("sha256").update(credential).digest("hex");
  const [savedDigest, savedGeneration] = previous?.split("/") ?? [];
  if (digest === savedDigest && savedGeneration) return savedGeneration;
  const generation = randomUUID();
  secrets.set(key, digest + "/" + generation);
  return generation;
}

const windowDraftFlushes=new WeakMap<BrowserWindow,Promise<void>>();

function flushWindowDrafts(window:BrowserWindow):Promise<void> {
  const pending=windowDraftFlushes.get(window);
  if(pending)return pending;
  const flush=flushRendererDrafts(window).finally(()=>windowDraftFlushes.delete(window));
  windowDraftFlushes.set(window,flush);
  return flush;
}

async function flushRendererDrafts(window:BrowserWindow):Promise<void> {
  if(window.isDestroyed())return;
  const contents=window.webContents;
  if(contents.isCrashed()||contents.getURL()!==pathToFileURL(join(UI_DIR,"index.html")).href)return;
  window.setEnabled(false);
  try {
    await new Promise<void>((resolve,reject)=>{
      const {port1,port2}=new MessageChannelMain();
      const timer=setTimeout(()=>{
        port1.close();
        reject(Error("The Chat window did not finish saving its drafts. Try closing again."));
      },15_000);
      port1.once("message",event=>{
        clearTimeout(timer);
        port1.close();
        if(typeof event.data==="string")reject(Error(event.data));
        else resolve();
      });
      port1.start();
      try {contents.postMessage("flush-chat-drafts",null,[port2]);}
      catch(error){clearTimeout(timer);port1.close();port2.close();throw error;}
    });
  }catch(error){
    if(!window.isDestroyed())window.setEnabled(true);
    throw error;
  }
}

function createWindow() {
  mainWindow = new BrowserWindow({
    width: 1100,
    height: 780,
    minWidth: 640,
    minHeight: 480,
    backgroundColor: "#0d0d0d",
    webPreferences: {
      preload: join(__dirname, "preload.js"),
      contextIsolation: true,
      nodeIntegration: false,
      sandbox: true,
    },
  });

  const contents=mainWindow.webContents;
  const window=mainWindow;
  let closeAfterFlush=false;
  let flushingDrafts=false;
  window.on("close",event=>{
    if(closing||closeAfterFlush)return;
    event.preventDefault();
    if(flushingDrafts)return;
    flushingDrafts=true;
    void flushWindowDrafts(window).then(()=>{
      flushingDrafts=false;
      if(!closing&&!window.isDestroyed()){
        closeAfterFlush=true;
        window.close();
      }
    },error=>{
      flushingDrafts=false;
      if(!closing)dialog.showErrorBox("Could not save Browser Chat drafts",String(error));
    });
  });
  const owner=contents.id;
  contents.on("did-start-navigation",event=>{if(event.isMainFrame&&!event.isSameDocument)retireSelection(owner);});
  contents.on("render-process-gone",()=>retireSelection(owner));
  mainWindow.loadFile(join(UI_DIR, "index.html"));
  mainWindow.on("closed", () => {
    retireSelection(owner);
    mainWindow = null;
    // A programmatic quit drains and closes the profile before Electron destroys the window.
    if (!closing && db?.isOpen) void track(stopAll()).catch(error=>console.error("Unable to persist cancellation:",error.message));
  });
}

/* --------------------------- IPC wiring ------------------------------ */

function registerIpc(mgr: ConnectionManager, scratch: ScratchPad) {
  editedFiles=new ChatEditFileStore(db,scratch,access);
  editedFiles.recover();
  const profilePath=join(app.getPath("userData"),"browser-chat.sqlite");
  let copyingProfile=false;
  let pendingActions=0;
  const handle = (channel: string, listener: Parameters<typeof ipcMain.handle>[1]) => {
    ipcMain.handle(channel, async (event, ...args) => {
      if (event.sender !== mainWindow?.webContents || event.senderFrame !== event.sender.mainFrame ||
          event.senderFrame.url !== pathToFileURL(join(UI_DIR, "index.html")).href) {
        throw Error("This action is available in the Browser Chat window.");
      }
      if(copyingProfile)throw Error("A recovery copy is being saved. Try again when it finishes.");
      const workRefresh=channel.startsWith("getWork")||channel==="listWorkTasks";
      if(closing&&workRefresh)throw Error("Browser Chat is shutting down.");
      if(channel==="exportRollback")return listener(event,...args);
      pendingActions++;
      try{
        const result=listener(event,...args);
        return await (workRefresh?track(Promise.resolve(result)):result);
      }finally{pendingActions--;}
    });
  };

  function requireConversation(id: unknown): string {
    if (typeof id !== "string" || !history.get(id)) throw Error("Choose an existing Chat conversation.");
    return id;
  }

  const durable=async<T>(value:T):Promise<T>=>{await db.flush();return value;};
  handle("listModelRoles",()=>roles.list());
  handle("getModelRole",(_e,role:ModelRole)=>roles.get(role));
  handle("previewModelRole",(_e,role:ModelRole,version:number,inputs:RoleData[],route?:WorkRoute)=>roles.pin(role,version,inputs,route));
  handle("saveModelRole",(_e,update:RoleUpdate)=>durable(roles.save(update)));
  handle("getRoleReview",(_e,id:string,branch:string,message:string,offset?:number)=>durable(comparisons.review(requireConversation(id),branch,message,offset)));
  handle("getBroadcastComparison",(_e,id:string,branch:string)=>durable(comparisons.comparison(requireConversation(id),branch)));
  handle("recordBroadcastConflict",(_e,input:BroadcastConflictInput)=>comparisons.conflict(input));
  handle("recordReviewConflict",(_e,input:ReviewConflictInput)=>comparisons.reviewConflict(input));
  handle("requestRoleReview",(_e,input:RoleReviewRequest)=>track((async()=>{
    if(closing)throw Error("Browser Chat is shutting down.");
    requireConversation(input.sessionId);
    const worker=input.role==="worker";
    const {view,duplicate}=await comparisons.begin(input,()=>roles.pin(worker?"worker":"reviewer",input.roleVersion,worker?["source-excerpts","user-text"]:["model-output","source-excerpts","user-text"],input.route));
    if(duplicate)return view;
    const owner={session:view.sessionId,branch:view.branchId,run:view.runId,controller:new AbortController()};
    const allows=()=>comparisons.allows(view);
    try{
      roles.recordRun(owner.session,owner.branch,owner.run,view.pin);
      return await runOwned(owner,worker?"role-worker":"role-review",mgr.capacityEndpoint(view.pin.route.connectionId),()=>{},async control=>{
        const result=worker?await mgr.roleFinding(view.pin,{evidence:view.evidence,question:view.question},control,allows)
          :await mgr.roleReview(view.pin,{answer:view.answer,evidence:view.evidence,question:view.question},control,allows);
        control.assertLive();
        if(result.reportedModel)roles.noteReportedModel(owner.session,owner.branch,owner.run,result.reportedModel);
        return runEffect(control,{kind:"file",operation:worker?"role.saveFinding":"role.saveReview",destination:"local",external:false,authorize:allows},()=>comparisons.save(view,result));
      },allows,view.pin.limits.timeoutMs);
    }catch(e){
      const cancelled=owner.controller.signal.aborted||ledger.receipts(owner.session,owner.branch).find(r=>r.runId===owner.run)?.state==="cancelled";
      await comparisons.stop(view,cancelled?"cancelled":"failed");throw e;
    }
  })()));
  handle("getChatPaneLayout",()=>panes.state());
  handle("openChatDraft",()=>durable(panes.openDraft()));
  handle("getChatPane",(_e,id:string)=>panes.get(id));
  handle("getChatPaneRevision",(_e,id:string)=>panes.revision(id));
  handle("openChatPane",(_e,id:string,branch?:string)=>durable(panes.open(requireConversation(id),branch)));
  handle("bindChatPane",(_e,pane:string,id:string,branch?:string)=>panes.bind(pane,requireConversation(id),branch));
  handle("saveChatPane",async(_e,input:ChatPaneSave)=>{
    const revision=panes.save(input);
    await db.flushScheduled();
    return revision;
  });
  handle("selectChatPane",(_e,id:string)=>durable(panes.select(id)));
  handle("splitChatPane",(_e,id:string|null)=>durable(panes.split(id)));
  handle("closeChatPane",(_e,id:string)=>{
    const pane=panes.revision(id);
    if(submissions.active(pane.sessionId,pane.branchId)||[...ownedRuns.values()].some(run=>run.session===pane.sessionId&&run.branch===pane.branchId))throw Error("Stop the pane's active response before closing it.");
    return panes.close(id);
  });
  handle("searchChatHistory",(_e,query:string,limit?:number)=>history.search(query,limit));
  handle("forkChatBranch",(_e,id:string,branch:string,revision:number,message:string,intent:string)=>{
    const source=chatRoutes.get(id,branch);
    const owned=requireConversation(id);
    const fork=db.transaction(()=>{
      const next=history.forkAfter(owned,branch,revision,message,intent);
      if(source&&!chatRoutes.get(id,next.branchId)){
        chatRoutes.assign(id,next.branchId,source);
        const primary=roles.forSession(id,source,branch);
        if(primary)roles.bindSession(id,primary,next.branchId);
      }
      return next;
    });
    return durable(fork);
  });
  handle("reviewChatRoute",(_e,id:string,branch:string)=>chatRoutes.get(requireConversation(id),branch)??mgr.chatRoute(id,branch));
  handle("setChatBranchRoute",(_e,input:{sessionId:string;branchId:string;expectedRevision:number;activeRunId?:string;previousGeneration:string|null;route:WorkRoute})=>{
    const {sessionId,branchId,route}=input;
    const branch=history.snapshot(requireConversation(sessionId),branchId);
    const previous=chatRoutes.get(sessionId,branchId);
    const progress=input.activeRunId&&db.get("SELECT 1 FROM branch_runs WHERE id=? AND session_id=? AND branch_id=? AND expected_revision<=? AND owned_revision=? AND status IN ('running','completed')",
      [input.activeRunId,sessionId,branchId,input.expectedRevision,branch.revision]);
    if((branch.revision!==input.expectedRevision&&!progress)||!isDeepStrictEqual(mgr.workRoute(route.connectionId,route.modelId),route))throw Error("The branch or model changed. Review the route again.");
    let generation=previous?.accountGeneration??null;
    if(!previous){try{generation=mgr.chatRoute(sessionId,branchId).accountGeneration;}catch{/* An unavailable original route can be explicitly replaced. */}}
    if(generation!==input.previousGeneration)throw Error("The previous model route changed.");
    db.transaction(()=>{
      chatRoutes.assign(sessionId,branchId,route,previous?.accountGeneration??null);
      const primary=configuredPrimary(route,["user-text"]);
      if(primary)roles.bindSession(sessionId,primary,branchId);
      else roles.clearSessionBinding(sessionId,branchId);
    });
    return durable(route);
  });
  handle("createChatBroadcast",(_e,input:ChatBroadcastInput)=>{
    if(!Array.isArray(input?.recipients)||input.recipients.length>4||input.recipients.some(r=>!isDeepStrictEqual(r,mgr.workRoute(r.connectionId,r.modelId))))throw Error("Review the selected broadcast routes again.");
    return durable(panes.broadcast(input));
  });
  handle("getChatBroadcast",(_e,id:string)=>panes.broadcastGroup(id));
  handle("listWorkTasks",()=>work.list());
  handle("getWorkTask",(_e,id:string)=>work.get(id));
  const assignedTask = (id:unknown):string => {
    if (typeof id !== "string" || !work.get(id)) throw Error("Choose a saved Work assignment.");
    return id;
  };
  handle("getWorkPreparation",async(_e,taskId:string)=>{
    const id=assignedTask(taskId);
    // sql.js may hold a completed transaction after a failed disk export.
    // Publish its receipt to the window only after that state reaches the profile.
    await db.flush();
    return preparations.get(id);
  });
  const changePreparation = async (taskId:string, action:"cancel"|"disable"|"revoke") => {
    const id=assignedTask(taskId);
    const previous=action==="revoke"?answers.state(id).activeRunId:undefined;
    const task=work.get(id)!;
    const proposals=action==="revoke"?proposalActivity(task).filter(r=>ownedRuns.has(r.runId)):[];
    const saved=preparations[action](id);
    preparationQueue.stopTask(id);
    await saved;
    if(previous)await stopOwned(task.sessionId,task.branchId,previous);
    await Promise.all(proposals.map(r=>stopOwned(task.sessionId,task.branchId,r.runId)));
    notifyWorkChange(id);
  };
  handle("cancelWorkPreparation",(_e,id:string)=>changePreparation(id,"cancel"));
  handle("disableWorkBinding",(_e,id:string)=>changePreparation(id,"disable"));
  handle("revokeWorkPreparation",(_e,id:string)=>changePreparation(id,"revoke"));
  const taskFor = (id:string) => work.get(assignedTask(id))!;
  const routeIsCurrent=(route:WorkRoute):boolean=>{
    try{return isDeepStrictEqual(route,mgr.workRoute(route.connectionId,route.modelId));}
    catch{return false;}
  };
  const proposalActivity=(task:WorkTaskView)=>ledger.receipts(task.sessionId,task.branchId).filter(r=>r.kind==="work-preparation-proposal");
  handle("getWorkPreparationVersions",()=>preparations.versions());
  handle("getWorkPreparationPolicy",async(_e,id:string)=>{
    await db.flush();
    return preparations.policy(assignedTask(id));
  });
  handle("getWorkPreparationProposalActivity",(_e,id:string)=>proposalActivity(taskFor(id)));
  handle("configureWorkPreparation",async(_e,input:WorkPreparationChange)=>{
    const task=taskFor(input.taskId);
    const answer=answers.state(task.id).activeRunId;
    const proposals=proposalActivity(task).filter(r=>ownedRuns.has(r.runId));
    const saved=await preparations.configure(input);
    preparationQueue.stopIfIneligible(task.id);
    if(answer&&!saved.granted)await stopOwned(task.sessionId,task.branchId,answer);
    if(saved.policyRevision!==input.expectedPolicyRevision){
      await Promise.all(proposals.map(r=>stopOwned(task.sessionId,task.branchId,r.runId)));
    }
    if(!closing)preparationQueue.wake();
    notifyWorkChange(task.id);
    return saved;
  });
  async function admitPreparation(input:PreparationRequest,entry:"command"|"model"){
    if(closing)throw Error("Browser Chat is shutting down.");
    const result=await preparations.request(input,entry);
    if(result.status==="queued"&&!closing)preparationQueue.wake();
    notifyWorkChange(input.taskId);
    return result;
  }
  handle("prepareWorkSource",(_e,input:PreparationRequest)=>admitPreparation(input,"command"));
  handle("askModelToPrepare",(_e,input:PreparationRequest & {routeGeneration:string})=>track((async()=>{
    if(closing)throw Error("Browser Chat is shutting down.");
    const {routeGeneration,...scope}=input;
    const task=taskFor(scope.taskId),route=task.route;
    if(!route)throw Error("Choose an answer model before asking it to prepare this source.");
    if(typeof scope.clientIntentId!=="string"||!scope.clientIntentId||scope.clientIntentId.length>256)throw Error("Invalid preparation request.");
    const run="preparemodel_"+createHash("sha256").update(JSON.stringify([task.id,scope.clientIntentId])).digest("hex");
    const prior=proposalActivity(task);
    if(prior.some(r=>r.runId===run))return {status:"recorded" as const,reason:"This model request is already in preparation activity."};
    if(prior.some(r=>ownedRuns.has(r.runId)||r.effects.some(e=>e.state==="unknown"&&!e.reconciliation))){
      throw Error("Review the outstanding model preparation request before starting another.");
    }
    const approved=()=>{
      const policy=preparations.policy(task.id);
      return isDeepStrictEqual(policy.effective?.proposal.route,route)&&policy.granted&&policy.modelEnabled&&!policy.paused&&policy.preset!=="off"&&policy.preset!=="manual"&&
        scope.projectId===task.projectId&&scope.sourceId===policy.sourceId&&scope.revisionId===policy.revisionId&&
        scope.expectedPolicyRevision===policy.policyRevision&&scope.moduleDigest===policy.moduleDigest&&
        routeGeneration===route.accountGeneration&&routeIsCurrent(route);
    };
    const eligible=()=>approved()&&preparations.advertises(scope);
    if(!eligible())throw Error("The current source and preparation policy do not permit a model request.");
    const policy=preparations.policy(task.id);
    const revision={projectId:task.projectId,taskId:task.id,sourceId:task.source.id,revisionId:task.source.revisionId,
      name:task.source.name,mimeType:task.source.mimeType,size:task.source.size,sha256:task.source.sha256};
    const owner={session:task.sessionId,branch:task.branchId,run,controller:new AbortController()};
    try{
      return await runOwned(owner,"work-preparation-proposal",route.destination,()=>notifyWorkChange(task.id),async control=>{
        if(!await requestPreparationProposal(policy,revision,route,control,eligible,mgr)){
          return {status:"declined" as const,reason:"The model did not request local source preparation."};
        }
        return runEffect(control,{kind:"file",operation:"work.recordPreparationRequest",destination:"local",external:false,authorize:eligible},
          ()=>admitPreparation({...scope,clientIntentId:run},"model"));
      },approved);
    }finally{notifyWorkChange(task.id);}
  })()));
  handle("getWorkCheckpoint",(_e,id:string)=>checkpoints.current(assignedTask(id)));
  handle("annotateWorkCheckpoint",async(_e,input:Parameters<WorkCheckpointStore["annotate"]>[0])=>{
    const saved=await checkpoints.annotate(input);
    notifyWorkChange(input.taskId);
    return saved;
  });
  handle("previewWorkContinuation",async(e,input:WorkHandoffSelection)=>{
    pendingHandoff=undefined;
    const review=++handoffGeneration;
    if(!input||typeof input.question!=="string"||!input.question.trim()||input.question.includes("\0")||input.question.length>4096){
      throw Error("Enter a continuation question of up to 4,096 characters.");
    }
    const owner=e.sender.id;
    const generation=pickerGeneration;
    const view=await checkpoints.get(assignedTask(input.taskId),input.checkpointId);
    if(!view.ready)throw Error(view.reason);
    const route=mgr.workRoute(input.connectionId,input.modelId);
    if(mainWindow?.webContents!==e.sender||generation!==pickerGeneration||review!==handoffGeneration)throw Error("Reopen the handoff preview.");
    const preview={previewId:randomUUID(),checkpointId:view.packet.id,route};
    const selection={taskId:input.taskId,checkpointId:input.checkpointId,connectionId:input.connectionId,modelId:input.modelId,question:input.question};
    pendingHandoff={owner,preview,selection,expires:Date.now()+10*60*1000};
    return preview;
  });
  handle("discardWorkHandoff",(e,id:string)=>{
    if(pendingHandoff?.owner===e.sender.id&&pendingHandoff.preview.previewId===id)pendingHandoff=undefined;
  });
  handle("continueWork",(e,input:WorkContinueInput & {previewId:string})=>track((async()=>{
    if(closing)throw Error("Browser Chat is shutting down.");
    const {previewId,...intent}=input;
    const task=taskFor(intent.taskId);
    const accepted=await checkpoints.begin(intent,()=>{
      const approval=pendingHandoff;
      const {clientIntentId,routeGeneration,...selection}=intent;
      if(!approval||approval.owner!==e.sender.id||mainWindow?.webContents!==e.sender||approval.expires<=Date.now()||
          approval.preview.previewId!==previewId||approval.preview.route.accountGeneration!==routeGeneration||
          !isDeepStrictEqual(approval.selection,selection)||!routeIsCurrent(approval.preview.route)){
        throw Error("Review the current checkpoint, question and model destination before continuing.");
      }
      pendingHandoff=undefined;
      return approval.preview.route;
    });
    return executeWorkAnswer(task,accepted.run,accepted.route,accepted.packet);
  })()));
  handle("getWorkAnswerState",async(_e,id:string,offset?:number)=>{
    const task=taskFor(id);
    await db.flush();
    return {...answers.state(id,offset),activity:ledger.receipts(task.sessionId,task.branchId).filter(row=>row.kind==="work-answer").map(row=>{
      const pin=roles.forRun(task.sessionId,task.branchId,row.runId);
      return pin?{...row,rolePin:pin,requestedRoute:pin.route,reportedModel:roles.reportedModel(task.sessionId,task.branchId,row.runId)}:row;
    })};
  });
  handle("getWorkAnswerVersion",async(_e,id:string,version:string)=>{
    await db.flush();
    return answers.version(assignedTask(id),version);
  });
  handle("revokeWorkCitationAccess",async(_e,id:string,version:string)=>{
    await answers.revokePinned(assignedTask(id),version);
    notifyWorkChange(id);
  });
  function pinnedEvidence(version:WorkAnswerVersionView) {
    const task=taskFor(version.taskId);
    const request={projectId:task.projectId,taskId:task.id,sourceId:version.source.id,revisionId:version.revisionId,
      firstLine:version.read.firstLine,lastLine:version.read.lastLine};
    return readWorkEvidence(request,{
      originalReadUnitIds:version.read.unitIds,
      allows:r=>answers.canReadPinned(task.id,version.id,r),
      read:r=>answers.pinnedPrepared(task.id,version.id,r),
    });
  }
  handle("getWorkCitation",async(_e,id:string,versionId:string,locator:string)=>{
    const version=answers.version(assignedTask(id),versionId);
    if (!version.checks.some(row=>row.check.citations.some(c=>c.locator===locator))) throw Error("This citation is absent from the saved answer.");
    const cited=openWorkCitation(await pinnedEvidence(version),locator),folder=work.folderAt(version.taskId,version.revisionId);
    return folder?{...cited,lines:cited.lines.map(line=>({...line,member:folderLine(folder,line.firstLine,line.lastLine)}))}:cited;
  });
  handle("checkWorkAnswer",async(_e,id:string,versionId:string,intent:string)=>{
    const version=answers.version(assignedTask(id),versionId);
    const evidence=await pinnedEvidence(version);
    const saved=await answers.saveCheck(id,versionId,intent,evidence,checkWorkCitations(version.markdown,evidence));
    notifyWorkChange(id);
    return saved;
  });
  handle("saveWorkMarkdown",async(_e,id:string,versionId:string)=>{
    const version=answers.version(assignedTask(id),versionId);
    const choice=await dialog.showSaveDialog(mainWindow!,{defaultPath:version.fileName,filters:[{name:"Markdown",extensions:["md"]}]});
    if (choice.canceled||!choice.filePath)return null;
    const saved=answers.version(id,version.id);
    if(saved.sha256!==version.sha256)throw Error("The saved answer changed. Open the version again.");
    replaceFileAtomically(choice.filePath,saved.markdown);
    return choice.filePath;
  });
  handle("cancelWorkAnswer",(_e,id:string,run:string)=>{
    const task=taskFor(id);
    return stopOwned(task.sessionId,task.branchId,run);
  });
  handle("reconcileWorkAnswerEffect",async(_e,id:string,run:string,effect:string,outcome:"confirmed"|"no-effect")=>{
    const task=taskFor(id);
    if (!ledger.receipts(task.sessionId,task.branchId).some(r=>(r.kind==="work-answer"||r.kind==="work-preparation-proposal")&&r.runId===run)) throw Error("Choose a receipt for this assignment.");
    await ledger.reconcile(task.sessionId,task.branchId,run,effect,outcome);
    notifyWorkChange(id);
  });
  handle("askWorkQuestion",(_e,input:WorkAskInput)=>track((async()=>{
    if (closing) throw Error("Browser Chat is shutting down.");
    const task=taskFor(input.taskId);
    const route=task.route;
    if(!route)throw Error("Choose an answer model before asking a question.");
    const run=await answers.begin(input,()=>{
      if(!routeIsCurrent(route))throw Error("Reconnect the approved answer route before sending this source.");
      if(ledger.receipts(task.sessionId,task.branchId).some(row=>row.kind==="work-answer"&&row.effects.some(e=>e.state==="unknown"&&!e.reconciliation))){
        throw Error("Check the unresolved submission in Answer activity before sending again.");
      }
    });
    return executeWorkAnswer(task,run,route);
  })()));
  async function executeWorkAnswer(task:WorkTaskView,run:WorkAnswerRun,route:WorkRoute,packet?:WorkCheckpointPacket){
    if(run.duplicate)return run.versionId?answers.version(task.id,run.versionId):undefined;
    const request:WorkEvidenceRequest={projectId:run.projectId,taskId:run.taskId,sourceId:run.sourceId,revisionId:run.revisionId,
      firstLine:run.firstLine,lastLine:run.lastLine};
    const authorized=()=>routeIsCurrent(route)&&answers.canRead(request,run.resultSha256);
    const owner={session:run.sessionId,branch:run.branchId,run:run.runId,controller:new AbortController()};
    try{
      const pin=packet?configuredPrimary(route,["user-text","source-excerpts","model-output","chat-history"]):roles.forSession(run.sessionId,route,run.branchId);
      const observe=(actual:string)=>roles.noteReportedModel(run.sessionId,run.branchId,run.runId,actual);
      if(pin){assertRoleData(pin,["user-text","source-excerpts"]);roles.recordRun(run.sessionId,run.branchId,run.runId,pin);}
      return await runOwned(owner,"work-answer",route.destination,()=>notifyWorkChange(task.id),async control=>{
        const allows=()=>authorized()&&answers.allows(run);
        const evidence=await readWorkEvidence(request,{signal:control.signal,
          originalReadUnitIds:packet?.source.readUnitIds,
          allows:r=>allows()&&answers.canRead(r,run.resultSha256),read:r=>answers.prepared(r,run.resultSha256)});
        const response=packet
          ?await continueWorkFromCheckpoint(run.question,packet,evidence,route,control,allows,mgr,run,pin,pin?observe:undefined)
          :await answerFromWorkSource({objective:task.objective,completionCriterion:task.completionCriterion,question:run.question},
            evidence,route,control,allows,mgr,request,pin,pin?observe:undefined);
        return runEffect(control,{kind:"file",operation:"work.saveMarkdown",destination:"local",external:false,authorize:allows},
          ()=>answers.save(run,response.markdown,evidence,response.check,response.finishReason,response.budget));
      },authorized,mgr.chatWait(route.connectionId,route.modelId,pin));
    }catch(error){
      await answers.abandon(run,owner.controller.signal.aborted?"cancelled":"failed");
      throw error;
    }finally{notifyWorkChange(task.id);}
  }
  handle("previewWorkRoute",(_e,connectionId:string,modelId:string)=>mgr.workRoute(connectionId,modelId));
  handle("discardWorkSelection",e=>retireSelection(e.sender.id));
  handle("chooseWorkFolder",async e=>{
    const generation=++pickerGeneration,owner=e.sender.id;
    const current=()=>generation===pickerGeneration&&mainWindow?.webContents===e.sender;
    const picked=await dialog.showOpenDialog(mainWindow!,{title:"Choose a Work source folder",properties:["openDirectory","noResolveAliases"]});
    if(!current())throw Error("The source picker is no longer active.");
    if(picked.canceled||picked.filePaths.length!==1)return null;
    return workSelections.captureFolder(owner,picked.filePaths[0],current);
  });
  handle("chooseWorkSource",async e=>{
    const generation=++pickerGeneration;
    const owner=e.sender.id;
    const picked=await dialog.showOpenDialog(mainWindow!,{title:"Choose a Work source",properties:["openFile","noResolveAliases"],
      filters:[{name:"Text and Markdown",extensions:["txt","md"]}]});
    if(generation!==pickerGeneration||mainWindow?.webContents!==e.sender)throw Error("The source picker is no longer active.");
    if(picked.canceled||picked.filePaths.length!==1)return null;
    return workSelections.capture(owner,picked.filePaths[0]);
  });
  handle("createWorkTask",async(e,input:WorkCreateInput)=>{
    if(closing)throw Error("Browser Chat is shutting down.");
    const accepted = (task: NonNullable<ReturnType<WorkStore["get"]>>) => {
      if(task.prepareOnAttach && !closing)preparationQueue.wake();
      return task;
    };
    const generation=pickerGeneration;
    const restored=await work.replay(input);
    if(restored)return accepted(restored);
    if(generation!==pickerGeneration||mainWindow?.webContents!==e.sender)throw Error("Select the source for this assignment again.");
    const route=input.connectionId !== undefined && input.modelId !== undefined ? mgr.workRoute(input.connectionId,input.modelId) : null;
    if(route && input.routeGeneration!==route.accountGeneration)throw Error("The answer route changed. Review it again before creating the assignment.");
    // Saving a source locally binds only the model identity. Ask checks the data it will transmit.
    const primary=route?configuredPrimary(route,[]):undefined;
    let selected:WorkSelectedFile;
    try{selected=workSelections.consume(e.sender.id,input.selectionId,input.chatOrigin);}
    catch(error){
      const concurrent=await work.replay(input);
      if(concurrent)return accepted(concurrent);
      throw error;
    }
    return accepted(await work.create(input,selected,route,primary?(session,branch)=>roles.bindSession(session,primary,branch):undefined));
  });
  handle("setWorkTaskRoute",async(_e,input:{taskId:string;route:WorkRoute})=>{
    if(closing)throw Error("Browser Chat is shutting down.");
    const task=taskFor(input.taskId),route=input.route;
    if(!route || !routeIsCurrent(route))throw Error("The answer route changed. Review it again.");
    const primary=configuredPrimary(route,[]);
    const result=await work.setRoute(task.id,route,primary?(session,branch)=>roles.bindSession(session,primary,branch):undefined);
    notifyWorkChange(task.id);
    return result;
  });
  handle("replaceWorkSource",async(e,input:WorkReplaceInput)=>{
    if(closing)throw Error("Browser Chat is shutting down.");
    const generation=pickerGeneration;
    const replay=await work.replayReplacement(input);
    if(replay)return replay;
    const previous=taskFor(input.taskId);
    const previousRun=answers.state(previous.id).activeRunId;
    const proposals=proposalActivity(previous).filter(r=>ownedRuns.has(r.runId));
    if(generation!==pickerGeneration||mainWindow?.webContents!==e.sender)throw Error("Select the replacement document again.");
    let selected:WorkSelectedFile;
    try{selected=workSelections.consume(e.sender.id,input.selectionId);}
    catch(error){
      const concurrent=await work.replayReplacement(input);
      if(concurrent)return concurrent;
      throw error;
    }
    const saved=await work.replaceSource(input,selected);
    if(saved.source.revisionId!==previous.source.revisionId){
      preparationQueue.stopTask(saved.id,previous.source.revisionId);
      if(previousRun)await stopOwned(previous.sessionId,previous.branchId,previousRun);
      await Promise.all(proposals.map(r=>stopOwned(previous.sessionId,previous.branchId,r.runId)));
    }
    if(saved.prepareOnAttach&&!closing)preparationQueue.wake();
    notifyWorkChange(saved.id);
    return saved;
  });

  const legacyKey = "legacy-scratch-shelf:v1";
  const legacyShelf = () => {
    const row = db.get<{value:string}>("SELECT value FROM meta WHERE key = ?", [legacyKey]);
    if (!row) throw Error("The earlier file inventory is unavailable.");
    const items: unknown = JSON.parse(row.value);
    if (!Array.isArray(items) || items.some(name => typeof name !== "string")) throw Error("Invalid earlier file inventory.");
    return items as string[];
  };
  const saveLegacyShelf = (names: string[]) =>
    db.run("INSERT OR REPLACE INTO meta(key,value) VALUES(?,?)", [legacyKey,JSON.stringify(names)]);
  if (!db.get("SELECT 1 FROM meta WHERE key = ?", [legacyKey])) {
    saveLegacyShelf(scratch.list().filter(file => access.owner(file.name) === undefined).map(file => file.name));
  }
  // Unassigned v1 files have a separate manual shelf. Starting a new chat never grants them to a model.
  const scopeNames = (id?: string,branch?:string) => id === undefined
    ? legacyShelf().filter(name => access.owner(name) === undefined)
    : access.files(requireConversation(id),branch);
  const fileCommand = <T>(operation: string, id: string | undefined, effect: () => T | Promise<T>,
    permitted: () => boolean = () => true) => performScopedOperation({
      ...noToolAuthority,
      allows: candidate => candidate === operation && (id === undefined || !!history.get(id)) && permitted(),
    }, operation, {}, effect);
  const fileByName = (name: string, id?: string, reference?:FileMeta,branch?:string) => {
    const file = scopeNames(id,branch).includes(name) ? scratch.list([name])[0] : undefined;
    if (!file) throw Error("This file is unavailable in the selected scope.");
    if (reference && (reference.name!==name || reference.size!==file.size || reference.mtime!==file.mtime || reference.path!==file.path ||
      (reference.revision!==undefined&&reference.revision!==file.revision))) {
      throw Error("The file no longer matches this saved output. Review Files & outputs.");
    }
    return file;
  };
  const claim = (id: string, file: FileMeta,branch?:string) => {
    try { access.claimFile(requireConversation(id), file.name,branch); }
    catch (error) { scratch.delete(file.name); throw error; }
    return file;
  };
  handle("selectChatWorkSource",(event,origin:ChatOrigin,reference:FileMeta)=>{
    const current=history.snapshot(requireConversation(origin.sessionId),origin.branchId);
    if(current.revision!==origin.revision||current.messages[current.messages.length-1]?.id!==origin.headMessageId)throw Error("The originating Chat changed.");
    if(!reference?.revision)throw Error("Choose the current Chat file revision.");
    const file=fileByName(reference.name,origin.sessionId,reference,origin.branchId);
    if(!isDeepStrictEqual(reference,file))throw Error("The selected Chat source changed. Choose its current revision.");
    const selected=scratch.captureSource(file);
    return workSelections.captureSource(event.sender.id,selected,candidate=>{
      if(!isDeepStrictEqual(origin,candidate))return false;
      fileByName(file.name,origin.sessionId,file,origin.branchId);
      return true;
    });
  });
  handle("getChatAccess", (_event, id,branch) => policy.view(requireConversation(id),branch));
  handle("setChatAccess", async (_event, id, keys, urls,branch) => {
    db.transaction(() => policy.update(requireConversation(id), keys, urls,branch));
    await db.flush();
  });
  const editable = () => {if(streams.size || busyConversations.size)throw Error("Finish or stop the active response before changing tools or context.");};
  const reloadTools = async (name:string,change:()=>void,interactiveName?:string) => {
    editable();if(mcpChanging)throw Error("A tool connection is already being updated.");mcpChanging=true;
    try{await startupMcp;change();await mcp!.disconnect(name);registry.removePrefix(`mcp__${name}__`);for(const tool of await mcp!.connectAll(undefined,interactiveName,name))registry.register(tool);await db.flush();return mcp!.list();}
    finally{mcpChanging=false;}
  };
  handle('listMcpServers',()=>mcp!.list());
  handle('saveMcpServer',(_e,input)=>reloadTools(input.name,()=>mcp!.save(input),input.oauth?input.name:undefined));
  handle('toggleMcpServer',(_e,name,enabled)=>reloadTools(name,()=>mcp!.toggle(name,enabled),enabled?name:undefined));
  handle('removeMcpServer',(_e,name)=>reloadTools(name,()=>{mcp!.remove(name);invalidateConnectorGrants(name);}));
  handle('reconnectMcpServer',(_e,name,signIn)=>reloadTools(name,()=>{if(signIn)invalidateConnectorGrants(name);},signIn?name:undefined));
  handle('cancelMcpConnection',()=>mcp!.cancelSignIn());
  handle('copyText',(_e,text:string)=>clipboard.writeText(text));
  handle('openLink',(_e,url:string)=>{if(!['http:','https:'].includes(new URL(url).protocol))throw Error('Only web links can be opened.');return shell.openExternal(url);});
  handle('credentialStorage',()=>({persistent:secrets.persistent}));
  handle('listSkills',()=>library.list());
  handle('previewSkillUrl',async(_e,raw:string)=>{
    let url=new URL(raw.trim());
    if(url.protocol!=='https:'||url.username||url.password)throw Error('Paste an HTTPS link to a public SKILL.md file.');
    if(url.hostname==='github.com'&&url.pathname.includes('/blob/'))url=new URL('https://raw.githubusercontent.com/'+url.pathname.slice(1).replace('/blob/','/'));
    const response=await fetch(url,{signal:AbortSignal.timeout(15000)});
    if(response.url&&new URL(response.url).protocol!=='https:')throw Error('The skill link must stay on HTTPS.');
    if(!response.ok)throw Error(`Could not read this skill (${response.status}). Use a public file link, or import the downloaded file.`);
    const reader=response.body?.getReader();if(!reader)throw Error('The skill link returned an empty file.');
    const chunks:Uint8Array[]=[];let size=0;
    try{while(true){const {done,value}=await reader.read();if(done)break;size+=value.length;if(size>60000)throw Error('This file is too large. Paste a link to SKILL.md itself.');chunks.push(value);}}finally{await reader.cancel();}
    return parseSkill(Buffer.concat(chunks).toString('utf8'),url.toString());
  });
  handle('previewSkill',(_e,text:string)=>parseSkill(text));
  handle('chooseSkillImport',async(_e,folder:boolean)=>{
    const selected=await dialog.showOpenDialog(mainWindow!,{title:folder?'Choose a skill folder':'Choose SKILL.md',properties:[folder?'openDirectory':'openFile'],...(!folder?{filters:[{name:'Skill instructions',extensions:['md']}]}:{})});
    if(selected.canceled)return null;const path=selected.filePaths[0];
    return folder?readSkillFolder(path):parseSkill(readFileSync(path,'utf8'),path);
  });
  handle('addSkill',(_e,draft)=>{editable();return library.add(draft);});
  handle('toggleSkill',(_e,id,enabled)=>{editable();library.toggle(id,enabled);});
  handle('removeSkill',(_e,id)=>{editable();library.remove(id);});
  handle('contextPreview',(_e,req:ChatRequest)=>{
    if(req.foregroundTimeoutSource!==undefined||req.foregroundTimeoutMs!==undefined||req.control!==undefined||req.signal!==undefined||req.chatRunId!==undefined||req.chatBroadcast!==undefined||req.contextCompacted!==undefined||req.preserveHistory!==undefined||req.contextSummaryMessages!==undefined||req.maxOutputOverride!==undefined)throw Error("Invalid runtime context.");
    let pin:RolePin|undefined;
    if(req.conversationId){
      requireConversation(req.conversationId);mgr.validateRoute(req);
      const branch=req.branchId??defaultBranchId(req.conversationId);
      pin=roles.forSession(req.conversationId,mgr.chatRoute(req.conversationId,branch),branch);
    }
    return mgr.previewContext(req,pin);
  });
  handle('compactConversation',(_e,id:string,branchId?:string)=>track((async()=>{
    const branch=history.snapshot(requireConversation(id),branchId);
    if(busyConversations.has(branch.branchId)||[...ownedRuns.values()].some(r=>r.session===id&&r.branch===branch.branchId))throw Error("This branch has an active response.");
    const original=mgr.chatRoute(id,branch.branchId);
    const assignment=roles.get("compaction");
    const transcript=branch.messages.map(item=>item.message);
    // Images stay in the original branch. The compactor receives only eligible text replies.
    const required=roleChatData(transcript).filter(data=>data!=="images");
    const pin=assignment.route?roles.pin("compaction",assignment.version,required,assignment.route):undefined;
    const route=pin?.route??original;
    if(!pin&&roles.forSession(id,original,branch.branchId))throw Error("Choose an approved compaction role in Model roles.");
    const stillAdmitted=context.captureScope(id,branch.branchId);
    busyConversations.set(branch.branchId,id);
    try{
      const owner={session:id,branch:branch.branchId,run:"recap_"+randomUUID(),controller:new AbortController()};
      if(pin)roles.recordRun(id,branch.branchId,owner.run,pin);
      return await runOwned(owner,"compaction",mgr.capacityEndpoint(route.connectionId),()=>{},async control=>{
        if(!stillAdmitted())throw Error("Compaction permissions or source access changed while the request was queued.");
        const req={connectionId:route.connectionId,modelId:route.modelId,conversationId:id,branchId:branch.branchId,
          messages:branch.messages.map(item=>item.message),control,signal:control.signal};
        return context.compact(req,(messages,allows)=>pin
          ?mgr.roleCompact(pin,messages,control,allows,actual=>roles.noteReportedModel(id,branch.branchId,owner.run,actual))
          :mgr.summarize({...req,messages},allows));
      },undefined,pin?.limits.timeoutMs);
    }
    finally{busyConversations.delete(branch.branchId);}
  })()));
  handle('clearCompaction',(_e,id:string,branchId?:string)=>{editable();context.clearBranch(id,history.snapshot(requireConversation(id),branchId).branchId);});
  handle('renameConversation',(_e,id:string,title:string)=>history.rename(requireConversation(id),title));
  handle('chooseFolder',async()=>{const chosen=await dialog.showOpenDialog(mainWindow!,{properties:['openDirectory']});return chosen.canceled?null:chosen.filePaths[0];});

  handle("openScratchFile", (_event, name: string, id?: string, reference?:FileMeta,branch?:string) => fileCommand("openFile", id, async () => {
    const error = await shell.openPath(fileByName(name, id, reference,branch).path);
    if (error) throw Error(error);
  }, () => scopeNames(id,branch).includes(name)));
  handle("saveScratchFile", (_event, name: string, id?: string, reference?:FileMeta,branch?:string) => fileCommand("saveFileCopy", id, async () => {
    const file = fileByName(name, id, reference,branch);
    const chosen = await dialog.showSaveDialog(mainWindow!, { defaultPath: file.name });
    if (chosen.canceled || !chosen.filePath) return null;
    writeFileSync(chosen.filePath, scratch.read(fileByName(name, id, reference,branch).name));
    return chosen.filePath;
  }, () => scopeNames(id,branch).includes(name)));
  // --- Connections ---
  handle("listConnections", () => mgr.listConnections());
  handle(
    "connect",
    (_e, input: ModelConnectionInput) => mgr.connect(input),
  );
  handle("removeConnection", (_e, id: string) => mgr.removeConnection(id));

  // --- Models ---
  handle("listModels", (_e, connectionId: string) => mgr.listModels(connectionId));

  handle("listConversations", (_e, id?: string) => history.list(id));
  handle("createConversation", (_e, id: string, model: string) => durable(db.transaction(()=>{
    const chat=history.create(id,model);
    const setting=roles.get("primary");
    if([setting.route,...setting.fallbacks].some(r=>r?.connectionId===id&&r.modelId===model)){
      const pin=roles.pin("primary",setting.version,["user-text"],mgr.workRoute(id,model));
      roles.bindSession(chat.id,pin,defaultBranchId(chat.id));
    }
    return chat;
  })));
  handle("loadConversation", (_e, id: string) => history.load(id));
  handle("loadBranch", (_e, id: string, branchId?:string) => history.snapshot(requireConversation(id),branchId));
  handle("findSubmission", (_e,id:string,clientSendId:string)=>history.findSubmission(requireConversation(id),clientSendId));
  handle("deleteConversation", (_e, id: string) => { requireConversation(id);if ([...busyConversations.values()].includes(id) || [...activeSessions.values()].includes(id)) throw new Error("Wait for the active response before deleting"); db.transaction(()=>{ledger.dropSession(id);roles.dropSession(id);access.dropConversation(id);chatRoutes.dropSession(id);settings.forgetChatFacts(id);history.delete(id);context.clear(id);}); });
  handle("getSettings", () => settings.get());
  handle("rollbackAvailability", () => rollbackAvailability(db,profilePath,configPath));
  handle("exportRollback", async () => {
    const chosen=await dialog.showOpenDialog(mainWindow!,{title:"Choose a folder for the rollback copies",properties:["openDirectory","createDirectory"]});
    if(chosen.canceled||!chosen.filePaths[0])return null;
    await startupMcp;
    if(closing||copyingProfile||pendingActions||streams.size||ownedRuns.size||busyConversations.size||preparationQueue.busy||mcpChanging){
      throw Error("Finish active work before saving rollback copies.");
    }
    copyingProfile=true;
    try{
      const destination=join(chosen.filePaths[0],"Browser Chat rollback "+randomUUID());
      const result=await track(exportRollback(db,profilePath,configPath,destination));
      return result.directory;
    }finally{copyingProfile=false;}
  });
  handle("optimizeSettings", async (_e, connectionId?: string, modelId?: string) => {
    const conn = (await mgr.listConnections()).find(c=>c.id === connectionId);
    const model = conn?.models.find(m=>m.id === modelId);
    const optimized = optimizeSettings(settings.get(),machine,model);
    settings.save(optimized);
    await db.flush();
    return {settings:optimized,summary:`Automatic settings are ready${model ? ` for ${model.name ?? model.id}` : ""}: ${(optimized.contextTokens/1024).toFixed(0)}K context, up to ${(optimized.maxOutputTokens/1024).toFixed(0)}K output. They adapt when you switch models. ${model?.contextWindow ? "Respects the server-reported model limit." : "The server did not report its context limit; its loaded context may need to be increased."}`};
  });
  handle("saveSettings", (_e, value) => settings.save(value));
  handle("updateSettings", (_e, update) => settings.update(update));
  const memoryScope=(id:string,branch?:string)=>chatMemoryScope(requireConversation(id),history.snapshot(id,branch).branchId);
  const visibleFacts=(id?:string,branch?:string)=>settings.facts(id===undefined?["shared","legacy"]:["shared","legacy",memoryScope(id,branch)]);
  const requireFact=(fact:number,id?:string,branch?:string)=>{
    if(!visibleFacts(id,branch).some(item=>item.id===fact)) throw Error("Memory unavailable in this conversation.");
  };
  handle("listFacts", (_e,id?:string,branch?:string) => visibleFacts(id,branch));
  handle("saveFact", (_e, text: string,id?:string,branch?:string) => settings.remember(text,"user",id===undefined?"shared":memoryScope(id,branch)));
  handle("deleteFact", (_e, fact:number,id?:string,branch?:string) => {requireFact(fact,id,branch);settings.forget(fact);});
  handle("moveFact", (_e,fact:number,id:string|undefined,destination:string,branch?:string)=>{
    requireFact(fact,id,branch);
    if(destination!=="shared"&&destination!=="conversation")throw Error("Choose a memory scope.");
    settings.assign(fact,destination==="shared"?"shared":memoryScope(requireConversation(id),branch));
  });
  handle("openConfig", () => shell.openPath(configPath));
  handle("exportConversation", (_e, id: string, branchId?:string) => fileCommand("exportConversation", requireConversation(id), async () => {
    const conv = history.get(id);
    if (!conv) throw new Error("Conversation not found");
    const text = `# ${conv.title}\n\n` + history.load(id,branchId).map(m=>`## ${m.role}\n\n${m.content ?? m.toolResult ?? ""}\n${m.toolCalls ? JSON.stringify(m.toolCalls,null,2) : ""}`).join("\n\n");
    const bytes = new TextEncoder().encode(text);
    const output = scratch.save(`${conv.id}.md`,"text/markdown",bytes.buffer as ArrayBuffer);
    claim(conv.id, output,branchId);
    await db.flush();
    return output.path;
  }));

  // --- Streaming chat ---
  handle(
    "openStream",
    (_e, streamId: string, req: ChatRequest, files?:ChatEditFiles): void => {
      if(closing)throw Error("Browser Chat is shutting down.");
      if (!/^stream_[a-z0-9]+$/.test(streamId) || streams.has(streamId)) throw new Error("Invalid stream ID");
      streams.set(streamId, new AbortController());
      void track(runStream(streamId, req, mgr, false, files));

    },
  );
  handle("openBroadcastStream",async(_e,streamId:string,groupId:string,paneId:string)=>{
    if(closing||!/^stream_[a-z0-9]+$/.test(streamId)||streams.has(streamId))throw Error("Invalid broadcast stream.");
    const group=panes.broadcastGroup(groupId);
    const target=group?.recipients.find(r=>r.paneId===paneId);
    if(!group||!target||!isDeepStrictEqual(mgr.workRoute(target.route.connectionId,target.route.modelId),target.route))throw Error("Review the broadcast recipient's route again.");
    const claim=panes.claimBroadcast(groupId,paneId);
    if(!claim)throw Error("This broadcast recipient has already been dispatched.");
    const controller=new AbortController();
    streams.set(streamId,controller);
    const release=submissions.start(claim.sessionId,claim.branchId,claim.clientSendId,controller);
    try{
      await db.flush();
      if(closing)throw Error("The application is closing.");
      const content=group.context?group.prompt+"\n\nSelected context:\n"+group.context:group.prompt;
      void track(runStream(streamId,{connectionId:claim.route.connectionId,modelId:claim.route.modelId,conversationId:claim.sessionId,
        turn:{branchId:claim.branchId,expectedRevision:0,clientSendId:claim.clientSendId},messages:[{role:"user",content}],tools:[],toolNames:[],skillIds:[]},mgr,true));
    }catch(error){streams.delete(streamId);throw error;}
    finally{release();}
  });
  handle("closeStream", (_e, streamId: string) => {
    streams.get(streamId)?.abort();
  });
  handle("stopPendingChat",(_e,session:string,branch:string,id:string)=>{
    submissions.stop(session,branch,id);
  });

  handle("stopRun", (_event,id:string,branch:string,run:string)=>stopOwned(requireConversation(id),branch,run));
  handle("stopAllRuns", ()=>stopAll());
  handle("stopChat", ()=>{
    if(ownedRuns.size>1)throw Error("Choose one run in Activity, or use Stop all.");
    const item=ownedRuns.values().next().value;
    if(item)return stopOwned(item.session,item.branch,item.run);
  });
  handle("runActivity", (_event,id:string,branch?:string)=>ledger.receipts(requireConversation(id),branch).map(run=>{
    const pin=roles.forRun(id,run.branchId,run.runId);
    const requested=chatRoutes.run(id,run.branchId,run.runId)??pin?.route;
    return requested?{...run,rolePin:pin,requestedRoute:requested,reportedModel:chatRoutes.observation(id,run.branchId,run.runId)??roles.reportedModel(id,run.branchId,run.runId)}:run;
  }));
  handle("reconcileEffect", (_event,id:string,branch:string,run:string,key:string,outcome:"confirmed"|"no-effect")=>
    ledger.reconcile(requireConversation(id),branch,run,key,outcome));
  handle("parseFile", (_event, name: string, id?: string,branch?:string) => fileCommand("parseFile", id, async () => {
    const file = fileByName(name, id,undefined,branch);
    const bytes=await readScratchForCommand(()=>scopeNames(id,branch),file.name,name=>scratch.read(name));
    const parsed = await parseDocumentBytes(file.name, bytes, file.type);
    return parsed.text;
  }, () => scopeNames(id,branch).includes(name)));
  handle("listFiles", (_event, id?: string,branch?:string) => fileCommand("listFiles", id, () => scratch.list(scopeNames(id,branch))));
  handle("assignLegacyFile", (_event,name:string,id:string,branch?:string) => fileCommand("assignLegacyFile",requireConversation(id),async()=>{
    fileByName(name);
    db.transaction(()=>{
      access.claimFile(id,name,branch);
      saveLegacyShelf(legacyShelf().filter(item=>item!==name));
    });
    await db.flush();
  }));
  handle("uploadFile", (_event, name: string, type: string, size: number, data: ArrayBuffer, id?: string,branch?:string) => fileCommand("uploadFile", id, async () => {
    if (!(data instanceof ArrayBuffer) || size !== data.byteLength) throw Error("Invalid attachment.");
    const file = scratch.save(name, type, data);
    if (id !== undefined) claim(id, file,branch);
    else saveLegacyShelf([...new Set([...legacyShelf(), file.name])]);
    await db.flush();
    return file;
  }));
  handle("downloadFile", (_event, url: string, id: string,branch?:string) => fileCommand("downloadFile", requireConversation(id), async () => {
    const name = await scratch.fetchToScratch(url, destination => policy.permitsUrl(id, destination,branch));
    const file = scratch.list([basename(name)])[0];
    if (!file) throw Error("Downloaded file unavailable.");
    claim(id, file,branch);
    await db.flush();
    return file.path;
  }, () => policy.permitsUrl(id, url,branch)));
  handle("deleteFile", (_event, name: string, id?: string,branch?:string) => {
    let removed = false;
    return fileCommand("deleteFile", id, async () => {
      fileByName(name, id,undefined,branch);
      scratch.delete(name);
      if (id !== undefined) access.forgetFile(id, name,branch);
      else saveLegacyShelf(legacyShelf().filter(item => item !== name));
      removed = true;
      await db.flush();
    }, () => removed || scopeNames(id,branch).includes(name));
  });

  // --- Machine info (machine_info skill) ---
  handle("machineInfo", () => machine);
}

async function runStream(
  streamId: string,
  req: ChatRequest,
  mgr: ConnectionManager,
  broadcast=false,
  files?:ChatEditFiles,
): Promise<void> {
  const controller = streams.get(streamId);
  if (!controller || !mainWindow) {
    streams.delete(streamId);
    return;
  }
  const window=mainWindow;
  const send = (event: ChatEvent) => {if(!window.isDestroyed())window.webContents.send(`stream:${streamId}`, event);};
  let releaseSubmission:(()=>void)|undefined;

  try {
    if (mcpChanging) throw new Error("Wait for the tool connection to finish, then send again.");
    if(req.foregroundTimeoutSource!==undefined||req.foregroundTimeoutMs!==undefined||req.control!==undefined||req.signal!==undefined||req.chatRunId!==undefined||req.chatBroadcast!==undefined||req.contextCompacted!==undefined||req.preserveHistory!==undefined||req.contextSummaryMessages!==undefined||req.maxOutputOverride!==undefined)throw Error("Invalid runtime context.");
    if (!req.conversationId) throw new Error("Create a conversation before sending");
    const conv = history.get(req.conversationId);
    if(!conv)throw Error("Choose an existing Chat conversation.");
    const requestedBranch=req.turn?.branchId??req.branchId??history.snapshot(conv.id).branchId;
    if(req.branchId&&req.turn&&req.branchId!==req.turn.branchId)throw Error("Choose the same branch as the submitted turn.");
    const route=mgr.chatRoute(conv.id,requestedBranch);
    if (route.connectionId !== req.connectionId || route.modelId !== req.modelId) {
      throw new Error("The selected model route differs from this conversation. Start a conversation on the selected route.");
    }
    if (busyConversations.has(requestedBranch)) throw Error("This conversation is compacting. Try again when the recap is ready.");
    if (!Array.isArray(req.messages) || !req.messages.length) throw Error("A turn needs a user message.");
    const submitted = req.messages[req.messages.length-1];
    if (submitted?.role !== "user" || submitted.toolCalls || submitted.toolResult || submitted.toolCallId ||
        (submitted.content !== undefined && typeof submitted.content !== "string") ||
        (submitted.images !== undefined && (!Array.isArray(submitted.images) || submitted.images.some(image =>
          image?.type !== "image" || typeof image.data !== "string" || typeof image.mimeType !== "string")))) {
      throw Error("A turn must contain a user message with text or images.");
    }
    mgr.validateRoute({...req,branchId:requestedBranch});
    let intent = req.turn;
    if (intent && req.messages.length !== 1) throw Error("Submit only the new user message.");
    if (!intent) {
      const current = history.snapshot(conv.id);
      const prior = req.messages.slice(0,-1);
      if (prior.length !== current.messages.length || !prior.every((message,index) =>
        isDeepStrictEqual(message, current.messages[index].message))) throw Error("This conversation changed. Reload its history before sending.");
      intent = {branchId:current.branchId, expectedRevision:current.revision, clientSendId:randomUUID()};
    }
    const user: ChatMessage = {role:"user"};
    if (submitted.content !== undefined) user.content = submitted.content;
    if (submitted.images !== undefined) user.images = submitted.images;
    let accepted!:ReturnType<ConversationStore["acceptTurn"]>;
    const validatedIntent=intent;
    let rolePin:RolePin|undefined;
    releaseSubmission=submissions.start(conv.id,requestedBranch,validatedIntent.clientSendId,controller);
    let prepared:Awaited<ReturnType<typeof prepareEditFiles>>|undefined;
    let disclosure:import("./branchTypes").ChatAttachmentView|undefined;
    let renewed=false;
    if(files!==undefined||validatedIntent.forkAt){
      if(!req.turn?.clientSendId||broadcast)throw Error("Attach documents to an explicit Chat turn.");
      const previous=history.findSubmission(conv.id,validatedIntent.clientSendId),originalText=user.content??"";
      if(previous){
        if(files){prepared=editedFiles.replay(previous.runId,files,originalText);user.content=originalText+prepared.suffix;}
        else{
          const prior=editedFiles.replayRenewed(previous.runId,originalText);
          if(prior){user.content=prior.content;prepared=prior.receipt;}
        }
      }else{
        const snapshot=history.snapshot(conv.id,requestedBranch);
        if(snapshot.revision!==validatedIntent.expectedRevision)throw Error("The branch changed before reading the attachment.");
        const index=validatedIntent.forkAt?snapshot.messages.findIndex(m=>m.id===validatedIntent.forkAt&&m.message.role==="user"):snapshot.messages.length;
        if(index<0)throw Error("Choose the original user message from this branch.");
        rolePin=roles.forSession(conv.id,route,requestedBranch);
        const target=snapshot.messages[index];
        if(rolePin&&(files||target?.attachments||target?.message.content?.includes(" extracted characters; the full file is available through the document tool)")))assertRoleData(rolePin,["source-excerpts"]);
        if(validatedIntent.useOriginalAttachment && (files||!target||originalText!==target.message.content))throw Error("Select the saved review to retry with its original attachment.");
        const prior=(!files&&target)?(validatedIntent.useOriginalAttachment?
          await editedFiles.recoverOriginal(conv.id,requestedBranch,target,controller.signal):
          await editedFiles.original(conv.id,requestedBranch,target,originalText,controller.signal)):undefined;
        renewed=!!prior;
        const input=files??(prior&&"input" in prior?prior.input:undefined);
        if(input||prior){
          send({type:"status",message:"Reading the selected documents..."});
          const prompt=prior?.prompt??originalText;
          const prefix=snapshot.messages.slice(0,index).map(m=>m.message);
          // A new edited branch starts with its own grants, memory and recap.
          const branchId=validatedIntent.forkAt?randomUUID():requestedBranch;
          const budget=mgr.attachmentBudget({...req,branchId,turn:undefined,messages:[...prefix,{...user,content:prompt}]},rolePin);
          if(input){
            prepared=await prepareEditFiles(input,validatedIntent,controller.signal,budget);
            if(prior&&"live" in prior)prior.live();
            user.content=prompt+prepared.suffix;
            if(prepared.sections)disclosure={prompt,files:prepared.sections};
          }else if(prior&&"suffix" in prior){
            const saved=admitSavedEvidence(prior.suffix,prior.sections,budget);
            user.content=prompt+saved.suffix;disclosure={prompt,files:saved.sections};
          }
        }
        controller.signal.throwIfAborted();
        if(!isDeepStrictEqual(mgr.chatRoute(conv.id,requestedBranch),route))throw Error("The branch model changed while reading the attachment.");
      }
    }
    db.transaction(()=>{
      accepted=history.acceptTurn(conv.id,validatedIntent,user);
      editedFiles.record(accepted,prepared,!validatedIntent.forkAt);
      if(!accepted.duplicate&&disclosure)editedFiles.recordQuestion(accepted.runId,disclosure.prompt,disclosure.files,submitted.content??"",renewed);
      if(accepted.duplicate)return;
      rolePin=roles.forSession(conv.id,route,requestedBranch);
      if(rolePin){
        assertRoleData(rolePin,roleChatData(history.load(conv.id,accepted.branchId)));
        if(prepared)assertRoleData(rolePin,["source-excerpts"]);
        if(accepted.branchId!==requestedBranch)roles.bindSession(conv.id,rolePin,accepted.branchId);
        roles.recordRun(conv.id,accepted.branchId,accepted.runId,rolePin);
      }
      if(accepted.branchId!==requestedBranch)chatRoutes.assign(conv.id,accepted.branchId,route);
      chatRoutes.bindRun(conv.id,accepted.branchId,accepted.runId,route);
    });
    if(prepared){
      try{editedFiles.publish(accepted.runId);}
      catch(error){
        if(!accepted.duplicate){history.finishRun(conv.id,accepted.branchId,accepted.runId,"failed");await db.flush();}
        throw error;
      }
    }
    if (accepted.duplicate) {
      await db.flush();
      send({type:"synced",branchId:accepted.branchId});
      return;
    }
    activeSessions.set(streamId, conv.id);
    let observedText:string[]=[];
    let observedBytes=0;
    try {
      const owner={session:conv.id,branch:accepted.branchId,run:accepted.runId,controller};
      const chatWait=broadcast?undefined:mgr.chatWait(route.connectionId,route.modelId,rolePin);
      const final=await runOwned(owner,"chat",mgr.capacityEndpoint(route.connectionId),
        ()=>send({type:"turnAccepted",branchId:accepted.branchId,runId:accepted.runId}), async control=>{
        const request: ChatRequest = {connectionId:route.connectionId, modelId:route.modelId, conversationId:conv.id,chatRunId:accepted.runId,chatBroadcast:broadcast,
          branchId:accepted.branchId, messages:history.load(conv.id,accepted.branchId), tools:req.tools, toolNames:req.toolNames,
          params:req.params, skillIds:req.skillIds, signal:control.signal,control};
        return mgr.streamChat(request,event=>{
          control.assertLive();
          if(event.type==="token"&&!broadcast&&observedBytes<1024*1024){
            const available=1024*1024-observedBytes;
            const chunk=Buffer.byteLength(event.text)<=available?event.text:Buffer.from(event.text).subarray(0,available).toString("utf8").replace(/\uFFFD$/,"");
            observedText.push(chunk);
            observedBytes+=Buffer.byteLength(chunk);
          }
          send(event);
        },message=>{
          control.assertLive();
          history.appendForRun(conv.id,accepted.branchId,accepted.runId,message);
          observedText=[];observedBytes=0;
        },rolePin);
      },undefined,chatWait);
      send({type:"done",message:final});
    } catch(error){
      if(observedText.length){
        const reason=error instanceof Error&&/timed out/i.test(error.message)?"timeout":controller.signal.aborted?"stopped":"interrupted";
        history.savePartial(conv.id,accepted.branchId,accepted.runId,observedText.join(""),reason);
        await db.flush();
      }
      throw error;
    } finally { activeSessions.delete(streamId); }
  } catch (err: any) {
    send({ type: "error", message: err?.message ?? String(err) });
  } finally {
    releaseSubmission?.();
    streams.delete(streamId);
  }
}

async function renderPdf(text:string,signal?:AbortSignal):Promise<Buffer> {
  signal?.throwIfAborted();
  const window=new BrowserWindow({show:false,webPreferences:{sandbox:true,contextIsolation:true,nodeIntegration:false}});
  const close=()=>{if(!window.isDestroyed())window.destroy();};
  signal?.addEventListener("abort",close,{once:true});
  try{
    const load=new Function('specifier','return import(specifier)') as (specifier:string)=>Promise<any>;
    const [{default:Markdown},{default:gfm}]=await Promise.all([load('react-markdown'),load('remark-gfm')]);
    const content=renderToStaticMarkup(createElement(Markdown,{remarkPlugins:[gfm],skipHtml:true,components:{img:()=>null},children:text}));
    const html='<!doctype html><meta charset="utf-8"><meta http-equiv="Content-Security-Policy" content="default-src \'none\'; style-src \'unsafe-inline\'"><style>@page{size:Letter;margin:20mm}body{font:11pt system-ui;line-height:1.55;color:#171717;overflow-wrap:anywhere}h1{font-size:22pt;line-height:1.2;margin:0 0 16pt}h2{font-size:16pt}h1,h2,h3{break-after:avoid}pre{white-space:pre-wrap;font:9pt/1.5 monospace;background:#f4f4f4;padding:10pt}table{border-collapse:collapse;width:100%;font-size:10pt}td,th{border:1px solid #ccc;padding:6pt;text-align:left}th{background:#f4f4f4}blockquote{border-left:2pt solid #bbb;margin-left:0;padding-left:12pt;color:#555}a{color:#315777}</style><body>'+content+'</body>';

    signal?.throwIfAborted();
    await window.loadURL('data:text/html;charset=utf-8,'+encodeURIComponent(html));
    signal?.throwIfAborted();
    const bytes=await window.webContents.printToPDF({printBackground:true,preferCSSPageSize:true});
    signal?.throwIfAborted();
    return bytes;
  }finally{signal?.removeEventListener("abort",close);close();}
}

/* --------------------------- lifecycle ------------------------------- */

/**
 * Phase 0: on Apple Silicon macOS, best-effort auto-offer the local oMLX
 * connection so the user needn't hand-type host:port. If oMLX isn't running,
 * connect() fails silently and the "+ add" form (with the oMLX placeholder)
 * still lets them add it manually.
 */
async function maybeOfferOmx(mgr: ConnectionManager): Promise<void> {
  if (process.platform !== "darwin") return;
  let info: MachineInfo;
  try {
    info = machine;
  } catch {
    return;
  }
  if (!info.omlxAvailable || !info.omlxEndpoint) return;
  try {
    await mgr.connect({ id: "omlx_local", name: "oMLX local", url: info.omlxEndpoint });
  } catch {
    /* oMLX not running yet — the user can add it manually */
  }
}

app.whenReady().then(async () => {
  machine = await probeMachineInfo();
  configPath = process.env.BROWSER_CHAT_MCP_CONFIG ?? join(app.getPath("userData"),"mcp.config.json");
  db = await new AppDb(join(app.getPath("userData"),"browser-chat.sqlite"), {mcpConfigPath:configPath}).open();
  ledger = new RunLedger(db);
  await ledger.recover();
  history = new ConversationStore(db);
  chatRoutes=new ChatBranchRoutes(db);
  panes=new ChatPanes(db,history);
  work=new WorkStore(db,app.getPath("userData"),history);
  answers=new WorkAnswerStore(db,work);
  checkpoints=new WorkCheckpointStore(db,work,answers,ledger);
  await checkpoints.recoverLocalArtifacts();
  preparations=new WorkPreparationStore(db,work);
  await preparations.recover();
  preparationQueue=new WorkPreparationQueue(preparations,work,notifyWorkChange);
  settings = new SettingsStore(db);
  const encrypted=safeStorage.isEncryptionAvailable() && (process.platform!=='linux'||safeStorage.getSelectedStorageBackend()!=='basic_text');
  secrets=new SecretStore(db,encrypted?{encrypt:value=>safeStorage.encryptString(value),decrypt:value=>safeStorage.decryptString(value)}:undefined);
  library=new SkillLibrary(db);
  const scratch = new ScratchPad(app.getPath("userData"));

  // Tools the model can call: internal tools plus whatever local MCP
  // servers are enabled in mcp.config.json (failed servers are skipped).
  const searchCredential = process.env.TAVILY_API_KEY;
  const searchGeneration = searchAccountGeneration(searchCredential);
  registry = new ToolsRegistry();
  for (const tool of [...buildInternalTools({ scratch,registry,searchCredential:()=>searchCredential }),...skillTools(scratch,renderPdf)]) registry.register(tool);
  registry.register(library.referenceTool());
  registry.register({name:"machine_info",description:"Read the host computer's detected memory, chip and local-server capabilities.",parameters:{type:"object",properties:{}},handler:async()=>JSON.stringify(machine)});

  if (!existsSync(configPath)) {
    const template = join(app.getAppPath(),"mcp.config.json");
    if (existsSync(template)) copyFileSync(template,configPath);
    else writeFileSync(configPath,'{"servers":{}}');
  }
  mcp = new McpManager(configPath,{secrets,onAccountChange:invalidateConnectorGrants,openExternal:url=>shell.openExternal(url),runner:localRunner(app.getPath("userData"))});
  mcp.loadConfig();

  const maxIterations = mcp.getConfig()?.max_tool_calls ?? 6;
  access = new ChatAccessStore(db);
  context = new ContextStore(db, (id, branch) => ({
    messages: history.load(id, branch),
    scope: JSON.stringify([
      access.getToolGrants(id, branch),
      access.getDestinations(id, branch),
      roles.get("compaction").version,
    ]),
    sources: scratch.list(access.files(id, branch)).map(({name, revision}) => [name, revision ?? null]),
  }));
  policy = new ChatPolicy(access, {
    servers: () => mcp!.list(),
    schema: name => registry.specs([name])[0],
    generation: name => db.get<{value:string}>("SELECT value FROM meta WHERE key = ?", ["connectorGeneration:" + name])?.value ?? "legacy",
    nativeSearchGeneration: () => searchGeneration,
    enabledSkills: request => library.select(request).map(skill => skill.id),
    conversationExists: id => !!history.get(id),
    scratchPath: name => resolve(app.getPath("userData"), "scratch", name),
  });
  const mgr = new ConnectionManager({ maxIterations, registry, db, settings, machine, secrets, library, context,
    authority: request => policy.authority(request) });
  roles=new ModelRoles(db,(connectionId,modelId)=>mgr.workRoute(connectionId,modelId));
  comparisons=new RoleComparisons(db,panes);
  await comparisons.recover();
  registerIpc(mgr, scratch);
  await db.flush();
  if ((await mgr.listConnections()).length === 0) await maybeOfferOmx(mgr);
  createWindow();
  preparationQueue.wake();
  startupMcp=mcp.connectAll(msg=>console.log(`[mcp] ${msg}`)).then(tools=>{for(const tool of tools)registry.register(tool);}).catch(err=>console.error("Tool startup:",err.message));

  app.on("activate", () => {
    if (BrowserWindow.getAllWindows().length === 0) createWindow();
  });
}).catch(async error=>{
  if (error instanceof ProfileRecoveryError) {
    const choice=await dialog.showMessageBox({type:"warning",title:"Recover Browser Chat data",message:error.message,
      detail:[error.profilePath,error.backupPath].filter(Boolean).join("\n"),
      buttons:["Export recovery copy","Quit"],defaultId:1,cancelId:1});
    if(choice.response===0){
      const chosen=await dialog.showOpenDialog({title:"Choose where to save the recovery copy",properties:["openDirectory","createDirectory"]});
      if(!chosen.canceled&&chosen.filePaths[0]){
        const destination=join(chosen.filePaths[0],"Browser Chat recovery "+randomUUID());
        try{
          error.exportTo(destination);
          await dialog.showMessageBox({type:"info",message:"Recovery copy saved",detail:destination});
        }catch(problem){dialog.showErrorBox("Recovery export failed",String(problem));}
      }
    }
  }else dialog.showErrorBox("Browser Chat could not start",String(error?.message??error));
  app.quit();
});

app.on("window-all-closed", () => {
  if (process.platform !== "darwin") app.quit();
});

let shutdownComplete = false;
app.on("before-quit", (event) => {
  if(shutdownComplete)return;
  event.preventDefault();
  if(closing)return;
  closing=true;
  void (async()=>{
    try {
      if(mainWindow)await flushWindowDrafts(mainWindow);
      await stopAll();
      await mcp?.close();
      await Promise.allSettled([...draining]);
      await db?.close();
      shutdownComplete=true;
      app.quit();
    } catch(error) {
      closing=false;
      if(mainWindow&&!mainWindow.isDestroyed())mainWindow.setEnabled(true);
      dialog.showErrorBox("Could not save Browser Chat before quitting",String(error));
      if(db?.isOpen && !mainWindow)createWindow();
    }
  })();
});
