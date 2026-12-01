import {useEffect,useState} from "react";
import type {ContextInfo,ChatTimeoutSource} from "../electron/features";
import {MAX_CHAT_TIMEOUT_MS,parseChatTimeoutSeconds} from "../electron/services/chatTimeout";

type WaitMode="inherit"|"unlimited"|"custom";
const api=window.browserChat;
const modeOf=(ms:number|undefined):WaitMode=>ms===undefined?"inherit":ms===0?"unlimited":"custom";
export const describeChatWait=(ms:number)=>ms===0?"Wait until stopped":`${(ms/1000).toLocaleString(undefined,{maximumFractionDigits:3})} seconds`;
export const chatWaitSourceLabel:Record<ChatTimeoutSource,string>={
  chat:"Chat wait time setting",primary:"Primary role timeout",general:"General background timeout",default:"Chat default",
};

export function ChatWaitTime({info}:{info?:Pick<ContextInfo,"effectiveChatTimeoutMs"|"effectiveChatTimeoutSource">|null}){
  const [mode,setMode]=useState<WaitMode>("inherit");
  const [seconds,setSeconds]=useState("");
  const [ready,setReady]=useState(false),[busy,setBusy]=useState(false),[notice,setNotice]=useState("");
  useEffect(()=>{
    let current=true;
    api.getSettings().then(settings=>{
      if(!current)return;
      setMode(modeOf(settings.chatTimeoutMs));
      if(settings.chatTimeoutMs)setSeconds(String(settings.chatTimeoutMs/1000));
      setReady(true);
    }).catch(error=>{if(current)setNotice(error.message);});
    return()=>{current=false;};
  },[]);
  async function save(){
    if(!ready||busy)return;
    const ms=mode==="custom"?parseChatTimeoutSeconds(seconds):mode==="unlimited"?0:null;
    if(ms===undefined){
      setNotice("Enter 0.001 to 2,147,483.647 seconds with up to three decimal places.");return;
    }
    setBusy(true);
    try{
      await api.updateSettings({kind:"chatWait",timeoutMs:ms});
      window.dispatchEvent(new Event("browser-chat-context-changed"));
      setNotice(ms===null?"Saved. The next Chat or Work question uses the inherited setting.":`Saved for the next Chat or Work question: ${describeChatWait(ms)}.`);
    }catch(error){setNotice((error as Error).message);}finally{setBusy(false);}
  }
  return <section aria-label="Chat response timing">
    <label>Chat wait time<select aria-label="Chat wait time" value={mode} disabled={!ready||busy}
      onChange={e=>{setMode(e.target.value as WaitMode);setNotice("");}}>
      <option value="inherit">Use model / General settings</option>
      <option value="unlimited">Wait until stopped</option>
      <option value="custom">Set a time limit</option>
    </select></label>
    {mode==="custom"&&<label>Chat timeout in seconds<input aria-label="Chat timeout in seconds" type="number" min="0.001" max={MAX_CHAT_TIMEOUT_MS/1000}
      step="0.001" value={seconds} disabled={busy} onChange={e=>{setSeconds(e.target.value);setNotice("");}}/>
      <small>Enter up to three decimal places. For example, 240.001 seconds is 240,001 ms.</small></label>}
    <button disabled={!ready||busy} onClick={()=>void save()}>Save chat wait time</button>
    {info?.effectiveChatTimeoutMs!==undefined&&<p>Effective Chat wait: {describeChatWait(info.effectiveChatTimeoutMs)}
      {info.effectiveChatTimeoutSource&&` (${chatWaitSourceLabel[info.effectiveChatTimeoutSource]})`}.</p>}
    <small>Changes apply to future Chat requests and Work questions, including Continue. Use Stop to end a response.</small>
    {mode==="inherit"&&<details><summary>How Chat and Work choose a wait</summary>
      <p>Chat and Work use a configured timeout from its Primary role if available, then a configured General background timeout. If neither is configured, they wait until you stop them.</p>
    </details>}
    {notice&&<p role="status">{notice}</p>}
  </section>;
}
