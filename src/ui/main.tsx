import {ModelRolesPanel} from "./ModelRolesPanel";
import {RoleComparisonPanel} from "./RoleComparisonPanel";
import {ChatRouteDialog} from "./ChatRouteDialog";
import {ChatDesktop,type PaneHost} from "./ChatDesktop";
import type {ChatOrigin,WorkRoute} from "../electron/workTypes";
import type {ChatEditFiles,ChatPanePatch} from "../electron/chatPaneTypes";
import { ChatAccessPanel } from "./ChatAccessPanel";
import { RunActivityPanel } from "./RunActivityPanel";
import { WorkspaceHeader } from "./WorkPanel";
import ReactMarkdown from "react-markdown";
import remarkGfm from "remark-gfm";
import {ChatWaitTime} from "./ChatWaitTime";
import {MAX_CHAT_TIMEOUT_MS} from "../electron/services/chatTimeout";
import { SkillsPanel,McpPanel,ContextPanel,FilesPanel,Sheet } from "./productPanels";
import type { ContextInfo } from "../electron/features";
import type { BranchSnapshot } from "../electron/branchTypes";
import { useEffect, useLayoutEffect, useRef, useState } from "react";
import { flushSync } from "react-dom";
import { createRoot } from "react-dom/client";
import type {
  BrowserChatBridge,
  ChatEvent,
  ChatMessage,
  ChatRequest,
  Connection,
  Conversation,
  FileMeta,
  ImagePart,
  ModelInfo,
  MachineInfo,
  ModelConnectionInput,
  AppSettings,
  GeneralSettingsLimits,
  SettingsUpdate,
  Fact,
} from "../electron/ipc";

const api = (window as unknown as { browserChat: BrowserChatBridge }).browserChat;

/* ----------------------------- types ------------------------------ */

type LocalMessage = ChatMessage & { id: string; attachments?:BranchSnapshot["messages"][number]["attachments"] };

function uid() {
  return Math.random().toString(36).slice(2, 10);
}

/* ----------------------------- App -------------------------------- */

function App(host:PaneHost) {
  const {writer}=host;
  const initial=useRef(writer.saved).current;
  const [ready,setReady]=useState(false);
  const [pinnedRoute,setPinnedRoute]=useState<WorkRoute|null>(initial.route);
  const [routeEdit,setRouteEdit]=useState<{id:string;model:string}>();
  const [review,setReview]=useState<{sessionId:string;branchId:string;expectedRevision:number;messageId?:string}>();
  const [inComparison,setInComparison]=useState(false);
  const [historic,setHistoric]=useState<ChatOrigin>();
  const region=useRef<HTMLDivElement>(null);
  const scroll=useRef(initial.scrollTop);
  const [scrollTop,setScrollTop]=useState(initial.scrollTop);
  const [connections, setConnections] = useState<Connection[]>([]);
  const [activeId, setActiveId] = useState<string | null>(initial.route?.connectionId??null);
  const activeConnection=connections.find(connection=>connection.id===activeId);
  const models=activeConnection?.models??[];
  const [modelId, setModelId] = useState<string>(initial.route?.modelId??"");
  const [status, setStatus] = useState<string>(initial.error||initial.status);

  const [conversations, setConversations] = useState<Conversation[]>([]);
  const [convId, setConvId] = useState<string | null>(initial.sessionId);
  const [messages, setMessages] = useState<LocalMessage[]>([]);
  const [branch, setBranch] = useState<BranchSnapshot>();
  const [editTarget, setEditTarget] = useState<string|undefined>(initial.editTarget??undefined);

  const [input, setInput] = useState(initial.draft);
  const [attachments, setAttachments] = useState<Array<{ name: string; type: string; data: ArrayBuffer }>>(initial.attachments);
  const draftVersion = useRef(0);
  const pendingPicks = useRef(new Set<object>());
  const [pickingFiles, setPickingFiles] = useState(false);
  const loadingHistory = useRef(false);
  const [switchingBranch,setSwitchingBranch]=useState(false);
  const pendingConversation = useRef<Promise<string> | null>(null);
  const pendingSend = useRef<{id:string;text:string;attachments:typeof attachments;retry:boolean;forkAt?:string;request:ChatRequest;editFiles?:ChatEditFiles}|undefined>(undefined);
  const [files, setFiles] = useState<FileMeta[]>([]);
  const [streaming, setStreaming] = useState(false);
  const activeRun=useRef<{session:string;branch:string;run:string}|undefined>(undefined);
  const pendingBroadcast=useRef<{group:string;pane:string}|undefined>(undefined);
  const stopRequested=useRef(false);
  const imagePreparation=useRef<AbortController|undefined>(undefined);
  const [showRuns,setShowRuns]=useState(false);
  const [machine, setMachine] = useState<MachineInfo | null>(null);
  const [showAccess, setShowAccess] = useState(false);
  const [showSettings,setShowSettings] = useState(false);
  const [settingsSection,setSettingsSection] = useState<"General"|"Memory"|"Tools">("General");
  const [showSkills,setShowSkills] = useState(false),[showFiles,setShowFiles]=useState(false),[showContext,setShowContext]=useState(false);
  const [contextInfo,setContextInfo]=useState<ContextInfo|null>(null),[contextVersion,setContextVersion]=useState(0);
  const [skillIds,setSkillIds]=useState<string[]|undefined>(initial.skillIds??undefined);
  const [activeSkills,setActiveSkills]=useState<{id:string;name:string}[]>([]);
  const [activity,setActivity]=useState<string[]>([]);
  const [lastError,setLastError]=useState(!!initial.error);
  const [draftSaveError,setDraftSaveError]=useState("");
  const [elapsed,setElapsed]=useState(0);



  const previousFields=useRef<ChatPanePatch>({draft:initial.draft,attachments:initial.attachments,route:initial.route,error:initial.error,status:initial.status,scrollTop:initial.scrollTop,editTarget:initial.editTarget,skillIds:initial.skillIds});
  useLayoutEffect(()=>{
    if(!ready||writer.saved.sessionId!==convId||(branch&&writer.saved.branchId!==branch.branchId))return;
    const fields={draft:input,attachments,route:pinnedRoute,error:lastError?status:"",status,scrollTop,editTarget:editTarget??null,skillIds:skillIds??null};
    const changes=Object.fromEntries(Object.entries(fields).filter(([key,value])=>previousFields.current[key as keyof ChatPanePatch]!==value));
    if(!Object.keys(changes).length)return;
    previousFields.current=fields;
    void writer.patch(changes).then(()=>setDraftSaveError(""),e=>setDraftSaveError(e.message));
  },[ready,input,attachments,pinnedRoute,lastError,status,scrollTop,editTarget,skillIds,convId,branch]);
  useEffect(()=>{host.active(streaming);},[streaming]);
  useEffect(()=>{host.changeTitle(conversations.find(c=>c.id===convId)?.title||"");},[convId,conversations]);
  useEffect(()=>{
    const from=host.anchor;
    if(!from||!branch||from.sessionId!==convId||from.branchId!==branch.branchId)return;
    setHistoric(branch.messages[branch.messages.length-1]?.id===from.headMessageId?undefined:from);
    host.consumeAnchor();
  },[host.anchor,branch,convId]);
  useEffect(()=>{
    const match=host.match;
    if(!match||!ready||!host.visible||match.session!==convId||match.branch!==branch?.branchId)return;
    if(historic){setHistoric(undefined);return;}
    const frame=requestAnimationFrame(()=>{
      const element=region.current?.querySelector<HTMLElement>('[data-message-id="'+CSS.escape(match.message)+'"]');
      if(!element)return;
      const view=element.closest<HTMLElement>(".messages");
      element.scrollIntoView({block:view&&element.offsetHeight>view.clientHeight?"start":"center",inline:"nearest"});
      element.focus({preventScroll:true});
      host.consumeMatch();
    });
    return ()=>cancelAnimationFrame(frame);
  },[host.match,ready,host.visible,convId,branch,historic]);
  useEffect(()=>{
    if(!ready||!activeId||!modelId||convId||!activeConnection?.models.some(m=>m.id===modelId))return;
    let current=true;
    void api.previewWorkRoute(activeId,modelId).then(r=>{if(current)setPinnedRoute(prev=>prev?.accountGeneration===r.accountGeneration?prev:r);}).catch(()=>{});
    return ()=>{current=false;};
  },[ready,activeId,modelId,convId,activeConnection]);
  useEffect(()=>{if(!streaming)return;setElapsed(0);const started=Date.now();const timer=setInterval(()=>setElapsed(Math.floor((Date.now()-started)/1000)),1000);return()=>clearInterval(timer);},[streaming]);
  useEffect(()=>{
    if(streaming)return;
    setContextInfo(null);
    if(!activeId||!modelId)return;
    let active=true;
    const timer=setTimeout(()=>{
      const previewMessages:ChatMessage[]=[...messages];
      if(input.trim()||attachments.length)previewMessages.push({role:'user',content:input,images:attachments.filter(a=>a.type.startsWith('image/')).map(a=>({type:'image',mimeType:a.type,data:''}))});
      void api.contextPreview({connectionId:activeId,modelId,conversationId:convId??undefined,branchId:branch?.branchId,messages:previewMessages,skillIds}).then(info=>{if(active)setContextInfo(info);}).catch(()=>{if(active)setContextInfo(null);});
    },200);
    return()=>{active=false;clearTimeout(timer);};
  },[activeId,modelId,convId,branch, messages,input,attachments,skillIds,streaming,contextVersion,activeConnection]);

  useEffect(()=>{
    let current=true;
    setInComparison(false);
    if(convId&&branch)void api.getBroadcastComparison(convId,branch.branchId)
      .then(group=>{if(current)setInComparison(!!group);}).catch(()=>{});
    return()=>{current=false;};
  },[convId,branch?.branchId]);
  useEffect(()=>{
    if(convId||!ready||streaming)return;
    let current=true;
    const refreshPrimary=()=>{void api.getModelRole("primary").then(assigned=>{
      if(!current||!assigned.route)return;
      if(input||attachments.length){
        if(pinnedRoute?.accountGeneration!==assigned.route.accountGeneration)setStatus("Primary role changed. Review this draft’s model before sending.");
        return;
      }
      setActiveId(assigned.route.connectionId);setModelId(assigned.route.modelId);setPinnedRoute(assigned.route);
    }).catch(e=>{if(current)setStatus(e.message);});};
    window.addEventListener("browser-chat-primary-changed",refreshPrimary);
    return()=>{current=false;window.removeEventListener("browser-chat-primary-changed",refreshPrimary);};
  },[convId,ready,streaming,input,attachments,pinnedRoute]);
  /* --- boot --- */
  useEffect(() => {
    void (async () => {
      const saved = await api.listConnections();
      setConnections(saved);
      if(initial.sessionId&&initial.branchId){
        const [snapshot,all]=await Promise.all([api.loadBranch(initial.sessionId,initial.branchId),api.listConversations()]);
        const conversation=all.find(c=>c.id===initial.sessionId);
        let route=initial.route;
        try{route=await api.reviewChatRoute(initial.sessionId,initial.branchId);}catch{/* Historical transcript is readable offline. */}
        setActiveId(route?.connectionId??conversation?.connectionId??null);
        setModelId(route?.modelId??conversation?.modelId??"");setPinnedRoute(route);
        displayBranch(snapshot);
      }else {
        const preferred=initial.route??(await api.getModelRole("primary")).route;
        setActiveId(preferred?.connectionId??saved[0]?.id??null);
        if(preferred){setModelId(preferred.modelId);setPinnedRoute(preferred);}
      }
      setMachine(await api.machineInfo());
      setReady(true);
    })().catch(e=>{setStatus(e.message);setLastError(true);setReady(true);});
  }, []);

  // Reopening history uses the saved catalog. Discovery is an explicit action.
  useEffect(() => {
    if(convId)return;
    const saved=activeConnection?.models??[];
    setModelId(previous=>saved.some(model=>model.id===previous)||pinnedRoute?.connectionId===activeId&&pinnedRoute.modelId===previous?previous:saved[0]?.id??"");
  }, [activeConnection,convId]);

  useEffect(() => {
    let current = true;
    setFiles([]);
    api.listFiles(convId ?? undefined,branch?.branchId??(convId===initial.sessionId?initial.branchId??undefined:undefined)).then(rows => { if (current) setFiles(rows); })
      .catch(error => { if (current) setStatus(error.message); });
    return () => { current = false; };
  }, [convId,branch?.branchId]);

  useEffect(()=> {
    const refresh=()=>setContextVersion(v=>v+1);
    window.addEventListener("browser-chat-context-changed",refresh);
    return()=>window.removeEventListener("browser-chat-context-changed",refresh);
  },[]);
  useEffect(()=> { refreshConversations(); },[activeId]);

  function refreshConversations() {
    void (async () => {
      setConversations(await api.listConversations(activeId ?? undefined));
    })();
  }

  /* --- connect a connection --- */
  function switchDraft() {
    draftVersion.current++;
    pendingPicks.current.clear();
    setPickingFiles(false);
    loadingHistory.current = false;
    pendingConversation.current = null;
    pendingSend.current = undefined;
    setAttachments([]);
    setBranch(undefined);
    setEditTarget(undefined);
    setMessages([]);
    setInput("");
    setFiles([]);
    setActivity([]);
    setLastError(false);
    setContextInfo(null);
    setShowAccess(false);
    setShowRuns(false);
    return draftVersion.current;
  }

  async function doConnect(conn: ModelConnectionInput) {
    const res = await api.connect(conn);
    if (res.status === "connected") {
      setConnections(await api.listConnections());
      const model=res.connection.models.find(m=>m.id===modelId)?.id??res.connection.models[0]?.id;
      if(model&&(!convId||activeId!==res.connection.id)){
        const route=await api.previewWorkRoute(res.connection.id,model);
        if(convId)await host.openDraft(route);
        else {
          await writer.patch({route});
          setPinnedRoute(route);setModelId(model);setActiveId(res.connection.id);
        }
      }
      refreshConversations();
      return true;
    } else {
      setStatus(`Connect failed: ${res.status === "error" ? res.message : res.status}`);
      return false;
    }
  }

  /* --- send a message (streaming) --- */
  async function ensureConversation() {
    if (convId) return convId;
    if (!activeId || !modelId) throw Error("Choose a model connection first.");
    if (!pendingConversation.current) {
      const version = draftVersion.current;
      pendingConversation.current = api.createConversation(activeId, modelId).then(async conversation => {
        if (draftVersion.current !== version) throw Error("The selected conversation changed.");
        await writer.bind(conversation.id);
        setConvId(conversation.id);
        refreshConversations();
        return conversation.id;
      }).finally(() => { if (version === draftVersion.current) pendingConversation.current = null; });
    }
    return pendingConversation.current;
  }

  function displayBranch(snapshot:BranchSnapshot) {
    setBranch(snapshot);
    setMessages(snapshot.messages.map(item => ({...item.message,id:item.id,attachments:item.attachments})));
  }

  function chooseBranch(id:string, branchId?:string) {
    if(streaming||host.closing||host.navigating||loadingHistory.current)return;
    loadingHistory.current=true;
    setSwitchingBranch(true);
    void (async()=>{
      const [snapshot,layout,all]=await Promise.all([api.loadBranch(id,branchId),api.getChatPaneLayout(),api.listConversations()]);
      const alreadyOpen=layout.panes.find(p=>p.sessionId===id&&p.branchId===snapshot.branchId);
      await writer.flush();
      const keepDraft=!writer.saved.sessionId&&(writer.saved.draft.length>0||writer.saved.attachmentCount>0);
      if(keepDraft||(alreadyOpen&&alreadyOpen.id!==writer.saved.id)){await host.open(id,snapshot.branchId);return;}
      const conversation=all.find(c=>c.id===id);
      const rows=await api.listFiles(id,snapshot.branchId);
      let route:WorkRoute|null=null;
      try{route=await api.reviewChatRoute(id,snapshot.branchId);}catch{/* Retain local access to an offline model's history. */}
      const pane=await writer.bind(id,snapshot.branchId);
      route=route??pane.route;
      switchDraft();setConvId(id);
      setActiveId(route?.connectionId??conversation?.connectionId??null);setModelId(route?.modelId??conversation?.modelId??"");
      setPinnedRoute(route);displayBranch(snapshot);setFiles(rows);setHistoric(undefined);
      setInput(pane.draft);setAttachments(pane.attachments);setEditTarget(pane.editTarget??undefined);setSkillIds(pane.skillIds??undefined);
      setLastError(!!pane.error);setStatus(pane.error||pane.status);setDraftSaveError("");setScrollTop(pane.scrollTop);scroll.current=pane.scrollTop;
      host.changed();
    })().catch(e=>setStatus(e.message)).finally(()=>{loadingHistory.current=false;setSwitchingBranch(false);});
  }

  async function handleSend(retry=false,useOriginalAttachment=false) {
    if (!activeId || !modelId || streaming || host.closing || host.navigating || loadingHistory.current || pendingPicks.current.size) return;
    const text = input.trim();
    if (!retry && !text && attachments.length === 0) return;
    const forkAt=retry?messages.filter(m=>m.role==="user").slice(-1)[0]?.id:editTarget;
    const targetIndex=messages.findIndex(message=>message.id===forkAt);
    if((retry||editTarget)&&targetIndex<0)return;
    const keepComposer=retry&&(input.length>0||attachments.length>0||!!editTarget);
    stopRequested.current=false;
    const baseMessages=forkAt?messages.slice(0,targetIndex):messages;

    setStreaming(true);setLastError(false);setStatus("Preparing your request…");setActivity([]);
    let userMsg: LocalMessage;
    let currentId: string;
    let observed: BranchSnapshot;
    let recoveredRequest:ChatRequest|undefined;
    let editFiles:ChatEditFiles|undefined;
    try {
      const imageFiles=retry?[]:attachments.filter(file=>file.type.startsWith("image/"));
      let images:ImagePart[]=[];
      if(imageFiles.length){
        const preparation=new AbortController();
        imagePreparation.current=preparation;
        try {images=await Promise.all(imageFiles.map(file=>encodeImage(file,preparation.signal)));}
        finally {imagePreparation.current=undefined;preparation.abort();}
      }
      userMsg=retry?messages[targetIndex]:{
        id:uid(),
        role:"user",
        content:text||undefined,
        images:[...(editTarget?messages[targetIndex].images??[]:[]),...images],
      };
      if(stopRequested.current)throw Error("Stopped before sending.");
      currentId = await ensureConversation();
      observed = branch ?? await api.loadBranch(currentId);
      if(keepComposer)await writer.flush();
      const pending=pendingSend.current;
      if(pending && pending.id===currentId && pending.retry===retry && pending.text===text && pending.attachments===attachments && pending.forkAt===forkAt && !!pending.request.turn?.useOriginalAttachment===useOriginalAttachment) {
        recoveredRequest=pending.request;
        editFiles=pending.editFiles;
      }
      const documents=(retry||recoveredRequest?[]:attachments).filter(a=>!a.type.startsWith("image/"));
      if(documents.length)editFiles={files:documents};
      if(stopRequested.current)throw Error("Stopped before sending.");
    } catch (err) { setStatus((err as Error).message); setStreaming(false); return; }
    setMessages([...baseMessages,userMsg]);

    const request:ChatRequest = recoveredRequest??{
      connectionId: activeId!,
      modelId,
      conversationId: currentId,
      messages: [{role:"user" as const,content:userMsg.content,images:userMsg.images}],
      turn: {branchId:observed.branchId,expectedRevision:observed.revision,clientSendId:crypto.randomUUID(),forkAt,...(useOriginalAttachment?{useOriginalAttachment:true as const}:{})},
      skillIds,
    };

    pendingSend.current={id:currentId,text,attachments,retry,forkAt,request,editFiles};
    let selectedBranch=observed.branchId;
    let accepted=false;
    const confirmAdmission=(responseBranch:string)=>{
      selectedBranch=responseBranch;
      if(accepted)return;
      accepted=true;
      // Commit the accepted draft clear before binding a response fork.
      if(!retry)flushSync(()=>{setInput("");setAttachments([]);setEditTarget(undefined);});
    };
    const showResponseBranch=async (responseBranch:string)=>{
      if(keepComposer&&responseBranch!==observed.branchId){
        displayBranch(await api.loadBranch(currentId,observed.branchId));
        await host.open(currentId,responseBranch);
        return;
      }
      if(writer.saved.branchId!==responseBranch)await writer.bind(currentId,responseBranch);
      displayBranch(await api.loadBranch(currentId,responseBranch));
      host.changed();
      setFiles(await api.listFiles(currentId,responseBranch));
    };
    try {
      await api.streamChat(request,event=>{
        if(event.type==="turnAccepted" || event.type==="synced")confirmAdmission(event.branchId);
        if(event.type==="turnAccepted"){
          activeRun.current={session:currentId,branch:event.branchId,run:event.runId};
          if(stopRequested.current)void api.stopRun(currentId,event.branchId,event.runId).catch(error=>setStatus(error.message));
        }
        onEvent(event);
      },editFiles);
      if(!accepted){
        const receipt=await api.findSubmission(currentId,request.turn!.clientSendId);
        if(receipt)confirmAdmission(receipt.branchId);
      }
      await showResponseBranch(selectedBranch);
      pendingSend.current=undefined;
      refreshConversations();
    } catch (err) {
      try {
        const receipt=await api.findSubmission(currentId,request.turn!.clientSendId);
        if(receipt)confirmAdmission(receipt.branchId);
        await showResponseBranch(selectedBranch);
        if(accepted)pendingSend.current=undefined;
      } catch { /* Keep the original send ID for an unchanged retry after reconnection. */ }
      onEvent({ type: "error", message: (err as Error).message });
    } finally {
      activeRun.current=undefined;
      setStreaming(false);
    }
  }

  function onEvent(ev: ChatEvent) {
    switch (ev.type) {
      case "context":setContextInfo(ev.info);break;
      case "skills":setActiveSkills(ev.skills);break;
      case "status":
        setActivity(previous=>previous[previous.length-1]===ev.message?previous:[...previous.slice(-9),ev.message]);
        setStatus(ev.message);
        break;
      case "token":
        setMessages((prev) => {
          const last = prev[prev.length - 1];
          if (last && last.role === "assistant") {
            const copy = [...prev];
            copy[copy.length - 1] = { ...last, content: (last.content ?? "") + ev.text };
            return copy;
          }
          return [...prev, { role: "assistant", content: ev.text, id: uid() }];
        });
        break;
      case "tool_call":
        setMessages((prev) => {
          const last = prev[prev.length - 1];
          const existing = last?.toolCalls?.find((t) => t.id === ev.call.id);
          if (existing) {
            const copy = [...prev];
            copy[copy.length - 1] = {
              ...last,
              toolCalls: last.toolCalls!.map((t) =>
                t.id === ev.call.id ? { ...t, arguments: ev.call.arguments } : t,
              ),
            };
            return copy;
          }
          return [...prev, { role: "assistant", toolCalls: [ev.call], id: uid() }];
        });
        break;
      case "tool_result":
        setMessages((prev) => [...prev, { role: "tool", toolResult: ev.result, content: ev.result, toolCallId:ev.toolCallId, id: uid() }]);
        break;
      case "done":
        setStatus("Ready");
        refreshConversations();
        break;
      case "error":
        setLastError(true);
        setStatus(ev.message);
        break;
    }
  }

  useEffect(()=>{
    if(!ready||!host.broadcast||!convId||!branch)return;
    const group=host.broadcast;
    pendingBroadcast.current={group,pane:writer.saved.id};
    stopRequested.current=false;
    host.active(true);setStreaming(true);host.acknowledgeBroadcast();
    setStatus("Sending reviewed broadcast…");setLastError(false);
    void api.streamChatBroadcast(group,writer.saved.id,event=>{
      if(event.type==="turnAccepted"){
        activeRun.current={session:convId,branch:event.branchId,run:event.runId};
        if(stopRequested.current)void api.stopRun(convId,event.branchId,event.runId).catch(error=>setStatus(error.message));
      }
      onEvent(event);
    }).then(async()=>{displayBranch(await api.loadBranch(convId,branch.branchId));refreshConversations();})
      .catch(e=>{setLastError(true);setStatus(e.message);}).finally(()=>{pendingBroadcast.current=undefined;activeRun.current=undefined;setStreaming(false);host.active(false);host.changed();});
  },[ready,host.broadcast,convId,branch?.branchId]);
  async function changeRoute(route:WorkRoute){
    if(convId&&branch){
      const current=await api.setChatBranchRoute({sessionId:convId,branchId:branch.branchId,expectedRevision:branch.revision,activeRunId:activeRun.current?.run,previousGeneration:pinnedRoute?.accountGeneration??null,route});
      setPinnedRoute(current);
    }else setPinnedRoute(route);
    setActiveId(route.connectionId);setModelId(route.modelId);setRouteEdit(undefined);
  }
  async function forkAt(message:LocalMessage){
    if(!convId||!branch)return;
    try{
      const fork=await api.forkChatBranch(convId,branch.branchId,branch.revision,message.id,crypto.randomUUID());
      await host.open(convId,fork.branchId);
    }catch(e){setLastError(true);setStatus((e as Error).message);}
  }
  /* --- file handling --- */
  function onFilePick(e: React.ChangeEvent<HTMLInputElement>) {
    const picked = Array.from(e.target.files ?? []);
    e.target.value = "";
    if (!picked.length) return;
    const version = draftVersion.current;
    const token = {};
    pendingPicks.current.add(token);
    setPickingFiles(true);
    const read=Promise.all(picked.map(async f => ({
        name: f.name, type: f.type || "application/octet-stream", data: await f.arrayBuffer(),
    }))).then(loaded=>{
      if (version === draftVersion.current && pendingPicks.current.has(token)) {
        flushSync(()=>setAttachments(prev => [...prev, ...loaded]));
      }
    },error=>{
      if (version === draftVersion.current && pendingPicks.current.has(token)) {
        setLastError(true);
        setStatus(`Could not read selected files: ${error instanceof Error ? error.message : String(error)}`);
      }
    }).finally(()=>{
      pendingPicks.current.delete(token);
      setPickingFiles(pendingPicks.current.size > 0);
    });
    writer.trackFileRead(read);
  }

  async function onUploadAttached(name: string) {
    const att = attachments.find((a) => a.name === name);
    if (!att) return;
    const version = draftVersion.current;
    const id = await ensureConversation();
    const meta = await api.uploadFile(att.name, att.type, att.data.byteLength, att.data, id,branch?.branchId);
    const currentFiles = await api.listFiles(id,branch?.branchId);
    if (draftVersion.current !== version) return;
    setFiles(currentFiles);
    setAttachments((prev) => prev.filter((a) => a.name !== name));
    void meta;
  }

  async function newConversation() {
    if (!activeId || !modelId || streaming || host.closing || host.navigating) return;
    const preferred=(await api.getModelRole("primary")).route;
    if(preferred&&(activeId!==preferred.connectionId||modelId!==preferred.modelId)){await host.openDraft(preferred);return;}
    const version = switchDraft();
    setConvId(null);
    loadingHistory.current = true;
    const conv = await api.createConversation(activeId, modelId).finally(() => {
      if (draftVersion.current === version) loadingHistory.current = false;
    });
    if (version !== draftVersion.current) return;
    await writer.bind(conv.id);
    setConvId(conv.id);displayBranch(await api.loadBranch(conv.id));host.changed();
    setMessages([]);
    refreshConversations();
  }

  const origin=convId&&branch&&branch.messages.length?{sessionId:convId,branchId:branch.branchId,revision:branch.revision,headMessageId:branch.messages[branch.messages.length-1].id}:undefined;
  return (
    <div ref={region} className={`app ${streaming ? "is-streaming" : ""}`}>
      <Sidebar
        onWork={()=>host.work(connections,activeId)}
        connections={connections}
        activeId={activeId}
        onSelect={(id) => {
          if(convId&&branch){setRouteEdit({id,model:connections.find(c=>c.id===id)?.models[0]?.id??""});return;}
          if (streaming) return;
          setActiveId(id);
        }}
        onConnect={doConnect}
        onRemove={async (id) => {
          await api.removeConnection(id);
          const saved = await api.listConnections();
          setConnections(saved);
          if (activeId === id) {
            if(convId){setStatus("Connection removed. Choose a model to continue this branch.");}
            else {setActiveId(null);setPinnedRoute(null);setModelId("");}
          }
        }}
        files={files}
        onFileDelete={async (name) => {
          await api.deleteFile(name, convId ?? undefined,branch?.branchId);
          setFiles(await api.listFiles(convId ?? undefined,branch?.branchId));
        }}
        onUploadAttached={onUploadAttached}
        attachments={attachments}
        machine={machine}
        conversations={conversations}
        selectedConv={convId}
        onSearchHit={(id,branchId,message)=>void host.open(id,branchId,message).catch(e=>setStatus(e.message))}
        onSelectConv={(c) => {
          if (streaming) return;
          chooseBranch(c.id);
        }}
        onRefreshConversations={refreshConversations}
        onSettings={()=>{setSettingsSection("General");setShowSettings(true);}}
        onTools={()=>{setSettingsSection("Tools");setShowSettings(true);}}
        onSkills={()=>setShowSkills(true)}
        onFiles={()=>setShowFiles(true)}
        onRenameConversation={async(id,title)=>{await api.renameConversation(id,title);refreshConversations();}}
        onDeleteConversation={id=>{void writer.flush().then(()=>api.deleteConversation(id)).then(()=>{host.changed();refreshConversations();}).catch(e=>setStatus(e.message));}}
        onExport={()=> { if (convId) void api.exportConversation(convId,branch?.branchId).then(p=>setStatus(`Exported to ${p}`)); }}
        streaming={streaming}
        onNewConversation={()=>void newConversation().catch(e=>setStatus(e.message))}
      />
      {showSkills && <SkillsPanel selected={skillIds} onUse={setSkillIds} onClose={()=>setShowSkills(false)}/>}
      {showAccess && convId && <ChatAccessPanel id={convId} branchId={branch?.branchId} onClose={()=>setShowAccess(false)}/>}
      {showRuns&&convId&&<RunActivityPanel session={convId} branch={activeRun.current?.branch??branch?.branchId} onClose={()=>setShowRuns(false)}/>}
      {showFiles && <FilesPanel id={convId ?? undefined} branchId={branch?.branchId} onClose={()=>{setShowFiles(false);void api.listFiles(convId??undefined,branch?.branchId).then(setFiles).catch(error=>setStatus(error.message));}}/>}
      {showContext && <ContextPanel onRefresh={activeId?async()=>{await api.listModels(activeId);setConnections(await api.listConnections());}:undefined} info={contextInfo} conversationId={convId} branchId={branch?.branchId} onChanged={()=>setContextVersion(n=>n+1)} onClose={()=>setShowContext(false)}/>}
      {showSettings && settingsSection === "Tools" && <Sheet title="Connectors" onClose={()=>{void api.cancelMcpConnection();setShowSettings(false);}}><McpPanel/></Sheet>}
      {showSettings && settingsSection !== "Tools" && <SettingsPanel contextInfo={contextInfo} conversationId={convId??undefined} branchId={branch?.branchId} initialSection={settingsSection} connectionId={activeId ?? undefined} modelId={modelId}
        onRefreshModels={async()=>{if(!activeId)return 0;const refreshed=await api.listModels(activeId);setConnections(await api.listConnections());return refreshed.length;}}
        onClose={()=>setShowSettings(false)} />}
      {routeEdit&&<ChatRouteDialog connections={connections} initialConnection={routeEdit.id} initialModel={routeEdit.model} previous={pinnedRoute} onApply={changeRoute} onClose={()=>setRouteEdit(undefined)}/>}
      {review&&<RoleComparisonPanel key={JSON.stringify(review)} {...review} onClose={()=>setReview(undefined)}/>}
      <Main
        onReview={convId&&branch&&!historic?(messageId?:string)=>setReview({sessionId:convId,branchId:branch.branchId,expectedRevision:branch.revision,messageId}):undefined}
        inComparison={inComparison}
        onOpenWork={origin?()=>host.work(connections,activeId,origin,files):undefined}
        onRoute={()=>setRouteEdit({id:activeId??"",model:modelId})}
        onFork={message=>void forkAt(message)}
        historic={historic&&branch&&(historic.revision!==branch.revision)?historic:undefined}
        onCurrent={()=>setHistoric(undefined)}
        scrollTop={scroll.current}
        onScroll={value=>{scroll.current=value;setScrollTop(value);}}
        files={files}
        onFiles={()=>setShowFiles(true)}
        onRuns={()=>setShowRuns(true)}
        onStop={()=>{
          stopRequested.current=true;
          imagePreparation.current?.abort(Error("Stopped before sending."));
          setStatus("Stopping this response…");
          const selected=activeRun.current;
          if(selected)void api.stopRun(selected.session,selected.branch,selected.run).catch(error=>setStatus(error.message));
          else if(pendingBroadcast.current){
            const {group,pane}=pendingBroadcast.current;
            void api.getChatBroadcast(group).then(saved=>{
              const recipient=saved?.recipients.find(item=>item.paneId===pane);
              if(recipient)return api.stopPendingChat(recipient.sessionId,recipient.branchId,recipient.clientSendId);
            }).catch(error=>setStatus(error.message));
          }else if(pendingSend.current){
            const {id,request}=pendingSend.current;
            void api.stopPendingChat(id,request.turn!.branchId,request.turn!.clientSendId).catch(error=>setStatus(error.message));
          }
        }}
        conversationId={convId ?? undefined}
        onAccess={()=>void ensureConversation().then(()=>setShowAccess(true)).catch(error=>setStatus(error.message))}
        activeId={activeId}
        models={models}
        modelId={modelId}
        onModelChange={id=>{if(convId&&branch)setRouteEdit({id:activeId!,model:id});else setModelId(id);}}
        messages={messages}
        branch={branch}
        onBranch={id=>{if(convId&&!streaming) chooseBranch(convId,id);}}
        onEdit={message=>{pendingPicks.current.clear();setPickingFiles(false);setEditTarget(message.id);setInput(message.attachments?.prompt??message.content??"");setAttachments([]);region.current?.querySelector<HTMLTextAreaElement>('textarea[aria-label="Message"]')?.focus();}}
        editing={!!editTarget}
        onCancelEdit={()=>{pendingPicks.current.clear();setPickingFiles(false);setEditTarget(undefined);setInput("");setAttachments([]);}}
        input={input}
        onInput={setInput}
        onSend={()=>void handleSend()}
        onRetry={original=>void handleSend(true,original)}
        lastError={lastError}
        draftSaveError={draftSaveError}
        contextInfo={contextInfo}
        onContext={()=>setShowContext(true)}
        onSkills={()=>setShowSkills(true)}
        skillLabel={skillIds===undefined?'Auto':skillIds.length?`${skillIds.length} selected`:'Off'}
        activeSkills={activeSkills.map(s=>s.name)}
        activity={activity}
        elapsed={elapsed}
        onFilePick={onFilePick}
        attachments={attachments}
        onClearAttachment={(item) => setAttachments((p) => p.filter((a) => a !== item))}
        pickingFiles={pickingFiles}
        composerLocked={switchingBranch||host.closing||host.navigating}
        streaming={streaming}
        status={status}
        onRefreshConversations={refreshConversations}
      />
    </div>
  );
}

function SettingsPanel({onClose,conversationId,branchId,connectionId,modelId,contextInfo,onRefreshModels,initialSection="General"}:{contextInfo:ContextInfo|null;onClose:()=>void;conversationId?:string;branchId?:string;connectionId?:string;modelId?:string;onRefreshModels:()=>Promise<number>;initialSection?:"General"|"Memory"}) {
  const [settings,setSettings] = useState<AppSettings | null>(null);
  const [draftLimits,setDraftLimits]=useState<Partial<Record<keyof GeneralSettingsLimits,string>>>({});
  const [draftMemory,setDraftMemory]=useState<boolean>();
  const [saving,setSaving]=useState(false);
  const [facts,setFacts] = useState<Fact[]>([]);
  const [note,setNote] = useState("");
  const [feedback,setFeedback] = useState("");
  const [advanced,setAdvanced] = useState(false);
  const [optimizing,setOptimizing] = useState(false);
  const [section,setSection] = useState<"General" | "Memory" | "Model roles" | "Recovery">(initialSection);
  const [recovery,setRecovery]=useState<{available:boolean;reason?:string}>();
  const [exporting,setExporting]=useState(false);
  const [refreshing,setRefreshing]=useState(false);
  const panel = useRef<HTMLDivElement>(null);

  useEffect(()=>{
    if(section!=="Recovery")return;
    let active=true;
    setRecovery(undefined);
    void api.rollbackAvailability().then(result=>{if(active)setRecovery(result);})
      .catch(error=>{if(active)setRecovery({available:false,reason:error.message});});
    return()=>{active=false;};
  },[section]);

  async function saveRollback(){
    setExporting(true);
    setFeedback("");
    try{
      const saved=await api.exportRollback();
      if(saved)setFeedback("Rollback copies and handoff saved to "+saved);
    }catch(error){setFeedback((error as Error).message);}
    finally{setExporting(false);}
  }

  async function refreshModels(){
    setRefreshing(true);
    try{
      const count=await onRefreshModels();
      setFeedback(count===0?"No models are available. Check the server and reconnect if it needs a key.":`${count} ${count===1?"model":"models"} found on the selected connection.`);
    }catch(error){setFeedback((error as Error).message);}
    finally{setRefreshing(false);}
  }

  useEffect(()=>{
    let active=true;
    void api.getSettings().then(value=>{if(active)setSettings(value);}).catch(e=>{if(active)setFeedback(e.message);});
    return()=>{active=false;};
  },[]);

  useEffect(()=>{
    let active=true;
    void api.listFacts(conversationId,branchId).then(value=>{if(active)setFacts(value);}).catch(e=>{if(active)setFeedback(e.message);});
    return()=>{active=false;};
  },[conversationId,branchId]);

  useEffect(()=>{
    const previous = document.activeElement as HTMLElement | null;
    panel.current?.querySelector<HTMLButtonElement>("button")?.focus();
    function key(e: KeyboardEvent) {
      if (e.key === "Escape") onClose();
      if (e.key === "Tab") {
        const nodes = Array.from(panel.current?.querySelectorAll<HTMLElement>("button:not(:disabled),input:not(:disabled),textarea:not(:disabled),select:not(:disabled)") ?? []);
        const first = nodes[0], last = nodes[nodes.length-1];
        if (e.shiftKey && document.activeElement === first) { e.preventDefault(); last?.focus(); }
        else if (!e.shiftKey && document.activeElement === last) { e.preventDefault(); first?.focus(); }
      }
    }
    document.addEventListener("keydown",key);
    return ()=>{document.removeEventListener("keydown",key);previous?.focus();};
  },[]);

  async function save(update:SettingsUpdate) {
    if(saving||optimizing)return;
    setSaving(true);
    try {
      setSettings(await api.updateSettings(update));
      if(update.kind==="general")setDraftLimits({});
      if(update.kind==="memory")setDraftMemory(undefined);
      window.dispatchEvent(new Event("browser-chat-context-changed"));
      setFeedback("Saved");
    }
    catch(e) { setFeedback((e as Error).message); }
    finally { setSaving(false); }
  }
  function saveLimits(){
    if(!settings)return;
    const limits:Partial<GeneralSettingsLimits>={};
    for(const key of Object.keys(draftLimits) as (keyof GeneralSettingsLimits)[]){
      const input=draftLimits[key]??"";
      const value=input.trim()?Number(input):NaN;
      if(value!==settings[key])limits[key]=value;
    }
    void save({kind:"general",limits:limits.timeoutMs===undefined?limits:{...limits,timeoutConfigured:true}});
  }
  async function optimize() {
    if(saving||optimizing)return;
    setOptimizing(true);
    try {
      const result = await api.optimizeSettings(connectionId,modelId);
      setSettings(result.settings);
      setDraftLimits({});
      window.dispatchEvent(new Event("browser-chat-context-changed"));
      setFeedback(result.summary);
      setAdvanced(false);
    } catch(e) { setFeedback((e as Error).message); }
    finally { setOptimizing(false); }
  }

  return <div className="settings-overlay" onClick={onClose}>
    <div ref={panel} onClick={e=>e.stopPropagation()} className="settings-panel" role="dialog" aria-modal="true" aria-label="Settings">
      <div className="settings-title"><h2>Settings & memory</h2><button onClick={onClose}>Close</button></div>
      <nav className="settings-sections" aria-label="Settings sections">
        {(["General","Memory","Model roles","Recovery"] as const).map(name=><button key={name} aria-pressed={section === name} onClick={()=>{setSection(name);setFeedback("");}}>{name}</button>)}
      </nav>
      {section==="Model roles"&&<ModelRolesPanel/>}
      {settings && section === "General" && <>
        <div className="automatic-settings">
          <span className="eyebrow">{settings.automatic ? "AUTOMATIC · RECOMMENDED" : "CUSTOM SETTINGS"}</span>
          <h3>{settings.automatic ? "Ready to chat. No tuning needed." : "You're using manual limits."}</h3>
          <p>Room for skills, search results and longer answers, adjusted for your computer and the selected model. Automatic mode adapts as you switch models.</p>
          <button className="primary" disabled={saving||optimizing} onClick={()=>void optimize()}>{optimizing ? "Optimizing…" : "Optimize automatically"}</button>
        </div>
        <ChatWaitTime info={contextInfo}/>
        <button className="link advanced-toggle" aria-expanded={advanced} onClick={()=>setAdvanced(s=>!s)}>{advanced ? "Hide advanced settings" : "Advanced settings"}</button>
        {advanced && <>
          <p>Changing a limit switches to manual mode. Use Optimize automatically to return to the recommended settings.</p>
          <p>Context includes both your input and the reserved output. Automatic mode can reduce the output reserve to fit a large search result.</p>
          <div className="settings-grid">
            {([["contextTokens","Context tokens"],["maxOutputTokens","Output tokens"],["maxToolIterations","Tool iterations"],["timeoutMs","Timeout (ms)"]] as const).map(([key,label])=>
              <label key={key} className="field">{key==="timeoutMs"?"General background timeout (ms)":label}<input aria-label={label} type="number"
                min={key==="timeoutMs"?1000:undefined} max={key==="timeoutMs"?MAX_CHAT_TIMEOUT_MS:undefined} step={1}
                disabled={saving||optimizing} value={draftLimits[key]??settings[key]}
                onChange={e=>setDraftLimits(previous=>({...previous,[key]:e.target.value}))}/></label>)}
          </div>
          <p>This timeout applies to background tasks. Chat can inherit this limit when its wait is set to Use model / General settings.</p>
          <button disabled={saving||optimizing} onClick={saveLimits}>Save settings</button>
          {connectionId&&<button disabled={refreshing} onClick={()=>void refreshModels()}>Refresh models</button>}
        </>}
      </>}
      {section==="Recovery"&&<>
        <h3>Return to an earlier version</h3>
        <p>Save the profile for Browser Chat v0.2.2 alongside a copy of the current profile, conversations, files and a recovery handoff.</p>
        {!recovery&&<p>Checking the original backup…</p>}
        {recovery&&!recovery.available&&<p>{recovery.reason}</p>}
        <button disabled={!recovery?.available||exporting} onClick={()=>void saveRollback()}>{exporting?"Saving copies…":"Export rollback copies"}</button>
      </>}
      {settings && section === "Memory" && <>
        <h3>Remember what matters.</h3>
        <p>{conversationId?"New memories belong to this conversation.":"New memories saved here are shared across conversations."} Memories from earlier versions require a scope before model recall.</p>
        <label><input type="checkbox" checked={draftMemory??settings.memoryRecall} disabled={saving||optimizing} onChange={e=>setDraftMemory(e.target.checked)}/> Recall relevant saved memory</label>
        <p><button disabled={saving||optimizing||draftMemory===undefined} onClick={()=>{if(draftMemory!==undefined)void save({kind:"memory",memoryRecall:draftMemory});}}>Save memory preference</button></p>
        <label className="field" htmlFor="new-memory">New memory</label>
        <textarea id="new-memory" aria-label="New memory" value={note} onChange={e=>setNote(e.target.value)} placeholder="For example: I prefer concise answers."/>
        <button disabled={!note.trim()} onClick={()=>void api.saveFact(note,conversationId,branchId).then(async()=>{setFacts(await api.listFacts(conversationId,branchId));setNote("");setFeedback("Memory saved");}).catch(e=>setFeedback(e.message))}>Remember</button>
        {facts.length === 0 && <p>No saved memories yet.</p>}
        {facts.map(f=><p key={f.id} className="saved-fact">{f.text} <small>{f.scope==="legacy"?"Earlier version":f.scope==="shared"?"Shared":"This conversation"}</small> {f.scope!=="shared"&&<button onClick={()=>void api.moveFact(f.id,conversationId,"shared",branchId).then(async()=>setFacts(await api.listFacts(conversationId,branchId)))}>Share across chats</button>} {conversationId&&f.scope!==conversationId&&<button onClick={()=>void api.moveFact(f.id,conversationId,"conversation",branchId).then(async()=>setFacts(await api.listFacts(conversationId,branchId)))}>Move to this chat</button>} <button onClick={()=>void api.deleteFact(f.id,conversationId,branchId).then(async()=>setFacts(await api.listFacts(conversationId,branchId)))}>Forget</button></p>)}
      </>}
      <p role="status" className="settings-feedback">{feedback}</p>
    </div>
  </div>;
}

/* --------------------------- Sidebar ------------------------------ */

function Sidebar(props: {
  onWork:()=>void;
  connections: Connection[];
  activeId: string | null;
  onSelect: (id: string) => void;
  onConnect: (c: ModelConnectionInput) => Promise<boolean>;
  onRemove: (id: string) => void;
  files: FileMeta[];
  onFileDelete: (name: string) => void;
  onUploadAttached: (name: string) => Promise<void>;
  attachments: Array<{ name: string; type: string; data: ArrayBuffer }>;
  machine: MachineInfo | null;
  conversations: Conversation[];
  selectedConv: string | null;
  onSearchHit:(id:string,branch:string,message:string|null)=>void;
  onSelectConv: (c: Conversation) => void;
  onNewConversation: () => void;
  onRefreshConversations: () => void;
  onSettings: () => void;
  onTools: () => void;
  onSkills: () => void;
  onFiles: () => void;
  onRenameConversation:(id:string,title:string)=>Promise<void>;
  onDeleteConversation: (id: string) => void;
  onExport: () => void;
  streaming: boolean;
}) {
  const { connections, activeId, onSelect, onConnect, onRemove, files, onFileDelete, attachments, machine, conversations, selectedConv, onSelectConv, onNewConversation } = props;
  const [historyQuery,setHistoryQuery]=useState("");
  const [hits,setHits]=useState<import("../electron/branchTypes").ChatSearchHit[]>([]);
  useEffect(()=>{
    let current=true;
    if(!historyQuery.trim()){setHits([]);return;}
    const timer=setTimeout(()=>void api.searchChatHistory(historyQuery).then(value=>{if(current)setHits(value);}).catch(()=>{if(current)setHits([]);}),120);
    return ()=>{current=false;clearTimeout(timer);};
  },[historyQuery]);
  const [renaming,setRenaming]=useState<string|null>(null),[newTitle,setNewTitle]=useState("");
  const [showForm, setShowForm] = useState(false);
  const [name, setName] = useState("");
  const [url, setUrl] = useState("");
  const [key, setKey] = useState("");
  const [repairId,setRepairId]=useState<string>();
  const [repairKey,setRepairKey]=useState("");
  const [repairError,setRepairError]=useState("");
  const [repairing,setRepairing]=useState(false);
  const repair=connections.find(connection=>connection.id===repairId&&connection.needsCredential);
  const closeRepair=()=>{setRepairId(undefined);setRepairKey("");setRepairError("");};

  async function reconnect(){
    if(!repair||!repairKey||repairing)return;
    setRepairing(true);
    try{
      if(await onConnect({id:repair.id,name:repair.name,url:repair.url,auth:repairKey}))closeRepair();
      else {setRepairKey("");setRepairError("The connection could not be restored. Check the original key and server.");}
    }catch(error){setRepairError((error as Error).message);}
    finally{setRepairing(false);}
  }

  return (
    <aside className="sidebar">
      <WorkspaceHeader surface="Chat" onChange={props.onWork}/>

      <div className="section">
        <div className="row-flex">
          <h3 style={{ marginBottom: 0 }}>Connections</h3>
          <button className="link right" onClick={() => setShowForm((s) => !s)}>
            {showForm ? "hide" : "+ add"}
          </button>
        </div>

        {showForm && (
          <div style={{ marginTop: 8 }}>
            <p className="setup-note">Model settings are automatic. Choose your server to get started.</p>
            <div className="connection-presets">
              {[["LM Studio","http://localhost:1234/v1"],["oMLX","http://localhost:8000/v1"],["Ollama","http://localhost:11434/v1"],["Anthropic","https://api.anthropic.com/v1"]].map(([label,base])=><button key={label} onClick={()=>{setName(label);setUrl(base);}}>{label}</button>)}
            </div>
            <label className="field" htmlFor="connection-name">Name</label>
            <input id="connection-name" value={name} onChange={(e) => setName(e.target.value)} placeholder="oMLX local" />
            <label className="field" htmlFor="connection-url">Base URL</label>
            <input id="connection-url" value={url} onChange={(e) => setUrl(e.target.value)} placeholder="http://localhost:8000/v1" />
            <label className="field" htmlFor="connection-key">API key (optional)</label>
            <input id="connection-key" value={key} onChange={(e) => setKey(e.target.value)} placeholder="—" type="password" />
            <button
              className="primary"
              onClick={() => {
                if (!url) return;
                onConnect({ name: name || url, url, auth: key || undefined });
                setName("");
                setUrl("");
                setKey("");
                setShowForm(false);
              }}
            >
              Connect server
            </button>
          </div>
        )}

        <div style={{ marginTop: 8 }}>
          {connections.length === 0 && <span style={{ color: "var(--muted)", fontSize: 12 }}>No connections.</span>}
          {connections.map((c) => (
            <div key={c.id} className={`conn ${activeId === c.id ? "active" : ""}`} onClick={() => onSelect(c.id)}>
              <span className={`status-dot ${c.models.length&&!c.needsCredential ? "ok" : "idle"}`} title={c.protocol} />
              <div className="conn-body">
                <div className="conn-name">{c.name}</div>
                <div className="conn-url">{c.url} · {c.models.length} models</div>
                {c.needsCredential&&<button className="link" onClick={event=>{event.stopPropagation();setRepairId(c.id);setRepairKey("");setRepairError("");}}>Reconnect account</button>}
              </div>
              <button className="icon danger" onClick={(e) => { e.stopPropagation(); onRemove(c.id); }} title="delete">
                ✕
              </button>
            </div>
          ))}
          {repair&&<Sheet title="Reconnect model account" onClose={closeRepair}>
            <p>Enter the original API key for {repair.name} at {repair.url} to resume its conversations.</p>
            <label className="field" htmlFor="repair-model-key">Original API key</label>
            <input id="repair-model-key" type="password" autoComplete="off" value={repairKey} onChange={event=>setRepairKey(event.target.value)}/>
            {repairError&&<p role="alert">{repairError}</p>}
            <button disabled={!repairKey||repairing} onClick={()=>void reconnect()}>Reconnect</button>
          </Sheet>}
        </div>
      </div>

      <div className="section" style={{ flex: 1, overflowY: "auto", pointerEvents:props.streaming ? "none" : undefined }}>
        <div className="row-flex">
          <h3 style={{ marginBottom: 0 }}>History</h3>
          <button className="link right" onClick={onNewConversation} disabled={!activeId}>+ new</button>
        </div>
        <div style={{ marginTop: 8 }}>
          <input aria-label="Search history" className="history-search" placeholder="Search history…" value={historyQuery} onChange={e=>setHistoryQuery(e.target.value)}/>
          {conversations.length === 0 && <span style={{ color: "var(--muted)", fontSize: 12 }}>No conversations yet.</span>}
          {historyQuery.trim()&&hits.map(hit=><button className="history-match" key={JSON.stringify([hit.sessionId,hit.branchId,hit.messageId])}
            onClick={()=>props.onSearchHit(hit.sessionId,hit.branchId,hit.messageId)}><strong>{hit.title}</strong><span>{hit.snippet}</span></button>)}
          {!historyQuery.trim()&&conversations.map((c) => (
            <div key={c.id} className={`history-item ${selectedConv === c.id ? "active" : ""}`} style={selectedConv === c.id ? { background: "var(--panel-2)" } : undefined} onClick={() => onSelectConv(c)}>
              {renaming===c.id?<input aria-label="Conversation title" autoFocus value={newTitle} onClick={e=>e.stopPropagation()} onChange={e=>setNewTitle(e.target.value)} onKeyDown={e=>{e.stopPropagation();if(e.key==='Enter')void props.onRenameConversation(c.id,newTitle).then(()=>setRenaming(null));if(e.key==='Escape')setRenaming(null);}}/>:<span style={{ overflow: "hidden", textOverflow: "ellipsis", whiteSpace: "nowrap" }}>{c.title}</span>}
              <button className="icon rename-chat" aria-label={`Rename ${c.title}`} title="Rename" onClick={e=>{e.stopPropagation();if(renaming===c.id){void props.onRenameConversation(c.id,newTitle).then(()=>setRenaming(null));}else{setRenaming(c.id);setNewTitle(c.title);}}}>{renaming===c.id?'Save':'Edit'}</button>
              <button className="icon danger" onClick={(e) => { e.stopPropagation(); props.onDeleteConversation(c.id); }} title="delete">
                ✕
              </button>
            </div>
          ))}
        </div>
      </div>

      <div className="section workspace-actions">
        <button onClick={props.onSkills}>Skills</button>
        <button onClick={props.onTools}>Tools & MCP</button>
        <button onClick={props.onFiles}>Files & outputs ({files.length})</button>
        <button onClick={props.onSettings}>Settings & memory</button>
        <button onClick={props.onExport} disabled={!selectedConv}>Export chat</button>
      </div>
      <div className="section" style={{ fontSize: 11, color: "var(--muted)" }}>
        {machine && (
          <div>
            {machine.os === "darwin" ? "macOS" : machine.os} · {machine.chip ?? ""}
          </div>
        )}
        <div>{files.length} files in scratch pad</div>
      </div>
    </aside>
  );
}

/* ----------------------------- Main ------------------------------- */

function Main(props: {
  onReview?:(messageId?:string)=>void;inComparison:boolean;
  onOpenWork?:()=>void;onRoute:()=>void;onFork:(m:LocalMessage)=>void;
  historic?:ChatOrigin;onCurrent:()=>void;scrollTop:number;onScroll:(value:number)=>void;
  onStop:()=>void;
  onRuns:()=>void;
  files:FileMeta[];
  onFiles:()=>void;
  conversationId?: string;
  onAccess: () => void;
  activeId: string | null;
  models: ModelInfo[];
  modelId: string;
  onModelChange: (id: string) => void;
  messages: LocalMessage[];
  branch?: BranchSnapshot;
  onBranch: (id:string)=>void;
  onEdit: (message:LocalMessage)=>void;
  editing:boolean;
  onCancelEdit:()=>void;
  input: string;
  onInput: (s: string) => void;
  onSend: () => void;
  onRetry: (original?:boolean) => void;
  lastError:boolean;
  draftSaveError:string;
  contextInfo:ContextInfo|null;
  onContext:()=>void;
  onSkills:()=>void;
  skillLabel:string;
  activeSkills:string[];
  activity:string[];
  elapsed:number;
  onFilePick: (e: React.ChangeEvent<HTMLInputElement>) => void;
  attachments: Array<{ name: string; type: string; data: ArrayBuffer }>;
  onClearAttachment: (item: { name: string; type: string; data: ArrayBuffer }) => void;
  pickingFiles: boolean;
  composerLocked:boolean;
  streaming: boolean;
  status: string;
  onRefreshConversations: () => void;
}) {
  const { models, modelId, onModelChange, messages, input, onInput, onSend, onFilePick, attachments, onClearAttachment, streaming, status } = props;
  const composerBusy=streaming||props.composerLocked;
  const scroller=useRef<HTMLDivElement>(null);
  const restored=useRef<string|undefined>(undefined);
  const tailRef = useRef<HTMLDivElement>(null);
  useEffect(()=>{
    if(!props.branch||!scroller.current||restored.current===props.branch.branchId)return;
    restored.current=props.branch.branchId;scroller.current.scrollTop=props.scrollTop;
  },[props.branch]);
  const historyEnd=props.historic?messages.findIndex(m=>m.id===props.historic!.headMessageId)+1:messages.length;

  return (
    <main className="main">
      <div className="status-line" aria-live="polite">
        <select aria-label="Model" value={modelId} disabled={!props.activeId||props.composerLocked} onChange={e=>onModelChange(e.target.value)}>
          {!models.length && !modelId && <option value="">Choose a model</option>}
          {modelId&&!models.some(model=>model.id===modelId)&&<option value={modelId}>{modelId} · unavailable</option>}
          {models.map(m=><option key={m.id} value={m.id}>{m.name ?? m.id}</option>)}
        </select>
        {props.conversationId&&<button disabled={props.composerLocked} onClick={props.onRoute}>Change model</button>}
        {!props.activeId ? (
          <span className="connection-hint">Add a server to get started</span>
        ) : (
          <span>{models.length===0?"No models available":`${models.length} saved ${models.length===1?"model":"models"}`}</span>
        )}
        <button className="context-meter" aria-label="Conversation context" onClick={props.onContext} disabled={!props.activeId}>
          <span>Context {props.contextInfo?`~${Math.round(props.contextInfo.usedTokens/100)/10}k / ${Math.round(props.contextInfo.limitTokens/100)/10}k`:'—'}</span>
          <progress max={100} value={props.contextInfo?.percent??0}/>
        </button>
        <button className="skill-picker" disabled={!props.activeId || !modelId} onClick={props.onAccess}>Chat access</button>
        <button className="skill-picker" onClick={props.onSkills}>Skills · {props.skillLabel}</button>
        {streaming && <span className="spinner" style={{ marginLeft: 8 }} />}
        {status && <span className="stream-status">{status}</span>}
      </div>

      <div className="messages" ref={scroller} onScroll={e=>props.onScroll(e.currentTarget.scrollTop)}>
        {props.historic&&<p role="status">Showing the exchange linked to Work. <button onClick={props.onCurrent}>Show current branch</button></p>}
        {props.inComparison&&props.onReview&&<button onClick={()=>props.onReview?.()}>View comparison</button>}
        {props.onOpenWork&&<button onClick={props.onOpenWork}>Open in Work</button>}
        {props.conversationId&&<button className="link" onClick={props.onRuns}>Run activity</button>}
        {props.branch && props.branch.branches.length>1 && <label>Conversation branch{" "}
          <select aria-label="Conversation branch" value={props.branch.branchId} disabled={composerBusy}
            onChange={event=>props.onBranch(event.target.value)}>
            {props.branch.branches.map((item,index)=><option key={item.id} value={item.id}>{item.parentId?`Branch ${index+1}`:"Original conversation"}</option>)}
          </select></label>}
        {messages.length === 0 && (
          <div className="empty">
            <div className="welcome">
              <span className="eyebrow">BROWSER CHAT / WORKSPACE</span>
              <h1>{props.activeId ? "What are we working on?" : "Start with your model."}</h1>
              <p>{props.activeId ? "Ask a question, attach a document, or work through an idea. Your conversations are saved on this device." : "Connect a local server or an API, choose a model, and make room for your next idea."}</p>
              <div className="welcome-details">
                <div><span>01</span><strong>Connect</strong><p>LM Studio, oMLX, Ollama, or Anthropic.</p></div>
                <div><span>02</span><strong>Work</strong><p>Chat, read documents, and use tools.</p></div>
                <div><span>03</span><strong>Keep</strong><p>Saved history, memory, and exports.</p></div>
              </div>
              <div className="welcome-note">History stays on this device. Messages go to the server you choose.</div>
            </div>
          </div>
        )}

        {messages.slice(0,historyEnd).map((m) => (
          <div key={m.id} data-message-id={m.id} tabIndex={-1}>
          <MessageView message={m} conversationId={props.conversationId} branchId={props.branch?.branchId} files={props.files} onFiles={props.onFiles} onEdit={!composerBusy&&!props.historic&&props.branch?()=>props.onEdit(m):undefined} />
          {props.branch?.partialReplies?.filter(reply=>reply.afterMessageId===m.id).map(reply=><aside key={reply.runId} className="msg assistant" aria-label="Partial answer"><div className="avatar">AI</div><div className="body"><strong>Partial answer · {reply.reason==="timeout"?"Timed out":reply.reason==="stopped"?"Stopped":"Connection interrupted"}</strong><div className="markdown">{formatText(reply.text)}</div><button className="link" onClick={()=>void api.copyText(reply.text)}>Copy</button></div></aside>)}
          {m.role==="assistant"&&m.content&&!m.finishReason&&!m.toolCalls?.length&&!streaming&&props.branch?.messages.some(item=>item.id===m.id)&&props.onReview&&<button className="link" onClick={()=>props.onReview?.(m.id)}>Review answer</button>}
          {m.role==="assistant"&&!m.toolCalls?.length&&props.branch&&!props.historic&&<button className="link" onClick={()=>props.onFork(m)}>Branch from here</button>}</div>
        ))}
        {streaming&&<div className="activity-card" role="status"><div className="activity-heading"><span className="spinner"/><strong>{status||'Processing your request…'}</strong><span>{props.elapsed}s</span></div>{props.activeSkills.length>0&&<p>Skills: {props.activeSkills.join(', ')}</p>}<details><summary>Activity</summary>{props.activity.map((entry,i)=><p key={i}>{entry}</p>)}</details></div>}
        {!props.historic&&!streaming&&props.lastError&&<p className="setup-feedback" role="alert">{status}</p>}
        {props.draftSaveError&&<p className="setup-feedback" role="alert">Could not save the draft. {props.draftSaveError}</p>}
        {!props.historic&&!streaming&&messages.some(m=>m.role==='user')&&<div className="chat-actions">{canRetryOriginal(messages.filter(m=>m.role==="user").slice(-1)[0])&&<button onClick={()=>props.onRetry(true)}>Retry with original attachment</button>}<button onClick={()=>props.onRetry()}>{props.lastError?'Retry response':'Regenerate response'}</button>{props.activeSkills.length>0&&<span>Skills used: {props.activeSkills.join(', ')}</span>}</div>}
        <div ref={tailRef} />
      </div>

      <div className="composer" hidden={!!props.historic}>
        {props.editing&&<p>Sending this edit will create a new branch. <button disabled={composerBusy} onClick={props.onCancelEdit}>Cancel edit</button></p>}
        {attachments.length > 0 && (
          <div className="row-flex" style={{ marginBottom: 6 }}>
            {attachments.map((a, index) => (
              <span key={index} className="attachment">
                {a.name} ({Math.round(a.data.byteLength / 1024)} KB)
                <button className="icon" disabled={composerBusy} onClick={() => onClearAttachment(a)}>✕</button>
              </span>
            ))}
          </div>
        )}
        <div className="row">
          <textarea
            aria-label="Message"
            className="textarea"
            value={input}
            onChange={(e) => onInput(e.target.value)}
            onKeyDown={(e) => {
              if (e.key === "Enter" && !e.shiftKey) {
                e.preventDefault();
                onSend();
              }
            }}
            placeholder={props.activeId ? "Message…" : "Connect a first server to begin"}
            rows={1}
            disabled={!props.activeId || composerBusy}
          />
          <label className="button attach-button" title="Attach a file or image">
            Attach
            <input type="file" multiple hidden disabled={composerBusy} onChange={onFilePick} />
          </label>
          {props.pickingFiles && <span role="status">Reading files…</span>}
          {streaming && <button onClick={props.onStop}>Stop</button>}
          <button className="primary" onClick={onSend} disabled={!props.activeId || !modelId || composerBusy || props.pickingFiles || (!input.trim() && !attachments.length)}>
            Send
          </button>
        </div>
      </div>
    </main>
  );
}

/* -------------------------- Message view -------------------------- */

function canRetryOriginal(message:LocalMessage|undefined):boolean {
  const view=message?.attachments;
  return !!view && (view.legacy===true || (view.files.length===1 && view.files[0].coverage==="partial" && !!message?.content?.slice(view.files[0].start,view.files[0].end).startsWith("\n\nAttached "+view.files[0].name+" (saved excerpt only;")));
}

function MessageView({ message, conversationId,branchId, files, onFiles, onEdit }: {
  message:LocalMessage; conversationId?:string; branchId?:string; files:FileMeta[]; onFiles:()=>void; onEdit?:()=>void
}) {
  const [fileError,setFileError]=useState("");
  if (message.role === "user") {
    return (
      <div className="msg user">
        <div className="avatar">U</div>
        <div className="body">
          {message.attachments ? <>
            <div>{message.attachments.prompt}</div>
            {message.attachments.files.map((file,index)=><details key={index}><summary>{file.name} · {file.coverage==="full"?"Full extracted text":file.coverage==="partial"?"Partial coverage":"No extracted text"}</summary>
              <pre className="instructions-preview">{message.content?.slice(file.start,file.end)}</pre></details>)}
          </> : message.content && <div>{message.content}</div>}
          {onEdit&&<button className="link copy-message" onClick={onEdit}>Edit and resend</button>}
          {(message.images ?? []).map((img, i) => (
            <img key={i} src={`data:${img.mimeType};base64,${img.data}`} style={{ maxWidth: 260, borderRadius: 8, marginTop: 8 }} />
          ))}
        </div>
      </div>
    );
  }

  if (message.role === "tool") {
    const text=message.toolResult ?? message.content ?? "";
    let output:FileMeta|null=null;
    try{const parsed=JSON.parse(text);if(typeof parsed.name==='string'&&typeof parsed.size==='number'&&typeof parsed.path==='string')output=parsed;}catch{}
    const file=output&&files.find(item=>item.name===output!.name&&item.path===output!.path&&item.size===output!.size&&item.mtime===output!.mtime);
    return <div className="msg tool-message"><div className="body">{output?<div className="created-file">
      <strong>Created {output.name}</strong><span>{Math.max(1,Math.round(output.size/1024))} KB</span>
      {file&&!fileError&&conversationId?<>
        <button onClick={()=>void api.openScratchFile(file.name,conversationId,file,branchId).catch(error=>setFileError(error.message))}>Open</button>
        <button onClick={()=>void api.saveScratchFile(file.name,conversationId,file,branchId).catch(error=>setFileError(error.message))}>Save a copy</button>
      </>:<><span role="status">{fileError||"Unresolved file reference. Check earlier unassigned files or restore the original from your backup."}</span>
        <button onClick={()=>{setFileError("");onFiles();}}>Review files</button></>}
      </div>:<details><summary>Tool result</summary><div className="toolresult">{text}</div></details>}</div></div>;
  }

  // assistant
  return (
    <div className="msg assistant">
      <div className="avatar">AI</div>
      <div className="body">
        {message.finishReason==="length"&&<strong role="status">Partial answer · Output limit reached</strong>}
        {message.content && <div className="markdown">{formatText(message.content)}</div>}
        {message.content&&<button className="link copy-message" onClick={()=>void api.copyText(message.content!)}>Copy</button>}
        {(message.toolCalls ?? []).map((tc, i) => (
          <details key={i} className="toolcall">
            <summary className="tc-head">Tool · {tc.name.replace(/^mcp__/, "").replace(/__/g," · ").replace(/_/g," ")}</summary>
            <div style={{ color: "var(--muted)", fontSize: 12, whiteSpace: "pre-wrap" }}>
              {typeof tc.arguments === "string" ? tc.arguments : JSON.stringify(tc.arguments, null, 2)}
            </div>
          </details>
        ))}
      </div>
    </div>
  );
}

/* ------------------------------ utils ----------------------------- */

function formatText(text: string) {
  return <ReactMarkdown remarkPlugins={[remarkGfm]} components={{a:({href,children})=><a href={href} onClick={e=>{e.preventDefault();if(href)void api.openLink(href);}}>{children}</a>,img:({alt})=><span>{alt??'Image reference'}</span>}}>{text}</ReactMarkdown>;
}

function encodeImage(file:{name:string;type:string;data:ArrayBuffer},signal:AbortSignal):Promise<ImagePart> {
  let cancel:(()=>void)|undefined;
  return new Promise<ImagePart>((resolve,reject)=>{
    signal.throwIfAborted();
    const reader=new FileReader();
    cancel=()=>{reject(signal.reason);reader.abort();};
    signal.addEventListener("abort",cancel,{once:true});
    const failed=()=>reject(Error(`Could not prepare image ${file.name}.`));
    reader.onerror=failed;
    reader.onabort=failed;
    reader.onload=()=>{
      const url=reader.result;
      if(typeof url!=="string"){failed();return;}
      resolve({type:"image",data:url.slice(url.indexOf(",")+1),mimeType:file.type});
    };
    reader.readAsDataURL(new Blob([file.data]));
  }).finally(()=>{if(cancel)signal.removeEventListener("abort",cancel);});
}

/* ----------------------------- mount ------------------------------ */

createRoot(document.getElementById("root")!).render(<ChatDesktop Pane={App}/>);
