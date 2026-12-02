import {useEffect,useState} from "react";
import type {RunActivity} from "../electron/runTypes";
import {Sheet} from "./productPanels";
import {describeChatWait,chatWaitSourceLabel} from "./ChatWaitTime";

const api=window.browserChat;
const active=(state:RunActivity["state"])=>["queued","claimed","running"].includes(state);

export function RunActivityPanel({session,branch,onClose}:{session:string;branch?:string;onClose:()=>void}){
  const [runs,setRuns]=useState<RunActivity[]>([]);
  const [error,setError]=useState("");
  const [refresh,setRefresh]=useState(0);
  useEffect(()=>{
    let done=false;
    let timer:ReturnType<typeof setTimeout>;
    async function load(){
      let delay=1500;
      try{
        const result=await api.runActivity(session,branch);
        if(done)return;
        setRuns(result);
        setError("");
        if(result.some(item=>active(item.state)))delay=500;
      }catch(problem){if(!done)setError((problem as Error).message);}
      finally{if(!done)timer=setTimeout(load,delay);}
    }
    void load();
    return()=>{done=true;clearTimeout(timer);};
  },[session,branch,refresh]);
  const action=(work:Promise<void>)=>void work.then(()=>setRefresh(value=>value+1)).catch(problem=>setError(problem.message));
  return <Sheet title="Run activity" onClose={onClose}>
    {error&&<p role="alert">{error}</p>}
    <button onClick={()=>action(api.stopAllRuns())}>Stop all</button>
    {!runs.length&&<p>No recorded runs for this branch.</p>}
    {runs.map(run=><article className="server-card" key={run.runId}>
      <h3>{run.kind==="compaction"?"Context compaction":run.kind==="role-review"?"Answer review":run.kind==="role-worker"?"Worker finding":"Chat response"} · {run.state}</h3>
      {run.rolePin&&<p>Role {run.rolePin.role} · version {run.rolePin.version}</p>}
      {run.effectiveChatTimeoutMs!==undefined&&<p>Chat wait at start: {describeChatWait(run.effectiveChatTimeoutMs)}{run.effectiveChatTimeoutSource&&" ("+chatWaitSourceLabel[run.effectiveChatTimeoutSource]+")"}</p>}
      {run.requestedRoute&&<p>Requested {run.requestedRoute.modelId} · Reported {run.reportedModel??"unknown"} · {run.requestedRoute.destination}</p>}
      <p>{new Date(run.startedAt).toLocaleString()} · {run.reason}</p>
      {active(run.state)&&<button onClick={()=>action(api.stopRun(session,run.branchId,run.runId))}>Stop this run</button>}
      {run.effects.some(effect=>effect.state==="unknown"&&!effect.reconciliation&&effect.kind!=="file"&&effect.kind!=="model")&&<p role="status">Remote outcome unknown. Check the destination before repeating this operation.</p>}
      {run.effects.some(effect=>effect.state==="unknown"&&effect.kind==="model")&&<p>The model server did not confirm a complete reply.</p>}
      {run.effects.some(effect=>effect.state==="unknown"&&!effect.reconciliation&&effect.kind==="file")&&<p role="status">File outcome unknown. Check the Files panel before repeating this operation.</p>}
      <details><summary>Operations ({run.effects.length})</summary>
        <ul>{run.effects.map(effect=><li key={effect.key}>
          <strong>{effect.operation}</strong> · {effect.state} · {effect.destination}<br/>{effect.reason}
          {effect.kind==="model"&&<span> · Provider input tokens: {effect.inputTokens?.toLocaleString()??"unreported"}</span>}
          {effect.outputTokens!==undefined&&<span> · {effect.outputTokens} output tokens</span>}
          {effect.outputBytes!==undefined&&<span> · {effect.outputBytes} bytes returned</span>}
          {effect.elapsedMs!==undefined&&<span> · {effect.elapsedMs} ms from app submission to receipt</span>}
          {effect.reconciliation&&<p>You verified {effect.reconciliation.outcome==="confirmed"?"completion":"no effect"} at the destination on {new Date(effect.reconciliation.verifiedAt).toLocaleString()}.</p>}
          {effect.state==="unknown"&&!active(run.state)&&!effect.reconciliation&&<div>
            <p>After checking the destination, record what you observed.</p>
            <button onClick={()=>action(api.reconcileEffect(session,run.branchId,run.runId,effect.key,"confirmed"))}>I verified completion</button>
            <button onClick={()=>action(api.reconcileEffect(session,run.branchId,run.runId,effect.key,"no-effect"))}>I verified no effect</button>
          </div>}
        </li>)}</ul>
        <p>Reported cost: {run.cost}</p>
      </details>
    </article>)}
  </Sheet>;
}
