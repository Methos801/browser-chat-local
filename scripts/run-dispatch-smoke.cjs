'use strict';

const assert = require('node:assert/strict');
const fs = require('node:fs');
const http = require('node:http');
const path = require('node:path');
const os = require('node:os');
const {spawn} = require('node:child_process');
const test = require('node:test');
const {fetchScopedBytes} = require('../dist/agent/invocation');
const {McpManager} = require('../dist/agent/mcp');
const {ToolsRegistry} = require('../dist/agent/registry');

function records() {
  const controller = new AbortController();
  const seen = [];
  return {controller,seen, control:{
    signal:controller.signal,
    assertLive:() => controller.signal.throwIfAborted(),
    effect:async(details, start) => {
      const entry = {kind:details.kind,operation:details.operation,destination:details.destination,confirmed:false};
      seen.push(entry);
      const value = await start();
      entry.confirmed = true;
      return value;
    },
  }};
}

test('managed redirects account for each authorized hop and preserve response-body boundaries', async () => {
  const actual = [];
  const server = http.createServer((req,res) => {
    actual.push(req.url);
    if (req.url === '/first') {res.writeHead(302,{location:'/last?q=private-marker'});res.end();return;}
    res.writeHead(200,{'content-type':'text/plain'});res.end('fixture bytes');
  });
  await new Promise(resolve => server.listen(0,'127.0.0.1',resolve));
  try {
    const origin = 'http://127.0.0.1:' + server.address().port;
    const {seen,control} = records();
    const first = origin + '/first';
    const result = await fetchScopedBytes(first,{authorize:()=>true,maxBytes:40,control,operation:'web_extract'});
    assert.equal(Buffer.from(result.bytes).toString(), 'fixture bytes');
    assert.deepEqual(seen, [1,2].map(()=>({kind:'fetch',operation:'web_extract',destination:origin,confirmed:true})));
    await assert.rejects(fetchScopedBytes(first,{authorize:url=>url===first,maxBytes:40,control,operation:'web_extract'}));
    assert.deepEqual(actual, ['/first','/last?q=private-marker','/first']);
    assert.equal(JSON.stringify(seen).includes('private-marker'), false);
  } finally {server.closeAllConnections();await new Promise(resolve=>server.close(resolve));}
});

test('delegated web search reaches the real MCP transport with one root-owned operation', async () => {
  const methods = [];
  const server = http.createServer(async (req,res) => {
    if (req.method !== 'POST') {res.writeHead(405);res.end();return;}
    let docs = ''; for await (const part of req) docs += part;
    const call = JSON.parse(docs);
    methods.push(call.method);
    if (!('id' in call)) {res.writeHead(202);res.end();return;}
    let result;
    switch (call.method) {
      case 'initialize': result = {protocolVersion:'2025-03-26',capabilities:{tools:{}},serverInfo:{name:'fixture',version:'1'}};break;
      case 'tools/list': result = {tools:[{name:'web_search_exa',inputSchema:{type:'object',properties:{query:{type:'string'},numResults:{type:'number'}},required:['query']}}]};break;
      case 'tools/call': result = {content:[{type:'text',text:'Marker search response'}]};break;
      default: throw Error('Unexpected method');
    }
    res.writeHead(200,{'content-type':'application/json'});res.end(JSON.stringify({jsonrpc:'2.0',id:call.id,result}));
  });
  await new Promise(resolve => server.listen(0,'127.0.0.1',resolve));
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(),'browserchat-child-call-'));
  const mgr = new McpManager(path.join(tmp,'mcp.json'));
  try {
    const origin = 'http://127.0.0.1:' + server.address().port;
    mgr.save({name:'fixture',transport:'http',url:origin+'/mcp',enabled:true});
    const registry = new ToolsRegistry();
    const {buildInternalTools} = require('../dist/agent/internalTools');
    for (const tool of buildInternalTools({scratch:{},registry})) registry.register(tool);
    for (const tool of await mgr.connectAll()) registry.register(tool);
    const {control,seen} = records();
    const context=registry.scoped({control,signal:control.signal,allows:()=>true,files:()=>[],onFileCreated(){}});
    assert.match(await context.invoke('web_search',{query:'Synthetic marker'}),/Marker search response/);
    assert.deepEqual(seen,[{kind:'connector',operation:'mcp__fixture__web_search_exa',destination:origin,confirmed:true}]);
    assert.equal(methods.filter(method=>method==='tools/call').length,1);
    let allowed = true;
    const revoking= {...control,effect:async(details,start)=>{allowed=false;return start();}};
    const denied = registry.scoped({control:revoking,signal:control.signal,allows:()=>allowed,files:()=>[],onFileCreated(){}});
    await assert.rejects(denied.invoke('web_search',{query:'Revoked marker'}));
    assert.equal(methods.filter(method=>method==='tools/call').length,1);
  } finally {await mgr.close();server.closeAllConnections();await new Promise(resolve=>server.close(resolve));fs.rmSync(tmp,{recursive:true,force:true});}
});

test('Electron starts the fixed document worker from an ASAR and round-trips a generated DOCX', {
  skip:process.platform==='linux' && !process.env.DISPLAY && !process.env.WAYLAND_DISPLAY,
  timeout:40000,
}, async () => {
  const tmp=fs.mkdtempSync(path.join(os.tmpdir(),'browserchat-asar-worker-'));
  try {
    const app=path.join(tmp,'source'), result=path.join(tmp,'worker-result.json');
    for(const dir of ['agent','services'])fs.mkdirSync(path.join(app,'dist',dir),{recursive:true});
    for(const file of ['agent/documentWorker.js','services/documentParse.js','services/documentAssemble.js','services/attachmentCoverage.js']){
      fs.copyFileSync(path.join(__dirname,'../dist',file),path.join(app,'dist',file));
    }
    fs.symlinkSync(path.resolve(__dirname,'../node_modules'),path.join(tmp,'node_modules'),process.platform==='win32'?'junction':'dir');
    fs.writeFileSync(path.join(app,'package.json'),JSON.stringify({name:'browser-chat-asar-fixture',version:'1.0.0',main:'main.cjs'}));
    fs.writeFileSync(path.join(app,'main.cjs'), `const {app}=require('electron');const fs=require('node:fs');
      app.setPath('userData',process.env.DOCUMENT_FIXTURE_PROFILE);
      app.whenReady().then(async()=>{
        const {documentJob}=require('./dist/agent/documentWorker');
        const signal=AbortSignal.timeout(12000);
        const out=await documentJob({kind:'render',args:{name:'marker.docx',text:'Synthetic packaged marker'}},signal);
        const parsed=await documentJob({kind:'parse',name:out.name,mime:out.mime,bytes:out.bytes,offset:0,maxChars:80},signal);
        fs.writeFileSync(process.env.DOCUMENT_FIXTURE_RESULT,JSON.stringify({path:__filename,text:parsed.text}));app.exit(0);
      }).catch(error=>{fs.writeFileSync(process.env.DOCUMENT_FIXTURE_RESULT,JSON.stringify({error:String(error.stack)}));app.exit(1);});`);
    const packed=path.join(tmp,'app.asar');
    await require('@electron/asar').createPackage(app,packed);
    const env={...process.env,DOCUMENT_FIXTURE_PROFILE:path.join(tmp,'profile'),DOCUMENT_FIXTURE_RESULT:result};
    delete env.ELECTRON_RUN_AS_NODE;
    const child=spawn(require('electron'),[packed],{env,windowsHide:true,stdio:'ignore'});
    const timer=setTimeout(()=>child.kill(),20000);
    const code=await new Promise((resolve,reject)=>{child.once('error',reject);child.once('exit',resolve);}).finally(()=>clearTimeout(timer));
    const report=fs.existsSync(result)?JSON.parse(fs.readFileSync(result,'utf8')):{error:'No worker response'};
    assert.equal(code,0,report.error);
    assert.match(report.path,/app\.asar/);
    assert.match(report.text,/Synthetic packaged marker/);
  } finally {fs.rmSync(tmp,{recursive:true,force:true});}
});
