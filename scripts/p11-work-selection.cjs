'use strict';
const assert=require('node:assert/strict');
const {test}=require('node:test');
const fs=require('node:fs');
const path=require('node:path');
const os=require('node:os');
const {WorkSelections}=require('../dist/services/workSelection');
const {WORK_CAPTURE_MAX_BYTES}=require('../dist/workSourceLimits');
const {ConnectionManager}=require('../dist/store/connection');

function directory(t) {
  const parent=fs.realpathSync(os.tmpdir());
  const root=fs.mkdtempSync(path.join(parent,'browser-chat-work-pick-'));
  t.after(()=>{
    const actual=fs.realpathSync(root);
    assert.equal(actual,root);assert.equal(path.dirname(actual),parent);
    fs.rmSync(actual,{recursive:true});
  });
  return root;
}

test('native selection freezes exact file bytes, restricts the window and expires or retires its handle',t=>{
  const dir=directory(t), selected=path.join(dir,'minutes.md'), sibling=path.join(dir,'other.md');
  const bytes=Buffer.from([0xef,0xbb,0xbf,0x61,0x0d,0x0a,0x85,0x00]);
  fs.writeFileSync(selected,bytes);fs.writeFileSync(sibling,'private sibling');
  let now=0;
  const picks=new WorkSelections(()=>now);
  const chosen=picks.capture(11,selected);
  assert.deepEqual({...chosen,selectionId:'opaque'},{selectionId:'opaque',name:'minutes.md',size:bytes.length,mimeType:'text/markdown'});
  assert.match(chosen.selectionId,/^[a-f0-9-]{36}$/);
  fs.writeFileSync(selected,'replacement contents');
  for(const value of [selected,sibling,'minutes.md',Buffer.from('replacement contents'),{}])assert.throws(()=>picks.consume(11,value));
  assert.throws(()=>picks.consume(22,chosen.selectionId));
  assert.deepEqual(picks.consume(11,chosen.selectionId).bytes,bytes);
  assert.throws(()=>picks.consume(11,chosen.selectionId));

  const first=picks.capture(11,selected), second=picks.capture(11,sibling), other=picks.capture(22,selected);
  assert.throws(()=>picks.consume(11,first.selectionId));
  picks.retire(11);
  assert.throws(()=>picks.consume(11,second.selectionId));
  assert.equal(picks.consume(22,other.selectionId).bytes.toString(),'replacement contents');
  const expired=picks.capture(22,selected);
  now+=10*60*1000;
  assert.throws(()=>picks.consume(22,expired.selectionId));
});

test('selected source must be one bounded regular text file, including physical ancestors',t=>{
  const dir=directory(t), picks=new WorkSelections();
  const text=path.join(dir,'boundary.TXT'), large=path.join(dir,'large.md');
  fs.writeFileSync(text,Buffer.alloc(WORK_CAPTURE_MAX_BYTES,97));
  const maximum=picks.capture(1,text);assert.equal(maximum.size,WORK_CAPTURE_MAX_BYTES);
  fs.writeFileSync(large,Buffer.alloc(WORK_CAPTURE_MAX_BYTES+1));
  assert.throws(()=>picks.capture(1,large),/25 MiB/);
  // A failed replacement never drops the previously confirmed choice.
  assert.equal(picks.consume(1,maximum.selectionId).bytes.byteLength,WORK_CAPTURE_MAX_BYTES);
  assert.throws(()=>picks.capture(1,'relative.txt'));
  for(const name of ['folder.md','archive.pdf']){
    const file=path.join(dir,name);if(name.endsWith('.md'))fs.mkdirSync(file);else fs.writeFileSync(file,'unselected');
    assert.throws(()=>picks.capture(1,file));
  }
  const alias=path.join(dir,'folder-alias');
  fs.symlinkSync(dir,alias,process.platform==='win32'?'junction':'dir');
  assert.throws(()=>picks.capture(1,path.join(alias,'boundary.TXT')));
  const hardlink=path.join(dir,'hard.md');fs.linkSync(text,hardlink);
  assert.throws(()=>picks.capture(1,hardlink));
  fs.unlinkSync(hardlink);
  const hidden=path.join(dir,'.notes.md');fs.writeFileSync(hidden,'hidden note');
  assert.equal(picks.capture(1,hidden).name,'.notes.md');
  const deceptive=path.join(dir,'name\u202e.md');fs.writeFileSync(deceptive,'hidden direction');
  assert.throws(()=>picks.capture(1,deceptive));
  fs.writeFileSync(text,'');
  const blank=picks.capture(1,text);assert.equal(picks.consume(1,blank.selectionId).bytes.byteLength,0);
});

test('a file changed during the bounded read cannot become a selected revision',t=>{
  const dir=directory(t), source=path.join(dir,'changing.md');
  fs.writeFileSync(source,'initial bytes');
  const picks=new WorkSelections(), read=fs.readSync;
  t.mock.method(fs,'readSync',(...args)=>{
    const count=read(...args);
    fs.appendFileSync(source,' more bytes while reading');
    return count;
  });
  try { assert.throws(()=>picks.capture(4,source),/Re-select/); }
  finally { t.mock.restoreAll(); }
  const complete=picks.capture(4,source);
  assert.equal(picks.consume(4,complete.selectionId).bytes.toString(),'initial bytes more bytes while reading');
});

test('a native UNC choice opens just the chosen file and rejects Windows devices and alternate streams', {
  skip:process.platform!=='win32',
},t=>{
  const dir=directory(t), local=path.join(dir,'minutes.md');
  fs.writeFileSync(local,'picked from workspace');
  const share=String.raw`\\fixture.invalid\workspace`+'\\', source=path.join(share,'minutes.md');
  const lstat=fs.lstatSync, open=fs.openSync, opened=[];
  // Redirect all metadata and file access to the private local fixture. No SMB host is contacted.
  t.mock.method(fs,'lstatSync',(at,...args)=>{
    assert.ok([share,source].includes(at),'Picker inspected an unselected path: '+at);
    return lstat(at===source?local:dir,...args);
  });
  t.mock.method(fs,'openSync',(at,...args)=>{
    assert.equal(at,source);opened.push(at);return open(local,...args);
  });
  t.mock.method(fs,'readdirSync',()=>assert.fail('Picker enumerated the workspace'));
  try {
    const picks=new WorkSelections(), chosen=picks.capture(5,source);
    assert.deepEqual(opened,[source]);assert.equal(chosen.name,'minutes.md');
    assert.equal(picks.consume(5,chosen.selectionId).bytes.toString(),'picked from workspace');
    for(const device of [String.raw`\\.\pipe\hidden.md`,String.raw`\\?\C:\scope\hidden.md`,String.raw`C:\scope\chosen.txt:side.md`,String.raw`C:\scope\NUL.txt`]){
      assert.throws(()=>picks.capture(5,device),/device namespaces/);
    }
    assert.deepEqual(opened,[source]);
  } finally { t.mock.restoreAll(); }
});

test('Work approves only a current cached route and exact model, with zero discovery or inference at approval',async t=>{
  const requests=[];
  t.mock.method(global,'fetch',async url=>{
    requests.push(String(url));
    return Response.json(String(url).endsWith('/models')?{data:[{id:'selected'}]}:{});
  });
  const creds=new Map();
  const secrets={get:id=>creds.get(id),set:(id,value)=>creds.set(id,value),delete:id=>creds.delete(id)};
  const mgr=new ConnectionManager({secrets});
  const add=async(id,url,auth)=>{
    const result=await mgr.connect({id,name:id,url,auth});
    assert.equal(result.status,'connected',result.message);return result.connection.id;
  };
  const id=await add('first','https://fixture.invalid/api/tenant/v1','fixture-marker');
  const known=requests.length;
  const route=mgr.workRoute(id,'selected');
  assert.deepEqual({...route,accountGeneration:'opaque'},{connectionId:id,modelId:'selected',destination:'https://fixture.invalid/api/tenant/v1/chat/completions',protocol:'openai',accountGeneration:'opaque'});
  assert.match(route.accountGeneration,/^[a-f0-9]{64}$/);
  assert.throws(()=>mgr.workRoute(id,'other'));assert.throws(()=>mgr.workRoute(id,''));
  creds.set('model:'+id,'other-account');assert.throws(()=>mgr.workRoute(id,'selected'));
  creds.set('model:'+id,'fixture-marker');assert.deepEqual(mgr.workRoute(id,'selected'),route);
  assert.equal(requests.length,known);
  await add('other-account','https://fixture.invalid/api/tenant/v1','fixture-other');
  const another=mgr.workRoute('other-account','selected');
  assert.notEqual(another.accountGeneration,route.accountGeneration);
  await add('other-endpoint','https://fixture.invalid/other/v1','fixture-marker');
  const changed=mgr.workRoute('other-endpoint','selected');
  assert.notEqual(changed.destination,route.destination);assert.notEqual(changed.accountGeneration,route.accountGeneration);
  await add('messages','https://api.anthropic.com/v1','fixture-anthropic');
  assert.equal(mgr.workRoute('messages','selected').destination,'https://api.anthropic.com/v1/messages');
  const beforeRemoval=requests.length;
  await mgr.removeConnection(id);assert.throws(()=>mgr.workRoute(id,'selected'));
  assert.equal(requests.length,beforeRemoval);
  assert.ok(requests.every(url=>url.endsWith('/models')||url.endsWith('/api/tags')));
});
test('a saved account reclassified under a new adapter cannot retain approval for the previous inference path or model',async t=>{
  const {AppDb}=require('../dist/store/db');
  const dir=directory(t);
  const db=await new AppDb(path.join(dir,'profile.sqlite')).open();
  try {
    // Start with a recorded catalog, then emulate a future detector reclassifying the same endpoint.
    const models=JSON.stringify([{id:'model-one'},{id:'model-two'}]);
    db.run("INSERT INTO connections (id,name,url,protocol,auth,models_json,created_at) VALUES (?,?,?,?,NULL,?,?)",
      ['same','Fixture','https://example.invalid/api/v1','openai',models,new Date().toISOString()]);
    t.mock.method(global,'fetch',()=>assert.fail('Preview tried contacting the backend'));
    const old=new ConnectionManager({db});
    const first=old.workRoute('same','model-one'), second=old.workRoute('same','model-two');
    assert.notEqual(first.accountGeneration,second.accountGeneration);
    db.run("UPDATE connections SET protocol='anthropic' WHERE id='same'");
    const next=new ConnectionManager({db}).workRoute('same','model-one');
    assert.equal(next.destination,'https://example.invalid/api/v1/messages');
    assert.notEqual(first.destination,next.destination);
    assert.notEqual(first.accountGeneration,next.accountGeneration);
  } finally {await db.close();}
});
