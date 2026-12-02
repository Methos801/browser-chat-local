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
  registry.register({name:'mcp__search__'+toolName,description:'Search',parameters:{},handler:async args=>{received=args;return 'fixture-source';}});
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
 for(const side of ['old','new','unexpected'])await check('connector recovery verifies the '+side+' physical JSON after a crash', async () => {
  const tag=count++,file=path.join(dir,`${tag}.json`),dbPath=path.join(dir,`${tag}.sqlite`);
  const key=randomBytes(32),codec={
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
  const oldUrl='https://old.example/mcp',newUrl='https://new.example/mcp';
  const db=await new AppDb(dbPath).open(),secrets=new SecretStore(db,codec),manager=new McpManager(file,{secrets});
  const rename=fs.renameSync;let captured;
  try {
   manager.save({name:'sample',transport:'http',url:oldUrl,token:'synthetic-old-token'});
   secrets.set('oauth:sample:client','{"client_id":"synthetic-old-client"}');
   secrets.flushSync();
   fs.renameSync=(source,destination)=>{
    if(destination===file)captured={vault:fs.readFileSync(dbPath),settings:fs.readFileSync(side==='old'?file:source)};
    return rename(source,destination);
   };
   manager.save({name:'sample',transport:'http',url:newUrl,token:'synthetic-new-token'});
  } finally {fs.renameSync=rename;await db.close();}
  assert(captured);
  assert(!captured.settings.includes('synthetic-new-token'));
  assert(!captured.vault.includes('synthetic-old-token'));
  assert(!captured.vault.includes('synthetic-new-token'));
  // Reopen the physical snapshots as a new session with no in-memory secrets.
  fs.writeFileSync(dbPath,captured.vault);
  fs.writeFileSync(file,side==='unexpected'?JSON.stringify({servers:{sample:{transport:'http',url:'https://third.example/mcp'}}}):captured.settings);
  const recovered=await new AppDb(dbPath).open();
  try {
   const vault=new SecretStore(recovered,codec),reopened=new McpManager(file,{secrets:vault});
   const receipt=()=>recovered.get("SELECT key FROM meta WHERE key LIKE 'secret:mcp-config-journal:%'");
   assert(receipt());
   if(side==='unexpected'){
    assert.throws(()=>reopened.loadConfig(),/requires recovery/);
    assert.equal(reopened.getConfig(),null);
    assert(receipt());
    return;
   }
   const expected=side==='old'?{url:oldUrl,token:'synthetic-old-token',client:'{"client_id":"synthetic-old-client"}'}:
     {url:newUrl,token:'synthetic-new-token',client:undefined};
   assert.equal(reopened.loadConfig().servers.sample.url,expected.url);
   assert.equal(secret(vault).token,expected.token);
   assert.equal(vault.get('oauth:sample:client'),expected.client);
   assert.equal(receipt(),undefined);
  } finally {await recovered.close();}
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
