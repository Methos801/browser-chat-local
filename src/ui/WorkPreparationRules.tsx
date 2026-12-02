import {useEffect,useRef,useState} from "react";
import type {PreparationPin,PreparationPolicyDraft,PreparationPolicyView} from "../electron/preparationPolicyTypes";
import type {RunActivity} from "../electron/runTypes";
import type {Connection} from "../electron/ipc";
import type {WorkTaskView} from "../electron/workTypes";

const api=window.browserChat;
export function defaultPreparation(pins:PreparationPin[],attach:boolean):PreparationPolicyDraft|undefined {
  const pin=pins.find(p=>p.moduleVersion==="1.2.0")??pins.find(p=>p.moduleVersion==="1.1.0");
  if(!pin)return;
  return {preset:attach?"automatic":"manual",commandEnabled:true,modelEnabled:false,eventEnabled:attach,suggestLocal:false,
    paused:false,moduleVersion:pin.moduleVersion,moduleDigest:pin.moduleDigest};
}
function draftOf(policy:PreparationPolicyView):PreparationPolicyDraft {
  const {preset,commandEnabled,modelEnabled,eventEnabled,suggestLocal,paused,moduleVersion,moduleDigest,expiresAt,notifyOnCompletion}=policy;
  return {preset,commandEnabled,modelEnabled,eventEnabled,suggestLocal,paused,moduleVersion,moduleDigest,...(expiresAt?{expiresAt}:{}),...(notifyOnCompletion?{notifyOnCompletion}:{})};
}

export function PreparationFields({draft,pins,onChange}:{draft:PreparationPolicyDraft;pins:PreparationPin[];onChange:(next:PreparationPolicyDraft)=>void}){
  const current=draft.moduleVersion!=="1.0.0";
  const expiry=draft.expiresAt?new Date(draft.expiresAt):undefined;
  const localExpiry=expiry?new Date(expiry.getTime()-expiry.getTimezoneOffset()*60000).toISOString().slice(0,19):"";
  function change<K extends keyof PreparationPolicyDraft>(key:K,value:PreparationPolicyDraft[K]){onChange({...draft,[key]:value});}
  return <>
    <label className="field">Preparation preset<select value={draft.preset} onChange={e=>change("preset",e.target.value as PreparationPolicyDraft["preset"])}>
      <option value="manual">Manual</option><option value="suggest">Suggest</option><option value="automatic">Automatic</option><option value="off">Off</option>
    </select></label>
    <label className="field">Parser version<select value={draft.moduleDigest} onChange={e=>{
      const pin=pins.find(p=>p.moduleDigest===e.target.value);
      if(pin)onChange({...draft,moduleVersion:pin.moduleVersion,moduleDigest:pin.moduleDigest,
        commandEnabled:pin.moduleVersion==="1.0.0"?false:draft.commandEnabled,modelEnabled:pin.moduleVersion==="1.0.0"?false:draft.modelEnabled});
    }}>{pins.map(p=><option key={p.moduleDigest} value={p.moduleDigest}>{p.moduleId} {p.moduleVersion}{p.moduleVersion==="1.0.0"?" · attachment only":""}</option>)}</select></label>
    <label className="work-permission"><input type="checkbox" disabled={!current} checked={draft.commandEnabled} onChange={e=>change("commandEnabled",e.target.checked)}/>Allow direct preparation</label>
    <label className="work-permission"><input type="checkbox" disabled={!current} checked={draft.modelEnabled} onChange={e=>change("modelEnabled",e.target.checked)}/>Allow model requests</label>
    <label className="work-permission"><input type="checkbox" checked={draft.eventEnabled} onChange={e=>change("eventEnabled",e.target.checked)}/>Enable attachment events</label>
    {draft.preset==="suggest"&&<label className="work-permission"><input type="checkbox" checked={draft.suggestLocal} onChange={e=>change("suggestLocal",e.target.checked)}/>Prepare locally in Suggest</label>}
    <label className="work-permission"><input type="checkbox" checked={draft.paused} onChange={e=>change("paused",e.target.checked)}/>Pause background preparation</label>
    <label className="work-permission"><input type="checkbox" checked={draft.notifyOnCompletion??false} onChange={e=>change("notifyOnCompletion",e.target.checked)}/>Announce completion in this assignment</label>
    <label className="field">Local permission expires (optional)<input type="datetime-local" step="1" value={localExpiry} onChange={e=>{
      if(!e.target.value){const {expiresAt,...rest}=draft;onChange(rest);return;}
      const at=new Date(e.target.value);
      if(Number.isFinite(at.getTime()))change("expiresAt",at.toISOString());
    }}/></label>
  </>;
}

export function WorkPreparationRules({task,onExpiry,connections}:{task:WorkTaskView;onExpiry:()=>void;connections:Connection[]}){
  const [policy,setPolicy]=useState<PreparationPolicyView>();
  const [activity,setActivity]=useState<RunActivity[]>([]);
  const [message,setMessage]=useState(""),[error,setError]=useState(""),[busy,setBusy]=useState(false);
  const [draft,setDraft]=useState<PreparationPolicyDraft>(),[grant,setGrant]=useState(false);
  const [running,setRunning]=useState<"finish"|"cancel">("cancel");
  const [baseRevision,setBaseRevision]=useState(0);
  const requestId=useRef<{key:string;id:string}|undefined>(undefined);
  const expired=useRef(onExpiry);
  expired.current=onExpiry;
  useEffect(()=>{
    let serial=0,timer:ReturnType<typeof setTimeout>|undefined;
    let previous:PreparationPolicyView|undefined;
    const refresh=()=>{
      clearTimeout(timer);
      const n=++serial;
      void api.getWorkPreparationPolicy(task.id).then(p=>{
        if(serial!==n)return;
        const until=p.expiresAt?Date.parse(p.expiresAt)-Date.now():0;
        const newlyExpired=previous?.granted&&!p.granted&&p.expiresAt&&until<=0;
        previous=p;
        setPolicy(p);
        if(p.granted&&p.expiresAt)timer=setTimeout(refresh,Math.min(Math.max(until+1,1),2147483647));
        if(newlyExpired)expired.current();
      }).catch(problem=>{
        if(serial!==n)return;
        setError(problem.message);
        if(previous?.granted&&previous.expiresAt)timer=setTimeout(refresh,1000);
      });
      void api.getWorkPreparationProposalActivity(task.id).then(a=>{
        if(serial===n)setActivity(a);
      }).catch(problem=>{if(serial===n)setError(problem.message);});
    };
    refresh();const off=api.onWorkPreparationChanged(id=>{if(!id||id===task.id)refresh();});
    return ()=>{serial++;clearTimeout(timer);off();};
  },[task.id,task.source.revisionId]);
  if(!policy)return error?<p role="alert">{error}</p>:null;
  const p=policy;
  const settings=p.effective;
  async function save(){
    if(!draft)return;
    setBusy(true);setError("");setMessage("");
    try{
      const next=await api.configureWorkPreparation({...draft,granted:grant,running,taskId:p.taskId,revisionId:p.revisionId,expectedPolicyRevision:baseRevision});
      setPolicy(next);setDraft(undefined);setMessage("Preparation rules saved.");
    }catch(problem){setError((problem as Error).message);}
    finally{setBusy(false);}
  }
  async function request(viaModel:boolean){
    if(viaModel&&!task.route){setError("Choose an answer model first.");return;}
    const scope={projectId:p.projectId,taskId:p.taskId,sourceId:p.sourceId,revisionId:p.revisionId,expectedPolicyRevision:p.policyRevision,moduleDigest:p.moduleDigest};
    const key=JSON.stringify([scope,viaModel,task.route?.accountGeneration]);
    if(requestId.current?.key!==key)requestId.current={key,id:crypto.randomUUID()};
    const input={...scope,clientIntentId:requestId.current.id};
    setBusy(true);setError("");setMessage("");
    try{
      const result=viaModel?await api.askModelToPrepare({...input,routeGeneration:task.route!.accountGeneration}):await api.prepareWorkSource(input);
      setMessage(result.status==="queued"?"Preparation request accepted.":result.reason);requestId.current=undefined;
    }catch(problem){setError((problem as Error).message);}
    finally{setBusy(false);}
  }
  const activeProposal=activity.find(r=>["queued","claimed","running"].includes(r.state));
  const proposalRoute=p.effective?.proposal.route;
  const modelAllowed=!!task.route&&!!proposalRoute&&proposalRoute.accountGeneration===task.route.accountGeneration&&proposalRoute.modelId===task.route.modelId&&connections.some(c=>c.id===task.route?.connectionId&&c.health!=="unavailable"&&c.models.some(m=>m.id===task.route?.modelId))&&p.granted&&p.modelEnabled&&!p.paused&&(p.preset==="automatic"||(p.preset==="suggest"&&p.suggestLocal));
  const commandAllowed=p.granted&&p.commandEnabled&&p.preset!=="off";
  return <div className="work-preparation-rules">
    {p.expiresAt&&<p role="status">Local permission {Date.parse(p.expiresAt)<=Date.now()?"expired":"expires"} {new Date(p.expiresAt).toLocaleString()}.</p>}
    {p.suggestion&&<aside aria-label="Preparation suggestion"><strong>Suggested preparation</strong>
      <p>{p.suggestion.reason} · {p.suggestion.sourceName} · local · 0 model calls</p></aside>}
    <div className="preparation-actions">
      {commandAllowed&&<button disabled={busy} onClick={()=>void request(false)}>{p.suggestion?"Prepare suggested source":"Prepare source"}</button>}
      <button disabled={busy&&!!draft} onClick={()=>{
        setError("");setDraft(draft?undefined:draftOf(p));setGrant(p.granted);setBaseRevision(p.policyRevision);setRunning("cancel");
      }}>Preparation rules</button>
    </div>
    {modelAllowed&&<><p className="work-endpoint">Send the revision ID to {task.route?.modelId} at {task.route?.destination} to request local preparation.</p>
      <button disabled={busy||!!activeProposal} onClick={()=>void request(true)}>Ask model to prepare</button></>}
    {task.route&&p.granted&&p.modelEnabled&&!proposalRoute&&<p>Save the preparation rules with this model selected to enable model-requested preparation.</p>}
    {activeProposal&&<button onClick={()=>void api.cancelWorkAnswer(task.id,activeProposal.runId).catch(e=>setError(e.message))}>Stop preparation request</button>}
    {draft&&<fieldset disabled={busy}><legend>Preparation rules for {task.source.name}</legend>
      <label className="work-permission"><input type="checkbox" checked={grant} onChange={e=>setGrant(e.target.checked)}/>Allow local preparation</label>
      <PreparationFields draft={draft} pins={p.versions} onChange={setDraft}/>
      {settings&&<details><summary>Current limits and result location</summary>
        <dl><dt>Scheduling</dt><dd>{settings.workerConcurrency} local worker · {settings.debounceMs} ms debounce · {settings.cooldownMs} ms cooldown. Repeated requests reuse this revision and parser.</dd>
          <dt>Extraction budget</dt><dd>{settings.maxSourceBytes.toLocaleString()} bytes · {settings.maxLines.toLocaleString()} lines · {settings.timeoutMs/1000} seconds · {settings.extraction.maxModelCalls} model calls</dd>
          <dt>Result</dt><dd>Saved to this assignment in the local Work database.</dd></dl>
      </details>}
      <label className="field">If a rule disables running preparation<select value={running} onChange={e=>setRunning(e.target.value as "finish"|"cancel")}>
        <option value="cancel">Cancel it</option><option value="finish">Let the current local operation finish</option></select></label>
      <button onClick={()=>void save()}>Save preparation rules</button>
    </fieldset>}
    {activity.length>0&&<details><summary>Model preparation activity</summary>
      {activity.map(r=><div key={r.runId}><p>{r.state} · {r.reason}</p>
        {r.effects.map(e=><p key={e.key}>{e.operation} · {e.destination} · {e.state}
          {e.state==="unknown"&&(e.reconciliation?" · "+e.reconciliation.outcome:<>
            {(["confirmed","no-effect"] as const).map(observation=><button key={observation}
              onClick={()=>void api.reconcileWorkAnswerEffect(task.id,r.runId,e.key,observation).catch(err=>setError(err.message))}>
              {observation==="confirmed"?"I verified completion":"I verified no effect"}</button>)}</>)}</p>)}
      </div>)}</details>}
    {message&&<p role="status">{message}</p>}{error&&<p role="alert">{error}</p>}
  </div>;
}
