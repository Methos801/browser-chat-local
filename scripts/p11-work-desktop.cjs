'use strict';

// Run after npm run build. The fixture uses the actual Electron window, preload, native picker
// handler, persistence, and model/connector transports with disposable files and loopback servers.
const assert = require('node:assert/strict');
const fs = require('node:fs');
const http = require('node:http');
const os = require('node:os');
const path = require('node:path');
const { spawn } = require('node:child_process');
const { createHash, randomUUID } = require('node:crypto');
const { setTimeout: delay } = require('node:timers/promises');
const { DatabaseSync } = require('node:sqlite');

const minutes = [
  'Synthetic minutes', 'Attendance confirmed.', 'Agenda accepted.', 'Review started.',
  'Two proposals considered.', 'First proposal discussed.', 'Second proposal discussed.',
  'The committee approved 42 units.', 'Conditions recorded.', 'Next item reviewed.', 'Timing discussed.',
  'The delivery date remains open.',
].join('\n');
const different = 'A different document also named minutes.md.';
const hidden = 'Sibling-only marker 7fcf7b50';
const hash = bytes => createHash('sha256').update(bytes).digest('hex');
const ordinary = 'How many days are in a week?';
const objective = 'Review the budget decision and delivery question.';
const criterion = 'Record the budget and identify the open delivery question.';
const q = JSON.stringify;

async function runDesktop(mode, directory, origin) {
  const child = spawn(require('electron'), ['--disable-gpu','--disable-backgrounding-occluded-windows',__filename,mode,directory,origin], {
    stdio:'inherit',windowsHide:true,
  });
  const timeout = setTimeout(() => child.kill(),65000);
  try {
    const code = await new Promise((resolve,reject) => {child.once('exit',resolve);child.once('error',reject);});
    assert.equal(code,0,'Electron '+mode+' exited without completing its checks.');
  } finally { clearTimeout(timeout); }
}

async function drive() {
  const root = fs.realpathSync(os.tmpdir());
  const directory = fs.mkdtempSync(path.join(root,'browser-chat-work-intake-'));
  try {
    await driveProfile(directory);
  } finally {
    assert.equal(path.dirname(fs.realpathSync(directory)),root);
    fs.rmSync(directory,{recursive:true,force:true,maxRetries:5,retryDelay:100});
  }
}

async function driveProfile(directory) {
  const profile = path.join(directory,'profile');
  const legacy = require('./fixtures/legacy-profile.cjs').createLegacyProfile();
  try {fs.cpSync(legacy.directory,profile,{recursive:true});} finally {legacy.cleanup();}
  for (const [folder,content] of [['first',minutes],['copy',minutes],['changed',different]]) {
    fs.mkdirSync(path.join(directory,folder));
    fs.writeFileSync(path.join(directory,folder,'minutes.md'),content);
  }
  fs.writeFileSync(path.join(directory,'first','sibling.txt'),hidden);
  const models = [], connector = [];
  const server = http.createServer(async (req,res) => {
    const respond = body => {res.setHeader('Content-Type','application/json');res.end(JSON.stringify(body));};
    if (req.url === '/v1/models') {respond({data:[{id:'fixture-chat'},{id:'fixture-answer'}]});return;}
    if (req.url === '/v1/chat/completions') {
      let raw='';for await(const chunk of req)raw+=chunk;
      models.push(JSON.parse(raw));
      res.writeHead(200,{'content-type':'text/event-stream'});
      res.end('data: '+q({choices:[{delta:{content:'Seven days.'}}]})+'\n\ndata: [DONE]\n\n');
      return;
    }
    if (req.url==='/mcp' && req.method==='POST') {
      let raw='';for await(const chunk of req)raw+=chunk;
      const call=JSON.parse(raw);connector.push(call.method);
      if(!('id' in call)){res.writeHead(202).end();return;}
      let result={};
      if(call.method==='initialize')result={protocolVersion:call.params.protocolVersion,capabilities:{tools:{}},serverInfo:{name:'fixture',version:'1'}};
      if(call.method==='tools/list')result={tools:[{name:'echo',inputSchema:{type:'object',properties:{text:{type:'string'}}}}]};
      if(call.method==='tools/call')result={content:[{type:'text',text:'Synthetic tool response'}]};
      respond({jsonrpc:'2.0',id:call.id,result});return;
    }
    res.writeHead(404).end();
  });
  await new Promise(resolve=>server.listen(0,'127.0.0.1',resolve));
  const origin='http://127.0.0.1:'+server.address().port;
  fs.writeFileSync(path.join(profile,'mcp.config.json'),q({servers:{fixture:{transport:'http',url:origin+'/mcp',enabled:true}}}));
  try {
    await runDesktop('intake',directory,origin);
    const checkEffects=()=>{
      assert.equal(models.length,1,'Only the explicitly submitted ordinary Chat turn may call a model.');
      assert.equal(models[0].messages.filter(m=>m.role==='user').at(-1).content,ordinary);
      assert.ok(!q(models[0]).includes(hidden)&&!q(models[0]).includes(minutes));
      assert.ok(connector.includes('tools/list'),'An operational connector must be present to observe zero tool starts.');
      assert.equal(connector.filter(method=>method==='tools/call').length,0);
    };
    checkEffects();
    const views=JSON.parse(fs.readFileSync(path.join(directory,'work-tasks.json'),'utf8'));
    await verifyStorage(profile,views);
    // An accepted revision must remain usable after the originally selected files cease to exist.
    for (const folder of ['first','copy','changed']) fs.unlinkSync(path.join(directory,folder,'minutes.md'));
    await runDesktop('reopen',directory,origin);
    await verifyStorage(profile,views);
    const {AppDb}=require('../dist/store/db');
    const {exportRollback}=require('../dist/store/profileRollback');
    const sourceDb=path.join(profile,'browser-chat.sqlite');
    const db=await new AppDb(sourceDb).open();
    let copy;
    try {copy=await exportRollback(db,sourceDb,path.join(profile,'mcp.config.json'),path.join(directory,'recovery'));}
    finally {await db.close();}
    await verifyStorage(copy.currentProfile,views);
    const portable=JSON.parse(fs.readFileSync(path.join(copy.directory,'work.json'),'utf8'));
    assert.equal(portable.tasks.length,views.length);
    for(const saved of portable.tasks) {
      const expected=views.find(view=>view.id===saved.id);
      const {path:objectPath,...metadata}=saved.source;
      const {answers,preparations,revisions,checkpoints,continuations,preparationPolicy,...task}=saved;
      assert.deepEqual({...task,source:metadata},expected);
      assert.deepEqual(answers,[]);
      assert.deepEqual(preparations,[]);
      assert.deepEqual(checkpoints,[]);
      assert.deepEqual(continuations,[]);
      const original=new DatabaseSync(sourceDb,{readOnly:true});
      try{
        const recorded=original.prepare("SELECT policy_revision,draft_json,suggestion_id FROM work_preparation_policy WHERE task_id=? AND revision_id=?").get(expected.id,expected.source.revisionId);
        if(recorded){
          const active={policyRevision:recorded.policy_revision,...JSON.parse(recorded.draft_json),suggestionId:recorded.suggestion_id};
          for(const [key,value] of Object.entries(active))assert.deepEqual(preparationPolicy[key],value);
          const revisions=original.prepare('SELECT policy_revision,draft_json,granted,changed_at FROM work_preparation_policy_revisions WHERE task_id=? AND revision_id=? ORDER BY policy_revision').all(expected.id,expected.source.revisionId);
          assert.equal(preparationPolicy.history.length,revisions.length);
          for(const [index,item] of revisions.entries()){
            const snapshot={policyRevision:item.policy_revision,...JSON.parse(item.draft_json),granted:!!item.granted,changedAt:item.changed_at};
            for(const [key,value] of Object.entries(snapshot))assert.deepEqual(preparationPolicy.history[index][key],value);
          }
        }else assert.equal(preparationPolicy,undefined);
      }finally{original.close();}
      const {id:sourceId,...revision}=metadata;
      assert.equal(sourceId,expected.source.id);
      const archivedRevision={...revision,path:objectPath,...(preparationPolicy?{preparationPolicy}:{})};
      assert.deepEqual(revisions,[archivedRevision]);
      assert.equal(objectPath,'current-v2/work-content/'+expected.source.sha256);
      assert.equal(hash(fs.readFileSync(path.join(copy.directory,objectPath))),expected.source.sha256);
    }
    assert.ok(fs.readFileSync(copy.handoffPath,'utf8').includes('work.json'));
    assert.equal(fs.existsSync(path.join(copy.legacyProfile,'work-content')),false);
    checkEffects();
    console.log('P1.1 native intake passed on two launches. Three tasks, three separately scoped sources, two distinct stored contents, one ordinary Chat inference and zero Work model or connector calls.');
  } finally {
    server.closeAllConnections();
    await new Promise(resolve=>server.close(resolve));
  }
}

async function desktop() {
  const { app, dialog }=require('electron');
  const [mode,directory,origin]=process.argv.slice(-3);
  require('./fixtures/electron-errors.cjs').installElectronErrors('P1.1 Work ' + mode);
  const profile=path.join(directory,'profile');
  app.setPath('userData',profile);
  process.env.BROWSER_CHAT_MCP_CONFIG=path.join(profile,'mcp.config.json');
  let nextPick=null, chooserCount=0, siblingReads=0;
  const selectedSource=folder=>path.join(directory,folder,'minutes.md');
  const sibling=path.join(directory,'first','sibling.txt');
  const fetchImpl=globalThis.fetch;
  globalThis.fetch=(input,...args)=>{
    const url=new URL(typeof input==='string'||input instanceof URL?String(input):input.url);
    if(url.origin!==origin)throw Error('Fixture has no external service.');
    return fetchImpl(input,...args);
  };
  const open=fs.openSync, read=fs.readFileSync, list=fs.readdirSync;
  for(const [method,original] of [['openSync',open],['readFileSync',read],['readdirSync',list]]) {
    fs[method]=function(file,...args) {
      if(typeof file==='string' && (path.resolve(file)===sibling ||
        (method==='readdirSync' && ['first','copy','changed'].some(name=>path.resolve(file)===path.join(directory,name))))) siblingReads++;
      return original.call(this,file,...args);
    };
  }
  dialog.showOpenDialog=async (...args)=>{
    const options=args.at(-1);
    assert.ok(options.properties.includes('openFile')&&!options.properties.includes('openDirectory')&&!options.properties.includes('multiSelections'));
    const choice=nextPick;nextPick=null;chooserCount++;
    return {canceled:!choice,filePaths:choice?[choice]:[]};
  };
  const windowPromise=new Promise(resolve=>app.once('browser-window-created',(_event,win)=>resolve(win)));
  require('../dist/main.js');
  const win=await windowPromise;
  const evaluate=code=>win.webContents.executeJavaScript(code,true);
  async function capture(name) {
    const target=path.join(__dirname,'..','artifacts','expansion','p1.1');
    fs.mkdirSync(target,{recursive:true});
    await evaluate('new Promise(resolve=>requestAnimationFrame(()=>requestAnimationFrame(()=>resolve(true))))');
    const frame=await win.webContents.capturePage();
    assert.ok(!frame.isEmpty(),'The native Work surface could not be captured.');
    fs.writeFileSync(path.join(target,name+'.png'),frame.toPNG());
  }
  async function wait(code) {
    const until=Date.now()+8000;
    while(!(await evaluate(code).catch(()=>false))) {
      if(Date.now()>until)throw Error('Desktop did not reach '+code);
      await delay(45);
    }
  }
  const button=text=>`[...document.querySelectorAll('button')].find(b=>b.getClientRects().length&&(b.getAttribute('aria-label')===${q(text)}||b.textContent.trim()===${q(text)}))`;
  const control=text=>`([...document.querySelectorAll('input, textarea, select')].find(el=>el.getAttribute('aria-label')===${q(text)} || [...el.labels??[]].some(label=>label.textContent.trim().startsWith(${q(text)}))))`;
  const click=async text=>{await wait(`!!(${button(text)})&&!(${button(text)}).disabled`);await evaluate(`(${button(text)}).click()`);};
  const edit=async(label,value)=>{
    const field=control(label);
    await wait('!!'+field);
    await evaluate(`(()=>{const el=${field};el.focus();el.select()})()`);
    await win.webContents.insertText(value);
    await wait(`${field}.value===${q(value)}`);
  };
  const choose=async(label,value)=>{
    const field=control(label);
    await wait(`!!${field} && [...${field}.options].some(o=>o.value===${q(value)})`);
    await evaluate(`(()=>{const el=${field};el.value=${q(value)};el.dispatchEvent(new Event('change',{bubbles:true}))})()`);
  };
  const reload=async()=>{
    const ready=new Promise(resolve=>win.webContents.once('did-finish-load',resolve));win.webContents.reload();await ready;
    await wait('!!window.browserChat&&!!document.querySelector(".app")');
  };
  const tasks=()=>evaluate('window.browserChat.listWorkTasks()');
  const visible=()=>evaluate('document.body.innerText');
  const openWork=async()=>{
    await click('Work');
    await wait(`!!(${button('New assignment')}) || !!${control('Objective')}`);
  };
  const form=async()=>{
    if(!await evaluate('!!'+control('Objective')))await click('New assignment');
    await wait('!!'+control('Objective'));
  };
  async function blockedGenericChat(view) {
    await assert.rejects(evaluate('window.browserChat.renameConversation('+q(view.sessionId)+',"Not this scope")'));
    await assert.rejects(evaluate('window.browserChat.deleteConversation('+q(view.sessionId)+')'));
    const events=await evaluate(`(async()=>{const events=[];await browserChat.streamChat({
      conversationId:${q(view.sessionId)},connectionId:${q(view.route.connectionId)},modelId:${q(view.route.modelId)},
      messages:[{role:'user',content:'Unapproved generic Chat request'}]},ev=>events.push(ev.type));return events})()`);
    assert.ok(events.includes('error'));
  }
  await wait('!!window.browserChat&&!!document.querySelector(".app")');
  await wait('!!document.querySelector(\'textarea[aria-label="Message"]\')');
  assert.equal(await evaluate('!!'+control('Objective')),false,'Ordinary Chat must open without Work intake.');
  const saved=path.join(directory,'work-tasks.json');
  if(mode==='intake') {
    const endpoint=origin+'/v1';
    const connected=await evaluate('window.browserChat.connect('+q({name:'Fixture room',url:endpoint})+')');
    assert.equal(connected.status,'connected');
    const route=connected.connection.id;
    await reload();
    const routeRow=`[...document.querySelectorAll('.conn')].find(row=>row.querySelector('.conn-name')?.textContent==="Fixture room")`;
    await wait('!!('+routeRow+')');await evaluate('('+routeRow+').click()');
    await wait('document.querySelector(\'select[aria-label="Model"]\')?.value==="fixture-chat"');
    await evaluate('document.querySelector(\'textarea[aria-label="Message"]\').focus()');await win.webContents.insertText(ordinary);await click('Send');
    await wait('document.body.innerText.includes("Seven days.")');
    await wait('window.browserChat.listMcpServers().then(rows=>rows.some(r=>r.name==="fixture"&&r.status==="connected"))');
    assert.deepEqual(await tasks(),[]);
    await openWork();await form();
    await edit('Objective',objective);await edit('Completion criterion',criterion);
    await choose('Answer connection',route);await choose('Answer model','fixture-answer');
    await click('Choose source file');
    assert.equal(chooserCount,1);
    assert.equal(await evaluate('('+button('Create assignment')+').disabled'),true,'Cancelling the chooser must leave intake incomplete.');
    nextPick=selectedSource('first');await click('Choose source file');
    await wait('document.body.innerText.includes("minutes.md")');
    await wait('document.querySelector(".work-endpoint")?.innerText.includes('+q(endpoint+'/chat/completions')+')');
    const preview=await visible();
    assert.ok(preview.includes('fixture-answer') && preview.includes('Fixture room'));
    assert.ok(!preview.includes(directory) && !preview.includes(hidden));
    const local=control('Allow local preparation');
    await wait('!!'+local);if(!await evaluate(local+'.checked'))await evaluate(local+'.click()');
    await capture('before-create');
    // Native acceptance captured the previous bytes; later filesystem edits cannot change that choice.
    fs.writeFileSync(selectedSource('first'),'Changed after the native picker returned.');
    await click('Create assignment');
    await wait('window.browserChat.listWorkTasks().then(rows=>rows.length===1)');
    const summary=(await tasks())[0];
    const first=await evaluate('window.browserChat.getWorkTask('+q(summary.id)+')');
    assert.deepEqual([first.objective,first.completionCriterion,first.allowLocalPreparation],[objective,criterion,true]);
    assert.equal(first.source.name,'minutes.md');assert.equal(first.source.sha256,hash(minutes));
    assert.equal(first.route.connectionId,route);assert.equal(first.route.modelId,'fixture-answer');
    assert.ok(first.route.destination.includes(origin));assert.ok(first.route.accountGeneration);
    assert.ok(!q(first).includes(directory));
    const compose=(selectionId,suffix)=>({clientIntentId:randomUUID(),objective:'Review '+suffix,completionCriterion:'Compare the selected copy.',
      selectionId,connectionId:route,modelId:'fixture-answer',routeGeneration:first.route.accountGeneration,allowLocalPreparation:false});
    const create=input=>evaluate('window.browserChat.createWorkTask('+q(input)+')');
    for(const substitute of ['minutes.md',sibling,hidden,first.source.id,first.source.revisionId])
      await assert.rejects(create(compose(substitute,'outside selection')));
    const pick=async folder=>{nextPick=selectedSource(folder);return evaluate('window.browserChat.chooseWorkSource()');};
    const retired=await pick('copy');
    const active=await pick('copy');
    assert.notEqual(retired.selectionId,active.selectionId);
    assert.deepEqual(Object.keys(active).sort(),['mimeType','name','selectionId','size']);
    assert.ok(!q(active).includes(directory));
    await assert.rejects(create(compose(retired.selectionId,'replaced pick')));
    const duplicateIntent={...compose(active.selectionId,'duplicate bytes'),allowLocalPreparation:true};
    // The original preview stays on the draft while its real provider account is replaced.
    await evaluate('browserChat.removeConnection('+q(route)+')');
    const replacement=await evaluate('browserChat.connect('+q({name:'Fixture room',url:endpoint,auth:'different-fixture-account'})+')');
    assert.equal(replacement.status,'connected');assert.notEqual(replacement.connection.id,route);
    await assert.rejects(create(duplicateIntent));
    await assert.rejects(create({...duplicateIntent,connectionId:replacement.connection.id}));
    assert.equal((await tasks()).length,1);
    const restored=await evaluate('browserChat.connect('+q({id:route,name:'Fixture room',url:endpoint})+')');
    assert.equal(restored.status,'connected');
    const [copy,concurrent]=await Promise.all([create(duplicateIntent),create(duplicateIntent)]);
    assert.equal(concurrent.id,copy.id);
    assert.equal((await create(duplicateIntent)).id,copy.id);
    await assert.rejects(create({...duplicateIntent,objective:'Conflicting replay'}));
    await assert.rejects(create(compose(active.selectionId,'consumed pick')));
    const later=await pick('changed');
    const third=await create(compose(later.selectionId,'same basename'));
    await blockedGenericChat(first);
    assert.equal((await tasks()).length,3);
    assert.ok(!(await evaluate('window.browserChat.listConversations()')).some(conversation=>[first,copy,third].some(view=>view.sessionId===conversation.id)));
    fs.writeFileSync(saved,q([first,copy,third]));
    await reload();
    await wait('!!document.querySelector(\'textarea[aria-label="Message"]\')');
    await openWork();
    assert.deepEqual((await tasks()).map(t=>t.id).sort(),[first,copy,third].map(t=>t.id).sort());
  } else {
    const previous=JSON.parse(fs.readFileSync(saved,'utf8'));
    await openWork();
    for(const view of previous)assert.deepEqual(await evaluate('window.browserChat.getWorkTask('+q(view.id)+')'),view);
    await wait('document.body.innerText.includes('+q(previous[0].objective)+')');
    await click(previous[0].objective);
    await wait('document.querySelector("[aria-label=\'Saved assignment\']")?.innerText.includes('+q(criterion)+')');
    await wait('document.querySelector(".work-task-link[aria-current=page]")?.textContent==='+q(previous[0].objective));
    await evaluate('document.querySelector(".work-detail summary").click()');
    await wait('document.querySelector(".work-detail details[open]")?.innerText.includes('+q(previous[0].source.revisionId)+')');
    await capture('reopened-details');
    assert.equal(chooserCount,0,'Reopening a task must not ask for or reopen its original source path.');
    assert.ok(!(await visible()).includes(hidden));
    await click('Chat');
    await wait('document.querySelector(\'textarea[aria-label="Message"]\')?.getClientRects().length>0');
  }
  assert.equal(siblingReads,0,'Intake traversed an unselected folder or opened a sibling.');
  win.close();
}

(process.versions.electron ? desktop() : drive()).catch(error=>{
  console.error(error);if(process.versions.electron)require('electron').app.exit(1);else process.exitCode=1;
});

async function verifyStorage(profile,views) {
  const { AppDb } = require('../dist/store/db');
  const { ConversationStore } = require('../dist/store/conversations');
  const { WorkStore } = require('../dist/store/work');
  const database=path.join(profile,'browser-chat.sqlite');
  const db=await new AppDb(database).open();
  try {
    const store=new WorkStore(db,profile,new ConversationStore(db));
    assert.equal(store.list().length,3);
    const [first,copy,third]=views;
    assert.equal(new Set(views.map(v=>v.source.id)).size,3);
    assert.equal(new Set(views.map(v=>v.source.revisionId)).size,3);
    for (const [view,contents] of [[first,minutes],[copy,minutes],[third,different]]) {
      const source=view.source;
      assert.equal(source.sha256,hash(contents));assert.equal(source.size,Buffer.byteLength(contents));
      if(view.allowLocalPreparation)
        assert.deepEqual(Buffer.from(store.readSource(view.projectId,view.id,source.id,source.revisionId)),Buffer.from(contents));
      else assert.throws(()=>store.readSource(view.projectId,view.id,source.id,source.revisionId));
      assert.deepEqual(store.get(view.id),view);
    }
    for(const foreign of [copy,third]) {
      assert.throws(()=>store.readSource(first.projectId,first.id,foreign.source.id,foreign.source.revisionId));
      assert.throws(()=>store.readSource(first.projectId,first.id,first.source.id,foreign.source.revisionId));
      assert.throws(()=>store.readSource(first.projectId,foreign.id,foreign.source.id,foreign.source.revisionId));
    }
    const files=fs.readdirSync(path.join(profile,'work-content'),{recursive:true})
      .map(name=>path.join(profile,'work-content',name)).filter(file=>fs.statSync(file).isFile());
    assert.deepEqual(files.map(file=>hash(fs.readFileSync(file))).sort(),[hash(minutes),hash(different)].sort());
    const raw=new DatabaseSync(database,{readOnly:true});
    try {
      assert.equal(raw.prepare('PRAGMA integrity_check').get().integrity_check,'ok');
      for(const view of views) {
        assert.equal(raw.prepare('SELECT count(*) AS n FROM branch_heads WHERE id=? AND session_id=?').get(view.branchId,view.sessionId).n,1);
        assert.equal(raw.prepare('SELECT count(*) AS n FROM branch_runs WHERE session_id=?').get(view.sessionId).n,0);
      }
    } finally {raw.close();}
  } finally {await db.close();}
}
