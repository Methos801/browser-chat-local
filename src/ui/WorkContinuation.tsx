import {useEffect,useRef,useState} from "react";
import type {Connection,WorkHandoffPreview,WorkHandoffSelection} from "../electron/ipc";
import type {WorkAnswerVersionView} from "../electron/workAnswerTypes";
import type {WorkCheckpointView} from "../electron/workCheckpointTypes";

const api=window.browserChat;
type Saved=(version:WorkAnswerVersionView)=>Promise<void>;

export function WorkContinuation({taskId,connections,onSaved}:{taskId:string;connections:Connection[];onSaved:Saved}){
  const [checkpoint,setCheckpoint]=useState<WorkCheckpointView>();
  const [error,setError]=useState("");
  useEffect(()=>{
    let request=0;
    async function refresh(){
      const id=++request;
      try{
        const view=await api.getWorkCheckpoint(taskId);
        if(request===id){setCheckpoint(view);setError("");}
      }catch(problem){if(request===id)setError((problem as Error).message);}
    }
    void refresh();
    const off=api.onWorkPreparationChanged(id=>{if(!id||id===taskId)void refresh();});
    return ()=>{request++;off();};
  },[taskId]);
  if(error)return <p role="alert">{error}</p>;
  if(!checkpoint)return null;
  return <Checkpoint key={checkpoint.packet.id} view={checkpoint} connections={connections} onSaved={onSaved} onNotes={setCheckpoint}/>;
}

function Checkpoint({view,connections,onSaved,onNotes}:{view:WorkCheckpointView;connections:Connection[];onSaved:Saved;onNotes:(next:WorkCheckpointView)=>void}){
  const p=view.packet;
  const [edit,setEdit]=useState(false),[choosing,setChoosing]=useState(false);
  const [decision,setDecision]=useState(""),[issue,setIssue]=useState(p.openQuestion??""),[statement,setStatement]=useState("");
  const [question,setQuestion]=useState(p.openQuestion??"");
  const [connectionId,setConnectionId]=useState(""),[modelId,setModelId]=useState("");
  const [preview,setPreview]=useState<WorkHandoffPreview>();
  useEffect(()=>()=>{if(preview)void api.discardWorkHandoff(preview.previewId).catch(()=>{});},[preview]);
  const [busy,setBusy]=useState(false),[error,setError]=useState("");
  const annotation=useRef<{key:string;id:string}|undefined>(undefined);
  const confirmation=useRef("");
  const routes=connections.filter(c=>c.health!=="unavailable"&&c.models.length);
  const models=routes.find(c=>c.id===connectionId)?.models??[];
  const available=models.some(model=>model.id===modelId);
  const statements=Array.from(new Set(p.output.markdown.split(/\r?\n/).map(s=>s.trim().replace(/^(?:[-*+]\s+|\d+\.\s+)/,""))
    .filter(s=>s.length>0&&s.length<=1024))).slice(0,64);
  const selection:WorkHandoffSelection={taskId:p.taskId,checkpointId:p.id,connectionId,modelId,question:question.trim()};
  function changeChoice(change:()=>void){
    change();setPreview(undefined);confirmation.current="";setError("");
  }
  async function annotate(){
    const notes={taskId:p.taskId,checkpointId:p.id,decision:decision.trim()||undefined,openQuestion:issue.trim()};
    const key=JSON.stringify(notes);
    if(annotation.current?.key!==key)annotation.current={key,id:crypto.randomUUID()};
    setBusy(true);setError("");
    try{onNotes(await api.annotateWorkCheckpoint({...notes,clientIntentId:annotation.current.id}));setEdit(false);}
    catch(problem){setError((problem as Error).message);}
    finally{setBusy(false);}
  }
  async function review(){
    setBusy(true);setError("");
    try{
      const approved=await api.previewWorkContinuation(selection);
      setPreview(approved);confirmation.current=crypto.randomUUID();
    }catch(problem){setPreview(undefined);setError((problem as Error).message);}
    finally{setBusy(false);}
  }
  async function submit(){
    if(!preview||!confirmation.current)return;
    setBusy(true);setError("");
    try{
      const saved=await api.continueWork({...selection,routeGeneration:preview.route.accountGeneration,
        previewId:preview.previewId,clientIntentId:confirmation.current});
      if(saved)await onSaved(saved);
      else setError("This continuation is already recorded. Check Answer activity for its outcome.");
    }catch(problem){setError((problem as Error).message);}
    finally{setBusy(false);}
  }
  return <section className="work-checkpoint" aria-label="Continuation checkpoint">
    <h2>Continue this assignment</h2>
    <p>Saved after answer version {p.output.sequence} from <strong>{p.output.route.modelId}</strong>.</p>
    {p.output.finishReason==="length"&&<p role="status">The saved answer is partial: the provider stopped at its output limit.</p>}
    {p.decisions.length>0&&<><h3>Accepted decisions</h3><ul>{p.decisions.map((d,i)=><li key={i}>{d}</li>)}</ul></>}
    {p.openQuestion&&<p><strong>Open question</strong><br/>{p.openQuestion}</p>}
    <details><summary>Checkpoint details</summary><dl>
      <dt>Source</dt><dd>{p.source.name} · lines {p.source.firstLine}–{p.source.lastLine} of {p.source.totalLines}<br/>{p.source.revisionId}</dd>
      <dt>Source coverage</dt><dd>{p.source.coverage.extractedLines} readable · {p.source.coverage.blankLines} blank · {p.source.coverage.skippedLines} skipped</dd>
      <dt>Completed work</dt><dd>{p.steps.map(step=>({prepare:"Prepare source",answer:"Save answer",check:"Check citations"})[step.id]).join(" · ")}</dd>
      <dt>Saved output</dt><dd>Version {p.output.sequence} · {p.output.sha256}</dd>
      <dt>Branch history</dt><dd>{p.prefix.count} messages · revision {p.prefix.branchRevision}</dd>
      <dt>Prior model destination</dt><dd>{p.output.route.destination}</dd>
      <dt>Outstanding effects</dt><dd>{view.livePending.length?view.livePending.map(e=>e.state).join(", "):"None recorded"}</dd>
      <dt>Checkpoint</dt><dd>{p.id}</dd>
    </dl></details>
    {!view.ready&&<p role="status">{view.reason}</p>}
    {view.livePending.length>0&&<p>Review outstanding effects in Answer activity.</p>}
    {!edit&&!choosing&&<div className="preparation-actions">
      <button disabled={!view.ready} onClick={()=>setEdit(true)}>Edit milestone notes</button>
      <button disabled={!view.ready} onClick={()=>setChoosing(true)}>Continue</button>
    </div>}
    {edit&&<fieldset disabled={busy||!view.ready}><legend>Milestone notes</legend>
      {statements.length>0&&<><label className="field">Use text from the saved answer
        <select value={statement} onChange={e=>setStatement(e.target.value)}><option value="">Choose a statement</option>
          {statements.map(s=><option key={s} value={s}>{s}</option>)}</select></label>
        <div className="preparation-actions"><button disabled={!statement} onClick={()=>setDecision(statement)}>Use as decision</button>
          <button disabled={!statement} onClick={()=>setIssue(statement)}>Use as open question</button></div></>}
      <label className="field">Accepted decision<textarea maxLength={1024} value={decision} onChange={e=>setDecision(e.target.value)}/></label>
      <label className="field">Open question<textarea maxLength={1024} value={issue} onChange={e=>setIssue(e.target.value)}/></label>
      <div className="preparation-actions"><button disabled={!decision.trim()&&issue.trim()===(p.openQuestion??"")} onClick={()=>void annotate()}>Save milestone notes</button>
        <button onClick={()=>setEdit(false)}>Cancel</button></div>
    </fieldset>}
    {choosing&&<fieldset disabled={busy||!view.ready}><legend>Continue with a model</legend>
      <label className="field">Continuation connection<select value={connectionId} onChange={e=>changeChoice(()=>{setConnectionId(e.target.value);setModelId("");})}>
        <option value="">Choose a connection</option>{routes.map(c=><option key={c.id} value={c.id}>{c.name}</option>)}</select></label>
      <label className="field">Continuation model<select value={modelId} onChange={e=>changeChoice(()=>setModelId(e.target.value))}>
        <option value="">Choose a model</option>{models.map(m=><option key={m.id} value={m.id}>{m.name??m.id}</option>)}</select></label>
      <label className="field">Next question<textarea value={question} maxLength={4096} onChange={e=>changeChoice(()=>setQuestion(e.target.value))}/></label>
      {!routes.length&&<p>Add or reconnect a model connection in Chat. This checkpoint is saved.</p>}
      {preview&&available&&<div className="work-handoff-review" aria-label="Handoff preview">
        <p>Send this question to <strong>{preview.route.modelId}</strong> at <span className="work-endpoint">{preview.route.destination}</span>.</p>
        <p>The request includes the assignment, accepted decisions, open question, previous exchange and selected evidence from {p.source.name}, lines {p.source.firstLine}–{p.source.lastLine}.</p>
        <details><summary>Previous exchange included</summary>{p.recent.map(turn=><p key={turn.messageId}><b>{turn.role}</b><br/>{turn.content}</p>)}</details>
      </div>}
      <div className="preparation-actions">
        {preview&&available?<button className="primary" onClick={()=>void submit()}>Confirm and continue</button>:
          <button disabled={!available||!question.trim()} onClick={()=>void review()}>Review handoff</button>}
        {error&&preview&&available&&<button onClick={()=>void review()}>Review handoff again</button>}
        <button onClick={()=>changeChoice(()=>setChoosing(false))}>Cancel</button>
      </div>
    </fieldset>}
    {error&&<p role="alert">{error}</p>}
  </section>;
}
