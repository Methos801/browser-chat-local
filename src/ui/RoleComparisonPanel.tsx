import {useEffect,useRef,useState} from "react";
import type {RoleAssignment} from "../electron/modelRoleTypes";
import type {BroadcastComparison,ConflictNote,RoleReviewPanelView,RoleReviewView} from "../electron/roleComparisonTypes";
import type {RunActivity} from "../electron/runTypes";
import type {WorkRoute} from "../electron/workTypes";
import {Sheet} from "./productPanels";

const api=window.browserChat;
const prose={whiteSpace:"pre-wrap",overflowWrap:"anywhere"} as const;
interface Props {sessionId:string;branchId:string;messageId?:string;expectedRevision?:number;onClose:()=>void}
const routeKey=(r:WorkRoute)=>JSON.stringify([r.connectionId,r.modelId,r.destination,r.accountGeneration]);
const detail=(error:unknown)=>error instanceof Error?error.message:String(error);

function Attribution({route,actual}:{route?:WorkRoute;actual?:string}){
  return <dl><dt>Requested model</dt><dd>{route?.modelId??"Not recorded"}</dd>
    {route&&<><dt>Destination</dt><dd>{route.destination}</dd></>}
    <dt>Reported model</dt><dd>{actual??"Not reported"}</dd></dl>;
}
function Usage({run}:{run?:RunActivity}){
  const model=run?.effects.find(effect=>effect.kind==="model");
  if(!run)return null;
  return <p>{model?.elapsedMs!==undefined?model.elapsedMs+" ms":"Elapsed time unknown"} · {model?.inputTokens??"Unknown"} input tokens
    {" · "}{model?.outputTokens??"Unknown"} output tokens · Cost unknown{model?.state==="unknown"?" · Provider outcome unknown":""}</p>;
}
function ConflictForm({notes,evidence,record}:{notes:ConflictNote[];evidence:string;record:(quote:string,reason:string,intent:string)=>Promise<void>}){
  const [quote,setQuote]=useState(""),[reason,setReason]=useState(""),[busy,setBusy]=useState(false),[error,setError]=useState("");
  const previous=useRef<{body:string;id:string}|undefined>(undefined);
  async function submit(){
    if(busy||!quote.trim()||!reason.trim())return;
    const body=JSON.stringify([quote,reason]);
    if(previous.current?.body!==body)previous.current={body,id:crypto.randomUUID()};
    setBusy(true);setError("");
    try{await record(quote,reason,previous.current.id);setQuote("");setReason("");previous.current=undefined;}
    catch(problem){setError(detail(problem));}finally{setBusy(false);}
  }
  return <section aria-label="Source conflicts">
    {notes.map(note=><article key={note.id}><h4>Unresolved source conflict</h4><blockquote style={prose}>{note.evidenceQuote}</blockquote>
      <p style={prose}>{note.reason}</p><small>Recorded by you · {new Date(note.createdAt).toLocaleString()}</small></article>)}
    {evidence.trim()&&<details><summary>Record a source conflict</summary>
      <label className="field">Evidence passage<textarea value={quote} onChange={e=>setQuote(e.target.value)} maxLength={4096}/></label>
      <label className="field">Reason for conflict<textarea value={reason} onChange={e=>setReason(e.target.value)} maxLength={4096}/></label>
      {quote&&!evidence.includes(quote)&&<p>Copy an exact passage from the selected evidence.</p>}
      <button disabled={busy||!quote.trim()||!reason.trim()||!evidence.includes(quote)} onClick={()=>void submit()}>Save unresolved conflict</button>
    </details>}
    {error&&<p role="alert">{error}</p>}
  </section>;
}
function Review({sessionId,branchId,messageId,expectedRevision,onClose}:Props&{messageId:string}) {
  const [assistance,setAssistance]=useState<"reviewer"|"worker">("reviewer");
  const [panel,setPanel]=useState<RoleReviewPanelView>(),[role,setRole]=useState<RoleAssignment>(),[runs,setRuns]=useState<RunActivity[]>([]);
  const [routeChoice,setRouteChoice]=useState<string>(),[live,setLive]=useState(false),[checking,setChecking]=useState(true);
  const [question,setQuestion]=useState(""),[evidence,setEvidence]=useState(""),[problem,setProblem]=useState(""),[loadingError,setLoadingError]=useState("");
  const [submitting,setSubmitting]=useState(false),[offset,setOffset]=useState(0),[refresh,setRefresh]=useState(0);
  const intent=useRef<{fingerprint:string;id:string}|undefined>(undefined);
  useEffect(()=>{
    let active=true,timer:ReturnType<typeof setTimeout>|undefined;
    async function read(){
      try{
        const [saved,assignment,activity]=await Promise.all([api.getRoleReview(sessionId,branchId,messageId,offset),api.getModelRole(assistance),api.runActivity(sessionId,branchId)]);
        if(!active)return;
        setPanel(saved);setRole(assignment);setRuns(activity);setLoadingError("");
        if(submitting||saved.reviews.some(r=>r.state==="pending"))timer=setTimeout(read,350);
      }catch(error){if(active)setLoadingError(detail(error));}
    }
    void read();
    return()=>{active=false;clearTimeout(timer);};
  },[sessionId,branchId,messageId,offset,submitting,refresh,assistance]);
  const choices=role?[...(role.route?[role.route]:[]),...role.fallbacks]:[];
  const selected=choices.find(candidate=>routeKey(candidate)===(routeChoice??(role?.route?routeKey(role.route):"")));
  const selectedKey=selected?routeKey(selected):"";
  useEffect(()=>{
    let active=true;
    setLive(false);setChecking(!!selected);
    if(selected)void api.previewWorkRoute(selected.connectionId,selected.modelId).then(current=>{
      if(active)setLive(routeKey(current)===selectedKey);
    }).catch(()=>{if(active)setLive(false);}).finally(()=>{if(active)setChecking(false);});
    return()=>{active=false;};
  },[selectedKey]);
  const worker=assistance==="worker",roleLabel=worker?"Worker":"Reviewer";
  const required=worker?["user-text","source-excerpts"]:["user-text","model-output","source-excerpts"];
  const authorized=role?.role===assistance&&required.every(kind=>role.permittedData.some(value=>kind===value));
  async function request(){
    if(!role||!selected||!panel||submitting||expectedRevision===undefined||!live||!authorized)return;
    const input={sessionId,branchId,messageId,role:assistance,expectedRevision,roleVersion:role.version,route:selected,question,evidence};
    const fingerprint=JSON.stringify(input);
    if(intent.current?.fingerprint!==fingerprint)intent.current={fingerprint,id:crypto.randomUUID()};
    setSubmitting(true);setProblem("");setOffset(0);
    try{await api.requestRoleReview({...input,clientIntentId:intent.current.id});}
    catch(error){setProblem(detail(error));}finally{setSubmitting(false);setRefresh(v=>v+1);}
  }
  async function stop(review:RoleReviewView){
    try{await api.stopRun(sessionId,branchId,review.runId);setRefresh(v=>v+1);}catch(error){setProblem(detail(error));}
  }
  return <Sheet title="Review answer" onClose={onClose}>
    {panel&&<><h3>Selected answer</h3><p style={prose}>{panel.lead.text}</p><Attribution route={panel.lead.requestedRoute} actual={panel.lead.reportedModel}/></>}
    <label className="field">Assistance role<select value={assistance} disabled={submitting} onChange={e=>{setAssistance(e.target.value==="worker"?"worker":"reviewer");setRole(undefined);setRouteChoice(undefined);}}>
      <option value="reviewer">Reviewer</option><option value="worker">Worker</option></select></label>
    {role&&!choices.length?<p>Assign a {assistance} in Settings to request {worker?"a finding":"a critique"}.</p>:
      <fieldset disabled={submitting}><legend>{worker?"Request a worker finding":"Request a bounded critique"}</legend>
        <label className="field">{roleLabel} route<select value={selectedKey} onChange={e=>setRouteChoice(e.target.value)}>
          <option value="">Choose a {assistance}</option>{choices.map(candidate=><option key={routeKey(candidate)} value={routeKey(candidate)}>
            {candidate.modelId} · {candidate.destination}{role?.route&&routeKey(candidate)===routeKey(role.route)?"":" · approved fallback"}</option>)}</select></label>
        {selected&&role&&<p>{selected.destination} · Role revision {role.version} · {role.limits.maxInputBytes.toLocaleString()} input bytes
          {" · "}{role.limits.maxOutputTokens} output tokens · {role.limits.timeoutMs/1000} s timeout</p>}
        {selected&&!checking&&!live&&<p>{roleLabel} route unavailable. Review its connection or choose an approved fallback.</p>}
        {role&&!authorized&&<p>{worker?"The worker needs permission for user text and selected evidence.":"The reviewer needs permission for user text, model output and selected evidence."}</p>}
        <label className="field">{worker?"Worker question":"Review question"}<textarea maxLength={4096} value={question} onChange={e=>setQuestion(e.target.value)}/></label>
        <label className="field">Selected evidence<textarea maxLength={32768} value={evidence} onChange={e=>setEvidence(e.target.value)}/></label>
        <p>{worker?"The worker receives this question and this evidence.":"The reviewer receives the selected answer, this question and this evidence."}</p>
        <button disabled={!live||!authorized||!panel||!question.trim()||!evidence.trim()||expectedRevision===undefined||panel.reviews.some(r=>r.state==="pending")}
          onClick={()=>void request()}>{worker?"Ask worker":"Request critique"}</button>
      </fieldset>}
    {panel?.reviews.map(review=><article key={review.runId}><h3>{review.pin.role==="worker"?"Worker finding":"Reviewer critique"}</h3>
      <p role="status">{review.state==="pending"?"In progress":review.state} · Verification open</p>
      <Attribution route={review.pin.route} actual={review.reportedModel}/><Usage run={runs.find(r=>r.runId===review.runId)}/>
      <h4>{review.pin.role==="worker"?"Worker question":"Review question"}</h4><p style={prose}>{review.question}</p><h4>Selected evidence</h4><blockquote style={prose}>{review.evidence}</blockquote>
      {review.text&&<p style={prose}>{review.text}</p>}
      {review.state==="pending"&&<button onClick={()=>void stop(review)}>Stop review</button>}
      {review.state==="completed"&&<ConflictForm notes={review.notes} evidence={review.evidence} record={async(quote,reason,clientIntentId)=>{
        await api.recordReviewConflict({sessionId,branchId,runId:review.runId,evidenceQuote:quote,reason,clientIntentId});setRefresh(v=>v+1);
      }}/>}
    </article>)}
    {panel&&panel.total>16&&<nav aria-label="Saved critiques"><button disabled={offset===0} onClick={()=>setOffset(Math.max(0,offset-16))}>Newer critiques</button>
      <button disabled={offset+16>=panel.total} onClick={()=>setOffset(offset+16)}>Older critiques</button></nav>}
    {(problem||loadingError)&&<p role="alert">{problem||loadingError}</p>}
  </Sheet>;
}
function Broadcast({sessionId,branchId,onClose}:Props) {
  const [view,setView]=useState<BroadcastComparison>(),[problem,setProblem]=useState("");
  const [refresh,setRefresh]=useState(0);
  useEffect(()=>{
    let current=true,timer:ReturnType<typeof setTimeout>|undefined;
    const until=Date.now()+30000;
    async function read(){
      try{const group=await api.getBroadcastComparison(sessionId,branchId);
        if(!current)return;setView(group);setProblem(group?"":"This branch has no saved broadcast comparison.");
        if(Date.now()<until&&group?.recipients.some(r=>["unsubmitted","awaiting-result","running"].includes(r.state)))timer=setTimeout(read,750);
      }catch(error){if(current)setProblem(detail(error));}
    }
    void read();return()=>{current=false;clearTimeout(timer);};
  },[sessionId,branchId,refresh]);
  return <Sheet title="Broadcast comparison" onClose={onClose}>
    {view&&<><h3>Shared prompt</h3><p style={prose}>{view.prompt}</p><h3>Selected evidence</h3>
      {view.evidence?<blockquote style={prose}>{view.evidence}</blockquote>:<p>No evidence was selected for this broadcast.</p>}
      <p role="status">Verification open · {view.wording==="identical"?"The recorded answers have identical wording.":view.wording==="different"?"The recorded answers differ.":"There are too few complete answers to compare every recipient."}</p>
      {view.recipients.some(r=>["unsubmitted","awaiting-result","running"].includes(r.state))&&<button onClick={()=>setRefresh(n=>n+1)}>Refresh results</button>}
      {view.recipients.map(member=><article key={member.sessionId}><h3>{member.route.modelId}</h3><Attribution route={member.route} actual={member.reportedModel}/>
        <p>{member.state}</p>{member.answer&&<p style={prose}>{member.answer}</p>}
        {member.truncated&&<p>Showing the first 32,768 characters. The full response is saved in its result branch.</p>}</article>)}
      {view.differences.map(difference=><section key={difference.comparedSessionId}><h3>First difference in wording · line {difference.line}</h3>
        <h4>{view.recipients.find(r=>r.sessionId===difference.baselineSessionId)?.route.modelId}</h4><blockquote style={prose}>{difference.baselineExcerpt||"(empty)"}</blockquote>
        <h4>{view.recipients.find(r=>r.sessionId===difference.comparedSessionId)?.route.modelId}</h4><blockquote style={prose}>{difference.comparedExcerpt||"(empty)"}</blockquote>
      </section>)}
      <ConflictForm notes={view.notes} evidence={view.evidence} record={async(quote,reason,clientIntentId)=>{
        setView(await api.recordBroadcastConflict({sessionId,branchId,groupDigest:view.groupDigest,evidenceQuote:quote,reason,clientIntentId}));
      }}/>
    </>}
    {problem&&<p role="alert">{problem}</p>}
  </Sheet>;
}
export function RoleComparisonPanel(props:Props) {
  const key=JSON.stringify([props.sessionId,props.branchId,props.messageId]);
  return props.messageId?<Review key={key} {...props} messageId={props.messageId}/>:<Broadcast key={key} {...props}/>;
}
