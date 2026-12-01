import { runEffect, type RunControl } from "./runControl";
import type { ChatRequest, ToolSpec } from "../ipc";

export type ToolArguments = Record<string, unknown>;

/** Issued by the host. Each call consults current scope, including revocation. */
export interface InvocationAuthority {
  allows(name: string, args?: ToolArguments): boolean;
  files(): readonly string[];
  onFileCreated(name: string): void;
  signal?: AbortSignal;
  control?: RunControl;
}

export interface InvocationContext extends InvocationAuthority {
  specs(): ToolSpec[];
  invoke(name: string, args: ToolArguments | string): Promise<string>;
}

/** Connections without a policy can perform a chat turn with no tool rights. */
export const noToolAuthority: InvocationAuthority = {
  allows: () => false,
  files: () => [],
  onFileCreated: () => { throw Error("Output creation is outside the current scope"); },
};

/** Final host check shared by typed UI commands, tool calls and trusted events. */
export async function performScopedOperation<T>(
  authority: InvocationAuthority, name: string, args: ToolArguments, effect: () => T | Promise<T>,
): Promise<T> {
  authority.control?.assertLive();
  authority.signal?.throwIfAborted();
  if (!authority.allows(name, args)) throw Error("Operation is outside the current scope");
  const result = await effect();
  authority.signal?.throwIfAborted();
  if (!authority.allows(name, args)) throw Error("Operation scope changed before the result was accepted");
  return result;
}

/** The native byte reader used by selected-file commands and the scratch_read tool. */
export function readScopedScratch<T extends Uint8Array>(authority: InvocationAuthority, name: string, read: (name:string) => T): Promise<T> {
  const scoped: InvocationAuthority = {
    ...authority,
    allows: (operation, args) => operation === "scratch_read" && args?.name === name &&
      authority.files().includes(name) && authority.allows(operation,args),
  };
  return performScopedOperation(scoped, "scratch_read", {name}, () => read(name));
}

export function readScratchForCommand<T extends Uint8Array>(files: () => readonly string[], name: string, read: (name:string) => T): Promise<T> {
  return readScopedScratch({...noToolAuthority, files, allows: operation => operation === "scratch_read"}, name, read);
}

export function requestedToolNames(req: Pick<ChatRequest, "tools" | "toolNames">): string[] | undefined {
  const sets: string[][] = [];
  if (req.tools !== undefined) {
    if (!Array.isArray(req.tools) || req.tools.some(tool => !tool || typeof tool.name !== "string")) {
      throw Error("Invalid tool selection");
    }
    sets.push(req.tools.map(tool => tool.name));
  }
  if (req.toolNames !== undefined) {
    if (!Array.isArray(req.toolNames) || req.toolNames.some(name => typeof name !== "string")) {
      throw Error("Invalid tool selection");
    }
    sets.push(req.toolNames);
  }
  return sets.length ? [...new Set(sets[0])].filter(name => sets.every(set => set.includes(name))) : undefined;
}

export function toolArguments(raw: unknown): ToolArguments {
  let args = raw;
  if (typeof args === "string") {
    try { args = JSON.parse(args); }
    catch { throw Error("Tool arguments must contain a valid JSON object"); }
  }
  if (!args || typeof args !== "object" || Array.isArray(args)) {
    throw Error("Tool arguments must be an object");
  }
  return args as ToolArguments;
}

interface ScopedFetchOptions {
  control?: RunControl;
  operation?: string;
  authorize(url: string): boolean;
  signal?: AbortSignal;
  maxBytes: number;
  timeoutMs?: number;
  headers?: Record<string, string>;
  body?: string;
}

/** Authorize each destination before sending, and bound the decompressed response as it arrives. */
export async function fetchScopedBytes(url: string, options: ScopedFetchOptions): Promise<{
  bytes: Uint8Array; url: string; contentType: string;
}> {
  const timeout = AbortSignal.timeout(options.timeoutMs ?? 30000);
  const signals = [timeout];
  if (options.signal) signals.push(options.signal);
  if (options.control) signals.push(options.control.signal);
  const signal = AbortSignal.any(signals);
  let current = new URL(url);
  const headers = new Headers(options.headers);
  for (let redirects = 0; redirects <= 5; redirects++) {
    const destination = current;
    const authorize = () => !signal.aborted && ["http:", "https:"].includes(destination.protocol) &&
      !destination.username && !destination.password && options.authorize(destination.href);
    const hop = await runEffect(options.control, {
      kind:"fetch", operation:options.operation ?? "download", destination:destination.origin, external:true, authorize,
    }, async () => {
      signal.throwIfAborted();
      const response = await fetch(destination, {
        redirect:"manual", method:options.body === undefined ? "GET" : "POST", body:options.body, headers, signal,
      });
      if ([301,302,303,307,308].includes(response.status)) {
        await response.body?.cancel();
        const target = response.headers.get("location");
        if (!target || options.body !== undefined) throw Error("Redirect is unavailable for this request");
        return {redirect: new URL(target, destination)};
      }
      if (!response.ok || Number(response.headers.get("content-length")) > options.maxBytes) {
        await response.body?.cancel();
        throw Error("Download failed or exceeded its byte limit (" + response.status + ")");
      }
      const reader = response.body?.getReader();
      const chunks: Uint8Array[] = [];
      let total = 0;
      if (reader) {
        try {
          while (true) {
            signal.throwIfAborted();
            const {done,value} = await reader.read();
            if (done) break;
            total += value.byteLength;
            if (total > options.maxBytes) throw Error("Download exceeds its byte limit");
            chunks.push(value);
          }
        } finally { await reader.cancel(); }
      }
      signal.throwIfAborted();
      if (!authorize()) throw Error("Destination grant was revoked");
      return {bytes:Buffer.concat(chunks,total), url:destination.href, contentType:response.headers.get("content-type") ?? ""};
    });
    if (hop.bytes !== undefined) return {bytes:hop.bytes, url:hop.url!, contentType:hop.contentType!};
    if (hop.redirect.origin !== current.origin && [...headers.keys()].some(key => key !== "user-agent" && key !== "accept"))
      throw Error("Cannot forward request headers to another origin");
    current = hop.redirect;
  }
  throw Error("Too many redirects");
}
