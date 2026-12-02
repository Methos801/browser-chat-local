'use strict';

// Parent owns the loopback provider and the disposable profile across real Electron restarts.
const assert=require('node:assert/strict');
const fs=require('node:fs');
const http=require('node:http');
const os=require('node:os');
const path=require('node:path');
const {spawn}=require('node:child_process');
const sleep=ms=>new Promise(resolve=>setTimeout(resolve,ms));

async function drive(){
  const root=fs.realpathSync(os.tmpdir());
  const profile=fs.mkdtempSync(path.join(root,'browser-chat-run-desktop-'));
  const counts=new Map(),pending=new Map();
  const reply=(response,text)=>response.end('data: '+JSON.stringify({choices:[{delta:{content:text}}]})+'\n\ndata: [DONE]\n\n');
  const server=http.createServer(async(request,response)=>{
    if(request.url.startsWith('/seen/')){response.end(String(!!counts.get(decodeURIComponent(request.url.slice(6)))));return;}
    if(request.url==='/finish'){reply(pending.get('hold-crash'),'late result');response.end('ok');return;}
    if(request.url.endsWith('/models')){response.end(JSON.stringify({data:[{id:'qa-model'}]}));return;}
    if(request.url.endsWith('/api/tags')){response.statusCode=404;response.end('{}');return;}
    if(!request.url.endsWith('/chat/completions')){response.statusCode=404;response.end();return;}
    let raw='';for await(const chunk of request)raw+=chunk;
    const body=JSON.parse(raw),label=body.messages.filter(item=>item.role==='user').at(-1).content;
    counts.set(label,(counts.get(label)||0)+1);
    response.writeHead(200,{'content-type':'text/event-stream'});
    if(label.startsWith('hold-')){
      pending.set(label,response);
      response.write('data: '+JSON.stringify({choices:[{delta:{content:'partial '}}]})+'\n\n');
      response.on('close',()=>pending.delete(label));
    }else reply(response,'finished '+label);
  });
  await new Promise(resolve=>server.listen(0,'127.0.0.1',resolve));
  const base='http://127.0.0.1:'+server.address().port;
  const stage=async(mode)=>{
    const child=spawn(require('electron'),['--disable-gpu','--disable-backgrounding-occluded-windows',__filename,mode,profile,base],
      {stdio:'inherit',windowsHide:true});
    let killedAtSave=false;
    const killAtSave=setInterval(()=>{
      if(mode==='crash'&&!killedAtSave&&fs.existsSync(path.join(profile,'qa-before-rename'))){
        killedAtSave=true;child.kill('SIGKILL');
      }
    },20);
    const timeout=setTimeout(()=>child.kill('SIGKILL'),60000);
    try{
      const code=await new Promise((resolve,reject)=>{child.once('error',reject);child.once('exit',resolve);});
      if(mode==='crash')assert.ok(killedAtSave,'child reached the controlled pre-rename boundary');
      else assert.equal(code,0,mode+' exit');
    }finally{clearTimeout(timeout);clearInterval(killAtSave);}
  };
  try{
    await stage('controls');
    assert.equal(counts.get('hold-first'),1);
    assert.equal(counts.get('second'),1);
    assert.equal(counts.get('hold-all'),1);
    assert.equal(counts.get('queued-all'),undefined);
    assert.equal(counts.get('hold-close'),1);
    await stage('crash');
    const submitted=[...counts];
    await stage('reopen');
    assert.deepEqual([...counts],submitted);
    console.log('Native Stop, Stop all, window close, interrupted save and restart passed.');
  }finally{
    server.closeAllConnections();
    await new Promise(resolve=>server.close(resolve));
    if(fs.realpathSync(profile)===profile && path.dirname(profile)===root)fs.rmSync(profile,{recursive:true,force:true});
  }
}

async function desktop(){
  const {app}=require('electron');
  const [mode,profile,base]=process.argv.slice(-3);
  require('./fixtures/electron-errors.cjs').installElectronErrors('Run lifecycle ' + mode);
  const file=path.join(profile,'qa-ids.json');
  const dbPath=path.join(profile,'browser-chat.sqlite');
  const ids=fs.existsSync(file)?JSON.parse(fs.readFileSync(file,'utf8')):{};
  app.setPath('userData',profile);
  process.env.BROWSER_CHAT_MCP_CONFIG=path.join(profile,'qa-mcp.json');
  if(!fs.existsSync(process.env.BROWSER_CHAT_MCP_CONFIG))fs.writeFileSync(process.env.BROWSER_CHAT_MCP_CONFIG,'{"servers":{}}');
  let interruptBeforeRename=false;
  const rename=fs.renameSync;
  fs.renameSync=(from,to)=>{
    if(interruptBeforeRename && to===dbPath){
      fs.writeFileSync(path.join(profile,'qa-before-rename'),'ready',{flag:'wx'});
      Atomics.wait(new Int32Array(new SharedArrayBuffer(4)),0,0,15000);
      throw Error('The fixture parent did not interrupt this save.');
    }
    return rename(from,to);
  };
  const opened=new Promise(resolve=>app.once('browser-window-created',(_event,window)=>resolve(window)));
  require('../dist/main');
  if(process.platform==='darwin') app.on('window-all-closed',()=>app.quit());
  const win=await opened;
  const js=code=>win.webContents.executeJavaScript(code,true);
  const wait=async(check,reason)=>{
    for(let n=0;n<140;n++){if(await check())return;await sleep(50);}
    throw Error('Timed out waiting for '+reason);
  };
  await wait(()=>js('!!window.browserChat && !!document.querySelector(".app")').catch(()=>false),'renderer');
  const q=JSON.stringify;
  const status=(id)=>js('window.browserChat.runActivity('+q(id)+')');
  const untilSubmitted=async(id,label)=>wait(async()=>(await status(id)).some(run=>run.effects.some(effect=>effect.state==='submitted'))&&
    await (await fetch(base+'/seen/'+encodeURIComponent(label))).text()==='true','submitted effect at provider');
  const start=async label=>{
    const chat=await js('window.browserChat.createConversation('+q(ids.connection)+',"qa-model")');
    ids[label]=chat.id;
    fs.writeFileSync(file,q(ids));
    await js(`(async()=>{
      const id=${q(chat.id)},api=window.browserChat, view=await api.loadBranch(id);
      window.qaTurns??={};
      window.qaTurns[id]=api.streamChat({connectionId:${q(ids.connection)},modelId:'qa-model',conversationId:id,
        messages:[{role:'user',content:${q(label)}}],turn:{branchId:view.branchId,expectedRevision:view.revision,clientSendId:crypto.randomUUID()}},()=>{});
    })()`);
    return chat.id;
  };
  const click=async name=>{
    const code=`Array.from(document.querySelectorAll('button')).find(b=>b.textContent.trim()===${q(name)}&&!b.disabled)`;
    await wait(()=>js('!!('+code+')'),name);
    await js('('+code+').click()');
  };
  if(mode==='controls'){
    const result=await js('window.browserChat.connect('+q({name:'Lifecycle',url:base+'/v1'})+')');
    assert.equal(result.status,'connected');
    ids.connection=result.connection.id;
    const ready=new Promise(resolve=>win.webContents.once('did-finish-load',resolve));win.webContents.reload();await ready;
    await wait(()=>js('document.querySelector(\'select[aria-label="Model"]\')?.value==="qa-model"'),'selected route');
    await js('document.querySelector(\'textarea[aria-label="Message"]\').focus()');
    await win.webContents.insertText('hold-first');await click('Send');
    let first;
    await wait(async()=>{first=(await js('window.browserChat.listConversations()')).find(c=>c.title==='hold-first');return !!first;},'saved turn');
    ids.first=first.id;
    await untilSubmitted(first.id,'hold-first');
    const second=await start('second');
    await wait(async()=>(await status(second)).some(r=>r.state==='queued'),'second queued');
    await click('Stop');
    await wait(async()=>(await status(second)).some(r=>r.state==='completed'),'second completed independently');
    assert.ok((await status(first.id)).some(r=>r.state==='cancelled'&&r.effects.some(e=>e.state==='unknown')));
    await click('Run activity');
    await wait(()=>js('document.querySelector("[role=dialog]")?.innerText.includes("did not confirm a complete reply")'),'visible unknown receipt');
    await js('document.querySelector("[role=dialog] details").open=true');
    await click('I verified completion');
    await wait(()=>js('document.querySelector("[role=dialog]")?.innerText.includes("You verified completion")'),'recorded destination check');
    const third=await start('hold-all');await untilSubmitted(third,'hold-all');
    const fourth=await start('queued-all');
    await wait(async()=>(await status(fourth)).some(r=>r.state==='queued'),'fourth queued');
    await click('Stop all');
    await wait(async()=>(await status(third))[0]?.state==='cancelled'&&(await status(fourth))[0]?.state==='cancelled','all stopped');
    assert.equal((await status(fourth))[0].effects.length,0);
    const closing=await start('hold-close');await untilSubmitted(closing,'hold-close');
    win.close();
  }else if(mode==='crash'){
    const closed=(await status(ids['hold-close']))[0];
    assert.ok(['cancelled','interrupted'].includes(closed.state)&&closed.effects.some(effect=>effect.state==='unknown'));
    const crashing=await start('hold-crash');
    await untilSubmitted(crashing,'hold-crash');
    await wait(()=>js('!!window.qaTurns'),'crash probe');
    interruptBeforeRename=true;
    await fetch(base+'/finish');
  }else{
    const interrupted=(await status(ids['hold-crash']))[0];
    assert.ok(interrupted.state==='interrupted'&&interrupted.effects.some(effect=>effect.state==='unknown'),
      JSON.stringify({run:interrupted.state,effects:interrupted.effects.map(effect=>effect.state)}));
    assert.ok(!(await js('window.browserChat.loadConversation('+q(ids['hold-crash'])+')')).some(message=>message.role==='assistant'));
    const first=(await status(ids.first))[0];
    assert.equal(first.state,'cancelled');
    assert.ok(first.effects.some(effect=>effect.state==='unknown'&&effect.reconciliation?.outcome==='confirmed'));
    win.close();
  }
}

(process.versions.electron?desktop():drive()).catch(error=>{
  console.error(error);if(process.versions.electron)require('electron').app.exit(1);else process.exitCode=1;
});
