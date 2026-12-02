// Source-loaded regressions: no build output, real accounts or user data are changed.
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const os = require('node:os');
const ts = require('typescript');
const { createCipheriv,createDecipheriv,randomBytes } = require('node:crypto');
require.extensions['.ts'] = (module, filename) => module._compile(ts.transpileModule(fs.readFileSync(filename, 'utf8'), { compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2022, esModuleInterop: true } }).outputText, filename);
const { Client } = require('@modelcontextprotocol/sdk/client');
const { AppDb } = require('../src/electron/store/db.ts');
const { ChatAccessStore } = require('../src/electron/store/chatAccess.ts');
const { ChatPolicy } = require('../src/electron/store/chatPolicy.ts');
const profileFiles = require('../src/electron/store/profileFiles.ts');
const { SecretStore } = require('../src/electron/store/secrets.ts');
const { McpManager } = require('../src/electron/agent/mcp.ts');
const { McpOAuth } = require('../src/electron/services/mcpOAuth.ts');
const { splitConnectionUrl } = require('../src/electron/connectors.ts');
const { ToolsRegistry } = require('../src/electron/agent/registry.ts');
const { buildInternalTools } = require('../src/electron/agent/internalTools.ts');
const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'browser-chat-easy-setup-'));
let passed = 0, failed = 0;
const vault = () => { const values = new Map(); return { get: k => values.get(k), set: (k,v) => values.set(k,v), delete: k => values.delete(k) }; };
let count = 0;
function fixture(config) { const secrets = vault(), file = path.join(dir, `${count++}.json`); if(config) fs.writeFileSync(file,JSON.stringify(config)); return { secrets, file, manager: new McpManager(file,{secrets}) }; }
const secret = (secrets,name='sample') => JSON.parse(secrets.get(`mcp:${name}`) || '{}');
function testCodec(){
 const key=randomBytes(32);
 return {
  encrypt(value){
   const iv=randomBytes(12),cipher=createCipheriv('aes-256-gcm',key,iv);
   const body=Buffer.concat([cipher.update(value,'utf8'),cipher.final()]);
   return Buffer.concat([iv,cipher.getAuthTag(),body]);
  },
  decrypt(value){
   const decipher=createDecipheriv('aes-256-gcm',key,value.subarray(0,12));
   decipher.setAuthTag(value.subarray(12,28));
   return Buffer.concat([decipher.update(value.subarray(28)),decipher.final()]).toString('utf8');
  },
 };
}
async function check(name, fn) { try { await fn(); passed++; console.log('PASS '+name); } catch(error) { failed++; console.error('FAIL '+name+'\n  '+error.message); } }
(async () => {
 await check('ready-made links separate API keys from visible URL', () => {
  const parsed=splitConnectionUrl('https://mcp.tavily.com/mcp/?tavilyApiKey=fixture-key');
  assert.equal(parsed.token,'fixture-key'); assert(!parsed.url.includes('fixture-key'));
 });
 await check('missing Tavily key is setup-needed without starting a process', async () => {
  const {manager}=fixture({servers:{tavily:{transport:'stdio',command:'definitely-not-a-command',args:['tavily-mcp']}}});
  assert.equal((await manager.connectAll()).length,0);assert.equal(manager.list()[0].status,'needs-setup');await manager.close();
 });
 await check('changing remote origin discards legacy environment secrets', () => {
  const {manager,secrets}=fixture({servers:{sample:{transport:'http',url:'https://old.example/mcp',env:{API_KEY:'old-env-secret'}}}});
  manager.save({name:'sample',transport:'http',url:'https://new.example/mcp'});
  assert(!JSON.stringify(secret(secrets)).includes('old-env-secret'));
 });
 await check('changing endpoint path discards old token and OAuth registration', () => {
  const {manager,secrets}=fixture();manager.save({name:'sample',transport:'http',url:'https://host.example/team-a/mcp',token:'team-a-secret'});
  secrets.set('oauth:sample:client','{"client_id":"team-a-client"}');secrets.set('oauth:sample:tokens','{"access_token":"team-a-oauth"}');
  manager.save({name:'sample',transport:'http',url:'https://host.example/team-b/mcp'});
  assert.equal(secret(secrets).token,undefined);assert.equal(secrets.get('oauth:sample:client'),undefined);assert.equal(secrets.get('oauth:sample:tokens'),undefined);
 });
 await check('switching to browser sign-in drops stale query credentials', () => {
  const {manager,secrets}=fixture();manager.save({name:'sample',transport:'http',url:'https://host.example/mcp?api_key=old-query-secret'});
  manager.save({name:'sample',transport:'http',url:'https://host.example/mcp',oauth:true});
  assert(!JSON.stringify(secret(secrets)).includes('old-query-secret'));
 });
 await check('loading legacy URL credentials never exposes them in server views', () => {
  const {manager}=fixture({servers:{sample:{transport:'http',url:'https://host.example/mcp?api_key=legacy-url-secret'}}});
  assert(!JSON.stringify(manager.list()).includes('legacy-url-secret'));
 });
 await check('legacy credentials are moved out of the plaintext config', () => {
  const {manager,file}=fixture({servers:{sample:{transport:'http',url:'https://host.example/mcp?api_key=legacy-url-secret',headers:{Authorization:'Bearer legacy-header-secret'},env:{API_KEY:'legacy-env-secret'}}}});
  manager.loadConfig();assert(!/legacy-(url|header|env)-secret/.test(fs.readFileSync(file,'utf8')));
 });
 await check('legacy custom and lowercase authentication headers leave plaintext config', () => {
  const {manager,file}=fixture({servers:{sample:{transport:'http',url:'https://host.example/mcp',headers:{authorization:'Basic fixture-basic', 'x-api-key':'fixture-header-key'}}}});
  manager.loadConfig();assert(!/fixture-basic|fixture-header-key/.test(fs.readFileSync(file,'utf8')));
 });
 await check('same endpoint saves preserve an existing bearer credential', () => {
  const {manager,secrets}=fixture();manager.save({name:'sample',transport:'http',url:'https://host.example/mcp',token:'kept-token'});manager.save({name:'sample',transport:'http',url:'https://host.example/mcp'});assert.equal(secret(secrets).token,'kept-token');
 });
 await check('Tavily local migration never forwards a key to an unrelated endpoint', () => {
  const {manager,secrets}=fixture({servers:{tavily:{transport:'stdio',command:'npx',args:['tavily-mcp'],env:{TAVILY_API_KEY:'private-tavily-key'}}}});
  manager.save({name:'tavily',provider:'tavily',transport:'http',url:'https://unrelated.example/mcp'});
  assert(!JSON.stringify(secret(secrets,'tavily')).includes('private-tavily-key'));
 });
 for(const [toolName,argName] of [['tavily-search','max_results'],['tavily_search','max_results'],['web_search_exa','numResults']])await check('built-in web search routes through connected '+toolName, async () => {
  const registry=new ToolsRegistry();let received;
  registry.register({name:'mcp__search__'+toolName,description:'Search',
   parameters:{type:'object',properties:{query:{type:'string'},[argName]:{type:'number'}},required:['query']},
   handler:async args=>{received=args;return 'fixture-source';}});
  const search=buildInternalTools({scratch:{},registry}).find(t=>t.name==='web_search');
  registry.register(search);
  const scope=registry.scoped({allows:()=>true,files:()=>[],onFileCreated() {}});
  assert.equal(await scope.invoke('web_search',{query:'fixture query',max_results:3}),'fixture-source');assert.deepEqual(received,{query:'fixture query',[argName]:3});
 });
 await check('failed connector edit preserves its endpoint, enabled state and credentials', () => {
  const {manager,file,secrets}=fixture();
  const prior={name:'sample',transport:'http',url:'https://old.example/mcp',token:'old-fixture-token'};
  manager.save(prior);
  secrets.set('oauth:sample:client','{"client_id":"fixture-client"}');
  const before=fs.readFileSync(file,'utf8'),rename=fs.renameSync;
  fs.renameSync=()=>{throw Error('Fixture config rename failure');};
  try {
   assert.throws(()=>manager.save({...prior,url:'https://new.example/mcp',token:'new-fixture-token'}),/Fixture config rename failure/);
   assert.throws(()=>manager.toggle('sample',false),/Fixture config rename failure/);
   assert.throws(()=>manager.remove('sample'),/Fixture config rename failure/);
  } finally {fs.renameSync=rename;}
  assert.equal(fs.readFileSync(file,'utf8'),before);
  assert.equal(manager.getConfig().servers.sample.url,prior.url);
  assert.equal(manager.getConfig().servers.sample.enabled,true);
  assert.equal(secret(secrets).token,prior.token);
  assert.equal(secrets.get('oauth:sample:client'),'{"client_id":"fixture-client"}');
  assert.equal(fs.readdirSync(dir).some(name=>name.endsWith('.tmp')),false);
 });
 await check('vault flush failure leaves the published connector and its credential unchanged', () => {
  const {manager,file,secrets}=fixture();
  let durableToken,failNext=false;
  secrets.flushSync=()=>{
   if(failNext){failNext=false;throw Error('Fixture vault flush failure');}
   durableToken=secret(secrets).token;
  };
  const prior={name:'sample',transport:'http',url:'https://old.example/mcp',token:'old-fixture-token'};
  manager.save(prior);
  const before=fs.readFileSync(file,'utf8');
  failNext=true;
  assert.throws(()=>manager.save({...prior,url:'https://new.example/mcp',token:'new-fixture-token'}),/Fixture vault flush failure/);
  assert.equal(fs.readFileSync(file,'utf8'),before);
  assert.equal(manager.getConfig().servers.sample.url,prior.url);
  assert.equal(secret(secrets).token,prior.token);
  assert.equal(durableToken,prior.token);
 });
 for(const side of ['old','new','unexpected','relocated','absent','same-endpoint','sync-failure'])await check('connector recovery verifies the '+side+' physical state after an interruption', async () => {
  const tag=count++,file=path.join(dir,`${tag}.json`),dbPath=path.join(dir,`${tag}.sqlite`);
  const codec=testCodec();
  const oldUrl='https://old.example/mcp',newUrl=side==='same-endpoint'?oldUrl:'https://new.example/mcp';
  const db=await new AppDb(dbPath).open(),secrets=new SecretStore(db,codec),manager=new McpManager(file,{secrets});
  const rename=fs.renameSync,syncDirectory=profileFiles.syncDirectory;
  let captured,oldOperation;
  function policyFor(database,mcp){
   const name='mcp__sample__echo',conversationId='fixture-chat';
   const access=new ChatAccessStore(database);
   const policy=new ChatPolicy(access,{
    servers:()=>mcp.list().map(server=>({...server,status:'connected',tools:[{name:'echo',description:'Synthetic echo'}]})),
    schema:()=>({name,description:'Synthetic echo',parameters:{type:'object',properties:{text:{type:'string'}},required:['text']}}),
    generation:key=>mcp.accountGeneration(key)??database.get("SELECT value FROM meta WHERE key = ?",['connectorGeneration:'+key])?.value??'legacy',
    nativeSearchGeneration:()=>undefined,conversationExists:()=>true,
   });
   return {policy,conversationId,name,operation:()=>policy.view(conversationId).operations.find(tool=>tool.name===name)};
  }
  try {
   manager.save({name:'sample',transport:'http',url:oldUrl,token:'synthetic-old-token'});
   secrets.set('oauth:sample:client','{"client_id":"synthetic-old-client"}');
   if(side==='same-endpoint'){
    secrets.delete('mcp-account:sample');
    db.run("INSERT INTO meta(key,value) VALUES(?,?)",['connectorGeneration:sample','legacy-fixture-grant']);
    const {policy,conversationId,name,operation}=policyFor(db,manager);
    oldOperation=operation().key;
    policy.update(conversationId,[oldOperation],[]);
    assert.equal(policy.authority({conversationId}).allows(name,{text:'fixture'}),true);
   }
   secrets.flushSync();
   if(side==='absent')fs.unlinkSync(file);
   fs.renameSync=(source,destination)=>{
    if(destination===file){
     const settings=side==='absent'?null:fs.readFileSync(['old','relocated','same-endpoint'].includes(side)?file:source);
     if(side==='same-endpoint')assert.deepEqual(settings,fs.readFileSync(source));
     captured={vault:fs.readFileSync(dbPath),settings};
    }
    return rename(source,destination);
   };
   const change=()=>manager.save({name:'sample',transport:'http',url:newUrl,token:'synthetic-new-token'});
   if(side==='sync-failure'){
    profileFiles.syncDirectory=()=>{throw Error('Synthetic connector parent sync failure');};
    assert.throws(change,/Synthetic connector parent sync failure/);
    assert.equal(manager.getConfig(),null);
    assert(secrets.hasStored('mcp-config-journal'));
   }else change();
  } finally {fs.renameSync=rename;profileFiles.syncDirectory=syncDirectory;await db.close();}
  assert(captured);
  assert(!captured.settings?.includes('synthetic-new-token'));
  assert(!captured.vault.includes('synthetic-old-token'));
  assert(!captured.vault.includes('synthetic-new-token'));
  // Reopen the physical snapshots as a new session with no in-memory secrets.
  const root=side==='relocated'?fs.mkdtempSync(path.join(dir,'relocated-')):dir;
  const reopenedDb=path.join(root,path.basename(dbPath)),reopenedFile=path.join(root,path.basename(file));
  fs.writeFileSync(reopenedDb,captured.vault);
  if(side==='absent')fs.unlinkSync(reopenedFile);
  else fs.writeFileSync(reopenedFile,side==='unexpected'?JSON.stringify({servers:{sample:{transport:'http',url:'https://third.example/mcp'}}}):captured.settings);
  const recovered=await new AppDb(reopenedDb).open();
  try {
   const vault=new SecretStore(recovered,codec),reopened=new McpManager(reopenedFile,{secrets:vault});
   const receipt=()=>vault.hasStored('mcp-config-journal');
   assert(receipt());
   if(side==='unexpected'){
    assert.throws(()=>reopened.loadConfig(),/requires recovery/);
    assert.equal(reopened.getConfig(),null);
    assert(receipt());
    return;
   }
   if(side==='absent'){
    reopened.initializeConfig(()=>{
     assert.equal(receipt(),false);
     assert.equal(secret(vault).token,'synthetic-old-token');
     return '{"servers":{},"max_tool_calls":8}';
    });
    assert.deepEqual(reopened.list(),[]);
    assert.equal(reopened.getConfig().max_tool_calls,8);
    return;
   }
   const expected=['old','relocated'].includes(side)?{url:oldUrl,token:'synthetic-old-token',client:'{"client_id":"synthetic-old-client"}'}:
     {url:newUrl,token:'synthetic-new-token',client:side==='same-endpoint'?'{"client_id":"synthetic-old-client"}':undefined};
   assert.equal(reopened.loadConfig().servers.sample.url,expected.url);
   assert.equal(secret(vault).token,expected.token);
   assert.equal(vault.get('oauth:sample:client'),expected.client);
   assert.equal(receipt(),false);
   if(side==='same-endpoint'){
    const {policy,conversationId,name,operation}=policyFor(recovered,reopened);
    assert.notEqual(operation().key,oldOperation);
    assert.equal(policy.authority({conversationId}).allows(name,{text:'fixture'}),false);
   }
  } finally {await recovered.close();}
 });
 await check('connector reload retires only the affected live grants after a post-rename sync failure', async () => {
  const tag=count++,file=path.join(dir,`${tag}.json`),dbPath=path.join(dir,`${tag}.sqlite`);
  const db=await new AppDb(dbPath).open(),registry=new ToolsRegistry();
  const manager=new McpManager(file,{secrets:new SecretStore(db,testCodec()),onConnectionInvalidated:names=>registry.remove(names)});
  const names=['sample','sample__other'],name='mcp__sample__echo',other='mcp__sample__other__echo';
  const urls=['https://old.example/mcp','https://other.example/mcp'],replacement='https://new.example/mcp';
  const save=(connector,url)=>manager.save({name:connector,transport:'http',url,token:'synthetic-fixture-key'});
  const conversationId='fixture-chat',seen=[];
  const policy=new ChatPolicy(new ChatAccessStore(db),{
   servers:()=>manager.list(),schema:operation=>registry.specs([operation])[0],
   generation:connector=>manager.accountGeneration(connector),nativeSearchGeneration:()=>undefined,conversationExists:()=>true,
  });
  const choice=operation=>policy.view(conversationId).operations.find(tool=>tool.name===operation);
  const scope=()=>registry.scoped(policy.authority({conversationId}));
  const fetch=global.fetch,syncDirectory=profileFiles.syncDirectory,rename=fs.renameSync;
  global.fetch=async (input,init)=>{
   if(init?.method!=='POST')return new Response(null,{status:405});
   const request=JSON.parse(init.body);
   if(request.id==null)return new Response(null,{status:202});
   let result;
   if(request.method==='initialize')result={protocolVersion:request.params.protocolVersion,capabilities:{tools:{}},serverInfo:{name:'fixture',version:'1'}};
   else if(request.method==='tools/list')result={tools:[{name:'echo',inputSchema:{type:'object',properties:{text:{type:'string'}},required:['text']}}]};
   else{
    assert.equal(request.method,'tools/call');seen.push(new URL(String(input)).origin);
    result={content:[{type:'text',text:'fixture answer'}]};
   }
   return Response.json({jsonrpc:'2.0',id:request.id,result});
  };
  try{
   names.forEach((connector,index)=>save(connector,urls[index]));
   for(const tool of await manager.connectAll())registry.register(tool);
   const prior=choice(name).key,otherGrant=choice(other).key;
   policy.update(conversationId,[prior,otherGrant],[]);
   const existing=scope(),args={text:'fixture'};
   fs.renameSync=(source,destination)=>{if(destination===file)throw Error('Synthetic connector rename failure');return rename(source,destination);};
   assert.throws(()=>save(names[0],replacement),/Synthetic connector rename failure/);
   fs.renameSync=rename;
   assert.equal(choice(name).key,prior);assert.equal(await existing.invoke(name,args),'fixture answer');
   profileFiles.syncDirectory=()=>{throw Error('Synthetic connector parent sync failure');};
   assert.throws(()=>save(names[0],replacement),/Synthetic connector parent sync failure/);
   profileFiles.syncDirectory=syncDirectory;
   assert.equal(registry.has(name),false);assert.equal(registry.has(other),true);
   assert.equal(manager.list().find(server=>server.name===names[0]).url,replacement);
   assert.equal(choice(name),undefined);assert.equal(choice(other).key,otherGrant);
   await assert.rejects(existing.invoke(name,args),/outside the current scope/);
   await assert.rejects(scope().invoke(name,args),/outside the current scope/);
   assert.equal(await existing.invoke(other,args),'fixture answer');
   for(const tool of await manager.connectAll(undefined,undefined,names[0]))registry.register(tool);
   const next=choice(name);
   assert.equal(next.destination,'sample · https://new.example');assert.notEqual(next.key,prior);
   assert.equal(next.allowed,false);
   policy.update(conversationId,[next.key,otherGrant],[]);
   assert.equal(await scope().invoke(name,args),'fixture answer');
   assert.deepEqual(seen,['https://old.example','https://other.example','https://new.example']);
  }finally{
   global.fetch=fetch;profileFiles.syncDirectory=syncDirectory;fs.renameSync=rename;
   await manager.close();await db.close();
  }
 });
 await check('session-only storage preserves the encrypted account at its saved endpoint', async () => {
  const tag=count++,file=path.join(dir,`${tag}.json`),dbPath=path.join(dir,`${tag}.sqlite`),codec=testCodec();
  const db=await new AppDb(dbPath).open();
  try{
   const saved={name:'sample',transport:'http',url:'https://old.example/mcp'};
   const durable=new McpManager(file,{secrets:new SecretStore(db,codec)});
   durable.save({...saved,token:'synthetic-durable'});
   const originalGeneration=durable.accountGeneration(saved.name);
   const temporaryVault=new SecretStore(db),temporary=new McpManager(file,{secrets:temporaryVault});
   assert.throws(()=>temporary.save({...saved,url:'https://new.example/mcp'}),/credentials are unavailable/);
   assert.throws(()=>temporary.remove(saved.name),/credentials are unavailable/);
   temporary.save({...saved,token:'synthetic-temporary'});
   assert.equal(secret(temporaryVault).token,'synthetic-temporary');
   assert.notEqual(temporary.accountGeneration(saved.name),originalGeneration);
   assert.throws(()=>temporary.save({...saved,url:'https://new.example/mcp'}),/credentials are unavailable/);
   assert.throws(()=>temporary.remove(saved.name),/credentials are unavailable/);
   const reopenedVault=new SecretStore(db,codec),reopened=new McpManager(file,{secrets:reopenedVault});
   assert.equal(reopened.loadConfig().servers.sample.url,saved.url);
   assert.equal(reopened.accountGeneration(saved.name),originalGeneration);
   assert.equal(secret(reopenedVault).token,'synthetic-durable');
   const fresh={name:'temporary',transport:'http',url:'https://temporary.example/mcp'};
   temporary.save({...fresh,token:'synthetic-session-only'});
   assert.equal(secret(temporaryVault,fresh.name).token,'synthetic-session-only');
   assert.equal(secret(reopenedVault,fresh.name).token,undefined);
   assert.equal(reopened.accountGeneration(fresh.name),undefined);
  }finally{await db.close();}
 });
 await check('a different encryption key requires reconnect at the saved endpoint before rebinding', async () => {
  const tag=count++,file=path.join(dir,`${tag}.json`),dbPath=path.join(dir,`${tag}.sqlite`);
  const originalCodec=testCodec(),alternateCodec=testCodec();
  const input={name:'sample',transport:'http',url:'https://old.example/mcp'};
  const original=await new AppDb(dbPath).open();
  try{
   const vault=new SecretStore(original,originalCodec);
   new McpManager(file,{secrets:vault}).save({...input,token:'synthetic-original'});
  }finally{await original.close();}
  const beforeSettings=fs.readFileSync(file),beforeVault=fs.readFileSync(dbPath);
  const moved=await new AppDb(dbPath).open();
  try{
   const vault=new SecretStore(moved,alternateCodec),manager=new McpManager(file,{secrets:vault});
   assert.equal(vault.persistent,true);
   assert.equal(vault.hasStored('mcp:sample'),true);
   assert.equal(secret(vault).token,undefined);
   assert.throws(()=>manager.save({...input,url:'https://new.example/mcp',token:'synthetic-unrelated'}),/original credential storage/);
   assert.throws(()=>manager.remove(input.name),/original credential storage/);
   assert.deepEqual(fs.readFileSync(file),beforeSettings);
   assert.deepEqual(fs.readFileSync(dbPath),beforeVault);
   manager.invalidateAccount(input.name);
   manager.save({...input,token:'synthetic-reconnected'});
   const reopenedVault=new SecretStore(moved,alternateCodec);
   assert.equal(secret(reopenedVault).token,'synthetic-reconnected');
   assert.equal(manager.list()[0].url,input.url);
   assert.equal(reopenedVault.hasStored('mcp-config-journal'),false);
   manager.save({...input,url:'https://new.example/mcp',token:'synthetic-rebound'});
   assert.equal(secret(new SecretStore(moved,alternateCodec)).token,'synthetic-rebound');
  }finally{await moved.close();}
 });
 await check('connector diagnostics redact whole credentials before truncation', () => {
  const {manager}=fixture();
  manager.save({name:'sample',transport:'http',url:'https://host.example/mcp',token:'fixture + token'});
  assert.equal(manager.safeError('sample',Error('x'.repeat(495)+'fixture + token')),'x'.repeat(495)+'[hidd');
  assert.equal(manager.safeError('sample',Error('bad fixture%20%2B%20token')),'bad [hidden]');
  assert.equal(manager.safeError('sample',Error('bad fixture+%2B+token')),'bad [hidden]');
 });
 await check('connector shutdown discards tools arriving after close and removes a disconnected client', async () => {
  const {manager}=fixture({servers:{sample:{transport:'http',url:'https://disabled.example/mcp'}}});
  const originalConnect=Client.prototype.connect,originalList=Client.prototype.listTools,originalClose=Client.prototype.close;
  const listing=Promise.withResolvers(),listed=Promise.withResolvers();let active;
  Client.prototype.connect=async function(){active=this;};
  Client.prototype.listTools=async ()=>{listed.resolve();return listing.promise;};
  Client.prototype.close=async function(){this.onclose?.();};
  try {
   const running=manager.connectAll();await listed.promise;
   await manager.close();
   const tools={tools:[{name:'fixture',inputSchema:{type:'object'}}]};
   listing.resolve(tools);
   assert.deepEqual(await running,[]);
   const [tool]=await manager.connectAll();
   active.onclose();
   assert.equal(manager.list()[0].status,'unavailable');
   await assert.rejects(()=>tool.handler({}, {allows:()=>true}),/no longer available/);
  } finally {
   await manager.close();
   Client.prototype.connect=originalConnect;Client.prototype.listTools=originalList;Client.prototype.close=originalClose;
  }
 });
 await check('canceling browser sign-in promptly rejects its waiter', async () => {
  const oauth=new McpOAuth('cancel',vault(),true,async()=>{});
  try{await oauth.listen();const pending=oauth.waitCode();oauth.close();await assert.rejects(pending,/cancel/i);}finally{oauth.close();}
 });
 console.log(`\n${passed} easy-setup checks passed; ${failed} failed`);process.exitCode=failed?1:0;
})().finally(()=>fs.rmSync(dir,{recursive:true,force:true}));
