'use strict';

// Synthetic normal desktop flows. Node owns the HTTP fixture, Electron owns a disposable profile.
// Chromium's intercepted file chooser supplies a physical file to the regular Attach control.
const assert=require('node:assert/strict');
const fs=require('node:fs');
const path=require('node:path');
const os=require('node:os');
const http=require('node:http');
const {spawn}=require('node:child_process');
const {createHash}=require('node:crypto');
const {DatabaseSync}=require('node:sqlite');
const {setTimeout:delay}=require('node:timers/promises');
const q=JSON.stringify,hash=text=>createHash('sha256').update(text).digest('hex');
const read=file=>JSON.parse(fs.readFileSync(file,'utf8'));
const write=(file,value)=>fs.writeFileSync(file,q(value));
const anchors=['EARLY RECORD: The committee selected amber cobalt.','MIDDLE RECORD: The approved count was thirty-seven.','LATE RECORD: The shipment goes to Quince Harbor.'];
const folderFacts={'agenda.md':'The meeting was chaired by Ibis.','nested/agenda.md':'The field budget is 26 tokens.','nested/later/action.txt':'The final delivery goes to Reed Pier.'};
const activeModel='fixture/analysis-model';
const questions={small:'Summarize this file at the current small context.',large:'Summarize the attached file using the larger context.',
  reasoning:'Fixture terminal reasoning only.',empty:'Fixture terminal empty.',length:'Fixture output limit with usable text.',
  lost:'Fixture connection stopped without terminal acknowledgement.',folder:'Summarize the chair, budget and destination across the whole selected folder.',
  slow:'The local model needs longer than 45 seconds for this analysis.',short:'Use the explicitly short deadline for this turn.'};
const partialAnswer='The provider returned this visible part of its analysis.';
const privateReason='Raw synthetic thought marker bf5013.';
function makeDocument(){
  let value='# Synthetic evaluation minutes\n';
  for(let row=1;value.length<67686;row++)value+='Record '+row+' | '+hash(String(row)).slice(0,52)+' | archived\n';
  value=value.slice(0,67686);
  for(const [i,offset] of [128,33820,67548].entries())value=value.slice(0,offset)+anchors[i]+value.slice(offset+anchors[i].length);
  assert.equal(value.length,67686);return value;
}
const documentText=makeDocument();
function measuredRanges(wire){
  // Anchor each contiguous excerpt with unique 32-character windows, then grow to its exact boundaries.
  const found=[];let consumed=0;
  for(let at=0;at+32<=documentText.length;at+=8){
    if(at<consumed)continue;
    const seed=documentText.slice(at,at+32),onWire=wire.indexOf(seed);
    if(onWire<0||documentText.indexOf(seed)!==at)continue;
    let start=at,end=at+32;
    while(start>0&&onWire-(at-start)-1>=0&&documentText[start-1]===wire[onWire-(at-start)-1])start--;
    while(end<documentText.length&&documentText[end]===wire[onWire+end-at])end++;
    found.push([start,end]);consumed=end;
  }
  return found;
}
async function serve(){
  const requests=[],unexpected=[];
  const server=http.createServer(async(req,res)=>{
    try{
      const json=value=>res.writeHead(200,{'content-type':'application/json'}).end(q(value));
      if(req.url==='/models'||req.url==='/v1/models')return json({data:[{id:activeModel,context_length:204800}]});
      if(req.url==='/api/v1/models')return json({models:[{key:activeModel,max_context_length:204800,loaded_instances:[{id:activeModel,config:{context_length:65536}}]}]});
      if(req.url==='/api/tags')return res.writeHead(404).end();
      if(req.url==='/fixture-received')return json(requests);
      if(req.method!=='POST'||req.url!=='/v1/chat/completions'){unexpected.push(req.method+' '+req.url);return res.writeHead(404).end();}
      let raw='';for await(const chunk of req)raw+=chunk;
      const body=JSON.parse(raw);assert.equal(body.model,activeModel);requests.push(body);
      const part=body.messages.filter(m=>m.role==='user').at(-1)?.content;
      const text=typeof part==='string'?part:part.filter(b=>b.type==='text').map(b=>b.text).join('\n');
      res.writeHead(200,{'content-type':'text/event-stream'});const frame=(delta,finish_reason=null)=>res.write('data: '+q({model:activeModel,choices:[{delta,finish_reason}]})+'\n\n');
      if(text.includes(questions.reasoning)){frame({reasoning_content:privateReason});frame({},'length');}
      else if(text.includes(questions.empty))frame({},'stop');
      else if(text.includes(questions.length)){frame({content:partialAnswer});frame({},'length');}
      else if(text.includes(questions.lost)){frame({content:partialAnswer});return res.end();}
      else if(text.includes(questions.folder)){
        const packet=JSON.parse(text),parts=Object.values(folderFacts).map(fact=>{
          const row=packet.sourceEvidence.find(unit=>unit.text===fact);return row?fact+' ['+row.locator+']':'Missing selected evidence.';
        });frame({content:parts.join(' ')},'stop');
      }else if(text.includes(questions.slow)||text.includes(questions.short)){
        frame({reasoning_content:privateReason});await delay(text.includes(questions.slow)?47000:3500);
        if(res.destroyed)return;
        frame({content:'The local model completed the requested analysis.'},'stop');
      }else{
        const labels=['amber cobalt','thirty-seven','Quince Harbor'];
        const extracted=labels.filter((_item,i)=>text.includes(anchors[i]));
        frame({content:'Observed records: '+extracted.join(' | ')+'.'},'stop');
      }
      res.end('data: [DONE]\n\n');
    }catch(e){unexpected.push(String(e));if(!res.headersSent)res.writeHead(500);res.end();}
  });
  await new Promise(resolve=>server.listen(0,'127.0.0.1',resolve));
  return {server,requests,unexpected,origin:'http://127.0.0.1:'+server.address().port};
}
async function browser(stage,root,packaged){
  const profile=path.join(root,'profile'),origin=read(path.join(root,'route.json')).origin,original=global.fetch;
  const counts={attach:0,chatFileChooser:0,send:0,folderButton:0,folderChooser:0,create:0,ask:0,permissionDialogs:0};
  let win,js,typeText,reload,sendProtocol,onceProtocol;
  if(packaged){
    js=packaged.evaluate;
    sendProtocol=(method,params)=>packaged.protocol.call(method,params);
    onceProtocol=method=>packaged.protocol.once(method);
    typeText=text=>sendProtocol('Input.insertText',{text});
    reload=async()=>{
      await sendProtocol('Page.enable');const ready=onceProtocol('Page.loadEventFired');
      await sendProtocol('Page.reload');await ready;
    };
  }else{
    require('./fixtures/electron-errors.cjs').installElectronErrors('document analysis '+stage);
    const {app,dialog}=require('electron');
    app.setPath('userData',profile);process.env.BROWSER_CHAT_MCP_CONFIG=path.join(profile,'mcp.config.json');
    global.fetch=(input,init)=>{
      const url=new URL(input instanceof Request?input.url:input);
      if(url.origin!==origin){fs.appendFileSync(path.join(root,'unexpected-egress'),url.origin+'\n');throw Error('Fixture refused an unrelated destination.');}
      return original(input,init);
    };
    dialog.showOpenDialog=async(...args)=>{
      assert.equal(stage,'folder');assert.ok(args.at(-1).properties.includes('openDirectory'));counts.folderChooser++;
      return {canceled:false,filePaths:[path.join(root,'case-folder')]};
    };
    dialog.showMessageBox=async()=>{counts.permissionDialogs++;throw Error('Unexpected native permission prompt in document workflow.');};
    const formed=new Promise(resolve=>app.once('browser-window-created',(_e,window)=>resolve(window)));require('../dist/main');win=await formed;
    js=code=>win.webContents.executeJavaScript(code,true);typeText=text=>win.webContents.insertText(text);
    const driver=win.webContents.debugger;
    sendProtocol=(method,params)=>{if(!driver.isAttached())driver.attach('1.3');return driver.sendCommand(method,params);};
    onceProtocol=method=>new Promise(resolve=>{
      const listener=(_e,which,params)=>{if(method===which){driver.off('message',listener);resolve(params);}};
      driver.on('message',listener);
    });
    reload=async()=>{const loaded=new Promise(resolve=>win.webContents.once('did-finish-load',resolve));win.webContents.reload();await loaded;};
  }
  const api=(name,...args)=>js('browserChat.'+name+'('+args.map(q).join(',')+')');
  async function wait(predicate,why,timeout=14000){
    const end=Date.now()+timeout;
    while(!await predicate()){
      if(Date.now()>end)throw Error('Timed out waiting for '+why+'\n'+(await js('document.body.innerText')).slice(-1350));
      await delay(35);
    }
  }
  const ui=(expr,why)=>wait(()=>js('(()=>{try{return !!('+expr+')}catch{return false}})()').catch(()=>false),why??expr);
  const button=name=>'Array.from(document.querySelectorAll("button")).find(b=>b.getClientRects().length&&!b.disabled&&[b.innerText.trim(),b.getAttribute("aria-label")].includes('+q(name)+'))';
  const click=async name=>{const node=button(name);await ui(node,name);await js('('+node+').click()');};
  const field=name=>'Array.from(document.querySelectorAll("label")).find(l=>l.getClientRects().length&&[...l.childNodes].filter(n=>n.nodeType===3).map(n=>n.textContent.trim()).join("")==='+q(name)+')?.control';
  const input=async(node,value)=>{await ui(node);await js('('+node+').focus();('+node+').select()');await typeText(value);};
  const composer='document.querySelector(\'textarea[aria-label="Message"]\')';
  const wire=async()=>(await original(origin+'/fixture-received')).json();
  const layout=()=>api('getChatPaneLayout');
  const pane=async()=>api('getChatPane',(await layout()).activePaneId);
  const history=async()=>{const p=await pane();return p.sessionId?api('loadBranch',p.sessionId,p.branchId):undefined;};
  async function attach(){
    await sendProtocol('Page.enable');await sendProtocol('DOM.enable');await sendProtocol('Page.setInterceptFileChooserDialog',{enabled:true});
    const chooser=onceProtocol('Page.fileChooserOpened');
    const visible='Array.from(document.querySelectorAll("label.attach-button")).find(l=>l.getClientRects().length&&l.control&&!l.control.disabled)';
    await ui(visible,'Chat Attach affordance');await js('('+visible+').click()');counts.attach++;
    const params=await chooser;counts.chatFileChooser++;
    await sendProtocol('DOM.setFileInputFiles',{backendNodeId:params.backendNodeId,files:[path.join(root,'report.md')]});
    await ui('document.querySelector(".attachment")?.innerText.includes("report.md")','selected .md shown in composer');
    await sendProtocol('Page.setInterceptFileChooserDialog',{enabled:false});
  }
  async function askChat(prompt){
    const before=(await wire()).length;await input(composer,prompt);await click('Send');counts.send++;
    await wait(async()=>(await wire()).length>before,'new raw model request');
    await wait(async()=>{const p=await pane();return p.sessionId&&(await api('runActivity',p.sessionId,p.branchId)).every(r=>!['queued','running','claimed'].includes(r.state));},'terminal receipt',65000);
    await ui('!document.querySelector(".activity-card")','terminal native turn');
    return (await wire())[before];
  }
  async function limits(context,tokens){
    await click('Settings & memory');
    if(!await js('!!('+field('Context tokens')+')'))await click('Advanced settings');
    await input(field('Context tokens'),String(context));await input(field('Output tokens'),String(tokens));
    await click('Save settings');
    await wait(async()=>{const s=await api('getSettings');return !s.automatic&&s.contextTokens===context&&s.maxOutputTokens===tokens;},'saved effective manual limits');
    await click('Close');
  }
  await ui('window.browserChat&&'+composer,'ordinary Chat start');
  return {api,js,win,wait,ui,click,button,field,input,origin,limits,attach,askChat,wire,pane,history,counts,reload,packaged:!!packaged};
}

const currentText=body=>{
  const content=body.messages.filter(m=>m.role==='user').at(-1).content;
  return typeof content==='string'?content:content.filter(b=>b.type==='text').map(b=>b.text).join('\n');
};
function coverage(body){
  const text=currentText(body),ranges=measuredRanges(text);
  return {ranges,coveredCharacters:ranges.reduce((n,[start,end])=>n+end-start,0),exactFull:text.includes(documentText),
    anchorCount:anchors.filter(a=>text.includes(a)).length,answerCap:body.max_tokens??body.max_completion_tokens,
    tools:(body.tools??[]).map(t=>t.function?.name??t.name),lastRangeLabel:text.slice(0,450).replace(/Record \d+[^\n]*/g,'[source line]')};
}
async function startConnection(h){
  const saved=await h.api('connect',{url:h.origin+'/v1',name:'LM Studio document fixture'});
  assert.equal(saved.status,'connected');
  await h.reload();
  await h.ui('document.querySelector(\'select[aria-label="Model"]\')?.value==='+q(activeModel),'single active model');
  return saved.connection.id;
}
async function attachments(h,state,baseline){
  state.connection=await startConnection(h);state.route=await h.api('previewWorkRoute',state.connection,activeModel);await h.limits(8192,512);
  await h.attach();const small=await h.askChat(questions.small);
  state.small=coverage(small);
  const first=await h.pane();state.firstSession=first.sessionId;
  await h.wait(async()=>(await h.history()).messages.at(-1)?.message.role==='assistant','saved ordinary attachment answer');
  state.small.answer=(await h.history()).messages.at(-1).message.content;
  if(baseline)await h.limits(65536,2048);
  else{
    await h.limits(8192,2048);
    await h.click('Conversation context');
    await h.input('document.querySelector(\'input[aria-label="Chat context tokens"]\')','65536');
    await h.click('Apply context');await h.wait(async()=>(await h.api('getSettings')).contextTokens===65536,'saved context through meter');
    await h.ui('document.querySelector(\'[aria-label="Conversation context"][role="dialog"]\')?.innerText.includes("204,800")','advertised model maximum');
    state.modelContextDetails=await h.js('document.querySelector(\'[aria-label="Conversation context"][role="dialog"]\').innerText');
    assert.match(state.modelContextDetails,/Loaded context: 65,536/);
    await h.click('Close');
    await h.ui('/65[.,]?5\\s*k|65[ ,]?536|64\\s*k/i.test(document.querySelector(".status-line")?.innerText)','updated effective context of the open chat');
  }
  await delay(350);
  state.contextBeforeSend=await h.js('document.querySelector(".status-line")?.innerText');
  await h.attach();const large=await h.askChat(questions.large);
  state.large=coverage(large);
  assert.equal((await h.pane()).sessionId,state.firstSession,'Saving settings must leave the live conversation open.');
  await h.wait(async()=>{
    const history=await h.history();return history.messages.filter(m=>m.message.role==='assistant').length===2;
  },'two final answers in original conversation');
  state.large.answer=(await h.history()).messages.at(-1).message.content;
  state.attachmentClicks={...h.counts};
  assert.deepEqual([h.counts.attach,h.counts.chatFileChooser,h.counts.send,h.counts.permissionDialogs],[2,2,2,0]);
  assert.equal((await h.wire()).length,2);
  if(baseline)return;
  assert.equal(state.small.exactFull,false);assert.equal(state.small.anchorCount,3,q(state.small));
  assert.ok(state.small.ranges.length>=3&&state.small.coveredCharacters>5000&&state.small.coveredCharacters<67686);
  assert.match(currentText(small),/partial|excerpt/i);assert.match(currentText(small),/omitt|excluded|not (?:included|sent)/i);
  assert.match(state.contextBeforeSend,/65[.,]?5\s*k|65[ ,]?536|64\s*k/i);
  assert.equal(state.large.exactFull,true,q(state.large));
  assert.deepEqual(state.large.ranges,[[0,67686]]);assert.equal(state.large.anchorCount,3);
  assert.equal(state.small.answerCap,512);assert.equal(state.large.answerCap,2048);
  for(const value of [state.small,state.large]){
    assert.deepEqual(value.tools,[]);
    assert.equal(value.answer,'Observed records: amber cobalt | thirty-seven | Quince Harbor.');
  }
}
async function terminals(h,state){
  state.terminal={};
  for(const key of ['reasoning','empty','length','lost']){
    const before=(await h.wire()).length;
    await h.askChat(questions[key]);
    const p=await h.pane(),receipt=(await h.api('runActivity',p.sessionId,p.branchId))[0];
    const history=await h.history(),at=history.messages.findIndex(m=>m.message.content===questions[key]);
    assert.ok(at>=0);const assistant=history.messages.slice(at+1).find(m=>m.message.role==='assistant')?.message;
    if(key==='reasoning'||key==='empty'){
      await h.wait(async()=>/increase|retry|try |choose|reconnect|allowance|budget/i.test((await h.pane()).status??''),'persisted actionable terminal status');
    }
    const text=await h.js('document.body.innerText'),status=(await h.pane()).status;
    assert.ok(!text.includes(privateReason));assert.equal((await h.wire()).length,before+1);
    assert.ok(!q(assistant??{}).includes(privateReason));
    if(key==='reasoning'||key==='empty'){
      assert.ok(!assistant?.content);assert.match(status,/reason|answer|response|output/i);
      assert.match(status,/increase|retry|try |choose|reconnect|allowance|budget/i);
      if(key==='reasoning')assert.match(status,/reason/i);
    }else if(key==='length'){
      assert.equal(assistant?.content,partialAnswer);assert.equal(assistant.finishReason,'length');
      assert.match(text,/Partial answer · Output limit reached/i);
    }else{
      assert.ok(!assistant?.content);
      const partial=history.partialReplies.find(r=>r.afterMessageId===history.messages[at].id);
      assert.equal(partial?.text,partialAnswer);
      assert.match(text,/partial|incomplete|truncat|interrupted/i);
      assert.ok(receipt.effects.some(e=>e.kind==='model'&&e.state==='unknown'));
      state.lostPartial=partial;state.terminalBranch={sessionId:p.sessionId,branchId:p.branchId};
    }
    state.terminal[key]={status,assistant,receiptState:receipt.state,modelEffect:receipt.effects.find(e=>e.kind==='model')?.state};
  }
}
async function workFolder(h,state,reopen){
  const count=(await h.wire()).length;
  if(reopen){
    const saved=await h.api('loadBranch',state.terminalBranch.sessionId,state.terminalBranch.branchId);
    assert.deepEqual(saved.partialReplies.find(row=>row.runId===state.lostPartial.runId),state.lostPartial);
  }
  await h.click('Work');
  if(!reopen){
    await h.input('document.querySelector("#work-objective")','Review the records in the selected case folder');
    await h.input('document.querySelector("#work-criterion")','Identify the chair, budget and destination with source links.');
    await h.click('Choose source folder');h.counts.folderButton++;
    await h.ui('document.body.innerText.includes("case-folder")','visible selected folder');
    await h.click('Create assignment');h.counts.create++;
    await h.wait(async()=>(await h.api('listWorkTasks')).length===1,'one folder assignment');
    const taskList=await h.api('listWorkTasks');state.task=(await h.api('getWorkTask',taskList[0].id));
    await h.wait(async()=>['success','partial'].includes((await h.api('getWorkPreparation',state.task.id))?.state),'automatic local folder preparation');
    assert.equal((await h.wire()).length,count);
    await h.input(h.field('Question'),questions.folder);await h.click('Ask and save Markdown');h.counts.ask++;
    await h.wait(async()=>(await h.api('getWorkAnswerState',state.task.id)).totalVersions===1,'one saved folder analysis');
    state.folderVersion=(await h.api('getWorkAnswerState',state.task.id)).latestVersionId;
  }else await h.click(state.task.objective);
  const task=await h.api('getWorkTask',state.task.id),version=await h.api('getWorkAnswerVersion',task.id,state.folderVersion);
  const manifest=task.source.folder;
  assert.deepEqual(manifest.files.map(f=>f.relativePath).sort(),Object.keys(folderFacts).sort());
  assert.ok(manifest.skipped.some(f=>f.relativePath==='ignored.bin'));
  for(const [file,fact] of Object.entries(folderFacts)){
    const match=version.markdown.match(new RegExp(fact.replace(/[.*+?^${}()|[\]\\]/g,'\\$&')+' \\[L(\\d+)\\]'));
    assert.ok(match,'The result must cite '+file+' for its observed fact.');
    const cited=await h.api('getWorkCitation',task.id,version.id,'[L'+match[1]+']');
    const line=cited.lines[0];assert.ok(line.text===fact||line.text.endsWith(' | '+fact));assert.equal(line.member.relativePath,file);
    assert.ok([1,54,108].includes(line.member.firstLine));assert.equal(line.member.firstLine,line.member.lastLine);
    const row=manifest.files.find(f=>f.relativePath===file);
    assert.ok(Number(match[1])>=row.firstLine&&Number(match[1])<=row.lastLine);
    await h.click('[L'+match[1]+']');
    await h.ui('document.querySelector(\'[aria-label="Cited source evidence"]\')?.innerText.includes('+q(file)+')','visible citation to original member '+file);
    if(!reopen)assert.equal(row.sha256,hash(fs.readFileSync(path.join(state.folderPath,...file.split('/')))));
  }
  if(!reopen){
    if(h.packaged){
      const proof=path.join(path.dirname(state.folderPath),'folder-chooser-selected');
      assert.equal(fs.readFileSync(proof,'utf8'),state.folderPath);
      h.counts.folderChooser++;
    }
    assert.equal(h.counts.folderChooser,1);assert.equal(h.counts.folderButton,1);assert.equal(h.counts.permissionDialogs,0);
    assert.equal((await h.wire()).length,count+1);
    state.folderClicks=h.counts;state.folderFiles=manifest.files.map(f=>f.relativePath);
    state.folderAnswer=version.markdown;
    const raw=currentText((await h.wire()).at(-1));assert.ok(!raw.includes('excluded binary marker'));
    const sourceEvidence=JSON.parse(raw).sourceEvidence;state.folderEvidenceLines=sourceEvidence.length;
    assert.ok(sourceEvidence.length>=324);assert.ok(sourceEvidence.some(line=>line.text===folderFacts['nested/later/action.txt']));
  }else{assert.equal((await h.wire()).length,count);assert.equal(h.counts.folderChooser,0);assert.equal(version.markdown,state.folderAnswer);}
}
async function deadline(h,state){
  const role=await h.api('getModelRole','primary');assert.equal(role.version,3);assert.equal(role.limits.timeoutMs,180000);
  await h.limits(65536,2048);
  await h.click('New tab');
  const before=(await h.wire()).length,started=Date.now();
  await h.attach();const slowWire=await h.askChat(questions.slow);
  const witnessed=coverage(slowWire);assert.equal(witnessed.exactFull,true);assert.deepEqual(witnessed.tools,[]);
  const duration=Date.now()-started;assert.ok(duration>=45000,'Provider must finish beyond the historical 45s cutoff.');
  const history=await h.history();
  assert.equal(history.messages.at(-1).message.content,'The local model completed the requested analysis.');
  const p=await h.pane(),runs=await h.api('runActivity',p.sessionId,p.branchId);
  assert.equal(runs[0].state,'completed');assert.equal(runs[0].rolePin.role,'primary');assert.equal(runs[0].rolePin.version,3);
  assert.equal(runs[0].effectiveChatTimeoutMs,0,'The historical default primary value leaves foreground Chat unrestricted.');
  const {version,...assignment}=role;
  const short=await h.api('saveModelRole',{...assignment,expectedVersion:version,limits:{...role.limits,timeoutMs:1000}});
  assert.equal(short.limits.timeoutMs,1000);
  const startShort=Date.now();
  await h.askChat(questions.short);
  const elapsed=Date.now()-startShort,newest=(await h.api('runActivity',p.sessionId,p.branchId))[0];
  assert.notEqual(newest.state,'completed');assert.ok(elapsed<3500,'Explicit 1s role deadline should preempt the synthetic 3.5s response.');
  assert.equal((await h.wire()).length,before+2);
  state.deadline={legacyElapsedMs:duration,legacyVersion:2,effectiveVersion:role.version,legacyEffectiveTimeout:runs[0].effectiveChatTimeoutMs,
    fullSourceCharacters:witnessed.coveredCharacters,shortElapsedMs:elapsed,shortVersion:short.version,
    shortEffectiveTimeout:newest.effectiveChatTimeoutMs,shortState:newest.state,shortStatus:(await h.pane()).status};
}
async function desktop(stage,root,packaged){
  const h=await browser(stage,root,packaged),file=path.join(root,'observed.json'),state=fs.existsSync(file)?read(file):{};
  if(stage==='attachments'||stage==='baseline')await attachments(h,state,stage==='baseline');
  else if(stage==='terminal')await terminals(h,state);
  else if(stage==='folder'||stage==='folder-reopen'){state.folderPath=path.join(root,'case-folder');await workFolder(h,state,stage==='folder-reopen');}
  else if(stage==='deadline')await deadline(h,state);
  else throw Error('Unknown stage '+stage);
  write(file,state);h.win?.close();
}
async function launch(stage,root,executable){
  if(executable){
    const {withPackagedRenderer}=require('./p05-rollback-drill.cjs');
    await withPackagedRenderer(executable,path.join(root,'profile'),(evaluate,protocol)=>desktop(stage,root,{evaluate,protocol}),
      stage==='folder'?{fixtureFolder:path.join(root,'case-folder')}:{});
    console.log('PASS packaged document analysis '+stage);return;
  }
  const child=spawn(require('electron'),['--disable-gpu','--disable-backgrounding-occluded-windows',__filename,stage,root],{windowsHide:true,stdio:'inherit'});
  const timer=setTimeout(()=>child.kill(),stage==='deadline'?110000:75000);
  try{const code=await new Promise((res,rej)=>{child.once('exit',res);child.once('error',rej);});assert.equal(code,0,'Document interaction stage '+stage);}
  finally{clearTimeout(timer);}
  console.log('PASS document analysis '+stage);
}
function historicalPrimary(profile,route,origin){
  // Insert the literal pre-repair version-2 role representation, after the normal app is closed.
  const db=new DatabaseSync(path.join(profile,'browser-chat.sqlite'));
  try{
    assert.ok(route.modelId===activeModel&&route.destination.startsWith(origin),'Recover the real host-issued model identity for this fixture.');
    const limits={maxInputBytes:131072,maxOutputTokens:1024,timeoutMs:45000};
    const role={role:'primary',version:2,route,fallbacks:[],permittedData:['user-text','chat-history','model-output','source-excerpts'],limits};
    // The original profile predates the dedicated foreground wait setting.
    db.prepare("UPDATE skills SET config_json=json_remove(config_json,'$.chatTimeoutMs','$.timeoutConfigured') WHERE name='settings'").run();
    db.prepare('DELETE FROM meta WHERE key=?').run('primary-timeout-default:v2');
    db.prepare('INSERT OR REPLACE INTO meta(key,value) VALUES(?,?)').run('model-role:v1:primary',q(role));
  }finally{db.close();}
}
async function drive(){
  const baseline=process.argv.includes('--baseline'),root=fs.mkdtempSync(path.join(fs.realpathSync(os.tmpdir()),'browser-chat-document-ui-'));
  const idx=process.argv.indexOf('--exe'),executable=idx>=0?path.resolve(process.argv[idx+1]):undefined;
  const profile=path.join(root,'profile'),folder=path.join(root,'case-folder');
  fs.mkdirSync(profile);write(path.join(profile,'mcp.config.json'),{servers:{}});
  fs.writeFileSync(path.join(root,'report.md'),documentText);
  for(const [file,fact] of Object.entries(folderFacts)){
    const target=path.join(folder,...file.split('/'));fs.mkdirSync(path.dirname(target),{recursive:true});
    const lines=Array.from({length:108},(_,i)=>(i===0||i===53||i===107)?fact:'Record '+(i+1)+' in '+file+' was retained.');
    fs.writeFileSync(target,lines.join('\n')+'\n');
  }
  fs.writeFileSync(path.join(folder,'ignored.bin'),Buffer.from('excluded binary marker\0'));
  const network=await serve();write(path.join(root,'route.json'),{origin:network.origin});let complete=false;
  try{
    if(baseline)await launch('baseline',root,executable);
    else{
      await launch('attachments',root,executable);await launch('terminal',root,executable);await launch('folder',root,executable);
      fs.renameSync(folder,path.join(root,'original-folder-no-longer-available'));
      await launch('folder-reopen',root,executable);
      historicalPrimary(profile,read(path.join(root,'observed.json')).route,network.origin);
      await launch('deadline',root,executable);
    }
    assert.deepEqual(network.unexpected,[]);assert.ok(!fs.existsSync(path.join(root,'unexpected-egress')));
    const state=read(path.join(root,'observed.json'));
    const records={baseline,documentCharacters:documentText.length,sha256:hash(documentText),contextBeforeSend:state.contextBeforeSend,modelContextDetails:state.modelContextDetails,
      small:state.small,large:state.large,attachmentClicks:state.attachmentClicks,folderClicks:state.folderClicks,selectedFolderMembers:state.folderFiles,
      submittedFolderEvidenceLines:state.folderEvidenceLines,savedFolderAnswer:state.folderAnswer,terminal:state.terminal,lostPartial:state.lostPartial,deadline:state.deadline,
      totalInferencePOSTs:network.requests.length,providerRoutes:1,unrelatedDestinations:0};
    const target=path.resolve(__dirname,'../artifacts/document-repair');
    fs.mkdirSync(target,{recursive:true});write(path.join(target,baseline?'baseline-observed.json':executable?'packaged-observed.json':'observed.json'),records);
    console.log(q(records));complete=true;
  }finally{
    network.server.closeAllConnections();await new Promise(resolve=>network.server.close(resolve));
    if(complete)fs.rmSync(root,{recursive:true,force:true});else console.error('Synthetic diagnostic profile retained at '+root);
  }
}
module.exports={browser};
if(require.main===module||(process.versions.electron&&process.argv.some(arg=>path.resolve(arg)===__filename)))
  (process.versions.electron?desktop(...process.argv.slice(-2)):drive()).catch(e=>{
  console.error(e);if(process.versions.electron)require('electron').app.exit(1);else process.exitCode=1;
});
