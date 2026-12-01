'use strict';

// Run after npm run build. Each stage boots the real main process, preload and renderer.
// Reserved model destinations are mapped inside the fixture to real loopback HTTP servers,
// leaving the application's route checks, physical-host scheduler and wire adapters in place.
const assert=require('node:assert/strict');
const fs=require('node:fs');
const http=require('node:http');
const os=require('node:os');
const path=require('node:path');
const {spawn}=require('node:child_process');
const {createHash,randomUUID}=require('node:crypto');
const {DatabaseSync}=require('node:sqlite');
const {setTimeout:delay}=require('node:timers/promises');
const q=JSON.stringify;
const json=file=>JSON.parse(fs.readFileSync(file,'utf8'));
const save=(file,value)=>fs.writeFileSync(file,q(value));
const digest=value=>createHash('sha256').update(value).digest('hex');
const modelRoutes={
  alpha:{origin:'http://alpha.panes.invalid:17201',model:'alpha-model',label:'Pane Alpha'},
  beta:{origin:'http://beta.panes.invalid:17202',model:'beta-model',label:'Pane Beta'},
  shared:{origin:'http://alpha.panes.invalid:17203',model:'beta-model',label:'Second port on Alpha'},
};
const markers={
  first:'P21 first ordinary question',left:'P21 amber private source',right:'P21 blue private source',
  heldLeft:'P21 hold alpha',heldRight:'P21 hold beta',lane:'P21 hold same physical host',queued:'P21 queued on same host',
  stale:'P21 obsolete completion',broadcast:'P21 compared prompt',edited:'P21 edited alternative',
  afterSwitch:'P21 follow-up on newly reviewed model',
  draftLeft:'P21 unsent amber',draftRight:'P21 unsent blue',bodyHit:'P21-ASSISTANT-CONTENT-4975',
  turnAfterOrigin:'P21 after the origin point',failed:'P21 refused provider request',
};
const binary=Buffer.from([0,12,125,19,127,128,191,255,0,38]);
const selectedText='Selected source text for the Work assignment.';
const adjacentText='Adjacent source limited to its originating Chat branch.';
const editSourceText='Attachment accepted on the edited branch, marker 7c36.';
const sharedMemory='Compared prompt remembered marker 5d81.';
const privateMemory='Compared prompt private branch marker 84d2.';

function userText(body){
  const last=body.messages.filter(message=>message.role==='user').at(-1)?.content;
  return typeof last==='string'?last:(last||[]).filter(block=>block.type==='text').map(block=>block.text).join('\n');
}

async function provider(label){
  const calls=[],held=new Map(),unexpected=[];
  const model=label+'-model',reported=label+'-reported-model',inputTokens=label==='alpha'?113:251,outputTokens=label==='alpha'?17:29;
  const server=http.createServer(async(request,response)=>{
    try{
      const url=new URL(request.url,'http://127.0.0.1');
      const send=value=>response.writeHead(200,{'content-type':'application/json'}).end(q(value));
      if(url.pathname==='/qa/wire')return send(calls);
      const frame=(res,value)=>res.write('data: '+q(value)+'\n\n');
      const complete=(res,text)=>{
        if(res.destroyed||res.writableEnded)return;
        frame(res,{model:reported,choices:[{delta:{content:text},finish_reason:'stop'}],usage:{prompt_tokens:inputTokens,completion_tokens:outputTokens}});
        res.end('data: [DONE]\n\n');
      };
      if(url.pathname==='/qa/release'){
        const key=url.searchParams.get('key'),found=held.get(key);
        if(!found)return send({found:false});
        const closed=found.destroyed;complete(found,url.searchParams.get('text')||('Completed '+key));
        held.delete(key);return send({found:true,closed});
      }
      if(url.pathname==='/api/tags')return response.writeHead(404).end();
      if(url.pathname==='/v1/models')return send({data:[{id:model}]});
      if(request.method!=='POST'||url.pathname!=='/v1/chat/completions'){
        unexpected.push(request.method+' '+url.pathname);return response.writeHead(404).end();
      }
      let raw='';for await(const chunk of request)raw+=chunk;
      const body=JSON.parse(raw),text=userText(body);
      assert.equal(body.model,model);calls.push({index:calls.length,route:request.headers['x-fixture-destination'],body,text,receivedAt:Date.now()});
      if(text.includes(markers.failed))return response.writeHead(503).end('Synthetic pane-specific failure.');
      response.writeHead(200,{'content-type':'text/event-stream'});
      const key=[markers.heldLeft,markers.heldRight,markers.lane].find(value=>text.includes(value));
      if(key){
        held.set(key,response);frame(response,{model:reported,choices:[{delta:{content:'Partial '+label+'. '}}]});return;
      }
      const answer=text.includes(markers.first)?
        [markers.bodyHit,...Array.from({length:45},(_,i)=>'Evidence line '+(i+1)+'.')].join('\n\n'):'Answer from '+model+'. '+text;
      complete(response,answer);
    }catch(error){unexpected.push(String(error));if(!response.headersSent)response.writeHead(500);response.end();}
  });
  await new Promise(resolve=>server.listen(0,'127.0.0.1',resolve));
  return {server,calls,unexpected,origin:'http://127.0.0.1:'+server.address().port};
}

async function launch(mode,root){
  const child=spawn(require('electron'),['--disable-gpu','--disable-backgrounding-occluded-windows',__filename,mode,root],
    {windowsHide:true,stdio:'inherit'});
  const stop=setTimeout(()=>child.kill(),85000);
  try{
    const code=await new Promise((resolve,reject)=>{child.once('exit',resolve);child.once('error',reject);});
    assert.equal(code,0,'Electron pane acceptance '+mode);
  }finally{clearTimeout(stop);}
}

async function native(mode,root){
  require('./fixtures/electron-errors.cjs').installElectronErrors('P2.1 '+mode);
  const {app,ipcMain}=require('electron'),profile=path.join(root,'profile');
  app.setPath('userData',profile);process.env.BROWSER_CHAT_MCP_CONFIG=path.join(profile,'mcp.config.json');
  const origins=json(path.join(root,'origins.json')),original=global.fetch;
  const targets=new Map([[modelRoutes.alpha.origin,origins.alpha],[modelRoutes.beta.origin,origins.beta],[modelRoutes.shared.origin,origins.beta]]);
  global.fetch=(input,init)=>{
    const url=new URL(input instanceof Request?input.url:input),local=targets.get(url.origin);
    if(!local){fs.writeFileSync(path.join(root,'unexpected-egress'),url.origin);throw Error('Unexpected synthetic fixture destination.');}
    const destination=new URL(url.pathname+url.search,local),headers=new Headers(init?.headers??(input instanceof Request?input.headers:undefined));
    headers.set('x-fixture-destination',url.origin);
    return original(input instanceof Request?new Request(destination,input):destination,{...init,headers});
  };
  let broadcastCapture;
  let rejectTabClose=false;
  const handle=ipcMain.handle.bind(ipcMain);
  ipcMain.handle=(channel,handler)=>{
    if(channel==='createChatBroadcast')return handle(channel,async(event,input)=>{
      const group=await handler(event,input);broadcastCapture={input,group};return group;
    });
    if(channel==='closeChatPane')return handle(channel,async(event,id)=>{
      if(rejectTabClose){rejectTabClose=false;await delay(300);throw Error('Fixture close failure');}
      return handler(event,id);
    });
    return handle(channel,handler);
  };
  const created=new Promise(resolve=>app.once('browser-window-created',(_event,win)=>resolve(win)));
  require('../dist/main');
  const win=await created,js=code=>win.webContents.executeJavaScript(code,true);
  let oldChannel;
  const publish=win.webContents.send.bind(win.webContents);
  win.webContents.send=(channel,...args)=>{
    if(channel.startsWith('stream:')&&args[0]?.type==='token'&&args[0]?.text?.includes('Partial alpha.'))oldChannel=channel;
    return publish(channel,...args);
  };
  const delayedFrame=()=>{
    assert.ok(oldChannel,'The real first response must have reached its pane before testing a late frame.');
    publish(oldChannel,{type:'token',text:markers.stale});
    publish(oldChannel,{type:'done',message:{role:'assistant',content:markers.stale}});
  };
  async function wait(check,label){
    const limit=Date.now()+11500;
    while(!await check()){
      if(Date.now()>limit)throw Error('Timed out waiting for '+label+'\n'+(await js('document.body.innerText')).slice(-2400));
      await delay(35);
    }
  }
  const ui=(code,label)=>wait(()=>js('(()=>{try{return Boolean('+code+')}catch{return false}})()').catch(()=>false),label||code);
  const api=(name,...args)=>js('browserChat.'+name+'('+args.map(q).join(',')+')');
  const button=(text,within='document')=>'Array.from(('+within+').querySelectorAll("button")).find(b=>b.getClientRects().length&&!b.disabled&&(b.getAttribute("aria-label")==='+q(text)+'||b.textContent.trim()==='+q(text)+'))';
  const click=async(text,within)=>{const pick=button(text,within);await ui('!!('+pick+')',text);await js('('+pick+').click()');};
  const textInput=async(selector,value)=>{
    await ui('!!('+selector+')',selector);await js('('+selector+').focus();('+selector+').select()');
    await win.webContents.insertText(value);
  };
  const load=async()=>{const done=new Promise(resolve=>win.webContents.once('did-finish-load',resolve));win.webContents.reload();await done;};
  const wire=async(label)=>(await original(origins[label]+'/qa/wire')).json();
  const release=async(label,key,text)=>{
    const target=new URL('/qa/release',origins[label]);target.searchParams.set('key',key);target.searchParams.set('text',text);
    return (await original(target)).json();
  };
  await ui('!!window.browserChat && !!document.querySelector(\'textarea[aria-label="Message"]\')','normal Chat entry');
  const layout=()=>api('getChatPaneLayout');
  const state=id=>api('getChatPane',id);
  const pane=id=>'Array.from(document.querySelectorAll("[data-pane-id]")).find(p=>p.dataset.paneId==='+q(id)+'&&p.querySelector(\'textarea[aria-label="Message"]\'))';
  const composer=id=>'('+pane(id)+').querySelector(\'textarea[aria-label="Message"]\')';
  const field=(name,within='document')=>'Array.from(('+within+').querySelectorAll("label")).find(l=>l.getClientRects().length&&[...l.childNodes].filter(n=>n.nodeType===3).map(n=>n.textContent.trim()).join("")==='+q(name)+')?.control';
  const choose=async(control,value)=>{
    await ui('!!('+control+')','enabled selector');await js('('+control+').value='+q(value)+';('+control+').dispatchEvent(new Event("change",{bubbles:true}))');
  };
  const attached=async(id,name,type,bytes)=>{
    const el='('+pane(id)+').querySelector(\'input[type="file"]\')';
    await ui('!!('+el+')','attachment input');
    await js('(()=>{const input='+el+',pick=new DataTransfer();pick.items.add(new File([Uint8Array.from('+q([...bytes])+')],'+q(name)+',{type:'+q(type)+'}));input.files=pick.files;input.dispatchEvent(new Event("change",{bubbles:true}));})()');
    await ui('('+pane(id)+').innerText.includes('+q(name)+')','attached '+name);
  };
  const send=async(id,text)=>{await textInput(composer(id),text);await click('Send',pane(id));};
  const connect=async name=>{
    const spec=modelRoutes[name],result=await api('connect',{name:spec.label,url:spec.origin+'/v1'});
    assert.equal(result.status,'connected',q(result));assert.equal(result.connection.models[0].id,spec.model);
    return result.connection.id;
  };
  const sourceRows=(sessionId,branchId)=>api('getChatAccess',sessionId,branchId);
  const snapshot=(sessionId,branchId)=>api('loadBranch',sessionId,branchId);
  const done=async(id,needle)=>{
    await ui('('+pane(id)+').innerText.includes('+q(needle)+')','reply '+needle);
    await wait(async()=>{
      const s=await state(id);if(!s?.sessionId)return false;
      const b=await snapshot(s.sessionId,s.branchId);return b.messages.some(m=>m.message.role==='assistant'&&m.message.content?.includes(needle));
    },'persisted reply '+needle);
  };
  return {win,js,api,ui,click,textInput,button,wait,wire,release,load,profile,layout,state,pane,composer,field,choose,attached,send,connect,sourceRows,snapshot,done,delayedFrame,broadcastCapture:()=>broadcastCapture,rejectNextTabClose:()=>{rejectTabClose=true;}};
}

async function singleton(h,proof){
  const {js,ui,api,layout,state,connect,load,pane,wire,send,done,snapshot}=h;
  assert.equal((await layout()).panes.length,1);
  assert.equal(await js('document.querySelectorAll(\'textarea[aria-label="Message"]\').length'),1);
  assert.deepEqual(await wire('alpha'),[]);assert.deepEqual(await wire('beta'),[]);
  proof.alphaConnection=await connect('alpha');
  await load();await ui('!!document.querySelector(\'textarea[aria-label="Message"]\')','connected Chat');
  proof.left=(await layout()).activePaneId;
  const model='('+pane(proof.left)+').querySelector(\'select[aria-label="Model"]\')';
  await ui('('+model+')?.value==='+q(modelRoutes.alpha.model),'single model ready');
  await send(proof.left,markers.first);await done(proof.left,markers.bodyHit);
  const persisted=await state(proof.left);proof.leftSession=persisted.sessionId;proof.leftBranch=persisted.branchId;
  const branch=await snapshot(proof.leftSession,proof.leftBranch);
  assert.deepEqual(branch.messages.map(item=>item.message.role),['user','assistant']);
  proof.originalUser=branch.messages[0].id;proof.originalAnswer=branch.messages[1].id;
  assert.equal((await wire('alpha')).length,1);assert.equal((await wire('beta')).length,0);
  const activity=await api('runActivity',proof.leftSession,proof.leftBranch);
  const run=activity.find(run=>run.effects.some(effect=>effect.kind==='model'));
  assert.equal(run.requestedRoute.modelId,modelRoutes.alpha.model);assert.equal(run.reportedModel,'alpha-reported-model');
  const receipt=run.effects.find(effect=>effect.kind==='model');
  assert.equal(receipt.inputTokens,113);assert.equal(receipt.outputTokens,17);assert.equal(receipt.cost,'unknown');
  assert.equal((await layout()).panes.length,1);assert.deepEqual(await api('listWorkTasks'),[]);
  proof.betaConnection=await connect('beta');proof.sharedConnection=await connect('shared');
}

async function selectConnection(h,id,spec){
  await h.js('('+h.composer(id)+').focus()');
  const row='Array.from(('+h.pane(id)+').querySelectorAll(".conn")).find(row=>row.querySelector(".conn-name")?.textContent==='+q(spec.label)+')';
  await h.ui('!!('+row+')','connection '+spec.label);await h.js('('+row+').click()');
  await h.ui('('+h.pane(id)+').querySelector(\'select[aria-label="Model"]\')?.value==='+q(spec.model),'selected '+spec.model);
}

async function activate(h,id){
  const layout=await h.layout(),index=layout.panes.findIndex(p=>p.id===id);
  assert.ok(index>=0,'Saved tab must still exist');
  const tabs='Array.from(document.querySelectorAll(\'[aria-label="Chat tabs"] [role="tab"]\'))';
  const target='('+tabs+'.find(t=>t.dataset.paneId==='+q(id)+'||t.getAttribute("aria-controls")?.endsWith('+q(id)+'))||'+tabs+'['+index+'])';
  await h.ui('!!'+target,'chat tab '+index);await h.js(target+'.click()');
  await h.wait(async()=>(await h.layout()).activePaneId===id,'active tab '+index);
  await h.ui('!!('+h.pane(id)+')','pane shown');
}

async function independent(h,proof){
  const {layout,state,api,ui,js,click,wire,send,done,snapshot,wait,release,pane,attached}=h;
  await ui('!!('+pane(proof.left)+')','original pane restored');
  const before=(await wire('alpha')).length+(await wire('beta')).length;
  await click('New tab');
  await wait(async()=> (await layout()).panes.length===2,'independent second tab');
  let view=await layout();const blank=view.activePaneId;
  assert.notEqual(blank,proof.left);assert.equal(view.splitPaneId,null);
  assert.equal(await js('document.querySelectorAll(\'textarea[aria-label="Message"]\').length'),1);
  const empty=await state(blank);assert.equal(empty.draft,'');assert.equal(empty.attachments.length,0);
  await activate(h,proof.left);
  await click('Split view');
  await ui('document.querySelectorAll(\'textarea[aria-label="Message"]\').length===2','side-by-side composers');
  view=await layout();
  const visible=await js('Array.from(document.querySelectorAll(\'textarea[aria-label="Message"]\')).map(t=>t.closest("[data-pane-id]").dataset.paneId)');
  assert.ok(visible.includes(proof.left),'Splitting must expose the original conversation for this comparison.');
  proof.right=visible.find(id=>id!==proof.left);assert.ok(proof.right);
  await selectConnection(h,proof.right,modelRoutes.beta);
  await wait(async()=>{const pair=await layout();return pair.activePaneId===proof.right&&pair.splitPaneId===proof.left;},'focus moved to second pane with original peer retained');
  assert.equal((await wire('alpha')).length+(await wire('beta')).length,before);
  await attached(proof.left,'source-for-work.md','text/markdown',Buffer.from(selectedText));
  await attached(proof.left,'separate-source.md','text/markdown',Buffer.from(adjacentText));
  await send(proof.left,markers.left);await done(proof.left,'Answer from alpha-model');
  await send(proof.right,markers.right);await done(proof.right,'Answer from beta-model');
  const right=await state(proof.right);proof.rightSession=right.sessionId;proof.rightBranch=right.branchId;
  assert.notEqual(right.sessionId,proof.leftSession);assert.notEqual(right.branchId,proof.leftBranch);
  let leftBody=(await wire('alpha')).at(-1).body,rightBody=(await wire('beta')).at(-1).body;
  assert.ok(q(leftBody).includes(selectedText)&&q(leftBody).includes(adjacentText));
  assert.ok(!q(rightBody).includes(selectedText)&&!q(rightBody).includes(adjacentText)&&!q(rightBody).includes(markers.left));
  assert.ok(!q(leftBody).includes(markers.right));
  const resources=await api('getChatAccess',proof.leftSession,proof.leftBranch);
  proof.chatFiles=resources.files;
  proof.selectedFile=resources.files.find(file=>file.includes('source-for-work'));
  assert.ok(proof.selectedFile);assert.ok(resources.files.some(file=>file.includes('separate-source')));
  proof.selectedReference=(await api('listFiles',proof.leftSession,proof.leftBranch)).find(file=>file.name===proof.selectedFile);
  assert.ok(proof.selectedReference);assert.equal(proof.selectedReference.size,Buffer.byteLength(selectedText));
  assert.equal((await api('getChatAccess',proof.rightSession,proof.rightBranch)).files.length,0);
  const authorized='https://selected-source.example.invalid/case';
  await click('Chat access',pane(proof.left));
  await h.textInput('document.querySelector(\'textarea[aria-label="Allowed URLs"]\')',authorized);
  await click('Save chat access');
  await wait(async()=>(await api('getChatAccess',proof.leftSession,proof.leftBranch)).destinations.includes(authorized),'left source grant');
  assert.deepEqual((await api('getChatAccess',proof.rightSession,proof.rightBranch)).destinations,[]);
  await send(proof.left,markers.heldLeft);await send(proof.right,markers.heldRight);
  await ui('('+pane(proof.left)+').innerText.includes("Partial alpha.")','left provider started');
  await ui('('+pane(proof.right)+').innerText.includes("Partial beta.")','right provider started independently');
  assert.ok(!await js('('+pane(proof.left)+').innerText.includes("Partial beta.")'));
  assert.ok(!await js('('+pane(proof.right)+').innerText.includes("Partial alpha.")'));
  const priorCount=[(await wire('alpha')).length,(await wire('beta')).length];
  const pending=(await api('runActivity',proof.rightSession,proof.rightBranch)).find(r=>r.state==='running');
  assert.equal(pending.requestedRoute.connectionId,proof.betaConnection);
  await changeRoute(h,proof.right,proof.alphaConnection,modelRoutes.alpha);
  assert.equal((await api('reviewChatRoute',proof.rightSession,proof.rightBranch)).connectionId,proof.alphaConnection);
  assert.deepEqual([(await wire('alpha')).length,(await wire('beta')).length],priorCount);
  await click('Stop',pane(proof.left));
  await wait(async()=>(await api('runActivity',proof.leftSession,proof.leftBranch)).some(run=>run.state==='cancelled'),'targeted stop');
  const releaseLeft=await release('alpha',markers.heldLeft,markers.stale);
  assert.ok(releaseLeft.found);
  assert.ok((await release('beta',markers.heldRight,'Unique completed beta wire answer.')).found);
  await done(proof.right,'Unique completed beta wire answer.');
  h.delayedFrame();await delay(100);
  assert.ok(!await js('document.body.innerText.includes('+q(markers.stale)+')'));
  for(const [session,branch] of [[proof.leftSession,proof.leftBranch],[proof.rightSession,proof.rightBranch]]){
    assert.ok(!q(await snapshot(session,branch)).includes(markers.stale));
  }
  const receipts=await api('runActivity',proof.rightSession,proof.rightBranch);
  assert.ok(receipts.some(run=>run.effects.some(effect=>effect.inputTokens===251&&effect.outputTokens===29)));
  assert.ok(receipts.some(run=>run.requestedRoute.modelId===modelRoutes.beta.model&&run.reportedModel==='beta-reported-model'));
  assert.ok(!receipts.some(run=>run.effects.some(effect=>effect.inputTokens===113)));
  const finished=receipts.find(r=>r.runId===pending.runId);
  assert.equal(finished.state,'completed');assert.deepEqual(finished.requestedRoute,pending.requestedRoute);
  await send(proof.right,markers.afterSwitch);await done(proof.right,markers.afterSwitch);
  assert.deepEqual([(await wire('alpha')).length,(await wire('beta')).length],[priorCount[0]+1,priorCount[1]]);
  const after=(await wire('alpha')).at(-1);
  assert.equal(after.route,modelRoutes.alpha.origin);assert.equal(after.body.model,modelRoutes.alpha.model);
  assert.ok(q(after.body).includes('Unique completed beta wire answer.'));assert.ok(!q(after.body).includes(markers.bodyHit));
  const switched=await api('runActivity',proof.rightSession,proof.rightBranch);
  assert.ok(switched.some(r=>r.requestedRoute.connectionId===proof.alphaConnection&&r.reportedModel==='alpha-reported-model'));
  await changeRoute(h,proof.right,proof.betaConnection,modelRoutes.beta);
}

async function branches(h,proof){
  const {ui,js,api,layout,click,pane,wait,snapshot,send,done,composer,textInput,wire}=h;
  await activate(h,proof.left);
  const original=await snapshot(proof.leftSession,proof.leftBranch);
  const message='Array.from(('+pane(proof.left)+').querySelectorAll("[data-message-id]")).find(m=>m.dataset.messageId==='+q(proof.originalAnswer)+')';
  await click('Branch from here',message);
  await wait(async()=>(await layout()).panes.some(p=>p.sessionId===proof.leftSession&&p.branchId&&p.branchId!==proof.leftBranch),'explicit fork');
  let active=await layout();
  const fork=active.panes.find(p=>p.sessionId===proof.leftSession&&p.branchId&&p.branchId!==proof.leftBranch);
  proof.forkPane=fork.id;proof.forkBranch=fork.branchId;
  const selected=await snapshot(proof.leftSession,fork.branchId);
  assert.deepEqual(selected.messages.map(m=>m.id),[proof.originalUser,proof.originalAnswer]);
  const info=selected.branches.find(b=>b.id===fork.branchId);assert.equal(info.parentId,proof.leftBranch);assert.equal(info.forkKind,'after');
  assert.deepEqual((await api('getChatAccess',proof.leftSession,fork.branchId)).files,[]);
  assert.deepEqual((await api('getChatAccess',proof.leftSession,fork.branchId)).destinations,[]);
  assert.equal(await api('parseFile',proof.selectedFile,proof.leftSession,proof.leftBranch),selectedText);
  await assert.rejects(api('parseFile',proof.selectedFile,proof.leftSession,fork.branchId));
  await assert.rejects(api('selectChatWorkSource',{sessionId:proof.leftSession,branchId:fork.branchId,revision:selected.revision,headMessageId:proof.originalAnswer},proof.selectedReference));
  const originalNow=await snapshot(proof.leftSession,proof.leftBranch);assert.deepEqual(originalNow.messages,original.messages);
  await activate(h,proof.left);
  const user='Array.from(('+pane(proof.left)+').querySelectorAll("[data-message-id]")).find(m=>m.dataset.messageId==='+q(proof.originalUser)+')';
  await click('Edit and resend',user);
  await h.attached(proof.left,'edit-only.md','text/markdown',Buffer.from(editSourceText));
  await textInput(composer(proof.left),markers.edited);await click('Send',pane(proof.left));
  await wait(async()=>((await api('searchChatHistory',markers.edited))).some(hit=>hit.messageId),'persisted edit');
  const hits=await api('searchChatHistory',markers.edited),edited=hits.find(hit=>hit.sessionId===proof.leftSession);
  assert.ok(edited);assert.notEqual(edited.branchId,proof.leftBranch);assert.notEqual(edited.branchId,proof.forkBranch);
  proof.editBranch=edited.branchId;
  await wait(async()=>(await snapshot(proof.leftSession,proof.editBranch)).messages.some(m=>m.message.role==='assistant'),'new answer to edited turn');
  assert.ok(!q((await snapshot(proof.leftSession,proof.editBranch)).messages).includes(markers.bodyHit));
  assert.deepEqual((await snapshot(proof.leftSession,proof.leftBranch)).messages,original.messages);
  const editedSources=(await api('getChatAccess',proof.leftSession,proof.editBranch)).files;
  assert.equal(editedSources.length,1);assert.ok(editedSources[0].includes('edit-only'));
  assert.equal(await api('parseFile',editedSources[0],proof.leftSession,proof.editBranch),editSourceText);
  for(const branchId of [proof.leftBranch,proof.forkBranch]){
    assert.ok(!(await api('getChatAccess',proof.leftSession,branchId)).files.some(name=>name.includes('edit-only')));
    await assert.rejects(api('parseFile',editedSources[0],proof.leftSession,branchId));
  }
  const editBody=(await wire('alpha')).at(-1).body;
  assert.ok(userText(editBody).includes(editSourceText));assert.ok(!q(editBody).includes(adjacentText));
  const total=(await wire('alpha')).length+(await wire('beta')).length;
  const search='document.querySelector(\'[aria-label="Search history"]\')';
  await textInput(search,markers.bodyHit);
  await ui('('+search+').closest("aside").innerText.includes('+q(markers.bodyHit)+')','assistant-only history hit');
  const full=await api('searchChatHistory',markers.bodyHit);
  assert.ok(full.some(hit=>hit.branchId===proof.leftBranch&&hit.messageId===proof.originalAnswer&&hit.snippet.includes(markers.bodyHit)));
  assert.ok(full.some(hit=>hit.branchId===proof.forkBranch&&hit.messageId===proof.originalAnswer));
  assert.ok(!full.some(hit=>hit.sessionId===proof.workSession));
  assert.ok(!full.some(hit=>hit.title.includes(markers.bodyHit)));
  const hitButton='Array.from(('+search+').closest("aside").querySelectorAll(".history-match")).find(b=>b.innerText.includes('+q(markers.bodyHit)+'))';
  await ui('!!('+hitButton+')','clickable full-content result');await js('('+hitButton+').click()');
  const expected=full.find(hit=>hit.snippet.includes(markers.bodyHit));
  await wait(async()=>{const l=await layout(),s=await h.state(l.activePaneId);return s.sessionId===expected.sessionId&&s.branchId===expected.branchId;},'matched branch opened');
  const matched=(await layout()).activePaneId,area='('+pane(matched)+').querySelector(".messages")';
  const matchedMessage='Array.from(('+area+').querySelectorAll("[data-message-id]")).find(m=>m.dataset.messageId==='+q(expected.messageId)+')';
  const hitVisible='(()=>{const m='+matchedMessage+',a='+area+';if(!m||!a)return false;const walk=document.createTreeWalker(m,NodeFilter.SHOW_TEXT);let n;while(n=walk.nextNode()){const i=n.textContent.indexOf('+q(markers.bodyHit)+');if(i<0)continue;const r=document.createRange();r.setStart(n,i);r.setEnd(n,i+'+markers.bodyHit.length+');const hit=r.getBoundingClientRect(),box=a.getBoundingClientRect();return hit.top>=box.top-2&&hit.bottom<=box.bottom+2}return false})()';
  const reopenedSearch='('+pane(matched)+').querySelector(\'[aria-label="Search history"]\')';
  await textInput(reopenedSearch,markers.bodyHit);
  const repeated='Array.from(('+pane(matched)+').querySelectorAll(".history-match")).find(b=>b.innerText.includes('+q(markers.bodyHit)+'))';
  await ui('!!('+repeated+')','repeat same hit from this branch');
  await js('('+area+').scrollTop=('+area+').scrollHeight;('+area+').dispatchEvent(new Event("scroll"))');
  await ui('!('+hitVisible+')','matched words outside scrollport');
  await js('('+repeated+').click()');
  await ui(hitVisible,'selected history match visible in its transcript');
  assert.equal((await wire('alpha')).length+(await wire('beta')).length,total);
}

async function chatToWork(h,proof){
  const {api,js,ui,pane,click,textInput,choose,field,wire,snapshot,wait,send,done}=h;
  const posts=async()=>(await wire('alpha')).length+(await wire('beta')).length;
  const before=await posts(),branch=await snapshot(proof.leftSession,proof.leftBranch);
  proof.origin={sessionId:proof.leftSession,branchId:proof.leftBranch,revision:branch.revision,headMessageId:branch.messages.at(-1).id};
  await assert.rejects(api('selectChatWorkSource',proof.origin,{...proof.selectedReference,size:proof.selectedReference.size+1}));
  await click('Open in Work',pane(proof.left));
  const pick=field('Chat source');await ui('!!('+pick+')','choose an existing Chat source');
  const choices=await js('Array.from(('+pick+').options).map(o=>({value:o.value,name:o.textContent}))');
  const owned=choices.find(o=>o.name.includes('source-for-work'));assert.ok(owned);
  const local=field('Allow local preparation');
  assert.equal(await js('('+local+').checked'),false,'Opening Work alone selects no source or preparation.');
  await choose(pick,owned.value);await click('Use selected Chat source');
  await ui('('+local+').checked','local preparation visibly enabled for the chosen source');
  await js('('+local+').click()');
  await click('Use selected Chat source');
  await ui('!('+local+').checked','a deliberate Off survives explicit source reselection');
  await textInput('document.querySelector("#work-objective")','Review one explicitly selected Chat source');
  await textInput('document.querySelector("#work-criterion")','Retain the selected bytes and the original conversation head');
  if(!await js('!!('+h.button('Create assignment')+')')){
    await choose(field('Answer connection'),proof.alphaConnection);await choose(field('Answer model'),modelRoutes.alpha.model);
  }
  await click('Create assignment');
  await ui('!!('+h.button('Return to originating chat')+')','saved Work assignment with origin');
  const tasks=await api('listWorkTasks');assert.equal(tasks.length,1);const task=await api('getWorkTask',tasks[0].id);
  proof.workTask=task.id;proof.workSession=task.sessionId;proof.workRevision=task.source.revisionId;
  assert.deepEqual(task.chatOrigin,proof.origin);assert.equal(task.source.sha256,digest(selectedText));
  assert.equal(task.source.size,Buffer.byteLength(selectedText));assert.equal(task.allowLocalPreparation,false);
  assert.ok(!q(task).includes(adjacentText));assert.ok(!q(task).includes(markers.bodyHit));
  assert.equal(await posts(),before);
  await click('Return to originating chat');await ui('!!('+pane(proof.left)+')','originating Chat pane');
  assert.equal(await posts(),before);
  await send(proof.left,markers.turnAfterOrigin);await done(proof.left,markers.turnAfterOrigin);
  await click('Work');
  if(!await js('!!('+h.button('Return to originating chat')+')'))await click(task.objective);
  await click('Return to originating chat');
  await ui('!!('+h.button('Show current branch')+')','historical linked head');
  assert.ok(!await js('('+pane(proof.left)+').querySelector(".messages").innerText.includes('+q(markers.turnAfterOrigin)+')'));
  const active=await snapshot(proof.leftSession,proof.leftBranch);assert.ok(active.messages.some(m=>m.message.content?.includes(markers.turnAfterOrigin)));
  await click('Show current branch');await ui('('+pane(proof.left)+').querySelector(".messages").innerText.includes('+q(markers.turnAfterOrigin)+')','restore current branch');
  assert.equal(await posts(),before+1);
}

async function changeRoute(h,paneId,connectionId,spec){
  const {click,pane,field,choose,ui}=h;
  await click('Change model',pane(paneId));
  const panel='document.querySelector(\'[role="dialog"]\')';
  await ui('!!'+panel,'model handoff review');
  await choose(field('Answer connection',panel),connectionId);
  const model=field('Answer model',panel);
  await ui('Array.from(('+model+')?.options||[]).some(o=>o.value==='+q(spec.model)+')','available model');
  await choose(model,spec.model);
  await click('Use this model',panel);
  await ui('!'+panel,'reviewed model route committed');
}

async function capacity(h,proof){
  const {api,ui,wire,send,done,click,pane,release,wait}=h;
  const count=(await wire('beta')).length;
  await changeRoute(h,proof.right,proof.sharedConnection,modelRoutes.shared);
  const route=await api('reviewChatRoute',proof.rightSession,proof.rightBranch);
  assert.equal(route.connectionId,proof.sharedConnection);assert.equal(route.modelId,modelRoutes.shared.model);
  assert.ok(route.destination.startsWith(modelRoutes.shared.origin));assert.equal((await wire('beta')).length,count);
  const prior=await h.snapshot(proof.rightSession,proof.rightBranch);assert.ok(prior.messages.some(m=>m.message.content?.includes(markers.right)));
  await send(proof.left,markers.lane);
  await ui('('+pane(proof.left)+').innerText.includes("Partial alpha.")','physical lane owner');
  await send(proof.right,markers.queued);
  await wait(async()=>(await api('runActivity',proof.rightSession,proof.rightBranch)).some(r=>r.state==='queued'),'second port queued');
  assert.equal((await wire('beta')).length,count);
  await click('Stop',pane(proof.right));
  await wait(async()=>(await api('runActivity',proof.rightSession,proof.rightBranch)).some(r=>r.state==='cancelled'&&r.effects.length===0),'queued recipient stopped');
  assert.ok((await release('alpha',markers.lane,'Shared hardware released.')).found);
  await done(proof.left,'Shared hardware released.');
  assert.equal((await wire('beta')).length,count);
  await changeRoute(h,proof.right,proof.betaConnection,modelRoutes.beta);
  assert.equal((await api('reviewChatRoute',proof.rightSession,proof.rightBranch)).connectionId,proof.betaConnection);
}

async function broadcast(h,proof){
  const {js,ui,api,click,field,textInput,wire,wait}=h;
  const before=[(await wire('alpha')).length,(await wire('beta')).length];
  const shared='Bounded context explicitly shared with both pane routes.';
  await api('saveFact',sharedMemory);
  await api('saveFact',privateMemory,proof.leftSession,proof.leftBranch);
  const panel='document.querySelector(\'[role="dialog"]\')';
  await click('Broadcast');await textInput(field('Prompt',panel),'Unsubmitted comparison');await click('Cancel',panel);
  assert.deepEqual([(await wire('alpha')).length,(await wire('beta')).length],before);
  await click('Broadcast');await ui('('+panel+')?.innerText.includes("Broadcast prompt")','broadcast review');
  await textInput(field('Prompt',panel),markers.broadcast);await textInput(field('Selected context',panel),shared);
  const labels=await js('Array.from(('+panel+').querySelectorAll("label")).filter(l=>l.querySelector(\'input[type="checkbox"]\')).map(l=>l.textContent)');
  assert.ok(labels.some(s=>s.includes(modelRoutes.alpha.label))&&labels.some(s=>s.includes(modelRoutes.beta.label)));
  for(const label of labels){
    const cb='Array.from(('+panel+').querySelectorAll("label")).find(l=>l.textContent==='+q(label)+').querySelector("input")';
    const selected=label.includes(modelRoutes.alpha.label)||label.includes(modelRoutes.beta.label);
    if(await js('('+cb+').checked')!==selected)await js('('+cb+').click()');
  }
  assert.deepEqual([(await wire('alpha')).length,(await wire('beta')).length],before);
  await click('Send to selected models',panel);
  await wait(async()=>(await wire('alpha')).length===before[0]+1&&(await wire('beta')).length===before[1]+1,'two selected broadcast routes');
  for(const name of ['alpha','beta']){
    const received=(await wire(name)).at(-1);assert.equal(received.route,modelRoutes[name].origin);
    const body=received.body,parts=q(body.messages);
    assert.ok(parts.includes(markers.broadcast)&&parts.includes(shared));assert.equal(body.model,modelRoutes[name].model);
    assert.equal(userText(body),markers.broadcast+'\n\nSelected context:\n'+shared);
    for(const marker of [markers.first,markers.left,markers.right,markers.heldLeft,markers.draftLeft,selectedText,adjacentText,sharedMemory,privateMemory])assert.ok(!parts.includes(marker));
    assert.equal(body.tools?.length||0,0);
  }
  const layout=await api('getChatPaneLayout');assert.ok(layout.panes.length>=4);
  proof.broadcastScope=layout.panes.filter(row=>row.sessionId&&row.sessionId!==proof.leftSession&&row.sessionId!==proof.rightSession)
    .map(row=>({sessionId:row.sessionId,branchId:row.branchId}));
  assert.ok(proof.broadcastScope.length>=2);
  const issued=h.broadcastCapture();assert.ok(issued?.group?.groupId);
  const replay=await api('createChatBroadcast',issued.input);assert.equal(replay.groupId,issued.group.groupId);
  assert.deepEqual(replay.recipients.map(r=>r.clientSendId),issued.group.recipients.map(r=>r.clientSendId));
  for(const recipient of replay.recipients){
    await js('browserChat.streamChatBroadcast('+q(replay.groupId)+','+q(recipient.paneId)+',()=>{}).catch(()=>{})');
    const access=await api('getChatAccess',recipient.sessionId,recipient.branchId);
    assert.deepEqual(access.files,[]);assert.deepEqual(access.destinations,[]);
  }
  assert.deepEqual([(await wire('alpha')).length,(await wire('beta')).length],[before[0]+1,before[1]+1]);
}

function physical(profile,session,branch){
  const db=new DatabaseSync(path.join(profile,'browser-chat.sqlite'),{readOnly:true});
  try{
    assert.equal(db.prepare('PRAGMA integrity_check').get().integrity_check,'ok');
    const messages=db.prepare('SELECT message_id,json FROM branch_transcript WHERE session_id=? AND branch_id=? ORDER BY position')
      .all(session,branch).map(row=>({id:row.message_id,message:JSON.parse(row.json)}));
    const receipts=db.prepare("SELECT value FROM meta WHERE key GLOB 'run-ledger:v1:*'").all().map(row=>JSON.parse(row.value))
      .filter(run=>run.sessionId===session&&run.branchId===branch);
    return {messages,receipts};
  }finally{db.close();}
}

async function paired(h,left,right){
  await h.api('selectChatPane',left);await h.api('splitChatPane',right);
  await h.load();
  await h.ui('!!('+h.pane(left)+')&&!!('+h.pane(right)+')','two chosen visible panes');
}

async function draftState(h,proof){
  const {api,js,ui,wait,state,send,click,composer,pane,attached,textInput,wire}=h;
  const original=await api('openChatPane',proof.leftSession,proof.leftBranch);proof.draftPane=original.id;
  await paired(h,proof.draftPane,proof.right);
  const beforeFailure=[(await wire('alpha')).length,(await wire('beta')).length];
  await send(proof.right,markers.failed);
  await wait(async()=>Boolean((await state(proof.right)).error),'right-pane provider error');
  assert.deepEqual([(await wire('alpha')).length,(await wire('beta')).length],[beforeFailure[0],beforeFailure[1]+1]);
  const message=(await state(proof.right)).error;assert.ok(message);proof.error=message;
  assert.ok(!(await state(proof.draftPane)).error.includes(message));
  await textInput(composer(proof.draftPane),markers.draftLeft);
  await textInput(composer(proof.right),markers.draftRight);
  await attached(proof.draftPane,'retained-opaque.bin','application/octet-stream',binary);
  const scroll='('+pane(proof.draftPane)+').querySelector(".messages")';
  await ui('('+scroll+').scrollHeight>('+scroll+').clientHeight+150','scrollable source history');
  await js('('+scroll+').scrollTop=103;('+scroll+').dispatchEvent(new Event("scroll"))');
  await wait(async()=>{const p=await state(proof.draftPane);return p.draft===markers.draftLeft&&p.attachmentCount===1&&Math.abs(p.scrollTop-103)<2;},'durable first draft, attachment and scroll');
  await wait(async()=>(await state(proof.right)).draft===markers.draftRight,'second independent draft');
  const counts=async()=>(await wire('alpha')).length+(await wire('beta')).length;
  const prior=await counts();await click('Work');await ui('!!document.querySelector(\'[aria-label="Workspace"]\')','Work tab');
  await click('Chat');await ui('('+composer(proof.draftPane)+')?.value==='+q(markers.draftLeft),'return to unsent Chat draft');
  assert.equal(await counts(),prior);
  proof.layout=await h.layout();
  proof.draftView=await state(proof.draftPane);delete proof.draftView.attachments;
  proof.rightView=await state(proof.right);delete proof.rightView.attachments;
  assert.equal(proof.rightView.error,proof.error);
  assert.equal(proof.draftView.draft,markers.draftLeft);assert.equal(proof.rightView.draft,markers.draftRight);
  assert.equal(proof.draftView.attachmentCount,1);assert.equal(proof.rightView.attachmentCount,0);
  assert.equal(proof.draftView.route.connectionId,proof.alphaConnection);assert.equal(proof.rightView.route.connectionId,proof.betaConnection);
}

async function reopened(h,proof){
  const {layout,state,ui,composer,api,js}=h,restored=await layout();
  assert.equal(restored.activePaneId,proof.layout.activePaneId);assert.equal(restored.splitPaneId,proof.layout.splitPaneId);
  for(const [id,old] of [[proof.draftPane,proof.draftView],[proof.right,proof.rightView]]){
    const p=await state(id);
    for(const key of ['sessionId','branchId','draft','error','attachmentCount','skillIds','tools','reasoning','route'])assert.deepEqual(p[key],old[key]);
    await ui('('+composer(id)+')?.value==='+q(old.draft),'reopened draft for '+id);
    if(id===proof.draftPane){
      assert.ok(Math.abs(p.scrollTop-old.scrollTop)<2);
      const bytes=await js('browserChat.getChatPane('+q(id)+').then(p=>Array.from(new Uint8Array(p.attachments[0].data)))');
      assert.deepEqual(bytes,[...binary]);assert.equal(p.attachments[0].name,'retained-opaque.bin');
    }
  }
  const task=await api('getWorkTask',proof.workTask);assert.deepEqual(task.chatOrigin,proof.origin);
  const hits=await api('searchChatHistory',markers.bodyHit);assert.ok(hits.some(hit=>hit.branchId===proof.leftBranch));
  const effects=(await api('runActivity',proof.rightSession,proof.rightBranch)).flatMap(run=>run.effects);
  assert.ok(effects.some(e=>e.inputTokens===251&&e.outputTokens===29));
  const egress=await api('getChatAccess',proof.leftSession,proof.forkBranch);
  assert.deepEqual(egress.destinations,[]);assert.deepEqual(egress.files,[]);
  const screenshot=path.resolve(__dirname,'../artifacts/expansion/p2.1');
  fs.mkdirSync(screenshot,{recursive:true});
  const composersFit='Array.from(document.querySelectorAll(\'[data-pane-id]:not([hidden]) textarea[aria-label="Message"]\')).every(t=>{const p=t.closest("[data-pane-id]").getBoundingClientRect(),r=t.getBoundingClientRect();return r.width>40&&r.height>10&&r.left>=p.left-1&&r.right<=p.right+1&&r.top>=p.top-1&&r.bottom<=Math.min(p.bottom,window.innerHeight)+1})';
  await ui(composersFit,'both restored composers inside their panes');
  const image=await h.win.webContents.capturePage();assert.ok(!image.isEmpty());
  fs.writeFileSync(path.join(screenshot,'restored-panes.png'),image.toPNG());
  const wide=h.win.getContentSize();
  h.win.setContentSize(760,800);
  await ui('window.innerWidth<=800&&getComputedStyle(document.querySelector(".pane-grid")).flexDirection==="column"','stacked split');
  await ui(composersFit,'both narrow composers usable');
  h.win.setContentSize(...wide);
  await h.click('Close split');
  await h.wait(async()=>{const l=await layout();return !l.splitPaneId&&l.panes.some(p=>p.id===proof.draftPane)&&l.panes.some(p=>p.id===proof.right);},'both tabs retained when split closed');
  await activate(h,proof.draftPane);await h.click('Close tab');
  await h.wait(async()=>!(await layout()).panes.some(p=>p.id===proof.draftPane),'selected tab closed');
  const other=(await layout()).activePaneId,search='('+h.pane(other)+').querySelector(\'[aria-label="Search history"]\')';
  await h.textInput(search,'Shared hardware released.');
  const match='Array.from(('+h.pane(other)+').querySelectorAll(".history-match")).find(b=>b.innerText.includes("Shared hardware released."))';
  await ui('!!('+match+')','closed tab found by its assistant text');await js('('+match+').click()');
  await h.wait(async()=>(await layout()).activePaneId===proof.draftPane,'closed original tab reopened');
  await ui('('+composer(proof.draftPane)+')?.value==='+q(markers.draftLeft),'closed tab restored its unsent text');
  const reopenedBytes=await js('browserChat.getChatPane('+q(proof.draftPane)+').then(p=>Array.from(new Uint8Array(p.attachments[0].data)))');
  assert.deepEqual(reopenedBytes,[...binary]);
}

async function regenerateWithDraft(h,proof){
  const {api,layout,load,state,ui,js,pane,composer,click,textInput,attached,snapshot,send,done,wire}=h;
  const original=await api('openChatDraft'),question='Regeneration fixture original question';
  const draft='  Unsent follow-up must stay on the original branch.  ';
  await load();
  await send(original.id,question);
  await done(original.id,question);
  const source=await state(original.id);
  const before=await snapshot(source.sessionId,source.branchId);
  await textInput(composer(original.id),draft);
  await attached(original.id,'unrelated-draft.bin','application/octet-stream',binary);
  await click('Regenerate response',pane(original.id));
  await h.wait(async()=>{
    const current=await layout();
    return current.activePaneId!==original.id&&current.panes.some(p=>p.id===current.activePaneId&&p.sessionId===source.sessionId&&p.branchId!==source.branchId);
  },'regenerated answer in a separate pane');
  const regenerated=await state((await layout()).activePaneId);
  await done(regenerated.id,question);
  assert.equal(regenerated.draft,'');assert.equal(regenerated.attachmentCount,0);
  const sent=(await wire('alpha')).at(-1);
  assert.equal(sent.text,question);assert.ok(!q(sent.body).includes('Unsent follow-up'));
  assert.deepEqual((await snapshot(source.sessionId,source.branchId)).messages,before.messages);
  const originalTab='document.querySelector('+q('[role="tab"][aria-controls="view-'+original.id+'"]')+')';
  await js(originalTab+'.click()');
  await ui('('+composer(original.id)+')?.value==='+q(draft),'original unsent text visible');
  const restored=await state(original.id);
  assert.equal(restored.attachments[0].name,'unrelated-draft.bin');
  assert.deepEqual(Buffer.from(restored.attachments[0].data),binary);
  h.rejectNextTabClose();
  await click('Close tab');
  await ui('('+composer(original.id)+')?.disabled','composer held during tab close');
  await ui('document.body.innerText.includes("Fixture close failure") && !('+composer(original.id)+').disabled','failed tab close restores the composer');
  assert.equal(await js('('+composer(original.id)+').value'),draft);
  proof.regeneratePane=original.id;
  proof.regenerateDraft=draft+'last edit before closing';
  await textInput(composer(original.id),draft+'typing…');
  await textInput(composer(original.id),proof.regenerateDraft);
  await js(`(()=>{
    const read=File.prototype.arrayBuffer;
    File.prototype.arrayBuffer=function(){
      if(this.name!=='read-during-close.bin')return read.call(this);
      const file=this;
      return new Promise(resolve=>setTimeout(resolve,300)).then(()=>read.call(file));
    };
    const input=(${pane(original.id)}).querySelector('input[type="file"]');
    const pick=new DataTransfer();
    pick.items.add(new File([Uint8Array.from(${q([...binary])})],'read-during-close.bin'));
    input.files=pick.files;
    input.dispatchEvent(new Event('change',{bubbles:true}));
  })()`);
}

async function stage(mode,root){
  const h=await native(mode,root),file=path.join(root,'proof.json'),proof=fs.existsSync(file)?json(file):{};
  const actions={single:singleton,independent,work:chatToWork,capacity,comparison:broadcast,branches,drafts:draftState,reopen:reopened,regenerate:regenerateWithDraft};
  await actions[mode](h,proof);
  save(file,proof);h.win.close();
}

async function drive(){
  const root=fs.mkdtempSync(path.join(fs.realpathSync(os.tmpdir()),'browser-chat-pane-verifier-'));
  const profile=path.join(root,'profile');fs.mkdirSync(profile);
  fs.writeFileSync(path.join(profile,'mcp.config.json'),q({servers:{}}));
  const alpha=await provider('alpha'),beta=await provider('beta');
  save(path.join(root,'origins.json'),{alpha:alpha.origin,beta:beta.origin});
  try{
    for(const mode of ['single','independent','work','capacity','comparison','branches','drafts','reopen','regenerate']){
      const before=alpha.calls.length+beta.calls.length;await launch(mode,root);
      assert.ok(!fs.existsSync(path.join(root,'unexpected-egress')));assert.deepEqual([...alpha.unexpected,...beta.unexpected],[]);
      if(mode==='reopen')assert.equal(alpha.calls.length+beta.calls.length,before,'Restoring pane state must not submit prompts.');
      console.log('P2.1 native stage passed:',mode);
    }
    const proof=json(path.join(root,'proof.json'));
    const original=physical(profile,proof.leftSession,proof.leftBranch),fork=physical(profile,proof.leftSession,proof.forkBranch);
    assert.equal(original.messages[0].id,proof.originalUser);assert.equal(original.messages[1].id,proof.originalAnswer);
    assert.deepEqual(fork.messages.map(item=>item.id),[proof.originalUser,proof.originalAnswer]);
    assert.ok(!q(original).includes(markers.stale));assert.ok(!q(fork).includes(markers.stale));
    const db=new DatabaseSync(path.join(profile,'browser-chat.sqlite'),{readOnly:true});
    try{
      const group=db.prepare('SELECT * FROM chat_broadcast_groups WHERE prompt=?').get(markers.broadcast);
      assert.ok(group);assert.equal(db.prepare('SELECT COUNT(*) n FROM chat_broadcast_recipients WHERE group_id=? AND claimed_at IS NOT NULL').get(group.id).n,2);
      const row=db.prepare('SELECT a.name,a.bytes,a.sha256,s.draft FROM chat_pane_attachments a JOIN chat_pane_states s ON a.state_id=s.id JOIN chat_panes p ON p.state_id=s.id WHERE p.id=?').get(proof.draftPane);
      assert.equal(row.name,'retained-opaque.bin');assert.equal(row.draft,markers.draftLeft);
      assert.deepEqual(Buffer.from(row.bytes),binary);assert.equal(row.sha256,digest(binary));
      const regeneratedDraft=db.prepare('SELECT a.name,a.bytes,s.draft FROM chat_pane_attachments a JOIN chat_pane_states s ON a.state_id=s.id JOIN chat_panes p ON p.state_id=s.id WHERE p.id=? ORDER BY a.position').all(proof.regeneratePane);
      assert.deepEqual(regeneratedDraft.map(item=>item.name),['unrelated-draft.bin','read-during-close.bin']);
      for(const item of regeneratedDraft){assert.equal(item.draft,proof.regenerateDraft);assert.deepEqual(Buffer.from(item.bytes),binary);}
      assert.equal(digest(fs.readFileSync(path.join(profile,'work-content',digest(selectedText)))),digest(selectedText));
    }finally{db.close();}
    console.log('P2.1 native pane scope, split, return to Work origin, route change, broadcast, branching, full-content search, draft bytes, targeted Stop and restart passed.');
  }finally{
    for(const endpoint of [alpha,beta]){endpoint.server.closeAllConnections();await new Promise(resolve=>endpoint.server.close(resolve));}
    fs.rmSync(root,{recursive:true,force:true});
  }
}

(process.versions.electron?stage(...process.argv.slice(-2)):drive()).catch(error=>{
  console.error(error);if(process.versions.electron)require('electron').app.exit(1);else process.exitCode=1;
});
