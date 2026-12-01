/**
 * Preload bridge: exposes a minimal, typed IPC API to the renderer.
 *
 * The renderer never touches Node, the filesystem, ports, or secrets. It
 * calls the bridge and subscribes to streamed events.
 *
 * Request/response channels -> ipcRenderer.invoke.
 * Streaming channels -> webContents.send on `stream:<id>`.
 */

import { contextBridge, ipcRenderer } from "electron";
import type {
  BrowserChatBridge,
  ChatEvent,
  ChatMessage,
  ChatRequest,
  Connection,
  ConnectionStatus,
  Conversation,
  FileMeta,
  MachineInfo,
  ModelInfo,
} from "./ipc";

function genId(): string {
  return crypto.randomUUID().replace(/-/g,"");
}

let flushChatDrafts:(()=>Promise<void>)|undefined;
ipcRenderer.on("flush-chat-drafts",event=>{
  const [port]=event.ports;
  if(!port)return;
  void Promise.resolve().then(()=>flushChatDrafts?.()).then(
    ()=>port.postMessage(null),
    (error:unknown)=>port.postMessage(String(error)),
  ).finally(()=>port.close());
});

async function receiveStream(open:(id:string)=>Promise<void>, onEvent:(event:ChatEvent)=>void):Promise<void> {
  // contextBridge cannot clone an AsyncGenerator. Functions and Promises are supported.
  const streamId = `stream_${genId()}`;
  let handler: (_e: unknown, event: ChatEvent) => void;
  try {
    await new Promise<void>((resolve,reject)=>{
      handler = (_e,event)=>{
        onEvent(event);
        if (event.type === "done" || event.type === "error" || event.type === "synced") resolve();
      };
      ipcRenderer.on(`stream:${streamId}`,handler);
      void open(streamId).catch(reject);
    });
  } finally {
    if(handler!)ipcRenderer.removeListener(`stream:${streamId}`,handler);
    await ipcRenderer.invoke("closeStream",streamId).catch(()=>{});
  }
}

const streamChat=(req:ChatRequest,onEvent:(event:ChatEvent)=>void,editFiles?:import("./chatPaneTypes").ChatEditFiles)=>
  receiveStream(id=>ipcRenderer.invoke("openStream",id,req,editFiles),onEvent);
const bridge: BrowserChatBridge = {
  listModelRoles:()=>ipcRenderer.invoke("listModelRoles"),
  getModelRole:role=>ipcRenderer.invoke("getModelRole",role),
  previewModelRole:(...args)=>ipcRenderer.invoke("previewModelRole",...args),
  saveModelRole:update=>ipcRenderer.invoke("saveModelRole",update),
  getRoleReview:(...args)=>ipcRenderer.invoke("getRoleReview",...args),
  requestRoleReview:input=>ipcRenderer.invoke("requestRoleReview",input),
  getBroadcastComparison:(...args)=>ipcRenderer.invoke("getBroadcastComparison",...args),
  recordBroadcastConflict:input=>ipcRenderer.invoke("recordBroadcastConflict",input),
  recordReviewConflict:input=>ipcRenderer.invoke("recordReviewConflict",input),
  getChatPaneLayout: (...args) => ipcRenderer.invoke("getChatPaneLayout",...args),
  getChatPane: (...args) => ipcRenderer.invoke("getChatPane",...args),
  getChatPaneRevision: (...args) => ipcRenderer.invoke("getChatPaneRevision",...args),
  openChatDraft: (...args) => ipcRenderer.invoke("openChatDraft",...args),
  openChatPane: (...args) => ipcRenderer.invoke("openChatPane",...args),
  bindChatPane: (...args) => ipcRenderer.invoke("bindChatPane",...args),
  saveChatPane: (...args) => ipcRenderer.invoke("saveChatPane",...args),
  onFlushChatDrafts: handler => {
    flushChatDrafts=handler;
    return ()=>{if(flushChatDrafts===handler)flushChatDrafts=undefined;};
  },
  selectChatPane: (...args) => ipcRenderer.invoke("selectChatPane",...args),
  splitChatPane: (...args) => ipcRenderer.invoke("splitChatPane",...args),
  closeChatPane: (...args) => ipcRenderer.invoke("closeChatPane",...args),
  searchChatHistory: (...args) => ipcRenderer.invoke("searchChatHistory",...args),
  forkChatBranch: (...args) => ipcRenderer.invoke("forkChatBranch",...args),
  reviewChatRoute: (...args) => ipcRenderer.invoke("reviewChatRoute",...args),
  setChatBranchRoute: (...args) => ipcRenderer.invoke("setChatBranchRoute",...args),
  createChatBroadcast: (...args) => ipcRenderer.invoke("createChatBroadcast",...args),
  getChatBroadcast: (...args) => ipcRenderer.invoke("getChatBroadcast",...args),
  selectChatWorkSource: (...args) => ipcRenderer.invoke("selectChatWorkSource",...args),
  streamChatBroadcast:(group,pane,emit)=>receiveStream(id=>ipcRenderer.invoke("openBroadcastStream",id,group,pane),emit),
  chooseWorkSource: () => ipcRenderer.invoke("chooseWorkSource"),
  chooseWorkFolder: () => ipcRenderer.invoke("chooseWorkFolder"),
  discardWorkSelection: () => ipcRenderer.invoke("discardWorkSelection"),
  previewWorkRoute: (connectionId,modelId) => ipcRenderer.invoke("previewWorkRoute",connectionId,modelId),
  createWorkTask: input => ipcRenderer.invoke("createWorkTask",input),
  setWorkTaskRoute: input => ipcRenderer.invoke("setWorkTaskRoute",input),
  listWorkTasks: () => ipcRenderer.invoke("listWorkTasks"),
  getWorkTask: id => ipcRenderer.invoke("getWorkTask",id),
  getWorkPreparation: id => ipcRenderer.invoke("getWorkPreparation",id),
    getWorkPreparationVersions: () => ipcRenderer.invoke("getWorkPreparationVersions"),
    getWorkPreparationPolicy: id => ipcRenderer.invoke("getWorkPreparationPolicy",id),
    configureWorkPreparation: input => ipcRenderer.invoke("configureWorkPreparation",input),
    prepareWorkSource: input => ipcRenderer.invoke("prepareWorkSource",input),
    askModelToPrepare: input => ipcRenderer.invoke("askModelToPrepare",input),
    getWorkPreparationProposalActivity: id => ipcRenderer.invoke("getWorkPreparationProposalActivity",id),
  replaceWorkSource: input => ipcRenderer.invoke("replaceWorkSource",input),
  getWorkAnswerState: (id,offset) => ipcRenderer.invoke("getWorkAnswerState",id,offset),
    getWorkCheckpoint: id => ipcRenderer.invoke("getWorkCheckpoint",id),
    annotateWorkCheckpoint: input => ipcRenderer.invoke("annotateWorkCheckpoint",input),
    previewWorkContinuation: input => ipcRenderer.invoke("previewWorkContinuation",input),
    discardWorkHandoff: id => ipcRenderer.invoke("discardWorkHandoff",id),
    continueWork: input => ipcRenderer.invoke("continueWork",input),
  getWorkAnswerVersion: (id,version) => ipcRenderer.invoke("getWorkAnswerVersion",id,version),
  askWorkQuestion: input => ipcRenderer.invoke("askWorkQuestion",input),
  cancelWorkAnswer: (id,run) => ipcRenderer.invoke("cancelWorkAnswer",id,run),
  reconcileWorkAnswerEffect: (id,run,effect,outcome) => ipcRenderer.invoke("reconcileWorkAnswerEffect",id,run,effect,outcome),
  checkWorkAnswer: (id,version,intent) => ipcRenderer.invoke("checkWorkAnswer",id,version,intent),
  getWorkCitation: (id,version,locator) => ipcRenderer.invoke("getWorkCitation",id,version,locator),
  saveWorkMarkdown: (id,version) => ipcRenderer.invoke("saveWorkMarkdown",id,version),
  revokeWorkCitationAccess: (id,version) => ipcRenderer.invoke("revokeWorkCitationAccess",id,version),
  cancelWorkPreparation: id => ipcRenderer.invoke("cancelWorkPreparation",id),
  disableWorkBinding: id => ipcRenderer.invoke("disableWorkBinding",id),
  revokeWorkPreparation: id => ipcRenderer.invoke("revokeWorkPreparation",id),
  onWorkPreparationChanged: listener => {
    const changed = (_event: Electron.IpcRendererEvent, id?:string) => listener(id);
    ipcRenderer.on("workPreparationChanged",changed);
    return () => { ipcRenderer.removeListener("workPreparationChanged",changed); };
  },
  getChatAccess: (...args) => ipcRenderer.invoke("getChatAccess",...args),
  setChatAccess: (...args) => ipcRenderer.invoke("setChatAccess",...args),
  listConnections: () => ipcRenderer.invoke("listConnections"),
  connect: (c) => ipcRenderer.invoke("connect", c),
  removeConnection: (id) => ipcRenderer.invoke("removeConnection", id),

  listModels: (connectionId) => ipcRenderer.invoke("listModels", connectionId),

  listConversations: (connectionId?) => ipcRenderer.invoke("listConversations", connectionId),
  createConversation: (connectionId, modelId) =>
    ipcRenderer.invoke("createConversation", connectionId, modelId),
  loadConversation: (conversationId) => ipcRenderer.invoke("loadConversation", conversationId),
  loadBranch: (id, branchId) => ipcRenderer.invoke("loadBranch", id, branchId),
  assignLegacyFile: (...args) => ipcRenderer.invoke("assignLegacyFile",...args),
  findSubmission: (id,clientSendId) => ipcRenderer.invoke("findSubmission",id,clientSendId),
  deleteConversation: (conversationId) => ipcRenderer.invoke("deleteConversation", conversationId),

  streamChat,
  stopChat: () => ipcRenderer.invoke("stopChat"),
  stopPendingChat:(...args)=>ipcRenderer.invoke("stopPendingChat",...args),
  stopRun: (id,branch,run) => ipcRenderer.invoke("stopRun",id,branch,run),
  stopAllRuns: () => ipcRenderer.invoke("stopAllRuns"),
  runActivity: (id,branch) => ipcRenderer.invoke("runActivity",id,branch),
  reconcileEffect: (id,branch,run,key,outcome) => ipcRenderer.invoke("reconcileEffect",id,branch,run,key,outcome),
  parseFile: (...args) => ipcRenderer.invoke("parseFile",...args),

  listFiles: (...args) => ipcRenderer.invoke("listFiles",...args),
  uploadFile: (...args) => ipcRenderer.invoke("uploadFile",...args),
  downloadFile: (...args) => ipcRenderer.invoke("downloadFile",...args),
  deleteFile: (...args) => ipcRenderer.invoke("deleteFile",...args),

  machineInfo: () => ipcRenderer.invoke("machineInfo"),
  getSettings: () => ipcRenderer.invoke("getSettings"),
  rollbackAvailability: () => ipcRenderer.invoke("rollbackAvailability"),
  exportRollback: () => ipcRenderer.invoke("exportRollback"),
  optimizeSettings: (id,model) => ipcRenderer.invoke("optimizeSettings",id,model),
  saveSettings: value => ipcRenderer.invoke("saveSettings",value),
  updateSettings: update => ipcRenderer.invoke("updateSettings",update),
  listFacts: (...args) => ipcRenderer.invoke("listFacts",...args),
  saveFact: (...args) => ipcRenderer.invoke("saveFact",...args),
  deleteFact: (...args) => ipcRenderer.invoke("deleteFact",...args),
  moveFact: (...args) => ipcRenderer.invoke("moveFact",...args),
  openConfig: () => ipcRenderer.invoke("openConfig"),
  exportConversation: (id, branchId) => ipcRenderer.invoke("exportConversation",id,branchId),
  renameConversation: (...args: any[]) => ipcRenderer.invoke("renameConversation",...args),
  contextPreview: (...args: any[]) => ipcRenderer.invoke("contextPreview",...args),
  compactConversation: (...args: any[]) => ipcRenderer.invoke("compactConversation",...args),
  clearCompaction: (...args: any[]) => ipcRenderer.invoke("clearCompaction",...args),
  previewSkillUrl: (url:string) => ipcRenderer.invoke("previewSkillUrl",url),
  listSkills: (...args: any[]) => ipcRenderer.invoke("listSkills",...args),
  previewSkill: (...args: any[]) => ipcRenderer.invoke("previewSkill",...args),
  chooseSkillImport: (...args: any[]) => ipcRenderer.invoke("chooseSkillImport",...args),
  addSkill: (...args: any[]) => ipcRenderer.invoke("addSkill",...args),
  toggleSkill: (...args: any[]) => ipcRenderer.invoke("toggleSkill",...args),
  removeSkill: (...args: any[]) => ipcRenderer.invoke("removeSkill",...args),
  cancelMcpConnection: () => ipcRenderer.invoke("cancelMcpConnection"),
  listMcpServers: (...args: any[]) => ipcRenderer.invoke("listMcpServers",...args),
  saveMcpServer: (...args: any[]) => ipcRenderer.invoke("saveMcpServer",...args),
  toggleMcpServer: (...args: any[]) => ipcRenderer.invoke("toggleMcpServer",...args),
  removeMcpServer: (...args: any[]) => ipcRenderer.invoke("removeMcpServer",...args),
  reconnectMcpServer: (...args: any[]) => ipcRenderer.invoke("reconnectMcpServer",...args),
  chooseFolder: (...args: any[]) => ipcRenderer.invoke("chooseFolder",...args),
  openScratchFile: (...args) => ipcRenderer.invoke("openScratchFile",...args),
  saveScratchFile: (...args) => ipcRenderer.invoke("saveScratchFile",...args),
  openLink: url=>ipcRenderer.invoke("openLink",url),
  copyText: text=>ipcRenderer.invoke("copyText",text),
  credentialStorage: (...args: any[]) => ipcRenderer.invoke("credentialStorage",...args),
};

contextBridge.exposeInMainWorld("browserChat", bridge);
