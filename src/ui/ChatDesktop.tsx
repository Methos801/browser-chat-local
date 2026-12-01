import {useEffect, useRef, useState, type ComponentType} from "react";
import {flushSync} from "react-dom";
import type {ChatBroadcastGroup, ChatPaneLayout} from "../electron/chatPaneTypes";
import type {ChatOrigin,WorkRoute} from "../electron/workTypes";
import type {Connection,FileMeta} from "../electron/ipc";
import {PaneWriter} from "../electron/chatPaneClient";
import {WorkPanel} from "./WorkPanel";

const api=window.browserChat;

export interface PaneHost {
  writer:PaneWriter;
  visible:boolean;
  closing:boolean;
  navigating:boolean;
  anchor?:ChatOrigin;
  match?:{session:string;branch:string;message:string};
  consumeMatch:()=>void;
  consumeAnchor:()=>void;
  broadcast?:string;
  acknowledgeBroadcast:()=>void;
  changeTitle:(title:string)=>void;
  changed:()=>void;
  work:(connections:Connection[],activeId:string|null,origin?:ChatOrigin,files?:FileMeta[])=>void;
  open:(sessionId:string,branchId?:string,messageId?:string|null)=>Promise<void>;
  openDraft:(route:WorkRoute)=>Promise<void>;
  active:(running:boolean)=>void;
}
function BroadcastDialog({cancel,sent}:{cancel:()=>void;sent:(group:ChatBroadcastGroup)=>void}){
  const [connections,setConnections]=useState<Connection[]>([]);
  const [selected,setSelected]=useState<string[]>([]);
  const [prompt,setPrompt]=useState(""),[context,setContext]=useState(""),[error,setError]=useState(""),[busy,setBusy]=useState(false);
  const intent=useRef<{key:string;id:string}|undefined>(undefined);
  useEffect(()=>{api.listConnections().then(setConnections).catch(e=>setError(e.message));},[]);
  const choices=connections.filter(c=>c.health!=="unavailable").flatMap(c=>c.models.map(m=>({key:JSON.stringify([c.id,m.id]),c,m})));
  async function send(){
    setBusy(true);
    try{
      const recipients=await Promise.all(selected.map(k=>{const item=choices.find(x=>x.key===k)!;return api.previewWorkRoute(item.c.id,item.m.id);}));
      const key=JSON.stringify([prompt,context,recipients]);
      if(intent.current?.key!==key)intent.current={id:crypto.randomUUID(),key};
      const group=await api.createChatBroadcast({clientIntentId:intent.current.id,prompt,context,recipients});
      sent(group);
    }catch(e){setError((e as Error).message);}
    finally{setBusy(false);}
  }
  return <div className="settings-backdrop"><section className="settings-panel" role="dialog" aria-label="Broadcast prompt">
    <h2>Broadcast prompt</h2>
    <label className="field">Prompt<textarea value={prompt} onChange={e=>setPrompt(e.target.value)} /></label>
    <label className="field">Selected context<textarea value={context} onChange={e=>setContext(e.target.value)} /></label>
    <fieldset disabled={busy}><legend>Send a separate copy to each selected model</legend>
      {choices.map(({key,c,m})=><label className="work-permission" key={key}><input type="checkbox" checked={selected.includes(key)}
        disabled={selected.length>=4&&!selected.includes(key)} onChange={e=>setSelected(s=>e.target.checked?[...s,key]:s.filter(k=>k!==key))}/>
        {m.name??m.id} · {c.name}</label>)}
    </fieldset>
    {error&&<p role="alert">{error}</p>}
    <button onClick={cancel} disabled={busy}>Cancel</button> <button className="primary" disabled={busy||!prompt.trim()||!selected.length} onClick={()=>void send()}>Send to selected models</button>
  </section></div>;
}
type WorkSelection={preferred?:WorkRoute;connections:Connection[];activeId:string|null;origin?:ChatOrigin;files?:FileMeta[]};
export function ChatDesktop({Pane}:{Pane:ComponentType<PaneHost>}){
  const [layout,setLayout]=useState<ChatPaneLayout>();
  const displayedLayout=useRef<ChatPaneLayout|undefined>(undefined);
  const [writers,setWriters]=useState<Record<string,PaneWriter>>({});
  const [titles,setTitles]=useState<Record<string,string>>({});
  const [runs,setRuns]=useState<Record<string,boolean>>({});
  const [broadcasts,setBroadcasts]=useState<Record<string,string>>({});
  const [anchors,setAnchors]=useState<Record<string,ChatOrigin>>({});
  const [matches,setMatches]=useState<Record<string,{session:string;branch:string;message:string}>>({});
  const [work,setWork]=useState<WorkSelection>();
  const [dialog,setDialog]=useState(false),[error,setError]=useState("");
  const [closingPane,setClosingPane]=useState<string>();
  const [navigating,setNavigating]=useState(false);
  const navigationQueue=useRef(Promise.resolve());
  const writersRef=useRef(writers);
  useEffect(()=>api.onFlushChatDrafts(async()=>{
    await Promise.all(Object.values(writersRef.current).map(writer=>writer.flush()));
  }),[]);
  async function refresh(force?:string[]){
    const next=await api.getChatPaneLayout();
    if(!next.panes.length){
      const blank=await api.openChatDraft();
      const old=localStorage.getItem("browserChat.skills");
      if(old){
        let skills:unknown;
        try{skills=JSON.parse(old);}catch{/* Previously malformed renderer settings fall back to automatic selection. */}
        if(Array.isArray(skills)&&skills.every(id=>typeof id==="string"))
          await api.saveChatPane({paneId:blank.id,sessionId:null,branchId:null,expectedRevision:blank.revision,patch:{skillIds:skills}});
      }
      return show(await api.getChatPaneLayout(),[blank.id]);
    }
    await show(next,force);
  }
  const navigation=useRef(0);
  async function show(next:ChatPaneLayout,force:string[]=[]){
    const sequence=++navigation.current;
    const ids=new Set([next.activePaneId,next.splitPaneId,...force].filter((id):id is string=>!!id));
    for(const id of ids){
      const existing=writersRef.current[id];
      const summary=next.panes.find(p=>p.id===id);
      if(!summary)continue;
      if(!existing||existing.saved.revision<summary.revision){
        await existing?.flush();
        const pane=await api.getChatPane(id);
        if(!existing||existing.saved.revision!==pane.revision)writersRef.current={...writersRef.current,[id]:new PaneWriter(pane,api)};
      }
    }
    const previous=displayedLayout.current;
    const leaving=[previous?.activePaneId,previous?.splitPaneId]
      .filter((id):id is string=>!!id&&id!==next.activePaneId&&id!==next.splitPaneId);
    // A picker event already in flight can arrive while the layout IPC is pending.
    await Promise.all(leaving.map(id=>writersRef.current[id]?.flush()));
    if(sequence!==navigation.current)return;
    const openIds=new Set(next.panes.map(p=>p.id));
    writersRef.current=Object.fromEntries(Object.entries(writersRef.current).filter(([id])=>openIds.has(id)));
    displayedLayout.current=next;
    flushSync(()=>{setWriters(writersRef.current);setLayout(next);});
  }
  useEffect(()=>{void refresh().catch(e=>setError(e.message));},[]);
  async function navigate(fn:()=>Promise<unknown>){
    setNavigating(true);
    const run=navigationQueue.current.then(async()=>{
      await Promise.all(Object.values(writersRef.current).map(w=>w.flush()));
      await fn();
    });
    const settled=run.then(()=>{},()=>{});
    navigationQueue.current=settled;
    try{await run;}
    finally{if(navigationQueue.current===settled)setNavigating(false);}
  }
  function open(id:string,branch?:string,message?:string|null){
    return navigate(async()=>{
      const pane=await api.openChatPane(id,branch);
      if(message&&pane.branchId){
        const match={session:id,branch:pane.branchId,message};
        setMatches(prev=>({...prev,[pane.id]:match}));
      }
      await refresh([pane.id]);
    });
  }
  function openDraft(route:WorkRoute){
    return navigate(async()=>{
      const pane=await api.openChatDraft();
      await api.saveChatPane({paneId:pane.id,sessionId:null,branchId:null,expectedRevision:pane.revision,patch:{route}});
      await refresh([pane.id]);
    });
  }
  async function action(fn:()=>Promise<unknown>){
    try{setError("");await navigate(fn);}
    catch(e){setError((e as Error).message);}
  }
  function closeTab(id:string){
    setClosingPane(id);
    void action(async()=>show(await writersRef.current[id].close(()=>api.closeChatPane(id))))
      .finally(()=>setClosingPane(undefined));
  }
  function focusSplitPane(id:string){
    if(navigating||id!==layout?.splitPaneId)return;
    // Focusing the other visible pane keeps both composers mounted.
    void api.selectChatPane(id).then(next=>show(next)).catch(e=>setError(e.message));
  }
  async function split(){
    if(!layout)return;
    if(layout.splitPaneId){await show(await api.splitChatPane(null));return;}
    const original=layout.activePaneId;
    let peer=layout.panes.find(p=>p.id!==original)?.id;
    if(!peer){peer=(await api.openChatDraft()).id;if(original)await api.selectChatPane(original);}
    await show(await api.splitChatPane(peer));
  }
  async function sent(group:ChatBroadcastGroup){
    const [first,second]=group.recipients;
    await api.selectChatPane(first.paneId);await api.splitChatPane(second?.paneId??null);
    const ids=group.recipients.map(r=>r.paneId);
    await refresh(ids);
    setBroadcasts(value=>({...value,...Object.fromEntries(ids.map(id=>[id,group.groupId]))}));
    setDialog(false);
  }
  async function back(origin:ChatOrigin){
    const pane=await api.openChatPane(origin.sessionId,origin.branchId);
    setAnchors(prev=>({...prev,[pane.id]:origin}));
    await refresh([pane.id]);setWork(undefined);
  }
  return <div className="chat-desktop">
    {error&&<p role="alert">{error}</p>}
    {!work&&layout&&<nav className="pane-tabs" aria-label="Chat navigation">
      <div role="tablist" aria-label="Chat tabs">{layout.panes.map((p,i)=><button key={p.id} role="tab" disabled={navigating} aria-selected={layout.activePaneId===p.id}
        aria-controls={'view-'+p.id} onClick={()=>void action(async()=>show(await api.selectChatPane(p.id)))}>{p.title||titles[p.id]||p.draftPreview||("Chat "+(i+1))}</button>)}</div>
      <button disabled={navigating} onClick={()=>void action(async()=>{await api.openChatDraft();await refresh();})}>New tab</button>
      <button disabled={navigating} onClick={()=>void action(split)}>{layout.splitPaneId?"Close split":"Split view"}</button>
      <button disabled={navigating} onClick={()=>setDialog(true)}>Broadcast</button>
      {layout.panes.length>1&&<button disabled={navigating||!!closingPane||!!runs[layout.activePaneId!]} onClick={()=>closeTab(layout.activePaneId!)}>Close tab</button>}
    </nav>}
    <div className={"pane-grid"+(layout?.splitPaneId?" pane-split":"")} hidden={!!work}>
      {layout?.panes.filter(p=>writers[p.id]&&(p.id===layout.activePaneId||p.id===layout.splitPaneId||runs[p.id]||broadcasts[p.id])).map(p=>{
        const visible=p.id===layout.activePaneId||p.id===layout.splitPaneId;
        return <section key={p.id} id={'view-'+p.id} className={'chat-pane'+(p.id===layout.activePaneId?' focused-pane':'')}
          data-pane-id={p.id} onPointerDownCapture={()=>focusSplitPane(p.id)}
          onFocusCapture={()=>focusSplitPane(p.id)} aria-label={p.title||titles[p.id]||"Chat pane"} hidden={!visible} inert={closingPane===p.id}>
          <Pane key={writers[p.id].instance} writer={writers[p.id]} visible={visible&&!work} closing={closingPane===p.id} navigating={navigating} anchor={anchors[p.id]} consumeAnchor={()=>setAnchors(current=>{const next={...current};delete next[p.id];return next;})} broadcast={broadcasts[p.id]} acknowledgeBroadcast={()=>
            setBroadcasts(prev=>{const next={...prev};delete next[p.id];return next;})}
            match={matches[p.id]} consumeMatch={()=>setMatches(current=>{const next={...current};delete next[p.id];return next;})} openDraft={openDraft}
            changed={()=>void refresh().catch(e=>setError(e.message))} open={open}
            changeTitle={title=>setTitles(prev=>prev[p.id]===title?prev:{...prev,[p.id]:title})}
            active={running=>setRuns(prev=>prev[p.id]===running?prev:{...prev,[p.id]:running})}
            work={(connections,activeId,origin,files)=>void action(async()=>{
              const primary=await api.getModelRole("primary");
              setWork({connections,activeId,origin,files,preferred:primary.route??undefined});
            })}/>
        </section>;
      })}
    </div>
    {work&&<WorkPanel connections={work.connections} initialConnection={work.activeId} preferred={work.preferred} origin={work.origin} chatFiles={work.files} onOrigin={o=>void action(()=>back(o))} onChat={()=>setWork(undefined)} />}
    {dialog&&<BroadcastDialog cancel={()=>setDialog(false)} sent={g=>void action(()=>sent(g))}/>}
  </div>;
}
