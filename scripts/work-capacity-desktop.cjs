'use strict';

// Run against an installed or unpacked Windows build with an isolated profile.
const assert=require('node:assert/strict');
const fs=require('node:fs');
const http=require('node:http');
const os=require('node:os');
const path=require('node:path');
const {browser}=require('./document-analysis-desktop.cjs');
const {withPackagedRenderer}=require('./p05-rollback-drill.cjs');

const q=JSON.stringify;
const model='fixture/work-capacity';
const connectionName='LM Studio Work fixture';
const objective='Review the source before connecting a model';
const question='Where will the final shipment be received?';
const nextQuestion='Confirm the destination and cite the closing record.';
const stopQuestion='Hold this request so Stop can cancel it.';
const fact='The final shipment is received at Hazel Pier.';
const finalMarker='End of the complete saved answer fixture.';
const outputTokens=28672,contextTokens=50000,catalogTokens=131072,loadedTokens=49152;
const responseWaitMs=600001;

async function main(){
  const [executable,baseline]=process.argv.slice(2);
  assert.ok(executable,'Pass the packaged Browser Chat executable.');
  const temp=fs.realpathSync(os.tmpdir());
  const root=fs.mkdtempSync(path.join(temp,'browser-chat-document-ui-'));
  const folder=path.join(root,'case-folder');
  function fixtureProfile(name){
    const dir=path.join(root,name);
    fs.mkdirSync(dir);fs.writeFileSync(path.join(dir,'mcp.config.json'),q({servers:{}}));
    return dir;
  }
  const profile=fixtureProfile('profile');
  fs.mkdirSync(path.join(folder,'nested'),{recursive:true});
  const member='nested/records.md', lateLine=139;
  const records=Array.from({length:lateLine+2},(_,i)=>i+1===lateLine?fact:`Entry ${i+1}: Fixture container counts were reviewed and entered in the shipment ledger.`);
  fs.writeFileSync(path.join(folder,'records.md'),'Opening inventory under review.\n');
  fs.writeFileSync(path.join(folder,...member.split('/')),records.join('\n')+'\n');
  fs.writeFileSync(path.join(folder,'ignored.bin'),'UNSELECTED BINARY FIXTURE');
  const wire=[],unexpected=[];
  let markdown,locator,stoppedConnectionClosed=false;
  const server=http.createServer(async(req,res)=>{
    try{
      const json=value=>res.writeHead(200,{'content-type':'application/json'}).end(q(value));
      if(req.url==='/fixture-received')return json(wire);
      if(req.url==='/v1/models'||req.url==='/models')return json({data:[{id:model,context_length:catalogTokens}]});
      if(req.url==='/api/v1/models')return json({models:[{key:model,max_context_length:catalogTokens,
        loaded_instances:[{id:model,config:{context_length:loadedTokens}}]}]});
      if(req.url==='/api/tags')return res.writeHead(404).end();
      assert.equal(req.method,'POST');assert.equal(req.url,'/v1/chat/completions');
      let raw='';for await(const chunk of req)raw+=chunk;
      const body=JSON.parse(raw);wire.push(body);
      assert.equal(body.model,model);assert.deepEqual(body.tools??[],[]);
      assert.equal(body.max_tokens??body.max_completion_tokens,outputTokens);
      assert.equal(Object.hasOwn(body,'timeout'),false);
      assert.ok(!raw.includes('UNSELECTED BINARY FIXTURE'));
      const packet=JSON.parse(body.messages.find(message=>message.role==='user').content);
      const decisive=packet.sourceEvidence.find(unit=>unit.text===fact);
      assert.ok(decisive,'The late fact must reach the provider without selecting a range.');
      assert.ok(packet.sourceEvidence.length>64);
      locator='['+decisive.locator+']';
      if(packet.question===stopQuestion){
        res.once('close',()=>{stoppedConnectionClosed=true;});
        return;
      }
      let answer,finishReason;
      if(packet.question===question){
        markdown='# Shipment analysis\n\n'+fact+' '+locator+'\n\n'+Array.from({length:200},(_,i)=>
          `Fixture paragraph ${i+1} records the reviewed shipment details and preserves the full written analysis.\n`).join('')+'\n'+finalMarker;
        assert.ok(Buffer.byteLength(markdown)>16*1024);
        answer=markdown;finishReason='length';
      }else{
        assert.equal(packet.continueInstruction,nextQuestion);
        assert.equal(packet.recentHistory.at(-1).content,markdown);
        assert.equal(packet.priorOutput.finishReason,'length');
        answer=fact+' '+locator;finishReason='stop';
      }
      res.writeHead(200,{'content-type':'text/event-stream'});
      for(let at=0;at<answer.length;at+=4096)res.write('data: '+q({model,choices:[{delta:{content:answer.slice(at,at+4096)},finish_reason:null}]})+'\n\n');
      res.write('data: '+q({model,choices:[{delta:{},finish_reason:finishReason}]})+'\n\n');
      res.end('data: [DONE]\n\n');
    }catch(error){unexpected.push(error.stack);if(!res.headersSent)res.writeHead(500);res.end();}
  });
  await new Promise(resolve=>server.listen(0,'127.0.0.1',resolve));
  const origin='http://127.0.0.1:'+server.address().port;
  fs.writeFileSync(path.join(root,'route.json'),q({origin}));
  async function launch(stage,visit,options,binary=executable,profileDirectory=profile){
    await withPackagedRenderer(path.resolve(binary),profileDirectory,async(evaluate,protocol)=>{
      const exception=protocol.once('Runtime.exceptionThrown',{passive:true}).then(({exceptionDetails})=>{
        throw Error(exceptionDetails.exception?.description??exceptionDetails.text);
      });
      return Promise.race([exception,(async()=>{
        await protocol.call('Runtime.enable');
        return visit(await browser(stage,root,{evaluate,protocol}));
      })()]);
    },options);
    console.log('PASS '+stage);
  }
  let taskId,firstVersion,boundRoute,connectionId,complete=false;
  const work=async h=>{await h.click('Work');await h.click(objective);};
  async function select(h,label,value){
    const node=h.field(label);await h.ui(`(${node})&&!(${node}).disabled`,label);
    await h.js(`(()=>{const select=${node};select.value=${q(value)};if(select.value!==${q(value)})throw Error('Missing fixture choice');
      select.dispatchEvent(new Event('change',{bubbles:true}));})()`);
  }
  async function selectSource(h,unconnected=true){
    if(unconnected)assert.deepEqual(await h.api('listConnections'),[]);
    await h.click('Work');
    await h.input(h.field('Objective'),objective);
    await h.input(h.field('Completion criterion'),'Cite the original closing record.');
    await h.click('Choose source folder');
    await h.ui('document.querySelector("[aria-label=\'Folder snapshot\']")?.innerText.includes("case-folder")');
  }
  try{
    if(baseline){
      const oldProfile=fixtureProfile('baseline-profile');
      await launch('baseline-work-without-connection',async h=>{
        await selectSource(h);
        assert.equal(await h.js('!!('+h.button('Create assignment')+')'),false);
        assert.deepEqual(await h.api('listWorkTasks'),[]);
        assert.equal(wire.length,0);
      },{fixtureFolder:folder},baseline,oldProfile);
      fs.unlinkSync(path.join(root,'folder-chooser-selected'));
    }
    await launch('work-create-with-restricted-primary',async h=>{
      const saved=await h.api('connect',{name:connectionName,url:origin+'/v1'});
      assert.equal(saved.status,'connected');
      const route=await h.api('previewWorkRoute',saved.connection.id,model);
      const {version,...primary}=await h.api('getModelRole','primary');
      await h.api('saveModelRole',{...primary,expectedVersion:version,route,permittedData:['user-text']});
      await h.reload();
      await h.ui('document.querySelector(\'select[aria-label="Model"]\')?.value==='+q(model));
      await selectSource(h,false);await h.click('Create assignment');
      await h.wait(async()=>(await h.api('listWorkTasks')).length===1,'locally saved assignment with restricted model role');
      const [task]=await h.api('listWorkTasks');assert.deepEqual(task.route,route);
      await h.wait(async()=>(await h.api('getWorkPreparation',task.id))?.state==='success','local preparation with restricted model role');
      await h.input(h.field('Question'),question);await h.click('Ask and save Markdown');
      await h.ui('document.querySelector(".work-answers [role=alert]")?.innerText.includes("no approval for this data")','role still blocks sending source');
      assert.equal(wire.length,0);
    },{fixtureFolder:folder},executable,fixtureProfile('restricted-profile'));
    fs.unlinkSync(path.join(root,'folder-chooser-selected'));
    await launch('work-without-connection',async h=>{
      await selectSource(h);
      await h.click('Create assignment');
      await h.wait(async()=>(await h.api('listWorkTasks')).length===1,'saved assignment without a model');
      const [task]=await h.api('listWorkTasks');taskId=task.id;
      assert.equal(task.route,null);
      assert.equal(task.source.folder.files.length,2);
      assert.ok(task.source.folder.skipped.some(file=>file.relativePath==='ignored.bin'));
      assert.ok(!task.source.folder.overview.some(line=>line.relativePath===member&&line.sourceLine===lateLine));
      await h.wait(async()=>(await h.api('getWorkPreparation',taskId))?.state==='success','local preparation');
      const {receipt}=await h.api('getWorkPreparation',taskId);
      assert.deepEqual([receipt.modelCalls,receipt.externalRequests],[0,0]);
      assert.equal(wire.length,0);
      assert.equal(fs.readFileSync(path.join(root,'folder-chooser-selected'),'utf8'),folder);
    },{fixtureFolder:folder});
    fs.renameSync(folder,path.join(root,'original-folder'));

    await launch('work-reopen-and-bind',async h=>{
      await work(h);
      assert.equal((await h.api('getWorkTask',taskId)).route,null);
      await h.ui('document.querySelector("[aria-label=\'Source preparation\']")?.innerText.includes("Prepared")');
      const {source:{folder:{overview}}}=await h.api('getWorkTask',taskId);
      assert.equal(await h.js('('+h.field('Folder evidence')+')?.value'),'whole');
      await select(h,'Folder evidence','overview');
      assert.equal(await h.js('('+h.field('Through line')+').valueAsNumber'),overview.length);
      await h.input(h.field('Question'),question);
      assert.equal(await h.js('!!('+h.button('Ask and save Markdown')+')'),false);
      assert.equal(wire.length,0);
      await h.click('Chat');await h.click('+ add');
      await h.input(h.field('Name'),connectionName);
      await h.input(h.field('Base URL'),origin+'/v1');await h.click('Connect server');
      await h.ui('document.querySelector(\'select[aria-label="Model"]\')?.value==='+q(model),'connected synthetic model');
      [{id:connectionId}]=await h.api('listConnections');
      await h.limits(4096,512);
      await work(h);await h.click('Use model');
      await h.wait(async()=>!!(await h.api('getWorkTask',taskId)).route,'late-bound route');
      boundRoute=(await h.api('getWorkTask',taskId)).route;
      assert.equal(boundRoute.modelId,model);assert.equal(boundRoute.connectionId,connectionId);
      assert.equal(wire.length,0);
      await h.input(h.field('Question'),question);await h.click('Ask and save Markdown');
      await h.ui('document.querySelector(".work-answers [role=alert]")?.innerText.includes("Estimated input")','low-capacity rejection above the provider');
      const rejected=await h.api('getWorkAnswerState',taskId);
      assert.equal(rejected.totalVersions,0);
      // The fresh-profile migration persists Wait until stopped as an explicit zero.
      assert.equal((await h.api('getSettings')).chatTimeoutMs,0);
      assert.deepEqual([rejected.activity[0].effectiveChatTimeoutMs,rejected.activity[0].effectiveChatTimeoutSource],[0,'chat']);
      assert.equal(wire.length,0);
      await h.click('Chat');await h.limits(contextTokens,outputTokens);
      await h.click('Settings & memory');await select(h,'Chat wait time','custom');
      await h.input(h.field('Chat timeout in seconds'),String(responseWaitMs/1000));await h.click('Save chat wait time');
      await h.wait(async()=>(await h.api('getSettings')).chatTimeoutMs===responseWaitMs,'configured response wait');
      await h.click('Close');await work(h);
      await h.input(h.field('Question'),question);await h.click('Ask and save Markdown');
      await h.wait(async()=>(await h.api('getWorkAnswerState',taskId)).totalVersions===1,'saved long answer');
      firstVersion=(await h.api('getWorkAnswerState',taskId)).latestVersionId;
      await h.ui('document.querySelector("[aria-label=\'Saved Markdown answer\']")?.innerText.includes('+q(finalMarker)+')','end of long answer displayed');
      assert.equal(wire.length,1);
    });

    await launch('work-reopen-and-continue',async h=>{
      const settings=await h.api('getSettings');
      assert.deepEqual([settings.automatic,settings.contextTokens,settings.maxOutputTokens],[false,contextTokens,outputTokens]);
      assert.equal(settings.chatTimeoutMs,responseWaitMs);
      await work(h);
      assert.deepEqual((await h.api('getWorkTask',taskId)).route,boundRoute);
      const saved=await h.api('getWorkAnswerVersion',taskId,firstVersion);
      assert.equal(saved.markdown,markdown);assert.equal(saved.finishReason,'length');
      assert.deepEqual([saved.budget.configuredContextTokens,saved.budget.contextTokens,saved.budget.outputTokens,
        saved.budget.catalogContextTokens,saved.budget.loadedContextTokens],[contextTokens,loadedTokens,outputTokens,catalogTokens,loadedTokens]);
      assert.ok(saved.read.lastLine>64);assert.equal(saved.read.lastLine,saved.read.totalLines);
      const cited=await h.api('getWorkCitation',taskId,firstVersion,locator);
      assert.equal(cited.lines[0].member.relativePath,member);assert.equal(cited.lines[0].member.firstLine,lateLine);
      await h.click(locator);
      await h.ui('document.querySelector("[aria-label=\'Cited source evidence\']")?.innerText.includes('+q(member)+')','citation visible after removal of original folder');
      await h.ui('document.querySelector("[aria-label=\'Saved Markdown answer\'] [role=status]")?.innerText.includes("output limit")','visible partial-answer status after restart');
      assert.equal(wire.length,1);
      await h.click('Continue');
      await select(h,'Continuation connection',connectionId);await select(h,'Continuation model',model);
      await h.input(h.field('Next question'),nextQuestion);await h.click('Review handoff');
      await h.ui('document.querySelector("[aria-label=\'Handoff preview\']")');
      assert.equal(wire.length,1);
      await h.click('Confirm and continue');
      await h.wait(async()=>{
        const state=await h.api('getWorkAnswerState',taskId);
        return state.totalVersions===2&&state.activity.filter(run=>run.state==='completed').length===2;
      },'saved continuation and completed receipts');
      const state=await h.api('getWorkAnswerState',taskId);
      assert.equal((await h.api('getWorkAnswerVersion',taskId,state.latestVersionId)).markdown,fact+' '+locator);
      assert.equal((await h.api('getWorkAnswerVersion',taskId,firstVersion)).markdown,markdown);
      const completed=state.activity.filter(run=>run.state==='completed');
      assert.equal(completed.length,2);
      for(const run of completed)assert.deepEqual([run.effectiveChatTimeoutMs,run.effectiveChatTimeoutSource],[responseWaitMs,'chat']);
      await h.input(h.field('Question'),stopQuestion);await h.click('Ask and save Markdown');
      await h.wait(()=>wire.length===3,'provider accepted the request before Stop');
      await h.click('Stop answer');
      await h.wait(async()=>{
        const current=await h.api('getWorkAnswerState',taskId);
        return stoppedConnectionClosed&&current.totalVersions===2&&current.activity[0]?.state==='cancelled';
      },'stopped provider transport and no saved answer');
    });
    assert.deepEqual(unexpected,[]);assert.equal(wire.length,3);
    console.log(q({packagedLaunches:baseline?5:4,baselineCreateBlocked:!!baseline,restrictedPrimaryLocalOnly:true,
      modelRequests:wire.length,chosenOutputTokens:outputTokens,
      completedModelRequests:2,stoppedModelRequests:1,lowCapacityProviderRequests:0,
      configuredContextTokens:contextTokens,catalogContextTokens:catalogTokens,loadedContextTokens:loadedTokens,
      freshProfileWaitMs:0,checkedResponseWaitMs:responseWaitMs,stoppedConnectionClosed,
      sourceEvidenceLines:JSON.parse(wire[0].messages.find(message=>message.role==='user').content).sourceEvidence.length,
      citedMember:member,citedLine:lateLine,savedMarkdownBytes:Buffer.byteLength(markdown),finishReason:'length'}));
    complete=true;
  }finally{
    server.closeAllConnections();await new Promise(resolve=>server.close(resolve));
    if(!complete){console.error('Synthetic diagnostic profile retained at '+root);unexpected.forEach(problem=>console.error(problem));}
    else{
      assert.equal(path.dirname(fs.realpathSync(root)),temp);
      assert.ok(path.basename(root).startsWith('browser-chat-document-ui-'));
      fs.rmSync(root,{recursive:true,force:true});
    }
  }
}

main().catch(error=>{console.error(error);process.exitCode=1;});
