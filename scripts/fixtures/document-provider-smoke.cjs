'use strict';
const test=require('node:test');
const assert=require('node:assert/strict');
const http=require('node:http');
const {ConnectionManager}=require('../../dist/store/connection');
const {OpenAIChatAdapter}=require('../../dist/protocol/openaiChat');
const {AnthropicAdapter}=require('../../dist/protocol/anthropic');
const {lmStudioContext}=require('../../dist/protocol/lmStudioContext');

async function endpoint(t,handler){
  const server=http.createServer(handler);
  await new Promise(resolve=>server.listen(0,'127.0.0.1',resolve));
  t.after(()=>{server.closeAllConnections();return new Promise(resolve=>server.close(resolve));});
  return 'http://127.0.0.1:'+server.address().port+'/v1';
}

test('Strata declares its actual loaded context and receives a document thinking budget with room for a visible answer',async t=>{
  const requests=[];
  const url=await endpoint(t,async(req,res)=>{
    const reply=value=>res.writeHead(200,{'content-type':'application/json'}).end(JSON.stringify(value));
    if(req.url==='/api/tags')return res.writeHead(404).end();
    if(req.url==='/v1/models')return reply({data:[{id:'local',owned_by:'strata',context_length:204800,status:{value:'loaded'},limit:{output:16384}}]});
    let raw='';for await(const chunk of req)raw+=chunk;
    const body=JSON.parse(raw);requests.push(body);
    reply({usage:{prompt_tokens:3471,completion_tokens:83},choices:[{message:{content:'The closing section identifies a dependency.'},finish_reason:'stop'}]});
  });
  const mgr=new ConnectionManager({});
  const {connection}=await mgr.connect({id:'review',name:'Local model',url});
  assert.equal(connection.models[0].loadedContextWindow,204800);
  const request={connectionId:'review',modelId:'local',conversationId:'synthetic',messages:[{role:'user',content:'Review\n\nAttached example.md:\nopening, middle, closing'}],params:{max_tokens:16384}};
  const result=await mgr.streamChat(request,()=>{});
  assert.match(result.content,/closing/);
  assert.equal(requests[0].reasoning_budget_tokens,1024);
  assert.equal(requests[0].stream_options.include_usage,true);
  await mgr.streamChat({...request,messages:[{role:'user',content:'Hello'}]},()=>{});
  assert.equal(requests[1].reasoning_budget_tokens,undefined);
  await new OpenAIChatAdapter(url).chat(request,()=>{});
  assert.equal(requests[2].reasoning_budget_tokens,undefined);
});

test('LM Studio inventory reports a loaded alias, leaves ambiguous catalog entries unreported, and never submits inference',async t=>{
  const paths=[];
  const url=await endpoint(t,(req,res)=>{
    paths.push([req.method,req.url]);
    res.setHeader('Content-Type','application/json');
    res.end(JSON.stringify({models:[{key:'base',max_context_length:204800,loaded_instances:[
      {id:'small',config:{context_length:8192}},{id:'large',config:{context_length:65536}}]}]}));
  });
  const result=await lmStudioContext([{id:'small'},{id:'large'},{id:'base'}],url,'LM Studio');
  assert.deepEqual(result.map(m=>[m.contextWindow,m.loadedContextWindow]),[[204800,8192],[204800,65536],[204800,undefined]]);
  assert.deepEqual(paths,[['GET','/api/v1/models']]);
});

test('JSON output limits retain visible Chat text and discard an incomplete tool request; thinking stays private',async t=>{
  let raw;
  const url=await endpoint(t,(_req,res)=>{res.setHeader('content-type','application/json');res.end(JSON.stringify(raw));});
  const req={connectionId:'test',modelId:'test',chatRunId:'chat',messages:[{role:'user',content:'Review'}]};
  for(const [adapter,isOpen] of [[new OpenAIChatAdapter(url),true],[new AnthropicAdapter(url,''),false]]){
    raw=isOpen?{choices:[{message:{content:'Visible paragraph'},finish_reason:'length'}]}:{content:[{type:'text',text:'Visible paragraph'}],stop_reason:'max_tokens'};
    const response=await adapter.chat(req,()=>{});
    assert.equal(response.content,'Visible paragraph');assert.equal(response.finishReason,'length');
    await assert.rejects(adapter.chat({...req,chatRunId:undefined},()=>{}),/output limit/);
    raw=isOpen?{choices:[{message:{content:'',reasoning_content:'internal detail'},finish_reason:'length'}]}:{content:[{type:'thinking',thinking:'internal detail',text:'internal detail'}],stop_reason:'max_tokens'};
    const events=[];
    await assert.rejects(adapter.chat(req,e=>events.push(e)),/reasoning/);
    assert.ok(!JSON.stringify(events).includes('internal detail'));
    raw=isOpen?{choices:[{message:{tool_calls:[{id:'t',function:{name:'unused',arguments:'{'}}]},finish_reason:'length'}]}:
      {content:[{type:'tool_use',name:'unused',id:'t',input:{}}],stop_reason:'max_tokens'};
    await assert.rejects(adapter.chat(req,()=>{}),/incomplete request/);
  }
});
