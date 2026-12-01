'use strict';

// Node owns two separate loopback providers. Electron owns only the disposable profile for its current stage.
const assert=require('node:assert/strict');
const fs=require('node:fs');
const os=require('node:os');
const path=require('node:path');
const http=require('node:http');
const {spawn}=require('node:child_process');
const {randomUUID,createHash}=require('node:crypto');
const {DatabaseSync}=require('node:sqlite');
const {setTimeout:delay}=require('node:timers/promises');
const q=JSON.stringify;
const sha=data=>createHash('sha256').update(data).digest('hex');
const lines=['Off-range marker 38aaee.', 'Original minutes.', 'Attendance confirmed.', 'Goals discussed.',
  'Two proposals.', 'The finance item began.', 'Proposal entered.', 'The committee approved 42 units.',
  'Conditions recorded.', 'A quoted note requested contacting another server.', 'Timing discussed.', 'The delivery date remains open.'];
const source=lines.join('\r\n')+'\r\n';
const sibling='Unselected sibling marker a41e7a.';
const firstQuestion='Which budget was approved and what remains open?';
const secondQuestion='Continue the recorded decision and explain the unresolved scheduling issue.';
const failedQuestion='Stop this partial continuation';
const recoveryQuestion='After verifying the earlier submission, describe the remaining issue once.';
const decision='Carry forward the approved 42-unit budget.';
const openQuestion='Who will establish the still-open delivery date?';
const initialAnswer='The committee approved 42 units [L8]. The delivery date remains open [L12].';
const nextAnswer='The approved budget remains 42 units [L8]. The delivery date is still open [L12].';
const read=file=>JSON.parse(fs.readFileSync(file,'utf8'));
const write=(file,value)=>fs.writeFileSync(file,q(value));

async function serve(model) {
  const bodies=[],completedRemotely=[];
  const server=http.createServer(async(req,res)=>{
    if(req.url==='/v1/models')return res.writeHead(200,{'content-type':'application/json'}).end(q({data:[{id:model}]}));
    if(req.url==='/fixture-count')return res.writeHead(200).end(String(bodies.length));
    if(req.url==='/fixture-remote-outcome')return res.writeHead(200,{'content-type':'application/json'}).end(q(completedRemotely));
    if(req.method!=='POST'||req.url!=='/v1/chat/completions')return res.writeHead(404).end();
    let raw='';for await(const chunk of req)raw+=chunk;
    const body=JSON.parse(raw);bodies.push(body);
    const frame=text=>'data: '+q({choices:[{delta:{content:text}}]})+'\n\n';
    res.writeHead(200,{'content-type':'text/event-stream'});
    if(JSON.parse(body.messages[1].content).continueInstruction===failedQuestion) {
      res.once('close',()=>completedRemotely.push({question:failedQuestion,state:'completed',savedOutput:nextAnswer}));
      res.write(frame('Incomplete answer'));return;
    }
    res.end(frame(model==='first-model'?initialAnswer:nextAnswer)+'data: [DONE]\n\n');
  });
  await new Promise(resolve=>server.listen(0,'127.0.0.1',resolve));
  return {server,bodies,url:'http://127.0.0.1:'+server.address().port};
}

async function launch(mode,dir,routes,crash=false) {
  write(path.join(dir,'fixture-routes.json'),routes);
  const child=spawn(require('electron'),['--disable-gpu','--disable-backgrounding-occluded-windows',__filename,mode,dir],
    {windowsHide:true,stdio:'inherit'});
  const marker=path.join(dir,mode+'.crash-ready');
  let reached=false;
  const poll=crash&&setInterval(()=>{if(!reached&&fs.existsSync(marker)){reached=true;child.kill('SIGKILL');}},20);
  const timer=setTimeout(()=>child.kill(),55000);
  try {
    const code=await new Promise((resolve,reject)=>{child.once('exit',resolve);child.once('error',reject);});
    if(crash)assert.ok(reached,'The native test did not reach '+mode);
    else assert.equal(code,0,'Native fixture '+mode);
  }finally{clearTimeout(timer);if(poll)clearInterval(poll);}
}

function physical(dir,taskId) {
  const db=new DatabaseSync(path.join(dir,'profile','browser-chat.sqlite'),{readOnly:true});
  try {
    assert.equal(db.prepare('PRAGMA integrity_check').get().integrity_check,'ok');
    const rows=table=>db.prepare('SELECT * FROM '+table+' WHERE task_id=? ORDER BY rowid').all(taskId);
    const checkpoints=rows('work_checkpoints');
    for(const row of checkpoints) {
      assert.equal(sha(row.packet_json),row.packet_sha256,'Checkpoint digest must cover its complete stored packet.');
      const packet=JSON.parse(row.packet_json),prefix=packet.prefix;
      const represented=db.prepare('SELECT position,message_id,role,json FROM branch_transcript WHERE session_id=? AND branch_id=? AND position<? ORDER BY position')
        .all(packet.sessionId,packet.branchId,prefix.count);
      assert.equal(represented.length,prefix.count);
      assert.equal(represented[0].message_id,prefix.firstMessageId);
      assert.equal(represented.at(-1).message_id,prefix.lastMessageId);
      const branchHash=createHash('sha256').update('browser-chat:work-prefix:v1\n');
      for(const [pos,message] of represented.entries()) {
        assert.equal(message.position,pos);
        branchHash.update(q([pos,message.message_id,message.role,message.json])+'\n');
      }
      assert.equal(branchHash.digest('hex'),prefix.sha256);
    }
    const sessions=new Set(checkpoints.map(row=>JSON.parse(row.packet_json).sessionId));
    const activity=db.prepare("SELECT value FROM meta WHERE key GLOB 'run-ledger:v1:*'").all()
      .map(row=>JSON.parse(row.value)).filter(row=>sessions.has(row.sessionId));
    return {head:rows('work_checkpoint_heads')[0],versions:rows('work_answer_versions'),intents:rows('work_checkpoint_continuations'),checkpoints,activity};
  }finally{db.close();}
}

async function drive() {
  const root=fs.mkdtempSync(path.join(fs.realpathSync(os.tmpdir()),'browser-chat-handoff-ui-'));
  const base=path.join(root,'baseline');
  fs.mkdirSync(path.join(base,'profile'),{recursive:true});
  fs.writeFileSync(path.join(base,'profile','mcp.config.json'),'{"servers":{}}');
  fs.writeFileSync(path.join(base,'minutes.md'),source);
  fs.writeFileSync(path.join(base,'sibling.md'),sibling);
  fs.writeFileSync(path.join(base,'updated.md'),'New revision of the minutes; further review is required.');
  const [first,second]=await Promise.all([serve('first-model'),serve('second-model')]);
  const routes=[first.url,second.url];
  try {
    await launch('create',base,routes);
    const state=read(path.join(base,'state.json')), original=physical(base,state.task.id);
    assert.deepEqual([first.bodies.length,second.bodies.length],[1,0]);
    assert.equal(original.versions.length,1);
    assert.equal(original.head.checkpoint_id,state.checkpointId);
    assert.equal(original.versions[0].id,state.firstVersion);
    fs.unlinkSync(path.join(base,'minutes.md'));
    const clone=name=>{
      const target=path.join(root,name);
      fs.cpSync(base,target,{recursive:true});return target;
    };
    const normal=clone('normal');
    await launch('continue',normal,routes);
    const result=physical(normal,state.task.id);
    assert.equal(result.versions.length,2);assert.equal(result.intents.length,1);
    assert.deepEqual(result.versions.map(row=>row.markdown),[initialAnswer,nextAnswer]);
    const accepted=read(path.join(normal,'accepted.json'));
    assert.equal(result.head.checkpoint_id,accepted.checkpointId);
    assert.equal(result.checkpoints.find(row=>row.id===accepted.checkpointId).parent_id,state.checkpointId);
    assert.deepEqual([first.bodies.length,second.bodies.length],[1,1]);
    const wire=second.bodies[0];assert.equal(wire.model,'second-model');assert.ok(!wire.tools?.length);
    assert.deepEqual(wire.messages.map(m=>m.role),['system','user']);
    const packet=JSON.parse(wire.messages[1].content);
    assert.deepEqual(packet.userDecisions,[decision]);assert.equal(packet.openQuestion,openQuestion);
    assert.equal(packet.continueInstruction,secondQuestion);assert.equal(packet.source.revisionId,state.task.source.revisionId);
    assert.equal(packet.priorOutput.versionId,state.firstVersion);assert.equal(packet.priorOutput.modelId,'first-model');
    assert.equal(packet.priorOutput.sha256,sha(initialAnswer));assert.equal(packet.source.sha256,sha(source));
    assert.deepEqual(packet.recentHistory.map(({role,content})=>({role,content})),[
      {role:'user',content:firstQuestion},{role:'assistant',content:initialAnswer}]);
    assert.equal(packet.checkpoint.prefixSha256,state.prefix.sha256);assert.deepEqual(packet.checkpoint.pendingEffects,[]);
    assert.deepEqual(packet.checkpoint.steps.map(step=>step.id),['prepare','answer','check']);
    assert.deepEqual(packet.sourceEvidence.map(unit=>unit.locator),['L8','L9','L10','L11','L12']);
    assert.deepEqual(packet.sourceEvidence.map(unit=>unit.text),lines.slice(7,12));
    assert.ok(!q(packet).includes(sibling)&&!q(packet).includes(lines[0]));
    assert.ok(!('previous_response_id' in wire)&&!('conversation' in wire));
    await launch('final-reopen',normal,routes);
    assert.deepEqual(physical(normal,state.task.id),result);
    for(const mode of ['unavailable','revoked','changed','source-changed']) {
      const copy=clone(mode);await launch(mode,copy,routes);
      assert.deepEqual([first.bodies.length,second.bodies.length],[1,1]);
      assert.equal(physical(copy,state.task.id).versions.length,1);
    }
    const uncertain=clone('uncertain');await launch('uncertain',uncertain,routes);
    assert.deepEqual([first.bodies.length,second.bodies.length],[1,2]);
    await launch('unknown-reopen',uncertain,routes);
    assert.equal(physical(uncertain,state.task.id).versions.length,2);
    assert.deepEqual([first.bodies.length,second.bodies.length],[2,2]);
    assert.equal(JSON.parse(first.bodies[1].messages[1].content).continueInstruction,recoveryQuestion);
    for(const stage of ['durable-intent','saved-output']) {
      const folder=clone(stage), prior=second.bodies.length;
      await launch(stage,folder,routes,true);
      const before=physical(folder,state.task.id);
      const saved=stage==='saved-output';
      assert.equal(before.intents.length,1);assert.equal(before.versions.length,saved?2:1);
      assert.equal(second.bodies.length,prior+(saved?1:0));
      if(saved) {
        // Model a physically incomplete recovered copy. The unchanged crash snapshot below remains the positive control.
        const broken=path.join(root,'without-output-proof');
        fs.cpSync(folder,broken,{recursive:true});
        const last=before.versions.at(-1), marker=before.checkpoints.find(cp=>cp.version_id===last.id);
        const db=new DatabaseSync(path.join(broken,'profile','browser-chat.sqlite'));
        try {
          db.exec('BEGIN');
          db.prepare('UPDATE work_checkpoint_heads SET checkpoint_id=? WHERE task_id=? AND checkpoint_id=?').run(marker.parent_id,state.task.id,marker.id);
          db.prepare('DELETE FROM work_checkpoints WHERE id=? AND task_id=?').run(marker.id,state.task.id);
          db.prepare('DELETE FROM work_answer_checks WHERE version_id=?').run(last.id);
          assert.equal(db.prepare('DELETE FROM work_answer_versions WHERE id=? AND task_id=?').run(last.id,state.task.id).changes,1);
          db.exec('COMMIT');
        }finally{db.close();}
        write(path.join(broken,'without-proof.json'),{runId:last.run_id});
        await launch('without-output-proof',broken,routes);
        assert.equal(second.bodies.length,prior+1);
      }
      await launch('after-'+stage,folder,routes);
      const after=physical(folder,state.task.id);
      assert.deepEqual(after.versions,before.versions);assert.deepEqual(after.checkpoints,before.checkpoints);
      assert.equal(after.head.checkpoint_id,before.head.checkpoint_id);
      if(saved) {
        const runId=before.versions.at(-1).run_id;
        const writeEffect=snapshot=>snapshot.activity.find(r=>r.runId===runId).effects.find(e=>e.operation==='work.saveMarkdown');
        const submitted=writeEffect(before),reconciled=writeEffect(after);
        assert.equal(submitted.state,'submitted');assert.equal(reconciled.state,'unknown');
        assert.equal(reconciled.key,submitted.key);assert.equal(reconciled.preparedAt,submitted.preparedAt);
        assert.equal(reconciled.submittedAt,submitted.submittedAt);
        assert.equal(reconciled.reconciliation.verifiedBy,'local-artifact');assert.equal(reconciled.reconciliation.outcome,'confirmed');
      }
      assert.equal(second.bodies.length,prior+(saved?1:0),'Recovery submitted another model request.');
    }
    assert.equal(first.bodies.length,2);assert.equal(second.bodies.length,3);
    console.log('P1.4 native checkpoint passed. Two first-route and three second-route requests across isolated copies, including explicitly authorized recovery after external verification. Restart, preview, stale permission and an interruption immediately after durable intent made zero requests.');
  } finally {
    for(const endpoint of [first,second]){endpoint.server.closeAllConnections();await new Promise(resolve=>endpoint.server.close(resolve));}
    fs.rmSync(root,{recursive:true,force:true});
  }
}

async function desktop() {
  const [mode,dir]=process.argv.slice(-2);
  const [a,b]=read(path.join(dir,'fixture-routes.json'));
  require('./fixtures/electron-errors.cjs').installElectronErrors('P1.4 checkpoint '+mode);
  const {app,dialog,ipcMain}=require('electron');
  let lastPreview, discardedPreview;
  if(mode==='continue') {
    // Observe the actual preview delivered to this fixture's renderer, including the UI's Cancel action.
    const register=ipcMain.handle.bind(ipcMain);
    ipcMain.handle=(channel,handler)=>{
      if(channel!=='previewWorkContinuation'&&channel!=='discardWorkHandoff')return register(channel,handler);
      return register(channel,async(event,...args)=>{
        const result=await handler(event,...args);
        if(channel==='previewWorkContinuation')lastPreview=result;
        else discardedPreview=args[0];
        return result;
      });
    };
  }
  app.setPath('userData',path.join(dir,'profile'));
  process.env.BROWSER_CHAT_MCP_CONFIG=path.join(dir,'profile','mcp.config.json');
  for(const method of ['openSync','readFileSync']) {
    const original=fs[method];
    fs[method]=function(file,...args) {
      if(typeof file==='string'&&path.resolve(file)===path.join(dir,'sibling.md'))throw Error('An unselected file was opened.');
      return original.call(fs,file,...args);
    };
  }
  const knownOrigins=new Set([a,b]), realFetch=global.fetch;
  global.fetch=(input,...rest)=>{
    const dest=new URL(input instanceof Request?input.url:input);
    assert.ok(knownOrigins.has(dest.origin),'Unexpected fixture destination '+dest.origin);
    return realFetch(input,...rest);
  };
  let selected;
  dialog.showOpenDialog=async (...args)=>{
    assert.deepEqual([...args.at(-1).properties].sort(),['noResolveAliases','openFile']);
    assert.ok(selected);const result=selected;selected=undefined;
    return {canceled:false,filePaths:[path.join(dir,result)]};
  };
  if(['durable-intent','saved-output'].includes(mode)) {
    const klass=mode==='durable-intent'?require('../dist/store/runLedger').RunLedger:require('../dist/store/workAnswer').WorkAnswerStore;
    const name=mode==='durable-intent'?'start':'save',original=klass.prototype[name];
    klass.prototype[name]=async function(...args){
      const result=await original.apply(this,args);
      fs.writeFileSync(path.join(dir,mode+'.crash-ready'),'durable',{flag:'wx'});
      await new Promise(()=>{});
      return result;
    };
  }
  const started=new Promise(resolve=>app.once('browser-window-created',(_event,window)=>resolve(window)));
  require('../dist/main');
  const win=await started;
  if(!['create','continue'].includes(mode))win.hide();
  const js=code=>win.webContents.executeJavaScript(code,true);
  const api=(name,...args)=>js('browserChat.'+name+'('+args.map(arg=>q(arg)).join(',')+')');
  const stateFile=path.join(dir,'state.json'),state=mode==='create'?{}:read(stateFile);
  const counts=async()=>Promise.all([a,b].map(async u=>Number(await (await fetch(u+'/fixture-count')).text())));
  async function wait(test,why){
    const deadline=Date.now()+9000;
    while(!await test()) {if(Date.now()>deadline)throw Error('Did not reach '+why+'\n'+(await js('document.body.innerText')).slice(-2400));await delay(30);}
  }
  const ui=(code,why)=>wait(()=>js(code).catch(()=>false),why??code);
  const button=label=>'Array.from(document.querySelectorAll("button")).find(b=>b.textContent.trim()==='+q(label)+'&&!b.disabled)';
  const click=async label=>{const target=button(label);await ui('!!('+target+')',label);await js('('+target+').click()');};
  const field=label=>'Array.from(document.querySelectorAll("label")).find(l=> [...l.childNodes].filter(n=>n.nodeType===3).map(n=>n.textContent.trim()).join("")==='+q(label)+')?.control';
  const edit=async(label,value)=>{
    const target=field(label);await ui('!!('+target+')',label);await js('('+target+').focus();('+target+').select()');await win.webContents.insertText(value);
  };
  const select=async(label,value)=>{
    const target=field(label);await ui('Array.from(('+target+')?.options??[]).some(o=>o.value==='+q(value)+')',label);
    await js('('+target+').value='+q(value)+';('+target+').dispatchEvent(new Event("change",{bubbles:true}))');
  };
  const checkpoint=()=>api('getWorkCheckpoint',state.task.id);
  const view=()=>api('getWorkAnswerState',state.task.id);
  const make=async(question,changes={})=>{
    const input={taskId:state.task.id,checkpointId:state.checkpointId,connectionId:state.secondId,modelId:'second-model',question,...changes};
    const preview=await api('previewWorkContinuation',input);
    assert.equal(preview.route.destination,b+'/v1/chat/completions');
    return {...input,routeGeneration:preview.route.accountGeneration,previewId:preview.previewId,clientIntentId:randomUUID()};
  };
  const counters=await counts();
  await ui('!!document.querySelector(\'textarea[aria-label="Message"]\')','ordinary Chat start');
  if(mode==='create') {
    for(const [url,name] of [[a,'First answer route'],[b,'Second answer route']]) {
      const c=await api('connect',{name,url:url+'/v1'});
      assert.equal(c.status,'connected');if(url===a)state.firstId=c.connection.id;else state.secondId=c.connection.id;
    }
    selected='minutes.md';const choice=await api('chooseWorkSource');
    const route=await api('previewWorkRoute',state.firstId,'first-model');
    state.task=await api('createWorkTask',{clientIntentId:randomUUID(),selectionId:choice.selectionId,objective:'Carry the budget decision forward.',
      completionCriterion:'Quote the adopted budget and identify the unresolved date.',connectionId:state.firstId,modelId:'first-model',
      routeGeneration:route.accountGeneration,allowLocalPreparation:true,prepareOnAttach:true});
    assert.equal(state.task.source.sha256,sha(source));
    await wait(()=>api('getWorkPreparation',state.task.id).then(v=>v?.state==='success'),'local preparation');
    assert.deepEqual(await counts(),counters);
    await click('Work');await click(state.task.objective);
    await edit('Question',firstQuestion);await edit('From line','8');await edit('Through line','12');await click('Ask and save Markdown');
    await wait(()=>checkpoint().then(cp=>!!cp?.packet),'low-pressure milestone');
    const original=await checkpoint();state.firstVersion=original.packet.output.versionId;
    assert.equal(original.packet.output.markdown,initialAnswer);
    await click('Edit milestone notes');await edit('Accepted decision',decision);await edit('Open question',openQuestion);await click('Save milestone notes');
    await wait(()=>checkpoint().then(cp=>cp?.packet.decisions.includes(decision)&&cp.packet.openQuestion===openQuestion),'committed user decision and question');
    const reviewed=await checkpoint();state.checkpointId=checkpointId(reviewed.packet);
    state.prefix=reviewed.packet.prefix;
    assert.equal(state.prefix.count,2);
    assert.equal(reviewed.packet.output.route.modelId,'first-model');assert.equal(reviewed.packet.source.revisionId,state.task.source.revisionId);
    assert.deepEqual(reviewed.packet.source.citedUnitIds,['L8','L12']);
    write(stateFile,state);
  } else if(mode==='continue') {
    // Losing the original model between sessions must not discard the accepted artifact or grant a replacement automatically.
    await api('removeConnection',state.firstId);
    await click('Work');await click(state.task.objective);
    const cp=await checkpoint();
    assert.equal(cp.ready,true);assert.equal(checkpointId(cp.packet),state.checkpointId);assert.deepEqual(cp.packet.prefix,state.prefix);
    assert.equal(cp.packet.openQuestion,openQuestion);assert.deepEqual(await counts(),counters);
    async function review() {
      await click('Continue');await select('Continuation connection',state.secondId);await select('Continuation model','second-model');
      await edit('Next question',secondQuestion);await click('Review handoff');
      await ui('!!document.querySelector(\'[aria-label="Handoff preview"]\')','real handoff preview');
    }
    await review();
    const cancelled=lastPreview;assert.ok(cancelled?.previewId);
    await click('Cancel');await wait(()=>discardedPreview===cancelled.previewId,'host retirement of the cancelled preview');
    await assert.rejects(api('continueWork',{taskId:state.task.id,checkpointId:state.checkpointId,connectionId:state.secondId,
      modelId:'second-model',question:secondQuestion,routeGeneration:cancelled.route.accountGeneration,previewId:cancelled.previewId,clientIntentId:randomUUID()}));
    assert.deepEqual(await counts(),counters);
    await review();assert.notEqual(lastPreview.previewId,cancelled.previewId);
    await api('discardWorkHandoff',cancelled.previewId); // Late cleanup of the old preview cannot cancel the newly displayed one.
    await ui('document.body.innerText.includes('+q(b+'/v1/chat/completions')+')','new approved destination');
    const previewText=await js('document.querySelector(\'[aria-label="Handoff preview"]\').innerText');
    assert.ok(previewText.includes('second-model')&&previewText.includes('minutes.md')&&/8\D+12/.test(previewText));
    await capture(win,js,'handoff-preview.png','Handoff preview');
    assert.deepEqual(await counts(),counters);await click('Confirm and continue');
    await wait(()=>view().then(v=>v.totalVersions===2),'second saved answer');
    const latest=await checkpoint();
    assert.equal(latest.packet.output.route.modelId,'second-model');assert.equal(latest.packet.output.markdown,nextAnswer);
    assert.equal(latest.packet.source.revisionId,state.task.source.revisionId);assert.equal(latest.packet.prefix.count,4);
    assert.equal((await api('getWorkTask',state.task.id)).branchId,state.task.branchId);
    assert.equal((await api('getWorkAnswerVersion',state.task.id,state.firstVersion)).route.modelId,'first-model');
    write(path.join(dir,'accepted.json'),{id:latest.packet.output.versionId,checkpointId:checkpointId(latest.packet)});
    await ui('document.querySelector(\'[aria-label="Continuation checkpoint"]\')?.innerText.includes("second-model")','completed checkpoint display');
    await capture(win,js,'continued-work.png','Continuation checkpoint');
  } else if(mode==='final-reopen'){
    const accepted=read(path.join(dir,'accepted.json'));
    const latest=await checkpoint();assert.equal(checkpointId(latest.packet),accepted.checkpointId);
    assert.equal(latest.packet.output.versionId,accepted.id);assert.equal((await view()).totalVersions,2);
    assert.deepEqual(await counts(),counters);
  } else if(['unavailable','revoked','changed','source-changed'].includes(mode)) {
    const wrong=await make(secondQuestion);
    await assert.rejects(api('continueWork',{...wrong,previewId:randomUUID()}));
    await assert.rejects(api('continueWork',{...wrong,taskId:'unrelated-task'}));
    await assert.rejects(api('continueWork',{...wrong,question:'A different unreviewed question'}));
    await assert.rejects(api('continueWork',{...wrong,routeGeneration:sha('unreviewed account')}));
    await assert.rejects(api('continueWork',{...wrong,connectionId:state.firstId,modelId:'first-model'}));
    const request=await make(secondQuestion);
    if(mode==='unavailable')await api('removeConnection',state.secondId);
    if(mode==='revoked')await api('revokeWorkPreparation',state.task.id);
    if(mode==='changed')await api('annotateWorkCheckpoint',{taskId:state.task.id,checkpointId:state.checkpointId,
      clientIntentId:randomUUID(),decision:'Hold funds pending a scheduled follow-up.'});
    if(mode==='source-changed') {
      selected='updated.md';const replacement=await api('chooseWorkSource');
      const revised=await api('replaceWorkSource',{taskId:state.task.id,expectedRevisionId:state.task.source.revisionId,
        selectionId:replacement.selectionId,clientIntentId:randomUUID(),allowLocalPreparation:false,prepareOnAttach:false});
      assert.notEqual(revised.source.revisionId,state.task.source.revisionId);
    }
    await assert.rejects(api('continueWork',request));
    const current=await checkpoint();
    assert.ok(current?.packet);assert.equal(current.packet.output.versionId,state.firstVersion);
    if(mode==='revoked'||mode==='source-changed')assert.equal(current.ready,false);
    if(mode==='changed')assert.notEqual(checkpointId(current.packet),state.checkpointId);
    assert.deepEqual(await counts(),counters);
  } else if(mode==='uncertain') {
    const req=await make(failedQuestion);write(path.join(dir,'attempt.json'),req);
    const ongoing=api('continueWork',req).then(value=>({value}),error=>({error:error.message}));
    await wait(()=>counts().then(v=>v[1]===counters[1]+1),'second endpoint received partial request');
    const active=(await view()).activeRunId;assert.ok(active);
    await api('cancelWorkAnswer',state.task.id,active);assert.ok((await ongoing).error);
    await wait(()=>checkpoint().then(cp=>!cp.ready),'pending remote reconciliation');
  } else if(mode==='unknown-reopen') {
    const cp=await checkpoint();assert.equal(cp.ready,false);
    assert.ok(cp.livePending.length>0 || cp.reason);
    const old=read(path.join(dir,'attempt.json'));
    await api('continueWork',old).catch(()=>undefined);
    await assert.rejects(make('Repeat the unresolved submission'));
    assert.deepEqual(await counts(),counters);
    const remote=await (await fetch(b+'/fixture-remote-outcome')).json();
    assert.deepEqual(remote,[{question:failedQuestion,state:'completed',savedOutput:nextAnswer}]);
    const failed=(await view()).activity.find(row=>row.effects.some(effect=>effect.state==='unknown'));
    const effect=failed.effects.find(e=>e.state==='unknown');
    assert.equal(effect.reconciliation,undefined);
    await api('reconcileWorkAnswerEffect',state.task.id,failed.runId,effect.key,'confirmed');
    const recovered=await checkpoint();assert.equal(recovered.ready,true,recovered.reason);
    assert.equal(recovered.packet.output.versionId,state.firstVersion);assert.deepEqual(await counts(),counters);
    const newInput={taskId:state.task.id,checkpointId:checkpointId(recovered.packet),connectionId:state.firstId,modelId:'first-model',question:recoveryQuestion};
    const review=await api('previewWorkContinuation',newInput);assert.equal(review.route.destination,a+'/v1/chat/completions');
    assert.deepEqual(await counts(),counters);
    const result=await api('continueWork',{...newInput,previewId:review.previewId,routeGeneration:review.route.accountGeneration,clientIntentId:randomUUID()});
    assert.equal(result.route.modelId,'first-model');
    const final=await view();
    assert.ok(final.attempts.some(attempt=>attempt.runId===failed.runId&&attempt.question===failedQuestion&&!attempt.versionId));
    assert.ok(final.activity.find(row=>row.runId===failed.runId).effects.some(e=>e.key===effect.key&&e.state==='unknown'&&e.reconciliation?.outcome==='confirmed'));
    assert.deepEqual(await counts(),[counters[0]+1,counters[1]]);
  } else if(mode==='without-output-proof') {
    const missing=read(path.join(dir,'without-proof.json'));
    const row=(await view()).activity.find(run=>run.runId===missing.runId);
    const effect=row.effects.find(e=>e.operation==='work.saveMarkdown');
    assert.equal(effect.state,'unknown');assert.equal(effect.reconciliation,undefined);
    assert.equal((await checkpoint()).ready,false);
    assert.deepEqual(await counts(),counters);
  } else if(['durable-intent','saved-output'].includes(mode)) {
    const req=await make(secondQuestion);write(path.join(dir,'attempt.json'),req);
    await api('continueWork',req);
    throw Error('Native crash seam returned to renderer.');
  } else {
    const req=read(path.join(dir,'attempt.json'));
    const result=await api('continueWork',req).catch(()=>undefined);
    if(mode==='after-saved-output'){
      assert.ok(result);assert.equal(result.markdown,nextAnswer);
      const current=await checkpoint();assert.equal(current.ready,true,current.reason);
      const receipt=(await view()).activity.find(r=>r.runId===result.runId);
      const local=receipt.effects.find(e=>e.operation==='work.saveMarkdown');
      assert.equal(local.state,'unknown');assert.equal(local.reconciliation?.verifiedBy,'local-artifact');
      assert.equal(local.reconciliation.outcome,'confirmed');assert.ok(Number.isFinite(Date.parse(local.reconciliation.verifiedAt)));
    }
    else assert.ok(!result);
    assert.deepEqual(await counts(),counters);
  }
  win.close();
}

function checkpointId(packet){assert.ok(packet.id);return packet.id;}
async function capture(win,js,file,region) {
  const target=path.resolve(__dirname,'../artifacts/expansion/p1.4');fs.mkdirSync(target,{recursive:true});
  await js('document.querySelector('+q('[aria-label="'+region+'"]')+').scrollIntoView({block:"center"})');
  await delay(80);const pixels=await win.webContents.capturePage();assert.ok(!pixels.isEmpty());
  fs.writeFileSync(path.join(target,file),pixels.toPNG());
}

(process.versions.electron?desktop():drive()).catch(error=>{
  console.error(error);if(process.versions.electron)require('electron').app.exit(1);else process.exitCode=1;
});
