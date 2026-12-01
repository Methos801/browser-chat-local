import type { WorkFolderSnapshot } from "./workFolderTypes";
export type { WorkFolderSnapshot, FolderSkipReason } from "./workFolderTypes";
import type { PreparationCoverage, PreparationRevision, PreparationSkipReason } from "./preparationTypes";
import type { PreparationBindingSettings,PreparationEntry,PreparationOrigin,PreparationPolicyDraft } from "./preparationPolicyTypes";

export const WORK_SOURCE_MAX_BYTES = 1024 * 1024;
export type WorkMimeType = "text/plain" | "text/markdown";

export function workSourceMimeType(name: string): WorkMimeType {
  if (typeof name !== "string" || name.length > 255 || /[\\/\x00-\x1f\x7f-\x9f\u061c\u200e\u200f\u202a-\u202e\u2066-\u2069]/.test(name)) {
    throw Error("Choose a text or Markdown source with an unambiguous display name.");
  }
  const extension = /^.+\.(md|txt)$/i.exec(name)?.[1].toLowerCase();
  if (!extension) throw Error("Choose a .txt or .md source.");
  return extension === "md" ? "text/markdown" : "text/plain";
}

export interface WorkSelectionView {
  folder?:WorkFolderSnapshot;
  selectionId: string;
  name: string;
  mimeType: WorkMimeType;
  size: number;
}

/** Used only after Electron main has resolved the native picker capability. */
export interface WorkSelectedFile {
  folder?:WorkFolderSnapshot;
  name: string;
  mimeType: WorkMimeType;
  bytes: Uint8Array;
}

export interface ChatOrigin {
  sessionId:string;
  branchId:string;
  revision:number;
  headMessageId:string;
}

export interface WorkCreateInput {
  clientIntentId: string;
  objective: string;
  completionCriterion: string;
  selectionId: string;
  connectionId?: string;
  modelId?: string;
  routeGeneration?: string;
  allowLocalPreparation: boolean;
  prepareOnAttach?: boolean;
  preparationPolicy?:PreparationPolicyDraft;
  chatOrigin?:ChatOrigin;
}

export interface WorkRoute {
  connectionId: string;
  modelId: string;
  protocol: "openai" | "anthropic" | "ollama";
  destination: string;
  accountGeneration: string;
}

export interface WorkSourceView {
  folder?:WorkFolderSnapshot;
  id: string;
  revisionId: string;
  name: string;
  mimeType: WorkMimeType;
  size: number;
  sha256: string;
}

export interface WorkPreparationGrant {
  operation: "source.prepare";
  destination: "local";
  projectId: string;
  taskId: string;
  sourceId: string;
  revisionId: string;
}

export interface WorkTaskView {
  chatOrigin?:ChatOrigin;
  id: string;
  projectId: string;
  sessionId: string;
  branchId: string;
  objective: string;
  completionCriterion: string;
  allowLocalPreparation: boolean;
  prepareOnAttach: boolean;
  preparationGrant?: WorkPreparationGrant;
  route: WorkRoute | null;
  source: WorkSourceView;
  createdAt: string;
  status: "ready";
}

export interface PreparationClaim extends PreparationRevision {
  entry:PreparationEntry;
  jobId:string;
  eventId:string;
  bindingId:string;
  moduleId:"source.prepare";
  moduleVersion:string;
  moduleDigest:string;
  generation:number;
  attempt:number;
  sessionId:string;
  branchId:string;
}

export type PreparationState = "queued"|"running"|"success"|"partial"|"failed"|"cancelled"|"denied";
export interface PreparationReceipt {
  origin:PreparationOrigin;
  id:string;
  finishedAt:string;
  destination:"local";
  externalRequests:0;
  modelCalls:0;
  bytesRead:number;
  resultSha256?:string;
}
export interface WorkPreparationView {
  effective?:PreparationBindingSettings;
  origin:PreparationOrigin;
  jobId:string;
  taskId:string;
  sourceId:string;
  revisionId:string;
  eventId:string;
  bindingId:string;
  moduleId:"source.prepare";
  moduleVersion:string;
  moduleDigest:string;
  state:PreparationState;
  attempt:number;
  reason:string;
  createdAt:string;
  startedAt?:string;
  finishedAt?:string;
  coverage?:PreparationCoverage;
  reading?:"readable"|"partial"|"unreadable"|"blank"|"empty";
  skippedRanges:{firstLine:number;lastLine:number;reason:PreparationSkipReason}[];
  moreSkippedRanges:number;
  receipt?:PreparationReceipt;
}
