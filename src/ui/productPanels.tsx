import { useEffect,useState,type ReactNode } from 'react';
import type { BrowserChatBridge,FileMeta } from '../electron/ipc';
import type { Skill,SkillDraft,ContextInfo } from '../electron/features';
import {ChatWaitTime} from "./ChatWaitTime";
const api=window.browserChat as BrowserChatBridge;
export function Sheet({title,onClose,children}:{title:string;onClose:()=>void;children:ReactNode}){
 useEffect(()=>{const previous=document.activeElement as HTMLElement|null;const panel=document.querySelector<HTMLElement>('[data-product-sheet]');panel?.querySelector<HTMLButtonElement>('button')?.focus();
 const key=(e:KeyboardEvent)=>{if(e.key==='Escape')onClose();if(e.key==='Tab'){const nodes=Array.from(panel?.querySelectorAll<HTMLElement>('button:not(:disabled),input:not(:disabled),textarea:not(:disabled),select:not(:disabled),a,summary')??[]).filter(node=>node.getClientRects().length>0);if(e.shiftKey&&document.activeElement===nodes[0]){e.preventDefault();nodes[nodes.length-1]?.focus();}else if(!e.shiftKey&&document.activeElement===nodes[nodes.length-1]){e.preventDefault();nodes[0]?.focus();}}};document.addEventListener('keydown',key);return()=>{document.removeEventListener('keydown',key);previous?.focus();};},[]);
 return <div className="settings-overlay" onClick={onClose}><section data-product-sheet className="settings-panel product-sheet" role="dialog" aria-modal="true" aria-label={title} onClick={e=>e.stopPropagation()}><header className="settings-title"><h2>{title}</h2><button onClick={onClose}>Close</button></header>{children}</section></div>;
}
export function SkillsPanel({onClose,onUse,selected}:{onClose:()=>void;onUse:(ids:string[]|undefined)=>void;selected:string[]|undefined}){
 const [skills,setSkills]=useState<Skill[]>([]),[search,setSearch]=useState(''),[draft,setDraft]=useState<SkillDraft|null>(null),[view,setView]=useState<Skill|null>(null),[creating,setCreating]=useState(false),[error,setError]=useState('');
 const [adding,setAdding]=useState(false),[linkImport,setLinkImport]=useState(false),[skillUrl,setSkillUrl]=useState(''),[loadingLink,setLoadingLink]=useState(false);
 const [name,setName]=useState(''),[description,setDescription]=useState(''),[instructions,setInstructions]=useState('');
 const refresh=()=>api.listSkills().then(setSkills);
 useEffect(()=>{void refresh().catch(e=>setError(e.message));},[]);
 useEffect(()=>{if(view||draft||creating||linkImport)document.querySelector<HTMLElement>('.editor-card')?.focus();},[view,draft,creating,linkImport]);
 const load=async(folder:boolean)=>{try{const result=await api.chooseSkillImport(folder);if(result){setDraft(result);setView(null);setCreating(false);setLinkImport(false);}setError('');}catch(e){setError((e as Error).message);}};
 return <Sheet title="Skills" onClose={onClose}>
  <p className="panel-intro">Give your assistant a useful way to work.</p>
  <div className="skills-toolbar"><div className="segmented"><button aria-pressed={selected===undefined} onClick={()=>{onUse(undefined);onClose();}}>Choose automatically</button><button aria-pressed={selected?.length===0} onClick={()=>{onUse([]);onClose();}}>Off for this chat</button></div><button onClick={()=>setAdding(!adding)}>Add skill</button></div>
  {error&&<p role="alert" className="setup-feedback">{error}</p>}
  {adding&&<div className="skill-add-options"><p>Import an existing workflow or write your own. You’ll review it before adding.</p><div className="panel-actions"><button onClick={()=>{setLinkImport(!linkImport);setDraft(null);setView(null);setCreating(false);}}>Paste skill link</button><button onClick={()=>void load(false)}>Import SKILL.md</button><button onClick={()=>void load(true)}>Import folder</button><button onClick={()=>{setCreating(true);setDraft(null);setView(null);setLinkImport(false);}}>Create skill</button></div></div>}
  {adding&&linkImport&&<div className="editor-card" tabIndex={-1}><label>Link to SKILL.md<input aria-label="Skill link" value={skillUrl} onChange={e=>setSkillUrl(e.target.value)} placeholder="https://github.com/owner/repo/blob/main/skill/SKILL.md"/></label><p>Paste a public file link. For skills with supporting files, import the downloaded folder.</p><button disabled={loadingLink||!skillUrl.trim()} onClick={()=>{setLoadingLink(true);setError('');void api.previewSkillUrl(skillUrl).then(value=>{setDraft(value);setView(null);setCreating(false);setLinkImport(false);}).catch(e=>setError(e.message)).finally(()=>setLoadingLink(false));}}>{loadingLink?'Reading skill…':'Review skill link'}</button></div>}
  {creating&&<div className="editor-card" tabIndex={-1}><label>Skill name<input aria-label="Skill name" value={name} onChange={e=>setName(e.target.value)} placeholder="my-workflow"/></label><label>Purpose<input aria-label="Skill purpose" value={description} onChange={e=>setDescription(e.target.value)} placeholder="What it does and when to use it"/></label><label>Instructions<textarea aria-label="Skill instructions" value={instructions} onChange={e=>setInstructions(e.target.value)}/></label><button onClick={()=>setCreating(false)}>Cancel</button><button className="primary" onClick={()=>{void api.previewSkill(`---\nname: ${JSON.stringify(name.toLowerCase().trim().replace(/\s+/g,'-'))}\ndescription: ${JSON.stringify(description)}\n---\n${instructions}`).then(value=>{setDraft(value);setCreating(false);}).catch(e=>setError(e.message));}}>Review skill</button></div>}
  {draft&&<div className="editor-card" tabIndex={-1}><span className="eyebrow">REVIEW BEFORE ADDING</span><h3>{draft.name}</h3><p>{draft.description}</p><p className="source-label">Source: {draft.source}</p><pre className="instructions-preview">{draft.instructions}</pre>{!!Object.keys(draft.resources??{}).length&&<p>{Object.keys(draft.resources!).length} reference/script files will be preserved. Scripts are not executed by this app.</p>}<p>Skill instructions do not grant tool, folder, credential, or network access.</p><div className="panel-actions"><button className="primary" onClick={()=>void api.addSkill(draft).then(()=>{setDraft(null);return refresh();}).catch(e=>setError(e.message))}>Add and enable skill</button><button onClick={()=>setDraft(null)}>Cancel import</button></div></div>}
  {view&&<div className="editor-card" tabIndex={-1}><h3>{view.name}</h3><p>{view.description}</p><pre className="instructions-preview">{view.instructions}</pre><p className="source-label">{view.source}</p><label className="toggle-label"><input type="checkbox" checked={view.enabled} aria-label={`Enable ${view.name}`} onChange={e=>{const enabled=e.target.checked;void api.toggleSkill(view.id,enabled).then(()=>{setView({...view,enabled});return refresh();}).catch(e=>setError(e.message));}}/>Available for automatic selection</label>{!view.builtIn&&<button className="danger" onClick={()=>void api.removeSkill(view.id).then(()=>{setView(null);return refresh();}).catch(e=>setError(e.message))}>Remove skill</button>}<button onClick={()=>setView(null)}>Hide instructions</button></div>}
  {!draft&&!view&&!creating&&!(adding&&linkImport)&&<><label className="sr-only" htmlFor="skill-search">Find skills</label><input id="skill-search" placeholder="Find a skill…" value={search} onChange={e=>setSearch(e.target.value)}/>
  <div className="skill-grid">{skills.filter(s=>(s.name+' '+s.description).toLowerCase().includes(search.toLowerCase())).map(skill=><article className="skill-card" key={skill.id}>
   <div className="card-heading"><h3>{skill.name}</h3><span className="skill-state">{selected?.includes(skill.id)?'Selected':skill.enabled?'Ready':'Paused'}</span></div><p>{skill.description}</p><div className="skill-row-actions"><button disabled={!skill.enabled} className="text-button" onClick={()=>{onUse([skill.id]);onClose();}}>Use in chat</button><button className="text-button" onClick={()=>setView(skill)}>Details</button></div>

  </article>)}</div></>}
 </Sheet>;
}
export {McpPanel} from './McpPanel';
export function ContextPanel({info,conversationId,branchId,onClose,onChanged,onRefresh}:{info:ContextInfo|null;conversationId:string|null;branchId?:string;onClose:()=>void;onChanged:()=>void;onRefresh?:()=>Promise<void>}){
 const [busy,setBusy]=useState(false),[feedback,setFeedback]=useState(''),[summary,setSummary]=useState(info?.summary??'');
 useEffect(()=>{setSummary(info?.summary??'');},[conversationId,branchId,info?.summary]);
 const [target,setTarget]=useState('');
 const [ready,setReady]=useState(false);
 useEffect(()=>{let open=true;api.getSettings().then(settings=>{if(open){
   setTarget(String(settings.automatic?(info?.requestedContextTokens??settings.contextTokens):settings.contextTokens));setReady(true);
 }}).catch(e=>{if(open)setFeedback(e.message);});return()=>{open=false;};},[]);
 async function applyContext(){
   if(!ready||busy)return;
   const value=Number(target);
   if(!Number.isSafeInteger(value)||value<2048||value>4194304){setFeedback('Choose a whole number from 2,048 to 4,194,304.');return;}
   setBusy(true);
   try{
     const settings=await api.updateSettings({kind:'context',contextTokens:value});
     window.dispatchEvent(new Event('browser-chat-context-changed'));
     setFeedback(`Context saved with a ${settings.maxOutputTokens.toLocaleString()}-token output allowance.`);
   }catch(e){setFeedback((e as Error).message);}finally{setBusy(false);}
 }
 return <Sheet title="Conversation context" onClose={onClose}><p>The model uses a working context. Your complete transcript stays in History.</p>{info&&<><div className="context-big">~{info.usedTokens.toLocaleString()} <span>of {info.limitTokens.toLocaleString()} tokens</span></div><progress max={100} value={info.percent}/><p>Includes estimated tool and instruction context; {info.reservedTokens.toLocaleString()} tokens are reserved for the answer and overhead. This is an estimate, not a precise tokenizer reading.</p>{!!info.recapReplacedMessages&&<p>A saved recap replaces {info.recapReplacedMessages} earlier messages and may omit details.</p>}{!!info.summarizedMessages&&<p>Automatic excerpts include text from {info.summarizedMessages} earlier messages and may omit details.</p>}{!!info.omittedMessages&&<p>{info.omittedMessages} earlier messages are omitted from this model context without excerpts.</p>}{info.usedTokens+info.reservedTokens>info.limitTokens?<p role="status">This input and answer allowance exceed the effective context.</p>:!info.recapReplacedMessages&&!info.summarizedMessages&&!info.omittedMessages&&<p>Earlier messages currently fit in the working context.</p>}</>}
 <label>Working context tokens (Chat and Work)<input aria-label="Chat context tokens" type="number" min={2048} max={4194304} disabled={!ready||busy} value={target} onChange={e=>setTarget(e.target.value)}/></label>
 <button disabled={!ready||busy||!target} onClick={()=>void applyContext()}>Apply context</button>
 {info&&<p>Effective context: {info.limitTokens.toLocaleString()} tokens. Model maximum: {info.advertisedContextTokens?.toLocaleString()??'unreported'}. Loaded context: {info.loadedContextTokens?.toLocaleString()??'unreported'}.
 {info.loadedContextTokens!==undefined&&info.loadedContextTokens<(info.requestedContextTokens??0)&&' Increase the loaded context in your model server, then refresh here.'}
 {info.roleInputBytes!==undefined&&` This primary role also limits each request to ${info.roleInputBytes.toLocaleString()} bytes.`}</p>}
 {onRefresh&&<button disabled={busy} onClick={()=>{setBusy(true);void onRefresh().then(()=>{onChanged();setFeedback('Model information refreshed.');}).catch(e=>setFeedback(e.message)).finally(()=>setBusy(false));}}>Refresh model information</button>}
 <ChatWaitTime info={info}/>
 <button className="primary" disabled={busy||!conversationId} onClick={()=>{setBusy(true);setFeedback('Checking earlier replies for compaction…');void api.compactConversation(conversationId!,branchId).then(result=>{setSummary(result.summary);setFeedback(result.summary);onChanged();}).catch(e=>setFeedback(e.message)).finally(()=>setBusy(false));}}>{busy?'Compacting…':'Compact now'}</button>
 {conversationId&&<button className="link" disabled={busy} onClick={()=>void api.clearCompaction(conversationId,branchId).then(()=>{setSummary('');setFeedback('Saved compaction cleared. Automatic context limits still apply.');onChanged();}).catch(e=>setFeedback(e.message))}>Clear saved recap</button>}
 {summary&&<details open><summary>Working recap</summary><pre className="instructions-preview">{summary}</pre></details>}<p role="status">{feedback}</p></Sheet>;
}
interface FilesProps { id?:string; branchId?:string; onClose:()=>void }

export function FilesPanel(props:FilesProps){
  return <BranchFilesPanel key={JSON.stringify([props.id,props.branchId])} {...props}/>;
}

function BranchFilesPanel({id,branchId,onClose}:FilesProps){
  const [legacy,setLegacy] = useState(false);
  return <Sheet title="Files & outputs" onClose={onClose}>
    {id && <button aria-pressed={legacy} onClick={()=>setLegacy(!legacy)}>{legacy ? 'Show this chat' : 'Show earlier unassigned files'}</button>}
    <ScopedFileList key={String(legacy)} id={id} branchId={branchId} legacy={legacy}/>
  </Sheet>;
}

function ScopedFileList({id,branchId,legacy}:Omit<FilesProps,'onClose'>&{legacy:boolean}){
  const [files,setFiles] = useState<FileMeta[]>([]);
  const [feedback,setFeedback] = useState('');
  const scope = legacy ? undefined : id;
  const scopeBranch = scope ? branchId : undefined;
  const refresh = () => api.listFiles(scope,scopeBranch).then(setFiles);
  useEffect(()=>{
    let current = true;
    api.listFiles(scope,scopeBranch).then(rows=>{if(current)setFiles(rows);})
      .catch(error=>{if(current)setFeedback(error.message);});
    return ()=>{current=false;};
  },[scope,scopeBranch]);
  return <>
    <p>{scope ? `Attachments and generated files for this ${scopeBranch ? 'branch' : 'conversation'}.` : 'Earlier unassigned files. Assign a file to a chat to make it available there.'}</p>
    {files.map(file=><article className="server-card" key={file.name}>
      <h3>{file.name}</h3><p>{Math.max(1,Math.round(file.size/1024))} KB · {file.type}</p>
      <div className="panel-actions">
        <button onClick={()=>void api.openScratchFile(file.name,scope,file,scopeBranch).catch(e=>setFeedback(e.message))}>Open</button>
        {legacy&&id&&<button onClick={()=>void api.assignLegacyFile(file.name,id,branchId).then(refresh).catch(e=>setFeedback(e.message))}>Assign to this chat</button>}
        <button onClick={()=>void api.saveScratchFile(file.name,scope,file,scopeBranch).then(p=>{if(p)setFeedback(`Saved to ${p}`);}).catch(e=>setFeedback(e.message))}>Save a copy</button>
        <button className="danger" onClick={()=>void api.deleteFile(file.name,scope,scopeBranch).then(refresh).catch(e=>setFeedback(e.message))}>Remove</button>
      </div></article>)}
    {!files.length && <p>No files in this view.</p>}
    <p role="status">{feedback}</p>
  </>;
}
