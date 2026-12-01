'use strict';

const assert=require('node:assert/strict');
const {createHash}=require('node:crypto');
const fs=require('node:fs'),http=require('node:http'),os=require('node:os'),path=require('node:path');
const {DatabaseSync}=require('node:sqlite');
const {setTimeout:delay}=require('node:timers/promises');
const asar=require('@electron/asar');
const {AppDb}=require('../dist/store/db');
const {ConversationStore}=require('../dist/store/conversations');
const {ConnectionManager}=require('../dist/store/connection');
const {WorkStore}=require('../dist/store/work');
const {currentPreparationModule:current}=require('../dist/services/preparationInvocation');
const {sourcePreparationModule:legacy}=require('../dist/services/sourcePreparation');
const {withPackagedRenderer}=require('./p05-rollback-drill.cjs');

const hash=bytes=>createHash('sha256').update(bytes).digest('hex');
const bytesFor=entry=>Buffer.from('Private '+entry+' source marker.\r\n\r\nDecision accepted.\r\n');
const model='packaged-proposal-fixture',databaseName='browser-chat.sqlite';
function verifyPackage(executable) {
  const archive=path.join(path.dirname(executable),'resources','app.asar');
  const root=path.join(__dirname,'..');
  const compiled=fs.readdirSync(path.join(root,'dist'),{recursive:true}).filter(file=>file.endsWith('.js'));
  const resources=[...compiled.map(file=>path.join('dist',file)),...['bundle.js','styles.css','index.html'].map(file=>path.join('src','ui',file))];
  assert.ok(resources.includes(path.join('dist','store','preparationBinding.js')));
  for(const name of resources){
    assert.ok(!asar.statFile(archive,name).unpacked,'Expected an archived component: '+name);
    assert.equal(hash(asar.extractFile(archive,name)),hash(fs.readFileSync(path.join(root,name))),'Packaged '+name);
  }
  assert.equal(legacy.digest,'790adb8e6844ee7bac9de066164d074e68f2a0d78950114dd9d3387b3f1b5548');
  console.log('Matched',resources.length,'compiled JS/UI resources. ASAR SHA-256',hash(fs.readFileSync(archive)));
}

async function seed(profile,origin){
  const db=await new AppDb(path.join(profile,databaseName)).open();
  try{
    db.run('INSERT INTO connections(id,name,url,protocol,models_json,created_at) VALUES(?,?,?,?,?,?)',
      ['fixture','Packaged proposal',origin+'/v1','openai',JSON.stringify([{id:model}]),new Date().toISOString()]);
    const route=new ConnectionManager({db}).workRoute('fixture',model);
    const work=new WorkStore(db,profile,new ConversationStore(db)),tasks={};
    for(const entry of ['event','command','model']){
      const input={clientIntentId:'create-'+entry,selectionId:'picked-'+entry,objective:'Private '+entry+' assignment.',
        completionCriterion:'Private '+entry+' completion.',connectionId:'fixture',modelId:model,routeGeneration:route.accountGeneration,
        allowLocalPreparation:true,prepareOnAttach:entry==='event'};
      // The old creation shape queues the historical event under its original pin before any packaged process starts.
      if(entry!=='event')input.preparationPolicy={preset:entry==='command'?'manual':'automatic',commandEnabled:entry==='command',
        modelEnabled:entry==='model',eventEnabled:false,suggestLocal:false,paused:false,moduleVersion:current.version,moduleDigest:current.digest};
      tasks[entry]=await work.create(input,{name:'private-'+entry+'.md',mimeType:'text/markdown',bytes:bytesFor(entry)},route);
    }
    const jobs=db.all('SELECT task_id,module_version,module_digest,state,attempt FROM work_preparation_jobs');
    assert.deepEqual(jobs,[{task_id:tasks.event.id,module_version:legacy.version,module_digest:legacy.digest,state:'queued',attempt:0}]);
    return tasks;
  }finally{await db.close();}
}

function provider(requests){
  return http.createServer(async(req,res)=>{
    const row={method:req.method,url:req.url};requests.push(row);
    if(req.method!=='POST'||req.url!=='/v1/chat/completions'){res.writeHead(404).end();return;}
    let raw='';for await(const chunk of req)raw+=chunk;
    try{
      row.body=JSON.parse(raw);
      const tool=row.body.tools?.[0]?.function,revisionId=tool?.parameters?.properties?.revisionId?.enum?.[0];
      const call={id:'packaged-call',type:'function',function:{name:'source_prepare',arguments:JSON.stringify({revisionId})}};
      res.writeHead(200,{'content-type':'application/json'}).end(JSON.stringify({choices:[{finish_reason:'tool_calls',
        message:{role:'assistant',content:null,tool_calls:[call]}}]}));
    }catch{res.writeHead(400).end();}
  });
}

async function completed(api,task,entry,pin){
  let view;
  const deadline=Date.now()+15000;
  do{
    view=await api('getWorkPreparation',task.id);
    if(view && !['queued','running'].includes(view.state))break;
    await delay(50);
  }while(Date.now()<deadline);
  assert.equal(view?.state,'success',JSON.stringify(view));assert.equal(view.attempt,1);
  assert.equal(view.moduleVersion,pin.version);assert.equal(view.moduleDigest,pin.digest);
  assert.deepEqual(view.coverage,{totalLines:3,extractedLines:2,blankLines:1,skippedLines:0});
  const receipt=view.receipt,origin=receipt.origin;
  assert.equal(receipt.bytesRead,bytesFor(entry).length);assert.equal(receipt.destination,'local');
  assert.equal(receipt.modelCalls,0);assert.equal(receipt.externalRequests,0);assert.match(receipt.resultSha256,/^[0-9a-f]{64}$/);
  assert.deepEqual(origin,view.origin);assert.equal(origin.entry,entry);assert.equal(origin.taskId,task.id);
  assert.equal(origin.projectId,task.projectId);assert.equal(origin.sourceId,task.source.id);assert.equal(origin.revisionId,task.source.revisionId);
  assert.equal(origin.moduleId,pin.id);assert.equal(origin.moduleVersion,pin.version);assert.equal(origin.moduleDigest,pin.digest);
  assert.equal(view.effective.id,origin.bindingSettingsId);assert.equal(view.effective.workerConcurrency,1);
  assert.equal(view.effective.proposal.maxModelCalls,entry==='model'?1:0);
  assert.equal(view.effective.notification,'activity');assert.equal(view.effective.resultLocation,'local-work-database');
  return view;
}

function checkDurable(profile,tasks,views){
  const db=new DatabaseSync(path.join(profile,databaseName),{readOnly:true});
  try{
    for(const table of ['work_preparation_jobs','work_preparation_attempts','work_preparation_receipts','work_prepared_results']){
      assert.equal(db.prepare('SELECT COUNT(*) AS count FROM '+table).get().count,3,table);
    }
    for(const [entry,task] of Object.entries(tasks)){
      const row=db.prepare('SELECT r.result_json,r.result_sha256 FROM work_prepared_results r JOIN work_preparation_jobs j ON j.id=r.job_id WHERE j.task_id=?').get(task.id);
      assert.equal(hash(row.result_json),views[entry].receipt.resultSha256);assert.equal(row.result_sha256,hash(row.result_json));
      const result=JSON.parse(row.result_json);assert.equal(result.moduleDigest,views[entry].moduleDigest);
      assert.equal(result.sourceSha256,hash(bytesFor(entry)));assert.equal(result.units[0].text,'Private '+entry+' source marker.');
    }
  }finally{db.close();}
}

async function main(file){
  assert.ok(file && fs.statSync(file).isFile(),'Supply the installed Browser Chat executable.');
  const executable=path.resolve(file);verifyPackage(executable);
  const root=fs.realpathSync(os.tmpdir()),profile=fs.mkdtempSync(path.join(root,'browser-chat-packaged-p15-'));
  const requests=[],server=provider(requests);
  try{
    fs.writeFileSync(path.join(profile,'mcp.config.json'),'{"servers":{}}',{flag:'wx'});
    await new Promise(resolve=>server.listen(0,'127.0.0.1',resolve));
    const base='http://127.0.0.1:'+server.address().port,tasks=await seed(profile,base);
    const launch=fn=>withPackagedRenderer(executable,profile,evaluate=>
      fn((method,...args)=>evaluate('window.browserChat.'+method+'('+args.map(arg=>JSON.stringify(arg)).join(',')+')')));
    const first=await launch(async api=>{
      const views={},pins=await api('getWorkPreparationVersions');
      assert.ok(pins.some(p=>p.moduleVersion===legacy.version&&p.moduleDigest===legacy.digest));
      assert.ok(pins.some(p=>p.moduleVersion===current.version&&p.moduleDigest===current.digest));
      views.event=await completed(api,tasks.event,'event',legacy);
      assert.equal(requests.length,0);
      for(const entry of ['command','model']){
        const task=tasks[entry],policy=await api('getWorkPreparationPolicy',task.id);
        assert.equal(policy.moduleDigest,current.digest);assert.equal(policy.granted,true);
        const intent={taskId:task.id,projectId:task.projectId,sourceId:task.source.id,revisionId:task.source.revisionId,
          expectedPolicyRevision:policy.policyRevision,moduleDigest:policy.moduleDigest,clientIntentId:'packaged-'+entry};
        if(entry==='model')intent.routeGeneration=task.route.accountGeneration;
        const admission=await api(entry==='model'?'askModelToPrepare':'prepareWorkSource',intent);
        assert.equal(admission.status,'queued',JSON.stringify(admission));
        views[entry]=await completed(api,task,entry,current);
        assert.equal(views[entry].jobId,admission.jobId);assert.equal(requests.length,entry==='model'?1:0);
      }
      const activity=await api('getWorkPreparationProposalActivity',tasks.model.id);
      assert.equal(activity.length,1);assert.equal(activity[0].state,'completed');
      assert.equal(views.model.origin.causeId,activity[0].runId);
      assert.deepEqual(activity[0].effects.map(e=>[e.operation,e.destination,e.state]),
        [['work.proposePreparation',base,'confirmed'],['work.recordPreparationRequest','Local Work preparation','confirmed']]);
      return {views,activity};
    });
    const [{body}]=requests,wire=JSON.stringify(body);
    assert.equal(body.model,model);assert.equal(body.tools.length,1);
    assert.equal(body.tools[0].function.name,'source_prepare');
    assert.deepEqual(body.tools[0].function.parameters,{type:'object',properties:{revisionId:{type:'string',enum:[tasks.model.source.revisionId]}},
      required:['revisionId'],additionalProperties:false});
    assert.deepEqual(JSON.parse(body.messages.find(m=>m.role==='user').content),{revisionId:tasks.model.source.revisionId});
    for(const [entry,task] of Object.entries(tasks))for(const secret of [task.projectId,task.id,task.source.id,task.source.name,task.source.sha256,
      task.objective,task.completionCriterion,'Private '+entry+' source marker.',...(entry==='model'?[]:[task.source.revisionId])])assert.ok(!wire.includes(secret));
    checkDurable(profile,tasks,first.views);
    await launch(async api=>{
      for(const [entry,task] of Object.entries(tasks))assert.deepEqual(await api('getWorkPreparation',task.id),first.views[entry]);
      assert.deepEqual(await api('getWorkPreparationProposalActivity',tasks.model.id),first.activity);
    });
    checkDurable(profile,tasks,first.views);assert.equal(requests.length,1);
    console.log('Packaged preparation: 3 local CPU attempts, 3 persisted results, 1 structured loopback model request. Both launches retained all 3 receipts.');
    console.log('Legacy event',legacy.digest,'Current command and model',current.digest);
  }finally{
    server.closeAllConnections();if(server.listening)await new Promise(resolve=>server.close(resolve));
    assert.equal(path.dirname(fs.realpathSync(profile)),root);fs.rmSync(profile,{recursive:true});
  }
}

main(process.argv[2]).catch(error=>{console.error(error);process.exitCode=1;});
