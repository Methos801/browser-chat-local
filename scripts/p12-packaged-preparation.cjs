'use strict';

const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const {createHash} = require('node:crypto');
const {setTimeout:delay} = require('node:timers/promises');
const {AppDb} = require('../dist/store/db');
const {ConversationStore} = require('../dist/store/conversations');
const {WorkStore} = require('../dist/store/work');
const {withPackagedRenderer} = require('./p05-rollback-drill.cjs');

// Exercise the installed parser worker from the app archive with an already-committed attachment.
async function run(executable) {
  assert.ok(executable && fs.statSync(executable).isFile(),'Supply the packaged application executable.');
  const root=fs.realpathSync(os.tmpdir());
  const profile=fs.mkdtempSync(path.join(root,'browser-chat-packaged-source-'));
  const file={name:'notes.md',mimeType:'text/markdown',bytes:Buffer.from('Opening\r\n\r\nBudget accepted.\r\n')};
  try {
    fs.writeFileSync(path.join(profile,'mcp.config.json'),'{"servers":{}}',{flag:'wx'});
    const db=await new AppDb(path.join(profile,'browser-chat.sqlite')).open();
    let task;
    try {
      const store=new WorkStore(db,profile,new ConversationStore(db));
      const route={connectionId:'fixture',modelId:'fixture',protocol:'openai',destination:'http://127.0.0.1:1/v1/chat/completions',
        accountGeneration:createHash('sha256').update('packaged-source-fixture').digest('hex')};
      task=await store.create({clientIntentId:'fixture-intent',selectionId:'fixture-selection',objective:'Find the recorded decision.',
        completionCriterion:'Preserve the selected source lines.',connectionId:route.connectionId,modelId:route.modelId,
        routeGeneration:route.accountGeneration,allowLocalPreparation:true,prepareOnAttach:true},file,route);
    } finally {await db.close();}
    const launch=()=>withPackagedRenderer(path.resolve(executable),profile,async evaluate=>{
      const deadline=Date.now()+15000;
      let receipt;
      do {
        receipt=await evaluate('window.browserChat.getWorkPreparation('+JSON.stringify(task.id)+')');
        if (receipt && !['running','queued'].includes(receipt.state)) break;
        await delay(80);
      } while (Date.now()<deadline);
      assert.equal(receipt?.state,'success',JSON.stringify(receipt));
      assert.deepEqual(receipt.coverage,{totalLines:3,extractedLines:2,blankLines:1,skippedLines:0});
      assert.equal(receipt.receipt.bytesRead,file.bytes.length);
      assert.equal(receipt.receipt.destination,'local');
      assert.equal(receipt.receipt.externalRequests,0);
      assert.equal(receipt.receipt.modelCalls,0);
      return receipt;
    });
    const first=await launch();
    assert.deepEqual(await launch(),first);
    console.log('Packaged parser completed one approved local attachment and reopened the same receipt. Module',first.moduleVersion,first.moduleDigest);
  } finally {
    assert.equal(path.dirname(fs.realpathSync(profile)),root);
    fs.rmSync(profile,{recursive:true});
  }
}

run(process.argv[2]).catch(error=>{console.error(error);process.exitCode=1;});
