'use strict';
// Exercise the ordinary visible workflow against a synthetic loopback provider.
const assert=require('node:assert/strict'),fs=require('node:fs'),os=require('node:os'),path=require('node:path'),http=require('node:http');
const {spawn}=require('node:child_process'),{setTimeout:delay}=require('node:timers/promises');
const q=JSON.stringify,objective='Reconcile both inventory sheets',question='Which items are ready and who signed the closing record?';
async function launch(root,origin,mode){
  const child=spawn(require('electron'),['--disable-gpu',__filename,mode,root,origin],{stdio:['ignore','inherit','pipe'],windowsHide:true});
  let stderr='';child.stderr.on('data',chunk=>{stderr=(stderr+chunk).slice(-100000);});
  const watchdog=setTimeout(()=>child.kill(),50000);
  try{const code=await new Promise((resolve,reject)=>{child.once('close',resolve);child.once('error',reject);});
    assert.equal(code,0,mode+'\n'+stderr);assert.doesNotMatch(stderr,/AppDb is not open|Reading from a closed database/);}
  finally{clearTimeout(watchdog);}
}
async function run(){
  const parent=fs.realpathSync(os.tmpdir()),root=fs.mkdtempSync(path.join(parent,'browser-chat-folder-native-')),tree=path.join(root,'warehouse');
  fs.mkdirSync(path.join(root,'profile'));fs.writeFileSync(path.join(root,'profile','mcp.config.json'),q({servers:{}}));
  fs.mkdirSync(path.join(tree,'nested'),{recursive:true});
  fs.writeFileSync(path.join(tree,'inventory.md'),'Almonds are ready.\n'+Array.from({length:170},(_,i)=>'Entry '+i+' was counted.').join('\n'));
  fs.writeFileSync(path.join(tree,'nested','inventory.md'),Array(170).fill('Shift recorded.').join('\n')+'\nSigned by P. Reyes.');
  fs.writeFileSync(path.join(tree,'unsupported.bin'),'UNSELECTED');
  let requests=0,answer,first,last;
  const server=http.createServer(async(req,res)=>{
    if(req.url==='/v1/models'){res.writeHead(200,{'Content-Type':'application/json'}).end(q({data:[{id:'inventory-model'}]}));return;}
    if(req.url!=='/v1/chat/completions'||req.method!=='POST'){res.writeHead(404).end();return;}
    requests++;let raw='';for await(const chunk of req)raw+=chunk;
    const body=JSON.parse(raw),packet=JSON.parse(body.messages.find(m=>m.role==='user').content);
    first=packet.sourceEvidence.find(l=>l.text==='Almonds are ready.')?.locator;
    last=packet.sourceEvidence.find(l=>l.text==='Signed by P. Reyes.')?.locator;
    assert.ok(first&&last);assert.equal(packet.question,question);assert.ok(packet.sourceEvidence.length>=342);assert.ok(!raw.includes('UNSELECTED'));
    answer='Almonds are ready ['+first+']. The closing record was signed by P. Reyes ['+last+'].';
    res.writeHead(200,{'Content-Type':'text/event-stream'}).end('data: '+q({choices:[{delta:{content:answer}}]})+'\n\ndata: [DONE]\n\n');
  });
  await new Promise(resolve=>server.listen(0,'127.0.0.1',resolve));
  try{
    const origin='http://127.0.0.1:'+server.address().port;
    await launch(root,origin,'create');assert.equal(requests,1);
    fs.renameSync(tree,path.join(root,'removed-source'));
    await launch(root,origin,'reopen');assert.equal(requests,1);
    console.log(q({nativeLaunches:2,nativeFolderSelections:1,modelRequests:requests,wholeFolderEvidence:true,answer,
      originalCitations:['inventory.md:1','nested/inventory.md:171'],unrequestedConnections:0}));
  }finally{
    server.closeAllConnections();await new Promise(resolve=>server.close(resolve));
    assert.equal(path.dirname(fs.realpathSync(root)),parent);assert.ok(path.basename(root).startsWith('browser-chat-folder-native-'));fs.rmSync(root,{recursive:true,force:true});
  }
}
async function desktop(stage,root,origin){
  const {app,dialog}=require('electron');
  require('./fixtures/electron-errors.cjs').installElectronErrors('Work folder '+stage);
  app.setPath('userData',path.join(root,'profile'));process.env.BROWSER_CHAT_MCP_CONFIG=path.join(root,'profile','mcp.config.json');
  const fetchLocal=global.fetch;
  global.fetch=(input,options)=>{assert.equal(new URL(input instanceof Request?input.url:input).origin,origin);return fetchLocal(input,options);};
  let picks=0;
  dialog.showOpenDialog=async(...args)=>{assert.equal(stage,'create');assert.equal(picks++,0);assert.ok(args.at(-1).properties.includes('openDirectory'));
    return {canceled:false,filePaths:[path.join(root,'warehouse')]};};
  dialog.showMessageBox=async()=>{throw Error('Unexpected confirmation');};
  const started=new Promise(resolve=>app.once('browser-window-created',(_e,win)=>resolve(win)));require('../dist/main');
  const win=await started,js=source=>win.webContents.executeJavaScript(source,true),api=(name,...args)=>js('browserChat.'+name+'('+args.map(q).join(',')+')');
  const wait=async(fn,reason)=>{const until=Date.now()+12000;while(!await fn()){if(Date.now()>until)throw Error(reason+'\n'+await js('document.body.innerText'));await delay(50);}};
  const ui=expr=>wait(()=>js(expr).catch(()=>false),expr);
  async function click(label){
    const node='[...document.querySelectorAll("button")].find(b=>b.textContent.trim()==='+q(label)+'&&!b.disabled)';
    await ui('!!('+node+')');await js('('+node+').click()');
  }
  async function input(id,text){await ui('!!document.getElementById('+q(id)+')');await js('document.getElementById('+q(id)+').focus()');await win.webContents.insertText(text);}
  await ui('!!window.browserChat && !!document.querySelector(".app")');
  if(stage==='create'){
    const conn=await api('connect',{name:'Folder fixture',url:origin+'/v1'});assert.equal(conn.status,'connected');win.reload();
    await ui('!!window.browserChat&&document.body.innerText.includes("Folder fixture")');
    await click('Work');await input('work-objective',objective);await input('work-criterion','Identify the signatory with a source link.');
    await click('Choose source folder');await ui('document.body.innerText.includes("warehouse")');
    assert.deepEqual(await js('[...document.querySelectorAll("form.work-detail > label.work-permission input")].map(i=>i.checked)'),[true,true]);
    await click('Create assignment');await input('work-question',question);await click('Ask and save Markdown');
  }else{await click('Work');}
  await ui('document.querySelector("[aria-label=\'Saved Markdown answer\']")?.innerText.includes("P. Reyes")');
  const [task]=await api('listWorkTasks'),state=await api('getWorkAnswerState',task.id),version=await api('getWorkAnswerVersion',task.id,state.latestVersionId);
  const [one,two]=version.checks[0].check.citations;
  for(const [locator,expected] of [[one.locator,'inventory.md · line 1'],[two.locator,'nested/inventory.md · line 171']]){
    await click(locator);await ui('document.querySelector("[aria-label=\'Cited source evidence\']")?.innerText.includes('+q(expected)+')');
  }
  assert.equal(task.source.folder.files.length,2);assert.equal(task.source.folder.skipped.length,1);assert.equal(picks,stage==='create'?1:0);
  app.quit();
}
(process.versions.electron?desktop(...process.argv.slice(-3)):run()).catch(error=>{console.error(error);if(process.versions.electron)require('electron').app.exit(1);else process.exitCode=1;});
