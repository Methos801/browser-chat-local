import type { WorkRoute } from "./workTypes";
export type { ChatSearchHit } from "./branchTypes";

export interface ChatPaneAttachment { name:string; type:string; data:ArrayBuffer }
export interface ChatEditFiles { files:ChatPaneAttachment[]; /** Older edited-turn requests supplied this bound. */ excerptLimit?:number }
export interface ChatPaneFields {
  draft:string;
  attachments:ChatPaneAttachment[];
  route:WorkRoute|null;
  error:string;
  status:string;
  scrollTop:number;
  skillIds:string[]|null;
  tools:boolean;
  reasoning:boolean;
  editTarget:string|null;
}
export interface ChatPaneRevision {
  id:string;
  sessionId:string|null;
  branchId:string|null;
  revision:number;
}
export interface ChatPaneView extends ChatPaneFields, ChatPaneRevision {
  title?:string;
  attachmentCount:number;
}
export type ChatPanePatch=Partial<ChatPaneFields>;
export type ChatPaneSummary=Omit<ChatPaneView,"draft"|"attachments"> & {draftPreview:string};
export interface ChatPaneLayout {panes:ChatPaneSummary[];activePaneId:string|null;splitPaneId:string|null}
export interface ChatPaneSave {paneId:string;sessionId:string|null;branchId:string|null;expectedRevision:number;patch:ChatPanePatch}
export interface ChatBroadcastInput {clientIntentId:string;prompt:string;context:string;recipients:WorkRoute[]}
export interface ChatBroadcastRecipient {route:WorkRoute;paneId:string;sessionId:string;branchId:string;clientSendId:string;claimed:boolean}
export interface ChatBroadcastGroup {groupId:string;digest:string;prompt:string;context:string;recipients:ChatBroadcastRecipient[]}
