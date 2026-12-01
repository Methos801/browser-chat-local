'use strict';
const assert=require('node:assert/strict');
const fs=require('node:fs'),http=require('node:http'),os=require('node:os'),path=require('node:path');
const {withPackagedRenderer}=require('./p05-rollback-drill.cjs');
const {verifyArchive}=require('./p21-packaged-panes.cjs');

async function run(executable){
  verifyArchive(executable);
  const temp=fs.realpathSync(os.tmpdir()),profile=fs.mkdtempSync(path.join(temp,'browser-chat-packaged-p22-'));
  fs.writeFileSync(path.join(profile,'mcp.config.json'),'{"servers":{}}',{flag:'wx'});
  const model='packaged-single-model',calls=[],unexpected=[];
  const original='Private question about the radio order.';
  const answer='The board approved 58 radios.',evidence='Minutes, line 8. The board approved 42 radios.';
  const question='Compare the quantity with line 8.',critique='The answer says 58. The source says 42.';
  const server=http.createServer(async(req,res)=>{
    try{
      if(req.method==='GET'&&req.url==='/v1/models')return res.writeHead(200,{'content-type':'application/json'}).end(JSON.stringify({data:[{id:model}]}));
      if(req.method==='GET'&&req.url==='/api/tags')return res.writeHead(404).end();
      assert.equal(req.method,'POST');assert.equal(req.url,'/v1/chat/completions');
      let raw='';for await(const chunk of req){raw+=chunk;assert.ok(raw.length<65536);}
      const body=JSON.parse(raw);
      assert.equal(body.model,model);assert.ok(!body.tools?.length);
      const review=calls.length===1;
      calls.push(body);assert.ok(calls.length<=2);
      if(review){
        for(const text of [answer,evidence,question])assert.ok(raw.includes(text));
        assert.ok(!raw.includes(original));
      }else assert.ok(raw.includes(original));
      const frame={...(review?{}:{model:'reported-primary'}),choices:[{delta:{content:review?critique:answer},finish_reason:'stop'}],
        usage:{prompt_tokens:review?33:11,completion_tokens:review?9:6}};
      res.writeHead(200,{'content-type':'text/event-stream'}).end('data: '+JSON.stringify(frame)+'\n\ndata: [DONE]\n\n');
    }catch(err){unexpected.push(String(err));if(!res.headersSent)res.writeHead(400);res.end();}
  });
  const invoke=(evaluate)=>(method,...args)=>evaluate('browserChat['+JSON.stringify(method)+']('+args.map(v=>JSON.stringify(v)).join(',')+')');
  try{
    await new Promise((resolve,reject)=>{server.once('error',reject);server.listen(0,'127.0.0.1',resolve);});
    const origin='http://127.0.0.1:'+server.address().port+'/v1';
    const proof=await withPackagedRenderer(executable,profile,async evaluate=>{
      const api=invoke(evaluate);
      const conn=await api('connect',{name:'One packaged model',url:origin});
      assert.equal(conn.status,'connected');const id=conn.connection.id;
      const route=await api('previewWorkRoute',id,model);
      assert.equal((await api('listModelRoles')).length,6);
      const limits={maxInputBytes:8192,maxOutputTokens:144,timeoutMs:15000};
      const granted=['user-text','chat-history','model-output','source-excerpts'];
      for(const role of ['primary','reviewer']){
        const setting=await api('saveModelRole',{role,expectedVersion:0,route,fallbacks:[],permittedData:granted,limits});
        assert.equal(setting.version,1);
      }
      const {id:session}=await api('createConversation',id,model);
      const start=await api('loadBranch',session);
      const request={conversationId:session,connectionId:id,modelId:model,messages:[{role:'user',content:original}],
        turn:{branchId:start.branchId,expectedRevision:start.revision,clientSendId:'packaged-primary'}};
      await evaluate('browserChat.streamChat('+JSON.stringify(request)+',()=>{})');
      const snapshot=await api('loadBranch',session);
      const result=snapshot.messages.find(m=>m.message.content===answer);assert.ok(result);
      const input={sessionId:session,branchId:snapshot.branchId,messageId:result.id,expectedRevision:snapshot.revision,
        clientIntentId:'packaged-review',roleVersion:1,route,evidence,question};
      const view=await api('requestRoleReview',input);
      assert.equal(view.text,critique);assert.equal(view.state,'completed');assert.equal(view.reportedModel,undefined);
      await api('recordReviewConflict',{sessionId:session,branchId:snapshot.branchId,runId:view.runId,clientIntentId:'note',
        evidenceQuote:'42 radios',reason:'The selected answer reports 58.'});
      const activity=await api('runActivity',session,snapshot.branchId);
      assert.equal(activity.find(r=>r.kind==='chat').reportedModel,'reported-primary');
      const receipt=activity.find(r=>r.kind==='role-review');assert.equal(receipt.state,'completed');assert.equal(receipt.rolePin.version,1);
      assert.equal(receipt.effects.find(e=>e.kind==='model').inputTokens,33);
      return {input,run:view.runId};
    });
    await withPackagedRenderer(executable,profile,async evaluate=>{
      const api=invoke(evaluate),i=proof.input;
      const history=await api('getRoleReview',i.sessionId,i.branchId,i.messageId);
      assert.equal(history.reviews[0].runId,proof.run);assert.equal(history.reviews[0].verification,'unverified');
      assert.equal(history.reviews[0].notes[0].state,'unresolved');
      assert.equal((await api('requestRoleReview',i)).runId,proof.run);
      assert.equal((await api('getModelRole','reviewer')).version,1);
    });
    assert.deepEqual(unexpected,[]);assert.equal(calls.length,2);
    console.log('Two clean packaged launches. One primary POST, one bounded reviewer POST to the same single model, zero replay POSTs. Verified present/unknown reported IDs, usage, saved role versions and persistent unresolved conflict.');
  }finally{
    server.closeAllConnections();if(server.listening)await new Promise(resolve=>server.close(resolve));
    const actual=fs.realpathSync(profile);assert.equal(path.dirname(actual),temp);assert.ok(path.basename(actual).startsWith('browser-chat-packaged-p22-'));
    fs.rmSync(actual,{recursive:true});
  }
}
run(path.resolve(process.argv[2])).catch(err=>{console.error(err);process.exitCode=1;});
