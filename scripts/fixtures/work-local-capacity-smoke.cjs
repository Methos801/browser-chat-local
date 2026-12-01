const assert = require('node:assert/strict');
const {test} = require('node:test');
const {AppDb} = require('../../dist/store/db');
const {ConversationStore} = require('../../dist/store/conversations');
const {WorkStore} = require('../../dist/store/work');
const {WorkPreparationStore} = require('../../dist/store/workPreparation');
const {WorkPreparationQueue} = require('../../dist/services/workPreparationQueue');
const {WorkAnswerStore} = require('../../dist/store/workAnswer');
const {createLegacyProfile} = require('./legacy-profile.cjs');
const {setTimeout:delay} = require('node:timers/promises');

test('offline creation prepares a large file without model discovery, preserves a long line and a late fact after reopening', async t=>{
  const profile=createLegacyProfile();
  let db=await new AppDb(profile.databasePath).open();
  t.after(async()=>{try{await db.close();}finally{profile.cleanup();}});
  const calls=[];
  t.mock.method(global,'fetch',async input=>{calls.push(String(input));throw Error('Unexpected network request');});
  const text=['A'.repeat(1024*1024),...Array(2600).fill('Local note.'),'The approved number was 493.'].join('\n');
  const work=new WorkStore(db,profile.directory,new ConversationStore(db));
  const prep=new WorkPreparationStore(db,work);
  const task=await work.create({clientIntentId:'offline-long',selectionId:'local-file',objective:'Review the source',
    completionCriterion:'Preserve exact numbered lines',allowLocalPreparation:true,prepareOnAttach:true},
    {name:'report.md',mimeType:'text/markdown',bytes:Buffer.from(text)},null);
  const queue=new WorkPreparationQueue(prep,work,()=>{});
  queue.wake();
  while(queue.busy)await delay(10);
  const view=prep.get(task.id);
  assert.equal(task.route,null);
  assert.equal(view.state,'success',view.reason);
  assert.equal(view.moduleVersion,'1.2.0');
  assert.equal(view.coverage.extractedLines,2602);
  assert.equal(view.effective.extraction.maxModelCalls,0);
  assert.equal(view.receipt.externalRequests,0);
  await db.close();
  db=await new AppDb(profile.databasePath).open();
  const restored=new WorkStore(db,profile.directory,new ConversationStore(db));
  assert.equal(restored.get(task.id).route,null);
  const answer=new WorkAnswerStore(db,restored).prepared({projectId:task.projectId,taskId:task.id,sourceId:task.source.id,
    revisionId:task.source.revisionId,firstLine:1,lastLine:2602});
  assert.equal(answer.result.units[0].text.length,1024*1024);
  assert.equal(answer.result.units.at(-1).text,'The approved number was 493.');
  assert.equal(answer.resultSha256,view.receipt.resultSha256);
  assert.deepEqual(calls,[]);
});
