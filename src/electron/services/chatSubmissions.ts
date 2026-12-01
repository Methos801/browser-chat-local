/** Track the pane that started a send until its terminal event, including the interval before a fork has a run ID. */
export class ChatSubmissions {
  private readonly owners=new Set<{session:string;branch:string;send:string;controller:AbortController}>();

  start(session:string,branch:string,send:string,controller:AbortController):()=>void {
    const owner={session,branch,send,controller};
    this.owners.add(owner);
    return ()=>{this.owners.delete(owner);};
  }

  active(session:string|null,branch:string|null):boolean {
    return [...this.owners].some(item=>item.session===session&&item.branch===branch);
  }

  stop(session:string,branch:string,send:string):void {
    for(const item of this.owners)if(item.session===session&&item.branch===branch&&item.send===send){
      item.controller.abort(Error("Run stopped."));
    }
  }
}
