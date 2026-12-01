import { isDeepStrictEqual } from "node:util";
import { coreModelRoles,defaultRoleLimits,roleDataClasses,specialistModelRoles,type ModelRole,type RoleAssignment,type RoleData,type RoleLimits,type RolePin,type RoleUpdate } from "../modelRoleTypes";
import { MAX_CHAT_TIMEOUT_MS } from "../services/chatTimeout";
import type { WorkRoute } from "../workTypes";
import type { AppDb } from "./db";
import { defaultBranchId } from "./branchSchema";
import type { ChatMessage } from "../ipc";

const knownRoles:readonly string[]=[...coreModelRoles,...specialistModelRoles];
const issued=new WeakSet<RolePin>();
const validRole=(value:unknown):value is ModelRole=>typeof value==="string"&&knownRoles.includes(value);
function keys(value:unknown,names:string[]):boolean {
  return !!value&&typeof value==="object"&&Object.keys(value).length===names.length&&names.every(key=>Object.prototype.hasOwnProperty.call(value,key));
}
function limits(input:RoleLimits,role:ModelRole):RoleLimits {
  const fields=["maxInputBytes","maxOutputTokens","timeoutMs"];
  if(role==="primary"&&input?.timeoutConfigured===true)fields.push("timeoutConfigured");
  if(!keys(input,fields)||
      !Number.isSafeInteger(input.maxInputBytes)||input.maxInputBytes<1||input.maxInputBytes>4*1024*1024||
      !Number.isSafeInteger(input.maxOutputTokens)||input.maxOutputTokens<1||input.maxOutputTokens>65536||
      !Number.isSafeInteger(input.timeoutMs)||input.timeoutMs<1||input.timeoutMs>(role==="primary"?MAX_CHAT_TIMEOUT_MS:300000))throw Error("Choose valid input, output and time limits for the role.");
  return {...input};
}
function classes(input:RoleData[]):RoleData[] {
  if(!Array.isArray(input)||input.length>roleDataClasses.length||input.some(x=>!roleDataClasses.includes(x))||
    new Set(input).size!==input.length)throw Error("Choose recognized data classes only once.");
  return roleDataClasses.filter(x=>input.includes(x));
}
function blank(role:ModelRole):RoleAssignment {
  const primary=role==="primary";
  return {role,version:0,route:null,fallbacks:[],
    permittedData:primary?["user-text","chat-history","model-output","source-excerpts","images"]:[],
    limits:primary?{maxInputBytes:4*1024*1024,maxOutputTokens:32768,timeoutMs:180000}:{...defaultRoleLimits}};
}
function localModelDestination(destination:string):boolean {
  const host=new URL(destination).hostname.toLowerCase().replace(/^\[|\]$/g,"").replace(/\.$/,"");
  return host==="::1"||host.endsWith(".local")||host.endsWith(".localhost")||(!host.includes(".")&&!host.includes(":"))||
    /^(?:127\.|10\.|192\.168\.|169\.254\.|172\.(?:1[6-9]|2\d|3[01])\.)/.test(host)||
    /^(?:f[cd][0-9a-f]{2}|fe[89ab][0-9a-f]):/.test(host);
}
function routeShape(route:WorkRoute):boolean {
  if(!keys(route,["connectionId","modelId","protocol","destination","accountGeneration"])||
      ![route.connectionId,route.modelId,route.destination].every(s=>typeof s==="string"&&s.trim()&&s.length<=4096)||
      !["openai","anthropic","ollama"].includes(route.protocol)||!/^[a-f0-9]{64}$/.test(route.accountGeneration))return false;
  try{const url=new URL(route.destination);return ["http:","https:"].includes(url.protocol)&&!url.username&&!url.password&&!url.search&&!url.hash;}catch{return false;}
}
function issue(assignment:RoleAssignment,route:WorkRoute):RolePin {
  const pin={role:assignment.role,version:assignment.version,route:Object.freeze({...route}),limits:Object.freeze({...assignment.limits}),permittedData:[...assignment.permittedData]};
  Object.freeze(pin.permittedData);Object.freeze(pin);issued.add(pin);return pin;
}
export function assertRoleData(pin:RolePin,required:RoleData[]):void {
  if(!issued.has(pin)||!classes(required).every(item=>pin.permittedData.includes(item)))throw Error("The model role has no approval for this data.");
}
export function roleChatData(messages:readonly ChatMessage[]):RoleData[] {
  const data=new Set<RoleData>();
  if(messages.filter(m=>m.role!=="system").length>1||messages.some(m=>m.role==="system"&&
      /^(?:Earlier conversation summary|Abbreviated earlier context)/.test(m.content??"")))data.add("chat-history");
  for(const m of messages){
    if(m.role==="user")data.add("user-text");
    if(m.role==="assistant")data.add("model-output");
    if(m.role==="system"&&m.content?.startsWith("Earlier conversation summary"))data.add("model-output");
    if(m.images?.length)data.add("images");
    // Existing Chat attachments are retained as labeled excerpts in user turns. Compaction retains the same labels.
    if(m.role==="tool"||m.toolResult!==undefined||m.toolCalls?.length||/(?:^|\n)Attached [^\n]+:\n|(?:^|\n)tool: /.test(m.content??""))data.add("source-excerpts");
  }
  return [...data];
}

export class ModelRoles {
  constructor(private readonly db:AppDb,private readonly resolve:(connectionId:string,modelId:string)=>WorkRoute){
    // P2.2 stored the same 45-second initial value for interactive and background roles.
    // Upgrade future local primary runs once. Historical run pins keep their original deadline.
    const marker="primary-timeout-default:v2";
    if(!this.meta<boolean>(marker))this.db.transaction(()=>{
      const saved=this.meta<RoleAssignment>("model-role:v1:primary");
      if(!saved)return;
      if(saved.route&&routeShape(saved.route)&&saved.limits?.timeoutMs===45000&&localModelDestination(saved.route.destination)){
        this.put("model-role:v1:primary",{...saved,version:saved.version+1,limits:{...saved.limits,timeoutMs:180000}});
      }
      this.put(marker,true);
    });
  }

  private meta<T>(key:string):T|undefined {
    const row=this.db.get<{value:string}>("SELECT value FROM meta WHERE key=?",[key]);return row?JSON.parse(row.value):undefined;
  }
  private put(key:string,value:unknown):void {this.db.run("INSERT OR REPLACE INTO meta(key,value) VALUES(?,?)",[key,JSON.stringify(value)]);}
  get(role:ModelRole):RoleAssignment {
    if(!validRole(role))throw Error("Choose a supported model role.");
    const saved=this.meta<RoleAssignment>("model-role:v1:"+role);
    if(saved===undefined)return blank(role);
    if(!keys(saved,["role","version","route","fallbacks","permittedData","limits"])||saved.role!==role||
       !Number.isSafeInteger(saved.version)||saved.version<1||!(saved.route===null||routeShape(saved.route))||
       !Array.isArray(saved.fallbacks)||saved.fallbacks.length>4||(!saved.route&&saved.fallbacks.length)||
       !saved.fallbacks.every(routeShape))throw Error("The saved role assignment is invalid.");
    classes(saved.permittedData);limits(saved.limits,role);return saved;
  }
  list():RoleAssignment[] {
    return [...coreModelRoles.map(r=>this.get(r)),...specialistModelRoles.map(r=>this.get(r)).filter(a=>a.route)];
  }
  private current(route:WorkRoute):WorkRoute {
    if(!routeShape(route))throw Error("Choose a reviewed model route.");
    const current=this.resolve(route.connectionId,route.modelId);
    if(!isDeepStrictEqual(current,route))throw Error("The model account or destination changed. Review the route again.");
    return current;
  }
  save(input:RoleUpdate):RoleAssignment {
    if(!keys(input,["role","expectedVersion","route","fallbacks","permittedData","limits"])||!validRole(input.role)||
      !Number.isSafeInteger(input.expectedVersion)||input.expectedVersion<0||!Array.isArray(input.fallbacks)||input.fallbacks.length>4)throw Error("Invalid model role update.");
    const prior=this.get(input.role);
    if(prior.version!==input.expectedVersion)throw Error("This model role changed. Review its current version.");
    const route=input.route===null?null:this.current(input.route),fallbacks=input.fallbacks.map(r=>this.current(r));
    if(!route&&fallbacks.length)throw Error("Choose a primary route before adding fallbacks.");
    const routes=[...(route?[route]:[]),...fallbacks];
    if(new Set(routes.map(r=>JSON.stringify([r.connectionId,r.accountGeneration]))).size!==routes.length)throw Error("Each model route may be listed once.");
    const limit=limits(input.limits,input.role);
    if(input.role==="primary"&&(prior.limits.timeoutConfigured||prior.limits.timeoutMs!==limit.timeoutMs))limit.timeoutConfigured=true;
    const updated={role:input.role,version:prior.version+1,route,fallbacks,permittedData:classes(input.permittedData),limits:limit};
    if(isDeepStrictEqual({...updated,version:prior.version},prior))return prior;
    this.db.transaction(()=>{
      this.put("model-role:v1:"+input.role,updated);
      if(input.role==="primary")this.put("primary-timeout-default:v2",true);
    });return updated;
  }
  pin(role:ModelRole,expectedVersion:number,required:RoleData[],selection?:WorkRoute):RolePin {
    const assignment=this.get(role);
    if(assignment.version!==expectedVersion||!assignment.route)throw Error("This role assignment is unavailable or its version changed.");
    const selected=selection??assignment.route;
    if(![assignment.route,...assignment.fallbacks].some(r=>isDeepStrictEqual(r,selected)))throw Error("Select an explicitly authorized role destination.");
    const pin=issue(assignment,this.current(selected));assertRoleData(pin,required);return pin;
  }
  bindSession(session:string,pin:RolePin,branch=defaultBranchId(session)):void {
    assertRoleData(pin,[]);
    if(pin.role!=="primary"||!this.db.get("SELECT 1 FROM branch_heads WHERE session_id=? AND id=?",[session,branch]))throw Error("Choose a saved session for its primary role.");
    this.pin("primary",pin.version,[],pin.route);
    const explicitFallback=!isDeepStrictEqual(this.get("primary").route,pin.route);
    this.put("model-role-session:v1:"+JSON.stringify([session,branch]),{route:pin.route,explicitFallback});
  }
  clearSessionBinding(session:string,branch=defaultBranchId(session)):void {
    this.db.run("DELETE FROM meta WHERE key=?",["model-role-session:v1:"+JSON.stringify([session,branch])]);
  }
  forSession(session:string,route:WorkRoute,branch=defaultBranchId(session)):RolePin|undefined {
    const bound=this.meta<{route:WorkRoute;explicitFallback:boolean}>("model-role-session:v1:"+JSON.stringify([session,branch]));
    if(!bound)return;
    if(!isDeepStrictEqual(bound.route,route))throw Error("Review the primary role before sending this session to another destination.");
    const assignment=this.get("primary");
    if(!bound.explicitFallback&&!isDeepStrictEqual(assignment.route,route))throw Error("Review the new primary destination or explicitly choose an allowed fallback.");
    return this.pin("primary",assignment.version,[],route);
  }
  recordRun(session:string,branch:string,run:string,pin:RolePin):void {
    assertRoleData(pin,[]);
    if(!this.db.get("SELECT 1 FROM branch_heads WHERE session_id=? AND id=?",[session,branch]))throw Error("Choose the owning branch for this role run.");
    const key="model-role-run:v1:"+JSON.stringify([session,branch,run]),previous=this.meta<RolePin>(key);
    if(previous&&!isDeepStrictEqual(previous,pin))throw Error("The original run already has a different role approval.");
    if(!previous)this.put(key,pin);
  }
  noteReportedModel(session:string,branch:string,run:string,model:string):void {
    if(typeof model!=="string"||!model.trim()||model.length>1024||/[\x00-\x1f\x7f]/.test(model)||
      !this.forRun(session,branch,run))throw Error("Invalid reported role model or run.");
    const identityKey="model-role-reported:v1:"+JSON.stringify([session,branch,run]);
    const previous=this.meta<string>(identityKey);
    if(previous&&previous!==model)throw Error("The provider reported conflicting model identities for the role run.");
    if(!previous)this.put(identityKey,model);
  }
  reportedModel(session:string,branch:string,run:string):string|undefined {
    return this.meta<string>("model-role-reported:v1:"+JSON.stringify([session,branch,run]));
  }
  forRun(session:string,branch:string,run:string):RolePin|undefined {
    return this.meta<RolePin>("model-role-run:v1:"+JSON.stringify([session,branch,run]));
  }
  dropSession(session:string):void {
    for(const group of ["model-role-session:v1:","model-role-run:v1:","model-role-reported:v1:"]){
      const prefix=group+JSON.stringify([session]).slice(0,-1)+",";
      this.db.run("DELETE FROM meta WHERE substr(key,1,length(?))=?",[prefix,prefix]);
    }
  }
}
