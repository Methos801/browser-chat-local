import type { WorkRoute } from "./workTypes";

export const coreModelRoles=["primary","compaction","worker","reviewer","vision","speech"] as const;
export const specialistModelRoles=["embedding","reranking","routing","image-generation"] as const;
export type ModelRole=typeof coreModelRoles[number]|typeof specialistModelRoles[number];
export const roleDataClasses=["user-text","chat-history","source-excerpts","model-output","images","audio"] as const;
export type RoleData=typeof roleDataClasses[number];

export interface RoleLimits { maxInputBytes:number; maxOutputTokens:number; timeoutMs:number; timeoutConfigured?:true }
export const defaultRoleLimits:Readonly<RoleLimits>=Object.freeze({maxInputBytes:128*1024,maxOutputTokens:1024,timeoutMs:45000});
export interface RoleAssignment {
  role:ModelRole; version:number; route:WorkRoute|null; fallbacks:WorkRoute[]; permittedData:RoleData[]; limits:RoleLimits;
}
export type RoleUpdate=Omit<RoleAssignment,"version">&{expectedVersion:number};
export interface RolePin { role:ModelRole;version:number;route:WorkRoute;permittedData:RoleData[];limits:RoleLimits }
export interface RoleReviewBundle { answer:string; evidence:string; question?:string }
export interface RoleFindingBundle { evidence:string; question:string }
export interface RoleTextResult { text:string; reportedModel?:string }
