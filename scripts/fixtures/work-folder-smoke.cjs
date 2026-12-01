'use strict';
const test=require('node:test'),assert=require('node:assert/strict'),fs=require('node:fs'),path=require('node:path');
const {createHash}=require('node:crypto');
const {createLegacyProfile}=require('./legacy-profile.cjs');
const {WorkSelections}=require('../../dist/services/workSelection');
const {AppDb}=require('../../dist/store/db');
const {ConversationStore}=require('../../dist/store/conversations');
const {WorkStore}=require('../../dist/store/work');
const {WorkPreparationStore}=require('../../dist/store/workPreparation');
const {WorkAnswerStore}=require('../../dist/store/workAnswer');
const {folderLine}=require('../../dist/workFolderTypes');
const {prepareWorkSource}=require('../../dist/services/sourcePreparation');
const {readWorkEvidence,sourceEvidencePacket,checkWorkCitations,openWorkCitation}=require('../../dist/services/workAnswer');
const {exportRollback}=require('../../dist/store/profileRollback');
const hash=x=>createHash('sha256').update(x).digest('hex');
const route={connectionId:'fixture',modelId:'synthetic',protocol:'openai',destination:'http://127.0.0.1:17862/v1/chat/completions',accountGeneration:hash('fixture only')};

test('one native folder selection prepares multiple nested real files; overview and file-level citations survive source removal, replacement, restart and export',async t=>{
  const p=createLegacyProfile(),inputs=createLegacyProfile(),target=createLegacyProfile(),db=await new AppDb(p.databasePath).open();
  t.after(async()=>{await db.close();p.cleanup();inputs.cleanup();target.cleanup();});
  const dir=path.join(inputs.directory,'selected'),inner=path.join(dir,'nested');fs.mkdirSync(inner,{recursive:true});
  const first=Buffer.from(Array.from({length:140},(_,i)=>'A'+(i+1)+' · apples in stock').join('\r\n')+'\r\n');
  const second=Buffer.from('PEARS available\r12 crates\rReceived yesterday');
  fs.writeFileSync(path.join(dir,'stock.txt'),first);fs.writeFileSync(path.join(inner,'stock.txt'),second);
  fs.writeFileSync(path.join(dir,'empty.md'),'');fs.writeFileSync(path.join(inner,'diagram.png'),'HIDDEN UNSUPPORTED');
  fs.writeFileSync(path.join(dir,'unreadable.md'),Buffer.from([255,0,1]));
  fs.writeFileSync(path.join(inputs.directory,'external.txt'),'HIDDEN LINKED');fs.linkSync(path.join(inputs.directory,'external.txt'),path.join(dir,'linked.md'));
  const picks=new WorkSelections(),pick=await picks.captureFolder(1,dir),folder=pick.folder;
  assert.equal(folder.name,'selected');assert.deepEqual(folder.files.map(f=>f.relativePath),['empty.md','nested/stock.txt','stock.txt','unreadable.md']);
  assert.deepEqual(folder.skipped.map(f=>[f.relativePath,f.reason]),[['linked.md','linked'],['nested/diagram.png','unsupported']]);
  assert.equal(new Set(folder.overview.map(line=>line.relativePath)).size,2);assert.equal(folder.overview.length,64);
  assert.ok(folder.overview.some(s=>s.relativePath==='stock.txt'&&s.sourceLine===140));
  assert.ok(!JSON.stringify(pick).includes(inputs.directory));assert.throws(()=>picks.consume(2,pick.selectionId),/again/);
  const original=picks.consume(1,pick.selectionId);assert.throws(()=>picks.consume(1,pick.selectionId),/again/);assert.ok(!original.bytes.includes('HIDDEN'));
  for(const [name,expected] of [['nested/stock.txt',second],['stock.txt',first]]){
    const f=folder.files.find(f=>f.relativePath===name);
    assert.deepEqual(original.bytes.subarray(f.byteStart,f.byteStart+f.size),expected);assert.equal(hash(expected),f.sha256);
  }
  const work=new WorkStore(db,p.directory,new ConversationStore(db)),preps=new WorkPreparationStore(db,work),answers=new WorkAnswerStore(db,work);
  const input={clientIntentId:'folder task',selectionId:pick.selectionId,objective:'Compare the produce',completionCriterion:'Use both inventories.',
    connectionId:route.connectionId,modelId:route.modelId,routeGeneration:route.accountGeneration,allowLocalPreparation:true,prepareOnAttach:true};
  const forged=structuredClone(original);forged.folder.files[1].relativePath='../escape.txt';
  await assert.rejects(work.create(input,forged,route),/member identity/);
  const task=await work.create(input,original,route);assert.deepEqual(task.source.folder,folder);assert.deepEqual(await work.replay(input),task);
  fs.writeFileSync(path.join(dir,'stock.txt'),'Entirely changed after choosing');fs.unlinkSync(path.join(inner,'stock.txt'));
  const c=await preps.next(),{projectId,taskId,sourceId,revisionId,name,mimeType,size,sha256}=c;
  const revision={projectId,taskId,sourceId,revisionId,name,mimeType,size,sha256};
  const parsed=await prepareWorkSource(revision,{signal:new AbortController().signal,allows:()=>preps.allows(c),read:()=>{
    const b=work.readSource(projectId,taskId,sourceId,revisionId);preps.noteRead(c,b.byteLength);return b;}});
  await preps.complete(c,parsed);assert.equal(preps.get(task.id).receipt.externalRequests,0);assert.equal(await preps.next(),undefined);
  const request={projectId,taskId,sourceId,revisionId,firstLine:1,lastLine:folder.overview.length};
  const evidence=await readWorkEvidence(request,{allows:r=>answers.canRead(r),read:r=>answers.prepared(r)});
  const packet=sourceEvidencePacket(evidence);assert.ok(packet.some(r=>r.text.includes('PEARS available')));assert.ok(packet.some(r=>r.text.includes('A140')));
  const a=folder.overview.find(s=>s.relativePath==='nested/stock.txt'&&s.sourceLine===1),b=folder.overview.find(s=>s.relativePath==='stock.txt'&&s.sourceLine===140);
  const draft='Check the two inventories [L'+a.line+'] and [L'+b.line+'].';
  assert.equal(checkWorkCitations(draft,evidence).status,'valid');
  const cited=openWorkCitation(evidence,'[L'+b.line+']').lines[0];
  assert.deepEqual(folderLine(work.folderAt(task.id,revisionId),cited.firstLine),{relativePath:'stock.txt',firstLine:140,lastLine:140});
  const ask=await answers.begin({taskId,branchId:task.branchId,expectedRevision:answers.state(taskId).headRevision,clientIntentId:'ask',revisionId,
    routeGeneration:route.accountGeneration,question:'Compare both inventories.',firstLine:1,lastLine:folder.overview.length});
  const version=await answers.save(ask,draft,evidence,checkWorkCitations(draft,evidence));
  await db.close();await db.open();
  assert.deepEqual(work.get(task.id).source.folder,folder);assert.equal(answers.version(taskId,version.id).markdown,draft);
  const replacement={taskId,expectedRevisionId:revisionId,selectionId:'replacement',clientIntentId:'replace',allowLocalPreparation:false,prepareOnAttach:false};
  const replaced=await work.replaceSource(replacement,{name:'new.md',bytes:Buffer.from('new revision'),mimeType:'text/markdown'});
  assert.equal(replaced.source.folder,undefined);assert.deepEqual(work.folderAt(taskId,revisionId),folder);
  assert.equal(work.folderAt('different task',revisionId),undefined);
  const bundle=await exportRollback(db,p.databasePath,path.join(p.directory,'mcp.config.json'),path.join(target.directory,'rollback'));
  const exported=JSON.parse(fs.readFileSync(path.join(bundle.directory,'work.json'))).tasks.find(row=>row.id===taskId);
  assert.deepEqual(exported.revisions.find(r=>r.revisionId===revisionId).folder,folder);
  await answers.revokePinned(taskId,version.id);assert.throws(()=>work.folderAt(taskId,revisionId),/approved local review/);
});

test('opaque folder picks cannot traverse linked directories; file, byte, depth and entry boundaries are visible',async t=>{
  const p=createLegacyProfile();t.after(p.cleanup);const dir=path.join(p.directory,'tree'),outside=path.join(p.directory,'outside');
  fs.mkdirSync(dir);fs.mkdirSync(outside);fs.writeFileSync(path.join(outside,'outside.md'),'UNSHARED');
  fs.symlinkSync(outside,path.join(dir,'junction'),process.platform==='win32'?'junction':'dir');
  fs.writeFileSync(path.join(dir,'a-large.md'),Buffer.alloc(25*1024*1024+1,65));
  for(let i=0;i<257;i++)fs.writeFileSync(path.join(dir,'doc-'+String(i).padStart(2,'0')+'.txt'),'file-'+i);
  const deep=path.join(dir,...Array(17).fill('sub'));fs.mkdirSync(deep,{recursive:true});fs.writeFileSync(path.join(deep,'too-deep.txt'),'UNSHARED');
  const choices=new WorkSelections();
  await assert.rejects(choices.captureFolder(1,path.join(dir,'junction')),/physical directory/);
  await assert.rejects(choices.captureFolder(1,dir,()=>false),/no longer active/);
  const selected=await choices.captureFolder(1,dir),source=choices.consume(1,selected.selectionId);
  assert.equal(selected.folder.files.length,256);assert.equal(selected.folder.overview.length,64);
  assert.deepEqual(new Set(selected.folder.skipped.map(s=>s.reason)),new Set(['linked','bytes','files','depth']));
  assert.ok(!source.bytes.includes('UNSHARED'));
  const many=path.join(p.directory,'many');fs.mkdirSync(many);
  for(let i=0;i<4097;i++)fs.writeFileSync(path.join(many,i+'.txt'),'');
  const partial=await choices.captureFolder(1,many);
  assert.equal(partial.folder.files.length,256);assert.ok(partial.folder.skipped.some(s=>s.relativePath==='.'&&s.reason==='entries'));
  choices.retire(1);
});

test('ordinary project dependencies are named exclusions and an oversized sibling cannot swallow other branches of the selected folder',async t=>{
  const p=createLegacyProfile();t.after(p.cleanup);
  const root=path.join(p.directory,'project'),dirs=['.git','node_modules','a-bulk','z-work'];
  for(const name of dirs)fs.mkdirSync(path.join(root,name),{recursive:true});
  fs.writeFileSync(path.join(root,'node_modules','readme.md'),'explicit dependency');
  fs.writeFileSync(path.join(root,'.git','private.md'),'VCS private bytes');
  fs.writeFileSync(path.join(root,'root.md'),'root document');
  fs.writeFileSync(path.join(root,'z-work','late.md'),'submitted report');
  for(let i=0;i<4100;i++)fs.writeFileSync(path.join(root,'a-bulk',i+'.bin'),'');
  const picks=new WorkSelections(),selection=await picks.captureFolder(10,root),bytes=picks.consume(10,selection.selectionId).bytes;
  assert.deepEqual(selection.folder.files.map(file=>file.relativePath),['root.md','z-work/late.md']);
  assert.deepEqual(selection.folder.skipped.filter(s=>s.reason==='project-metadata').map(s=>s.relativePath),['.git','node_modules']);
  assert.ok(selection.folder.skipped.some(s=>s.relativePath==='a-bulk'&&s.reason==='entries'));
  assert.ok(!bytes.includes('VCS private')&&!bytes.includes('explicit dependency'));assert.ok(bytes.includes('submitted report'));
  const explicit=await picks.captureFolder(10,path.join(root,'node_modules'));assert.ok(picks.consume(10,explicit.selectionId).bytes.includes('explicit dependency'));
});


test('format-1 historical framing is reconstructed byte for byte',async t=>{
  const p=createLegacyProfile();t.after(p.cleanup);
  const root=path.join(p.directory,'legacy');fs.mkdirSync(root);fs.writeFileSync(path.join(root,'a.md'),'hello\n');
  const picks=new WorkSelections(),selected=await picks.captureFolder(1,root),source=picks.consume(1,selected.selectionId);
  const inventory=hash(JSON.stringify(['legacy',[['a.md',hash(Buffer.from('hello\n'))]],[]]));
  const oldBytes=Buffer.from('a.md \u00b7 line 1 | hello\nFolder snapshot '+inventory+'\nFile: a.md\nhello\n');
  assert.deepEqual(source.bytes,oldBytes);
  // Re-selection validates this snapshot by reconstructing its original framing.
  const again=picks.captureSource(1,{...source,bytes:oldBytes});picks.consume(1,again.selectionId);
});


test('large dense lines retain deterministic endpoints without storing per-line offsets',async t=>{
  const p=createLegacyProfile();t.after(p.cleanup);const root=path.join(p.directory,'dense');fs.mkdirSync(root);
  const lines=(25*1024*1024-32768)/2,bytes=Buffer.alloc(lines*2);
  for(let i=0;i<bytes.length;i+=2){bytes[i]=120;bytes[i+1]=10;}
  fs.writeFileSync(path.join(root,'dense.txt'),bytes);
  const picks=new WorkSelections(),selection=await picks.captureFolder(1,root),source=picks.consume(1,selection.selectionId);
  assert.equal(selection.folder.overview.length,64);
  assert.equal(selection.folder.overview[0].sourceLine,1);assert.equal(selection.folder.overview[1].sourceLine,lines);
  assert.deepEqual(source.bytes.subarray(selection.folder.files[0].byteStart,selection.folder.files[0].byteStart+bytes.length),bytes);
});
