'use strict';
// Run after the exact development build has been packaged: node scripts/p21-packaged-panes.cjs <unpacked-exe>
const assert=require('node:assert/strict'),fs=require('node:fs'),http=require('node:http'),os=require('node:os'),path=require('node:path');
const {createHash}=require('node:crypto'),{DatabaseSync}=require('node:sqlite'),{setTimeout:delay}=require('node:timers/promises');
const asar=require('@electron/asar');
const {AppDb}=require('../dist/store/db'),{ConversationStore}=require('../dist/store/conversations');
const {withPackagedRenderer}=require('./p05-rollback-drill.cjs');
const hash=bytes=>createHash('sha256').update(bytes).digest('hex'),q=JSON.stringify;
const sourceText='Only these selected Chat file bytes belong in Work.\r\n';
const originalQuestion='A private packaged Chat question.',originalAnswer='A private packaged Chat reference answer.';
const prompt='Compare the explicitly selected passage.',context='The package fixture approved this exact text.';
const draftText=['Unsent private draft A','Unsent private draft B'],binary=[[0,22,127,128,255,0,33],[8,0,221,4]];
const dbName='browser-chat.sqlite';

function verifyArchive(executable) {
  const root=path.resolve(__dirname,'..'),archive=path.join(path.dirname(executable),'resources','app.asar');
  const compiled=fs.readdirSync(path.join(root,'dist'),{recursive:true}).filter(f=>f.endsWith('.js')).map(f=>'dist/'+f.replaceAll('\\','/')).sort();
  const archived=asar.listPackage(archive).map(f=>f.replaceAll('\\','/').replace(/^\//,'')).filter(f=>f.startsWith('dist/')&&f.endsWith('.js')).sort();
  assert.deepEqual(archived,compiled,'Packaged compiled module inventory differs from this checkout');
  for(const required of ['dist/store/chatPanes.js','dist/store/chatBranchRoutes.js','dist/store/work.js','dist/main.js','dist/preload.js'])assert.ok(compiled.includes(required));
  const files=[...compiled,'src/ui/index.html','src/ui/styles.css','src/ui/bundle.js'];
  for(const file of files) {
    const native=path.normalize(file);
    assert.ok(!asar.statFile(archive,native).unpacked,file+' must be in ASAR');
    assert.equal(hash(asar.extractFile(archive,native)),hash(fs.readFileSync(path.join(root,file))),file+' differs from this build');
  }
  console.log('Matched',files.length,'compiled JS/UI files. ASAR SHA-256',hash(fs.readFileSync(archive)));
}

async function provider(index) {
  const model='packaged-pane-'+index,reported=model+'-reported',answer='Packaged route '+index+' agrees.',calls=[],unexpected=[];
  const server=http.createServer(async(req,res)=>{
    try{
      if(req.method==='GET'&&req.url==='/v1/models')return res.writeHead(200,{'content-type':'application/json'}).end(q({data:[{id:model}]}));
      if(req.method==='GET'&&req.url==='/api/tags')return res.writeHead(404).end();
      if(req.method!=='POST'||req.url!=='/v1/chat/completions')throw Error(req.method+' '+req.url);
      let text='';for await(const chunk of req){text+=chunk;if(text.length>256*1024)throw Error('Oversized fixture request');}
      const body=JSON.parse(text);calls.push(body);
      assert.equal(body.model,model);assert.equal(body.stream,true);
      const frame={model:reported,choices:[{delta:{content:answer},finish_reason:'stop'}],usage:{prompt_tokens:31+index,completion_tokens:7+index}};
      res.writeHead(200,{'content-type':'text/event-stream'}).end('data: '+q(frame)+'\n\ndata: [DONE]\n\n');
    }catch(error){unexpected.push(String(error));if(!res.headersSent)res.writeHead(400);res.end();}
  });
  await new Promise((resolve,reject)=>{server.once('error',reject);server.listen(0,'127.0.0.1',resolve);});
  return {server,origin:'http://127.0.0.1:'+server.address().port,id:'packaged-connection-'+index,model,reported,answer,calls,unexpected};
}
async function seed(profile,providers) {
  const db=await new AppDb(path.join(profile,dbName)).open();
  try{
    for(const p of providers)db.run('INSERT INTO connections(id,name,url,protocol,models_json,created_at) VALUES(?,?,?,?,?,?)',
      [p.id,p.model,p.origin+'/v1','openai',q([{id:p.model}]),new Date().toISOString()]);
    const history=new ConversationStore(db),chat=history.create(providers[0].id,providers[0].model);
    history.replaceMessages(chat.id,[{role:'user',content:originalQuestion},{role:'assistant',content:originalAnswer}]);
    return chat.id;
  }finally{await db.close();}
}
function renderer(evaluate) {
  const api=(name,...args)=>evaluate('window.browserChat['+q(name)+']('+args.map(q).join(',')+')');
  const stream=(group,member)=>evaluate('(async()=>{const events=[];await browserChat.streamChatBroadcast('+q(group)+','+q(member)+
    ',event=>events.push(event.type));return events;})()');
  const stored=id=>evaluate('browserChat.getChatPane('+q(id)+').then(p=>({...p,attachments:p.attachments.map(a=>({name:a.name,type:a.type,bytes:Array.from(new Uint8Array(a.data))}))}))');
  return {api,stream,stored};
}
async function drafts(evaluate,panes,routes) {
  for(const [index,pane] of panes.entries()) {
    const props={paneId:pane.id,sessionId:pane.sessionId,branchId:pane.branchId,expectedRevision:pane.revision};
    await evaluate(`browserChat.saveChatPane({... ${q(props)},patch:{draft:${q(draftText[index])},route:${q(routes[index])},attachments:[
      {name:"same-name.bin",type:"application/octet-stream",data:Uint8Array.from(${q(binary[index])}).buffer}]}}).then(p=>p.id)`);
  }
}
async function checkDrafts(stored,members,routes) {
  for(const [index,member] of members.entries()) {
    const view=await stored(member.id);
    assert.equal(view.sessionId,member.sessionId);assert.equal(view.branchId,member.branchId);assert.equal(view.draft,draftText[index]);
    assert.deepEqual(view.route,routes[index]);assert.deepEqual(view.attachments,[{name:'same-name.bin',type:'application/octet-stream',bytes:binary[index]}]);
  }
}
function checkDisk(profile,proof) {
  const db=new DatabaseSync(path.join(profile,dbName),{readOnly:true});
  try{
    for(const [index,member] of proof.members.entries()) {
      const row=db.prepare('SELECT a.sha256,a.bytes FROM chat_pane_attachments a JOIN chat_panes p ON p.state_id=a.state_id WHERE p.id=?').get(member.id);
      assert.deepEqual([...row.bytes],binary[index]);assert.equal(row.sha256,hash(row.bytes));
    }
    const receipts=db.prepare('SELECT session_id,branch_id,client_send_id,claimed_at FROM chat_broadcast_recipients WHERE group_id=? ORDER BY position').all(proof.group.groupId);
    assert.equal(receipts.length,2);
    for(const [i,row] of receipts.entries()) {
      const target=proof.group.recipients[i];assert.ok(row.claimed_at);
      assert.deepEqual([row.session_id,row.branch_id,row.client_send_id],[target.sessionId,target.branchId,target.clientSendId]);
      const accepted=db.prepare('SELECT status FROM branch_runs WHERE session_id=? AND branch_id=? AND client_send_id=?').all(row.session_id,row.branch_id,row.client_send_id);
      assert.deepEqual(accepted.map(r=>r.status),['completed']);
    }
    assert.equal(db.prepare('PRAGMA foreign_key_check').get(),undefined);
  }finally{db.close();}
}

async function run(exe) {
  assert.ok(exe&&fs.statSync(exe).isFile(),'Supply the unpacked Browser Chat executable.');
  const executable=path.resolve(exe);verifyArchive(executable);
  const temp=fs.realpathSync(os.tmpdir()),profile=fs.mkdtempSync(path.join(temp,'browser-chat-packaged-p21-'));
  const providers=[];
  try{
    fs.writeFileSync(path.join(profile,'mcp.config.json'),'{"servers":{}}',{flag:'wx'});
    providers.push(await provider(0));providers.push(await provider(1));
    const session=await seed(profile,providers);
    const proof=await withPackagedRenderer(executable,profile,async evaluate=>{
      const {api,stream,stored}=renderer(evaluate);
      const routes=await Promise.all(providers.map(p=>api('previewWorkRoute',p.id,p.model)));
      routes.forEach((r,i)=>assert.equal(r.destination,providers[i].origin+'/v1/chat/completions'));
      const root=await api('loadBranch',session);
      const answerId=root.messages.find(m=>m.message.content===originalAnswer).id;
      const fork=await api('forkChatBranch',session,root.branchId,root.revision,answerId,'packaged-after');
      assert.deepEqual(fork.messages,root.messages);assert.deepEqual((await api('loadBranch',session,root.branchId)).messages,root.messages);
      const members=[];
      for(const [index,branch] of [root,fork].entries()) {
        const prior=await api('reviewChatRoute',session,branch.branchId);
        const changed=await api('setChatBranchRoute',{sessionId:session,branchId:branch.branchId,expectedRevision:branch.revision,previousGeneration:prior.accountGeneration,route:routes[index]});
        assert.deepEqual(changed,routes[index]);
        const url=providers[index].origin+'/approved-source';
        await api('setChatAccess',session,[],[url],branch.branchId);
        members.push(await api('openChatPane',session,branch.branchId));
      }
      await drafts(evaluate,members,routes);await checkDrafts(stored,members,routes);
      const upload=await evaluate(`(async()=>{const b=new TextEncoder().encode(${q(sourceText)});return browserChat.uploadFile("work-input.md","text/markdown",b.length,b.buffer,${q(session)},${q(root.branchId)});})()`);
      assert.equal(upload.name,'work-input.md');
      for(const [index,branch] of [root,fork].entries()) {
        const scope=await api('getChatAccess',session,branch.branchId);
        assert.deepEqual(scope.destinations,[providers[index].origin+'/approved-source']);
        assert.deepEqual(scope.files,index===0?[upload.name]:[]);
      }
      const origin={sessionId:session,branchId:root.branchId,revision:root.revision,headMessageId:answerId};
      await assert.rejects(api('selectChatWorkSource',{...origin,branchId:fork.branchId},upload));
      const file=path.join(profile,'scratch',upload.name),priorFile=path.join(profile,'synthetic-prior-version.md');
      assert.equal(fs.realpathSync(upload.path),fs.realpathSync(file));
      const fixed=new Date('2025-01-01T00:00:00.000Z');fs.utimesSync(file,fixed,fixed);
      const [offered]=await api('listFiles',session,root.branchId);
      const priorSelection=await api('selectChatWorkSource',origin,offered);
      fs.renameSync(file,priorFile);fs.writeFileSync(file,Buffer.alloc(offered.size,90),{flag:'wx'});fs.utimesSync(file,fixed,fixed);
      const [replaced]=await api('listFiles',session,root.branchId);
      assert.deepEqual({...offered,revision:replaced.revision},replaced);assert.notEqual(offered.revision,replaced.revision);
      await assert.rejects(api('selectChatWorkSource',origin,offered),/no longer matches|revision changed/);
      await assert.rejects(api('createWorkTask',{clientIntentId:'superseded-source',selectionId:priorSelection.selectionId,
        objective:'Review the original file.',completionCriterion:'Use original bytes.',connectionId:routes[0].connectionId,modelId:routes[0].modelId,
        routeGeneration:routes[0].accountGeneration,allowLocalPreparation:false,chatOrigin:origin}),/no longer matches|revision changed/);
      assert.deepEqual(await api('listWorkTasks'),[]);
      fs.unlinkSync(file);fs.renameSync(priorFile,file);
      const [restored]=await api('listFiles',session,root.branchId);
      const source=await api('selectChatWorkSource',origin,restored);
      const task=await api('createWorkTask',{clientIntentId:'packaged-handoff',selectionId:source.selectionId,objective:'Review the chosen source.',
        completionCriterion:'Preserve its bytes.',connectionId:routes[0].connectionId,modelId:routes[0].modelId,routeGeneration:routes[0].accountGeneration,
        allowLocalPreparation:false,chatOrigin:origin});
      assert.deepEqual(task.chatOrigin,origin);assert.equal(task.source.sha256,hash(sourceText));assert.ok(!q(task).includes(originalAnswer));
      assert.deepEqual(providers.map(p=>p.calls.length),[0,0]);
      const input={clientIntentId:'packaged-broadcast-once',prompt,context,recipients:routes},group=await api('createChatBroadcast',input);
      assert.equal(new Set(group.recipients.map(r=>r.sessionId)).size,2);assert.equal(new Set(group.recipients.map(r=>r.clientSendId)).size,2);
      for(const [index,target] of group.recipients.entries()) {
        assert.deepEqual(target.route,routes[index]);assert.ok(!target.claimed);
        assert.deepEqual((await api('loadBranch',target.sessionId,target.branchId)).messages,[]);
        const events=await stream(group.groupId,target.paneId);assert.ok(events.includes('done'),q(events));
        const after=await api('loadBranch',target.sessionId,target.branchId);
        assert.deepEqual(after.messages.map(row=>row.message.content),[prompt+'\n\nSelected context:\n'+context,providers[index].answer]);
        const scope=await api('getChatAccess',target.sessionId,target.branchId);assert.deepEqual(scope.files,[]);assert.deepEqual(scope.destinations,[]);
      }
      const replay=await api('createChatBroadcast',input);assert.equal(replay.groupId,group.groupId);
      for(const row of replay.recipients){assert.ok(row.claimed);await assert.rejects(stream(group.groupId,row.paneId),/already been dispatched/);}
      await api('selectChatPane',members[0].id);await api('splitChatPane',members[1].id);
      const layout=await api('getChatPaneLayout');assert.equal(layout.activePaneId,members[0].id);assert.equal(layout.splitPaneId,members[1].id);
      return {group,input,members:members.map(({id,sessionId,branchId})=>({id,sessionId,branchId})),routes,root,origin,taskId:task.id,layout};
    });
    checkDisk(profile,proof);
    await withPackagedRenderer(executable,profile,async evaluate=>{
      const {api,stored,stream}=renderer(evaluate);
      const layout=await api('getChatPaneLayout');
      assert.equal(layout.activePaneId,proof.layout.activePaneId);assert.equal(layout.splitPaneId,proof.layout.splitPaneId);
      await checkDrafts(stored,proof.members,proof.routes);
      const until=Date.now()+10000;
      for(;;){
        const texts=await evaluate('Array.from(document.querySelectorAll(\'textarea[aria-label="Message"]\')).filter(e=>e.getClientRects().length).map(e=>e.value)');
        if(draftText.every(text=>texts.includes(text)))break;
        assert.ok(Date.now()<until,'Both reopened visible split composers must show their own saved draft.');await delay(50);
      }
      assert.deepEqual((await api('getWorkTask',proof.taskId)).chatOrigin,proof.origin);
      for(const [i,m] of proof.members.entries()) {
        assert.deepEqual(await api('reviewChatRoute',m.sessionId,m.branchId),proof.routes[i]);
        assert.deepEqual((await api('getChatAccess',m.sessionId,m.branchId)).destinations,[providers[i].origin+'/approved-source']);
        assert.deepEqual((await api('loadBranch',m.sessionId,m.branchId)).messages,proof.root.messages);
      }
      const replay=await api('createChatBroadcast',proof.input);assert.equal(replay.groupId,proof.group.groupId);
      for(const [i,target] of replay.recipients.entries()) {
        await assert.rejects(stream(replay.groupId,target.paneId),/already been dispatched/);
        const [run]=await api('runActivity',target.sessionId,target.branchId);assert.equal(run.state,'completed');
        assert.deepEqual(run.requestedRoute,proof.routes[i]);assert.equal(run.reportedModel,providers[i].reported);
      }
    });
    checkDisk(profile,proof);
    for(const p of providers) {
      assert.deepEqual(p.unexpected,[]);assert.equal(p.calls.length,1);const [body]=p.calls;
      const [user]=body.messages.filter(m=>m.role==='user');assert.equal(user.content,prompt+'\n\nSelected context:\n'+context);
      assert.equal(body.tools?.length??0,0);
      for(const privateText of [originalQuestion,originalAnswer,sourceText,...draftText])assert.ok(!q(body).includes(privateText));
    }
    console.log('Packaged panes passed two clean launches, two restored binary drafts, branch-specific routes and file grants, an explicit Work handoff, and one real loopback POST per broadcast recipient. Replay sent zero additional POSTs.');
  }finally{
    for(const p of providers){p.server.closeAllConnections();await new Promise(resolve=>p.server.close(resolve));}
    const actual=fs.realpathSync(profile);assert.equal(path.dirname(actual),temp);assert.ok(path.basename(actual).startsWith('browser-chat-packaged-p21-'));
    fs.rmSync(actual,{recursive:true});
  }
}
module.exports={verifyArchive};
if(require.main===module)run(process.argv[2]).catch(error=>{console.error(error);process.exitCode=1;});
