'use strict';

// Run with Node after npm run build. The fixture boots the unmodified main, preload and
// renderer in a disposable profile. Both independent HTTP providers share one physical host.
const assert=require('node:assert/strict');
const fs=require('node:fs');
const http=require('node:http');
const os=require('node:os');
const path=require('node:path');
const {spawn}=require('node:child_process');
const {randomUUID,createHash}=require('node:crypto');
const {DatabaseSync}=require('node:sqlite');
const {setTimeout:delay}=require('node:timers/promises');
const q=JSON.stringify;
const read=file=>JSON.parse(fs.readFileSync(file,'utf8'));
const write=(file,data)=>fs.writeFileSync(file,q(data));
const sha=data=>createHash('sha256').update(data).digest('hex');
const names={lead:'Harbor lead',reviewer:'Estuary reviewer',cloud:'Unselected cloud stand-in'};
const models={lead:'lead-requested',reviewer:'reviewer-requested',cloud:'cloud-fallback'};
const cloudOrigin='https://no-fallback.roles.invalid';
const actual='actual-lead-engine-37';
const wrong='The board adopted a budget of 99 units.';
const evidence='The adopted budget was 42 units. No amendment was approved.';
const critique='The 99-unit claim conflicts with the selected evidence. The adopted amount was 42 units.';
const conflict='Both recipients claim 99 units. The selected minutes record 42 units.';
const question='Which amount did the board adopt?';
const compare='Independently supply the adopted amount from the selected minutes.';
const different='Name the adopted amount in a two-line report.';
const offRange='Unselected private appendix marker ca66dc.';
const privateChat='Earlier unrelated conversation marker e78920.';
const privateFact='Ambient private memory marker b4b337.';
const privateSkill='Ambient private skill marker b981fa.';
const privateFile='Ambient unselected attachment marker c007be.';
const holding='Durable same-host foreground hold.';
const followup='Later unrelated broadcast follow-up.';
const fixtureDir=path.resolve(__dirname,'../artifacts/expansion/p2.2');

function lastText(body){
  const value=body.messages.filter(m=>m.role==='user').at(-1)?.content;
  return typeof value==='string'?value:(value??[]).filter(v=>v.type==='text').map(v=>v.text).join('\n');
}
async function provider(name,root){
  const records=[],unexpected=[],connector=[];
  const server=http.createServer(async(req,res)=>{
    try{
      const url=new URL(req.url,'http://127.0.0.1');
      const json=value=>res.writeHead(200,{'content-type':'application/json'}).end(q(value));
      if(url.pathname==='/v1/models')return json({data:[{id:models[name]}]});
      if(url.pathname==='/api/tags')return res.writeHead(404).end();
      if(url.pathname==='/fixture-records')return json(records);
      if(url.pathname==='/mcp'){
        if(req.method!=='POST')return res.writeHead(405).end();
        let raw='';for await(const chunk of req)raw+=chunk;
        const msg=JSON.parse(raw);connector.push(msg.method);
        if(!('id' in msg))return res.writeHead(202).end();
        const result=msg.method==='initialize'?{protocolVersion:msg.params.protocolVersion,capabilities:{tools:{}},serverInfo:{name:'role-fixture',version:'1'}}:
          msg.method==='tools/list'?{tools:[{name:'echo',inputSchema:{type:'object',properties:{text:{type:'string'}},required:['text']}}]}:{content:[]};
        return json({jsonrpc:'2.0',id:msg.id,result});
      }
      if(req.method!=='POST'||url.pathname!=='/v1/chat/completions'){
        unexpected.push(req.method+' '+req.url);return res.writeHead(404).end();
      }
      let raw='';for await(const chunk of req)raw+=chunk;
      const body=JSON.parse(raw),text=lastText(body),record={body,startedAt:Date.now()};
      records.push(record);assert.equal(body.model,models[name]);
      const mode=fs.existsSync(path.join(root,'wire-control.json'))?read(path.join(root,'wire-control.json')):{};
      const review=text.includes(wrong)&&!text.includes(compare);
      const answer=text.includes(different)?'Budget report\n'+(name==='lead'?wrong:evidence):
        review?critique:text.includes(taskQuestion)?finding:text.includes(compare)||text===question?wrong:
        text.includes('sourceEvidence')?'The adopted budget was 42 units [L2].':text.includes(followup)?'Later response that must stay outside comparison.':
        text.includes(holding)?'Released original turn.':'Private prior reply marker cf0105.';
      if(review&&mode.failReview){record.finishedAt=Date.now();return res.writeHead(503).end('Synthetic reviewer unavailable.');}
      res.writeHead(200,{'content-type':'text/event-stream'});
      const frame=value=>res.write('data: '+q(value)+'\n\n');
      const identity=name==='lead'?{model:actual}:{};
      const broadcastHold=mode.holdBroadcast&&name==='reviewer'&&text.includes(compare);
      if((review&&mode.holdReview)||broadcastHold){
        const releaseFile=path.join(root,broadcastHold?'release-broadcast':'release-review');
        frame({...identity,choices:[{delta:{role:'assistant'}}]});
        const until=Date.now()+16000;
        while(!fs.existsSync(releaseFile)&&Date.now()<until&&!res.destroyed)await delay(20);
      }
      if(res.destroyed)return;
      record.finishedAt=Date.now();
      frame({...identity,choices:[{delta:{content:answer},finish_reason:'stop'}],usage:{prompt_tokens:31,completion_tokens:9}});
      res.end('data: [DONE]\n\n');
    }catch(e){unexpected.push(String(e));if(!res.headersSent)res.writeHead(500);res.end();}
  });
  await new Promise(resolve=>server.listen(0,'127.0.0.1',resolve));
  return {origin:'http://127.0.0.1:'+server.address().port,server,records,unexpected,connector};
}

async function harness(stage,root){
  require('./fixtures/electron-errors.cjs').installElectronErrors('P2.2 '+stage);
  const {app,dialog}=require('electron');
  const profile=path.join(root,'profile'),routes=read(path.join(root,'routes.json'));
  app.setPath('userData',profile);process.env.BROWSER_CHAT_MCP_CONFIG=path.join(profile,'mcp.config.json');
  const original=global.fetch;
  global.fetch=(input,init)=>{
    const url=new URL(input instanceof Request?input.url:input);
    if(url.origin===cloudOrigin)return original(new URL(url.pathname+url.search,routes.cloud),init);
    if(!Object.values(routes).includes(url.origin)){
      fs.appendFileSync(path.join(root,'unexpected-egress.txt'),url.origin+'\n');
      throw Error('Destination outside disposable local services.');
    }
    return original(input,init);
  };
  dialog.showOpenDialog=async(...args)=>{
    assert.deepEqual([...args.at(-1).properties].sort(),['noResolveAliases','openFile']);
    return {canceled:false,filePaths:[path.join(root,'minutes.md')]};
  };
  const formed=new Promise(resolve=>app.once('browser-window-created',(_event,win)=>resolve(win)));
  require('../dist/main');
  const win=await formed,js=code=>win.webContents.executeJavaScript(code,true);
  const api=(name,...args)=>js('browserChat.'+name+'('+args.map(q).join(',')+')');
  async function wait(check,label){
    const end=Date.now()+11500;
    while(!await check()){
      if(Date.now()>end)throw Error('Timed out waiting for '+label+'\n'+(await js('document.body.innerText')).slice(-4800));
      await delay(35);
    }
  }
  const ui=(code,label)=>wait(()=>js('(()=>{try{return !!('+code+')}catch{return false}})()').catch(()=>false),label??code);
  const button=(name,within='document')=>'Array.from(('+within+')?.querySelectorAll("button")??[]).find(b=>b.getClientRects().length&&!b.disabled&&[b.textContent.trim(),b.getAttribute("aria-label"),b.title].includes('+q(name)+'))';
  const click=async(name,within)=>{const node=button(name,within);await ui(node,name);await js('('+node+').click()');};
  const field=(name,within='document')=>'Array.from(('+within+').querySelectorAll("label")).find(l=>l.getClientRects().length&&[...l.childNodes].filter(n=>n.nodeType===3).map(n=>n.textContent.trim()).join("")==='+q(name)+')?.control';
  async function fill(node,value){
    await ui(node);await js('('+node+').focus();('+node+').select()');await win.webContents.insertText(value);
  }
  async function choose(node,predicate){
    const options='Array.from(('+node+')?.options??[]).map(o=>({value:o.value,text:o.textContent}))';
    await wait(async()=>(await js(options).catch(()=>[])).some(predicate),'selector option '+node);
    const selected=(await js(options)).find(predicate);
    await js('('+node+').value='+q(selected.value)+';('+node+').dispatchEvent(new Event("change",{bubbles:true}))');
  }
  const check=async(node,enabled)=>{await ui(node);if(await js('('+node+').checked')!==enabled)await js('('+node+').click()');};
  const wire=async name=>(await original(routes[name]+'/fixture-records')).json();
  const connect=async name=>{
    const result=await api('connect',{name:names[name],url:(name==='cloud'?cloudOrigin:routes[name])+'/v1'});
    assert.equal(result.status,'connected',q(result));return result.connection.id;
  };
  async function shot(name,element){
    await js('('+element+').scrollIntoView({block:"center"})');await delay(60);
    fs.mkdirSync(fixtureDir,{recursive:true});const image=await win.webContents.capturePage();
    assert.ok(!image.isEmpty());fs.writeFileSync(path.join(fixtureDir,name),image.toPNG());
  }
  const reload=async()=>{const ready=new Promise(resolve=>win.webContents.once('did-finish-load',resolve));win.webContents.reload();await ready;};
  const layout=()=>api('getChatPaneLayout');
  const pane=id=>'Array.from(document.querySelectorAll("[data-pane-id]")).find(p=>p.dataset.paneId==='+q(id)+'&&p.querySelector(\'textarea[aria-label="Message"]\'))';
  const send=async(id,text)=>{await fill('('+pane(id)+').querySelector(\'textarea[aria-label="Message"]\')',text);await click('Send',pane(id));};
  const readBranch=async id=>{const p=await api('getChatPane',id);return p.sessionId?api('loadBranch',p.sessionId,p.branchId):undefined;};
  await ui('window.browserChat&&document.querySelector(\'textarea[aria-label="Message"]\')','ordinary Chat startup');
  return {js,win,api,wait,ui,button,click,field,fill,choose,check,wire,connect,shot,reload,layout,pane,send,readBranch,root};
}

async function singleModel(h,state,reopen){
  const {api,layout,connect,click,field,fill,ui,wait,wire}=h;
  assert.equal((await layout()).panes.length,1);
  const roles=await api('listModelRoles');assert.deepEqual(roles.map(r=>r.role),['primary','compaction','worker','reviewer','vision','speech']);
  assert.ok(roles.every(r=>r.version===0&&r.route===null));
  if(!reopen){
    state.lead=await connect('lead');
    await h.reload();
    await ui('document.querySelector(\'select[aria-label="Model"]\')?.value==='+q(models.lead),'connected lead model visible in Chat');
    const route=await api('previewWorkRoute',state.lead,models.lead);
    const pick=await api('chooseWorkSource');
    state.task=await api('createWorkTask',{clientIntentId:randomUUID(),selectionId:pick.selectionId,objective:'Read the selected minutes',
      completionCriterion:'Answer the budget question from one line.',allowLocalPreparation:true,prepareOnAttach:true,
      connectionId:route.connectionId,modelId:route.modelId,routeGeneration:route.accountGeneration});
    await wait(()=>api('getWorkPreparation',state.task.id).then(v=>v?.state==='success'),'one locally prepared source');
  }
  await click('Work');await click(state.task.objective);
  if(!reopen){
    for(const [name,text] of [['Question','What was the adopted budget?'],['From line','2'],['Through line','2']])await fill(field(name),text);
    await click('Ask and save Markdown');
    await wait(()=>api('getWorkAnswerState',state.task.id).then(s=>s.totalVersions===1),'one completed Work version');
    state.workVersion=(await api('getWorkAnswerState',state.task.id)).latestVersionId;
  }
  const answer=await api('getWorkAnswerVersion',state.task.id,state.workVersion);
  assert.equal(answer.markdown,'The adopted budget was 42 units [L2].');
  const citation=await api('getWorkCitation',state.task.id,state.workVersion,'[L2]');
  assert.equal(citation.lines[0].text,evidence);
  await ui('document.body.innerText.includes("The adopted budget was 42 units")','reopened saved Markdown');
  assert.equal((await layout()).panes.length,1);assert.equal((await wire('lead')).length,1);assert.equal((await wire('reviewer')).length,0);
  assert.ok(!q((await wire('lead'))[0].body.messages).includes(offRange));
}

const dialog='Array.from(document.querySelectorAll(\'[role="dialog"]\')).find(d=>d.getClientRects().length)';
const rolesPanel='document.querySelector(\'section[aria-label="Model roles"]\')';
const reviewQuestion='Does the selected amount agree with the recorded minutes?';
const taskQuestion='Extract one budget figure from this evidence.';
const finding='The selected passage records 42 units.';
function scope(state){return [state.sessionId,state.branchId,state.messageId];}
const getReview=(h,state)=>h.api('getRoleReview',...scope(state));
async function settings(h,state){
  state.reviewer=await h.connect('reviewer');
  await h.click('Settings & memory');await h.click('Model roles');
  const selectRole=h.field('Model role',rolesPanel);
  const options=()=>h.js('Array.from(('+selectRole+').options).map(o=>o.value)');
  assert.deepEqual(await options(),['primary','compaction','worker','reviewer','vision','speech']);
  await h.click('Show specialist roles',rolesPanel);
  assert.deepEqual((await options()).slice(6),['embedding','reranking','routing','image-generation']);
  for(const [role,provider,classes] of [
    ['worker','lead',['User text']],['compaction','lead',['Chat history']],['reviewer','reviewer',['Selected source excerpts','Model output','User text']]
  ]){
    await h.choose(selectRole,o=>o.value===role);
    await h.choose(h.field('Assigned model',rolesPanel),o=>o.text.includes(names[provider]));
    await h.ui('('+rolesPanel+').innerText.includes("account pin")','reviewed account');
    for(const label of classes)await h.check(h.field(label,rolesPanel),true);
    if(role==='reviewer')await h.fill(h.field('Maximum output tokens',rolesPanel),'43');
    await h.click('Save role',rolesPanel);
    await h.wait(async()=>(await h.api('getModelRole',role)).version===1,role+' settings persisted');
  }
  const worker=await h.api('getModelRole','worker'),compaction=await h.api('getModelRole','compaction');
  assert.deepEqual(worker.route,compaction.route);assert.deepEqual(worker.permittedData,['user-text']);assert.deepEqual(compaction.permittedData,['chat-history']);
  state.originalRole=await h.api('getModelRole','reviewer');
  assert.equal(state.originalRole.route.connectionId,state.reviewer);assert.equal(state.originalRole.limits.maxOutputTokens,43);
  assert.equal((await h.api('getModelRole','primary')).route,null);
  await h.shot('model-role-settings.png',rolesPanel);await h.click('Close',dialog);
  assert.deepEqual([(await h.wire('lead')).length,(await h.wire('reviewer')).length],[1,0]);
}

async function selectedAnswer(h,state){
  await h.reload();const l=await h.layout();state.paneId=l.activePaneId;assert.equal(l.panes.length,1);
  const pane=h.pane(state.paneId);
  const connection='Array.from(('+pane+').querySelectorAll(".conn")).find(r=>r.querySelector(".conn-name")?.textContent==='+q(names.lead)+')';
  await h.ui(connection,'only selected Chat connection');await h.js('('+connection+').click()');
  await h.ui('('+pane+').querySelector(\'select[aria-label="Model"]\')?.value==='+q(models.lead),'lead selected');
  await h.send(state.paneId,privateChat);
  await h.wait(async()=>(await h.readBranch(state.paneId))?.messages.some(m=>m.message.role==='assistant'),'prior private answer');
  const saved=await h.api('getChatPane',state.paneId);
  Object.assign(state,{sessionId:saved.sessionId,branchId:saved.branchId});
  await h.api('saveFact',privateFact,state.sessionId,state.branchId);
  await h.api('addSkill',{name:'board-amount',description:'Interpret a board budget amount and adopt a recommendation.',instructions:privateSkill,source:'Fixture'});
  await h.js('(()=>{const b=new TextEncoder().encode('+q(privateFile)+');return browserChat.uploadFile("private-p22.txt","text/plain",b.byteLength,b.buffer,'+q(state.sessionId)+','+q(state.branchId)+')})()');
  let access=await h.api('getChatAccess',state.sessionId,state.branchId);
  assert.ok(access.files.some(file=>file.includes('private-p22')));
  const operation=access.operations.find(item=>item.name==='mcp__role_fixture__echo');
  assert.ok(operation,'There must be an available ambient tool grant for this branch.');
  await h.api('setChatAccess',state.sessionId,[operation.key],[],state.branchId);
  access=await h.api('getChatAccess',state.sessionId,state.branchId);
  assert.ok(access.operations.some(item=>item.key===operation.key&&item.allowed));
  await h.send(state.paneId,question);
  await h.wait(async()=>(await h.readBranch(state.paneId))?.messages.some(m=>m.message.content===wrong),'selected incorrect lead answer');
  const history=await h.readBranch(state.paneId);
  assert.ok(q((await h.wire('lead')).at(-1).body.messages).includes(privateSkill),'The enabled skill was available on the original Chat turn.');
  state.messageId=history.messages.find(m=>m.message.content===wrong).id;state.headRevision=history.revision;
  const view=await getReview(h,state);
  assert.equal(view.lead.text,wrong);assert.equal(view.lead.requestedRoute.modelId,models.lead);
  assert.equal(view.lead.reportedModel,actual);assert.equal(view.reviews.length,0);
  assert.equal((await h.layout()).panes.length,1);
}

function reviewInput(state,pin,patch={}){
  return {sessionId:state.sessionId,branchId:state.branchId,messageId:state.messageId,expectedRevision:state.headRevision,
    clientIntentId:randomUUID(),roleVersion:pin.version,route:pin.route,question:reviewQuestion,evidence,...patch};
}
async function updateRole(h,pin,patch){
  const {version,...fields}=pin;return h.api('saveModelRole',{...fields,expectedVersion:version,...patch});
}
async function note(h,reason){
  const summary='Array.from(('+dialog+').querySelectorAll("summary")).find(s=>s.textContent.trim()==="Record a source conflict")';
  await h.ui(summary,'source conflict form');await h.js('('+summary+').click()');
  await h.fill(h.field('Evidence passage',dialog),evidence);
  await h.fill(h.field('Reason for conflict',dialog),reason);
  await h.click('Save unresolved conflict',dialog);
}

async function reviewer(h,state){
  const {api,ui,click,wait,wire}=h;
  const answer=h.pane(state.paneId)+'.querySelector(\'[data-message-id="'+state.messageId+'"]\')';
  await click('Review answer',answer);await ui('('+dialog+').innerText.includes('+q(wrong)+')','chosen answer preview');
  await h.fill(h.field('Review question',dialog),reviewQuestion);
  await h.fill(h.field('Selected evidence',dialog),evidence);
  write(path.join(h.root,'wire-control.json'),{holdReview:true});
  await click('Request critique',dialog);
  await wait(async()=>(await wire('reviewer')).length===1,'held explicit reviewer POST');
  const branchCount=(await h.layout()).panes.length;assert.equal(branchCount,1);
  const savedWork=await api('getWorkAnswerState',state.task.id),before=(await wire('lead')).length;
  const work=api('askWorkQuestion',{taskId:state.task.id,branchId:state.task.branchId,revisionId:state.task.source.revisionId,
    clientIntentId:randomUUID(),expectedRevision:savedWork.headRevision,routeGeneration:state.task.route.accountGeneration,
    question:holding,firstLine:2,lastLine:2}).then(value=>({value}),error=>({error:String(error)}));
  await wait(async()=>(await api('getWorkAnswerState',state.task.id)).activity.some(r=>r.state==='queued'),'same physical host holds Work inference');
  assert.equal((await wire('lead')).length,before);
  const secondRoute=await api('previewWorkRoute',state.lead,models.lead);
  state.changedRole=await updateRole(h,state.originalRole,{route:secondRoute,limits:{...state.originalRole.limits,maxOutputTokens:61}});
  assert.equal(state.changedRole.version,2);assert.equal((await getReview(h,state)).reviews[0].pin.version,1);
  fs.writeFileSync(path.join(h.root,'release-review'),'go');
  const workResult=await work;assert.ok(workResult.value,workResult.error);
  await wait(async()=>(await getReview(h,state)).reviews.some(r=>r.state==='completed'),'review completed under its original role');
  let view=await getReview(h,state),first=view.reviews[0];state.reviewId=first.runId;
  assert.equal(first.pin.route.connectionId,state.reviewer);assert.equal(first.pin.version,1);
  assert.equal(first.reportedModel,undefined);assert.equal(first.text,critique);assert.equal(first.verification,'unverified');
  assert.deepEqual([first.answer,first.evidence,first.question],[wrong,evidence,reviewQuestion]);
  assert.equal((await wire('lead')).length,before+1);
  assert.ok((await wire('lead')).at(-1).startedAt>=(await wire('reviewer'))[0].finishedAt,'The two HTTP requests overlapped despite a shared host.');
  await ui('/not reported/i.test(('+dialog+').innerText)','unknown reviewer identity');
  await note(h,'The lead used 99 units and the reviewer identified 42 in the minutes.');
  await wait(async()=>(await getReview(h,state)).reviews[0].notes.length===1,'persisted lead/reviewer disagreement');
  view=await getReview(h,state);first=view.reviews[0];assert.equal(first.notes[0].author,'user');assert.equal(first.notes[0].state,'unresolved');
  assert.equal(first.notes[0].evidenceQuote,evidence);assert.equal(first.verification,'unverified');
  await h.shot('reviewer-evidence-conflict.png',dialog);await click('Close',dialog);
  const request=reviewInput(state,state.changedRole);
  const second=await api('requestRoleReview',request);
  assert.equal(second.pin.version,2);assert.equal(second.pin.route.connectionId,state.lead);assert.equal(second.reportedModel,actual);
  assert.equal(second.text,critique);assert.equal((await api('requestRoleReview',request)).runId,second.runId);
  assert.equal((await wire('lead')).length,before+2);assert.equal((await h.layout()).panes.length,1);
  for(const [body,limit] of [[(await wire('reviewer'))[0].body,43],[(await wire('lead')).at(-1).body,61]]){
    const text=q(body.messages),user=lastText(body);
    for(const included of [wrong,evidence,reviewQuestion])assert.ok(user.includes(included),included);
    assert.deepEqual(JSON.parse(user),{selectedAnswer:wrong,selectedEvidence:evidence,userQuestion:reviewQuestion});
    for(const excluded of [question,privateChat,privateFact,privateSkill,privateFile,offRange,holding,'private-p22.txt'])assert.ok(!text.includes(excluded),excluded);
    assert.deepEqual(body.messages.map(m=>m.role),['system','user']);
    assert.equal(body.tools?.length??0,0);assert.ok(!('previous_response_id' in body || 'conversation' in body));
    assert.equal(body.max_tokens??body.max_completion_tokens,limit);
  }
}

async function broadcast(h,state){
  const {api,click,field,fill,ui,wait,wire}=h;
  const before=[(await wire('lead')).length,(await wire('reviewer')).length];
  await click('Broadcast');
  await fill(field('Prompt',dialog),compare);await fill(field('Selected context',dialog),evidence);
  const items='Array.from(('+dialog+').querySelectorAll(\'label input[type="checkbox"]\'))';
  await ui(items+'.length===2','two eligible explicitly selectable recipients');
  for(let index=0;index<2;index++)await h.check(items+'['+index+']',true);
  write(path.join(h.root,'wire-control.json'),{holdBroadcast:true});
  await click('Send to selected models',dialog);
  let group;
  await wait(async()=>{
    for(const pane of (await h.layout()).panes.filter(p=>p.sessionId&&p.sessionId!==state.sessionId)){
      const result=await api('getBroadcastComparison',pane.sessionId,pane.branchId);
      if(result?.recipients.length===2&&await h.js('!!('+h.button('View comparison',h.pane(pane.id))+')').catch(()=>false)){
        group=result;state.member=pane;return true;
      }
    }
    return false;
  },'available comparison while a response is pending');
  assert.ok(group.recipients.some(r=>r.state!=='completed'),'The user must open the sheet before both providers finish.');
  const member=h.pane(state.member.id);await click('View comparison',member);
  await ui('('+dialog+').innerText.includes('+q(evidence)+')','original selected evidence shown while pending');
  fs.writeFileSync(path.join(h.root,'release-broadcast'),'go');
  await ui('('+dialog+').innerText.includes("identical wording")','same open comparison updates to both completed responses');
  group=await api('getBroadcastComparison',state.member.sessionId,state.member.branchId);
  assert.equal(group.verification,'unverified');assert.equal(group.wording,'identical');
  assert.equal(group.evidence,evidence);assert.equal(group.prompt,compare);assert.deepEqual(group.notes,[]);
  const one=group.recipients.find(r=>r.route.connectionId===state.lead),two=group.recipients.find(r=>r.route.connectionId===state.reviewer);
  assert.deepEqual([one.answer,two.answer],[wrong,wrong]);assert.deepEqual([one.reportedModel,two.reportedModel],[actual,undefined]);
  assert.equal(one.answerSha256,sha(wrong));assert.notEqual(one.messageId,two.messageId);
  for(const [index,name] of ['lead','reviewer'].entries()){
    const captured=await wire(name);assert.equal(captured.length,before[index]+1);const body=captured.at(-1).body;
    assert.equal(lastText(body),compare+'\n\nSelected context:\n'+evidence);assert.equal(body.tools?.length??0,0);
    for(const marker of [privateFact,privateFile,privateSkill,privateChat,holding])assert.ok(!q(body.messages).includes(marker));
  }
  await ui('('+dialog+').innerText.includes('+q(evidence)+')&&('+dialog+').innerText.includes('+q(wrong)+')','visible conflicting selected material');
  await ui('/not reported/i.test(('+dialog+').innerText)','absent second provider identity');
  const input={sessionId:state.member.sessionId,branchId:state.member.branchId,groupDigest:group.groupDigest,clientIntentId:randomUUID(),reason:conflict,evidenceQuote:'The budget was 99.'};
  await assert.rejects(api('recordBroadcastConflict',input),/evidence|quote/i);
  await note(h,conflict);
  const current=()=>api('getBroadcastComparison',state.member.sessionId,state.member.branchId);
  await wait(async()=>(await current()).notes.length===1,'persisted user note against the selected evidence');
  const final=await current(),n=final.notes[0];
  assert.deepEqual([n.evidenceQuote,n.reason,n.author,n.state],[evidence,conflict,'user','unresolved']);assert.equal(final.verification,'unverified');
  await h.shot('same-wrong-answer-open-conflict.png',dialog);await click('Close',dialog);
  await h.send(state.member.id,followup);
  await wait(async()=>(await h.readBranch(state.member.id)).messages.some(m=>m.message.content==='Later response that must stay outside comparison.'),'later ordinary turn');
  assert.deepEqual(await current(),final,'A later response must not replace the fixed comparison member.');
  state.comparison=final;
}

async function workerFinding(h,state){
  const before=(await h.wire('lead')).length;
  const previous=await h.api('getModelRole','worker');
  await assert.rejects(h.api('requestRoleReview',reviewInput(state,previous,{role:'worker',question:taskQuestion})),/grant|permission|approv|data/i);
  assert.equal((await h.wire('lead')).length,before);
  const pin=await updateRole(h,previous,{permittedData:['user-text','source-excerpts']});
  const answer=h.pane(state.paneId)+'.querySelector(\'[data-message-id="'+state.messageId+'"]\')';
  await h.click('Review answer',answer);
  await h.choose(h.field('Assistance role',dialog),o=>o.value==='worker');
  await h.fill(h.field('Worker question',dialog),taskQuestion);await h.fill(h.field('Selected evidence',dialog),evidence);
  await h.click('Ask worker',dialog);
  await h.wait(async()=>(await getReview(h,state)).reviews.some(v=>v.pin.role==='worker'&&v.state==='completed'),'completed local-scope worker finding');
  const saved=(await getReview(h,state)).reviews.find(v=>v.pin.role==='worker');
  assert.equal(saved.pin.version,pin.version);assert.equal(saved.pin.route.connectionId,state.lead);
  assert.equal(saved.text,finding);assert.equal(saved.reportedModel,actual);assert.equal((await h.layout()).panes.length,1);
  const calls=await h.wire('lead');assert.equal(calls.length,before+1);
  const body=calls.at(-1).body;assert.deepEqual(JSON.parse(lastText(body)),{selectedEvidence:evidence,userQuestion:taskQuestion});
  for(const hidden of [question,wrong,privateChat,privateFile,privateSkill,privateFact])assert.ok(!q(body.messages).includes(hidden));
  assert.equal(body.tools?.length??0,0);
  const activity=await h.api('runActivity',state.sessionId,state.branchId);
  const receipt=activity.find(r=>r.runId===saved.runId);assert.equal(receipt.kind,'role-worker');assert.equal(receipt.rolePin.role,'worker');
  assert.equal(receipt.effects.filter(e=>e.kind==='model').length,1);
  await h.click('Close',dialog);
}

async function rolePreviews(h,state){
  const counts=async()=>Promise.all(['lead','reviewer','cloud'].map(async name=>(await h.wire(name)).length));
  const baseline=await counts(),route=state.originalRole.route;
  for(const [role,inputs] of [['primary',['user-text']],['compaction',['chat-history']],['worker',['user-text','source-excerpts']],
    ['reviewer',['model-output','source-excerpts']],['vision',['images']],['speech',['audio']]]){
    let row=await h.api('getModelRole',role);
    if(!row.route)row=await updateRole(h,row,{route,permittedData:inputs});
    const preview=await h.api('previewModelRole',role,row.version,inputs);
    assert.deepEqual(preview.route,row.route);assert.equal(preview.version,row.version);assert.equal(preview.role,role);
    await assert.rejects(h.api('previewModelRole',role,row.version,['unrecognized-data-class']));
  }
  assert.deepEqual(await counts(),baseline);
}

async function differingAnswers(h,state){
  await h.click('Broadcast');await h.fill(h.field('Prompt',dialog),different);await h.fill(h.field('Selected context',dialog),evidence);
  const choices='Array.from(('+dialog+').querySelectorAll(\'label input[type="checkbox"]\'))';
  await h.ui(choices+'.length===2','two result recipients');
  for(let i=0;i<2;i++)await h.check(choices+'['+i+']',true);
  await h.click('Send to selected models',dialog);
  let result,selectedPane;
  await h.wait(async()=>{
    const l=await h.layout();const pane=l.panes.find(p=>p.id===l.activePaneId);
    if(!pane?.sessionId)return false;
    const current=await h.api('getBroadcastComparison',pane.sessionId,pane.branchId);
    if(current?.prompt!==different||current.wording!=='different')return false;
    result=current;selectedPane=pane.id;return true;
  },'attributed difference from both saved results');
  assert.equal(result.verification,'unverified');assert.equal(result.differences.length,1);assert.equal(result.differences[0].line,2);
  const diff=result.differences[0];
  for(const [sessionId,excerpt] of [[diff.baselineSessionId,diff.baselineExcerpt],[diff.comparedSessionId,diff.comparedExcerpt]]){
    const rec=result.recipients.find(r=>r.sessionId===sessionId);
    assert.equal(excerpt,'Budget report\n'+(rec.route.connectionId===state.lead?wrong:evidence));
  }
  await h.click('View comparison',h.pane(selectedPane));
  await h.ui('('+dialog+').innerText.includes("First difference in wording · line 2")&&('+dialog+').innerText.includes("Verification open")','difference at original line with evidence visible');
  await h.click('Close',dialog);
  await h.api('selectChatPane',state.member.id);await h.api('splitChatPane',null);
}

async function failClosed(h,state){
  state.cloud=await h.connect('cloud');
  const cloud=await h.api('previewWorkRoute',state.cloud,models.cloud);
  assert.ok(cloud.destination.startsWith(cloudOrigin+'/'));assert.equal((await h.wire('cloud')).length,0);
  const pin=state.changedRole,stable=await updateRole(h,pin,{route:state.originalRole.route,fallbacks:[cloud]});
  const count=async()=>[(await h.wire('lead')).length,(await h.wire('reviewer')).length,(await h.wire('cloud')).length];
  const before=await count();
  for(const patch of [{roleVersion:pin.version},{route:{...stable.route,destination:cloud.destination}},{branchId:state.task.branchId},{messageId:state.workVersion},{tools:['read_attachment']}]){
    await assert.rejects(h.api('requestRoleReview',reviewInput(state,stable,patch)));
  }
  const reduced=await updateRole(h,stable,{limits:{...stable.limits,maxInputBytes:10}});
  await assert.rejects(h.api('requestRoleReview',reviewInput(state,reduced)),/budget|limit/i);
  const denied=await updateRole(h,reduced,{limits:stable.limits,permittedData:['user-text','model-output']});
  await assert.rejects(h.api('requestRoleReview',reviewInput(state,denied)),/data|approv/i);
  assert.deepEqual(await count(),before);
  const original=await updateRole(h,denied,{permittedData:stable.permittedData});
  write(path.join(h.root,'wire-control.json'),{failReview:true});
  const failure=await h.api('requestRoleReview',reviewInput(state,original)).then(view=>({view}),error=>({error:String(error)}));
  assert.ok(failure.error||failure.view?.state==='failed');
  const saved=await getReview(h,state);assert.ok(saved.reviews.some(view=>view.pin.version===original.version&&view.state==='failed'));
  assert.deepEqual(await count(),[before[0],before[1]+1,0],'A provider failure must not trigger a retry or implicit cloud fallback.');
  write(path.join(h.root,'wire-control.json'),{});state.counts=await count();
}

async function reopenResults(h,state){
  const counts=await Promise.all(['lead','reviewer','cloud'].map(async name=>(await h.wire(name)).length));
  assert.deepEqual(counts,state.counts);
  const review=(await getReview(h,state)).reviews.find(r=>r.runId===state.reviewId);
  assert.equal(review.pin.version,1);assert.equal(review.text,critique);assert.equal(review.notes[0].evidenceQuote,evidence);
  assert.equal(review.reportedModel,undefined);assert.equal(review.notes[0].state,'unresolved');
  const comparison=await h.api('getBroadcastComparison',state.member.sessionId,state.member.branchId);
  assert.equal(comparison.recipients.find(r=>r.route.connectionId===state.reviewer).reportedModel,undefined);
  assert.deepEqual(JSON.parse(q(comparison)),state.comparison);
  const l=await h.layout();assert.equal(l.panes.length,5);
  await h.click('View comparison',h.pane(state.member.id));
  await h.ui('('+dialog+').innerText.includes('+q(conflict)+')&&('+dialog+').innerText.includes('+q(evidence)+')','reopened unresolved evidence');
  assert.deepEqual(await Promise.all(['lead','reviewer','cloud'].map(async name=>(await h.wire(name)).length)),counts);
}

async function desktop(stage,root){
  const h=await harness(stage,root),file=path.join(root,'state.json'),state=fs.existsSync(file)?read(file):{};
  switch(stage){
    case 'single-model':await singleModel(h,state,false);break;
    case 'single-reopen':await singleModel(h,state,true);break;
    case 'assign':await settings(h,state);await selectedAnswer(h,state);break;
    case 'review':await reviewer(h,state);break;
    case 'worker':await workerFinding(h,state);break;
    case 'broadcast':await broadcast(h,state);await differingAnswers(h,state);break;
    case 'limits-and-fallback':await failClosed(h,state);await rolePreviews(h,state);break;
    case 'reopen':await reopenResults(h,state);break;
    default:throw Error('Unknown stage '+stage);
  }
  write(file,state);h.win.close();
}
async function launch(stage,root){
  const child=spawn(require('electron'),['--disable-gpu','--disable-backgrounding-occluded-windows',__filename,stage,root],{windowsHide:true,stdio:'inherit'});
  const timer=setTimeout(()=>child.kill(),90000);
  try{const code=await new Promise((resolve,reject)=>{child.once('error',reject);child.once('exit',resolve);});assert.equal(code,0,'Electron role acceptance '+stage);}
  finally{clearTimeout(timer);}
  console.log('PASS native P2.2 '+stage);
}
async function drive(){
  const root=fs.mkdtempSync(path.join(fs.realpathSync(os.tmpdir()),'browser-chat-roles-'));
  const profile=path.join(root,'profile');fs.mkdirSync(profile);
  fs.writeFileSync(path.join(root,'minutes.md'),offRange+'\n'+evidence+'\n'+privateFile+'\n');
  const providers=await Promise.all(['lead','reviewer','cloud'].map(name=>provider(name,root)));
  write(path.join(profile,'mcp.config.json'),{servers:{role_fixture:{url:providers[0].origin+'/mcp',transport:'http',enabled:true}}});
  write(path.join(root,'routes.json'),Object.fromEntries(Object.keys(names).map((name,i)=>[name,providers[i].origin])));
  let completed=false;
  try{
    const stages=['single-model','single-reopen','assign','review','worker','broadcast','limits-and-fallback','reopen'];
    for(const stage of stages)await launch(stage,root);
    assert.ok(!fs.existsSync(path.join(root,'unexpected-egress.txt')));providers.forEach(p=>assert.deepEqual(p.unexpected,[]));
    assert.ok(providers[0].connector.includes('tools/list'));assert.ok(!providers[0].connector.includes('tools/call'));
    const state=read(path.join(root,'state.json'));
    const db=new DatabaseSync(path.join(profile,'browser-chat.sqlite'),{readOnly:true});
    try{
      assert.equal(db.prepare('PRAGMA integrity_check').get().integrity_check,'ok');
      const rows=db.prepare('SELECT * FROM role_reviews WHERE session_id=? AND branch_id=? ORDER BY rowid').all(state.sessionId,state.branchId);
      assert.deepEqual(rows.map(r=>r.state),['completed','completed','completed','failed']);assert.equal(rows[0].reported_model,null);
      assert.equal(JSON.parse(rows[2].pin).role,'worker');assert.equal(rows[2].critique,finding);
      assert.equal(rows[0].answer_hash,sha(wrong));assert.equal(rows[0].evidence,evidence);assert.equal(JSON.parse(rows[0].pin).version,1);
      assert.equal(rows[1].reported_model,actual);assert.equal(db.prepare('SELECT COUNT(*) AS n FROM role_conflict_notes').get().n,2);
      assert.equal(db.prepare('SELECT COUNT(*) AS n FROM work_answer_versions WHERE task_id=?').get(state.task.id).n,2);
    }finally{db.close();}
    fs.mkdirSync(fixtureDir,{recursive:true});
    write(path.join(fixtureDir,'observed.json'),{stages,providerPosts:state.counts,connectorToolCalls:0,normalWorkPostsBeforeRestart:[1,0,0],actualLead:actual,
      firstReviewerReportedModel:null,reviewCaps:[43,61],leadAnswer:wrong,critique,evidence,conflict,verification:state.comparison.verification,
      wording:state.comparison.wording,openNote:state.comparison.notes[0],physicalIntegrity:'ok'});
    completed=true;
    console.log('P2.2 passed eight native launches, one-model Work restart, bounded critique and worker finding, physical-host serialization, wrong agreement and immutable unresolved conflict, explicit route caps, six role previews and zero cloud inference.');
  }finally{
    await Promise.all(providers.map(({server})=>{server.closeAllConnections();return new Promise(resolve=>server.close(resolve));}));
    if(completed)fs.rmSync(root,{recursive:true,force:true});else console.error('Disposable diagnostic profile retained at '+root);
  }
}
(process.versions.electron?desktop(...process.argv.slice(-2)):drive()).catch(e=>{
  console.error(e);if(process.versions.electron)require('electron').app.exit(1);else process.exitCode=1;
});
