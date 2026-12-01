const assert = require("node:assert/strict");
const {test} = require("node:test");
const {PaneWriter} = require("../../dist/chatPaneClient");

test("closing drains pending writes and suppresses the departing view's late scroll event", async () => {
  const entered=Promise.withResolvers(), finish=Promise.withResolvers();
  const saved={id:"pane",sessionId:"chat",branchId:"first",revision:1};
  const writes=[];
  const writer=new PaneWriter(saved,{async saveChatPane(request){
    writes.push(request.patch);
    return {...saved,revision:2};
  }});
  const draft=writer.patch({draft:"saved before close"});
  const close=writer.close(async()=>{entered.resolve();await finish.promise;});
  await entered.promise;
  await writer.patch({scrollTop:5});
  finish.resolve();
  await Promise.all([draft,close]);
  await writer.patch({scrollTop:0});
  assert.deepEqual(writes,[{draft:"saved before close"}]);
});

test("a delayed scroll or draft write cannot land on the next branch", async () => {
  const entered = Promise.withResolvers();
  const resume = Promise.withResolvers();
  const original = {id:"pane",sessionId:"chat",branchId:"first",revision:1};
  const writes = [];
  const bridge = {
    async bindChatPane(id,sessionId,branchId) {
      entered.resolve();
      await resume.promise;
      return {id,sessionId,branchId,revision:2};
    },
    async saveChatPane(request) {
      writes.push(request);
      return {...writer.saved,...request.patch,revision:request.expectedRevision+1};
    }
  };
  const writer = new PaneWriter(original,bridge);
  const transition = writer.bind("chat","second");
  await entered.promise;
  const late = writer.patch({scrollTop:130,draft:"first-branch draft"});
  resume.resolve();
  await Promise.all([transition,late]);
  await writer.patch({draft:"second-branch draft"});
  assert.deepEqual(writes.map(request=>[request.branchId,request.patch]),[
    ["second",{draft:"second-branch draft"}]
  ]);
});

test("a failed save retries its fields on the original branch before rebinding", async () => {
  const original = {id:"pane",sessionId:"chat",branchId:"first",revision:1};
  const log = [];
  const bridge = {
    async getChatPaneRevision(){return {...original,revision:2};},
    async saveChatPane(request) {
      log.push([request.branchId,request.expectedRevision,request.patch]);
      if(log.length===1)throw Error("Disk unavailable");
      return {...writer.saved,...request.patch,revision:request.expectedRevision+1};
    },
    async bindChatPane(id,sessionId,branchId) {
      log.push(["bind",branchId]);
      return {id,sessionId,branchId,revision:3};
    }
  };
  const writer = new PaneWriter(original,bridge);
  await assert.rejects(writer.patch({draft:"keep this"}),/Disk unavailable/);
  await writer.bind("chat","second");
  assert.deepEqual(log,[["first",1,{draft:"keep this"}],["first",2,{draft:"keep this"}],["bind","second"]]);
});

test("typing and scrolling during a save coalesce into one subsequent write", async () => {
  const entered=Promise.withResolvers(),finish=Promise.withResolvers();
  const original={id:"pane",sessionId:"chat",branchId:"first",revision:1,attachmentCount:1,attachments:[{name:"keep.bin"}]};
  const writes=[];
  const writer=new PaneWriter(original,{async saveChatPane(request){
    writes.push(request.patch);
    if(writes.length===1){entered.resolve();await finish.promise;}
    return {id:original.id,sessionId:original.sessionId,branchId:original.branchId,revision:request.expectedRevision+1};
  }});
  const first=writer.patch({draft:"a"});
  await entered.promise;
  const later=[writer.patch({draft:"ab"}),writer.patch({scrollTop:40}),writer.patch({draft:"abc"})];
  finish.resolve();
  await Promise.all([first,...later,writer.flush()]);
  assert.deepEqual(writes,[{draft:"a"},{draft:"abc",scrollTop:40}]);
  assert.strictEqual(writer.saved.attachments,original.attachments);
  assert.equal(writer.saved.attachmentCount,1);
  assert.equal(writer.saved.revision,3);
});

test("a flush also drains reads registered while a save is pending", async () => {
  const saving=Promise.withResolvers(),finishSave=Promise.withResolvers();
  const secondRead=Promise.withResolvers();
  const original={id:"pane",sessionId:"chat",branchId:"first",revision:1,attachmentCount:0};
  const writer=new PaneWriter(original,{async saveChatPane(request){
    saving.resolve();await finishSave.promise;
    return {...original,revision:request.expectedRevision+1};
  }});
  const first=writer.patch({draft:"keep both attachments"});
  await saving.promise;
  let flushed=false;
  const flush=writer.flush().then(()=>{flushed=true;});
  await Promise.resolve();
  writer.trackFileRead(secondRead.promise.then(()=>writer.patch({attachments:[{name:"second.txt"}]})));
  finishSave.resolve();
  await first;
  await new Promise(resolve=>setImmediate(resolve));
  assert.equal(flushed,false);
  secondRead.resolve();
  await flush;
  assert.equal(writer.saved.attachments[0].name,"second.txt");
});
