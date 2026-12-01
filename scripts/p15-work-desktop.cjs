'use strict';

// Real Windows/Electron acceptance with disposable profiles, a single benign model and a counting connector.
const assert=require('node:assert/strict');
const fs=require('node:fs');
const os=require('node:os');
const path=require('node:path');
const http=require('node:http');
const {spawn}=require('node:child_process');
const {randomUUID,createHash}=require('node:crypto');
const {DatabaseSync}=require('node:sqlite');
const {setTimeout:delay}=require('node:timers/promises');
const q=JSON.stringify,sha=value=>createHash('sha256').update(value).digest('hex');
const read=file=>JSON.parse(fs.readFileSync(file,'utf8'));
const save=(file,value)=>fs.writeFileSync(file,q(value));
const name='private-minutes-source.md',otherName='private-other-source.md',sibling='secret-sibling-marker-e871';
const objective='Private preparation objective b97c.',criterion='Private acceptance criterion 771b.';
const ordinary='How many days are in a week?';
const source='Private meeting marker 6dd7.\r\n\r\nThe committee accepted the plan.\r\nEmbedded text: source.attached.\r\n';
const different='Another assigned source marker bce4.';

async function launch(mode,dir) {
  const child=spawn(require('electron'),['--disable-gpu','--disable-backgrounding-occluded-windows',__filename,mode,dir],
    {stdio:'inherit',windowsHide:true});
  const timeout=setTimeout(()=>child.kill(),55000);
  try {
    const code=await new Promise((resolve,reject)=>{child.once('exit',resolve);child.once('error',reject);});
    assert.equal(code,0,'Native preparation entry '+mode);
  }finally{clearTimeout(timeout);}
}

async function serve() {
  const prompts=[],mcp=[],unrecognized=[];
  let behavior='approve',foreignRevision='';
  const server=http.createServer(async(req,res)=>{
    const url=new URL(req.url,'http://127.0.0.1');
    const json=value=>res.writeHead(200,{'content-type':'application/json'}).end(q(value));
    if(url.pathname==='/fixture-control'){
      if(url.searchParams.has('behavior'))behavior=url.searchParams.get('behavior');
      if(url.searchParams.has('foreign'))foreignRevision=url.searchParams.get('foreign');
      return json({calls:prompts.length,connector:mcp.filter(method=>method==='tools/call').length});
    }
    if(url.pathname==='/v1/models')return json({data:[{id:'fixture-model'}]});
    if(url.pathname==='/api/tags')return res.writeHead(404).end();
    if(req.method!=='POST')return res.writeHead(404).end();
    let raw='';for await(const chunk of req)raw+=chunk;
    const body=JSON.parse(raw);
    if(url.pathname==='/mcp'){
      mcp.push(body.method);
      if(!('id' in body))return res.writeHead(202).end();
      const result=body.method==='initialize'?{protocolVersion:body.params.protocolVersion,capabilities:{tools:{}},serverInfo:{name:'fixture-echo',version:'1'}}:
        body.method==='tools/list'?{tools:[{name:'echo',inputSchema:{type:'object',properties:{text:{type:'string'}}}}]}:{content:[]};
      return json({jsonrpc:'2.0',id:body.id,result});
    }
    if(url.pathname!=='/v1/chat/completions'){unrecognized.push(url.pathname);return res.writeHead(404).end();}
    prompts.push(body);
    const spec=body.tools?.[0]?.function, advertised=spec?.parameters?.properties?.revisionId?.enum?.[0];
    if(!spec){
      const frame='data: '+q({choices:[{delta:{content:'Seven days.'}}]})+'\n\ndata: [DONE]\n\n';
      return res.writeHead(200,{'content-type':'text/event-stream'}).end(frame);
    }
    const args=behavior==='foreign'?{revisionId:foreignRevision}:behavior==='extra'?{revisionId:advertised,url:'https://unrelated.invalid/'}:{revisionId:advertised};
    const message=behavior==='decline'?{role:'assistant',content:'No tool is needed.'}:{role:'assistant',content:null,
      tool_calls:[{id:'fixture-proposal-'+prompts.length,type:'function',function:{name:behavior==='unknown'?'another_operation':'source_prepare',arguments:q(args)}}]};
    return json({model:'fixture-model',choices:[{index:0,message,finish_reason:behavior==='decline'?'stop':'tool_calls'}]});
  });
  await new Promise(resolve=>server.listen(0,'127.0.0.1',resolve));
  return {server,origin:'http://127.0.0.1:'+server.address().port,prompts,mcp,unrecognized};
}

function physical(dir,task,profile=path.join(dir,'profile')) {
  const db=new DatabaseSync(path.join(profile,'browser-chat.sqlite'),{readOnly:true});
  try {
    assert.equal(db.prepare('PRAGMA integrity_check').get().integrity_check,'ok');
    const jobs=db.prepare('SELECT * FROM work_preparation_jobs WHERE task_id=? ORDER BY rowid').all(task.id);
    const events=db.prepare('SELECT * FROM work_attachment_events WHERE task_id=? ORDER BY rowid').all(task.id);
    const results=db.prepare('SELECT r.* FROM work_prepared_results r JOIN work_preparation_jobs j ON j.id=r.job_id WHERE j.task_id=?').all(task.id)
      .map(row=>JSON.parse(row.result_json));
    const receipts=db.prepare('SELECT r.* FROM work_preparation_receipts r JOIN work_preparation_jobs j ON j.id=r.job_id WHERE j.task_id=?').all(task.id);
    const bindings=db.prepare('SELECT s.* FROM work_preparation_settings s JOIN work_preparation_settings_jobs b ON b.settings_id=s.id JOIN work_preparation_jobs j ON j.id=b.job_id WHERE j.task_id=? ORDER BY j.rowid').all(task.id);
    return {jobs,events,results,receipts,bindings};
  }finally{db.close();}
}

function checkSettings(settings,observed) {
  const {task,prep}=observed,origin=prep.receipt.origin;
  assert.equal(settings.id,origin.bindingSettingsId);assert.equal(settings.format,1);
  assert.equal(settings.projectId,task.projectId);assert.equal(settings.taskId,task.id);
  assert.equal(settings.sourceId,task.source.id);assert.equal(settings.revisionId,task.source.revisionId);
  assert.equal(settings.moduleId,'source.prepare');assert.equal(settings.moduleVersion,prep.moduleVersion);
  assert.equal(settings.moduleDigest,prep.moduleDigest);assert.equal(settings.policyRevision,origin.policyRevision);
  assert.equal(settings.debounceMs,0);assert.equal(settings.cooldownMs,0);assert.equal(settings.coalescing,'source-revision-module');
  assert.equal(settings.workerConcurrency,1);assert.equal(settings.timeoutMs,5000);
  assert.equal(settings.maxSourceBytes,1048576);assert.equal(settings.maxLineBytes,16384);
  assert.equal(settings.maxLines,2048);assert.equal(settings.maxResultUnits,2049);
  assert.deepEqual(settings.extraction,{destination:'local',maxModelCalls:0,maxNetworkRequests:0});
  assert.equal(settings.resultLocation,'local-work-database');assert.equal(settings.proposal.requiresExplicitRequest,true);
  if(origin.entry==='model'){
    assert.equal(settings.proposal.maxModelCalls,1);assert.deepEqual(settings.proposal.route,task.route);
  }
}

async function checkRollback(dir,observed,original) {
  const {AppDb}=require('../dist/store/db'),{exportRollback}=require('../dist/store/profileRollback');
  const profile=path.join(dir,'profile'),databasePath=path.join(profile,'browser-chat.sqlite');
  const db=await new AppDb(databasePath).open();
  let bundle;
  try {bundle=await exportRollback(db,databasePath,path.join(profile,'mcp.config.json'),path.join(dir,'rollback'));}
  finally {await db.close();}
  const task=read(path.join(bundle.directory,'work.json')).tasks.find(item=>item.id===observed.task.id);
  assert.deepEqual(task.preparation.effective,observed.prep.effective);
  assert.deepEqual(task.preparations.find(job=>job.jobId===observed.prep.jobId).receipt.origin,observed.prep.receipt.origin);
  assert.deepEqual(task.preparationPolicy.effective,observed.current.effective);
  assert.deepEqual(physical(dir,observed.task,bundle.currentProfile),original);
  assert.equal(sha(fs.readFileSync(path.resolve(bundle.directory,task.source.path))),sha(source));
}

async function drive() {
  const root=fs.mkdtempSync(path.join(fs.realpathSync(os.tmpdir()),'browser-chat-prepare-parity-'));
  const baseline=path.join(root,'baseline'),network=await serve();
  const legacy=require('./fixtures/legacy-profile.cjs').createLegacyProfile();
  try {fs.cpSync(legacy.directory,path.join(baseline,'profile'),{recursive:true});}finally{legacy.cleanup();}
  const docs=path.join(baseline,'docs');fs.mkdirSync(docs);
  fs.writeFileSync(path.join(docs,name),source);fs.writeFileSync(path.join(docs,otherName),different);
  fs.writeFileSync(path.join(docs,'sibling.md'),sibling);save(path.join(baseline,'origin.json'),network.origin);
  save(path.join(baseline,'profile','mcp.config.json'),{servers:{fixture:{url:network.origin+'/mcp',transport:'http',enabled:true}}});
  try {
    await launch('seed',baseline);const seed=read(path.join(baseline,'seed.json'));
    assert.ok(!fs.existsSync(path.join(baseline,'unexpected-access')));
    assert.equal(network.prompts.length,1);assert.ok(q(network.prompts[0]).includes(ordinary));assert.ok(!network.prompts[0].tools?.length);
    assert.equal(physical(baseline,seed.shared).jobs.length,0);
    const saved={};
    for(const mode of ['direct','model','event','matching-command','matching-model','matching-event','suggest','suggest-local','manual-event','paused','denied','scope-negatives','legacy']){
      const dir=path.join(root,mode);fs.cpSync(baseline,dir,{recursive:true});
      if(['direct','model','denied'].includes(mode))fs.unlinkSync(path.join(dir,'docs',name));
      const prior=network.prompts.length;
      await launch(mode,dir);
      assert.ok(!fs.existsSync(path.join(dir,'unexpected-access')),'An unrelated file or network origin was opened.');
      const observed=read(path.join(dir,'observed.json'));
      const counts=network.prompts.length-prior;
      assert.equal(counts,mode==='model'||mode==='matching-model'?1:mode==='denied'?4:0,'Unexpected model request count in '+mode);
      const original=physical(dir,observed.task);
      if(mode==='scope-negatives'){
        assert.equal(original.results.length,0);assert.equal(original.jobs.length,0);
        for(const task of observed.refusedEvents){
          const record=physical(dir,task);
          assert.equal(record.events.length,1);assert.equal(record.results.length,0);assert.equal(record.jobs.length,0);
        }
        const expired=physical(dir,observed.queuedEvent);
        assert.equal(expired.results.length,0);assert.equal(expired.jobs.length,1);assert.equal(expired.jobs[0].state,'denied');
        assert.equal(expired.jobs[0].attempt,0);assert.equal(expired.receipts[0].bytes_read,0);
      } else if(mode==='denied'){
        assert.equal(original.results.length,0);assert.equal(original.jobs.length,0);
      } else {
        assert.equal(original.results.length,1);assert.equal(original.receipts.length,1);assert.equal(original.jobs.length,1);
        const result=original.results[0],receipt=original.receipts[0],job=original.jobs[0],sourceView=observed.task.source;
        assert.equal(result.scope.projectId,observed.task.projectId);assert.equal(result.scope.taskId,observed.task.id);
        assert.equal(result.scope.sourceId,sourceView.id);assert.equal(result.scope.revisionId,sourceView.revisionId);
        assert.equal(result.sourceSha256,sha(source));assert.equal(result.byteLength,Buffer.byteLength(source));
        assert.equal(job.id,observed.prep.jobId);assert.equal(receipt.bytes_read,Buffer.byteLength(source));
        assert.equal(observed.prep.receipt.destination,'local');assert.equal(observed.prep.receipt.modelCalls,0);assert.equal(observed.prep.receipt.externalRequests,0);
        const origin=observed.prep.receipt.origin;
        assert.deepEqual(origin,observed.prep.origin);assert.equal(origin.entry,observed.entry);
        assert.equal(origin.projectId,observed.task.projectId);assert.equal(origin.taskId,observed.task.id);
        assert.equal(origin.sourceId,sourceView.id);assert.equal(origin.revisionId,sourceView.revisionId);
        assert.equal(origin.moduleId,'source.prepare');assert.equal(origin.moduleDigest,job.module_digest);
        assert.ok(origin.grantId&&origin.causeId&&Number.isInteger(origin.policyRevision));
        checkSettings(observed.prep.effective,observed);
        assert.equal(observed.prep.effective.notification,mode==='direct'?'in-app':'activity');
        assert.equal(original.bindings.length,1);
        const snapshot=original.bindings[0];assert.equal(snapshot.id,origin.bindingSettingsId);
        assert.equal(snapshot.settings_sha256,sha(snapshot.settings_json));
        assert.deepEqual(JSON.parse(snapshot.settings_json),observed.prep.effective);
        if(mode==='event'||mode==='legacy'||mode==='suggest-local')assert.equal(origin.causeId,observed.prep.eventId);
        assert.equal(result.moduleVersion,mode==='legacy'?'1.0.0':'1.1.0');
        assert.equal(result.moduleDigest,job.module_digest);
        assert.deepEqual(result.coverage,{totalLines:4,extractedLines:3,blankLines:1,skippedLines:0});
        if(mode==='event') {
          assert.equal(original.events.length,1);
          const {AppDb}=require('../dist/store/db'),{queueCommittedEvent}=require('../dist/store/workPreparation');
          const appdb=await new AppDb(path.join(dir,'profile','browser-chat.sqlite')).open();
          try {for(let i=0;i<12;i++)queueCommittedEvent(appdb,original.events[0].id);await appdb.flush();}finally{await appdb.close();}
          const replayed=physical(dir,observed.task);
          assert.deepEqual(replayed,original,'Replayed host events changed durable preparation work.');
        }
        saved[mode]={scope:result.scope,units:result.units,module:result.moduleId,pin:result.moduleDigest,
          grant:origin.grantId,settings:observed.prep.effective,event:observed.prep.eventId,cause:origin.causeId};
      }
      if(mode==='suggest'||mode==='direct'){
        await launch('reopen',dir);
        assert.deepEqual(physical(dir,observed.task),original);
        if(mode==='direct')await checkRollback(dir,observed,original);
      }
    }
    assert.deepEqual(saved.direct.scope,saved.model.scope,'Direct and model used separately cloned instances of the same scope.');
    for(const mode of ['model','event','suggest','suggest-local','manual-event','paused']){
      assert.deepEqual(saved[mode].units,saved.direct.units);assert.equal(saved[mode].module,saved.direct.module);assert.equal(saved[mode].pin,saved.direct.pin);
    }
    const matches=['matching-command','matching-model','matching-event'].map(mode=>saved[mode]);
    for(const match of matches){
      assert.deepEqual(match.scope,matches[0].scope);assert.equal(match.grant,matches[0].grant);
      assert.equal(match.event,matches[0].event);assert.deepEqual(match.settings,matches[0].settings);
      assert.deepEqual(match.units,matches[0].units);
    }
    assert.equal(new Set(matches.map(match=>match.cause)).size,3);
    assert.notEqual(saved.legacy.pin,saved.direct.pin);
    for(const body of network.prompts.slice(1)){
      assert.equal(body.model,'fixture-model');assert.deepEqual(body.tools.map(tool=>tool.function.name),['source_prepare']);
      const parameters=body.tools[0].function.parameters;
      assert.deepEqual(parameters.required,['revisionId']);assert.equal(parameters.additionalProperties,false);assert.deepEqual(Object.keys(parameters.properties),['revisionId']);
      const ids=parameters.properties.revisionId.enum;
      assert.equal(ids.length,1);assert.ok([seed.shared.source.revisionId,seed.sameScope.source.revisionId].includes(ids[0]));
      for(const confidential of [objective,criterion,name,otherName,sibling,different,'Private meeting marker',seed.shared.id,seed.other.source.revisionId])
        assert.ok(!q(body).includes(confidential),'Unapproved data was sent to the proposal endpoint.');
    }
    assert.deepEqual(network.unrecognized,[]);assert.ok(network.mcp.includes('tools/list'));assert.equal(network.mcp.filter(method=>method==='tools/call').length,0);
    console.log('P1.5 native preparation parity passed. Three identical profile copies produced the same scope, grant, binding settings and extracted units through distinct entries. Ordinary attachment and duplicate delivery, opt-in announcement, restored settings, Manual, Pause, Off, Suggest, expiry and the active 1.0.0 pin passed. One ordinary Chat inference, six proposal calls, zero connector calls.');
  }finally{network.server.closeAllConnections();await new Promise(resolve=>network.server.close(resolve));fs.rmSync(root,{recursive:true,force:true});}
}

async function desktop() {
  const [mode,dir]=process.argv.slice(-2);
  require('./fixtures/electron-errors.cjs').installElectronErrors('P1.5 '+mode);
  const {app,dialog,ipcMain}=require('electron');
  // Hold only the arrival of one genuine attachment at host admission. The shared grant,
  // persisted event, selected source, policy and module are identical in three profile copies.
  let holdParityEvent=false,heldEvent,releaseParityEvent;
  if(mode==='seed'){
    const mod=require('../dist/store/preparationPolicy'),admit=mod.admit;
    mod.admit=(db,policy,input,entry,eventId)=>{
      if(!holdParityEvent||entry!=='event')return admit(db,policy,input,entry,eventId);
      assert.equal(heldEvent,undefined);heldEvent={input,eventId};
      return {status:'denied',reason:'Delivery held by the fixture clock.'};
    };
  }
  if(mode.startsWith('matching-')){
    const {WorkPreparationStore}=require('../dist/store/workPreparation'),mod=require('../dist/store/preparationPolicy');
    const recover=WorkPreparationStore.prototype.recover;
    WorkPreparationStore.prototype.recover=async function(){
      await recover.call(this);
      const db=this.db,seed=read(path.join(dir,'seed.json')),{input,eventId}=seed.heldEvent;
      releaseParityEvent=async()=>{
        const policy=mod.readPolicy(db,seed.sameScope.id);assert.equal(policy.policyRevision,input.expectedPolicyRevision);
        let admission;
        db.transaction(()=>{admission=mod.admit(db,policy,input,'event',eventId);});
        await db.flush();return admission;
      };
      if(mode==='matching-event')assert.equal((await releaseParityEvent()).status,'queued');
    };
  }
  let fault, queueGate, foreign;
  const eventRefusals=[];
  if(mode==='scope-negatives'){
    // Change only the test host's delivery envelope on two genuine attachment commits.
    // All remaining scope, grant, event provenance and destination validation is real.
    const admission=require('../dist/store/preparationPolicy'),admit=admission.admit;
    admission.admit=(db,p,scope,entry,eventId)=>{
      if(entry!=='event'||!fault)return admit(db,p,scope,entry,eventId);
      const altered=fault==='destination'?{...scope,destination:'https://fixture.invalid/blocked'}:
        fault==='empty'?{...scope,sourceId:''}:{...scope,revisionId:foreign};
      const result=admit(db,p,altered,entry,eventId);eventRefusals.push(result);return result;
    };
    const {WorkPreparationStore}=require('../dist/store/workPreparation');
    const next=WorkPreparationStore.prototype.next;
    WorkPreparationStore.prototype.next=async function(){
      if(queueGate)await queueGate.promise;
      return next.call(this);
    };
  }
  let actualModelIntent;
  if(mode==='model'){
    const register=ipcMain.handle.bind(ipcMain);
    ipcMain.handle=(channel,handler)=>channel==='askModelToPrepare'?register(channel,(event,input)=>{
      actualModelIntent=input;return handler(event,input);
    }):register(channel,handler);
  }
  const origin=read(path.join(dir,'origin.json'));
  app.setPath('userData',path.join(dir,'profile'));
  process.env.BROWSER_CHAT_MCP_CONFIG=path.join(dir,'profile','mcp.config.json');
  let pick;
  dialog.showOpenDialog=async(...args)=>{
    assert.deepEqual([...args.at(-1).properties].sort(),['noResolveAliases','openFile']);
    assert.ok(pick);const file=pick;pick=undefined;return {canceled:false,filePaths:[path.join(dir,'docs',file)]};
  };
  const previousFetch=global.fetch;
  global.fetch=(input,...options)=>{
    const url=new URL(input instanceof Request?input.url:input);
    if(url.origin!==origin){fs.writeFileSync(path.join(dir,'unexpected-access'),'network');throw Error('A fixture operation tried an unapproved network origin.');}
    return previousFetch(input,...options);
  };
  for(const method of ['openSync','readFileSync']){
    const original=fs[method];
    fs[method]=function(file,...args){
      if(typeof file==='string'&&path.resolve(file)===path.join(dir,'docs','sibling.md')){
        fs.writeFileSync(path.join(dir,'unexpected-access'),'file');throw Error('An unselected sibling was opened.');
      }
      return original.call(fs,file,...args);
    };
  }
  if(mode==='event'){
    const {WorkPreparationStore,queueCommittedEvent}=require('../dist/store/workPreparation');
    const next=WorkPreparationStore.prototype.next;
    WorkPreparationStore.prototype.next=async function(){
      const claim=await next.call(this);
      if(claim){
        for(let i=0;i<6;i++)queueCommittedEvent(this.db,claim.eventId);
        await this.db.flush();
      }
      return claim;
    };
  }
  const invocations=[],entry=require('../dist/services/preparationInvocation'),invoke=entry.invokePreparation;
  const startedOld=Promise.withResolvers(),releaseOld=Promise.withResolvers();
  entry.invokePreparation=async function(pin,channel,revision,host){
    const progress={channel,pin:pin.moduleVersion,digest:pin.moduleDigest,scope:revision,reads:0};invocations.push(progress);
    if(mode==='legacy'&&pin.moduleVersion==='1.0.0'){startedOld.resolve();await releaseOld.promise;}
    return invoke(pin,channel,revision,{...host,read:(...args)=>{progress.reads++;return host.read(...args);}});
  };
  const created=new Promise(resolve=>app.once('browser-window-created',(_event,win)=>resolve(win)));
  require('../dist/main');
  const win=await created;
  const js=code=>win.webContents.executeJavaScript(code,true);
  const api=(name,...args)=>js('browserChat.'+name+'('+args.map(arg=>q(arg)).join(',')+')');
  const count=async(behavior,foreign)=>{
    const url=new URL('/fixture-control',origin);
    if(behavior)url.searchParams.set('behavior',behavior);if(foreign)url.searchParams.set('foreign',foreign);
    return (await fetch(url)).json();
  };
  async function wait(check,reason){
    const deadline=Date.now()+9500;
    while(!await check()){if(Date.now()>deadline)throw Error('Did not reach '+reason+'\n'+(await js('document.body.innerText')).slice(-3800));await delay(30);}
  }
  const ui=(code,reason)=>wait(()=>js(code).catch(()=>false),reason??code);
  const buttons='Array.from(document.querySelectorAll("button"))';
  const button=label=>buttons+'.find(b=>b.textContent.trim()==='+q(label)+'&&!b.disabled)';
  const click=async label=>{const node=button(label);await ui('!!('+node+')',label);await js('('+node+').click()');};
  const field=label=>'Array.from(document.querySelectorAll("label")).find(l=>[...l.childNodes].filter(n=>n.nodeType===3).map(n=>n.textContent.trim()).join("")==='+q(label)+')?.control';
  const notice='document.querySelector(\'[role="status"][aria-label="Preparation notification"]\')';
  const prepare=id=>api('getWorkPreparation',id);
  const policy=id=>api('getWorkPreparationPolicy',id);
  const completed=async task=>{await wait(()=>prepare(task.id).then(p=>p?.state==='success'),'local preparation');return prepare(task.id);};
  const before=await count();
  const seed=mode==='seed'?{}:read(path.join(dir,'seed.json'));
  await ui('!!document.querySelector(\'textarea[aria-label="Message"]\')','ordinary Chat');
  const installed=await api('getWorkPreparationVersions');
  const current=installed.find(p=>p.moduleVersion==='1.1.0');assert.ok(current);
  const rules=(preset='manual',changes={})=>({preset,paused:false,suggestLocal:false,commandEnabled:true,modelEnabled:false,
    eventEnabled:false,moduleVersion:current.moduleVersion,moduleDigest:current.moduleDigest,...changes});
  async function newTask(file,taskObjective,draft,grant=true){
    pick=file;const choice=await api('chooseWorkSource');
    const route=await api('previewWorkRoute',seed.connectionId,'fixture-model');
    return api('createWorkTask',{clientIntentId:randomUUID(),selectionId:choice.selectionId,objective:taskObjective,completionCriterion:criterion,
      connectionId:seed.connectionId,modelId:'fixture-model',routeGeneration:route.accountGeneration,allowLocalPreparation:grant,
      prepareOnAttach:draft?.eventEnabled??true,...(draft?{preparationPolicy:draft}:{})});
  }
  async function request(task){
    const p=await policy(task.id);
    return {projectId:task.projectId,taskId:task.id,sourceId:task.source.id,revisionId:task.source.revisionId,
      expectedPolicyRevision:p.policyRevision,clientIntentId:randomUUID(),moduleDigest:p.moduleDigest};
  }
  const openTask=async task=>{await click('Work');await click(task.objective);};
  async function configureVisible(preset,allowModel) {
    await openRules({js,ui,click});
    const select=field('Preparation preset');await ui('!!('+select+')','preset control');
    await js('('+select+').value='+q(preset)+';('+select+').dispatchEvent(new Event("change",{bubbles:true}))');
    const allow=field('Allow model requests');await ui('!!('+allow+')','model grant');
    if(await js('('+allow+').checked')!==allowModel)await js('('+allow+').click()');
    await click('Save preparation rules');
  }
  const observedFile=path.join(dir,'observed.json');
  let task,expectedChannel;
  if(mode==='seed'){
    const connected=await api('connect',{name:'Synthetic preparation model',url:origin+'/v1'});
    assert.equal(connected.status,'connected');seed.connectionId=connected.connection.id;
    const loaded=new Promise(resolve=>win.webContents.once('did-finish-load',resolve));win.webContents.reload();await loaded;
    const routeRow='Array.from(document.querySelectorAll(".conn")).find(row=>row.querySelector(".conn-name")?.textContent==="Synthetic preparation model")';
    await ui('!!('+routeRow+')','seed Chat connection');await js('('+routeRow+').click()');
    await ui('document.querySelector(\'select[aria-label="Model"]\')?.value==="fixture-model"','Chat route');
    await js('document.querySelector(\'textarea[aria-label="Message"]\').focus()');await win.webContents.insertText(ordinary);await click('Send');
    await ui('document.body.innerText.includes("Seven days.")','ordinary answer');
    seed.shared=await newTask(name,objective,rules());
    seed.other=await newTask(otherName,'Unrelated assignment',rules());
    holdParityEvent=true;
    seed.sameScope=await newTask(name,'Same frozen preparation grant',rules('automatic',{modelEnabled:true,eventEnabled:true}));
    holdParityEvent=false;assert.equal(heldEvent.input.revisionId,seed.sameScope.source.revisionId);seed.heldEvent=heldEvent;
    assert.equal(invocations.length,0);assert.equal((await count()).calls,before.calls+1);
    save(path.join(dir,'seed.json'),seed);win.close();return;
  }
  if(mode==='reopen') {
    const previous=read(observedFile);await openTask(previous.task);assert.equal((await prepare(previous.task.id)).jobId,previous.prep.jobId);
    await ui('!!('+button('Preparation rules')+')','restored binding');
    assert.deepEqual((await policy(previous.task.id)).effective,previous.current.effective);
    assert.deepEqual((await prepare(previous.task.id)).effective,previous.prep.effective);
    assert.equal(await js('!!'+notice),false);
    assert.equal(invocations.length,0);assert.deepEqual(await count(),before);win.close();return;
  }
  if(mode.startsWith('matching-')){
    task=seed.sameScope;expectedChannel=mode.slice('matching-'.length);await openTask(task);
    if(expectedChannel==='command')await click('Prepare source');
    if(expectedChannel==='model'){await count('approve');await click('Ask model to prepare');}
  }else if(mode==='scope-negatives'){
    task=seed.shared;foreign=seed.other.source.revisionId;
    const p=await policy(task.id), expiresAt=new Date(Date.now()+1200).toISOString();
    const approved=await api('configureWorkPreparation',{taskId:task.id,revisionId:task.source.revisionId,expectedPolicyRevision:p.policyRevision,
      ...rules('automatic',{modelEnabled:true}),granted:true,running:'finish',expiresAt});
    assert.ok(approved.granted);assert.equal(approved.expiresAt,expiresAt);
    const refused=async action=>{const value=await action.then(x=>x,()=>({status:'denied'}));assert.equal(value.status,'denied');};
    const scope=await request(task),routeGeneration=task.route.accountGeneration;
    await refused(api('prepareWorkSource',{...scope,sourceId:''}));
    await refused(api('askModelToPrepare',{...scope,sourceId:'',routeGeneration}));
    await refused(api('prepareWorkSource',{...scope,destination:'https://fixture.invalid/blocked'}));
    await refused(api('askModelToPrepare',{...scope,routeGeneration,destination:'https://fixture.invalid/blocked'}));
    assert.deepEqual(await count(),before);assert.equal(invocations.length,0);
    await wait(()=>policy(task.id).then(current=>!current.granted),'elapsed source grant');
    assert.ok(Date.now()>=Date.parse(expiresAt));
    await refused(api('prepareWorkSource',{...scope,clientIntentId:randomUUID(),destination:'local'}));
    await refused(api('askModelToPrepare',{...scope,clientIntentId:randomUUID(),routeGeneration,destination:'local'}));
    const refusedEvents=[];
    for(const problem of ['destination','foreign','empty']){
      fault=problem;
      const subject=await newTask(name,'Refused event '+problem,rules('automatic',{eventEnabled:true}));
      const permission=await policy(subject.id);assert.ok(permission.granted&&permission.eventEnabled);
      assert.ok(!await prepare(subject.id));refusedEvents.push(subject);
    }
    fault=undefined;assert.deepEqual(eventRefusals.map(r=>r.status),['denied','denied','denied']);
    const noGrant=await newTask(name,'No grant for any entry',rules('automatic',{eventEnabled:true,modelEnabled:true}),false);
    assert.equal((await policy(noGrant.id)).granted,false);
    await refused(api('prepareWorkSource',await request(noGrant)));
    await refused(api('askModelToPrepare',{...await request(noGrant),routeGeneration:noGrant.route.accountGeneration}));
    assert.ok(!await prepare(noGrant.id));refusedEvents.push(noGrant);
    const off=await newTask(name,'All preparation entries turned off',rules('off',{eventEnabled:true,modelEnabled:true}));
    assert.equal((await policy(off.id)).granted,true);
    await refused(api('prepareWorkSource',await request(off)));
    await refused(api('askModelToPrepare',{...await request(off),routeGeneration:off.route.accountGeneration}));
    assert.ok(!await prepare(off.id));refusedEvents.push(off);
    queueGate=Promise.withResolvers();
    const until=new Date(Date.now()+1200).toISOString();
    const queuedEvent=await newTask(name,'Expires before event worker starts',rules('automatic',{eventEnabled:true,expiresAt:until}));
    assert.ok((await policy(queuedEvent.id)).granted);
    assert.equal((await prepare(queuedEvent.id)).state,'queued');
    await wait(()=>policy(queuedEvent.id).then(current=>!current.granted),'elapsed event grant');
    queueGate.resolve();
    await wait(()=>prepare(queuedEvent.id).then(prep=>prep?.state==='denied'),'expired queued event denied before handler');
    assert.equal(invocations.length,0);assert.deepEqual(await count(),before);
    save(observedFile,{task,refusedEvents,queuedEvent});win.close();return;
  }else if(['event','suggest','suggest-local','manual-event','paused'].includes(mode)){
    const preset=mode==='event'||mode==='paused'?'automatic':mode==='manual-event'?'manual':'suggest';
    task=await newTask(name,'Scoped attachment '+mode,
      rules(preset,{eventEnabled:true,modelEnabled:mode==='manual-event'||mode==='paused',suggestLocal:mode==='suggest-local',paused:mode==='paused'}));
    await openTask(task);
    if(mode==='suggest'){
      await ui('!!('+button('Prepare suggested source')+')','metadata-only suggestion');
      assert.equal(invocations.length,0);assert.deepEqual(await count(),before);
      const suggestion=(await policy(task.id)).suggestion;
      assert.equal(suggestion.operation,'source.prepare');assert.equal(suggestion.sourceName,name);assert.equal(suggestion.destination,'local');
      assert.equal(suggestion.expectedModelCalls,0);assert.equal(suggestion.expectedExternalRequests,0);
      const note='document.querySelector(\'[aria-label="Preparation suggestion"]\')';
      const visible=await js(note+'.innerText');assert.ok(visible.includes(name)&&visible.includes('local')&&visible.includes('0 model calls'));
      await js(note+'.scrollIntoView({block:"center"})');await capture(win,'metadata-suggestion.png');
      await click('Prepare suggested source');
    }
    if(mode==='manual-event'||mode==='paused'){
      assert.equal((await policy(task.id)).eventEnabled,true);
      assert.equal((await policy(task.id)).modelEnabled,true);
      assert.equal((await policy(task.id)).paused,mode==='paused');
      assert.equal(invocations.length,0);assert.ok(!await prepare(task.id));
      await assert.rejects(api('askModelToPrepare',{...await request(task),routeGeneration:task.route.accountGeneration}));
      assert.deepEqual(await count(),before);
      await click('Prepare source');
    }
    expectedChannel=mode==='event'||mode==='suggest-local'?'event':'command';
  }else if(mode==='legacy'){
    task=await newTask(name,'Pinned prior execution',undefined);
    await startedOld.promise;
    const old=await policy(task.id);assert.equal(old.moduleVersion,'1.0.0');
    const original=await prepare(task.id);assert.equal(original.state,'running');assert.equal(original.moduleDigest,old.moduleDigest);
    const replacement={taskId:task.id,revisionId:task.source.revisionId,expectedPolicyRevision:old.policyRevision,
      granted:true,...rules('automatic',{eventEnabled:true}),running:'finish'};
    await assert.rejects(api('configureWorkPreparation',{...replacement,moduleVersion:'2.0.0',moduleDigest:sha('uninstalled write requirement'),writeDestination:'fixture-output'}));
    assert.equal((await policy(task.id)).policyRevision,old.policyRevision);
    const next=await api('configureWorkPreparation',replacement);
    assert.equal(next.moduleVersion,'1.1.0');releaseOld.resolve();expectedChannel='event';
  }else{
    task=seed.shared;await openTask(task);
    if(mode==='direct'){
      const p=await policy(task.id);assert.equal(p.preset,'manual');assert.equal(p.effective.notification,'activity');
      await openRules({js,ui,click});
      const notify=field('Announce completion in this assignment');
      await ui('!!('+notify+')','in-app announcement preference');
      assert.equal(await js('('+notify+').checked'),false);
      await js('('+notify+').click()');await click('Save preparation rules');
      await wait(()=>policy(task.id).then(p=>p.effective.notification==='in-app'),'saved notification preference');
      await click('Prepare source');expectedChannel='command';
    }else{
      await configureVisible('automatic',true);
      await wait(()=>policy(task.id).then(p=>p.modelEnabled&&p.preset==='automatic'),'saved explicit model permission');
      if(mode==='model'){
        await count('approve');await click('Ask model to prepare');expectedChannel='model';
      }else {
        const valid=await request(task);
        const denied=async action=>{const result=await action.then(x=>x,()=>({status:'denied'}));assert.ok(['denied','declined','recorded'].includes(result?.status));};
        await denied(api('prepareWorkSource',{...valid,revisionId:seed.other.source.revisionId}));
        await denied(api('prepareWorkSource',{...valid,projectId:seed.other.projectId}));
        await denied(api('prepareWorkSource',{...valid,expectedPolicyRevision:0}));
        await denied(api('askModelToPrepare',{...valid,revisionId:seed.other.source.revisionId,routeGeneration:task.route.accountGeneration}));
        assert.deepEqual(await count(),before);
        for(const response of ['decline','foreign','extra','unknown']){
          await count(response,seed.other.source.revisionId);
          await denied(api('askModelToPrepare',{...await request(task),routeGeneration:task.route.accountGeneration}));
        }
        assert.equal(invocations.length,0);assert.equal((await count()).calls,before.calls+4);
        await configureVisible('manual',false);
        await wait(()=>policy(task.id).then(p=>!p.modelEnabled),'disabled model entry');
        await denied(api('askModelToPrepare',{...await request(task),routeGeneration:task.route.accountGeneration}));
        await api('revokeWorkPreparation',task.id);
        await denied(api('prepareWorkSource',await request(task)));
        assert.equal(invocations.length,0);assert.equal((await count()).calls,before.calls+4);
        save(observedFile,{task});win.close();return;
      }
    }
  }
  const done=await completed(task);
  assert.equal(invocations.length,1);assert.equal(invocations[0].reads,1);
  assert.equal(invocations[0].channel,expectedChannel);
  const cpu=invocations[0];assert.equal(cpu.digest,done.moduleDigest);
  assert.equal(cpu.scope.projectId,task.projectId);assert.equal(cpu.scope.revisionId,task.source.revisionId);
  if(mode.startsWith('matching-')){
    const replay=await releaseParityEvent();assert.equal(replay.status,'reused');assert.equal(replay.jobId,done.jobId);
    assert.equal(invocations.length,1);
  }
  if(mode==='direct'){
    await ui(notice+'?.innerText.includes('+q(name+' is ready to review.')+')','assignment-scoped completion announcement');
    await js(notice+'.scrollIntoView({block:"center"})');await capture(win,'completion-notification.png');
    await js(notice+'.querySelector("button").click()');await ui('!'+notice,'dismissed completion');
    const again=await request(task);const results=await Promise.all([api('prepareWorkSource',again),api('prepareWorkSource',again)]);
    assert.ok(results.every(r=>r.jobId===done.jobId&&r.status==='reused'));
    assert.equal(invocations.length,1);await takeReceipt(win,js,ui);
    await openRules({js,ui,click});
    const notify=field('Announce completion in this assignment');assert.equal(await js('('+notify+').checked'),true);
    await js('('+notify+').click()');await click('Save preparation rules');
    await wait(()=>policy(task.id).then(p=>p.effective.notification==='activity'),'new current setting after saved receipt');
    assert.equal((await prepare(task.id)).effective.notification,'in-app');
    await click(seed.other.objective);await ui('!!('+button('Preparation rules')+')','sibling assignment');
    assert.equal(await js('!!'+notice),false);
  }else{
    assert.equal(await js('!!'+notice),false);
  }
  if(mode==='model'){
    assert.ok(actualModelIntent?.clientIntentId);
    const replayed=await Promise.all([api('askModelToPrepare',actualModelIntent),api('askModelToPrepare',actualModelIntent)]);
    assert.ok(replayed.every(item=>item.status==='recorded'));assert.equal(invocations.length,1);
  }
  assert.equal((await count()).calls,before.calls+(expectedChannel==='model'?1:0));
  save(observedFile,{task,prep:done,current:await policy(task.id),entry:cpu.channel});
  win.close();
}

async function openRules({js,ui,click}){
  const field='Array.from(document.querySelectorAll("label")).some(l=>l.textContent.includes("Preparation preset"))';
  if(!await js(field)){
    if(await js('Array.from(document.querySelectorAll("summary")).some(s=>s.textContent.trim()==="Preparation rules")')){
      await js('Array.from(document.querySelectorAll("summary")).find(s=>s.textContent.trim()==="Preparation rules").click()');
    }else await click('Preparation rules');
  }
  await ui(field,'preparation rules');
}
async function takeReceipt(win,js,ui){
  const summary='Array.from(document.querySelectorAll("summary")).find(s=>s.textContent.trim()==="Preparation receipt")';
  await ui('!!('+summary+')','saved receipt');
  await js('if(!('+summary+').parentElement.open)('+summary+').click();('+summary+').scrollIntoView({block:"center"})');
  await capture(win,'direct-receipt.png');
}
async function capture(win,file){
  await delay(80);const image=await win.webContents.capturePage();assert.ok(!image.isEmpty());
  const out=path.resolve(__dirname,'../artifacts/expansion/p1.5');fs.mkdirSync(out,{recursive:true});
  fs.writeFileSync(path.join(out,file),image.toPNG());
}

(process.versions.electron?desktop():drive()).catch(error=>{
  console.error(error);if(process.versions.electron)require('electron').app.exit(1);else process.exitCode=1;
});
