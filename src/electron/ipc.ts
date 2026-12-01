import type { ContextInfo,Skill,SkillDraft,McpServerInput,McpServerView,CompactResult } from "./features";
/**
 * Shared IPC contract between the Electron main process and the React renderer.
 *
 * The renderer is presentation-only: it never touches Node, the filesystem,
 * ports, or secrets directly. It calls the typed bridge exposed by the preload
 * (see preload.ts) and subscribes to streamed events.
 */

/* ----------------------------- Domain types ----------------------------- */

/** A configured connection to a model server. */
export interface Connection {
  id: string;
  name: string;
  /** e.g. "http://localhost:8000/v1" (base path already includes /v1). */
  url: string;
  /** Auth scheme the backend spoke when we first connected. */
  protocol: "openai" | "anthropic" | "ollama";
  /** Bearer token, if any (stored server-side; never sent to the renderer). */
  auth?: string;
  /** Models learned from this connection. */
  models: ModelInfo[];
  createdAt: string;
  health?: "saved" | "connected" | "unavailable";
  authConfigured?: boolean;
  needsCredential?: boolean;
  credentialsSaved?: boolean;
}

export interface ModelConnectionInput { id?:string; name:string; url:string; auth?:string }

export interface ModelInfo {
  id: string;
  name?: string;
  /** Context window reported by the backend, in tokens (may be unknown). */
  contextWindow?: number;
  /** Last context length observed for this provider instance. */
  loadedContextWindow?: number;
  providerFamily?:"strata";
  /** Output limit reported by the backend, when available. */
  maxOutputTokens?: number;
  /** Whether the backend signals vision / OCR support. */
  vision?: boolean;
  /** Whether the backend signals a native OCR model. */
  ocr?: boolean;
}

/** A single chat message in a conversation. */
export interface ChatMessage {
  role: "user" | "assistant" | "system" | "tool";
  /** Plain text content (already extracted from files, etc.). */
  content?: string;
  /** The provider acknowledged an incomplete reply at the output limit. */
  finishReason?: "length";
  /** Image attachments as {type:"image", data: base64, mimeType}. */
  images?: ImagePart[];
  /** Tool calls emitted by an assistant turn (backend-normalized). */
  toolCalls?: ToolCallPart[];
  /** Results of tool calls (role "tool"). */
  toolResult?: string;
  /** For role "tool": the tool_use id this result answers. */
  toolCallId?: string;
}

export interface ImagePart {
  type: "image";
  /** base64-encoded image bytes. */
  data: string;
  mimeType: string;
}

export interface ToolCallPart {
  id?: string;
  name: string;
  /** Raw arguments as the backend delivered them (string or object). */
  arguments: string | Record<string, unknown>;
}

export type Conversation = {
  id: string;
  connectionId: string;
  modelId: string;
  title: string;
  createdAt: string;
  updatedAt: string;
};

export interface FileMeta {
  name: string;
  size: number;
  type: string;
  mtime: string;
  /** Host file identity and change stamp. Older saved output cards may lack this field. */
  revision?:string;
  /** Path under the scratch pad (server-side; safe to expose to UI). */
  path: string;
}

/* --------------------------- Connection state --------------------------- */

export type ConnectionStatus =
  | { status: "disconnected" }
  | { status: "connecting"; url: string }
  | { status: "connected"; connection: Connection }
  | { status: "error"; message: string };

/* --------------------------- Chat stream events ------------------------- */

export type ChatEvent =
  | { type: "turnAccepted"; branchId: string; runId: string }
  | { type: "synced"; branchId: string }
  | { type: "status"; message: string }
  | { type: "context"; info: ContextInfo }
  | { type: "skills"; skills: {id:string;name:string}[] }
  | { type: "token"; text: string }
  | { type: "tool_call"; call: ToolCallPart }
  | { type: "tool_result"; result: string; toolCallId?: string }
  | { type: "done"; message: ChatMessage }
  | { type: "error"; message: string };

/* ----------------------------- IPC surface ------------------------------ */

/**
 * The typed bridge the renderer calls. Implemented by the preload via
 * contextBridge; declared here so both sides share one contract.
 */
export interface ChatAccessView {
  operations: { key: string; name: string; label: string; destination: string; description: string; allowed: boolean; unavailableReason?: string }[];
  destinations: string[];
  files: string[];
}

export interface WorkHandoffSelection {
  taskId:string;
  checkpointId:string;
  connectionId:string;
  modelId:string;
  question:string;
}
export interface WorkHandoffPreview {
  previewId:string;
  checkpointId:string;
  route:import("./workTypes").WorkRoute;
}

export type WorkPreparationChange=import("./preparationPolicyTypes").PreparationConfigureInput;
import type {ChatPaneBridge} from "./chatPaneBridge";
import type {ModelRoleBridge} from "./modelRoleBridge";
import type {RoleComparisonBridge} from "./roleComparisonTypes";
export interface BrowserChatBridge extends ChatPaneBridge, ModelRoleBridge, RoleComparisonBridge {
  getWorkPreparationVersions():Promise<import("./preparationPolicyTypes").PreparationPolicyView["versions"]>;
  getWorkPreparationPolicy(taskId:string):Promise<import("./preparationPolicyTypes").PreparationPolicyView>;
  configureWorkPreparation(input:WorkPreparationChange):Promise<import("./preparationPolicyTypes").PreparationPolicyView>;
  prepareWorkSource(input:import("./preparationPolicyTypes").PreparationRequest):Promise<import("./preparationPolicyTypes").PreparationAdmission>;
  askModelToPrepare(input:import("./preparationPolicyTypes").PreparationRequest & {routeGeneration:string}):Promise<import("./preparationPolicyTypes").PreparationAdmission|{status:"declined"|"recorded";reason:string}>;
  getWorkPreparationProposalActivity(taskId:string):Promise<import("./runTypes").RunActivity[]>;
  getWorkCheckpoint(taskId:string):Promise<import("./workCheckpointTypes").WorkCheckpointView|undefined>;
  annotateWorkCheckpoint(input:import("./workCheckpointTypes").WorkCheckpointAnnotation):Promise<import("./workCheckpointTypes").WorkCheckpointView>;
  previewWorkContinuation(input:WorkHandoffSelection):Promise<WorkHandoffPreview>;
  discardWorkHandoff(previewId:string):Promise<void>;
  continueWork(input:import("./workCheckpointTypes").WorkContinueInput & {previewId:string}):Promise<import("./workAnswerTypes").WorkAnswerVersionView|undefined>;
  chooseWorkSource():Promise<import("./workTypes").WorkSelectionView|null>;
  chooseWorkFolder():Promise<import("./workTypes").WorkSelectionView|null>;
  discardWorkSelection():Promise<void>;
  previewWorkRoute(connectionId:string,modelId:string):Promise<import("./workTypes").WorkRoute>;
  createWorkTask(input:import("./workTypes").WorkCreateInput):Promise<import("./workTypes").WorkTaskView>;
  setWorkTaskRoute(input:{taskId:string;route:import("./workTypes").WorkRoute}):Promise<import("./workTypes").WorkTaskView>;
  listWorkTasks():Promise<import("./workTypes").WorkTaskView[]>;
  getWorkTask(id:string):Promise<import("./workTypes").WorkTaskView|undefined>;
  getWorkPreparation(taskId:string):Promise<import("./workTypes").WorkPreparationView|undefined>;
  cancelWorkPreparation(taskId:string):Promise<void>;
  disableWorkBinding(taskId:string):Promise<void>;
  revokeWorkPreparation(taskId:string):Promise<void>;
  onWorkPreparationChanged(listener:(taskId?:string)=>void):()=>void;
  replaceWorkSource(input:import("./workAnswerTypes").WorkReplaceInput):Promise<import("./workTypes").WorkTaskView>;
  getWorkAnswerState(taskId:string,offset?:number):Promise<import("./workAnswerTypes").WorkAnswerState & {activity:import("./runTypes").RunActivity[]}>;
  getWorkAnswerVersion(taskId:string,versionId:string):Promise<import("./workAnswerTypes").WorkAnswerVersionView>;
  askWorkQuestion(input:import("./workAnswerTypes").WorkAskInput):Promise<import("./workAnswerTypes").WorkAnswerVersionView|undefined>;
  cancelWorkAnswer(taskId:string,runId:string):Promise<void>;
  reconcileWorkAnswerEffect(taskId:string,runId:string,effect:string,outcome:"confirmed"|"no-effect"):Promise<void>;
  checkWorkAnswer(taskId:string,versionId:string,clientIntentId:string):Promise<import("./workAnswerTypes").WorkAnswerVersionView>;
  getWorkCitation(taskId:string,versionId:string,locator:string):Promise<import("./answerTypes").WorkCitationEvidence>;
  saveWorkMarkdown(taskId:string,versionId:string):Promise<string|null>;
  revokeWorkCitationAccess(taskId:string,versionId:string):Promise<void>;
  getChatAccess(conversationId: string,branchId?:string): Promise<ChatAccessView>;
  setChatAccess(conversationId: string, operations: string[], destinations: string[],branchId?:string): Promise<void>;
  /* --- Connections --- */
  listConnections(): Promise<Connection[]>;
  connect(connection: ModelConnectionInput): Promise<ConnectionStatus>;
  removeConnection(id: string): Promise<void>;
  /* --- Models --- */
  listModels(connectionId: string): Promise<ModelInfo[]>;
  /* --- Chat --- */
  listConversations(connectionId?: string): Promise<Conversation[]>;
  createConversation(connectionId: string, modelId: string): Promise<Conversation>;
  loadConversation(conversationId: string): Promise<ChatMessage[]>;
  loadBranch(conversationId: string, branchId?: string): Promise<import("./branchTypes").BranchSnapshot>;
  assignLegacyFile(name:string,conversationId:string,branchId?:string):Promise<void>;
  findSubmission(conversationId:string,clientSendId:string):Promise<{branchId:string;runId:string}|undefined>;
  deleteConversation(conversationId: string): Promise<void>;
  /** Stream a chat turn through a sandbox-compatible callback. */
  streamChat(req: RendererChatRequest, onEvent: (event: ChatEvent) => void, editFiles?:import("./chatPaneTypes").ChatEditFiles): Promise<void>;
  stopPendingChat(sessionId:string,branchId:string,clientSendId:string):Promise<void>;
  stopChat(): Promise<void>;
  stopRun(conversationId:string,branchId:string,runId:string):Promise<void>;
  stopAllRuns():Promise<void>;
  runActivity(conversationId:string,branchId?:string):Promise<import("./runTypes").RunActivity[]>;
  reconcileEffect(conversationId:string,branchId:string,runId:string,effectKey:string,outcome:"confirmed"|"no-effect"):Promise<void>;
  parseFile(name: string, conversationId?: string,branchId?:string): Promise<string>;
  /* --- Files (scratch pad) --- */
  listFiles(conversationId?: string,branchId?:string): Promise<FileMeta[]>;
  uploadFile(name: string, mimeType: string, size: number, data: ArrayBuffer, conversationId?: string,branchId?:string): Promise<FileMeta>;
  downloadFile(url: string, conversationId: string,branchId?:string): Promise<string>;
  deleteFile(name: string, conversationId?: string,branchId?:string): Promise<void>;
  /* --- Machine info (skills) --- */
  machineInfo(): Promise<MachineInfo>;
  getSettings(): Promise<AppSettings>;
  rollbackAvailability():Promise<{available:boolean;reason?:string}>;
  exportRollback():Promise<string|null>;
  optimizeSettings(connectionId?: string, modelId?: string): Promise<{ settings: AppSettings; summary: string }>;
  saveSettings(settings: AppSettings): Promise<void>;
  updateSettings(update: SettingsUpdate): Promise<AppSettings>;
  listFacts(conversationId?:string,branchId?:string): Promise<Fact[]>;
  saveFact(text: string,conversationId?:string,branchId?:string): Promise<void>;
  deleteFact(id: number,conversationId?:string,branchId?:string): Promise<void>;
  moveFact(id:number,conversationId:string|undefined,destination:"shared"|"conversation",branchId?:string):Promise<void>;
  openConfig(): Promise<void>;
  exportConversation(id: string, branchId?: string): Promise<string>;
  renameConversation(id:string,title:string):Promise<void>;
  contextPreview(req:RendererChatRequest):Promise<ContextInfo>;
  compactConversation(id:string, branchId?:string):Promise<CompactResult>;
  clearCompaction(id:string, branchId?:string):Promise<void>;
  previewSkillUrl(url:string):Promise<SkillDraft>;
  listSkills():Promise<Skill[]>;
  previewSkill(text:string):Promise<SkillDraft>;
  chooseSkillImport(folder:boolean):Promise<SkillDraft|null>;
  addSkill(draft:SkillDraft):Promise<Skill>;
  toggleSkill(id:string,enabled:boolean):Promise<void>;
  removeSkill(id:string):Promise<void>;
  cancelMcpConnection():Promise<void>;
  listMcpServers():Promise<McpServerView[]>;
  saveMcpServer(input:McpServerInput):Promise<McpServerView[]>;
  toggleMcpServer(name:string,enabled:boolean):Promise<McpServerView[]>;
  removeMcpServer(name:string):Promise<McpServerView[]>;
  reconnectMcpServer(name:string,signIn?:boolean):Promise<McpServerView[]>;
  chooseFolder():Promise<string|null>;
  openScratchFile(name:string, conversationId?: string, reference?:FileMeta,branchId?:string):Promise<void>;
  saveScratchFile(name:string, conversationId?: string, reference?:FileMeta,branchId?:string):Promise<string|null>;
  openLink(url:string):Promise<void>;
  copyText(text:string):Promise<void>;
  credentialStorage():Promise<{persistent:boolean}>;
}

/** A tool the model may call: name, human description, JSON-schema args. */
export interface ToolSpec {
  name: string;
  description: string;
  /** JSON Schema object for the tool's arguments. */
  parameters: Record<string, unknown>;
}

export interface ChatRequest {
  connectionId: string;
  modelId: string;
  conversationId?: string;
  messages: ChatMessage[];
  /** A renderer turn supplies one new user message and the revision it observed. */
  turn?: import("./branchTypes").TurnIntent;
  /** Identifies the saved context checkpoint for this branch. */
  branchId?: string;
  /** Full tool schemas to advertise (takes precedence over toolNames). */
  tools?: ToolSpec[];
  /** Legacy: bare tool names (adapters fall back to a stub schema). */
  toolNames?: string[];
  /** Extra parameters forwarded to the backend (temperature, etc.). */
  params?: Record<string, unknown>;
  /** Main-process only; never sent through IPC. */
  signal?: AbortSignal;
  /** Supplied exclusively by Electron main and never serialized into a provider request. */
  control?: import("./runTypes").RunControl;
  /** undefined = automatic skill matching; [] = no workflow skills. */
  skillIds?: string[];
  /** Main-process metadata, not sent to the backend. */
  contextCompacted?: boolean;
  preserveHistory?: boolean;
  contextSummaryMessages?: number;
  chatRunId?:string;
  chatBroadcast?:boolean;
  /** Pinned by main on an ordinary interactive Chat. 0 waits until Stop. */
  foregroundTimeoutMs?:number;
  foregroundTimeoutSource?:import("./features").ChatTimeoutSource;
  maxOutputOverride?:number;
}

export type RendererChatRequest=Omit<ChatRequest,"signal"|"control"|"contextCompacted"|"preserveHistory"|"contextSummaryMessages"|"maxOutputOverride"|"chatRunId"|"chatBroadcast"|"foregroundTimeoutMs"|"foregroundTimeoutSource">;

export interface MachineInfo {
  os: string;
  ramGB: number;
  chip: string;
  gpuCores: number;
  accelerator: string;
  omlxAvailable: boolean;
  omlxEndpoint: string;
  pythonVersion: string;
  localServers: string[];
  suggestedContextWindow: number;
  suggestedQuant: string;
}

export interface AppSettings {
  automatic: boolean;
  contextTokens: number;
  maxOutputTokens: number;
  maxToolIterations: number;
  timeoutMs: number;
  chatTimeoutMs?:number;
  timeoutConfigured?:boolean;
  memoryRecall: boolean;
}
export type GeneralSettingsLimits = Pick<AppSettings,"contextTokens"|"maxOutputTokens"|"maxToolIterations"|"timeoutMs">;
export type SettingsUpdate =
  | { kind:"general"; limits:Partial<GeneralSettingsLimits> & {timeoutConfigured?:true} }
  | { kind:"context"; contextTokens:number }
  | { kind:"chatWait"; timeoutMs:number|null }
  | { kind:"memory"; memoryRecall:boolean };
export interface Fact { id: number; text: string; source?: string; created_at: string; scope:string; }

/** Global bridge type injected onto window by the preload. */
declare global {
  interface Window {
    browserChat: BrowserChatBridge;
  }
}
