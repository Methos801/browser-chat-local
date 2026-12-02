'use strict';

// Run after npm run build. --baseline records the original Electron delay without a responsiveness assertion.
const assert=require('node:assert/strict');
const fs=require('node:fs');
const http=require('node:http');
const os=require('node:os');
const path=require('node:path');
const {spawn}=require('node:child_process');
const {setTimeout:delay}=require('node:timers/promises');
const {crc32,deflateSync}=require('node:zlib');
const q=JSON.stringify;
const largeBytes=25*1024*1024;

function png(textBytes){
  const chunk=(type,payload)=>{
    const name=Buffer.from(type),header=Buffer.alloc(8),checksum=Buffer.alloc(4);
    header.writeUInt32BE(payload.length);name.copy(header,4);
    checksum.writeUInt32BE(crc32(payload,crc32(name)));
    return [header,payload,checksum];
  };
  const info=Buffer.from([0,0,0,1,0,0,0,1,8,2,0,0,0]);
  const text=Buffer.alloc(textBytes,65);text.write('fixture\0');text[text.length-1]=90;
  return Buffer.concat([Buffer.from([137,80,78,71,13,10,26,10]),...chunk('IHDR',info),
    ...chunk('tEXt',text),...chunk('IDAT',deflateSync(Buffer.from([0,37,84,121]))),...chunk('IEND',Buffer.alloc(0))]);
}

async function until(read,label){
  const deadline=Date.now()+30_000;
  while(Date.now()<deadline){if(await read())return;await delay(25);}
  throw Error('Timed out waiting for '+label);
}

async function native(profile,baseline){
  const {app}=require('electron');
  app.setPath('userData',profile);
  process.env.BROWSER_CHAT_MCP_CONFIG=path.join(profile,'mcp.json');
  fs.writeFileSync(process.env.BROWSER_CHAT_MCP_CONFIG,'{"servers":{}}');
  require('./fixtures/electron-errors.cjs').installElectronErrors('Large image desktop');
  const small=png(32),large=png(largeBytes-png(32).length+32);
  assert.equal(large.length,largeBytes);
  const files={};
  for(const [name,bytes] of [['large.png',large],['small.png',small]]){
    files[name]=path.join(profile,name);fs.writeFileSync(files[name],bytes);
  }
  let posts=0,verified=false,wireError;
  const server=http.createServer(async(req,res)=>{
    if(req.url==='/v1/models')return res.end(q({data:[{id:'fixture-vision',vision:true}]}));
    if(req.url!=='/v1/chat/completions')return res.writeHead(404).end();
    posts++;
    try{
      const chunks=[];
      for await(const chunk of req)chunks.push(chunk);
      const body=JSON.parse(Buffer.concat(chunks).toString('utf8'));
      assert.equal(body.model,'fixture-vision');
      const content=body.messages.filter(message=>message.role==='user').at(-1).content;
      assert.equal(content[0].text,'Please inspect these two images.');
      const images=content.filter(item=>item.type==='image_url');
      assert.equal(images.length,2);
      for(const [index,expected] of [large,small].entries()){
        const url=images[index].image_url.url,prefix='data:image/png;base64,';
        assert.ok(url.startsWith(prefix));
        assert.equal(Buffer.compare(Buffer.from(url.slice(prefix.length),'base64'),expected),0);
      }
      verified=true;
      res.writeHead(200,{'content-type':'text/event-stream'});
      res.end('data: '+q({choices:[{delta:{content:'Image bytes verified.'},finish_reason:'stop'}]})+'\n\ndata: [DONE]\n\n');
    }catch(error){wireError=error;res.writeHead(500).end();}
  });
  await new Promise((resolve,reject)=>{server.once('error',reject);server.listen(0,'127.0.0.1',resolve);});
  const origin='http://127.0.0.1:'+server.address().port;
  const realFetch=global.fetch;
  global.fetch=(input,...rest)=>{
    assert.equal(new URL(input instanceof Request?input.url:input).origin,origin);
    return realFetch(input,...rest);
  };
  try{
    const opened=new Promise(resolve=>app.once('browser-window-created',(_e,win)=>resolve(win)));
    require('../dist/main');
    const win=await opened,js=code=>win.webContents.executeJavaScript(code,true);
    const composer='document.querySelector(\'textarea[aria-label="Message"]\')';
    const button=name=>'[...document.querySelectorAll("button")].find(b=>b.textContent.trim()==='+q(name)+'&&!b.disabled&&b.getClientRects().length)';
    await until(()=>js('!!window.browserChat && !!('+composer+')').catch(()=>false),'Chat renderer');
    assert.equal((await js('browserChat.connect('+q({name:'Image fixture',url:origin+'/v1'})+')')).status,'connected');
    win.webContents.reload();
    await until(()=>js('!!('+composer+') && !('+composer+').disabled').catch(()=>false),'connected composer');
    await js('('+composer+').focus()');
    await win.webContents.insertText('Please inspect these two images.');

    // Chromium's file picker receives actual file-backed inputs through DevTools.
    const debuggerSession=win.webContents.debugger;
    debuggerSession.attach('1.3');
    try {
      const {root}=await debuggerSession.sendCommand('DOM.getDocument');
      const {nodeId}=await debuggerSession.sendCommand('DOM.querySelector',{nodeId:root.nodeId,selector:'input[type="file"]'});
      assert.ok(nodeId);
      await debuggerSession.sendCommand('DOM.setFileInputFiles',{nodeId,files:Object.values(files)});
    }finally{debuggerSession.detach();}
    await until(()=>js('document.body.innerText.includes("large.png") && document.body.innerText.includes("small.png") && !!('+button('Send')+')'),'attachments and Send');

    if(!baseline){
      // Hold the native reads before completion to exercise Stop during preparation.
      await js(`(()=>{
        const nativeRead=FileReader.prototype.readAsDataURL;
        let held=0;
        FileReader.prototype.readAsDataURL=()=>{held++;};
        window.restoreImageReads=()=>{
          FileReader.prototype.readAsDataURL=nativeRead;
          return held;
        };
        (${button('Send')}).click();
      })()`);
      await until(()=>js('!!('+button('Stop')+')'),'Stop while images prepare');
      await js('('+button('Stop')+').click()');
      await until(()=>js('!!('+button('Send')+') && document.body.innerText.includes("Stopped before sending.")'),'stopped preparation');
      assert.equal(await js('window.restoreImageReads()'),2);
      assert.equal(await js('('+composer+').value'),'Please inspect these two images.');
      assert.equal((await js('browserChat.listConversations()')).length,0);
      assert.equal(posts,0);
    }

    const timing=await js(`new Promise(resolve=>{
      const start=performance.now();
      let last=start,largestGap=0;
      const timer=setInterval(()=>{
        const now=performance.now();largestGap=Math.max(largestGap,now-last);last=now;
      },10);
      window.endImageTiming=()=>{clearInterval(timer);return Math.max(largestGap,performance.now()-last);};
      let clickMs;
      setTimeout(()=>resolve({clickMs,firstTimerMs:performance.now()-start}),0);
      (${button('Send')}).click();
      clickMs=performance.now()-start;
    })`);
    await until(()=>verified||wireError,'provider image request');
    if(wireError)throw wireError;
    await until(()=>js('document.body.innerText.includes("Image bytes verified.") && !!('+composer+') && !('+composer+').disabled'),'reply and idle composer');
    assert.equal(posts,1);
    const largestGapMs=await js('window.endImageTiming()');
    console.log(JSON.stringify({baseline,bytes:large.length,posts,...timing,largestGapMs}));
    if(!baseline){
      assert.ok(timing.clickMs<100,`Send blocked the renderer for ${timing.clickMs} ms`);
      assert.ok(timing.firstTimerMs<150,`Renderer timer delayed ${timing.firstTimerMs} ms after Send`);
      assert.ok(largestGapMs<350,`Renderer timer gap reached ${largestGapMs} ms before the reply`);
    }
    win.close();
  }finally{
    server.closeAllConnections();
    await new Promise(resolve=>server.close(resolve));
  }
}

async function drive(baseline){
  const root=fs.realpathSync(os.tmpdir());
  const profile=fs.mkdtempSync(path.join(root,'browser-chat-image-fixture-'));
  try{
    // Measure the renderer event loop independently of Chromium's occlusion and background timer policies.
    const child=spawn(require('electron'),['--disable-gpu','--disable-backgrounding-occluded-windows',
      '--disable-background-timer-throttling',__filename,profile,baseline?'baseline':'verify'],{stdio:'inherit',windowsHide:true});
    const timer=setTimeout(()=>child.kill(),90_000);
    try{assert.equal(await new Promise((resolve,reject)=>{child.once('error',reject);child.once('exit',resolve);}),0);}
    finally{clearTimeout(timer);}
  }finally{
    assert.equal(path.dirname(fs.realpathSync(profile)),root);
    fs.rmSync(profile,{recursive:true,force:true,maxRetries:5,retryDelay:150});
  }
}

const run=process.versions.electron?native(process.argv.at(-2),process.argv.at(-1)==='baseline'):drive(process.argv.includes('--baseline'));
run.catch(error=>{console.error(error);if(process.versions.electron)require('electron').app.exit(1);else process.exitCode=1;});
