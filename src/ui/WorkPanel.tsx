import {useEffect,useRef,useState} from "react";
import type {Connection,FileMeta} from "../electron/ipc";
import {workSourceMimeType,type ChatOrigin,type WorkFolderSnapshot,type FolderSkipReason,type WorkPreparationView,type WorkRoute,type WorkSelectionView,type WorkTaskView} from "../electron/workTypes";
import {WORK_CAPTURE_MAX_BYTES} from "../electron/workSourceLimits";
import {WORK_FOLDER_LIMITS} from "../electron/workFolderTypes";
import {WorkAnswers} from "./WorkAnswers";
import {defaultPreparation,PreparationFields,WorkPreparationRules} from "./WorkPreparationRules";
import type {PreparationPin,PreparationPolicyDraft} from "../electron/preparationPolicyTypes";

const api=window.browserChat;

const folderSkip:Record<FolderSkipReason,string>={unsupported:"Unsupported file type",linked:"Linked file or folder",unreadable:"Could not read safely",
  name:"Unsupported path name",depth:"Folder depth limit",files:`${WORK_FOLDER_LIMITS.files}-file limit`,bytes:`${WORK_FOLDER_LIMITS.bytes.toLocaleString()}-byte snapshot limit`,"other-volume":"Different volume",
  "project-metadata":"Dependency or version-control folder skipped; choose it directly to include it",entries:`Some entries in this folder were not inspected within the ${WORK_FOLDER_LIMITS.entries.toLocaleString()}-entry scan limit`};
function FolderCoverage({folder}:{folder:WorkFolderSnapshot}){
  const incomplete=folder.skipped.some(item=>item.reason==="entries");
  return <section aria-label="Folder snapshot"><p><strong>{folder.name}</strong> · {folder.files.length} included · {incomplete?"Partial inventory; see skipped locations":folder.skipped.length+" skipped"}</p>
    <details><summary>Folder coverage</summary><p>A local snapshot of .txt and .md files, including nested folders. Up to {WORK_FOLDER_LIMITS.files} files, {WORK_FOLDER_LIMITS.bytes.toLocaleString()} bytes, {WORK_FOLDER_LIMITS.depth} nested folders and {WORK_FOLDER_LIMITS.entries.toLocaleString()} entries per selection.</p>
      <ul>{folder.files.map(f=><li key={f.relativePath}>{f.relativePath} · {f.size.toLocaleString()} bytes · {f.lastLine>=f.firstLine?"lines "+f.firstLine+"–"+f.lastLine:"empty file"}</li>)}</ul>
      {folder.skipped.length>0&&<><h4>Skipped entries</h4><ul>{folder.skipped.map((s,i)=><li key={i}>{s.relativePath} · {folderSkip[s.reason]}</li>)}</ul></>}
    </details></section>;
}

export function WorkspaceHeader({surface,onChange}:{surface:"Chat"|"Work";onChange:()=>void}){
  return <>
    <div className="brand"><span className="dot"/><div>Browser Chat<span className="brand-caption">Your model workspace</span></div></div>
    <nav className="workspace-nav" aria-label="Workspace">
      {(["Chat","Work"] as const).map(name=><button key={name} aria-pressed={name===surface} onClick={()=>{if(name!==surface)onChange();}}>{name}</button>)}
    </nav>
  </>;
}

const preparationState = {
  queued:"Queued",running:"Preparing source",success:"Prepared",partial:"Partial coverage",
  cancelled:"Preparation stopped",failed:"Preparation failed",denied:"Permission unavailable",
};
const skipReason:Record<string,string> = {
  "invalid-utf8":"Invalid UTF-8","binary-control":"Binary control character",
  "line-byte-limit":"Line exceeds the byte limit","unit-limit":"Line limit reached",
};

function SourcePreparation({initial,onSaved,connections}:{initial:WorkTaskView;onSaved:(task:WorkTaskView)=>void;connections:Connection[]}){
  const [task,setTask]=useState(initial);
  const [view,setView]=useState<WorkPreparationView>();
  useEffect(()=>setTask(initial),[initial]);
  const openedAt=useRef(Date.now());
  const announced=useRef<string|undefined>(undefined);
  const [notice,setNotice]=useState<{id:string;text:string}>();
  const [error,setError]=useState("");
  const [changing,setChanging]=useState(false);
  useEffect(()=>{
    let sequence=0;
    const refresh=()=>{
      const request=++sequence;
      void Promise.all([api.getWorkTask(initial.id),api.getWorkPreparation(initial.id)]).then(([current,job])=>{
        if(request!==sequence)return;
        if(current)setTask(current);
        setView(job);setError("");
        if(job?.effective?.notification==="in-app"&&job.receipt&&announced.current!==job.receipt.id&&Date.parse(job.receipt.finishedAt)>=openedAt.current&&
            (job.state==="success"||job.state==="partial")){
          const receipt=job.receipt.id;
          announced.current=receipt;
          const text=initial.source.name+(job.state==="success"?" is ready to review.":" has partial coverage.");
          setNotice(previous=>previous?.id===receipt?previous:{id:receipt,text});
        }
      }).catch(problem=>{if(request===sequence)setError(problem.message);});
    };
    const unsubscribe=api.onWorkPreparationChanged(id=>{if(!id||id===initial.id)refresh();});
    refresh();
    return()=>{sequence++;unsubscribe();};
  },[initial.id,initial.allowLocalPreparation,initial.route?.accountGeneration]);
  async function change(action:(id:string)=>Promise<void>){
    setChanging(true);
    try{await action(task.id);}
    catch(problem){setError((problem as Error).message);}
    finally{setChanging(false);}
  }
  const coverage=view?.coverage;
  return <section aria-label="Source preparation">
    <h2>Source preparation</h2>
    {notice&&<aside className="preparation-notice" aria-label="Preparation notification" role="status"><span>{notice.text}</span>
      <button aria-label="Dismiss preparation notification" onClick={()=>setNotice(undefined)}>Dismiss</button></aside>}
    <p>{task.allowLocalPreparation?"Local preparation allowed":"Local preparation requires approval"}</p>
    <p role="status">{view?preparationState[view.state]:task.prepareOnAttach?"Waiting for preparation":"Prepare when attached is off"}</p>
    {coverage&&<p>{coverage.totalLines} lines · {coverage.extractedLines} extracted · {coverage.blankLines} blank · {coverage.skippedLines} skipped</p>}
    {!!view?.skippedRanges?.length&&<ul>{view.skippedRanges.map(unit=><li key={unit.firstLine}>
      {unit.firstLine===unit.lastLine?"Line "+unit.firstLine:"Lines "+unit.firstLine+"–"+unit.lastLine}
      {" · "}{skipReason[unit.reason]??unit.reason}</li>)}</ul>}
    {!!view?.moreSkippedRanges&&<p>{view.moreSkippedRanges} additional skipped ranges.</p>}
    {view?.reason&&(!coverage||["unreadable","empty","blank"].includes(view.reading??""))&&<p>{view.reason}</p>}
    {view?.receipt&&<details><summary>Preparation receipt</summary><dl>
      <dt>Trigger</dt><dd>{{event:"Source attached",command:"Direct command",model:"Model request"}[view.origin.entry]}</dd><dt>Parser</dt><dd>{view.moduleId} {view.moduleVersion}</dd>
      <dt>Policy</dt><dd>{view.origin.preset} · revision {view.origin.policyRevision}</dd>
      <dt>Cause</dt><dd>{view.origin.causeId}</dd>
      <dt>Destination</dt><dd>Local</dd><dt>Usage</dt><dd>{view.receipt.bytesRead.toLocaleString()} bytes read · {view.receipt.modelCalls} model calls · {view.receipt.externalRequests} external requests</dd>
      <dt>Finished</dt><dd>{new Date(view.receipt.finishedAt).toLocaleString()}</dd>
      <dt>Source revision</dt><dd>{view.revisionId}</dd><dt>Receipt ID</dt><dd>{view.receipt.id}</dd>
    </dl></details>}
    {error&&<p role="alert">{error}</p>}
    <div className="preparation-actions">
      {(view?.state==="queued"||view?.state==="running")&&<button disabled={changing} onClick={()=>void change(api.cancelWorkPreparation)}>Stop preparation</button>}
      {task.prepareOnAttach&&<button disabled={changing} onClick={()=>void change(api.disableWorkBinding)}>Disable attachment binding</button>}
      {task.allowLocalPreparation&&<button disabled={changing} onClick={()=>void change(api.revokeWorkPreparation)}>Revoke local preparation</button>}
    </div>
    <WorkPreparationRules task={task} connections={connections} onExpiry={()=>void api.getWorkTask(task.id).then(current=>{if(current)onSaved(current);}).catch(problem=>setError(problem.message))}/>
  </section>;
}

function ReplaceSource({task,pins,onSaved}:{task:WorkTaskView;pins:PreparationPin[];onSaved:(task:WorkTaskView)=>void}){
  const [selected,setSelected]=useState<WorkSelectionView>();
  const [allow,setAllow]=useState(false),[bind,setBind]=useState(false);
  const [rules,setRules]=useState<PreparationPolicyDraft>();
  const preferenceEdited=useRef(false);
  const installed=rules??defaultPreparation(pins,bind);
  const [pending,setPending]=useState(false),[error,setError]=useState("");
  const intent=useRef<{key:string;id:string}|undefined>(undefined);
  async function pick(folder=false){
    setPending(true);setError("");
    try{
      const source=folder?await api.chooseWorkFolder():await api.chooseWorkSource();
      if(source){setSelected(source);if(!preferenceEdited.current){setAllow(true);setBind(true);}}
    }catch(problem){setError((problem as Error).message);}
    finally{setPending(false);}
  }
  async function replace(){
    if(!selected)return;
    const input={taskId:task.id,expectedRevisionId:task.source.revisionId,selectionId:selected.selectionId,
      allowLocalPreparation:allow,prepareOnAttach:allow&&bind,...(installed?{preparationPolicy:installed}:{})};
    const key=JSON.stringify(input);
    if(intent.current?.key!==key)intent.current={key,id:crypto.randomUUID()};
    setPending(true);setError("");
    try{onSaved(await api.replaceWorkSource({...input,clientIntentId:intent.current.id}));setSelected(undefined);}
    catch(problem){setError((problem as Error).message);}
    finally{setPending(false);}
  }
  return <div>
    <button disabled={pending} onClick={()=>void pick()}>Replace source</button>
    <button disabled={pending} onClick={()=>void pick(true)}>Replace with folder</button>
    {selected&&<fieldset className="replacement-review"><legend>Replacement source</legend>
      {selected.folder?<FolderCoverage folder={selected.folder}/>:<><strong>{selected.name}</strong> · {selected.size.toLocaleString()} bytes</>}
      <label className="work-permission"><input type="checkbox" checked={allow} disabled={pending} onChange={e=>{
        preferenceEdited.current=true;setAllow(e.target.checked);if(!e.target.checked)setBind(false);
      }}/>Allow local preparation</label>
      {!rules&&<label className="work-permission"><input type="checkbox" checked={bind} disabled={pending||!allow} onChange={e=>{preferenceEdited.current=true;setBind(e.target.checked);}}/>Prepare when attached</label>}
      {installed&&<details><summary>Preparation rules</summary><PreparationFields draft={installed} pins={pins} onChange={next=>{preferenceEdited.current=true;setRules(next);setBind(next.eventEnabled);}}/></details>}
      <div className="preparation-actions"><button disabled={pending} onClick={()=>void replace()}>Confirm replacement</button>
        <button disabled={pending} onClick={()=>{setSelected(undefined);void api.discardWorkSelection().catch(problem=>setError(problem.message));}}>Cancel replacement</button></div>
    </fieldset>}
    {error&&<p role="alert">{error}</p>}
  </div>;
}

function OriginDetails({origin}:{origin:ChatOrigin}) {
  return <details open><summary>Originating Chat · revision {origin.revision}</summary><dl>
    <dt>Conversation</dt><dd>{origin.sessionId}</dd><dt>Branch</dt><dd>{origin.branchId}</dd>
    <dt>Saved message</dt><dd>{origin.headMessageId}</dd>
  </dl></details>;
}

function AssignmentRoute({task,connections,onSaved}:{task:WorkTaskView;connections:Connection[];onSaved:(task:WorkTaskView)=>void}){
  const routes=connections.filter(c=>c.health!=="unavailable"&&c.models.length>0);
  const [connectionId,setConnectionId]=useState(routes[0]?.id??"");
  const connection=routes.find(c=>c.id===connectionId);
  const [modelId,setModelId]=useState(connection?.models[0]?.id??"");
  const [busy,setBusy]=useState(false),[error,setError]=useState("");
  async function bind(){
    setBusy(true);setError("");
    try {const route=await api.previewWorkRoute(connectionId,modelId);onSaved(await api.setWorkTaskRoute({taskId:task.id,route}));}
    catch(problem){setError((problem as Error).message);} finally {setBusy(false);}
  }
  if(task.route)return <><h2>Approved answer route</h2><p>{task.route.modelId}<br/><span className="work-endpoint">{task.route.destination}</span></p></>;
  return <><h2>Answer route</h2><p>Choose a model when you are ready to ask. Local preparation does not require one.</p>
    {routes.length>0?<div className="work-route"><label>Connection<select value={connectionId} disabled={busy} onChange={e=>{setConnectionId(e.target.value);setModelId(routes.find(c=>c.id===e.target.value)?.models[0]?.id??"");}}>
      {!connection&&<option value="">Choose a connection</option>}{routes.map(c=><option key={c.id} value={c.id}>{c.name}</option>)}</select></label>
      <label>Model<select value={modelId} disabled={busy} onChange={e=>setModelId(e.target.value)}>{connection?.models.map(m=><option key={m.id} value={m.id}>{m.name??m.id}</option>)}</select></label>
      <button disabled={busy||!connection||!connection.models.some(m=>m.id===modelId)} onClick={()=>void bind()}>Use model</button></div>:<p>Add or reconnect a model in Chat.</p>}
    {error&&<p role="alert">{error}</p>}</>;
}

function AssignmentDetails({task,connections,pins,onSaved,onOrigin}:{task:WorkTaskView;connections:Connection[];pins:PreparationPin[];
  onSaved:(task:WorkTaskView)=>void;onOrigin?:(origin:ChatOrigin)=>void}){
  return <section className="work-detail" aria-label="Saved assignment">
    <h1>{task.objective}</h1>
    {task.chatOrigin&&<><OriginDetails origin={task.chatOrigin}/>
      {onOrigin&&<button onClick={()=>onOrigin(task.chatOrigin!)}>Return to originating chat</button>}</>}
    <h2>Completion criterion</h2><p>{task.completionCriterion}</p>
    <h2>Selected source</h2>
    {task.source.folder?<FolderCoverage folder={task.source.folder}/>:<div className="work-file"><strong>{task.source.name}</strong><span>{task.source.size.toLocaleString()} bytes</span></div>}
    <ReplaceSource task={task} pins={pins} onSaved={onSaved}/>
    <AssignmentRoute task={task} connections={connections} onSaved={onSaved}/>
    <details><summary>Source revision</summary><dl><dt>Revision</dt><dd>{task.source.revisionId}</dd><dt>SHA-256</dt><dd>{task.source.sha256}</dd></dl></details>
    <SourcePreparation key={task.source.revisionId} initial={task} onSaved={onSaved} connections={connections}/>
    <WorkAnswers task={task} connections={connections}/>
  </section>;
}

export function WorkPanel({connections,initialConnection,onChat,origin,chatFiles,onOrigin,preferred}:{preferred?:WorkRoute;connections:Connection[];initialConnection:string|null;onChat:()=>void;
  origin?:ChatOrigin;chatFiles?:FileMeta[];onOrigin?:(origin:ChatOrigin)=>void}){
  const routes=connections.filter(connection=>connection.health!=="unavailable"&&connection.models.length>0);
  const [tasks,setTasks]=useState<WorkTaskView[]>([]);
  const [task,setTask]=useState<WorkTaskView>();
  const [loading,setLoading]=useState(true);
  const [objective,setObjective]=useState("");
  const [criterion,setCriterion]=useState("");
  const [source,setSource]=useState<WorkSelectionView>();
  const [draftOrigin,setDraftOrigin]=useState<ChatOrigin|undefined>(origin);
  const [chatFile,setChatFile]=useState<FileMeta>();
  const eligibleFiles=draftOrigin?(chatFiles??[]).filter(file=>{
    if (file.size>WORK_CAPTURE_MAX_BYTES) return false;
    try {workSourceMimeType(file.name);return true;} catch {return false;}
  }):[];
  const [prepare,setPrepare]=useState(false);
  const preferenceEdited=useRef(false);
  const [onAttach,setOnAttach]=useState(false);
  const [pins,setPins]=useState<PreparationPin[]>([]);
  const [rules,setRules]=useState<PreparationPolicyDraft>();
  const installed=rules??defaultPreparation(pins,onAttach);
  const [connectionId,setConnectionId]=useState(preferred?.connectionId??routes.find(route=>route.id===initialConnection)?.id??routes[0]?.id??"");
  const chooseLater=useRef(false);
  const connection=routes.find(item=>item.id===connectionId);
  const [model,setModel]=useState(preferred?.modelId??connection?.models[0]?.id??"");
  const [route,setRoute]=useState<WorkRoute>();
  const [routeError,setRouteError]=useState("");
  const [error,setError]=useState("");
  const [busy,setBusy]=useState(false);
  const intent=useRef<{signature:string;id:string}|undefined>(undefined);
  const draft=useRef(0);

  useEffect(()=>{
    let active=true;
    void Promise.all([api.listWorkTasks(),api.getWorkPreparationVersions()]).then(([saved,versions])=>{if(active){setTasks(saved);setTask(origin?undefined:saved[0]);setPins(versions);}})
      .catch(problem=>{if(active)setError(problem.message);}).finally(()=>{if(active)setLoading(false);});
    return()=>{active=false;draft.current++;void api.discardWorkSelection().catch(()=>{});};
  },[]);

  useEffect(()=>{
    if(chooseLater.current)return;
    const available=connections.filter(item=>item.health!=="unavailable"&&item.models.length);
    if(preferred?.connectionId===connectionId&&(!available.some(c=>c.id===connectionId)||model===preferred.modelId))return;
    const chosen=available.find(item=>item.id===connectionId)??available.find(item=>item.id===initialConnection)??available[0];
    setConnectionId(chosen?.id??"");
    setModel(current=>chosen?.models.some(item=>item.id===current)?current:chosen?.models[0]?.id??"");
  },[connections,connectionId,initialConnection]);

  useEffect(()=>{
    let active=true;
    setRoute(undefined);setRouteError("");
    if(connectionId&&model)void api.previewWorkRoute(connectionId,model)
      .then(value=>{if(active)setRoute(value);})
      .catch(problem=>{if(active)setRouteError(problem.message);});
    return()=>{active=false;};
  },[connectionId,model]);

  function resetDraft(){
    draft.current++;
    preferenceEdited.current=false;
    void api.discardWorkSelection().catch(problem=>setError(problem.message));
    setSource(undefined);setObjective("");setCriterion("");setPrepare(false);setOnAttach(false);setError("");
    setDraftOrigin(undefined);setChatFile(undefined);
    setRules(undefined);
    intent.current=undefined;
  }

  async function choose(from:"file"|"folder"|"chat"="file"){
    const fromChat=from==="chat";
    if(fromChat&&(!draftOrigin||!chatFile))return;
    const version=draft.current;
    setBusy(true);setError("");
    try{
      const selected=fromChat?await api.selectChatWorkSource(draftOrigin!,chatFile!):from==="folder"?await api.chooseWorkFolder():await api.chooseWorkSource();
      if(selected&&draft.current===version){setSource(selected);if(!preferenceEdited.current){setPrepare(true);setOnAttach(true);}}
    }catch(problem){if(draft.current===version)setError((problem as Error).message);}
    finally{if(draft.current===version)setBusy(false);}
  }

  async function create(){
    if(!source||busy)return;
    const input={objective:objective.trim(),completionCriterion:criterion.trim(),selectionId:source.selectionId,
      ...(route&&route.connectionId===connectionId&&route.modelId===model?{connectionId,modelId:model,routeGeneration:route.accountGeneration}:{}),allowLocalPreparation:prepare,prepareOnAttach:prepare&&onAttach,
      ...(installed?{preparationPolicy:installed}:{}),...(draftOrigin?{chatOrigin:draftOrigin}:{})};
    const signature=JSON.stringify(input);
    if(intent.current?.signature!==signature)intent.current={signature,id:crypto.randomUUID()};
    const version=draft.current;
    setBusy(true);setError("");
    try{
      const saved=await api.createWorkTask({...input,clientIntentId:intent.current.id});
      if(draft.current===version){
        setTask(saved);setTasks(current=>[saved,...current.filter(item=>item.id!==saved.id)]);
        setSource(undefined);
      }
    }catch(problem){if(draft.current===version)setError((problem as Error).message);}
    finally{if(draft.current===version)setBusy(false);}
  }

  return <div className="app work-workspace">
    <aside className="sidebar"><WorkspaceHeader surface="Work" onChange={onChat}/>
      <section className="section work-list">
        <div className="row-flex"><h3>Assignments</h3><button className="link right" disabled={busy||loading} onClick={()=>{resetDraft();setTask(undefined);}}>New assignment</button></div>
        {tasks.map(item=><button key={item.id} className="work-task-link" aria-current={task?.id===item.id?"page":undefined} disabled={busy}
          onClick={()=>{resetDraft();setTask(item);}}>{item.objective}</button>)}
      </section>
    </aside>
    <main className="work-main">
      {error&&<p role="alert">{error}</p>}
      {loading?<p role="status">Opening assignments…</p>:task?<AssignmentDetails key={task.id} task={task} connections={connections} pins={pins} onOrigin={onOrigin} onSaved={updated=>{
        setTask(current=>current?.id===updated.id?updated:current);setTasks(items=>items.map(item=>item.id===updated.id?updated:item));
      }}/>:<form className="work-detail"
        onSubmit={event=>{event.preventDefault();void create();}}>
        <h1>New assignment</h1>
        {draftOrigin&&<OriginDetails origin={draftOrigin}/>}
        <label className="field" htmlFor="work-objective">Objective</label>
        <textarea id="work-objective" required value={objective} onChange={event=>setObjective(event.target.value)} disabled={busy}/>
        <label className="field" htmlFor="work-criterion">Completion criterion</label>
        <textarea id="work-criterion" required value={criterion} onChange={event=>setCriterion(event.target.value)} disabled={busy}/>
        <h2>Source</h2>
        {source?.folder?<FolderCoverage folder={source.folder}/>:source&&<div className="work-file"><strong>{source.name}</strong><span>{source.size.toLocaleString()} bytes</span></div>}
        {draftOrigin&&eligibleFiles.length>0&&<div className="work-route">
          <label>Chat source<select disabled={busy} value={chatFile?.name??""} onChange={event=>setChatFile(eligibleFiles.find(file=>file.name===event.target.value))}>
            <option value="">Choose a Chat file</option>
            {eligibleFiles.map(file=><option key={file.name} value={file.name}>{file.name} · {file.size.toLocaleString()} bytes</option>)}
          </select></label>
          <button type="button" disabled={busy||!chatFile} onClick={()=>void choose("chat")}>Use selected Chat source</button>
        </div>}
        <button type="button" disabled={busy} onClick={()=>void choose()}>Choose source file</button>
        <button type="button" disabled={busy} onClick={()=>void choose("folder")}>Choose source folder</button>
        <label className="work-permission"><input type="checkbox" checked={prepare} disabled={busy} onChange={event=>{
          preferenceEdited.current=true;setPrepare(event.target.checked);if(!event.target.checked)setOnAttach(false);
        }}/>Allow local preparation</label>
        {!rules&&<label className="work-permission"><input type="checkbox" checked={onAttach} disabled={busy||!prepare} onChange={event=>{preferenceEdited.current=true;setOnAttach(event.target.checked);}}/>Prepare when attached</label>}
        {installed&&<details><summary>Preparation rules</summary>
          <fieldset disabled={busy}><legend>Source preparation</legend><PreparationFields draft={installed} pins={pins} onChange={next=>{
            preferenceEdited.current=true;setRules(next);setOnAttach(next.eventEnabled);
          }}/></fieldset></details>}
        <h2>Answer route</h2>
        {routes.length===0?<p>You can choose a model later. Add or reconnect one in Chat when ready.</p>:<>
          <div className="work-route"><label>Answer connection<select disabled={busy} value={connectionId} onChange={event=>{
            chooseLater.current=!event.target.value;
            setConnectionId(event.target.value);setModel(routes.find(item=>item.id===event.target.value)?.models[0]?.id??"");
          }}><option value="">Choose a model later</option>{connectionId&&!routes.some(r=>r.id===connectionId)&&<option value={connectionId}>Assigned connection unavailable</option>}{routes.map(item=><option key={item.id} value={item.id}>{item.name}</option>)}</select></label>
          <label>Answer model<select disabled={busy||!connection} value={model} onChange={event=>setModel(event.target.value)}>
            {model&&!connection?.models.some(m=>m.id===model)&&<option value={model}>{model} · unavailable</option>}{connection?.models.map(item=><option key={item.id} value={item.id}>{item.name??item.id}</option>)}</select></label></div>
          {route&&<p className="work-endpoint">Selected evidence may be sent to {route.destination} when you ask for an answer.</p>}
          {routeError&&<p role="status">{routeError} You can save this assignment and choose a model later.</p>}
        </>}
        <button className="primary" disabled={busy||!objective.trim()||!criterion.trim()||!source||!!(connectionId&&model&&!route&&!routeError)}>Create assignment</button>
      </form>}
    </main>
  </div>;
}
