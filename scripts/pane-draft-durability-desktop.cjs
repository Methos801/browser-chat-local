'use strict';
// Run after npm run build. Keep real IPC, pane selection, shutdown and disk writes.
const assert=require('node:assert/strict'),fs=require('node:fs'),http=require('node:http'),os=require('node:os'),path=require('node:path');
const {spawn}=require('node:child_process'),{setTimeout:delay}=require('node:timers/promises'),{DatabaseSync}=require('node:sqlite');
const q=JSON.stringify;
const draftText='Draft text before admission';
async function until(fn,label){for(let i=0;i<500;i++){if(await fn())return;await delay(20);}throw Error('Waited for '+label);}
async function native(mode,profile){
 const {app,ipcMain}=require('electron');app.setPath('userData',profile);process.env.BROWSER_CHAT_MCP_CONFIG=path.join(profile,'fixture-mcp.json');
 fs.writeFileSync(process.env.BROWSER_CHAT_MCP_CONFIG,'{"servers":{}}');
 require('./fixtures/electron-errors.cjs').installElectronErrors('Pane draft durability');
 let posts=0;
 const server=http.createServer((req,res)=>{
   if(req.url==='/v1/models')return res.end(q({data:[{id:'fixture-vision'}]}));
   if(req.method==='POST')posts++;
   res.writeHead(404).end();
 });
 await new Promise((resolve,reject)=>{server.once('error',reject);server.listen(0,'127.0.0.1',resolve);});
 const origin='http://127.0.0.1:'+server.address().port,realFetch=global.fetch;
 global.fetch=(input,...args)=>{assert.equal(new URL(input instanceof Request?input.url:input).origin,origin);return realFetch(input,...args);};
 const exit=new Promise(resolve=>app.once('will-quit',()=>{server.closeAllConnections();server.close();resolve();}));
 let enter,release;const held=new Promise(res=>{release=res;});
 if(mode==='close'){
   const worker=require('../dist/agent/documentWorker'),actual=worker.documentJob;
   worker.documentJob=async(...args)=>{enter=true;await held;return actual(...args);};
 }
 if(mode==='admission-error'){
   const {RunLedger}=require('../dist/store/runLedger');
   RunLedger.prototype.start=async()=>{throw Error('Fixture failed after admission.');};
 }
 let firstSaved=false;
 let holdOpen=false,openEntered=false,nextPaneId,incomingRead=false;
 if(mode==='navigate'||mode==='handoff'){
   const register=ipcMain.handle.bind(ipcMain);
   ipcMain.handle=(channel,handler)=>register(channel,async(event,...args)=>{
     if(channel==='openChatDraft'&&holdOpen){openEntered=true;await held;}
     const result=await handler(event,...args);
     if(channel==='saveChatPane'&&args[0].patch.attachments?.some(file=>file.name==='first.txt'))firstSaved=true;
     if(channel==='openChatDraft'&&holdOpen)nextPaneId=result.id;
     if(channel==='getChatPane'&&nextPaneId&&args[0]===nextPaneId)incomingRead=true;
     return result;
   });
 }
 const opened=new Promise(resolve=>app.once('browser-window-created',(_e,w)=>resolve(w)));require('../dist/main');
 const win=await opened,js=code=>win.webContents.executeJavaScript(code,true);
 const composer='document.querySelector(\'textarea[aria-label="Message"]\')';
 const button=label=>'Array.from(document.querySelectorAll("button")).find(b=>!b.disabled&&b.getClientRects().length&&b.textContent.trim()==='+q(label)+')';
 const click=async label=>{await until(()=>js('!!('+button(label)+')'),label);await js('('+button(label)+').click()');};
 await until(()=>js('!!window.browserChat && !!('+composer+')').catch(()=>false),'renderer');
 assert.equal((await js('browserChat.connect('+q({name:'Draft race fixture',url:origin+'/v1'})+')')).status,'connected');
 const loaded=new Promise(resolve=>win.webContents.once('did-finish-load',resolve));win.webContents.reload();await loaded;
 await until(()=>js('!!('+composer+') && !('+composer+').disabled').catch(()=>false),'composer');
 const original=(await js('browserChat.getChatPaneLayout()')).activePaneId;
 fs.writeFileSync(path.join(profile,'qa-pane.json'),q(original));
 const picker='Array.from(document.querySelectorAll("input[type=file]")).find(el=>!el.parentElement.closest("[hidden]"))';
 const attach=name=>js(`(()=>{
   const input=${picker},pick=new DataTransfer();
   pick.items.add(new File([${q('Synthetic document '+name)}],${q(name)},{type:'text/plain'}));
   input.files=pick.files;input.dispatchEvent(new Event('change',{bubbles:true}));
 })()`);
 if(mode==='close'){
   await js('('+composer+').focus()');await win.webContents.insertText(draftText);
   await attach('held.txt');
   await until(()=>js('document.body.innerText.includes("held.txt")'),'chosen attachment');
   await click('Send');await until(()=>enter,'held document worker');
   const closed=new Promise(resolve=>win.once('closed',resolve));
   win.close();await closed;release();
 }else if(mode==='navigate'||mode==='handoff'){
   await js(`(()=>{
     const read=File.prototype.arrayBuffer;window.heldReads={};
     File.prototype.arrayBuffer=function(){
       const file=this;
       return new Promise(resolve=>{window.heldReads[file.name]=()=>read.call(file).then(resolve);});
     };
   })()`);
   const active=async()=>(await js('browserChat.getChatPaneLayout()')).activePaneId;
   const originalView='document.getElementById('+q('view-'+original)+')';
   const waitForRead=name=>until(()=>js('!!window.heldReads['+q(name)+']'),'held read '+name);
   const finishRead=name=>js('window.heldReads['+q(name)+']()');
   if(mode==='navigate'){
     await attach('first.txt');await waitForRead('first.txt');
     await click('New tab');
     assert.equal(await js('('+picker+').disabled'),true,'No new picker opens while navigation waits.');
     // A change already queued at the start of navigation must still be saved.
     await attach('second.txt');await waitForRead('second.txt');
     await finishRead('first.txt');await until(()=>firstSaved,'first attachment saved');
     assert.equal(await active(),original);
     await finishRead('second.txt');
   }else{
     holdOpen=true;await click('New tab');await until(()=>openEntered,'held window layout IPC');
     await attach('late.txt');await waitForRead('late.txt');
     release();await until(()=>incomingRead,'incoming pane loaded');
     assert.equal(await js('!!('+originalView+')'),true,'Outgoing composer remains mounted.');
     await finishRead('late.txt');
   }
   await until(()=>js('!('+originalView+')'),'renderer tab navigation');
   win.close();
 }else{
   await js('('+composer+').focus()');await win.webContents.insertText(draftText);
   await click('Send');
   await until(()=>js('document.body.innerText.includes("Fixture failed after admission.") && !('+composer+').disabled && ('+composer+').value===""'),'admission error with cleared composer');
   win.close();
 }
 await exit;
 assert.equal(posts,0);
}
async function driver(){
 const root=fs.realpathSync(os.tmpdir());
 for(const mode of ['close','navigate','handoff','admission-error']){
   const dir=fs.mkdtempSync(path.join(root,'browser-chat-draft-race-'));
   try{
     const child=spawn(require('electron'),['--disable-gpu',__filename,mode,dir],{windowsHide:true,stdio:'inherit'});
     const stop=setTimeout(()=>child.kill(),45000);
     try{assert.equal(await new Promise((res,rej)=>{child.once('error',rej);child.once('exit',res);}),0);}
     finally{clearTimeout(stop);}
     const db=new DatabaseSync(path.join(dir,'browser-chat.sqlite'),{readOnly:true});
     try{
       const pane=JSON.parse(fs.readFileSync(path.join(dir,'qa-pane.json'),'utf8'));
       const saved=db.prepare('SELECT s.draft,p.state_id FROM chat_panes p JOIN chat_pane_states s ON s.id=p.state_id WHERE p.id=?').get(pane);
       const files=db.prepare('SELECT name,bytes FROM chat_pane_attachments WHERE state_id=? ORDER BY position').all(saved.state_id);
       const userTurns=db.prepare("SELECT COUNT(*) count FROM branch_transcript WHERE role='user'").get().count;
       const names=files.map(row=>row.name);
       console.log(q({mode,draft:saved.draft,files:names,userTurns}));
       assert.equal(saved.draft,mode==='close'?draftText:'');
       const expectedFiles={close:['held.txt'],navigate:['first.txt','second.txt'],handoff:['late.txt'],'admission-error':[]};
       assert.deepEqual(names,expectedFiles[mode]);
       for(const file of files)assert.deepEqual(Buffer.from(file.bytes),Buffer.from('Synthetic document '+file.name));
       assert.equal(userTurns,mode==='admission-error'?1:0);
     }finally{db.close();}
   }finally{assert.equal(path.dirname(fs.realpathSync(dir)),root);fs.rmSync(dir,{recursive:true,force:true,maxRetries:5,retryDelay:100});}
 }
}
(process.versions.electron?native(process.argv.at(-2),process.argv.at(-1)):driver()).catch(e=>{console.error(e);if(process.versions.electron)require('electron').app.exit(1);else process.exitCode=1;});
