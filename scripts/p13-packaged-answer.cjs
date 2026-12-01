'use strict';

// The installed application owns preparation, inference, Markdown persistence and citation QA.
const assert = require('node:assert/strict');
const {createHash} = require('node:crypto');
const fs = require('node:fs');
const http = require('node:http');
const os = require('node:os');
const path = require('node:path');
const {setTimeout:delay} = require('node:timers/promises');
const {AppDb} = require('../dist/store/db');
const {ConversationStore} = require('../dist/store/conversations');
const {ConnectionManager} = require('../dist/store/connection');
const {WorkStore} = require('../dist/store/work');
const {withPackagedRenderer} = require('./p05-rollback-drill.cjs');

const model = 'packaged-minutes';
const markdown = 'The committee approved 42 units [L8]. The delivery date remains open [L12].';
const minutes = ['Private out-of-range marker.', 'Attendance', 'Opening', '', 'Reports', '', 'Minutes',
  'The committee approved 42 units.', 'Discussion', '', 'Schedule', 'The delivery date remains open.'];
const digest = value => createHash('sha256').update(value).digest('hex');
const q = JSON.stringify;
async function seed(profile, origin, handoffOrigin) {
  const db = await new AppDb(path.join(profile,'browser-chat.sqlite')).open();
  try {
    db.run('INSERT INTO connections (id,name,url,protocol,models_json,created_at) VALUES (?,?,?,?,?,?)',
      ['fixture','Packaged minutes',origin+'/v1','openai',q([{id:model}]),new Date().toISOString()]);
    if(handoffOrigin)db.run('INSERT INTO connections (id,name,url,protocol,models_json,created_at) VALUES (?,?,?,?,?,?)',
      ['second','Packaged continuation',handoffOrigin+'/v1','openai',q([{id:'second-model'}]),new Date().toISOString()]);
    const route = new ConnectionManager({db}).workRoute('fixture',model);
    const work = new WorkStore(db,profile,new ConversationStore(db));
    return await work.create({clientIntentId:'create-minutes',selectionId:'accepted-minutes',
      objective:'Read the synthetic minutes.',completionCriterion:'Name the decision and unresolved issue.',
      connectionId:'fixture',modelId:model,routeGeneration:route.accountGeneration,allowLocalPreparation:true,prepareOnAttach:true},
      {name:'minutes.md',mimeType:'text/markdown',bytes:Buffer.from(minutes.join('\n'))},route);
  } finally { await db.close(); }
}

function endpoint(requests,text) {
  return http.createServer(async(req,res)=>{
    if(req.method!=='POST'||req.url!=='/v1/chat/completions'){res.writeHead(404).end();return;}
    let raw='';
    for await(const chunk of req)raw+=chunk;
    requests.push(JSON.parse(raw));
    res.writeHead(200,{'content-type':'text/event-stream'});
    res.end('data: '+q({choices:[{delta:{content:text}}]})+'\n\ndata: [DONE]\n\n');
  });
}

async function checkHandoff(launch,task,version,handoffRequests) {
  const decision='Retain the approved 42-unit budget.';
  const question='Does the selected source establish a delivery date?';
  const saved=await launch(async api=>{
    const original=await api('getWorkCheckpoint',task.id);
    assert.equal(original.packet.output.versionId,version.id);
    assert.equal(original.packet.prefix.count,2);
    const notes=await api('annotateWorkCheckpoint',{taskId:task.id,checkpointId:original.packet.id,clientIntentId:'notes',decision,openQuestion:question});
    await api('removeConnection','fixture');
    assert.equal(notes.packet.parentId,original.packet.id);
    return notes.packet.id;
  });
  let confirmation;
  const next=await launch(async api=>{
    const view=await api('getWorkCheckpoint',task.id);
    assert.equal(view.packet.id,saved);
    assert.equal(view.ready,true);
    const selection={taskId:task.id,checkpointId:saved,connectionId:'second',modelId:'second-model',question};
    const review=await api('previewWorkContinuation',selection);
    assert.equal(handoffRequests.length,0);
    confirmation={...selection,routeGeneration:review.route.accountGeneration,previewId:review.previewId,clientIntentId:'continue-minutes'};
    return api('continueWork',confirmation);
  });
  assert.equal(next.route.modelId,'second-model');
  assert.equal(next.sequence,2);
  assert.equal(next.markdown,'The delivery date is still open [L12].');
  assert.equal(handoffRequests.length,1);
  const packet=JSON.parse(handoffRequests[0].messages.find(m=>m.role==='user').content);
  assert.deepEqual(packet.userDecisions,[decision]);
  assert.equal(packet.openQuestion,question);
  assert.equal(packet.priorOutput.modelId,model);
  assert.equal(packet.recentHistory.at(-1).content,markdown);
  assert.ok(!q(handoffRequests[0]).includes(minutes[0]));
  await launch(async api=>{
    const view=await api('getWorkCheckpoint',task.id);
    assert.equal(view.packet.parentId,saved);
    assert.equal(view.packet.prefix.count,4);
    assert.equal(view.packet.output.versionId,next.id);
    assert.equal((await api('getWorkAnswerVersion',task.id,version.id)).route.modelId,model);
    assert.equal((await api('getWorkCitation',task.id,next.id,'[L12]')).lines[0].text,minutes[11]);
    assert.equal((await api('continueWork',confirmation)).id,next.id);
  });
  assert.equal(handoffRequests.length,1);
  console.log('Packaged checkpoint, confirmed notes, unavailable original model and explicit second-model continuation survived three further launches without replaying either model.');
}

async function main(executable,handoff) {
  assert.ok(executable && fs.statSync(executable).isFile(),'Supply the unpacked application executable.');
  const root=fs.realpathSync(os.tmpdir());
  const profile=fs.mkdtempSync(path.join(root,'browser-chat-packaged-answer-'));
  const requests=[];
  const server=endpoint(requests,markdown),handoffRequests=[];
  const second=handoff?endpoint(handoffRequests,'The delivery date is still open [L12].'):undefined;
  try {
    fs.writeFileSync(path.join(profile,'mcp.config.json'),'{"servers":{}}',{flag:'wx'});
    await new Promise(resolve=>server.listen(0,'127.0.0.1',resolve));
    if(second)await new Promise(resolve=>second.listen(0,'127.0.0.1',resolve));
    const task=await seed(profile,'http://127.0.0.1:'+server.address().port,second&&'http://127.0.0.1:'+second.address().port);
    const launch=callback=>withPackagedRenderer(path.resolve(executable),profile,evaluate=>
      callback((method,...args)=>evaluate('window.browserChat.'+method+'('+args.map(a=>q(a)).join(',')+')')));
    const version=await launch(async api=>{
      const deadline=Date.now()+12000;
      let prep;
      do{
        prep=await api('getWorkPreparation',task.id);
        if(prep?.state==='success')break;
        await delay(40);
      }while(Date.now()<deadline);
      assert.equal(prep?.state,'success');
      assert.equal(prep.receipt.modelCalls,0);
      const state=await api('getWorkAnswerState',task.id);
      return api('askWorkQuestion',{taskId:task.id,branchId:task.branchId,expectedRevision:state.headRevision,
        clientIntentId:'ask-minutes',revisionId:task.source.revisionId,routeGeneration:task.route.accountGeneration,
        question:'Which budget was accepted and which issue remains open?',firstLine:8,lastLine:12});
    });
    assert.equal(version.markdown,markdown);
    assert.equal(version.sha256,digest(markdown));
    assert.equal(requests.length,1);
    assert.equal(requests[0].model,model);
    assert.ok(!q(requests[0]).includes(minutes[0]));
    const payload=JSON.parse(requests[0].messages.find(m=>m.role==='user').content);
    assert.deepEqual(payload.sourceEvidence.map(item=>item.locator),['L8','L9','L10','L11','L12']);
    await launch(async api=>{
      const state=await api('getWorkAnswerState',task.id);
      assert.equal(state.totalVersions,1);
      assert.equal(state.latestVersionId,version.id);
      assert.equal(state.activity.length,1);
      assert.equal(state.activity[0].state,'completed');
      assert.deepEqual(state.activity[0].effects.map(e=>[e.operation,e.state]),[['work.answer','confirmed'],['work.saveMarkdown','confirmed']]);
      assert.equal(state.activity[0].effects[1].destination,'Local Work artifacts');
      for(const n of [8,12]){
        const opened=await api('getWorkCitation',task.id,version.id,'[L'+n+']');
        assert.equal(opened.lines[0].text,minutes[n-1]);
      }
      const checked=await api('checkWorkAnswer',task.id,version.id,'check-reopened');
      assert.equal(checked.id,version.id);
      assert.equal(checked.checks.length,2);
      assert.equal(checked.checks[0].check.status,'valid');
      assert.equal(checked.sha256,digest(markdown));
    });
    assert.equal(requests.length,1);
    console.log('Two packaged launches retained one bounded answer, both exact cited lines, the Markdown digest and its independent local QA receipt.');
    if(second)await checkHandoff(launch,task,version,handoffRequests);
    assert.equal(requests.length,1);
  } finally {
    server.closeAllConnections();
    await new Promise(resolve=>server.close(resolve));
    if(second){second.closeAllConnections();await new Promise(resolve=>second.close(resolve));}
    assert.equal(path.dirname(fs.realpathSync(profile)),root);
    fs.rmSync(profile,{recursive:true});
  }
}
main(process.argv[2],process.argv.includes('--handoff')).catch(error=>{console.error(error);process.exitCode=1;});
