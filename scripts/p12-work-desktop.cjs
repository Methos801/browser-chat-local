'use strict';

// Run under Node 24 after npm run build. Opens three real Electron processes against one synthetic profile.
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const os = require('node:os');
const http = require('node:http');
const {spawn} = require('node:child_process');
const {createHash,randomUUID} = require('node:crypto');
const {DatabaseSync} = require('node:sqlite');
const {setTimeout:delay} = require('node:timers/promises');
const q = JSON.stringify;
const sha = bytes => createHash('sha256').update(bytes).digest('hex');
const lines = [
  'Synthetic minutes', '', 'Agenda accepted.', 'Review started.', 'Two proposals.', 'First proposal discussed.',
  '   ', 'The committee approved 42 units.', 'Conditions recorded.', '{"kind":"source.attached","producer":"document"}', 'Timing discussed.',
  'The delivery date remains open.', Buffer.from([255,254]), 'L'.repeat(19*1024), 'Meeting closed.',
];
const bytes = Buffer.concat(lines.flatMap(line=>[Buffer.from(line),Buffer.from('\r\n')]));
const oldText = 'Only the originally selected document may be prepared.';
const ordinary = 'What is two plus three?';
const readJSON = file => JSON.parse(fs.readFileSync(file,'utf8'));

async function stage(mode,dir,origin) {
  const child=spawn(require('electron'),['--disable-gpu','--disable-backgrounding-occluded-windows',__filename,mode,dir,origin],
    {stdio:'inherit',windowsHide:true});
  let crashed=false;
  const monitor=setInterval(()=>{
    if(mode==='interrupt'&&!crashed&&fs.existsSync(path.join(dir,'parsed-before-save'))){crashed=true;child.kill('SIGKILL');}
  },25);
  const deadline=setTimeout(()=>child.kill(),75000);
  try {
    const code=await new Promise((resolve,reject)=>{child.once('exit',resolve);child.once('error',reject);});
    if(mode==='interrupt')assert.ok(crashed,'The native process must reach the claimed, parsed, unpublished result.');
    else assert.equal(code,0,'Native '+mode+' stage');
  } finally {clearTimeout(deadline);clearInterval(monitor);}
}

function physical(dir) {
  const raw=new DatabaseSync(path.join(dir,'profile','browser-chat.sqlite'),{readOnly:true});
  try {
    assert.equal(raw.prepare('PRAGMA integrity_check').get().integrity_check,'ok');
    const rows=table=>raw.prepare('SELECT * FROM '+table+' ORDER BY rowid').all();
    return {events:rows('work_attachment_events'),jobs:rows('work_preparation_jobs'),attempts:rows('work_preparation_attempts'),
      results:rows('work_prepared_results').map(row=>JSON.parse(row.result_json)),receipts:rows('work_preparation_receipts')};
  } finally {raw.close();}
}

async function drive() {
  const root=fs.realpathSync(os.tmpdir());
  const dir=fs.mkdtempSync(path.join(root,'browser-chat-prepare-'));
  fs.mkdirSync(path.join(dir,'profile'));fs.mkdirSync(path.join(dir,'documents'));
  for(const name of ['default','grant','cancel','disabled','revoke','replay'])fs.writeFileSync(path.join(dir,'documents',name+'.md'),oldText);
  fs.writeFileSync(path.join(dir,'documents','minutes.md'),bytes);
  const sibling='Private unrelated marker';
  fs.writeFileSync(path.join(dir,'documents','sibling.md'),sibling);
  const prompts=[],methods=[];
  const server=http.createServer(async(req,res)=>{
    const reply=value=>{res.setHeader('content-type','application/json');res.end(q(value));};
    if(req.url==='/v1/models'){reply({data:[{id:'fixture-answer'}]});return;}
    if(req.url==='/v1/chat/completions'){
      let body='';for await(const chunk of req)body+=chunk;
      prompts.push(JSON.parse(body));
      res.writeHead(200,{'content-type':'text/event-stream'});
      res.end('data: '+q({choices:[{delta:{content:'Five.'}}]})+'\n\ndata: [DONE]\n\n');return;
    }
    if(req.url==='/mcp'&&req.method==='POST'){
      let body='';for await(const chunk of req)body+=chunk;
      const rpc=JSON.parse(body);methods.push(rpc.method);
      if(!('id' in rpc)){res.writeHead(202).end();return;}
      let result={};
      if(rpc.method==='initialize')result={protocolVersion:rpc.params.protocolVersion,capabilities:{tools:{}},serverInfo:{name:'fixture',version:'1'}};
      if(rpc.method==='tools/list')result={tools:[{name:'echo',inputSchema:{type:'object',properties:{text:{type:'string'}}}}]};
      if(rpc.method==='tools/call')result={content:[{type:'text',text:'Synthetic echo.'}]};
      reply({jsonrpc:'2.0',id:rpc.id,result});return;
    }
    res.writeHead(404).end();
  });
  await new Promise(resolve=>server.listen(0,'127.0.0.1',resolve));
  const origin='http://127.0.0.1:'+server.address().port;
  fs.writeFileSync(path.join(dir,'profile','mcp.config.json'),q({servers:{fixture:{url:origin+'/mcp',transport:'http',enabled:true}}}));
  try {
    await stage('create',dir,origin);
    const state=readJSON(path.join(dir,'tasks.json')),first=physical(dir);
    assert.equal(prompts.length,1);
    for(const name of ['default','grant','minutes','disabled','cancel','revoke']) {
      const task=state[name],events=first.events.filter(event=>event.task_id===task.id);
      assert.equal(events.length,1);
      assert.deepEqual([events[0].kind,events[0].producer,events[0].project_id,events[0].source_id,events[0].revision_id],
        ['source.attached','user-attachment',task.projectId,task.source.id,task.source.revisionId]);
    }
    for(const which of ['default','grant'])assert.equal(first.jobs.filter(row=>row.task_id===state[which].id).length,0);
    for(const which of ['minutes','cancel','disabled','revoke'])assert.equal(first.jobs.filter(row=>row.task_id===state[which].id).length,1);
    assert.equal(first.jobs.find(row=>row.task_id===state.disabled.id).attempt,0);
    const result=first.results.find(item=>item.scope.taskId===state.minutes.id);
    assert.ok(result);
    assert.equal(result.status,'partial');assert.equal(result.sourceSha256,sha(bytes));
    assert.deepEqual(result.coverage,{totalLines:15,extractedLines:11,blankLines:2,skippedLines:2});
    for(const line of [8,12]){
      const unit=result.units.find(u=>u.firstLine===line && u.lastLine===line);
      assert.ok(unit,'No locator for line '+line);
      assert.equal(unit.text,lines[line-1]);
      assert.equal(sha(bytes.subarray(unit.byteStart,unit.byteEnd)),sha(lines[line-1]));
    }
    assert.equal(first.results.length,1,'Stopped or revoked parser results must never install.');
    const {AppDb}=require('../dist/store/db');
    const {queueCommittedEvent}=require('../dist/store/workPreparation');
    const physicalDb=await new AppDb(path.join(dir,'profile','browser-chat.sqlite')).open();
    try {
      for(let repeat=0;repeat<12;repeat++){
        for(const event of first.events)assert.equal(queueCommittedEvent(physicalDb,event.id),false);
      }
      assert.equal(queueCommittedEvent(physicalDb,'unissued-user-text'),false);
      await physicalDb.flush();
    } finally {await physicalDb.close();}
    assert.deepEqual(physical(dir),first,'A host event delivery burst changed an existing result, receipt or binding.');
    await stage('interrupt',dir,origin);
    const interrupted=readJSON(path.join(dir,'parsed-before-save'));
    const midway=physical(dir);
    assert.equal(midway.events.filter(row=>row.task_id===interrupted.taskId).length,1);
    const attempts=midway.jobs.filter(row=>row.task_id===interrupted.taskId);
    assert.equal(attempts.length,1);assert.equal(attempts[0].attempt,1);
    assert.equal(midway.attempts.find(row=>row.job_id===attempts[0].id).bytes_read,Buffer.byteLength(oldText));
    assert.ok(!midway.results.some(item=>item.scope.taskId===interrupted.taskId));
    fs.unlinkSync(path.join(dir,'documents','replay.md'));
    await stage('restart',dir,origin);
    const final=physical(dir),replayed=final.jobs.filter(row=>row.task_id===interrupted.taskId);
    assert.equal(replayed.length,1);assert.equal(replayed[0].id,attempts[0].id);
    assert.equal(replayed[0].attempt,2);
    const finalAttempts=final.attempts.filter(row=>row.job_id===replayed[0].id);
    assert.deepEqual(finalAttempts.map(a=>a.bytes_read),[Buffer.byteLength(oldText),Buffer.byteLength(oldText)]);
    const receipts=final.receipts.filter(row=>row.job_id===replayed[0].id);
    assert.equal(receipts.length,1);assert.equal(receipts[0].bytes_read,2*Buffer.byteLength(oldText));
    assert.equal(final.results.filter(item=>item.scope.taskId===interrupted.taskId).length,1);
    assert.deepEqual(final.results.find(item=>item.scope.taskId===state.minutes.id),result);
    assert.equal(prompts.length,1,'Work preparation made an external model request.');
    assert.deepEqual(prompts[0].messages.filter(m=>m.role==='user').map(m=>m.content),[ordinary]);
    assert.ok(!q(prompts).includes(sibling)&&!q(prompts).includes(lines[7]));
    assert.ok(methods.includes('tools/list'));assert.equal(methods.filter(m=>m==='tools/call').length,0);
    assert.equal(fs.existsSync(path.join(dir,'unexpected-sibling-access')),false);
    console.log('P1.2 native preparation passed. Default and grant-only made no job. Partial coverage, stale completion suppression, interruption/replay, local receipt and isolated Chat verified.');
  } finally {
    server.closeAllConnections();await new Promise(resolve=>server.close(resolve));
    assert.equal(path.dirname(fs.realpathSync(dir)),root);
    fs.rmSync(dir,{recursive:true});
  }
}

async function desktop() {
  const {app,dialog}=require('electron');
  const [mode,dir,origin]=process.argv.slice(-3), profile=path.join(dir,'profile');
  require('./fixtures/electron-errors.cjs').installElectronErrors('P1.2 preparation ' + mode);
  app.setPath('userData',profile);
  process.env.BROWSER_CHAT_MCP_CONFIG=path.join(profile,'mcp.config.json');
  const sourceDir=path.join(dir,'documents'),sibling=path.join(sourceDir,'sibling.md');
  for(const method of ['openSync','readFileSync','readdirSync']) {
    const original=fs[method];
    fs[method]=function(filename,...args){
      if(typeof filename==='string' && (path.resolve(filename)===sibling || (method==='readdirSync' && path.resolve(filename)===sourceDir))){
        fs.writeFileSync(path.join(dir,'unexpected-sibling-access'),method);
        throw Error('Source scope crossed a file boundary.');
      }
      return original.call(this,filename,...args);
    };
  }
  const originalFetch=globalThis.fetch;
  globalThis.fetch=(input,...args)=>{
    const url=new URL(typeof input==='string'||input instanceof URL?String(input):input.url);
    if(url.origin!==origin)throw Error('Fixture blocked an unrelated destination.');
    return originalFetch(input,...args);
  };
  let selected,held,holding;
  const duplicateAccepted=Promise.withResolvers();
  dialog.showOpenDialog=async (...args)=>{
    assert.deepEqual([...args.at(-1).properties].sort(),['noResolveAliases','openFile']);
    const choice=selected;selected=undefined;
    return {canceled:!choice,filePaths:choice?[path.join(dir,'documents',choice+'.md')]:[]};
  };
  // Hold only the return of an actual parser result. The host still runs its own queue, scope
  // checks, parser worker and final commit fencing. A process interruption uses an actual kill.
  const parser=require('../dist/services/sourcePreparation');
  const {WorkPreparationQueue}=require('../dist/services/workPreparationQueue');
  const wake=WorkPreparationQueue.prototype.wake;
  let observedQueue;
  WorkPreparationQueue.prototype.wake=function(){observedQueue=this;return wake.call(this);};
  const parse=parser.prepareWorkSource;
  parser.prepareWorkSource=async(revision,context)=>{
    const result=await parse(revision,context);
    if(mode==='interrupt') {
      assert.equal(await duplicateAccepted.promise,result.scope.taskId);
      fs.writeFileSync(path.join(dir,'parsed-before-save'),q(result.scope),{flag:'wx'});
      return new Promise(()=>{});
    }
    if(holding===revision.name) {
      holding=undefined;
      const gate=Promise.withResolvers();
      held={release:gate.resolve};
      await gate.promise;
    }
    return result;
  };
  const {WorkPreparationStore}=require('../dist/store/workPreparation');
  const next=WorkPreparationStore.prototype.next;
  const gatewayChecks=[];
  WorkPreparationStore.prototype.next=async function() {
    const claim=await next.call(this);
    if(claim) {
      assert.ok(this.allows(claim));
      let started=0;
      const {projectId,taskId,sourceId,revisionId,name,mimeType,size,sha256}=claim;
      const revision={projectId,taskId,sourceId,revisionId,name,mimeType,size,sha256};
      for(const swapped of [{taskId:'unrelated-task'},{projectId:'unrelated-project'},{revisionId:'unrelated-revision'}]) {
        await assert.rejects(parse({...revision,...swapped},{signal:new AbortController().signal,
          allows:()=>this.allows({...claim,...swapped}),read:()=>{started++;return Buffer.alloc(0);}}));
      }
      gatewayChecks.push(started);
    }
    return claim;
  };
  const opened=new Promise(resolve=>app.once('browser-window-created',(_event,win)=>resolve(win)));
  require('../dist/main');
  const win=await opened;
  const js=expression=>win.webContents.executeJavaScript(expression,true);
  async function wait(fn,reason) {
    const end=Date.now()+9000;
    while(!await fn()) {
      if(Date.now()>=end)throw Error('Desktop did not reach '+reason);
      await delay(40);
    }
  }
  const truth=code=>js(code).catch(()=>false);
  const waitUI=(code,reason=code)=>wait(()=>truth(code),reason);
  const button=text=>`[...document.querySelectorAll('button')].find(b=>b.getClientRects().length&&b.textContent.trim()===${q(text)}&&!b.disabled)`;
  const field=text=>`[...document.querySelectorAll('label')].find(label=>label.textContent.trim()===${q(text)})?.control`;
  const click=async text=>{const ref=button(text);await waitUI('!!('+ref+')',text);await js('('+ref+').click()');};
  const edit=async(label,value)=>{
    const el=field(label);await waitUI('!!('+el+')',label);await js('('+el+').focus()');await win.webContents.insertText(value);
  };
  const tasks=()=>js('browserChat.listWorkTasks()');
  const view=id=>js('browserChat.getWorkPreparation('+q(id)+')');
  const region='document.querySelector("[aria-label=\'Source preparation\']")';
  const waitRegion=(text)=>waitUI(region+'?.innerText.includes('+q(text)+')',text);
  const statesFile=path.join(dir,'tasks.json');
  const state=fs.existsSync(statesFile)?readJSON(statesFile):{};
  const create=async(name,allow,auto)=>{
    await click('New assignment');
    await edit('Objective','Prepare '+name);await edit('Completion criterion','Report the exact line coverage.');
    const local=field('Allow local preparation'),binding=field('Prepare when attached');
    assert.equal(await js('('+local+').checked'),false);
    assert.equal(await js('('+binding+').checked'),false);assert.equal(await js('('+binding+').disabled'),true);
    selected=name;await click('Choose source file');
    await waitUI('document.querySelector(".work-file")?.textContent.includes('+q(name+'.md')+')');
    assert.equal(await js('('+local+').checked && ('+binding+').checked'),true,'A chosen source is ready for local preparation.');
    if(!auto)await js('('+binding+').click()');
    if(!allow)await js('('+local+').click()');
    if(name==='minutes')fs.writeFileSync(path.join(dir,'documents','minutes.md'),'New bytes on disk after native choice');
    await click('Create assignment');
    await wait(()=>tasks().then(rows=>rows.some(t=>t.objective==='Prepare '+name)),'persisted task '+name);
    const saved=(await tasks()).find(t=>t.objective==='Prepare '+name);
    assert.equal(saved.allowLocalPreparation,allow);assert.equal(!!saved.prepareOnAttach,auto);
    await waitUI('document.querySelector("[aria-label=\'Saved assignment\'] h1")?.textContent==='+q(saved.objective));
    state[name]=saved;
    return saved;
  };
  async function inspectPartial(id) {
    await waitRegion('Partial coverage');await waitRegion('11 extracted');await waitRegion('2 blank');await waitRegion('2 skipped');
    await js('Array.from(document.querySelectorAll("summary")).find(s=>s.textContent==="Preparation receipt").click()');
    const status=await view(id),report=await js(region+'.innerText');
    assert.equal(status.state,'partial');
    assert.ok(report.includes(status.moduleVersion)&&report.includes(status.receipt.id),'The visible receipt must identify the parser version and receipt.');
    assert.ok(/local/i.test(report));assert.equal(status.receipt.destination,'local');
    assert.equal(status.receipt.modelCalls,0);assert.equal(status.receipt.externalRequests,0);
    assert.equal(status.receipt.bytesRead,bytes.length);
    if(mode==='create'){
      const elapsed=Date.parse(status.receipt.finishedAt)-Date.parse(status.startedAt);
      assert.ok(Number.isFinite(elapsed)&&elapsed>=0);
      console.log('Observed partial source preparation '+status.startedAt+' to '+status.receipt.finishedAt+' ('+elapsed+' ms).');
    }
    assert.ok(!q(status).includes(lines[7])&&!report.includes(lines[11]),'Public activity must not return source text.');
    await waitRegion('Invalid UTF-8');await waitRegion('Line exceeds the byte limit');
    const coverage=await js(region+'.innerText');
    assert.match(coverage,/line 13/i);assert.match(coverage,/line 14/i);
    if(mode==='create') {
      const captures=path.join(__dirname,'..','artifacts','expansion','p1.2');
      fs.mkdirSync(captures,{recursive:true});
      await js(region+'.scrollIntoView({block:"start"})');
      await js('new Promise(resolve=>requestAnimationFrame(()=>requestAnimationFrame(()=>resolve(true))))');
      const image=await win.webContents.capturePage();assert.ok(!image.isEmpty());
      fs.writeFileSync(path.join(captures,'partial-coverage.png'),image.toPNG());
    }
  }
  await waitUI('!!window.browserChat&&!!document.querySelector(\'textarea[aria-label="Message"]\')','normal Chat');
  assert.equal(await js('typeof browserChat.emitWorkEvent'),'undefined');
  if(mode==='create'){
    const connected=await js('browserChat.connect('+q({name:'Fixture route',url:origin+'/v1'})+')');
    assert.equal(connected.status,'connected');state.connection=connected.connection.id;
    const reloaded=new Promise(resolve=>win.webContents.once('did-finish-load',resolve));win.webContents.reload();await reloaded;
    await waitUI('document.querySelector(\'select[aria-label="Model"]\')?.value==="fixture-answer"');
    await click('Work');
    for(const [name,grant] of [['default',false],['grant',true]]) {
      const task=await create(name,grant,false);
      assert.ok(!await view(task.id));await waitRegion('Prepare when attached is off');
    }
    assert.equal(gatewayChecks.length,0);
    await click('Chat');await waitUI('document.querySelector(\'textarea[aria-label="Message"]\')?.getClientRects().length>0');
    await js('document.querySelector(\'textarea[aria-label="Message"]\').focus()');
    await win.webContents.insertText(ordinary);await click('Send');await waitUI('document.body.innerText.includes("Five.")');
    assert.equal(gatewayChecks.length,0,'Ordinary Chat started an optional parser with every attachment binding off.');
    await click('Work');
    const partial=await create('minutes',true,true);
    await inspectPartial(partial.id);
    for(const [name,action] of [['cancel','Stop preparation'],['revoke','Revoke local preparation']]) {
      holding=name+'.md';
      const task=await create(name,true,true);
      await wait(()=>!!held,'waiting real parser '+name);
      if(name==='cancel') {
        const pending=await create('disabled',true,true);
        assert.equal((await view(pending.id)).state,'queued');
        await click('Disable attachment binding');
        await wait(()=>view(pending.id).then(v=>['denied','cancelled'].includes(v?.state)),'disabled queued task');
        assert.equal((await view(pending.id)).receipt.bytesRead,0);
        const changed=await js('browserChat.getWorkTask('+q(pending.id)+')');
        assert.equal(changed.allowLocalPreparation,true);assert.equal(changed.prepareOnAttach,false);
        await click(task.objective);await waitRegion('Preparing source');
      }
      const beforeStop=performance.now();await click(action);
      await wait(()=>view(task.id).then(v=>['cancelled','denied'].includes(v?.state)),action);
      assert.equal((await view(task.id)).receipt.bytesRead,Buffer.byteLength(oldText));
      const receiptMs=performance.now()-beforeStop;
      held.release();held=undefined;
      await wait(()=>!!observedQueue&&!observedQueue.busy,'local queue idle after '+action);
      console.log(action+' became terminal in '+Math.round(receiptMs)+' ms; controlled late result released and queue idle in '+Math.round(performance.now()-beforeStop)+' ms.');
      if(name==='revoke')assert.equal((await js('browserChat.getWorkTask('+q(task.id)+')')).allowLocalPreparation,false);
    }
    assert.ok(gatewayChecks.length>=3&&gatewayChecks.every(n=>n===0),'A crossed task, project or revision reached the byte reader.');
    fs.writeFileSync(statesFile,q(state));
  }else if(mode==='interrupt'){
    const route=await js('browserChat.previewWorkRoute('+q(state.connection)+',"fixture-answer")');
    selected='replay';const choice=await js('browserChat.chooseWorkSource()');
    const input={clientIntentId:randomUUID(),selectionId:choice.selectionId,objective:'Recover once',completionCriterion:'Recover the original selected revision.',
      allowLocalPreparation:true,prepareOnAttach:true,connectionId:state.connection,modelId:'fixture-answer',routeGeneration:route.accountGeneration};
    fs.writeFileSync(path.join(dir,'replayed-intent.json'),q(input));
    const ids=await js(`Promise.all(Array.from({length:6},()=>browserChat.createWorkTask(${q(input)}))).then(rows=>rows.map(t=>t.id))`);
    assert.equal(new Set(ids).size,1);
    duplicateAccepted.resolve(ids[0]);
    return;
  }else{
    const interrupted=readJSON(path.join(dir,'parsed-before-save')),intent=readJSON(path.join(dir,'replayed-intent.json'));
    const replay=await js('browserChat.createWorkTask('+q(intent)+')');assert.equal(replay.id,interrupted.taskId);
    await wait(()=>view(replay.id).then(v=>v?.state==='success'),'interrupted preparation recovery');
    await click('Work');await click(state.minutes.objective);await inspectPartial(state.minutes.id);
    await click('Chat');await waitUI('document.querySelector(\'textarea[aria-label="Message"]\')?.getClientRects().length>0');
    assert.ok((await js('browserChat.listConversations()')).some(row=>row.title===ordinary));
    assert.ok(gatewayChecks.every(n=>n===0));
  }
  win.close();
}

(process.versions.electron?desktop():drive()).catch(error=>{
  console.error(error);if(process.versions.electron)require('electron').app.exit(1);else process.exitCode=1;
});
