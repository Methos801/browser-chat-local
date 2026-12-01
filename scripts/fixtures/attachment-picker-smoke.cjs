const assert = require('node:assert/strict');
const fs = require('node:fs');
const {test} = require('node:test');
const ts = require('typescript');

// Exercise the renderer's actual picker function with controlled file reads and state.
const source = fs.readFileSync('src/ui/main.tsx', 'utf8');
const start = source.indexOf('  function onFilePick(');
const end = source.indexOf('\n  async function onUploadAttached', start);
assert(start >= 0 && end > start);
const js = ts.transpileModule(source.slice(start, end), {compilerOptions:{target:ts.ScriptTarget.ES2022}}).outputText + '\nreturn onFilePick;';
function harness() {
  const pendingPicks = {current:new Set()}, draftVersion = {current:0};
  let attachments=[], picking=false, error=false, status='';
  let pendingRead;
  const writer={trackFileRead:read=>{pendingRead=read;}};
  const onFilePick = new Function('pendingPicks','draftVersion','setAttachments','setPickingFiles','setLastError','setStatus','flushSync','writer',js)(
    pendingPicks,draftVersion, update=>{attachments=update(attachments);}, value=>{picking=value;}, value=>{error=value;}, value=>{status=value;},
    commit=>commit(),writer);
  const pick = files => {
    pendingRead=undefined;
    onFilePick({target:{files,value:'chosen'}});
    assert.ok(pendingRead instanceof Promise);
    return pendingRead;
  };
  return {pick,pendingPicks,draftVersion,get attachments(){return attachments;},get picking(){return picking;},get error(){return error;},get status(){return status;}};
}
function file(name, promise) {return {name,type:'text/plain',arrayBuffer:()=>promise};}

test('picker waits for the complete selection, catches failure, and ignores invalidated reads', async()=>{
  const h=harness(), a=Promise.withResolvers(), b=Promise.withResolvers();
  const selection=h.pick([file('a',a.promise),file('b',b.promise)]);
  assert.equal(h.picking,true); assert.equal(h.pendingPicks.current.size,1);
  a.resolve(new ArrayBuffer(1)); await Promise.resolve();
  assert.deepEqual(h.attachments,[]);
  b.resolve(new ArrayBuffer(2)); await selection;
  assert.deepEqual(h.attachments.map(x=>x.name),['a','b']);
  assert.equal(h.pendingPicks.current.size,0); assert.equal(h.picking,false);
  const failed=Promise.withResolvers(), rejected=h.pick([file('bad',failed.promise)]);
  failed.reject(Error('read failed')); await rejected;
  assert.equal(h.error,true); assert.match(h.status,/read failed/);
  assert.deepEqual(h.attachments.map(x=>x.name),['a','b']);
  const late=Promise.withResolvers(), old=h.pick([file('old',late.promise)]);
  h.draftVersion.current++; h.pendingPicks.current.clear();
  late.resolve(new ArrayBuffer(1)); await old;
  assert.deepEqual(h.attachments.map(x=>x.name),['a','b']);
  assert.equal(h.picking,false);
});
