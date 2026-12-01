import type {ChatPanePatch,ChatPaneView} from "./chatPaneTypes";
import type {ChatPaneBridge} from "./chatPaneBridge";

type DraftPatch={sessionId:string|null;branchId:string|null;fields:ChatPanePatch};

/** Serializes renderer saves per open pane and keeps retries with their originating branch. */
export class PaneWriter {
  readonly instance=crypto.randomUUID();
  private closing=false;
  private pending:Promise<void>=Promise.resolve();
  private unsaved:DraftPatch|null=null;
  private batch:(DraftPatch&{result:Promise<void>})|null=null;
  private refreshRevision=false;
  private readonly pendingFiles=new Set<Promise<void>>();
  constructor(public saved:ChatPaneView, private readonly bridge:Pick<ChatPaneBridge,"saveChatPane"|"getChatPaneRevision"|"bindChatPane">){}
  private enqueue<T>(action:()=>Promise<T>):Promise<T>{
    const result=this.pending.then(action);
    this.pending=result.then(()=>{},()=>{});
    return result;
  }
  async flush(){
    let retried=false;
    while(true){
      await Promise.all(this.pendingFiles);
      const pending=this.pending;
      await pending;
      if(pending!==this.pending||this.pendingFiles.size)continue;
      if(!this.unsaved)return;
      if(retried)throw Error("The draft could not be saved.");
      retried=true;
      await this.patch({});
    }
  }
  trackFileRead(read:Promise<void>){
    this.pendingFiles.add(read);
    void read.then(()=>this.pendingFiles.delete(read),()=>this.pendingFiles.delete(read));
  }
  private sameOwner(owner:Pick<DraftPatch,"sessionId"|"branchId">){
    return this.saved.sessionId===owner.sessionId&&this.saved.branchId===owner.branchId;
  }
  patch(patch:ChatPanePatch){
    if(this.closing)return Promise.resolve();
    const {id,sessionId,branchId}=this.saved;
    if(this.batch&&this.sameOwner(this.batch)){
      Object.assign(this.batch.fields,patch);
      return this.batch.result;
    }
    const queued={sessionId,branchId,fields:{...patch}};
    const result=this.enqueue(async()=>{
      if(this.batch?.result===result)this.batch=null;
      if(!this.sameOwner(queued))return;
      const fields={...(this.unsaved&&this.sameOwner(this.unsaved)?this.unsaved.fields:{}),...queued.fields};
      this.unsaved={sessionId,branchId,fields};
      if(this.refreshRevision){
        const actual=await this.bridge.getChatPaneRevision(id);
        if(!this.sameOwner(actual))throw Error("This Chat pane changed branches while saving its draft.");
        this.saved={...this.saved,revision:actual.revision};
        this.refreshRevision=false;
      }
      try {
        const ack=await this.bridge.saveChatPane({paneId:id,sessionId,branchId,expectedRevision:this.saved.revision,patch:fields});
        this.saved={...this.saved,...fields,revision:ack.revision,attachmentCount:fields.attachments?.length??this.saved.attachmentCount};
      } catch(error){
        this.refreshRevision=true;
        throw error;
      }
      this.unsaved=null;
    });
    this.batch={...queued,result};
    return result;
  }
  async close<T>(close:()=>Promise<T>){
    await this.flush();
    this.closing=true;
    try {
      await this.pending;
      if(this.unsaved)throw Error("The draft could not be saved before closing.");
      return await close();
    }catch(error){this.closing=false;throw error;}
  }
  async bind(id:string,branch?:string){
    await this.flush();
    return this.enqueue(async()=>{
      if(this.unsaved)throw Error("The current draft could not be saved. Retry before switching branches.");
      this.saved=await this.bridge.bindChatPane(this.saved.id,id,branch);
      return this.saved;
    });
  }
}
