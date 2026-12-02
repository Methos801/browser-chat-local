import { createHash,randomUUID } from 'node:crypto';
import { AsyncLocalStorage } from 'node:async_hooks';
import { runEffect, EffectNotStarted } from './runControl';
import type { InvocationContext } from './invocation';
import { existsSync,readFileSync,writeFileSync,renameSync,mkdirSync,unlinkSync,openSync,closeSync,fsyncSync } from 'node:fs';
import { dirname } from 'node:path';
import { isDeepStrictEqual } from 'node:util';
import { Client } from '@modelcontextprotocol/sdk/client';
import { StdioClientTransport, getDefaultEnvironment } from '@modelcontextprotocol/sdk/client/stdio.js';
import { SSEClientTransport } from '@modelcontextprotocol/sdk/client/sse.js';
import { StreamableHTTPClientTransport } from '@modelcontextprotocol/sdk/client/streamableHttp.js';
import type { Tool } from './registry';
import type { McpServerInput,McpServerView } from '../features';
import type { SecretStore } from '../store/secrets';
import { replaceFileAtomically,syncDirectory } from '../store/profileFiles';
import { identifyConnector,splitConnectionUrl,placeholderSecret } from '../connectors';
import { McpOAuth } from '../services/mcpOAuth';
import { connectorFetch } from '../services/connectorFetch';
export interface McpServerConfig {
 transport:'stdio'|'sse'|'http';command?:string;args?:string[];url?:string;
 env?:Record<string,string>;headers?:Record<string,string>;enabled?:boolean;timeout?:number;oauth?:boolean;provider?:string;
}
export interface McpConfig {servers:Record<string,McpServerConfig>;max_tool_calls?:number;default_timeout?:number;}
type VaultJournal={version:1;before:string|null;after:string;previous:[string,string|null][]};
const digest=(bytes:Buffer|string)=>createHash('sha256').update(bytes).digest('hex');
const digestPattern=/^[0-9a-f]{64}$/;
const journalKey='mcp-config-journal';
const accountKey=(name:string)=>`mcp-account:${name}`;
export class McpManager {
 private activeCall = new AsyncLocalStorage<{context:InvocationContext; live:()=>boolean; transmitted:boolean}>();
 private config:McpConfig|null=null;
 private live=new Map<string,Client>();
 private pending=new Set<Client>();
 private authorizing=new Set<McpOAuth>();
 private generation=0;
 private views=new Map<string,McpServerView>();
 constructor(private readonly configPath:string,private options:{secrets?:SecretStore;onAccountChange?:(name:string)=>void;onConnectionInvalidated?:(operations:string[])=>void;openExternal?:(url:string)=>Promise<void>;runner?:(command:string,args:string[],env:Record<string,string>)=>{command:string;args:string[];env:Record<string,string>;cwd?:string}}={}){}
 getConfig():McpConfig|null{return this.config;}
 initializeConfig(defaultBytes:()=>Buffer|string):void {
  this.loadConfig();
  if(existsSync(this.configPath))return;
  mkdirSync(dirname(this.configPath),{recursive:true});
  replaceFileAtomically(this.configPath,defaultBytes());
  this.loadConfig();
 }
 accountGeneration(name:string):string|undefined{return this.options.secrets?.get(accountKey(name));}
 invalidateAccount(name:string):void {
  const vault=this.options.secrets;
  if(vault){
   vault.set(accountKey(name),randomUUID());
   vault.flushSync?.();
  }
  this.options.onAccountChange?.(name);
 }
 loadConfig():McpConfig|null {
  let raw:Buffer|null|undefined;
  try{raw=this.configBytes();}catch{/* Existing unreadable configuration stays unavailable. */}
  try{this.recoverConfig(raw);}catch(error){this.config=null;throw error;}
  let next:McpConfig|null;
  try {const parsed=raw&&JSON.parse(raw.toString('utf8'));next=parsed&&typeof parsed.servers==='object'&&!Array.isArray(parsed.servers)&&parsed.servers?parsed:null;}
  catch{next=null;}
  // Import credentials from older config files into the existing vault before showing a row.
  const migrated=new Set<string>();
  const changes=new Map<string,string|undefined>();
  const changedAccounts:string[]=[];
  if(this.options.secrets)for(const [name,server] of Object.entries(next?.servers??{})){
   if(!server||typeof server!=='object')continue;
   const secret=this.secret(name);
   const previous = structuredClone(secret);
   try{if(server.url){const parsed=splitConnectionUrl(server.url);if(parsed.url!==server.url){secret.query={...secret.query,...parsed.query};if(parsed.token){secret.token=parsed.token;server.oauth=false;}server.url=parsed.url;migrated.add(name);}}}catch{}
   if(server.env&&Object.keys(server.env).length){secret.env={...server.env,...secret.env};delete server.env;migrated.add(name);}
   if(server.headers&&Object.keys(server.headers).length){secret.headers={...server.headers,...secret.headers};delete server.headers;migrated.add(name);}
   if(!isDeepStrictEqual(previous, secret)){
    changedAccounts.push(name);
    changes.set(`mcp:${name}`,JSON.stringify(secret));
    changes.set(accountKey(name),randomUUID());
   }
  }
  if(migrated.size)this.commitConfig(next!,[...migrated],changes);
  else this.config=next;
  for(const name of changedAccounts)this.options.onAccountChange?.(name);
  return this.config;
 }
 list():McpServerView[]{
  const cfg=this.config??this.loadConfig();
  return Object.entries(cfg?.servers??{}).map(([name,server])=>this.views.get(name)??this.view(name,server));
 }
 save(input:McpServerInput):void {
  if(!/^[a-z0-9][a-z0-9_-]{0,47}$/i.test(input.name))throw Error('Use a short server name with letters, numbers, hyphens or underscores.');
  if(!['stdio','http','sse'].includes(input.transport))throw Error('Choose a supported connection type.');
  if(input.transport==='stdio'&&(!input.command?.trim()||input.command.length>1000))throw Error('Choose a local server command.');
  if(input.transport!=='stdio'){
   const url=new URL(input.url??'');
   if(!['http:','https:'].includes(url.protocol)||url.username||url.password)throw Error('Use an HTTP(S) endpoint without credentials in the URL.');
  }
  if(input.args&&(!Array.isArray(input.args)||input.args.some(a=>typeof a!=='string'||a.length>4000)))throw Error('Invalid server arguments.');
  const cfg=this.loadConfig()??{servers:{}};
  const prior=cfg.servers[input.name];
  let secret=this.secret(input.name);
  const priorSecret = structuredClone(secret);
  const parsed=input.transport!=='stdio'?splitConnectionUrl(input.url!):undefined;
  if(parsed)input={...input,url:parsed.url,token:parsed.token??input.token,oauth:parsed.token||Object.keys(parsed.query).length?false:input.oauth};
  const sameEndpoint=!!prior&&prior.transport===input.transport&&(input.transport==='stdio'?(prior.command===input.command&&JSON.stringify(prior.args??[])===JSON.stringify(input.args??[])):prior.url===input.url);
  const changedMode=!!prior&&!!prior.oauth!==!!input.oauth;
  const migratedTavily=input.provider==='tavily'&&identifyConnector({name:input.name,...prior})?.id==='tavily'&&prior?.transport==='stdio'&&input.transport==='http'&&new URL(input.url!).origin==='https://mcp.tavily.com'&&!input.oauth?secret.env?.TAVILY_API_KEY??prior?.env?.TAVILY_API_KEY:undefined;
  const changes=new Map<string,string|undefined>();
  if(!sameEndpoint||changedMode){
   this.requireReadableCredentials(input.name);
   secret={};for(const part of ['tokens','client','redirect'])changes.set(`oauth:${input.name}:${part}`,undefined);
  }
  if(parsed && Object.keys(parsed.query).length)secret.query={...secret.query,...parsed.query};
  if(input.transport==='stdio'&&sameEndpoint&&prior?.env)secret.env={...prior.env,...secret.env};
  if(input.env)secret.env={...secret.env,...input.env};
  if(input.token?.trim()){secret.token=input.token.trim();for(const key of Object.keys(secret.headers??{}))if(/authorization|api[-_]?key/i.test(key))delete secret.headers![key];}
  else if(migratedTavily&&!placeholderSecret(migratedTavily))secret.token=migratedTavily;
  if(input.oauth){delete secret.token;delete secret.query;}
  if((Object.keys(secret.env??{}).length||Object.keys(secret.query??{}).length||secret.token)&&!this.options.secrets)throw Error('Credential storage is not available.');
  changes.set(`mcp:${input.name}`,Object.keys(secret).length?JSON.stringify(secret):undefined);
  const accountChanged=!sameEndpoint||changedMode||!isDeepStrictEqual(priorSecret,secret);
  if(accountChanged)changes.set(accountKey(input.name),randomUUID());
  const server:McpServerConfig={transport:input.transport,command:input.command,args:input.args??[],url:input.url,enabled:input.enabled!==false,timeout:Math.min(120,Math.max(5,input.timeout??30)),oauth:!!input.oauth,provider:input.provider};
  this.commitConfig({...cfg,servers:{...cfg.servers,[input.name]:server}},[input.name],changes);
  this.views.delete(input.name);
  if(accountChanged)this.options.onAccountChange?.(input.name);
 }
 remove(name:string):void {
  const cfg=this.loadConfig();if(!cfg)return;
  this.requireReadableCredentials(name);
  const servers={...cfg.servers};
  delete servers[name];
  const changes=new Map<string,string|undefined>([[`mcp:${name}`,undefined],[accountKey(name),randomUUID()]]);
  for(const part of ['tokens','client','redirect'])changes.set(`oauth:${name}:${part}`,undefined);
  this.commitConfig({...cfg,servers},[name],changes);
  this.views.delete(name);
 }
 toggle(name:string,enabled:boolean):void {
  const cfg=this.loadConfig(),server=cfg?.servers[name];
  if(!cfg||!server)throw Error('Server not found');
  this.commitConfig({...cfg,servers:{...cfg.servers,[name]:{...server,enabled}}},[name]);
  this.views.delete(name);
 }
 async connectAll(onStatus?:(message:string)=>void,interactiveName?:string,onlyName?:string):Promise<Tool[]> {
  const cfg=this.loadConfig()??this.config;if(!cfg){onStatus?.('No tools configured');return [];}
  const all:Tool[]=[];const generation=this.generation;
  const assertCurrent=()=>{if(generation!==this.generation)throw Error('Connection was closed.');};
  for(const [name,server] of Object.entries(cfg.servers)){
   if(generation!==this.generation)break;
   if(onlyName&&name!==onlyName)continue;
   const view=this.view(name,server);this.views.set(name,view);
   if(!server||server.enabled===false){view.status='disabled';view.message='Disabled';onStatus?.(`skip "${name}" (disabled)`);continue;}
   if(view.needsSetup){view.status='needs-setup';onStatus?.(`${name}: setup needed`);continue;}
   const timeoutMs=(server.timeout??cfg.default_timeout??30)*1000;
   view.status="connecting";view.message="Connecting…";
   let client=new Client({name:'browser-chat',version:'0.2.0'});
   this.pending.add(client);
   let provider:McpOAuth|undefined;
   try{
    if(server.oauth&&this.options.secrets){provider=new McpOAuth(name,this.options.secrets,name===interactiveName,async url=>{
      if(!this.options.openExternal)throw Error('Browser sign-in is unavailable');
      this.invalidateAccount(name);
      await this.options.openExternal(url);
    });this.authorizing.add(provider);await provider.listen();}
    assertCurrent();
    let transport=this.transport(name,server,provider);
    try{await withTimeout(client.connect(transport),timeoutMs,`connect to ${name}`);}
    catch(error){
     if(!provider?.requested||!(transport instanceof StreamableHTTPClientTransport))throw error;
     view.status='sign-in';view.message='Complete sign-in in your browser';
     const code=await provider.waitCode();assertCurrent();await transport.finishAuth(code);
     await client.close().catch(()=>{});assertCurrent();this.pending.delete(client);client=new Client({name:'browser-chat',version:'0.2.0'});this.pending.add(client);transport=this.transport(name,server,provider);
     await withTimeout(client.connect(transport),timeoutMs,`connect to ${name}`);
    }
    assertCurrent();
    const listed=await withTimeout(client.listTools(undefined,{timeout:timeoutMs}),timeoutMs,`list tools from ${name}`);
    assertCurrent();
    const implementation=client.getServerVersion();
    if(implementation)view.implementation={name:implementation.name,version:implementation.version};
    this.live.set(name,client);view.status='connected';view.tools=listed.tools.map(t=>({name:t.name,description:t.description??t.name}));view.message=`Connected · ${listed.tools.length} tools`;
    client.onclose=()=>{
     if(this.live.get(name)===client)this.live.delete(name);
     if(this.views.get(name)===view){view.status='unavailable';view.message='Disconnected. Choose Reconnect.';}
    };
    for(const tool of listed.tools)all.push(this.wrapTool(name,client,timeoutMs,tool));
    onStatus?.(`${name}: connected — ${listed.tools.length} tool(s)`);
   }catch(error:any){await client.close().catch(()=>{});view.status=(provider?.requested||/401|403|sign.in|unauthorized/i.test(String(error?.message)))?'sign-in':'unavailable';view.message=this.safeError(name,error);onStatus?.(`${name}: unavailable — ${view.message}`);}
   finally{this.pending.delete(client);provider?.close();if(provider)this.authorizing.delete(provider);}
  }
  return generation===this.generation?all:[];
 }
 cancelSignIn():void{for(const provider of this.authorizing)provider.close();}
 operationNames(name:string):string[]{
  return this.views.get(name)?.tools.map(tool=>`mcp__${name}__${tool.name}`)??[];
 }
 async disconnect(name:string):Promise<void>{
  const client=this.live.get(name);
  this.live.delete(name);
  await client?.close().catch(()=>{});
 }
 async close():Promise<void>{this.generation++;this.cancelSignIn();await Promise.all([...new Set([...this.live.values(),...this.pending])].map(c=>c.close().catch(()=>{})));this.live.clear();this.pending.clear();}
 private configBytes():Buffer|null {
  try{return readFileSync(this.configPath);}
  catch(error){if((error as NodeJS.ErrnoException).code==='ENOENT')return null;throw error;}
 }
 private requireReadableCredentials(name:string):void {
  const vault=this.options.secrets;
  const keys=[`mcp:${name}`,accountKey(name),...['tokens','client','redirect'].map(part=>`oauth:${name}:${part}`)];
  if(keys.some(key=>vault?.hasUnreadableStored?.(key)))throw Error('Encrypted connector credentials are unavailable. Reopen Browser Chat with the original credential storage before changing this connector.');
 }
 private setVaultValue(vault:SecretStore,key:string,value:string|null|undefined):void {
  if(value==null)vault.delete(key);
  else vault.set(key,value);
 }
 private clearJournal(vault:SecretStore,key:string,raw:string):void {
  try{vault.delete(key);vault.flushSync();}
  catch(error){vault.set(key,raw);throw error;}
 }
 private recoverConfig(bytes:Buffer|null|undefined):void {
  const vault=this.options.secrets;if(!vault)return;
  const error=()=>Error('Connector configuration requires recovery. Restore the matching connector settings file and reopen Browser Chat.');
  const raw=vault.get(journalKey);
  if(raw===undefined){
   if(vault.hasStored?.(journalKey))throw error();
   return;
  }
  let journal:VaultJournal;
  try{journal=JSON.parse(raw);}catch{throw error();}
  if(journal?.version!==1||!(journal.before===null||typeof journal.before==='string'&&digestPattern.test(journal.before))||
      typeof journal.after!=='string'||!digestPattern.test(journal.after)||!Array.isArray(journal.previous)||
      journal.previous.some(pair=>!Array.isArray(pair)||pair.length!==2||typeof pair[0]!=='string'||
        !/^(?:mcp(?:-account)?:.+|oauth:.+:(?:tokens|client|redirect))$/s.test(pair[0])||
        !(pair[1]===null||typeof pair[1]==='string')))throw error();
  if(bytes===undefined)throw error();
  const current=bytes===null?null:digest(bytes);
  if(current!==journal.after){
   if(current!==journal.before)throw error();
   for(const [entry,value] of journal.previous)this.setVaultValue(vault,entry,value);
   vault.flushSync();
  }else syncDirectory(dirname(this.configPath));
  this.clearJournal(vault,journalKey,raw);
 }
 private commitConfig(next:McpConfig,affected:readonly string[],changes=new Map<string,string|undefined>()):void {
  mkdirSync(dirname(this.configPath),{recursive:true});
  const temp=this.configPath+'.'+randomUUID()+'.tmp';
  const bytes=JSON.stringify(next,null,2);
  const vault=this.options.secrets;
  const prior=new Map<string,string|null>();
  if(vault)for(const [key,value] of changes){
   const previous=vault.get(key);
   if(previous!==value)prior.set(key,previous??null);
  }
  let journal:string|undefined;
  if(vault?.persistent&&prior.size){
   const previous=this.configBytes();
   journal=JSON.stringify({version:1,before:previous===null?null:digest(previous),after:digest(bytes),previous:[...prior]} satisfies VaultJournal);
  }
  let staged=false,mutatingVault=false;
  try {
   const fd=openSync(temp,'wx',0o600);
   staged=true;
   try{writeFileSync(fd,bytes);fsyncSync(fd);}finally{closeSync(fd);}
   if(vault&&prior.size){
    mutatingVault=true;
    if(journal)vault.set(journalKey,journal);
    for(const key of prior.keys())this.setVaultValue(vault,key,changes.get(key));
    vault.flushSync?.();
   }
   renameSync(temp,this.configPath);
  } catch(error) {
   const failed=[error];
   if(vault&&mutatingVault){
    for(const [key,value] of prior)try{this.setVaultValue(vault,key,value);}catch(problem){failed.push(problem);}
    try{
     vault.flushSync?.();
     if(journal&&failed.length===1)this.clearJournal(vault,journalKey,journal);
    }catch(problem){failed.push(problem);}
   }
   if(staged)try{unlinkSync(temp);}catch(problem){failed.push(problem);}
   if(failed.length>1){
    this.config=null;
    throw new AggregateError(failed,'Could not save or fully restore the connector configuration.');
   }
   throw error;
  }
  try{syncDirectory(dirname(this.configPath));}
  catch(error){
   this.config=null;
   // The settings were replaced even though the save cannot be acknowledged.
   for(const name of affected){
    const operations=this.operationNames(name);
    this.views.delete(name);
    void this.disconnect(name);
    this.options.onConnectionInvalidated?.(operations);
   }
   throw error;
  }
  this.config=next;
  if(vault&&journal)try{this.clearJournal(vault,journalKey,journal);}catch{/* The new hash resolves the retained journal on reopen. */}
 }
 private secret(name:string):{env?:Record<string,string>;token?:string;query?:Record<string,string>;headers?:Record<string,string>}{try{return JSON.parse(this.options.secrets?.get(`mcp:${name}`)??'{}');}catch{return {};}}
 private view(name:string,server:McpServerConfig):McpServerView {
  const secret=this.secret(name),recipe=identifyConnector({name,...server});
  const missingLocalKey=recipe?.id==='tavily'&&server.transport==='stdio'&&placeholderSecret(secret.env?.TAVILY_API_KEY??server.env?.TAVILY_API_KEY);
  const missingRemoteKey=server.transport!=='stdio'&&!server.oauth&&['tavily','github'].includes(recipe?.id??'')&&placeholderSecret(secret.token)&&!Object.keys({...server.headers,...secret.headers}).some(k=>/authorization|api[-_]?key/i.test(k))&&!/[?&](tavilyApiKey|token)=/.test(server.url??'');
  const missingEnv=Object.values({...server.env,...secret.env}).some(placeholderSecret);
  const needsSetup=missingLocalKey||missingRemoteKey||missingEnv||(!server.url&&server.transport!=='stdio')||(!server.command&&server.transport==='stdio');
  return {name,provider:recipe?.id,needsSetup,transport:server.transport,url:server.url,command:server.command,args:server.args??[],enabled:server.enabled!==false,timeout:server.timeout??30,status:needsSetup?'needs-setup':server.enabled===false?'disabled':'saved',message:needsSetup?'Finish setup to connect. Choose a sign-in method or add the missing details.':server.enabled===false?'Disabled':'Ready to connect',tools:[],secretNames:[...new Set([...Object.keys(server.env??{}),...Object.keys(secret.env??{})])],hasToken:!!Object.keys(secret.headers??{}).length||!!secret.token||!!Object.keys(secret.query??{}).length,oauth:!!server.oauth};
 }
 private safeError(name:string,error:any):string {
  let message=String(error?.message??error);
  const secret=this.secret(name);
  const values=new Set<string>();
  for(const value of [...Object.values(secret.env??{}),...Object.values(secret.query??{}),...Object.values(secret.headers??{}),secret.token]){
   if(!value)continue;
   values.add(value);
   values.add(new URLSearchParams({v:value}).toString().slice(2));
   try{values.add(encodeURIComponent(value));}catch{/* A malformed Unicode value is still redacted literally. */}
  }
  for(const value of [...values].sort((a,b)=>b.length-a.length))message=message.split(value).join('[hidden]');
  return message.slice(0,500);
 }
 private transport(name:string,server:McpServerConfig,provider?:McpOAuth){
  const secret=this.secret(name);const remoteUrl=server.url?new URL(server.url):undefined;for(const [key,value] of Object.entries(secret.query??{}))remoteUrl?.searchParams.set(key,value);const headers={...server.headers,...secret.headers,...(!server.oauth&&secret.token?{Authorization:`Bearer ${secret.token}`}:{})};
  if(remoteUrl){
   const transportFetch = connectorFetch(remoteUrl,headers);
   const checkedFetch = async (url:string|URL, init?:RequestInit) => {
    const call = this.activeCall.getStore();
    if(!call) return transportFetch(url,init);
    call.context.control?.assertLive();
    if(!call.live())throw new EffectNotStarted("Connector permission changed.");
    if(new URL(url).origin!==remoteUrl.origin || call.transmitted) throw Error("Reconnect the server before issuing another connector request.");
    call.transmitted = true;
    const signals=[call.context.signal,init?.signal].filter((s):s is AbortSignal=>s!=null);
    const response = await transportFetch(url,{...init,signal:AbortSignal.any(signals)});
    if (response.status === 401 || response.status === 403) {
     await response.body?.cancel();
     throw new EffectNotStarted("Connector authorization was rejected. Reconnect the server to continue.");
    }
    return response;
   };
   const options={fetch:checkedFetch,requestInit:{headers,redirect:'error' as const}};
   if(server.transport==='http')return new StreamableHTTPClientTransport(remoteUrl,{...options,authProvider:provider});
   if(server.transport==='sse')return new SSEClientTransport(remoteUrl,options);
  }
  if(!server.command)throw Error('Local server command is missing.');
  const env={...getDefaultEnvironment(),...server.env,...secret.env};
  const runtime=this.options.runner?.(server.command,server.args??[],env)??{command:server.command,args:server.args??[],env};
  const transport=new StdioClientTransport({...runtime,stderr:'pipe'});
  transport.stderr?.on('data',()=>{});return transport;
 }
 private wrapTool(name:string,client:Client,timeout:number,tool:{name:string;description?:string;inputSchema?:unknown}):Tool{
  const operation = `mcp__${name}__${tool.name}`;
  return {name:operation,accountsForDispatch:true,description:`[MCP:${name}] ${tool.description??tool.name}`,parameters:tool.inputSchema&&typeof tool.inputSchema==='object'?tool.inputSchema as Record<string,unknown>:{type:'object',properties:{}},handler:async (args,context)=>{
   const live=()=>{
    const server=this.config?.servers[name];
    return this.live.get(name)===client && !!server && server.enabled!==false && context.allows(operation,args);
   };
   if(!live())throw new EffectNotStarted('The connector is no longer available.');
   const url=this.config?.servers[name]?.url;
   return runEffect(context.control,{kind:"connector",operation,destination:url?new URL(url).origin:"local connector",external:true,authorize:live},async()=>{
    const dispatch=async()=>{
     const result=await client.callTool({name:tool.name,arguments:args},undefined,{timeout,signal:context.signal}) as {content?:unknown;isError?:boolean};
     return flattenContent(result.content,result.isError).slice(0,20000);
    };
    return context.control ? this.activeCall.run({context,live,transmitted:false},dispatch) : dispatch();
   });
  }};
 }
}

/* ------------------------------ helpers ------------------------------- */

function withTimeout<T>(p: Promise<T>, ms: number, label: string): Promise<T> {
  return new Promise<T>((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error(`${label} timed out after ${ms}ms`)), ms);
    p.then(
      (v) => {
        clearTimeout(timer);
        resolve(v);
      },
      (e) => {
        clearTimeout(timer);
        reject(e);
      },
    );
  });
}

/** Flatten an MCP CallToolResult content array into one text blob. */
function flattenContent(content: unknown, isError?: boolean): string {
  if (!Array.isArray(content) || content.length === 0) return "(no output)";
  const parts = (content as any[]).map((c) => {
    if (c?.type === "text") return c.text ?? "";
    if (c?.type === "image") return "[image]";
    if (c?.type === "resource") {
      const r = c.resource ?? {};
      return typeof r.text === "string" ? r.text : `[resource ${r.uri ?? "unknown"}]`;
    }
    return JSON.stringify(c);
  });
  const text = parts.join("\n");
  return isError ? `MCP tool reported an error:\n${text}` : text;
}
