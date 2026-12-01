/** Exercise the real Electron window + preload + React composer against a mock backend. */
const {app,BrowserWindow,dialog,shell,session}=require('electron');
const {mkdtempSync,writeFileSync,rmSync,mkdirSync,readdirSync,realpathSync,existsSync}=require('node:fs');
const {createHash}=require('node:crypto');
const {DatabaseSync}=require('node:sqlite');
const {tmpdir}=require('node:os');
const {join,resolve,dirname}=require('node:path');
const assert=require('node:assert/strict');
const http=require('node:http');
const migrated = process.argv.includes('--migrated') || process.env.BROWSER_CHAT_MIGRATED==='1';
require('./fixtures/electron-errors.cjs').installElectronErrors(migrated ? 'Migrated Chat' : 'Fresh Chat');
const {createLegacyProfile,readLegacyRows,verifyLegacyProfile}=require('./fixtures/legacy-profile.cjs');
const legacy=migrated?createLegacyProfile():undefined;
const frozen=legacy && readLegacyRows(legacy.databasePath);
if(legacy)verifyLegacyProfile(legacy.directory);
const dir=legacy?.directory ?? mkdtempSync(join(tmpdir(),'browser-chat-desktop-'));
app.setPath('userData',dir);
process.env.BROWSER_CHAT_MCP_CONFIG=join(dir, migrated?'mcp.config.json':'mcp.json');
if(!migrated)writeFileSync(process.env.BROWSER_CHAT_MCP_CONFIG,'{"servers":{}}');
let passed=0;
const modelBodies=[], connectorCalls=[], externalAttempts=[];
let modelListings=0, signInOpens=0;
const loopback = url => ['127.0.0.1','localhost','[::1]'].includes(url.hostname);
shell.openExternal=async raw=>{const url=new URL(raw);if(!loopback(url)){externalAttempts.push(url.origin);throw Error('External sign-in blocked by desktop fixture');}if(url.pathname==='/auth/authorize'){signInOpens++;const redirect=new URL(url.searchParams.get('redirect_uri'));redirect.searchParams.set('code','fixture-code');redirect.searchParams.set('state',url.searchParams.get('state'));await fetch(redirect);}};
const {copyFileSync,readFileSync}=require('node:fs');
const skillFile=join(dir,'SKILL.md');
writeFileSync(skillFile,'---\nname: fixture-review\ndescription: Review fixture notes and list factual gaps.\n---\nRead the supplied notes. List confirmed facts and unanswered questions.');
const originalFetch=global.fetch;
global.fetch=(input,options)=>{const url=input instanceof Request?input.url:String(input);if(url==='https://skills.example.test/SKILL.md')return Promise.resolve(new Response(require('node:fs').readFileSync(skillFile,'utf8')));if(url==='https://skills.example.test/large.md')return Promise.resolve(new Response('x'.repeat(61000)));const target=new URL(url);if(!loopback(target)){externalAttempts.push(target.origin);throw Error('External host blocked by desktop fixture: '+target.hostname);}return originalFetch(input,options);};
let nextImport=null, nextSave=null;
const originalSave=dialog.showSaveDialog;
dialog.showSaveDialog=async(...args)=>nextSave?{canceled:false,filePath:nextSave}:originalSave(...args);
const originalOpen=dialog.showOpenDialog;
const rollbackChoices=[];
dialog.showOpenDialog=async(...args)=>{
 if(args.at(-1)?.title==='Choose a folder for the rollback copies'){
  assert.deepEqual(args.at(-1).properties,['openDirectory','createDirectory']);
  assert.ok(rollbackChoices.length,'Unexpected rollback chooser');
  return rollbackChoices.shift();
 }
 return nextImport?{canceled:false,filePaths:[nextImport]}:originalOpen(...args);
};
const check=(name,test)=>{assert(test,name);passed++;console.log('  ✓ '+name);};
const delay=ms=>new Promise(r=>setTimeout(r,ms));
const server=http.createServer(async(req,res)=>{
 if(req.url.endsWith('/models')){modelListings++;return res.end(JSON.stringify({data:[{id:'desktop-mock',name:'Desktop mock'}]}));}
 if(req.url.endsWith('/api/tags')){res.statusCode=404;return res.end('{}');}
 let raw='';for await(const c of req)raw+=c;
 const base=`http://127.0.0.1:${server.address().port}`;
 const json=(data,status=200,headers={})=>{res.writeHead(status,{'content-type':'application/json',...headers});res.end(JSON.stringify(data));};
 if(req.url.startsWith('/.well-known/oauth-protected-resource'))return json({resource:base+'/oauth-mcp',authorization_servers:[base+'/auth'],scopes_supported:['tools']});
 if(req.url.startsWith('/.well-known/oauth-authorization-server')||req.url.startsWith('/.well-known/openid-configuration'))return json({issuer:base+'/auth',authorization_endpoint:base+'/auth/authorize',token_endpoint:base+'/auth/token',registration_endpoint:base+'/auth/register',response_types_supported:['code'],grant_types_supported:['authorization_code','refresh_token'],code_challenge_methods_supported:['S256'],token_endpoint_auth_methods_supported:['none']});
 if(req.url==='/auth/register')return json({...JSON.parse(raw),client_id:'desktop-client'},201);
 if(req.url==='/auth/token')return json({access_token:'desktop-oauth-token',token_type:'Bearer',expires_in:3600});
 if(req.url==='/oauth-mcp'&&req.headers.authorization!=='Bearer desktop-oauth-token')return json({error:'unauthorized'},401,{'www-authenticate':`Bearer resource_metadata="${base}/.well-known/oauth-protected-resource/oauth-mcp"`});
 if(req.url==='/mcp'||req.url==='/oauth-mcp'){
   if(req.method==='GET'){res.writeHead(405).end();return;}
   const body=JSON.parse(raw||'{}');if(!('id' in body)){res.writeHead(202).end();return;}
   let result={};
   if(body.method==='initialize')result={protocolVersion:body.params.protocolVersion,capabilities:{tools:{}},serverInfo:{name:'desktop-tools',version:'1'}};
   if(body.method==='tools/list')result={tools:[{name:'echo',description:'Echo desktop test text',inputSchema:{type:'object',properties:{text:{type:'string'}}}}]};
   if(body.method==='tools/call'){connectorCalls.push({tool:body.params.name,args:body.params.arguments});result={content:[{type:'text',text:body.params.arguments.text}]};}
   res.writeHead(200,{'content-type':'application/json'});res.end(JSON.stringify({jsonrpc:'2.0',id:body.id,result}));return;
 }
 const b=JSON.parse(raw);modelBodies.push(b);
 if(!b.stream)return res.end(JSON.stringify({choices:[{message:{content:'pong'}}]}));
 res.writeHead(200,{'content-type':'text/event-stream'});
 const user=b.messages.filter(m=>m.role==='user').at(-1)?.content??'';
 const summary=b.messages.some(m=>m.role==='system'&&typeof m.content==='string'&&m.content.startsWith('Choose up to eight useful earlier assistant replies'));
 if(!summary&&user==='Use the echo operation for this test'&&!b.messages.some(m=>m.role==='tool'&&m.content==='desktop connector marker')){
  const call={index:0,id:'echo-marker',type:'function',function:{name:'mcp__ui-tools__echo',arguments:JSON.stringify({text:'desktop connector marker'})}};
  res.end('data: '+JSON.stringify({choices:[{delta:{tool_calls:[call]}}]})+'\n\ndata: [DONE]\n\n');return;
 }
 const ext=String(user).includes('Create a test PDF')?'pdf':'docx';
 if(!summary&&/Create a test (output document|PDF)/.test(user)&&!b.messages.some(m=>m.role==='tool'&&String(m.content).includes('ui-output.'+ext))){
  res.end('data: '+JSON.stringify({choices:[{delta:{tool_calls:[{index:0,id:'output-'+ext,type:'function',function:{name:'document_assemble',arguments:JSON.stringify({name:'ui-output.'+ext,text:'# Desktop export\nReadable output with facts & Unicode: café.'})}}]}}]})+'\n\ndata: [DONE]\n\n');return;
 }
 const text=summary?'{"keep":[]}':'Desktop end-to-end reply';
 if(String(user).includes('Show activity')){
  res.write('data: '+JSON.stringify({choices:[{delta:{reasoning_content:'PRIVATE_REASONING_FIXTURE_MUST_NOT_RENDER'}}]})+'\n\n');
  setTimeout(()=>res.end('data: '+JSON.stringify({choices:[{delta:{content:text}}]})+'\n\ndata: [DONE]\n\n'),900);return;
 }
 res.end('data: '+JSON.stringify({choices:[{delta:{content:text}}]})+'\n\ndata: [DONE]\n\n');
});
const deadline=setTimeout(()=>{console.error('Desktop test timed out');app.exit(1);},90000);
(async()=>{
 await new Promise(r=>server.listen(0,'127.0.0.1',r));
 await app.whenReady();
 session.defaultSession.webRequest.onBeforeRequest({urls:['http://*/*','https://*/*']},(details,callback)=>{
  const url=new URL(details.url);if(!loopback(url))externalAttempts.push(url.origin);
  callback({cancel:!loopback(url)});
 });
 const windowPromise=new Promise(r=>app.once('browser-window-created',(_e,w)=>r(w)));
 require(process.env.BROWSER_CHAT_SMOKE_MAIN ? resolve(process.env.BROWSER_CHAT_SMOKE_MAIN) : '../dist/main.js');
 const win=await windowPromise;
 const js=code=>win.webContents.executeJavaScript(code,true);
 const wait=async fn=>{for(let i=0;i<120;i++){if(await js(fn))return;await delay(100);}throw Error('UI wait timed out: '+fn);};
 const click=async text=>{await wait(`Array.from(document.querySelectorAll('button')).some(b=>b.textContent.trim()===${JSON.stringify(text)})`);await js(`Array.from(document.querySelectorAll('button')).find(b=>b.textContent.trim()===${JSON.stringify(text)}).click()`);await delay(60);};
 const rowFor = name => `Array.from(document.querySelectorAll('.connection-row')).find(card=>card.querySelector('h3')?.textContent===${JSON.stringify(name)})`;
 const rowButton = async(name,label) => {
  const button=`Array.from((${rowFor(name)})?.querySelectorAll('button')??[]).find(b=>b.textContent===${JSON.stringify(label)})`;
  await wait(`!!(${button})`);await js(`(${button}).click()`);await delay(60);
 };
 const artifacts=join(__dirname,'..','artifacts',...(migrated?['migrated']:[]));mkdirSync(artifacts,{recursive:true});
 const capture=async name=>writeFileSync(join(artifacts,name),(await win.webContents.capturePage()).toPNG());
 win.webContents.on('console-message',(_e,...args)=>console.log('[renderer]',...args));
 if(win.webContents.isLoading())await new Promise(r=>win.webContents.once('did-finish-load',r));
 await delay(400);
 await capture('01-start.png');
 check('real window loads the renderer and preload',await js('!!window.browserChat && !!document.querySelector(".app")'));
 if(!migrated)check('fresh installs expose 40K context and 16K output through real IPC',await js('window.browserChat.getSettings().then(s=>s.automatic && s.contextTokens===40960 && s.maxOutputTokens===16384)'));
 if(migrated){
  const initial=await js(`(async()=>({settings:await browserChat.getSettings(),connections:await browserChat.listConnections(),
    history:await browserChat.listConversations(),skills:await browserChat.listSkills(),facts:await browserChat.listFacts(),
    connectors:await browserChat.listMcpServers(),files:await browserChat.listFiles()}))()`);
  const previousSettings=JSON.parse(frozen.skills.find(row=>row.name==='settings').config_json);
  for(const [key,value] of Object.entries(previousSettings))assert.deepEqual(initial.settings[key],value,key);
  check('migration preserves manual model settings and the earlier fact',initial.facts.some(f=>f.scope==='legacy'&&f.text===frozen.facts[0].text));
  const original=frozen.connections[0], saved=initial.connections.find(c=>c.id===original.id);
  check('old model identity and catalog remain available offline',saved?.url===original.url && saved.name===original.name &&
    JSON.stringify(saved.models)===original.models_json);
  for(const row of frozen.skills.filter(s=>s.name.startsWith('library:'))){
    const definition=JSON.parse(row.config_json), actual=initial.skills.find(s=>s.id===definition.id);
    assert.equal(actual.enabled,Boolean(row.enabled));assert.equal(actual.instructions,definition.instructions);
  }
  check('custom skill and disabled starter survive opening the real desktop',initial.skills.some(s=>s.id==='atlas-notes')&&
    initial.skills.find(s=>s.id==='web-research').enabled===false);
  check('disabled connector and unassigned scratch files remain available locally',initial.connectors.some(c=>c.name==='atlas-reference'&&!c.enabled)&&
    initial.files.map(f=>f.name).sort().join(',')==='minutes.md,unassigned.txt');
  for(const row of frozen.conversations){
    const found=initial.history.find(c=>c.id===row.id), old=frozen.messages.filter(m=>m.conversation_id===row.id).map(m=>JSON.parse(m.json));
    assert.deepEqual([found.title,found.connectionId,found.modelId,found.createdAt,found.updatedAt],[row.title,row.connection_id,row.model_id,row.created_at,row.updated_at]);
    const branch=await js(`browserChat.loadBranch(${JSON.stringify(row.id)})`);assert.equal(branch.branches.length,1);
    assert.deepEqual(branch.messages.map(m=>m.message),old);
  }
  const order=frozen.conversations.slice().sort((a,b)=>b.updated_at.localeCompare(a.updated_at)).map(row=>row.id);
  assert.deepEqual(initial.history.map(c=>c.id),order);
  const old=frozen.conversations.find(c=>c.title==='Atlas reference review');
  await wait(`Array.from(document.querySelectorAll('.history-item')).some(c=>c.textContent.includes('Atlas reference review'))`);
  await js(`Array.from(document.querySelectorAll('.history-item')).find(c=>c.textContent.includes('Atlas reference review')).click()`);
  await wait(`document.querySelector('.history-item.active')?.textContent.includes('Atlas reference review')`);
  const recap=JSON.parse(frozen.meta.find(m=>m.key==='context:'+old.id).value);
  await wait(`browserChat.contextPreview({connectionId:${JSON.stringify(old.connection_id)},modelId:${JSON.stringify(old.model_id)},conversationId:${JSON.stringify(old.id)},messages:${JSON.stringify(frozen.messages.filter(m=>m.conversation_id===old.id).map(m=>JSON.parse(m.json)))}}).then(r=>r.summary===${JSON.stringify(recap.summary)})`);
  await delay(300);
  await js(`document.querySelector('button[aria-label="Conversation context"]').click()`);
  await wait(`document.querySelector('[role=dialog]')?.innerText.includes(${JSON.stringify(recap.summary)})`);
  check('legacy history renders and the original recap applies to its exact preserved prefix',externalAttempts.length===0);
  await capture('00-migrated-history.png');await click('Close');
 }
 const url=`http://127.0.0.1:${server.address().port}/v1`;
 await js(`Array.from(document.querySelectorAll('button')).find(b=>b.textContent.trim()==='+ add').click()`);await delay(50);
 await js(`Array.from(document.querySelectorAll('button')).find(b=>b.textContent==='LM Studio').click()`);await delay(50);
 await js(`document.getElementById('connection-name').focus();document.getElementById('connection-name').select()`);
 await win.webContents.insertText('Desktop test');
 await js(`document.getElementById('connection-url').focus();document.getElementById('connection-url').select()`);
 await win.webContents.insertText(url);await delay(50);
 await capture('02-connect.png');
 await js(`Array.from(document.querySelectorAll('button')).find(b=>b.textContent.trim()==='Connect server').click()`);
 await wait(`document.querySelector('.conn.active .conn-name')?.innerText==='Desktop test'`);
 check('connection preset and form connect through context-isolated IPC',modelListings>=1);
 win.webContents.reload();await new Promise(r=>win.webContents.once('did-finish-load',r));
 await wait(`Array.from(document.querySelectorAll('.conn-name')).some(c=>c.textContent==='Desktop test')`);
 await js(`Array.from(document.querySelectorAll('.conn-name')).find(c=>c.textContent==='Desktop test').closest('.conn').click()`);
 await wait(`document.querySelector('select[aria-label="Model"]')?.value==='desktop-mock'`);
 check('saved connection and model populate on reload',await js('document.querySelector("select[aria-label=Model]").value === "desktop-mock"'));
 const startsBefore=modelBodies.length;assert.equal(startsBefore,0);
 const baselineConnectorCount=(await js('browserChat.listMcpServers()')).length;
 const initialSkillCount=(await js('browserChat.listSkills()')).length;
 await js(`document.querySelector('textarea').focus()`);
 await win.webContents.insertText('Desktop persistence question');
 await delay(50);
 await js(`Array.from(document.querySelectorAll('button')).find(b=>b.textContent.trim()==='Send').click()`);
 for(let i=0;i<60;i++){if(await js('document.body.innerText.includes("Desktop end-to-end reply") && !document.querySelector(".spinner")'))break;await delay(100);}
 await capture('03-chat.png');

 check('composer receives completion and exits streaming',await js('document.body.innerText.includes("Desktop end-to-end reply") && !document.querySelector(".spinner")'));
 const targetId=await js(`browserChat.listConnections().then(rows=>rows.find(c=>c.name==='Desktop test').id)`);
 const conversations=await js(`browserChat.listConversations(${JSON.stringify(targetId)})`);
 check('first send automatically creates titled history',conversations.length===1&&conversations[0].title==='Desktop persistence question');
 const messages=await js(`window.browserChat.loadConversation(${JSON.stringify(conversations[0].id)})`);
 check('both user prompt and final reply persist through IPC',messages.length===2&&messages[1].content==='Desktop end-to-end reply');
 const activity=await js(`browserChat.runActivity(${JSON.stringify(conversations[0].id)})`);
 check('ordinary Chat sends one model request and starts no optional operation',modelBodies.length===startsBefore+1 && connectorCalls.length===0 &&
   activity.length===1 && activity[0].state==='completed' && activity[0].effects.length===1 && activity[0].effects[0].kind==='model' &&
   messages.map(m=>m.role).join(',')==='user,assistant');
 await js(`(()=>{const button=Array.from(document.querySelectorAll('button')).find(b=>b.textContent==='Settings & memory');button.focus();button.click();})()`);await delay(100);
 await capture('04-settings.png');
 check('settings show the saved mode without exposing advanced controls',await js(`document.querySelector("[role=dialog]").innerText.includes(${JSON.stringify(migrated?'manual limits':'Ready to chat')}) && !document.querySelector("[role=dialog] input[type=number]")`));
 await js(`Array.from(document.querySelectorAll('button')).find(b=>b.textContent==='Optimize automatically').click()`);
 for(let i=0;i<30;i++){if(await js('document.querySelector("[role=status]")?.innerText.includes("Automatic settings are ready")'))break;await delay(100);}
 check('Optimize automatically saves an adaptive configuration',await js('window.browserChat.getSettings().then(s=>s.automatic && s.contextTokens >= 2048 && s.maxOutputTokens <= s.contextTokens/2)'));
 await capture('04-settings.png');
 await js(`Array.from(document.querySelectorAll('button')).find(b=>b.textContent==='Advanced settings').click()`);await delay(50);
 check('manual limits remain available behind Advanced',await js('!!document.querySelector("[role=dialog] input[type=number]")'));
 const listingsBeforeRefresh=modelListings;
 await click('Refresh models');
 await wait(`document.querySelector('[role=status]')?.innerText.includes('model found on the selected connection')`);
 check('explicit refresh discovers the selected loopback model exactly once',modelListings===listingsBeforeRefresh+1);
 await click('Hide advanced settings');
 await click('Recovery');
 const availability=await js('browserChat.rollbackAvailability()');
 const rollbackButton="Array.from(document.querySelectorAll('button')).find(b=>b.textContent==='Export rollback copies')";
 await wait(`!!(${rollbackButton}) && !document.querySelector('[role=dialog]')?.innerText.includes('Checking the original backup')`);
 const rollbackEnabled=await js(`!(${rollbackButton}).disabled`);
 check('Recovery shows eligibility and explains an unavailable original backup',availability.available===migrated && rollbackEnabled===migrated &&
   (migrated || (typeof availability.reason==='string' && availability.reason.length>0 && await js(`document.querySelector('[role=dialog]').innerText.includes(${JSON.stringify(availability.reason)})`))));
 if(migrated){
  const parent=mkdtempSync(join(realpathSync(tmpdir()),'browser-chat-ui-rollback-'));
  try{
   // Both dialog responses go through the real renderer, preload and main command.
   rollbackChoices.push({canceled:true,filePaths:[]});
   await click('Export rollback copies');
   await wait(`(${rollbackButton})?.disabled===false`);
   check('canceling the native Recovery chooser creates no export',rollbackChoices.length===0 && readdirSync(parent).length===0);

   rollbackChoices.push({canceled:false,filePaths:[parent]});
   await click('Export rollback copies');
   await wait(`document.querySelector('[role=status]')?.innerText.includes('Rollback copies and handoff saved to ')`);
   assert.equal(rollbackChoices.length,0);
   const children=readdirSync(parent,{withFileTypes:true});
   assert.equal(children.length,1);assert.ok(children[0].isDirectory());
   const bundle=join(parent,children[0].name);
   assert.ok((await js("document.querySelector('[role=status]').innerText")).endsWith(bundle));
   assert.ok(!existsSync(join(bundle,'INCOMPLETE.txt')));
   const manifest=JSON.parse(readFileSync(join(bundle,'manifest.json'),'utf8'));
   assert.deepEqual([manifest.format,manifest.legacy.schema,manifest.current.schema],[1,1,2]);
   assert.deepEqual([manifest.legacy.directory,manifest.current.directory],['legacy-v1','current-v2']);
   assert.match(manifest.verifiedV1ManifestSha256,/^[a-f0-9]{64}$/);
   const sha256=bytes=>createHash('sha256').update(bytes).digest('hex');
   for(const part of [manifest.legacy,manifest.current]){
    assert.equal(part.database,'browser-chat.sqlite');
    const record=part.files.find(f=>f.name===part.database);
    const bytes=readFileSync(join(bundle,part.directory,part.database));
    assert.equal(bytes.length,record.size);assert.equal(sha256(bytes),record.sha256);
   }
   assert.deepEqual(manifest.portable.map(f=>f.name).sort(),['artifacts.json','conversations.json','handoff.md']);
   for(const file of manifest.portable)assert.equal(sha256(readFileSync(join(bundle,file.name))),file.sha256);
   verifyLegacyProfile(join(bundle,'legacy-v1'));
   const db=new DatabaseSync(join(bundle,'current-v2','browser-chat.sqlite'),{readOnly:true});
   try{
    assert.equal(db.prepare('PRAGMA integrity_check').get().integrity_check,'ok');
    assert.equal(db.prepare("SELECT value FROM meta WHERE key='schema_version'").get().value,'2');
    assert.equal(db.prepare('SELECT title FROM conversations WHERE id=?').get(conversations[0].id).title,conversations[0].title);
    assert.deepEqual(db.prepare('SELECT json FROM branch_transcript WHERE session_id=? ORDER BY position').all(conversations[0].id).map(r=>JSON.parse(r.json)),messages);
   }finally{db.close();}
   const archived=JSON.parse(readFileSync(join(bundle,'conversations.json'),'utf8')).sessions.find(s=>s.id===conversations[0].id);
   assert.equal(archived.origin,'post-upgrade');assert.deepEqual(archived.branches[0].messages.map(m=>m.message),messages);
   const handoff=readFileSync(join(bundle,'handoff.md'),'utf8');
   check('Recovery exports verified old and current databases and the new chat in portable history and handoff',
     handoff.includes(conversations[0].title) && handoff.includes('legacy-v1/') && handoff.includes('current-v2/'));
  }finally{
   const actual=realpathSync(parent);
   assert.equal(actual,parent);assert.equal(dirname(actual),realpathSync(tmpdir()));
   rmSync(actual,{recursive:true});
  }
 }
 win.focus();win.webContents.focus();
 win.webContents.sendInputEvent({type:'keyDown',keyCode:'Escape'});
 win.webContents.sendInputEvent({type:'keyUp',keyCode:'Escape'});
 await wait("!document.querySelector('[role=dialog]')");
 check('Escape closes Recovery and restores keyboard focus to Settings',await js("document.activeElement?.textContent.trim()==='Settings & memory'"));
 await click('Export chat');
 await wait(`browserChat.listFiles(${JSON.stringify(conversations[0].id)}).then(rows=>rows.some(f=>f.name.endsWith('.md')))`);
 const exported=await js(`browserChat.listFiles(${JSON.stringify(conversations[0].id)}).then(rows=>rows.find(f=>f.name.endsWith('.md')))`);
 const exportedText=readFileSync(exported.path,'utf8');
 check('Export chat writes the visible prompt and answer into a Markdown document',exportedText.includes('## user\n\nDesktop persistence question')&&exportedText.includes('## assistant\n\nDesktop end-to-end reply'));

 const fill=async(selector,text)=>{await js(`document.querySelector(${JSON.stringify(selector)}).focus();document.querySelector(${JSON.stringify(selector)}).select()`);await win.webContents.insertText(text);await delay(40);};
 const send=async text=>{await fill('textarea[aria-label="Message"]',text);await click('Send');await wait('!document.querySelector(".spinner")');};
 const serviceBase=process.env.BROWSER_CHAT_SMOKE_MAIN?require('node:path').dirname(resolve(process.env.BROWSER_CHAT_SMOKE_MAIN)):join(__dirname,'..','dist');
 const bundledRunner=require(join(serviceBase,'services/localRunner')).localRunner(dir);
 const runCommand=bundledRunner('npx',['--version'],{...process.env,PATH:''});
 const npmRun=await require('node:util').promisify(require('node:child_process').execFile)(runCommand.command,runCommand.args,{env:runCommand.env,timeout:15000});
 check('desktop uses bundled npm without a system Node/npx installation',/\d+\.\d+\.\d+/.test(npmRun.stdout));
 const localManager=new (require(join(serviceBase,'agent/mcp')).McpManager)(join(dir,'runtime-mcp.json'),{runner:bundledRunner});
 localManager.save({name:'node-runtime',transport:'stdio',command:'node',args:[join(__dirname,'mock-mcp.cjs')],enabled:true});
 const localTools=await localManager.connectAll();
 check('local MCP runs using the actual Electron Node runtime',localTools.some(t=>t.name==='mcp__node-runtime__mock_add'));
 await localManager.close();
 await click('Tools & MCP');
 check('Tools opens a focused connector library',await js('document.querySelector("[role=dialog]").getAttribute("aria-label")==="Connectors" && document.querySelectorAll(".connector-tile").length===7'));
 await capture('easy-01-discover.png');
 await js(`Array.from(document.querySelectorAll('.connector-tile')).find(b=>b.innerText.includes('Tavily')).click()`);await delay(100);
 check('Tavily defaults to browser sign-in without command fields',await js('document.querySelector("[role=dialog]").innerText.includes("Sign in and connect") && !Array.from(document.querySelectorAll("input")).some(i=>i.getAttribute("aria-label")==="Server command")'));
 await capture('easy-02-tavily.png');await click('Use a key or link');await click('Connect tools');
 check('missing Tavily key stays in setup with an actionable prompt',await js('document.querySelector("[role=alert]")?.innerText.includes("Paste your API key")')&&(await js('window.browserChat.listMcpServers()')).length===baselineConnectorCount);
 await capture('easy-03-key-needed.png');await click('All connectors');
 await js(`window.browserChat.saveMcpServer({name:'tavily',transport:'stdio',command:'npx',args:['-y','tavily-mcp'],env:{TAVILY_API_KEY:'YOUR_API_KEY'},enabled:false})`);
 await js(`Array.from(document.querySelectorAll('.segmented button')).find(b=>b.textContent.includes('Your connections')).click()`);await wait(`(${rowFor('Tavily')})?.innerText.includes("Finish setup")`);
 await click('Finish setup');check('legacy incomplete Tavily opens guided repair',await js('document.querySelector(".setup-heading").innerText.includes("Tavily") && !Array.from(document.querySelectorAll("textarea")).some(i=>i.getAttribute("aria-label")==="Server arguments")'));
 await js(`window.browserChat.removeMcpServer('tavily')`);await click('All connectors');await click('Paste MCP link');
 await fill('input[aria-label="MCP server URL"]',`http://127.0.0.1:${server.address().port}/mcp`);
 await js('document.querySelector(".setup-advanced").open=true');await fill('input[aria-label="MCP display name"]','ui-tools');await click('Sign in and connect');
 await wait(`(${rowFor('ui-tools')})?.querySelector(".health-pill")?.textContent==="Connected"`);
 check('pasted MCP link connects and discovers tools without restart',await js(`(${rowFor('ui-tools')})?.innerText.includes("1 tools ready")`));
 await capture('feature-02-tools.png');await capture('easy-04-connected.png');
 await js(`(${rowFor('ui-tools')}).querySelector('details').open=true`);
 check('tool descriptions are accessible under Manage connection',await js(`(${rowFor('ui-tools')}).innerText.includes("Echo desktop test text")`));
 await rowButton('ui-tools','Disable');await wait(`(${rowFor('ui-tools')})?.querySelector(".health-pill")?.textContent==="Paused"`);
 check('MCP Disable takes effect from the UI',await js(`(${rowFor('ui-tools')})?.querySelector(".health-pill")?.textContent==="Paused"`));
 await rowButton('ui-tools','Enable');await wait(`(${rowFor('ui-tools')})?.querySelector(".health-pill")?.textContent==="Connected"`);
 await click('Paste MCP link');await fill('input[aria-label="MCP server URL"]',`http://127.0.0.1:${server.address().port}/oauth-mcp`);await js('document.querySelector(".setup-advanced").open=true');await fill('input[aria-label="MCP display name"]','oauth-test');await click('Sign in and connect');
 await wait('Array.from(document.querySelectorAll(".connection-row")).some(c=>c.innerText.includes("oauth-test")&&c.innerText.includes("1 tools ready"))');
 check('first Connect action completes browser OAuth without a second reconnect',signInOpens===1);
 await js(`window.browserChat.removeMcpServer('oauth-test')`);await click('Close');
 await click('Skills');check('Skills displays every saved skill including eight starters',await js(`document.querySelectorAll(".skill-card").length === ${initialSkillCount}`)&&
   (await js('browserChat.listSkills()')).filter(s=>s.builtIn).length===8);
 await capture('feature-03-skills.png');
 await click('Add skill');await click('Paste skill link');await fill('input[aria-label="Skill link"]','https://skills.example.test/SKILL.md');await click('Review skill link');await wait('document.querySelector(".editor-card")?.innerText.includes("fixture-review")');
 check('pasted skill link opens review without silently installing',!(await js('window.browserChat.listSkills()')).some(s=>s.id==='fixture-review'));
 check('skill links reject insecure URLs before fetching',await js(`window.browserChat.previewSkillUrl('http://skills.example.test/SKILL.md').then(()=>false,e=>e.message.includes('HTTPS'))`));
 check('skill link imports enforce bounded download size',await js(`window.browserChat.previewSkillUrl('https://skills.example.test/large.md').then(()=>false,e=>e.message.includes('too large'))`));
 await capture('easy-05-skill-link.png');await click('Cancel import');nextImport=skillFile;await click('Import SKILL.md');await wait('document.querySelector(".editor-card")?.innerText.includes("fixture-review")');nextImport=null;
 check('skill import previews instructions before persistence',!(await js('window.browserChat.listSkills()')).some(s=>s.id==='fixture-review'));
 await capture('feature-04-import.png');await click('Add and enable skill');await wait(`document.querySelectorAll(".skill-card").length === ${initialSkillCount+1}`);
 check('reviewed skill import becomes available in the library',(await js('window.browserChat.listSkills()')).some(s=>s.id==='fixture-review'&&s.enabled));
 await js(`Array.from(document.querySelectorAll('.skill-card')).find(c=>c.querySelector('h3').innerText==='fixture review').querySelectorAll('button')[1].click()`);await delay(50);
 await js(`document.querySelector('input[aria-label="Enable fixture review"]').click()`);await delay(80);
 check('imported skills can be disabled through the UI',!(await js('window.browserChat.listSkills()')).find(s=>s.id==='fixture-review').enabled);
 await click('Hide instructions');
 await js(`Array.from(document.querySelectorAll('.skill-card')).find(c=>c.querySelector('h3').innerText==='Draft a document').querySelector('button').click()`);await delay(80);
 await click('Chat access');
 await wait('Array.from(document.querySelectorAll("label")).some(label=>label.textContent.includes("echo") && label.querySelector("input[type=checkbox]"))');
 await js('Array.from(document.querySelectorAll("label")).find(label=>label.textContent.includes("echo") && label.querySelector("input[type=checkbox]")).querySelector("input").click()');
 await click('Save chat access');
 await wait('!document.querySelector("[role=dialog]")');
 await send('Use the echo operation for this test');
 check('an explicitly granted connector reaches its SDK handler exactly once',connectorCalls.filter(c=>c.tool==='echo'&&c.args.text==='desktop connector marker').length===1);
 await send('Create a test output document');
 check('chosen skill is applied to the real model request',modelBodies.some(b=>b.messages?.some(m=>m.role==='system'&&String(m.content).includes('## Draft a document'))));
 check('new MCP schemas reach chat without app restart',modelBodies.some(b=>b.tools?.some(t=>t.function?.name==='mcp__ui-tools__echo')));
 check('document generation produces an actionable file card',await js('document.querySelector(".created-file")?.innerText.includes("ui-output.docx")'));
 await send('Create a test PDF');
 const outputs=await js(`window.browserChat.listFiles(${JSON.stringify(conversations[0].id)})`);const pdf=outputs.find(f=>f.name==='ui-output.pdf');
 check('PDF export runs through the actual desktop renderer',!!pdf&&readFileSync(pdf.path).subarray(0,4).toString()==='%PDF');
 const parserPath=process.env.BROWSER_CHAT_SMOKE_MAIN?join(require('node:path').dirname(resolve(process.env.BROWSER_CHAT_SMOKE_MAIN)),'services/documentParse.js'):'../dist/services/documentParse';
 const pdfText=await require(parserPath).parseDocument(pdf.path);
 check('generated PDF contains readable extracted text',pdfText.text.includes('Readable output'));
 copyFileSync(pdf.path,join(artifacts,'qa-desktop-output.pdf'));await capture('feature-05-outputs.png');
 const beforeCompact=await js(`window.browserChat.loadConversation(${JSON.stringify(conversations[0].id)})`);
 await js(`document.querySelector('button[aria-label="Conversation context"]').click()`);await delay(80);await click('Compact now');await wait('document.querySelector("[role=dialog]").innerText.includes("tool exchanges")');
 check('context meter opens explicit working-context and compaction controls',await js('document.querySelector("[role=dialog]").innerText.includes("Working recap")'));
 check('manual compaction preserves every saved transcript message',JSON.stringify(beforeCompact)===JSON.stringify(await js(`window.browserChat.loadConversation(${JSON.stringify(conversations[0].id)})`)));
 await delay(350);
 check('manual compaction uses the model recap when available',await js('document.querySelector("[role=dialog]").innerText.includes("recap model selected")'));
 await capture('feature-06-context.png');await click('Close');
 await fill('textarea[aria-label="Message"]','Show activity');await click('Send');await wait('document.querySelector(".activity-card")?.innerText.includes("Model is reasoning")');
 check('visible activity reports real model reasoning progress',await js('document.querySelector(".activity-card").innerText.includes("Model is reasoning")'));
 check('private reasoning content is never displayed',!(await js('document.body.innerText')).includes('PRIVATE_REASONING_FIXTURE'));
 await capture('feature-07-activity.png');await wait('!document.querySelector(".spinner")');
 const large=Array.from({length:12},(_,i)=>({role:'user',content:'Earlier discussion '+i+' '+('context '.repeat(1000))}));large.push({role:'user',content:'Continue with a concise response'});
 const activeConnection=(await js('window.browserChat.listConnections()')).find(c=>c.name==='Desktop test');
 const compactConv=await js(`window.browserChat.createConversation(${JSON.stringify(activeConnection.id)},'desktop-mock')`);
 await js(`(async()=>{
   window.__qaEvents=[];
   const api=window.browserChat, id=${JSON.stringify(compactConv.id)};
   for(const message of ${JSON.stringify(large)}) {
     const view=await api.loadBranch(id);
     await api.streamChat({connectionId:${JSON.stringify(activeConnection.id)},modelId:"desktop-mock",conversationId:id,
       messages:[message],turn:{branchId:view.branchId,expectedRevision:view.revision,clientSendId:crypto.randomUUID()}},e=>window.__qaEvents.push(e));
   }
 })()`);
 check('automatic compaction reports progress on a long conversation',await js('window.__qaEvents.some(e=>e.type==="status"&&e.message.includes("Compacting"))'));
 const longTranscript=await js(`window.browserChat.loadConversation(${JSON.stringify(compactConv.id)})`);
 check('automatic compaction preserves all long user turns',longTranscript.filter(message=>message.role==='user').length===large.length);
 check('automatic compaction explains when protected turns cannot fit',await js('window.__qaEvents.some(e=>e.type==="error"&&e.message.includes("Protected context"))'));
 await click('Files & outputs ('+outputs.length+')');
 check('generated files are exposed with Open and Save a copy actions',await js('document.querySelector("[role=dialog]").innerText.includes("ui-output.pdf") && document.querySelector("[role=dialog]").innerText.includes("Save a copy")'));
 nextSave=join(dir,'copied-desktop-output.pdf');
 await js(`Array.from(Array.from(document.querySelectorAll('.server-card')).find(c=>c.querySelector('h3')?.textContent==='ui-output.pdf').querySelectorAll('button')).find(b=>b.textContent==='Save a copy').click()`);
 await wait(`document.querySelector('[role=dialog] [role=status]')?.textContent.startsWith('Saved to')`);
 assert.deepEqual(readFileSync(nextSave),readFileSync(pdf.path));
 check('Save a copy exports byte-identical generated PDF content through the actual file command',true);
 nextSave=null;await click('Close');
 writeFileSync(join(artifacts,process.env.BROWSER_CHAT_SMOKE_MAIN?'packaged-desktop.png':'desktop.png'),(await win.webContents.capturePage()).toPNG());
 win.setSize(720,600);await delay(150);
 await capture('05-narrow.png');
 check('narrow desktop layout has no horizontal overflow',await js('document.documentElement.scrollWidth <= window.innerWidth'));
 const other = await js(`window.browserChat.createConversation(${JSON.stringify(conversations[0].connectionId)}, "desktop-mock")`);
 const directFileScope = await js(`(async () => {
   const api=window.browserChat, owner=${JSON.stringify(conversations[0].id)}, sibling=${JSON.stringify(other.id)};
   const bytes=new TextEncoder().encode("source-access-marker");
   const file=await api.uploadFile("scope-proof.txt","text/plain",bytes.length,bytes.buffer,owner);
   const reads=await Promise.allSettled([api.parseFile(file.name,sibling),api.deleteFile(file.name,sibling)]);
   return {own:(await api.parseFile(file.name,owner)).includes("source-access-marker"),
     hidden:!(await api.listFiles(sibling)).some(f=>f.name===file.name) && !(await api.listFiles()).some(f=>f.name===file.name),
     denied:reads.every(r=>r.status==="rejected")};
 })()`);
 check('real IPC restricts list, parse and delete to the selected chat',directFileScope.own && directFileScope.hidden && directFileScope.denied);
 const legacyAssignment=await js(`(async()=>{
   const api=window.browserChat, first=${JSON.stringify(conversations[0].id)}, sibling=${JSON.stringify(other.id)};
   const bytes=new TextEncoder().encode("legacy-reference");
   const file=await api.uploadFile("unassigned.txt","text/plain",bytes.length,bytes.buffer);
   if((await api.listFiles(first)).some(item=>item.name===file.name))return false;
   await api.assignLegacyFile(file.name,first);
   return (await api.parseFile(file.name,first))==="legacy-reference" &&
     !(await api.listFiles()).some(item=>item.name===file.name) && !(await api.listFiles(sibling)).some(item=>item.name===file.name);
 })()`);
 check('assigning a legacy file exposes it to exactly one chat',legacyAssignment);
 const requestsBeforeRouteChange=modelBodies.length;
 const crossedRoute=await js(`(async () => {
   const api=window.browserChat, events=[], id=${JSON.stringify(other.id)};
   await api.streamChat({conversationId:id, connectionId:${JSON.stringify(other.connectionId)}, modelId:"different-model",
     messages:[{role:"user",content:"route-boundary-marker"}]}, event=>events.push(event));
   return events.some(event=>event.type==="error") && (await api.loadConversation(id)).length===0;
 })()`);
 check('a different model cannot receive or persist this conversation’s turn',crossedRoute && modelBodies.length===requestsBeforeRouteChange);
 const original=await js(`window.browserChat.loadBranch(${JSON.stringify(conversations[0].id)})`);
 await click('Regenerate response');
 await wait('document.querySelector("select[aria-label=\'Conversation branch\']")?.options.length===2 && !document.querySelector(".spinner")');
 await click('Edit and resend');
 await send('Edited branch question');
 const branchResult=await js(`(async()=>{
   const id=${JSON.stringify(conversations[0].id)},picker=document.querySelector('select[aria-label="Conversation branch"]');
   const child=await window.browserChat.loadBranch(id,picker.value);
   const original=await window.browserChat.loadBranch(id);
   return {branches:child.branches.length,first:child.messages[0].message.content,original:original.messages};
 })()`);
 check('retry and editing a non-default branch preserve the original answers and message IDs',
   branchResult.branches===3 && branchResult.first==='Edited branch question' && JSON.stringify(branchResult.original)===JSON.stringify(original.messages));
 await js(`window.browserChat.deleteFile(${JSON.stringify(pdf.name)},${JSON.stringify(conversations[0].id)})`);
 await js(`(() => {const picker=document.querySelector('select[aria-label="Conversation branch"]');picker.value=${JSON.stringify(original.branchId)};picker.dispatchEvent(new Event('change',{bubbles:true}));})()`);
 await wait('Array.from(document.querySelectorAll(".created-file")).some(card=>card.innerText.includes("ui-output.pdf")&&card.innerText.includes("Unresolved file reference"))');
 check('a missing historical output shows a recovery action and keeps its transcript entry',await js(`Array.from(document.querySelectorAll('.created-file')).some(card=>card.textContent.includes('ui-output.pdf')&&card.innerText.includes('Review files')&&!card.innerText.includes('Save a copy'))`));
 await js(`(() => {
   const input=document.querySelector('.attach-button input'), picked=new DataTransfer();
   picked.items.add(new File(['draft-scope-marker'],'old-draft.txt',{type:'text/plain'}));
   input.files=picked.files;
   input.dispatchEvent(new Event('change',{bubbles:true}));
 })()`);
 await wait('document.querySelector(".attachment")?.textContent.includes("old-draft.txt")');
 await click('+ new');
 check('new chat clears the previous draft attachment',await js('!document.querySelector(".attachment")'));
 if(migrated){
  // Optimize was an intentional UI edit. Restore the fixture's manual values independently of the new connection.
  const previousSettings=JSON.parse(frozen.skills.find(row=>row.name==='settings').config_json);
  const restored=await js(`(async()=>{await browserChat.saveSettings({...await browserChat.getSettings(),...${JSON.stringify(previousSettings)}});return browserChat.getSettings();})()`);
  for(const [key,value] of Object.entries(previousSettings))assert.deepEqual(restored[key],value,key);
  const expected=frozen.conversations.map(row=>row.id), now=await js('browserChat.listConversations()');
  assert.equal(now.filter(c=>expected.includes(c.id)).length,expected.length);
  for(const original of frozen.conversations){
    assert.deepEqual(await js(`browserChat.loadConversation(${JSON.stringify(original.id)})`),frozen.messages.filter(m=>m.conversation_id===original.id).map(m=>JSON.parse(m.json)));
  }
  const physical=readLegacyRows(legacy.databasePath);
  for(const record of frozen.meta.filter(r=>r.key.startsWith('secret:')||r.key.startsWith('context:')||r.key==='fixture:opaque-extension'))
    assert.equal(physical.meta.find(r=>r.key===record.key)?.value,record.value);
  const inventory=require('./fixtures/legacy-profile-v1.json').files;
  for(const [name,content] of Object.entries(inventory).filter(([name])=>name.startsWith('scratch/')))
    assert.deepEqual(readFileSync(join(dir,name)),Buffer.from(content));
  const connector=await js('browserChat.listMcpServers().then(servers=>servers.find(c=>c.name==="atlas-reference"))');
  check('post-upgrade work preserves legacy transcripts, recap, encrypted vault bytes, scratch contents and disabled connector',connector?.enabled===false);
 }
 assert.deepEqual(externalAttempts,[]);
 check('desktop made zero requests to external model or connector hosts',true);
 console.log(`\n${passed} ${migrated?'migrated':'fresh'} desktop checks passed`);
 clearTimeout(deadline);server.closeAllConnections();server.close();
 app.quit();
})().catch(err=>{console.error(err);clearTimeout(deadline);server.close();app.exit(1);});
app.on('quit',()=>{try{rmSync(dir,{recursive:true,force:true});}catch{}});
