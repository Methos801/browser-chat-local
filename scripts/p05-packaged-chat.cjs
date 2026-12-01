'use strict';

// Run against the unpacked product executable, using its own UI, preload and database.
const assert = require('node:assert/strict');
const fs = require('node:fs');
const http = require('node:http');
const os = require('node:os');
const path = require('node:path');
const {withPackagedRenderer} = require('./p05-rollback-drill.cjs');

async function main(executable) {
  assert.ok(executable && fs.statSync(executable).isFile(), 'Supply the built Browser Chat executable.');
  executable=path.resolve(executable);
  const root = fs.realpathSync(os.tmpdir());
  const profile = fs.mkdtempSync(path.join(root, 'browser-chat-packaged-'));
  const prompt = 'Summarize this synthetic note.';
  const answer = 'The meeting is on Tuesday.';
  const edit = 'Make this sentence shorter: The meeting will take place on Tuesday.';
  const revision = 'We meet Tuesday.';
  const requests = [];
  const server = http.createServer(async (req,res) => {
    if (req.url.endsWith('/models')) {
      res.end(JSON.stringify({data:[{id:'packaged-marker'}]}));
      return;
    }
    if (!req.url.endsWith('/chat/completions')) {res.writeHead(404).end();return;}
    let raw='';
    for await (const data of req) raw+=data;
    const body=JSON.parse(raw);
    if (!body.stream) {res.end(JSON.stringify({choices:[{message:{content:'pong'}}]}));return;}
    requests.push(body);
    res.writeHead(200,{'content-type':'text/event-stream'});
    const user=body.messages.filter(message=>message.role==='user').at(-1)?.content;
    res.end('data: '+JSON.stringify({choices:[{delta:{content:user===edit?revision:answer}}]})+'\n\ndata: [DONE]\n\n');
  });
  try {
    fs.writeFileSync(path.join(profile,'mcp.config.json'),'{"servers":{}}',{flag:'wx'});
    await new Promise(resolve=>server.listen(0,'127.0.0.1',resolve));
    const endpoint='http://127.0.0.1:'+server.address().port+'/v1';
    let session;
    await withPackagedRenderer(executable,profile,async evaluate=>{
      const state=await evaluate(`(async()=>{
        const api=window.browserChat;
        const connection=await api.connect({name:'Packaged fixture',url:${JSON.stringify(endpoint)}});
        if(connection.status!=='connected')throw Error('Packaged connection setup failed');
        const chat=await api.createConversation(connection.connection.id,'packaged-marker');
        for(const content of ${JSON.stringify([prompt,edit])}){
          const head=await api.loadBranch(chat.id);
          await api.streamChat({connectionId:connection.connection.id,modelId:'packaged-marker',conversationId:chat.id,
            turn:{branchId:head.branchId,expectedRevision:head.revision,clientSendId:crypto.randomUUID()},
            messages:[{role:'user',content}]},()=>{});
        }
        const bytes=new TextEncoder().encode('Synthetic source in the packaged profile.');
        const file=await api.uploadFile('summary.txt','text/plain',bytes.length,bytes.buffer,chat.id);
        return {id:chat.id,ui:!!document.querySelector('.app'),title:await api.listConversations(),
          history:await api.loadConversation(chat.id),file:await api.parseFile(file.name,chat.id),activity:await api.runActivity(chat.id)};
      })()`);
      session=state.id;
      assert.equal(state.ui,true);
      assert.equal(state.title[0].title,prompt);
      assert.deepEqual(state.history.map(message=>message.content),[prompt,answer,edit,revision]);
      assert.equal(state.file,'Synthetic source in the packaged profile.');
      assert.equal(state.activity.length,2);
      for(const run of state.activity){
        assert.equal(run.state,'completed');
        assert.deepEqual(run.effects.map(effect=>effect.kind),['model']);
      }
      assert.equal(requests.length,2);
    });
    await withPackagedRenderer(executable,profile,async evaluate=>{
      const result=await evaluate(`(async()=>{
        const api=window.browserChat, id=${JSON.stringify(session)};
        const view=await api.loadBranch(id);
        return {messages:view.messages.map(item=>item.message.content),file:await api.parseFile('summary.txt',id),
          recovery:await api.rollbackAvailability()};
      })()`);
      assert.deepEqual(result.messages,[prompt,answer,edit,revision]);
      assert.equal(result.file,'Synthetic source in the packaged profile.');
      assert.equal(result.recovery.available,false);
    });
    assert.equal(requests.length,2);
    console.log('Packaged Chat passed a short question, a sentence edit, scoped file recovery and two native launches with one inference per turn.');
  } finally {
    server.closeAllConnections();
    await new Promise(resolve=>server.close(resolve));
    if (fs.realpathSync(profile)===profile && path.dirname(profile)===root) fs.rmSync(profile,{recursive:true,force:true});
  }
}

main(process.argv[2]).catch(error=>{console.error(error);process.exitCode=1;});
