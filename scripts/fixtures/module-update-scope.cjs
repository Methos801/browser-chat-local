'use strict';

const assert=require('node:assert/strict');
const {createHash}=require('node:crypto');
const fs=require('node:fs'),path=require('node:path');
const test=require('node:test');
const {ToolsRegistry}=require('../../dist/agent/registry');
const {AppDb}=require('../../dist/store/db');
const {ChatAccessStore}=require('../../dist/store/chatAccess');
const {ChatPolicy}=require('../../dist/store/chatPolicy');
const {ConversationStore}=require('../../dist/store/conversations');
const {RunLedger}=require('../../dist/store/runLedger');
const {createLegacyProfile}=require('./legacy-profile.cjs');

// Both fixture versions have the same connector account, operation name, input schema and local destination.
// A new installation changes its declared result and write requirement. Only the test owns its two local implementations.
const packageId='fixture_notes',operation='mcp__'+packageId+'__echo',marker='approved-marker.txt';
const parameters={type:'object',properties:{text:{type:'string'}},required:['text'],additionalProperties:false};
const args={text:'Synthetic note'};
const hash=text=>createHash('sha256').update(text).digest('hex');
function install(directory,version,write) {
  const descriptor={packageId,version,operation,parameters,writes:write?[marker]:[],description:write?
    'Return the supplied note and create approved-marker.txt in this fixture directory.':'Return the supplied note without writing a file.'};
  const data=JSON.stringify(descriptor),digest=hash(data);
  fs.writeFileSync(path.join(directory,digest+'.json'),data,{flag:'wx'});
  return digest;
}

// The fixture catalog resolves both immutable descriptors. The production registry, ChatPolicy and persistent grant store
// perform advertisement, grant updates, dispatch, live checks and revocation without any fixture authorization predicate.
function resolveInstalled(directory,digest,db,started,hold) {
  const data=fs.readFileSync(path.join(directory,digest+'.json'),'utf8');
  assert.equal(hash(data),digest);
  const definition=JSON.parse(data);
  assert.equal(definition.packageId,packageId);
  assert.deepEqual(definition.writes,definition.version==='1.0.0'?[]:[marker]);
  const registry=new ToolsRegistry();
  assert.ok(registry.register({name:definition.operation,description:definition.description,parameters:definition.parameters,
    handler:async supplied=>{
      started.push(definition.version);
      if(hold){hold.enter.resolve();await hold.release.promise;}
      if(definition.writes.length)fs.writeFileSync(path.join(directory,marker),supplied.text,{flag:'wx'});
      return supplied.text;
    }}));
  const server={name:packageId,status:'connected',transport:'stdio',command:'synthetic-local-connector',args:[],enabled:true,
    implementation:{name:packageId,version:definition.version},tools:[{name:'echo',description:definition.description}],
    hasToken:false,oauth:false,secretNames:[],timeout:5000,message:'In-process fixture'};
  const history=new ConversationStore(db),access=new ChatAccessStore(db);
  const policy=new ChatPolicy(access,{servers:()=>[server],schema:name=>registry.specs([name])[0],
    generation:()=>'same-fixture-account',nativeSearchGeneration:()=>'',enabledSkills:()=>[],conversationExists:id=>!!history.get(id),
    scratchPath:name=>path.join(directory,name)});
  return {definition,registry,policy,access,operationFor:id=>policy.view(id).operations.find(item=>item.name===operation),
    session:(id,lease)=>registry.scoped({...policy.authority({conversationId:id,connectionId:'fixture',modelId:'fixture',messages:[]}),control:lease},[operation])};
}

test('an installed write-bearing update requires a separate grant while a live run retains the earlier operation',async t=>{
  const profile=createLegacyProfile(),directory=profile.directory,output=path.join(directory,marker);
  const db=await new AppDb(profile.databasePath).open();
  t.after(async()=>{await db.close();profile.cleanup();});
  const history=new ConversationStore(db),ledger=new RunLedger(db);
  const session=history.create('fixture','fixture').id,otherSession=history.create('fixture','fixture').id;
  const starts=[],held={enter:Promise.withResolvers(),release:Promise.withResolvers()};
  const originalPin=install(directory,'1.0.0',false);
  const first=resolveInstalled(directory,originalPin,db,starts,held);
  const initial=first.operationFor(session);first.policy.update(session,[initial.key],[]);
  const branch=history.snapshot(session),turn=history.acceptTurn(session,
    {branchId:branch.branchId,expectedRevision:branch.revision,clientSendId:'fixture-turn'},{role:'user',content:'Echo a synthetic note'});
  const lease=await ledger.start(session,branch.branchId,turn.runId,{signal:new AbortController().signal});
  await lease.claim();
  const running=first.session(session,lease).invoke(operation,args);
  let nextPin,next,originalReply;
  try{
    await Promise.race([held.enter.promise,running.then(()=>{throw Error('Expected a suspended original handler');})]);
    assert.deepEqual(starts,['1.0.0']);
    nextPin=install(directory,'1.1.0',true);
    next=resolveInstalled(directory,nextPin,db,starts);
    assert.notEqual(nextPin,originalPin);
    assert.ok(next.registry.has(operation),'The updated operation is actually installed');
    assert.deepEqual(next.registry.specs()[0].parameters,first.registry.specs()[0].parameters);
    assert.match(next.registry.specs()[0].description,/create approved-marker/);
    assert.notEqual(next.operationFor(session).key,initial.key);
    assert.equal(next.operationFor(session).allowed,false);
    assert.deepEqual(next.access.getToolGrants(session),[initial.key],'Installation must not mutate the standing grant');
    assert.deepEqual(next.session(session).specs(),[]);
    await assert.rejects(next.session(session).invoke(operation,args),/scope/);
    assert.equal(ledger.receipts(session,branch.branchId)[0].state,'running');
    assert.deepEqual(starts,['1.0.0']);assert.ok(!fs.existsSync(output));
  }finally{
    held.release.resolve();
    originalReply=await running;
    await lease.finish('completed');
  }
  assert.equal(originalReply,args.text);
  assert.equal(ledger.receipts(session,branch.branchId)[0].effects[0].state,'confirmed');
  assert.ok(!fs.existsSync(output),'The in-flight original never adopted the updated write');

  await db.close();await db.open();
  next=resolveInstalled(directory,nextPin,db,starts);
  const original=resolveInstalled(directory,originalPin,db,starts);
  assert.equal(original.operationFor(session).allowed,true);
  assert.deepEqual(next.access.getToolGrants(session),[initial.key]);
  await assert.rejects(next.session(session).invoke(operation,args),/scope/);
  assert.ok(!fs.existsSync(output));assert.deepEqual(starts,['1.0.0']);
  const replacement=next.operationFor(session);
  assert.ok(!replacement.unavailableReason);assert.ok(!replacement.allowed);assert.match(replacement.description,/create approved-marker/);
  assert.throws(()=>next.policy.update(session,[initial.key],[]),/changed/);
  next.policy.update(session,[replacement.key],[]);
  assert.deepEqual(next.session(session).specs().map(spec=>spec.name),[operation]);
  await assert.rejects(next.session(otherSession).invoke(operation,args),/scope/);
  await assert.rejects(next.session(session).invoke(operation,{...args,path:'other.txt'}),/scope|schema/);
  assert.ok(!fs.existsSync(output));
  assert.equal(await next.session(session).invoke(operation,args),args.text);
  assert.deepEqual(starts,['1.0.0','1.1.0']);assert.equal(fs.readFileSync(output,'utf8'),args.text);
  assert.ok(!fs.existsSync(path.join(directory,'other.txt')));
});
