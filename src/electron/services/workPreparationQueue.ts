import { isDeepStrictEqual } from "node:util";
import type { PreparationRevision } from "../preparationTypes";
import type { WorkStore } from "../store/work";
import type { WorkPreparationStore } from "../store/workPreparation";
import type { PreparationClaim } from "../workTypes";
import { installedPreparationModule, invokePreparation } from "./workPreparationCatalog";

/** One CPU parser at a time. The persisted attachment journal owns queue order and recovery. */
export class WorkPreparationQueue {
  private processing?: Promise<void>;
  private requested = false;
  private current?: {taskId:string; revisionId:string; claim:PreparationClaim; controller:AbortController};

  constructor(
    private readonly store: WorkPreparationStore,
    private readonly work: WorkStore,
    private readonly changed: (taskId:string)=>void,
  ) {}

  get busy(): boolean { return !!this.processing; }

  wake(): void {
    this.requested = true;
    if (this.processing) return;
    this.processing = this.drain().catch(() => {
      // Storage failure stops this pass. A later host action or reopen can reconcile the journal.
      console.error("The local preparation queue could not save its progress.");
    }).finally(() => {
      this.processing = undefined;
      if (this.requested) this.wake();
    });
  }

  private async drain(): Promise<void> {
    do {
      this.requested = false;
      let claim: PreparationClaim | undefined;
      while ((claim = await this.store.next())) await this.execute(claim);
    } while (this.requested);
  }

  private async execute(claim: PreparationClaim): Promise<void> {
    const controller = new AbortController();
    const {projectId,taskId,sourceId,revisionId,name,mimeType,size,sha256} = claim;
    const revision: PreparationRevision = {projectId,taskId,sourceId,revisionId,name,mimeType,size,sha256};
    this.current = {taskId,revisionId,claim,controller};
    this.changed(taskId);
    try {
      if (!installedPreparationModule(claim.moduleVersion,claim.moduleDigest)) {
        await this.store.fail(claim,"denied","The approved parser version changed.");
        return;
      }
      const allows = (candidate:PreparationRevision) => isDeepStrictEqual(candidate,revision) && this.store.allows(claim);
      const result = await invokePreparation(claim,claim.entry??"event",revision, {
        signal:controller.signal, allows,
        read: () => {
          const bytes=this.work.readSource(projectId,taskId,sourceId,revisionId);
          this.store.noteRead(claim,bytes.byteLength);
          return bytes;
        },
      });
      await this.store.complete(claim,result);
    } catch (error) {
      if (controller.signal.aborted) await this.store.fail(claim,"cancelled","Local preparation was stopped.");
      else if (!this.store.allows(claim)) await this.store.fail(claim,"denied","The source or preparation permission changed.");
      else {
        let reason: string | undefined;
        if (error instanceof Error) {
          if (error.name==="TimeoutError" || error.message==="Local source preparation timed out.") reason="Local preparation timed out.";
          else if (/^[A-Za-z ]*bytes differ from the selected revision\.$/i.test(error.message)) reason="The saved bytes no longer match the selected source revision.";
          else if (error.message==="The local source parser could not run.") reason=error.message;
        }
        await this.store.fail(claim,"failed",reason);
      }
    } finally {
      this.current = undefined;
      this.changed(taskId);
    }
  }

  stopTask(taskId:string,revisionId?:string): void {
    if (this.current?.taskId === taskId && (!revisionId || this.current.revisionId === revisionId)) this.current.controller.abort();
  }

  stopIfIneligible(taskId:string):void {
    if(this.current?.taskId===taskId&&!this.store.allows(this.current.claim))this.current.controller.abort();
  }

  async stopAll(): Promise<void> {
    this.current?.controller.abort();
    await this.store.stopAll();
    await this.processing;
  }
}
