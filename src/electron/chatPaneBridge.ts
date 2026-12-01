import type { ChatPaneView, ChatPaneLayout, ChatPaneRevision, ChatPaneSave, ChatSearchHit, ChatBroadcastInput, ChatBroadcastGroup } from "./chatPaneTypes";
import type { BranchSnapshot } from "./branchTypes";
import type { ChatOrigin, WorkRoute, WorkSelectionView } from "./workTypes";
import type { ChatEvent, FileMeta } from "./ipc";

export interface ChatPaneBridge {
  getChatPaneLayout():Promise<ChatPaneLayout>;
  getChatPane(id:string):Promise<ChatPaneView>;
  getChatPaneRevision(id:string):Promise<ChatPaneRevision>;
  openChatDraft():Promise<ChatPaneView>;
  openChatPane(id:string,branch?:string):Promise<ChatPaneView>;
  bindChatPane(paneId:string,id:string,branch?:string):Promise<ChatPaneView>;
  saveChatPane(input:ChatPaneSave):Promise<ChatPaneRevision>;
  onFlushChatDrafts(handler:()=>Promise<void>):()=>void;
  selectChatPane(id:string):Promise<ChatPaneLayout>;
  splitChatPane(id:string|null):Promise<ChatPaneLayout>;
  closeChatPane(id:string):Promise<ChatPaneLayout>;
  searchChatHistory(query:string,limit?:number):Promise<ChatSearchHit[]>;
  forkChatBranch(sessionId:string,branchId:string,revision:number,messageId:string,intentId:string):Promise<BranchSnapshot>;
  reviewChatRoute(sessionId:string,branchId:string):Promise<WorkRoute>;
  setChatBranchRoute(input:{sessionId:string;branchId:string;expectedRevision:number;activeRunId?:string;previousGeneration:string|null;route:WorkRoute}):Promise<WorkRoute>;
  createChatBroadcast(input:ChatBroadcastInput):Promise<ChatBroadcastGroup>;
  getChatBroadcast(id:string):Promise<ChatBroadcastGroup|undefined>;
  streamChatBroadcast(group:string,pane:string,emit:(event:ChatEvent)=>void):Promise<void>;
  selectChatWorkSource(origin:ChatOrigin,reference:FileMeta):Promise<WorkSelectionView>;
}
