import type { RolePin } from "./modelRoleTypes";
import type { WorkRoute } from "./workTypes";

export interface ReviewScope { sessionId:string; branchId:string; messageId:string }
export interface RoleReviewRequest extends ReviewScope {
  role?:"reviewer"|"worker";expectedRevision:number;clientIntentId:string;roleVersion:number;route:WorkRoute;evidence:string;question:string;
}
export interface ReviewLead {
  messageId:string;text:string;requestedRoute?:WorkRoute;reportedModel?:string;runId?:string;
}
export interface ConflictNote {
  id:string;evidenceQuote:string;reason:string;createdAt:string;author:"user";state:"unresolved";
}
export interface ConflictInput {
  sessionId:string;branchId:string;evidenceQuote:string;reason:string;clientIntentId:string;
}
export interface BroadcastConflictInput extends ConflictInput {groupDigest:string}
export interface ReviewConflictInput extends ConflictInput {runId:string}
export interface RoleReviewView extends ReviewScope {
  runId:string;expectedRevision:number;createdAt:string;finishedAt?:string;pin:RolePin;
  state:"pending"|"completed"|"cancelled"|"failed"|"interrupted";answer:string;question:string;evidence:string;
  text?:string;reportedModel?:string;notes:ConflictNote[];verification:"unverified";
}
export interface RoleReviewPanelView {lead:ReviewLead;reviews:RoleReviewView[];total:number}
export interface BroadcastComparisonMember {
  route:WorkRoute;sessionId:string;branchId:string;runId?:string;messageId?:string;reportedModel?:string;
  state:"unsubmitted"|"awaiting-result"|"running"|"completed"|"failed"|"interrupted"|"cancelled"|"unavailable";
  answer?:string;answerSha256?:string;truncated?:boolean;
}
export interface BroadcastComparison {
  groupId:string;groupDigest:string;prompt:string;evidence:string;verification:"unverified";
  wording:"identical"|"different"|"insufficient";recipients:BroadcastComparisonMember[];notes:ConflictNote[];
  differences:{baselineSessionId:string;comparedSessionId:string;line:number;baselineExcerpt:string;comparedExcerpt:string}[];
}
export interface RoleComparisonBridge {
  getRoleReview(sessionId:string,branchId:string,messageId:string,offset?:number):Promise<RoleReviewPanelView>;
  requestRoleReview(input:RoleReviewRequest):Promise<RoleReviewView>;
  getBroadcastComparison(sessionId:string,branchId:string):Promise<BroadcastComparison|undefined>;
  recordBroadcastConflict(input:BroadcastConflictInput):Promise<BroadcastComparison>;
  recordReviewConflict(input:ReviewConflictInput):Promise<RoleReviewView>;
}
