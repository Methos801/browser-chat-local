import {useEffect,useRef,useState} from "react";
import ReactMarkdown from "react-markdown";
import type {WorkCitationEvidence} from "../electron/answerTypes";
import type {WorkAnswerVersionView} from "../electron/workAnswerTypes";
import type {WorkTaskView} from "../electron/workTypes";
import type {Connection} from "../electron/ipc";
import {WorkContinuation} from "./WorkContinuation";

const api=window.browserChat;
type AnswerState=Awaited<ReturnType<typeof api.getWorkAnswerState>>;

function SavedMarkdown({version,onCitation}:{version:WorkAnswerVersionView;onCitation:(locator:string)=>void}){
  const locators=new Set(version.checks.flatMap(record=>record.check.citations.map(c=>c.locator)));
  const markdown=version.markdown.replace(/\[L[1-9]\d*(?:-L[1-9]\d*)?\]/g,locator=>
    locators.has(locator)?"["+locator+"](#work-cite-"+locator.slice(1,-1)+")":locator);
  return <div className="work-markdown"><ReactMarkdown components={{
    a:({href,children})=>{
      const locator=href?.startsWith("#work-cite-")?"["+href.slice(11)+"]":"";
      return locators.has(locator)?<button className="link source-citation" onClick={()=>onCitation(locator)}>{children}</button>:<span>{children}</span>;
    },
    img:({alt})=><span>{alt??"Image reference"}</span>,
  }}>{markdown}</ReactMarkdown></div>;
}

function Artifact({version,onUpdate}:{version:WorkAnswerVersionView;onUpdate:(saved:WorkAnswerVersionView)=>void}){
  const [cited,setCited]=useState<WorkCitationEvidence>();
  const [error,setError]=useState(""),[savedPath,setSavedPath]=useState(""),[checking,setChecking]=useState(false);
  const last=version.checks[0];
  const budget=version.budget;
  const verifyIntent=useRef<string|undefined>(undefined);
  async function check(){
    if(checking)return;
    const id=verifyIntent.current??(verifyIntent.current=crypto.randomUUID());
    setChecking(true);setError("");
    try{onUpdate(await api.checkWorkAnswer(version.taskId,version.id,id));verifyIntent.current=undefined;}
    catch(problem){setError((problem as Error).message);}
    finally{setChecking(false);}
  }
  async function open(locator:string){
    setError("");setCited(undefined);
    try{setCited(await api.getWorkCitation(version.taskId,version.id,locator));}
    catch(problem){setError((problem as Error).message);}
  }
  async function saveCopy(){
    setError("");
    try{const file=await api.saveWorkMarkdown(version.taskId,version.id);if(file)setSavedPath(file);}
    catch(problem){setError((problem as Error).message);}
  }
  return <article aria-label="Saved Markdown answer">
    <p><strong>{version.fileName}</strong> · {version.route.modelId}</p>
    {version.finishReason==="length"&&<p role="status">Partial answer: the provider stopped at its output limit.</p>}
    {version.stale&&<p role="status">The source has changed. This answer uses an earlier revision.</p>}
    <SavedMarkdown version={version} onCitation={locator=>void open(locator)}/>
    {cited&&<aside className="work-cited" aria-label="Cited source evidence">
      <strong>{version.source.name} {cited.citation.locator}</strong>
      {cited.lines.map(line=><p key={line.unitId}><b>{line.unitId}{line.member&&" · "+line.member.relativePath+(line.member.firstLine?" · line "+line.member.firstLine:" · file header")}</b> {line.status==="extracted"?line.text:line.reason??line.status}</p>)}
      {!cited.citation.valid&&<p>{cited.citation.reason}</p>}
      <small>{version.revisionId}</small>
    </aside>}
    {last&&<p role="status">{last.check.status==="valid"?"Citations resolve to the saved source.":last.check.status==="missing"?"The answer has no source citations.":"Some citations could not be verified."} Compare each claim with its cited text to assess support.</p>}
    {!version.canReviewSource&&<p>Local access to the cited source revision has been revoked.</p>}
    <div className="preparation-actions"><button disabled={checking||!version.canReviewSource} onClick={()=>void check()}>Check saved answer</button>
      <button onClick={()=>void saveCopy()}>Save Markdown copy</button></div>
    {savedPath&&<p role="status">Saved to {savedPath}</p>}
    {error&&<p role="alert">{error}</p>}
    <details><summary>Answer provenance and checks</summary><dl>
      <dt>Version</dt><dd>{version.sequence} · {version.id}</dd>
      {budget&&<>
        <dt>Context for this answer</dt>
        <dd>{budget.contextTokens.toLocaleString()} effective tokens · {budget.inputTokens.toLocaleString()} estimated input
          {budget.configuredContextTokens!==undefined&&` · ${budget.configuredContextTokens.toLocaleString()} app target`}
          {budget.loadedContextTokens!==undefined&&` · ${budget.loadedContextTokens.toLocaleString()} loaded at the server`}</dd>
        <dt>Output for this answer</dt>
        <dd>{budget.outputTokens.toLocaleString()} tokens requested
          {budget.configuredOutputTokens!==undefined&&` · ${budget.configuredOutputTokens.toLocaleString()} ${budget.automaticLimits?"automatic target":"manual setting"}`}
          {budget.modelOutputTokens!==undefined&&` · ${budget.modelOutputTokens.toLocaleString()} model maximum`}
          {budget.primaryOutputTokens!==undefined&&` · ${budget.primaryOutputTokens.toLocaleString()} primary role maximum`}</dd>
      </>}
      <dt>Markdown SHA-256</dt><dd>{version.sha256}</dd>
      <dt>Evidence</dt><dd>{version.source.name} · lines {version.read.firstLine}–{version.read.lastLine} of {version.read.totalLines}<br/>{version.revisionId}</dd>
      <dt>Model destination</dt><dd>{version.route.destination}</dd>
    </dl>
    {version.checks.map(check=><p key={check.id}>{check.origin==="draft"?"Initial citation check":"On-demand citation check"} · {check.check.status} · {new Date(check.createdAt).toLocaleString()}</p>)}
    {version.stale&&version.canReviewSource&&<button onClick={()=>void api.revokeWorkCitationAccess(version.taskId,version.id).catch(problem=>setError(problem.message))}>Revoke access to this earlier source revision</button>}
    </details>
  </article>;
}

export function WorkAnswers({task,connections}:{task:WorkTaskView;connections:Connection[]}){
  const [state,setState]=useState<AnswerState>();
  const [version,setVersion]=useState<WorkAnswerVersionView>();
  const [total,setTotal]=useState(0),[first,setFirst]=useState(1),[last,setLast]=useState(1);
  const [question,setQuestion]=useState(""),[busy,setBusy]=useState(false),[error,setError]=useState("");
  const [portion,setPortion]=useState("whole");
  const folder=task.source.folder;
  const wholeStart=folder?.files[0]?.headerLine??1;
  const selected=useRef<string|undefined>(undefined),sequence=useRef(0),rangeEdited=useRef(false);
  const offset=useRef(0);
  const intent=useRef<{key:string;id:string}|undefined>(undefined);
  async function refresh(){
    const n=++sequence.current;
    const [current,preparation,savedTask]=await Promise.all([api.getWorkAnswerState(task.id,offset.current),api.getWorkPreparation(task.id),api.getWorkTask(task.id)]);
    const id=selected.current??current.versions[0]?.id;
    const artifact=id?await api.getWorkAnswerVersion(task.id,id):undefined;
    if(n!==sequence.current)return;
    setState(current);setVersion(artifact);
    const count=savedTask?.allowLocalPreparation&&preparation?.revisionId===task.source.revisionId&&preparation.coverage?.extractedLines
      ?preparation.coverage.totalLines:0;
    setTotal(count);
    if(!rangeEdited.current)setLast(Math.max(1,count));
  }
  useEffect(()=>{
    let active=true;
    rangeEdited.current=false;setFirst(wholeStart);setTotal(0);setPortion("whole");
    const update=()=>{void refresh().catch(problem=>{if(active)setError(problem.message);});};
    const off=api.onWorkPreparationChanged(id=>{if(!id||id===task.id)update();});
    update();return()=>{active=false;sequence.current++;off();};
  },[task.id,task.source.revisionId,task.allowLocalPreparation]);
  const missingOverview=folder!==undefined&&portion==="overview"&&!folder.overview.length;
  const chosenRange=!missingOverview&&Number.isSafeInteger(first)&&Number.isSafeInteger(last)&&first>=1&&first<=last&&last<=total;
  const modelAvailable=connections.some(c=>c.id===task.route?.connectionId&&c.health!=="unavailable"&&c.models.some(m=>m.id===task.route?.modelId));
  const ask=async()=>{
    if(!state||!task.route||!modelAvailable||!chosenRange||busy||state.activeRunId||!question.trim())return;
    const data={taskId:task.id,branchId:state.branchId,expectedRevision:state.headRevision,revisionId:task.source.revisionId,
      routeGeneration:task.route.accountGeneration,question:question.trim(),firstLine:first,lastLine:last};
    const key=JSON.stringify(data);
    if(intent.current?.key!==key)intent.current={key,id:crypto.randomUUID()};
    setBusy(true);setError("");
    try{
      const result=await api.askWorkQuestion({...data,clientIntentId:intent.current.id});
      if(result){offset.current=0;selected.current=result.id;setVersion(result);setQuestion("");}
    }catch(problem){setError((problem as Error).message);}
    finally{try{await refresh();}catch(problem){setError((problem as Error).message);}setBusy(false);}
  };
  return <section aria-label="Source-grounded answers" className="work-answers">
    <h2>Ask about this source</h2>
    {task.route&&!modelAvailable&&<p role="status">The assigned model is unavailable. Reconnect it in Chat to ask.</p>}
    {total>0?<form onSubmit={event=>{event.preventDefault();void ask();}}>
      <label className="field" htmlFor="work-question">Question</label>
      <textarea id="work-question" value={question} maxLength={4096} onChange={e=>setQuestion(e.target.value)} disabled={busy}/>
      {folder&&<><label className="field">Folder evidence<select value={portion} onChange={e=>{
        const selected=e.target.value;setPortion(selected);rangeEdited.current=true;
        const file=folder.files.find(f=>f.relativePath===selected);
        if(file){setFirst(file.headerLine);setLast(Math.min(file.lastLine,total));}
        else if(selected==="overview"){setFirst(1);setLast(Math.max(1,folder.overview.length));}
        else if(selected==="whole"){setFirst(wholeStart);setLast(total);}
      }}><option value="whole">Whole folder snapshot</option><option value="overview">Folder overview</option><option value="range">Custom line range</option>
        {folder.files.map(f=><option key={f.relativePath} value={f.relativePath}>{f.relativePath}</option>)}</select></label>
        {portion==="overview"&&<><p>{folder.overview.length} representative excerpts from {new Set(folder.overview.map(s=>s.relativePath)).size} of {folder.files.length} files. Longer excerpts are shortened to 300 bytes.</p>
          <details><summary>Overview evidence</summary><ul>{folder.overview.map(s=><li key={s.line}>{s.relativePath} · line {s.sourceLine}{s.truncated?" (excerpt)":""} · [L{s.line}]</li>)}</ul></details></>}
      </>}
      <div className="work-lines">
        <label>From line <input type="number" min={1} max={total} value={first||""} onChange={e=>{rangeEdited.current=true;setPortion("range");setFirst(e.target.valueAsNumber);}}/></label>
        <label>Through line <input type="number" min={1} max={total} value={last||""} onChange={e=>{rangeEdited.current=true;setPortion("range");setLast(e.target.valueAsNumber);}}/></label>
      </div>
      <p className="work-endpoint">{missingOverview?"This folder has no readable overview excerpts. Check folder coverage or select a different source.":chosenRange?(task.route?"Send the question, assignment and lines "+first+"–"+last+" of "+total+" to "+task.route.modelId+" at "+task.route.destination+". The request is subject to the model’s context allowance.":"Choose an answer model above to ask about these lines."):"Choose a valid consecutive line range from this source."}</p>
      <button className="primary" disabled={!modelAvailable||!question.trim()||!chosenRange||busy||!state||!!state.activeRunId}>Ask and save Markdown</button>
    </form>:<p>Prepare a readable source revision to ask a question.</p>}
    {state?.activeRunId&&<button onClick={()=>void api.cancelWorkAnswer(task.id,state.activeRunId!).catch(problem=>setError(problem.message))}>Stop answer</button>}
    {error&&<p role="alert">{error}</p>}
    {!!state?.versions.length&&<><h2>Saved answers</h2>
      <label>Answer version <select value={version?.id??""} onChange={e=>{selected.current=e.target.value;void refresh().catch(problem=>setError(problem.message));}}>
        {state.versions.map(v=><option key={v.id} value={v.id}>Version {v.sequence} · {v.question}</option>)}</select></label>
      {state.totalVersions>25&&<div className="preparation-actions">{[-25,25].map(step=><button key={step}
        disabled={offset.current+step<0||offset.current+step>=state.totalVersions} onClick={()=>{
          offset.current+=step;selected.current=undefined;void refresh().catch(problem=>setError(problem.message));
        }}>{step<0?"Newer versions":"Earlier versions"}</button>)}</div>}
    </>}
    {version&&<Artifact key={version.id+String(version.stale)+String(version.canReviewSource)} version={version} onUpdate={setVersion}/>}
    {!!state?.totalVersions&&<WorkContinuation taskId={task.id} connections={connections} onSaved={async saved=>{
      offset.current=0;selected.current=saved.id;setVersion(saved);await refresh();
    }}/>}
    {!!state?.activity?.length&&<details open={state.activity.some(run=>run.effects.some(e=>e.state==="unknown"&&!e.reconciliation))||undefined}>
      <summary>Answer activity</summary>{state.activity.map(run=><div key={run.runId}><strong>{run.state}</strong>
        {run.rolePin&&<p>Role {run.rolePin.role} · version {run.rolePin.version} · requested {run.rolePin.route.modelId} · reported {run.reportedModel??"unknown"}</p>}
        {run.effects.map(effect=><p key={effect.key}>{effect.operation} · {effect.state} · {effect.destination}
          {effect.state==="unknown"&&(effect.reconciliation?<span> · {effect.reconciliation.verifiedBy==="local-artifact"?"Verified from the saved Markdown and checkpoint":"Observed "+effect.reconciliation.outcome}</span>:<>
            <br/>{effect.reason} {(["confirmed","no-effect"] as const).map(outcome=><button key={outcome}
              onClick={()=>void api.reconcileWorkAnswerEffect(task.id,run.runId,effect.key,outcome).catch(problem=>setError(problem.message))}>
              {outcome==="confirmed"?"I verified completion":"I verified no effect"}</button>)}</>)}</p>)}
      </div>)}</details>}
  </section>;
}
