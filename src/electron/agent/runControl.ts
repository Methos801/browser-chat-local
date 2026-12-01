import { hostname, networkInterfaces } from "node:os";

import type { EffectDetails, RunControl } from "../runTypes";
export type { EffectDetails, EffectUsage, RunControl } from "../runTypes";

/** Local preflight or an explicit provider validation rejection, prior to performing the requested effect. */
export class EffectNotStarted extends Error {}
/** Remote execution was explicitly acknowledged; its response could not be used as an assistant answer. */
export class EffectCompletedError extends Error {
  constructor(message: string, public readonly code?: string) { super(message); }
}

/** Do not turn uncertain external work or ledger failure into a prompt to try again. */
export class UncertainEffectError extends Error {}
export class ModelResponseError extends UncertainEffectError {}

export function interruptedModelMessage(error:unknown,signal?:AbortSignal):string {
  if(error instanceof ModelResponseError)return error.message;
  if(signal?.reason?.name==="TimeoutError"||(error instanceof Error&&error.name==="TimeoutError"))return "The model timed out before the reply finished. Increase the timeout in Settings or try a smaller request.";
  if(signal?.aborted)return "The model request was stopped.";
  return "The model connection ended before a complete answer arrived. Check that the selected model is still running.";
}
export class RunControlFailure extends Error {}

export async function runEffect<T>(control: RunControl | undefined, details: EffectDetails, start: () => Promise<T>): Promise<T> {
  let started = false;
  const checked = () => {
    control?.assertLive();
    if (details.authorize && !details.authorize()) throw new EffectNotStarted("The operation is no longer within its approved scope.");
    started = true;
    return start();
  };
  if (!control) return checked();
  let result: T;
  try { result = await control.effect(details, checked); }
  catch (error) {
    if (error instanceof EffectNotStarted || error instanceof EffectCompletedError || error instanceof UncertainEffectError) throw error;
    if (!started) throw new RunControlFailure(error instanceof Error ? error.message : "Could not start the operation.");
    if (details.kind==="model") throw new ModelResponseError(interruptedModelMessage(error,control.signal));
    if (details.external) throw new UncertainEffectError("The remote operation may have completed. Check its receipt before retrying.");
    throw error;
  }
  control.assertLive();
  return result;
}

export type RunPriority = "foreground" | "dependency" | "preparation" | "maintenance";
const ranks: Record<RunPriority,number> = {foreground:0, dependency:1, preparation:2, maintenance:3};

export function capacityGroup(endpoint: string): string {
  const url = new URL(endpoint);
  if (url.protocol !== "http:" && url.protocol !== "https:") throw Error("The model route requires an HTTP endpoint.");
  const host = url.hostname.replace(/^\[|\]$/g, "").replace(/\.$/, "").toLowerCase();
  if (host === "localhost" || host.endsWith(".localhost") || host === "::1" || /^127\./.test(host) || /^::ffff:7f[0-9a-f]{2}:/.test(host) ||
      host === hostname().toLowerCase() || Object.values(networkInterfaces()).some(interfaces =>
        interfaces?.some(address => address.address.toLowerCase() === host))) return "local";
  return "host:" + host;
}

interface QueuedRun {
  group: string; priority: RunPriority; signal: AbortSignal;
  start: () => Promise<void>; cancel: () => void;
}

/** One active run per physical model host; one global slot is reserved for foreground work. */
export class RunScheduler {
  private active = new Set<string>();
  private activeBackground = 0;
  private queue: QueuedRun[] = [];
  constructor(private readonly maxConcurrent = 4) {
    if (!Number.isSafeInteger(maxConcurrent) || maxConcurrent < 1) throw Error("Invalid model concurrency limit.");
  }

  schedule<T>(endpoint: string, priority: RunPriority, signal: AbortSignal, start: () => Promise<T>): Promise<T> {
    return new Promise<T>((resolve, reject) => {
      signal.throwIfAborted();
      if (!Object.prototype.hasOwnProperty.call(ranks, priority)) throw Error("Invalid run priority.");
      const group = capacityGroup(endpoint);
      const entry: QueuedRun = {
        group, priority, signal,
        start: async () => {
          try { signal.throwIfAborted(); const value = await start(); signal.throwIfAborted(); resolve(value); }
          catch (error) { reject(error); }
          finally { this.active.delete(group); if (priority !== "foreground") this.activeBackground--; this.drain(); }
        },
        cancel: () => {
          this.queue = this.queue.filter(item => item !== entry);
          reject(signal.reason);
        },
      };
      this.queue.push(entry);
      signal.addEventListener("abort", entry.cancel, {once:true});
      this.drain();
    });
  }

  private drain(): void {
    this.queue.sort((a,b) => ranks[a.priority] - ranks[b.priority]); // Stable within each priority.
    while (this.active.size < this.maxConcurrent) {
      const index = this.queue.findIndex(item => !this.active.has(item.group) &&
        (item.priority === "foreground" || this.activeBackground < Math.max(1, this.maxConcurrent - 1)));
      if (index === -1) return;
      const [entry] = this.queue.splice(index, 1);
      entry.signal.removeEventListener("abort", entry.cancel);
      this.active.add(entry.group);
      if (entry.priority !== "foreground") this.activeBackground++;
      void entry.start();
    }
  }
}
