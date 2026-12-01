'use strict';
// Deterministic cutoffs in the real main process. All IPC, UI buttons, branch admission and provider traffic remain real.
const assert=require('node:assert/strict'),fs=require('node:fs'),http=require('node:http'),os=require('node:os'),path=require('node:path');
const {randomUUID}=require('node:crypto'),{spawn}=require('node:child_process'),{setTimeout:delay}=require('node:timers/promises');
const q=JSON.stringify;
function gate(){
  let release;const wait=new Promise(r=>{release=r;});
  return {entered:false,release,hold:async function(){this.entered=true;await wait;}};
}
async function until(predicate,description){
  for(let i=0;i<250;i++){if(await predicate())return;await delay(30);}
  throw Error('Timed out waiting for '+description);
}
async function native(profile){
  const {app,ipcMain}=require('electron');
  app.setPath('userData',profile);process.env.BROWSER_CHAT_MCP_CONFIG=path.join(profile,'mcp.json');
  fs.writeFileSync(process.env.BROWSER_CHAT_MCP_CONFIG,'{"servers":{}}');
  require('./fixtures/electron-errors.cjs').installElectronErrors('P2.1 early Stop and origin close');
  const calls=[],server=http.createServer(async(req,res)=>{
    if(req.url==='/v1/models')return res.end(q({data:[{id:'synthetic-chat'}]}));
    if(req.url!=='/v1/chat/completions')return res.writeHead(404).end();
    let body='';for await(const chunk of req)body+=chunk;calls.push(JSON.parse(body));
    res.writeHead(200,{'content-type':'text/event-stream'});res.end('data: '+q({choices:[{delta:{content:'Synthetic answer'}}]})+'\n\ndata: [DONE]\n\n');
  });
  await new Promise(r=>server.listen(0,'127.0.0.1',r));
  const origin='http://127.0.0.1:'+server.address().port;
  const fetchLocal=global.fetch;global.fetch=(input,...rest)=>{
    assert.equal(new URL(input instanceof Request?input.url:input).origin,origin);return fetchLocal(input,...rest);
  };
  let ledgerGate,readerGate,stops=0;
  const {RunLedger}=require('../dist/store/runLedger'),start=RunLedger.prototype.start;
  RunLedger.prototype.start=async function(...args){if(ledgerGate)await ledgerGate.hold();return start.apply(this,args);};
  const worker=require('../dist/agent/documentWorker'),job=worker.documentJob;
  worker.documentJob=async(...args)=>{if(readerGate)await readerGate.hold();return job(...args);};
  const handle=ipcMain.handle.bind(ipcMain);
  ipcMain.handle=(key,fn)=>handle(key,key==='stopPendingChat'?async(...args)=>{await fn(...args);stops++;}:fn);
  const windowOpened=new Promise(r=>app.once('browser-window-created',(_e,w)=>r(w)));
  require('../dist/main');
  const win=await windowOpened,js=code=>win.webContents.executeJavaScript(code,true);
  if(win.webContents.isLoading())await new Promise(r=>win.webContents.once('did-finish-load',r));
  const api=(name,...args)=>js('browserChat['+q(name)+']('+args.map(q).join(',')+')');
  const button=label=>'Array.from(document.querySelectorAll("button")).find(b=>b.textContent.trim()==='+q(label)+'&&!b.disabled&&b.getClientRects().length)';
  const click=async label=>{await until(()=>js('!!('+button(label)+')'),label);await js('('+button(label)+').click()');};
  const conn=(await api('connect',{name:'Early Stop fixture',url:origin+'/v1'})).connection.id,model='synthetic-chat';
  const session=(await api('createConversation',conn,model)).id,pane=await api('openChatPane',session);
  const original={connectionId:conn,modelId:model,conversationId:session,messages:[{role:'user',content:'Original'}],
    turn:{branchId:pane.branchId,expectedRevision:0,clientSendId:randomUUID()}};
  await js('browserChat.streamChat('+q(original)+',()=>{})');
  assert.equal(calls.length,1);const branch=await api('loadBranch',session,pane.branchId);
  const edit={...original,messages:[{role:'user',content:'Edited'}],turn:{...original.turn,expectedRevision:branch.revision,
    forkAt:branch.messages[0].id,clientSendId:randomUUID()}};
  const files='{files:[{name:"edit.md",type:"text/markdown",data:new TextEncoder().encode("isolated evidence").buffer}],excerptLimit:100}';
  const startEdit=()=>js('window.earlyEdit=browserChat.streamChat('+q(edit)+',()=>{},'+files+');void 0');
  readerGate=gate();await startEdit();await until(()=>readerGate.entered,'unaccepted edit reader');
  await assert.rejects(api('closeChatPane',pane.id),/active response/);
  const sibling=await api('openChatDraft');await api('closeChatPane',sibling.id);
  await api('stopPendingChat',session,pane.branchId,edit.turn.clientSendId);
  readerGate.release();readerGate=undefined;await js('window.earlyEdit');
  assert.equal((await api('loadBranch',session,pane.branchId)).branches.length,1);
  assert.deepEqual(await api('listFiles',session,pane.branchId),[]);assert.equal(calls.length,1);
  edit.turn.clientSendId=randomUUID();ledgerGate=gate();await startEdit();
  await until(()=>ledgerGate.entered,'accepted edit before run ID delivery');
  const receipt=await api('findSubmission',session,edit.turn.clientSendId);
  assert.notEqual(receipt.branchId,pane.branchId);
  await assert.rejects(api('closeChatPane',pane.id),/active response/);
  await api('stopPendingChat',session,pane.branchId,edit.turn.clientSendId);
  ledgerGate.release();ledgerGate=undefined;await js('window.earlyEdit');
  assert.equal(calls.length,1);
  await api('closeChatPane',pane.id);
  await click('Broadcast');
  const panel='document.querySelector(\'[role="dialog"][aria-label="Broadcast prompt"]\')';
  await until(()=>js('!!('+panel+')?.querySelector("input[type=checkbox]")'),'broadcast recipient');
  await js('('+panel+').querySelector("textarea").focus()');await win.webContents.insertText('Never submit this marker');
  await js('('+panel+').querySelector("input[type=checkbox]").click()');
  ledgerGate=gate();const before=stops;
  await click('Send to selected models');await until(()=>ledgerGate.entered,'broadcast before run ID delivery');
  await click('Stop');await until(()=>stops>before,'scoped Stop from the visible broadcast pane');
  ledgerGate.release();ledgerGate=undefined;
  await until(()=>js('!('+button('Stop')+')'),'broadcast pane back to idle');
  assert.equal(calls.length,1,'no provider request for either stopped edit or the broadcast');
  server.closeAllConnections();server.close();console.log('Passed native early broadcast Stop, pre-accept and accepted-fork origin close, sibling close, and zero cancelled model submissions.');
}
async function drive(){
  const root=fs.realpathSync(os.tmpdir()),dir=fs.mkdtempSync(path.join(root,'browser-chat-p21-stop-'));
  try{
    const child=spawn(require('electron'),['--disable-gpu',__filename,dir],{stdio:'inherit',windowsHide:true});
    const timer=setTimeout(()=>child.kill(),60000);
    try{assert.equal(await new Promise((resolve,reject)=>{child.once('error',reject);child.once('exit',resolve);}),0);}
    finally{clearTimeout(timer);}
  }finally{assert.equal(path.dirname(fs.realpathSync(dir)),root);fs.rmSync(dir,{recursive:true,force:true,maxRetries:5,retryDelay:150});}
}
if(process.versions.electron)native(process.argv.at(-1)).then(()=>require('electron').app.exit(0),e=>{console.error(e);require('electron').app.exit(1);});
else drive().catch(e=>{console.error(e);process.exitCode=1;});
