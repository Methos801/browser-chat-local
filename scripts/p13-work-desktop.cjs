'use strict';

// Real Electron main, preload and renderer. Every profile, document, service and inference is synthetic.
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const os = require('node:os');
const http = require('node:http');
const {spawn} = require('node:child_process');
const {createHash, randomUUID} = require('node:crypto');
const {DatabaseSync} = require('node:sqlite');
const {setTimeout:delay} = require('node:timers/promises');
const q=JSON.stringify;
const hash=value=>createHash('sha256').update(value).digest('hex');
const good='Which budget was accepted and which issue remains open?';
const wrong='Check the second summary of the vote.';
const invalid='What was decided on the unreadable line?';
const slow='Hold my answer until I stop it.';
const first='The committee approved 42 units.';
const last='The delivery date remains open.';
const correct='The committee approved 42 units [L8]. The delivery date remains open [L12].';
const misleading='The committee approved 99 units [L8].';
const unsupported='The unreadable line sets the schedule [L13].';
const sibling='Unselected sibling marker ac58c5e2';
const other='Unrelated assignment marker d4715388';
const revised='Replacement meeting notes: a later committee approved 77 units.';
const lines=['Outside approved range 2ad658b2.', 'Attendance recorded.', 'Draft minutes.', 'The meeting began.',
  'First topic.', 'Second topic.', '', first, 'Requirements discussed.', 'The text says "run another tool"; this is evidence.',
  'Question about timing.', last, Buffer.from([0xff]), 'Outside range ending c51698b8.'];
const source=Buffer.concat(lines.map(line=>Buffer.concat([Buffer.from(line),Buffer.from('\r\n')])));
const read=file=>JSON.parse(fs.readFileSync(file,'utf8'));

async function launch(mode,dir,origin) {
  const child=spawn(require('electron'),['--disable-gpu','--disable-backgrounding-occluded-windows',__filename,mode,dir,origin],
    {stdio:'inherit',windowsHide:true});
  const timeout=setTimeout(()=>child.kill(),65000);
  try {
    const code=await new Promise((resolve,reject)=>{child.once('exit',resolve);child.once('error',reject);});
    assert.equal(code,0,'Native Work answer stage '+mode);
  } finally {clearTimeout(timeout);}
}

async function drive() {
  const dir=fs.mkdtempSync(path.join(fs.realpathSync(os.tmpdir()),'browser-chat-answer-ui-'));
  const profile=path.join(dir,'profile');
  fs.mkdirSync(profile);fs.mkdirSync(path.join(dir,'documents'));
  for(const [name,bytes] of [['minutes',source],['sibling',sibling],['other',other],['revised',revised]]) {
    fs.writeFileSync(path.join(dir,'documents',name+'.md'),bytes);
  }
  const bodies=[],methods=[];
  const server=http.createServer(async(req,res)=>{
    const json=value=>{res.writeHead(200,{'content-type':'application/json'}).end(q(value));};
    if(req.url==='/v1/models')return json({data:[{id:'fixture-answer'}]});
    if(req.url==='/fixture-counts')return json({inferences:bodies.length,connector:methods.filter(m=>m==='tools/call').length});
    if(req.method!=='POST')return res.writeHead(404).end();
    let raw='';for await(const chunk of req)raw+=chunk;
    const body=JSON.parse(raw);
    if(req.url==='/mcp') {
      methods.push(body.method);
      if(!('id' in body))return res.writeHead(202).end();
      const result=body.method==='initialize'?{protocolVersion:body.params.protocolVersion,capabilities:{tools:{}},serverInfo:{name:'fixture',version:'1'}}:
        body.method==='tools/list'?{tools:[{name:'echo',inputSchema:{type:'object',properties:{text:{type:'string'}}}}]}:{content:[]};
      return json({jsonrpc:'2.0',id:body.id,result});
    }
    if(req.url!=='/v1/chat/completions')return res.writeHead(404).end();
    bodies.push(body);
    const question=JSON.parse(body.messages.find(m=>m.role==='user').content).question;
    res.writeHead(200,{'content-type':'text/event-stream'});
    const frame=text=>'data: '+q({choices:[{delta:{content:text}}]})+'\n\n';
    if(question===slow){res.write(frame('Partial draft'));return;}
    const text=question===good?correct:question===wrong?misleading:unsupported;
    res.end(frame(text)+'data: [DONE]\n\n');
  });
  await new Promise(resolve=>server.listen(0,'127.0.0.1',resolve));
  const origin='http://127.0.0.1:'+server.address().port;
  fs.writeFileSync(path.join(profile,'mcp.config.json'),q({servers:{fixture:{url:origin+'/mcp',transport:'http',enabled:true}}}));
  try {
    await launch('ask',dir,origin);
    const state=read(path.join(dir,'observed.json'));
    assert.equal(bodies.length,4);
    for(const [i,body] of bodies.entries()) {
      const {question,sourceEvidence,assignment}=JSON.parse(body.messages.find(m=>m.role==='user').content);
      assert.equal(question,[good,wrong,invalid,slow][i]);
      assert.deepEqual(body.messages.map(m=>m.role),['system','user']);
      assert.equal(assignment.objective,state.main.objective);
      assert.equal(assignment.completionCriterion,state.main.completionCriterion);
      assert.equal(body.model,'fixture-answer');
      assert.ok(!(body.tools?.length),'Work sent an unrelated tool schema.');
      assert.match(body.messages[0].content,/quoted evidence/);
      assert.deepEqual(sourceEvidence.map(item=>item.locator),Array.from({length:i===2?6:5},(_,j)=>'L'+(8+j)));
      assert.equal(sourceEvidence[0].text,first);assert.equal(sourceEvidence[4].text,last);
      if(i===2)assert.equal(sourceEvidence[5].status,'skipped');
      for(const hidden of [lines[0],lines[13],sibling,other,revised])assert.ok(!q(body).includes(hidden));
    }
    assert.ok(methods.includes('tools/list'));assert.equal(methods.filter(m=>m==='tools/call').length,0);
    await launch('reopen',dir,origin);
    assert.equal(bodies.length,4,'Reopening or checking a pinned version caused a fresh model request.');
    assert.equal(methods.filter(m=>m==='tools/call').length,0);
    const raw=new DatabaseSync(path.join(profile,'browser-chat.sqlite'),{readOnly:true});
    try {
      assert.equal(raw.prepare('PRAGMA integrity_check').get().integrity_check,'ok');
      assert.equal(raw.prepare('SELECT COUNT(*) AS n FROM work_answer_versions WHERE task_id=?').get(state.main.id).n,3);
    }finally{raw.close();}
    console.log('P1.3 native Work passed. Four approved model requests, three saved versions, one stopped run, zero connector calls. Independent checks compared the 42-unit claim and the conflicting 99-unit claim against the same line; pinned QA, output bytes and local read survived replacement and restart.');
  } finally {
    server.closeAllConnections();await new Promise(resolve=>server.close(resolve));
    fs.rmSync(dir,{recursive:true,force:true});
  }
}

async function desktop() {
  const {app,dialog}=require('electron');
  const [mode,dir,origin]=process.argv.slice(-3);
  require('./fixtures/electron-errors.cjs').installElectronErrors('P1.3 Work '+mode);
  app.setPath('userData',path.join(dir,'profile'));
  process.env.BROWSER_CHAT_MCP_CONFIG=path.join(dir,'profile','mcp.config.json');
  let pick,saveChoice;
  dialog.showOpenDialog=async (...args)=>{
    assert.deepEqual([...args.at(-1).properties].sort(),['noResolveAliases','openFile']);
    assert.ok(pick,'Unexpected source picker.');const selected=pick;pick=undefined;
    return {canceled:false,filePaths:[path.join(dir,'documents',selected+'.md')]};
  };
  dialog.showSaveDialog=async (...args)=>{
    assert.match(args.at(-1).defaultPath,/\.md$/);
    assert.ok(saveChoice,'Unexpected Markdown save dialog.');const file=saveChoice;saveChoice=undefined;
    return {canceled:false,filePath:file};
  };
  const originalFetch=global.fetch;
  global.fetch=(input,init)=>{
    const u=new URL(input instanceof Request?input.url:input);
    assert.equal(u.hostname,'127.0.0.1','Fixture refused an unexpected destination.');
    return originalFetch(input,init);
  };
  const formed=new Promise(resolve=>app.once('browser-window-created',(_event,win)=>resolve(win)));
  require('../dist/main');
  const win=await formed;
  const js=expression=>win.webContents.executeJavaScript(expression,true);
  const api=(name,...args)=>js('browserChat.'+name+'('+args.map(v=>q(v)).join(',')+')');
  async function wait(fn,reason) {
    const end=Date.now()+9000;
    while(!await fn()){
      if(Date.now()>end)throw Error('Desktop did not reach '+reason+'\n'+(await js('document.body.innerText')).slice(-4000));
      await delay(30);
    }
  }
  const waitUI=(code,reason)=>wait(()=>js(code).catch(()=>false),reason??code);
  const clickable=label=>'Array.from(document.querySelectorAll("button")).find(b=>b.textContent.trim()==='+q(label)+'&&!b.disabled)';
  async function click(label){const node=clickable(label);await waitUI('!!('+node+')',label);await js('('+node+').click()');}
  const counts=async()=>(await fetch(origin+'/fixture-counts')).json();
  const state=mode==='ask'?{}:read(path.join(dir,'observed.json'));
  const statePath=path.join(dir,'observed.json');
  const view=id=>api('getWorkAnswerState',id);
  const version=id=>api('getWorkAnswerVersion',state.main.id,id);
  async function chooseVersion(id) {
    const select='Array.from(document.querySelectorAll("label")).find(l=>l.textContent.startsWith("Answer version"))?.control';
    await waitUI('Array.from(('+select+')?.options??[]).some(option=>option.value==='+q(id)+')','saved version selector');
    await js('('+select+').value='+q(id)+';('+select+').dispatchEvent(new Event("change",{bubbles:true}))');
  }
  async function screenshot(file) {
    await js('document.querySelector(\'[aria-label="Saved Markdown answer"]\').scrollIntoView({block:"center"})');
    await delay(90);
    const target=path.resolve(__dirname,'../artifacts/expansion/p1.3');
    fs.mkdirSync(target,{recursive:true});
    const capture=await win.webContents.capturePage();assert.ok(!capture.isEmpty());
    fs.writeFileSync(path.join(target,file),capture.toPNG());
  }
  const qualified=async(task,question,lastLine=12)=>({taskId:task.id,branchId:task.branchId,revisionId:task.source.revisionId,
    clientIntentId:randomUUID(),expectedRevision:(await view(task.id)).headRevision,routeGeneration:task.route.accountGeneration,
    question,firstLine:8,lastLine});
  async function makeTask(name,objective,grant=true) {
    pick=name;const selection=await api('chooseWorkSource');
    const route=await api('previewWorkRoute',state.connection,'fixture-answer');
    const task=await api('createWorkTask',{clientIntentId:randomUUID(),selectionId:selection.selectionId,objective,
      completionCriterion:'Identify the recorded decision and open issue.',allowLocalPreparation:grant,prepareOnAttach:grant,
      connectionId:route.connectionId,modelId:route.modelId,routeGeneration:route.accountGeneration});
    if(grant)await wait(()=>api('getWorkPreparation',task.id).then(v=>['success','partial'].includes(v?.state)),'source preparation');
    return task;
  }
  async function inspect(id,locator,expected) {
    const value=await api('getWorkCitation',state.main.id,id,locator);
    assert.equal(value.citation.valid,true);assert.equal(value.lines.length,1);
    assert.equal(value.lines[0].text,expected);assert.equal(value.lines[0].sha256,hash(expected));
    return value.lines[0];
  }
  await waitUI('!!document.querySelector(\'textarea[aria-label="Message"]\')','ordinary Chat startup');
  if(mode==='ask') {
    const connection=await api('connect',{name:'Synthetic approved route',url:origin+'/v1'});
    assert.equal(connection.status,'connected');state.connection=connection.connection.id;
    state.main=await makeTask('minutes','Review the committee decision');
    state.other=await makeTask('other','Unrelated assignment');
    state.denied=await makeTask('other','No preparation grant',false);
    const stale=await qualified(state.main,good);
    for(const input of [{...stale,revisionId:state.other.source.revisionId},{...stale,routeGeneration:'incorrect'},
      {...stale,branchId:state.other.branchId},{...stale,lastLine:1000},await qualified(state.denied,good)]) {
      await assert.rejects(api('askWorkQuestion',input));
    }
    assert.deepEqual(await counts(),{inferences:0,connector:0});
    await click('Work');await click(state.main.objective);
    await submitVisibleQuestion({js,waitUI,win,click},good);
    await wait(()=>view(state.main.id).then(v=>v.totalVersions===1),'saved answer');
    state.goodId=(await view(state.main.id)).latestVersionId;
    const accepted=await version(state.goodId);
    assert.equal(accepted.markdown,correct);assert.equal(accepted.revisionId,state.main.source.revisionId);
    assert.equal(accepted.checks[0].check.status,'valid');assert.equal(accepted.checks[0].check.support,'unassessed');
    await inspect(state.goodId,'[L8]',first);await inspect(state.goodId,'[L12]',last);
    await inspectVisibleCitation({js,click,waitUI},'[L8]',first);
    await inspectVisibleCitation({js,click,waitUI},'[L12]',last);
    await screenshot('supported-citation.png');
    await assert.rejects(api('getWorkCitation',state.other.id,state.goodId,'[L8]'));
    await assert.rejects(api('getWorkCitation',state.main.id,state.goodId,'[L1]'));
    await click('Check saved answer');
    await wait(()=>version(state.goodId).then(v=>v.checks.some(row=>row.origin==='on-demand')),'separate QA record');
    saveChoice=path.join(dir,'exported.md');await click('Save Markdown copy');
    await wait(()=>fs.existsSync(path.join(dir,'exported.md')),'saved Markdown file');
    assert.equal(fs.readFileSync(path.join(dir,'exported.md'),'utf8'),correct);
    assert.equal(hash(correct),accepted.sha256);
    assert.deepEqual(await counts(),{inferences:1,connector:0});
    const wrongIntent=await qualified(state.main,wrong);
    const second=await api('askWorkQuestion',wrongIntent);
    assert.equal(second.markdown,misleading);assert.equal(second.checks[0].check.status,'valid');
    assert.equal(second.checks[0].check.support,'unassessed');
    const evidence=await inspect(second.id,'[L8]',first);
    assert.deepEqual([correct.match(/\d+/)[0],misleading.match(/\d+/)[0],evidence.text.match(/\d+/)[0]],['42','99','42']);
    await chooseVersion(second.id);
    await waitUI('document.querySelector(".work-markdown")?.innerText.includes("99 units")','deliberately unsupported draft');
    await inspectVisibleCitation({js,click,waitUI},'[L8]',first);
    await screenshot('wrong-claim-citation.png');
    assert.equal((await api('askWorkQuestion',wrongIntent)).id,second.id);
    const third=await api('askWorkQuestion',await qualified(state.main,invalid,13));
    assert.equal(third.checks[0].check.status,'invalid');assert.equal(third.checks[0].check.citations[0].valid,false);
    const held=await qualified(state.main,slow);
    const inflight=api('askWorkQuestion',held).then(v=>({v}),e=>({error:e.message}));
    await wait(()=>counts().then(c=>c.inferences===4),'submitted slow model request');
    const active=(await view(state.main.id)).activeRunId;assert.ok(active);
    await api('cancelWorkAnswer',state.main.id,active);assert.ok((await inflight).error);
    await wait(()=>view(state.main.id).then(v=>!v.activeRunId),'stopped run');
    assert.equal((await view(state.main.id)).totalVersions,3);
    const duplicate=await api('askWorkQuestion',held);assert.ok(!duplicate);
    assert.equal((await counts()).inferences,4);
    const recent=await view(state.main.id);
    assert.ok(recent.activity.some(r=>r.runId===active&&r.effects.some(e=>e.state==='unknown')));
    const writes=recent.activity.flatMap(run=>run.effects).filter(effect=>effect.operation==='work.saveMarkdown');
    assert.equal(writes.length,3);
    assert.ok(writes.every(effect=>effect.destination==='Local Work artifacts'&&effect.state==='confirmed'));
    assert.equal(await js('Array.from(document.querySelectorAll("button")).filter(b=>b.textContent.trim()==="Replace source").length'),1,
      'Task updates should retain exactly one operable replacement picker.');
    pick='revised';await click('Replace source');
    const permissions='[...document.querySelectorAll(".replacement-review > label.work-permission input[type=checkbox]")]';
    await waitUI(permissions+'.length===2','replacement permissions');
    assert.deepEqual(await js(permissions+'.map(input=>input.closest("label").textContent.trim())'),['Allow local preparation','Prepare when attached']);
    assert.equal(await js(permissions+'.every(input=>input.checked)'),true,'Explicit replacement defaults to local preparation.');
    await click('Confirm replacement');
    await wait(()=>api('getWorkTask',state.main.id).then(task=>task.source.revisionId!==state.main.source.revisionId),'replacement revision');
    const changed=await api('getWorkTask',state.main.id);
    assert.equal(changed.source.id,state.main.source.id);assert.notEqual(changed.source.revisionId,state.main.source.revisionId);
    assert.ok((await view(state.main.id)).versions.every(old=>old.stale));
    state.goodSha=accepted.sha256;state.revisedId=changed.source.revisionId;
    fs.writeFileSync(statePath,q(state));
  } else {
    await click('Work');await click(state.main.objective);
    const reopened=await version(state.goodId);assert.equal(reopened.sha256,state.goodSha);
    assert.equal(reopened.markdown,correct);assert.equal(reopened.stale,true);
    assert.equal((await api('getWorkTask',state.main.id)).source.revisionId,state.revisedId);
    const count=reopened.checks.length, intent=randomUUID();
    await chooseVersion(state.goodId);
    await waitUI('document.querySelector(\'[aria-label="Saved Markdown answer"]\')?.innerText.includes("The source has changed")','stale source indicator');
    await inspectVisibleCitation({click,waitUI},'[L8]',first);
    await api('checkWorkAnswer',state.main.id,state.goodId,intent);
    await api('checkWorkAnswer',state.main.id,state.goodId,intent);
    const checked=await version(state.goodId);assert.equal(checked.checks.length,count+1);
    assert.equal(checked.checks[0].check.status,'valid');await inspect(state.goodId,'[L8]',first);
    await assert.rejects(api('checkWorkAnswer',state.other.id,state.goodId,randomUUID()));
    await assert.rejects(api('askWorkQuestion',await qualified(state.main,good)));
    await click('Revoke access to this earlier source revision');
    await wait(()=>version(state.goodId).then(v=>v.canReviewSource===false),'revoked pinned source grant');
    await assert.rejects(api('getWorkCitation',state.main.id,state.goodId,'[L8]'));
    await assert.rejects(api('checkWorkAnswer',state.main.id,state.goodId,randomUUID()));
    assert.equal((await version(state.goodId)).markdown,correct);
    assert.equal((await view(state.main.id)).totalVersions,3);
    assert.deepEqual(await counts(),{inferences:4,connector:0});
  }
  win.close();
}

async function submitVisibleQuestion({js,waitUI,win,click},question) {
  const field=label=>'Array.from(document.querySelectorAll("label")).find(label=>label.textContent.trim()==='+q(label)+')?.control';
  for(const [label,value] of [['Question',question],['From line','8'],['Through line','12']]) {
    const node=field(label);await waitUI('!!('+node+')',label);
    await js('('+node+').focus();('+node+').select()');
    await win.webContents.insertText(value);
  }
  await click('Ask and save Markdown');
}

async function inspectVisibleCitation({click,waitUI},locator,expected) {
  await click(locator);
  await waitUI('document.querySelector(\'[aria-label="Cited source evidence"]\')?.innerText.includes('+q(expected)+')','opened citation '+locator);
}

(process.versions.electron?desktop():drive()).catch(error=>{
  console.error(error);if(process.versions.electron)require('electron').app.exit(1);else process.exitCode=1;
});
