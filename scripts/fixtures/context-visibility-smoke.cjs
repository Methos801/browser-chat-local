const assert=require('node:assert/strict');
const {prepareContext}=require('../../dist/agent/skills');
const {DEFAULT_SETTINGS}=require('../../dist/store/settings');
const memory={recall:()=>[]};
const settings={...DEFAULT_SETTINGS,automatic:false,contextTokens:2048,maxOutputTokens:512,memoryRecall:false};
const old=[{role:'user',content:'a'.repeat(4000)},{role:'assistant',content:'b'.repeat(4000)}];
function run(length){let info; const req={connectionId:'x',modelId:'x',messages:[...old,{role:'user',content:'c'.repeat(length)}]}; try {const result=prepareContext(req,settings,memory,undefined,undefined,x=>info=x);return {info,result};} catch {return {info};}}
const fits=run(100);assert.equal(fits.info.summarizedMessages,2);assert.equal(fits.info.omittedMessages,0);assert(fits.result.messages.some(m=>m.content?.startsWith('Abbreviated earlier context')));
let omitted;for(let n=2500;n<4000;n++){const x=run(n);if(x.result&&x.info.omittedMessages){omitted=x;break;}}
assert(omitted,'a fitting latest turn can leave no room for its recap');assert.equal(omitted.info.compacted,false);assert.equal(omitted.info.omittedMessages,2);assert.equal(omitted.info.summarizedMessages,0);assert(!omitted.result.messages.some(m=>m.content?.startsWith('Abbreviated earlier context')));
console.log('Context preview distinguishes recap from omitted history.');
const many=[];for(let i=0;i<8;i++){many.push({role:'user',content:'old '+i+' '+ 'x'.repeat(4000)});many.push({role:'assistant',content:'reply '+i+' '+ 'y'.repeat(4000)});many.push({role:'tool',content:'tool '+i+' '+ 'z'.repeat(4000)});}
let manyInfo;prepareContext({connectionId:'x',modelId:'x',messages:[...many,{role:'user',content:'latest'}]},settings,memory,undefined,undefined,x=>manyInfo=x);
assert.equal(manyInfo.summarizedMessages,6);assert.equal(manyInfo.omittedMessages,manyInfo.removedMessages-6);assert(manyInfo.omittedMessages>0);
console.log('Only included excerpts are counted, including with tools and more than six messages.');
