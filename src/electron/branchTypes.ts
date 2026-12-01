import type { ChatMessage } from "./ipc";

export interface BranchInfo {
  id: string;
  parentId?: string;
  /** User message replaced by an edit, or completed assistant exchange retained by an explicit fork. */
  forkMessageId?: string;
  forkKind?:"edit"|"after";
  createdAt: string;
}

export interface ChatAttachmentView {
  /** The prior format recorded only a counted prefix and its filename. */
  legacy?:true;
  prompt:string;
  files:{name:string;coverage:"full"|"partial"|"empty";start:number;end:number}[];
}

export interface BranchMessage {
  attachments?:ChatAttachmentView;
  id: string;
  message: ChatMessage;
}

export interface PartialReply {
  runId:string;
  afterMessageId:string;
  text:string;
  reason:"timeout"|"stopped"|"interrupted";
}

export interface BranchSnapshot {
  partialReplies?:PartialReply[];
  branchId: string;
  revision: number;
  messages: BranchMessage[];
  branches: BranchInfo[];
}

export interface ChatSearchHit {
  sessionId:string;
  branchId:string;
  messageId:string|null;
  title:string;
  snippet:string;
}

export interface TurnIntent {
  branchId: string;
  expectedRevision: number;
  clientSendId: string;
  forkAt?: string;
  useOriginalAttachment?:true;
}

export interface AcceptedTurn {
  branchId: string;
  runId: string;
  revision: number;
  duplicate: boolean;
}

export type RunStatus = "running" | "completed" | "failed" | "cancelled" | "interrupted";
