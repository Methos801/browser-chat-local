import {useEffect,useRef,useState} from "react";
import type {Connection} from "../electron/ipc";
import type {WorkRoute} from "../electron/workTypes";
import {coreModelRoles, specialistModelRoles, roleDataClasses, type ModelRole, type RoleData, type RoleAssignment} from "../electron/modelRoleTypes";
import {MAX_CHAT_TIMEOUT_MS} from "../electron/services/chatTimeout";

const api=window.browserChat;
const names:Record<ModelRole,string>={
  primary:"Primary",compaction:"Compaction",worker:"Worker",reviewer:"Reviewer",vision:"Vision / OCR",speech:"Speech",
  embedding:"Embeddings",reranking:"Reranking",routing:"Routing","image-generation":"Image generation"
};
const dataNames:Record<RoleData,string>={
  "user-text":"User text","chat-history":"Chat history","source-excerpts":"Selected source excerpts",
  "model-output":"Model output",images:"Images",audio:"Audio"
};
const routeKey=(route:Pick<WorkRoute,"connectionId"|"modelId">)=>JSON.stringify([route.connectionId,route.modelId]);
const same=(a:WorkRoute,b:WorkRoute)=>a.accountGeneration===b.accountGeneration&&routeKey(a)===routeKey(b);

export function ModelRolesPanel(){
  const [role,setRole]=useState<ModelRole>("primary"),[specialists,setSpecialists]=useState(false);
  const [connections,setConnections]=useState<Connection[]>([]),[assigned,setAssigned]=useState<ModelRole[]>([]);
  const [draft,setDraft]=useState<RoleAssignment>(),[fallback,setFallback]=useState("");
  const [timeoutDraft,setTimeoutDraft]=useState<string>();
  const [busy,setBusy]=useState(false),[feedback,setFeedback]=useState(""),[error,setError]=useState("");
  const seq=useRef(0);
  useEffect(()=>{
    let active=true;
    Promise.all([api.listConnections(),api.listModelRoles()]).then(([c,a])=>{
      if(active){setConnections(c);setAssigned(a.filter(item=>!!item.route).map(item=>item.role));}
    }).catch(e=>{if(active)setError(e.message);});
    return()=>{active=false;};
  },[]);
  useEffect(()=>{
    let active=true;
    seq.current++;setDraft(undefined);setTimeoutDraft(undefined);setFeedback("");setError("");setFallback("");setBusy(false);
    api.getModelRole(role).then(a=>{if(active)setDraft(a);}).catch(e=>{if(active)setError(e.message);});
    return()=>{active=false;};
  },[role]);
  const choices=connections.filter(c=>c.health!=="unavailable"&&!c.needsCredential).flatMap(c=>c.models.map(m=>({
    key:routeKey({connectionId:c.id,modelId:m.id}),title:c.name+" · "+(m.name||m.id),connection:c.id,model:m.id
  })));
  async function choose(key:string,asFallback:boolean){
    const option=choices.find(c=>c.key===key);
    if(!draft||!option)return;
    const generation=++seq.current;
    setError("");setFeedback("");setBusy(true);
    try{
      const pin=await api.previewWorkRoute(option.connection,option.model);
      if(generation!==seq.current)return;
      if(asFallback){
        if((draft.route&&same(draft.route,pin))||draft.fallbacks.some(f=>same(f,pin)))throw Error("Choose a different fallback.");
        setDraft({...draft,fallbacks:[...draft.fallbacks,pin]});setFallback("");
      }else setDraft({...draft,route:pin,fallbacks:draft.fallbacks.filter(f=>!same(f,pin))});
    }catch(e){if(generation===seq.current)setError((e as Error).message);}
    finally{if(generation===seq.current)setBusy(false);}
  }
  async function check(){
    if(!draft)return;
    setBusy(true);setError("");setFeedback("");
    try{
      const pin=await api.previewModelRole(role,draft.version,draft.permittedData,draft.route??undefined);
      setFeedback(`Saved version ${pin.version} can route to ${pin.route.modelId} at ${pin.route.destination}. No inference was requested.`);
    }catch(e){setError((e as Error).message);}
    finally{setBusy(false);}
  }
  async function save(clear=false){
    if(!draft||busy)return;
    setBusy(true);setError("");setFeedback("");
    try{
      const {version,...fields}=draft;
      const timeoutMs=timeoutDraft===undefined?fields.limits.timeoutMs:Number(timeoutDraft);
      const limits={...fields.limits,timeoutMs};
      if(role==="primary"&&timeoutMs!==fields.limits.timeoutMs)limits.timeoutConfigured=true;
      const updated=await api.saveModelRole({...fields,limits,expectedVersion:version,route:clear?null:fields.route,fallbacks:clear?[]:fields.fallbacks});
      setDraft(updated);setTimeoutDraft(undefined);setFallback("");
      if(updated.role==="primary"){
        window.dispatchEvent(new Event("browser-chat-primary-changed"));
        window.dispatchEvent(new Event("browser-chat-context-changed"));
      }
      setAssigned(previous=>[...previous.filter(r=>r!==updated.role),...(updated.route?[updated.role]:[])]);
      setFeedback(updated.route?`Saved ${names[role]} assignment, version ${updated.version}.`:"Assignment cleared.");
    }catch(e){setError((e as Error).message);}
    finally{setBusy(false);}
  }
  return <section className="model-role-settings" aria-label="Model roles">
    <p>One model can fill several roles. A background role can run without opening another Chat tab.</p>
    <label>Model role<select aria-label="Model role" disabled={busy} value={role} onChange={e=>setRole(e.target.value as ModelRole)}>
      {coreModelRoles.map(r=><option key={r} value={r}>{names[r]}</option>)}
      {specialistModelRoles.filter(r=>specialists||assigned.includes(r)).map(r=><option key={r} value={r}>{names[r]}</option>)}
    </select></label>
    {!specialists&&<button onClick={()=>setSpecialists(true)}>Show specialist roles</button>}
    {draft&&<fieldset disabled={busy}>
      <label>Assigned model<select aria-label="Assigned model" value={draft.route?routeKey(draft.route):""} onChange={e=>void choose(e.target.value,false)}>
        <option value="" disabled>Choose a saved model</option>
        {draft.route&&!choices.some(c=>c.key===routeKey(draft.route!))&&<option value={routeKey(draft.route)} disabled>{draft.route.modelId} · unavailable</option>}
        {choices.map(c=><option value={c.key} key={c.key}>{c.title}</option>)}
      </select></label>
      {draft.route&&<p>{draft.route.protocol} · {draft.route.destination} · account pin <code>{draft.route.accountGeneration.slice(0,12)}</code></p>}
      <fieldset><legend>Permitted inputs</legend>{roleDataClasses.map(kind=><label className="work-permission" key={kind}>
        <input type="checkbox" checked={draft.permittedData.includes(kind)} onChange={e=>setDraft({...draft,permittedData:e.target.checked?[...draft.permittedData,kind]:draft.permittedData.filter(k=>k!==kind)})}/>
        {dataNames[kind]}</label>)}</fieldset>
      <div className="settings-grid">{([["maxInputBytes","Maximum input bytes"],["maxOutputTokens","Maximum output tokens"]] as const).map(([key,title])=>
        <label key={key}>{title}<input aria-label={title} type="number" min="1" value={draft.limits[key]||""} onChange={e=>setDraft({...draft,limits:{...draft.limits,[key]:Number(e.target.value)}})}/></label>)}
        <label>Role run timeout (ms)<input aria-label="Timeout (ms)" type="number" min={1} max={role==="primary"?MAX_CHAT_TIMEOUT_MS:300000} step={1}
          value={timeoutDraft??draft.limits.timeoutMs} onChange={e=>setTimeoutDraft(e.target.value)}/></label>
      </div>
      {role==="primary"&&<p>Set the wait for ordinary Chat under Chat wait time in General. Chat can inherit this role’s configured timeout when its wait uses model / General settings.</p>}
      <label>Fallback model<select aria-label="Fallback model" value={fallback} onChange={e=>setFallback(e.target.value)}>
        <option value="">Choose an alternate route</option>{choices.filter(c=>c.key!==(draft.route&&routeKey(draft.route))&&!draft.fallbacks.some(f=>routeKey(f)===c.key)).map(c=><option key={c.key} value={c.key}>{c.title}</option>)}
      </select></label>
      <button disabled={!draft.route||!fallback} onClick={()=>void choose(fallback,true)}>Add fallback</button>
      {draft.fallbacks.map(f=><p key={routeKey(f)}>{f.modelId} · {f.destination} · {f.accountGeneration.slice(0,12)} <button onClick={()=>setDraft({...draft,fallbacks:draft.fallbacks.filter(r=>r!==f)})}>Remove fallback</button></p>)}
      {["vision","speech",...specialistModelRoles].includes(role)&&<p>The assignment reserves a route. Its module must verify the required modality before processing an input.</p>}
      {role==="compaction"&&<p>Choose a model whose summaries preserve your decisions, corrections and open questions.</p>}
      <div className="panel-actions"><button className="primary" disabled={!draft.route} onClick={()=>void save()}>Save role</button>
        {draft.route&&draft.version>0&&<button onClick={()=>void check()}>Check saved route</button>}
        {draft.version>0&&<button onClick={()=>void save(true)}>Clear assignment</button>}</div>
    </fieldset>}
    {feedback&&<p role="status">{feedback}</p>}{error&&<p role="alert">{error}</p>}
  </section>;
}
