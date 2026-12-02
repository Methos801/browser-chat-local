import { createHash, randomUUID } from "node:crypto";
import type { AppDb } from "./db";
import { MAX_CHAT_TIMEOUT_MS } from "../services/chatTimeout";
import { EffectCompletedError, EffectNotStarted, ModelResponseError, interruptedModelMessage, RunControlFailure, UncertainEffectError, type EffectDetails, type EffectUsage, type RunControl } from "../agent/runControl";

import type { ChatWait, FinalState, RunState, EffectState, EffectReceipt, RunActivity } from "../runTypes";
export type { EffectReceipt, RunActivity } from "../runTypes";
interface Entry extends RunActivity {
  version: 1;
  sessionId: string;
  generation: string;
  initialHead: number;
  deadlineMs: number|null;
  maxEffects: number;
  maxConcurrent: number;
}
export interface RunLease extends RunControl {
  readonly generation: string;
  readonly runId: string;
  claim(): Promise<void>;
  finish(status: FinalState): Promise<void>;
}
interface StartOptions {
  signal: AbortSignal;
  kind?: RunActivity["kind"];
  deadlineMs?: number|null;
  chatWait?: ChatWait;
  maxEffects?: number;
  maxConcurrent?: number;
  isAuthorized?: () => boolean;
}
interface Owner {
  session: string;
  branch: string;
  run: string;
  generation: string;
  signal: AbortSignal;
  stop: AbortController;
  detach(): void;
  authorized?: () => boolean;
  sequence: number;
  invoked: Set<string>;
  storageFailed: boolean;
}

const prefix = "run-ledger:v1:";
const component = (id: string) => Buffer.from(id).toString("base64url");
const sessionPrefix = (session: string) => prefix + component(session) + ":";
const storageKey = (session: string, run: string) => sessionPrefix(session) + component(run);
const time = () => new Date().toISOString();
const unfinished = (state: RunState) => state === "queued" || state === "claimed" || state === "running";
const terminal = (state: EffectState) => state === "confirmed" || state === "failed" || state === "unknown";

function decode(row: {key:string;value:string}): Entry {
  const item: Entry = JSON.parse(row.value);
  if (item.version !== 1 || typeof item.sessionId !== "string" || typeof item.runId !== "string" ||
      storageKey(item.sessionId, item.runId) !== row.key || !Array.isArray(item.effects) ||
      !["chat","compaction","work-answer","work-preparation-proposal","role-review","role-worker"].includes(item.kind) || !["queued","claimed","running","completed","failed","cancelled","interrupted"].includes(item.state) ||
      item.effects.some(effect => !effect || !/^[0-9a-f]{64}$/.test(effect.key) ||
        !["model","connector","fetch","file"].includes(effect.kind) || !["prepared","submitted","confirmed","failed","unknown"].includes(effect.state)) ||
      !Number.isSafeInteger(item.maxEffects) || item.maxEffects < 1 || !Number.isSafeInteger(item.maxConcurrent) ||
      item.maxConcurrent < 1 || !(Number.isSafeInteger(item.deadlineMs)||(item.deadlineMs===null&&(item.kind==="chat"||(item.kind==="work-answer"&&item.effectiveChatTimeoutMs===0)))) || typeof item.generation !== "string") {
    throw Error("The activity ledger requires recovery.");
  }
  return item;
}

function summary(details: EffectDetails): Pick<EffectReceipt, "operation" | "destination"> {
  const fallback = {model:"Model request",connector:"Connector call",fetch:"Web request",file:"Chat file"};
  const operation = /^[a-z][a-z0-9_.-]{0,95}$/i.test(details.operation) &&
    !/(?:token|secret|password|credential|api.?key|^sk-|^gh[pousr]_)/i.test(details.operation)
    ? details.operation : fallback[details.kind];
  let destination = {model:"Configured model endpoint",connector:"Configured connector",fetch:"Approved web destination",file:"Chat files"}[details.kind];
  if (details.kind === "file" && operation === "work.saveMarkdown") destination = "Local Work artifacts";
  if (details.kind === "file" && operation === "work.recordPreparationRequest") destination = "Local Work preparation";
  if (details.kind !== "file") {
    try {
      const url = new URL(details.destination);
      if ((url.protocol === "https:" || url.protocol === "http:") && url.origin.length <= 300) destination = url.origin;
    } catch { /* Local and opaque route descriptors use a fixed label. */ }
  }
  return { operation, destination };
}

function settle(effect: EffectReceipt, state: "confirmed" | "failed" | "unknown", reason: string, usage?: EffectUsage): void {
  if (terminal(effect.state)) return;
  effect.state = state;
  effect.finishedAt = time();
  effect.elapsedMs = Math.max(0, Date.parse(effect.finishedAt) - Date.parse(effect.submittedAt ?? effect.preparedAt));
  effect.reason = reason;
  for (const field of ["inputTokens", "outputTokens", "outputBytes"] as const) {
    const amount = usage?.[field];
    if (typeof amount === "number" && Number.isSafeInteger(amount) && amount >= 0) effect[field] = amount;
  }
}

// An uncooperative transport can outlive Stop. Consume its eventual resolution
// or rejection, release the local waiter immediately, and never install it.
function untilAbort<T>(pending: Promise<T>, signal: AbortSignal): Promise<T> {
  return new Promise<T>((resolve, reject) => {
    const stop = () => reject(signal.reason);
    signal.addEventListener("abort", stop, { once: true });
    pending.then(resolve, reject).finally(() => signal.removeEventListener("abort", stop));
    if (signal.aborted) stop();
  });
}

export class RunLedger {
  private readonly owners = new Map<string, Owner>();
  constructor(private readonly db: AppDb) {}

  private read(session: string, run: string): Entry | undefined {
    const row = this.db.get<{key:string;value:string}>("SELECT key,value FROM meta WHERE key=?", [storageKey(session, run)]);
    return row && decode(row);
  }

  private save(row: Entry): void {
    this.db.run("INSERT OR REPLACE INTO meta(key,value) VALUES(?,?)", [storageKey(row.sessionId, row.runId), JSON.stringify(row)]);
  }

  private entries(pattern: string): Entry[] {
    return this.db.all<{key:string;value:string}>("SELECT key,value FROM meta WHERE key GLOB ?", [pattern]).map(decode);
  }

  receipts(session: string, branch?: string): RunActivity[] {
    return this.entries(sessionPrefix(session) + "*").filter(row => branch === undefined || row.branchId === branch)
      .sort((a,b) => b.startedAt.localeCompare(a.startedAt) || b.runId.localeCompare(a.runId))
      .map(({runId,branchId,kind,state,startedAt,endedAt,reason,cost,effects,effectiveChatTimeoutMs,effectiveChatTimeoutSource}) =>
        ({runId,branchId,kind,state,startedAt,endedAt,reason,cost,effects,...(effectiveChatTimeoutMs===undefined?{}:{effectiveChatTimeoutMs}),...(effectiveChatTimeoutSource?{effectiveChatTimeoutSource}:{})}));
  }

  private ownedHead(row: Entry): boolean {
    if (row.kind === "compaction" || row.kind === "work-preparation-proposal" || row.kind==="role-review" || row.kind==="role-worker") return !!this.db.get("SELECT 1 FROM branch_heads WHERE session_id=? AND id=? AND revision=?",
      [row.sessionId, row.branchId, row.initialHead]);
    return !!this.db.get("SELECT 1 FROM branch_runs r JOIN branch_heads h ON h.session_id=r.session_id AND h.id=r.branch_id " +
      "WHERE r.session_id=? AND r.branch_id=? AND r.id=? AND r.status='running' AND r.owned_revision=h.revision",
      [row.sessionId, row.branchId, row.runId]);
  }

  private current(owner: Owner, state: "queued" | "claimed" | "running" = "running"): Entry {
    owner.signal.throwIfAborted();
    if (owner.storageFailed) throw new RunControlFailure("The run could not persist its journal.");
    const row = this.read(owner.session, owner.run);
    if (!row || row.branchId !== owner.branch || row.generation !== owner.generation || row.state !== state ||
        !this.ownedHead(row)) throw Error("This run no longer owns the current branch.");
    if (row.deadlineMs!==null&&Date.now() >= row.deadlineMs) {
      owner.stop.abort(new DOMException("The run deadline expired.", "TimeoutError"));
      owner.signal.throwIfAborted();
    }
    if (owner.authorized && !owner.authorized()) throw Error("Run authorization changed.");
    if (row.effects.some(effect => effect.state === "unknown")) throw new UncertainEffectError("A previous submission has an unknown outcome. Verify its receipt first.");
    return row;
  }

  private async flush(owner: Owner): Promise<void> {
    try { await this.db.flush(); }
    catch {
      owner.storageFailed = true;
      throw new RunControlFailure("Could not persist the run journal. Execution stopped.");
    }
  }

  async start(session: string, branch: string, run: string, options: StartOptions): Promise<RunLease> {
    const kind = options.kind ?? "chat";
    const maxEffects = options.maxEffects ?? 32, maxConcurrent = options.maxConcurrent ?? 8;
    const chatWait=options.chatWait && Object.freeze({...options.chatWait});
    if (chatWait && (!["chat","work-answer"].includes(kind) || options.deadlineMs!==undefined ||
        !Number.isSafeInteger(chatWait.timeoutMs) || chatWait.timeoutMs<0 || chatWait.timeoutMs>MAX_CHAT_TIMEOUT_MS ||
        !["chat","primary","general","default"].includes(chatWait.source))) throw Error("Invalid foreground Chat wait time.");
    const startedAt=Date.now();
    const deadlineMs=chatWait?(chatWait.timeoutMs?startedAt+chatWait.timeoutMs:null):
      options.deadlineMs===undefined?(kind==="chat"?null:startedAt+5*60_000):options.deadlineMs;
    const validDeadline=deadlineMs===null?(kind==="chat"||(kind==="work-answer"&&chatWait?.timeoutMs===0)):Number.isSafeInteger(deadlineMs)&&deadlineMs-startedAt<=MAX_CHAT_TIMEOUT_MS;
    if (!["chat","compaction","work-answer","work-preparation-proposal","role-review","role-worker"].includes(kind) || !run || !validDeadline || !Number.isSafeInteger(maxEffects) || maxEffects < 1 || maxEffects > 4096 ||
        !Number.isSafeInteger(maxConcurrent) || maxConcurrent < 1 || maxConcurrent > 128) throw Error("Invalid run limits.");
    const generation = randomUUID();
    this.db.transaction(() => {
      if (this.read(session, run)) throw Error("This run already has a durable claim or receipt.");
      const head = this.db.get<{revision:number}>("SELECT revision FROM branch_heads WHERE id=? AND session_id=?", [branch,session]);
      if (!head) throw Error("Conversation branch is unavailable.");
      const row: Entry = { version:1, sessionId:session, runId:run, branchId:branch, kind, generation, initialHead:head.revision,
        state:"queued", startedAt:new Date(startedAt).toISOString(), deadlineMs,effectiveChatTimeoutMs:chatWait?.timeoutMs,effectiveChatTimeoutSource:chatWait?.source, maxEffects, maxConcurrent, reason:"Waiting for execution capacity.", cost:"unknown", effects:[] };
      if (!this.ownedHead(row)) throw Error("The run does not own this branch.");
      this.save(row);
    });
    const stop = new AbortController();
    const signals=[stop.signal,options.signal];
    if(deadlineMs!==null)signals.push(AbortSignal.timeout(Math.max(0,deadlineMs-Date.now())));
    const signal=AbortSignal.any(signals);
    const cancelled = () => { void this.cancel(session, branch, run).catch(() => {
      console.error("[run] Could not flush cancellation. Recovery will reconcile the durable journal.");
    }); };
    const owner: Owner = {session,branch,run,generation,stop,signal,authorized:options.isAuthorized,sequence:0,invoked:new Set(),storageFailed:false,
      detach:() => signal.removeEventListener("abort", cancelled)};
    this.owners.set(storageKey(session,run), owner);
    signal.addEventListener("abort", cancelled, {once:true});
    try { await this.flush(owner); }
    catch (error) {
      this.release(owner);
      if (this.read(session,run)?.state === "queued") {
        // A control was never issued. The accepting caller still owns the
        // branch row and records why its turn failed.
        this.db.run("DELETE FROM meta WHERE key=?", [storageKey(session,run)]);
      }
      throw error;
    }
    if (signal.aborted) await this.cancel(session,branch,run);
    return {signal,chatWait,generation,runId:run,claim:() => this.claim(owner),assertLive:() => {this.current(owner);},
      effect:<T>(details:EffectDetails, start:()=>Promise<T>) => this.effect(owner,details,start),
      finish:(state:FinalState) => this.finish(owner,state)};
  }

  private async claim(owner: Owner): Promise<void> {
    for (const [from,to] of [["queued","claimed"],["claimed","running"]] as const) {
      const row = this.current(owner,from);
      row.state = to;
      row.reason = to === "claimed" ? "Execution capacity claimed." : "Running on the selected route.";
      this.save(row);
      await this.flush(owner);
    }
    this.current(owner);
  }

  private checkEffect(owner: Owner, details: EffectDetails): Entry {
    const row = this.current(owner);
    if (details.authorize && !details.authorize()) throw new EffectNotStarted("The effect is no longer authorized.");
    return row;
  }

  private async effect<T>(owner: Owner, details: EffectDetails, start: ()=>Promise<T>): Promise<T> {
    if (!["model","connector","file","fetch"].includes(details.kind) ||
        (details.key !== undefined && (typeof details.key !== "string" || !details.key || details.key.length > 1024))) {
      throw Error("Invalid host effect identity.");
    }
    const identity = details.key === undefined ? ["ordinal", ++owner.sequence] : ["logical", details.key];
    const key = createHash("sha256").update(JSON.stringify([owner.run, identity])).digest("hex");
    let exhausted = false;
    this.db.transaction(() => {
      const row = this.checkEffect(owner,details);
      if (row.effects.some(effect => effect.key === key)) throw Error("This effect was already reserved. Check its receipt.");
      if (row.effects.length >= row.maxEffects || row.effects.filter(effect => !terminal(effect.state)).length >= row.maxConcurrent) {
        row.reason = "The shared run budget or concurrent effect limit was reached.";
        exhausted = true;
      } else {
        row.effects.push({key,kind:details.kind,...summary(details),state:"prepared",preparedAt:time(),
          reason:"Reserved. No submission recorded.",cost:"unknown"});
      }
      this.save(row);
    });
    await this.flush(owner);
    if (exhausted) throw Error("The shared effect budget or concurrency limit was reached.");
    let invoked = false;
    let result: T;
    try {
      const row = this.checkEffect(owner,details);
      const effect = row.effects.find(item => item.key === key)!;
      if (effect.state !== "prepared") throw Error("The effect reservation is unavailable.");
      effect.state = "submitted";
      effect.submittedAt = time();
      effect.reason = "Submitted. Awaiting an acknowledgement.";
      this.save(row);
      await this.flush(owner);
      this.checkEffect(owner,details);
      owner.invoked.add(key);
      invoked = true;
      result = await untilAbort(Promise.resolve(start()), owner.signal);
    } catch (error) {
      const state = !invoked || error instanceof EffectNotStarted ? "failed" : error instanceof EffectCompletedError ? "confirmed" : "unknown";
      const reason = state === "failed" ? "The requested effect did not start." : state === "confirmed" ?
        "Execution acknowledged. No usable result was accepted." : details.kind==="model" ? interruptedModelMessage(error,owner.signal) : "Submission may have completed. Check the destination before trying again.";
      await this.record(owner,key,state,reason,details);
      if (state === "unknown" && details.kind==="model") throw new ModelResponseError(reason);
      if (state === "unknown" && details.external) throw new UncertainEffectError(reason);
      throw error;
    } finally { owner.invoked.delete(key); }
    // A received acknowledgement is evidence even if the branch or grant
    // changed during the operation. Only a still-authorized owner gets the
    // result, and cancellation/recovery cannot rewrite a terminal receipt.
    await this.record(owner,key,"confirmed","Completion acknowledged.",details);
    this.current(owner);
    if (details.authorize && !details.authorize()) throw Error("Authorization changed before result acceptance.");
    return result;
  }

  private async record(owner: Owner, key: string, state: "confirmed" | "failed" | "unknown", reason: string, details: EffectDetails): Promise<void> {
    const row = this.read(owner.session,owner.run);
    const effect = row?.effects.find(item => item.key === key);
    if (!row || row.generation !== owner.generation || !effect) return;
    if (!unfinished(row.state) || terminal(effect.state)) return this.flush(owner);
    let usage: EffectUsage | undefined;
    if (state === "confirmed") {
      try { usage = details.usage?.(); } catch { /* Optional metering cannot change a known outcome. */ }
    }
    settle(effect,state,reason,usage);
    this.save(row);
    await this.flush(owner);
  }

  private release(owner: Owner): void {
    owner.detach();
    if (this.owners.get(storageKey(owner.session,owner.run)) === owner) this.owners.delete(storageKey(owner.session,owner.run));
  }

  private end(row: Entry, state: FinalState | "interrupted", owner?: Owner): void {
    if (!unfinished(row.state)) return;
    this.db.transaction(() => {
      for (const effect of row.effects) {
        if (terminal(effect.state)) continue;
        const uncertain = effect.state === "submitted" && (!owner || owner.invoked.has(effect.key));
        settle(effect, uncertain ? "unknown" : "failed", uncertain ? (effect.kind==="model" ? "The provider did not confirm a complete reply." : "Submission may have completed. Verify at the destination.") :
          "Stopped before the effect started.");
      }
      row.state = state;
      row.endedAt = time();
      if (state === "cancelled") {
        const timedOut = owner ? owner.signal.reason?.name==="TimeoutError" : row.deadlineMs!==null&&Date.now() >= row.deadlineMs;
        row.reason = timedOut ? "Run deadline expired." : "Run stopped.";
      }
      else if (state === "interrupted") row.reason = "Application restarted before completion.";
      else if (state === "completed") row.reason = "Run completed.";
      else if (!row.reason.includes("budget")) row.reason = "Run failed.";
      if (row.kind === "chat" || row.kind === "work-answer") this.db.run("UPDATE branch_runs SET status=?,ended_at=? WHERE id=? AND session_id=? AND branch_id=? AND status='running'",
        [state,row.endedAt,row.runId,row.sessionId,row.branchId]);
      this.save(row);
    });
  }

  private async finish(owner: Owner, state: FinalState): Promise<void> {
    const row = this.read(owner.session,owner.run);
    if (!row || row.generation !== owner.generation) return;
    if (!unfinished(row.state)) return this.db.flush();
    if (state === "completed") {
      this.current(owner);
      if (row.effects.some(effect => !terminal(effect.state))) throw Error("The run still has an outstanding effect.");
    }
    this.end(row,state,owner);
    this.release(owner);
    if (state !== "completed") owner.stop.abort(Error("Run finished."));
    await this.db.flush();
  }

  async cancel(session: string, branch: string, run: string): Promise<void> {
    const row = this.read(session,run);
    if (!row || row.branchId !== branch) return;
    if (!unfinished(row.state)) return this.db.flush();
    const owner = this.owners.get(storageKey(session,run));
    this.end(row,"cancelled",owner);
    if (owner) {
      this.release(owner);
      owner.stop.abort(Error("Run stopped."));
    }
    await this.db.flush();
  }

  async recover(): Promise<void> {
    for (const row of this.entries(prefix + "*")) {
      if (!this.owners.has(storageKey(row.sessionId,row.runId)) && unfinished(row.state)) this.end(row,"interrupted");
    }
    await this.db.flush();
  }

  async reconcile(session: string, branch: string, run: string, effectKey: string, outcome: "confirmed" | "no-effect"): Promise<void> {
    return this.saveObservation(session,branch,run,effectKey,outcome,"user");
  }

  /** The checkpoint store has verified the version bytes, branch, owner and producing run. */
  async reconcileSavedWorkArtifact(session:string,branch:string,run:string,effectKey:string):Promise<void>{
    return this.saveObservation(session,branch,run,effectKey,"confirmed","local-artifact");
  }

  private async saveObservation(session:string,branch:string,run:string,effectKey:string,outcome:"confirmed"|"no-effect",verifiedBy:"user"|"local-artifact"){
    if (outcome !== "confirmed" && outcome !== "no-effect") throw Error("Choose an observed outcome.");
    this.db.transaction(() => {
      const row = this.read(session,run);
      const effect = row?.effects.find(item => item.key === effectKey);
      if (!row || row.branchId !== branch || unfinished(row.state) || effect?.state !== "unknown" ||
          !this.db.get("SELECT 1 FROM branch_heads WHERE session_id=? AND id=?", [session,branch])) {
        throw Error("This receipt is unavailable for verification.");
      }
      if (verifiedBy==="local-artifact" && (row.kind!=="work-answer" || row.state!=="interrupted" || effect.kind!=="file" ||
          effect.operation!=="work.saveMarkdown" || !effect.submittedAt)) throw Error("This receipt requires an external observation.");
      if (effect.reconciliation) {
        if (effect.reconciliation.outcome !== outcome) throw Error("A different observation is already recorded.");
        return;
      }
      // An observation preserves the original uncertain submission and its timestamps.
      effect.reconciliation = {outcome,verifiedBy,verifiedAt:time()};
      this.save(row);
    });
    await this.db.flush();
  }

  /** Main calls this inside the same transaction as deleting the branch history. */
  dropSession(session: string): void {
    for (const owner of this.owners.values()) {
      if (owner.session !== session) continue;
      this.release(owner);
      owner.stop.abort(Error("Conversation removed."));
    }
    this.db.run("DELETE FROM meta WHERE key GLOB ?", [sessionPrefix(session) + "*"]);
  }
}
