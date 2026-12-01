/**
 * The bounded tool loop, extracted from ConnectionManager (Phase 2).
 *
 * One turn per iteration: ask the adapter, and if the model emitted tool
 * calls, run each through the ToolsRegistry, append the assistant tool-call
 * turn + the tool results once, and loop. Bounds keep small models from
 * looping away; a final iteration without tool calls ends the turn.
 */

import { randomUUID } from "node:crypto";
import { MAX_TOOL_CALLS_PER_ROUND, type ProtocolAdapter } from "../protocol/adapter";
import type { ChatEvent, ChatMessage, ChatRequest } from "../ipc";
import type { ToolsRegistry } from "./registry";
import { EffectCompletedError, RunControlFailure, UncertainEffectError } from "./runControl";
import { noToolAuthority, requestedToolNames, type InvocationAuthority } from "./invocation";

export interface ToolLoopOptions {
  /** Max model turns (adapter.chat calls) for this chat turn. */
  maxIterations?: number;
  /** Host-selected suggestions for omitted request selectors. */
  toolNames?: string[];
  authority?: InvocationAuthority;
  onMessage?: (m: ChatMessage) => void;
  prepare?: (req: ChatRequest) => ChatRequest;
  automaticRecovery?:boolean;
}

function providerHistory(messages: readonly ChatMessage[]): ChatMessage[] {
  const history: ChatMessage[] = [];
  for (let index = 0; index < messages.length; index++) {
    const message = messages[index];
    if (message.role === "tool") continue;
    if (message.role !== "assistant" || !message.toolCalls?.length) {
      history.push(message);
      continue;
    }

    // Stop can leave only part of a tool round in storage. Match results within
    // the same contiguous round, keeping the stored activity record intact.
    const expected = new Set(message.toolCalls.map(call => call.id));
    let complete = expected.size === message.toolCalls.length && !expected.has(undefined) && !expected.has("");
    const answered = new Set<string>();
    const results: ChatMessage[] = [];
    while (messages[index + 1]?.role === "tool") {
      const result = messages[++index];
      const id = result.toolCallId;
      if (!id || !expected.has(id)) continue;
      if (answered.has(id)) complete = false;
      answered.add(id);
      results.push(result);
    }
    if (complete && answered.size === expected.size) {
      history.push(message, ...results);
    } else if (message.content?.trim() || message.images?.length) {
      const { toolCalls: _calls, ...plainReply } = message;
      history.push(plainReply);
    }
  }
  return history;
}

export async function runToolLoop(
  adapter: ProtocolAdapter,
  request: ChatRequest,
  registry: ToolsRegistry,
  emit: (e: ChatEvent) => void,
  opts: ToolLoopOptions = {},
): Promise<ChatMessage> {
  const maxIter = opts.maxIterations ?? 6;
  const authority = opts.authority ?? noToolAuthority;
  const signals = [request.signal, authority.signal, request.control?.signal].filter((s): s is AbortSignal => s !== undefined);
  const signal = AbortSignal.any(signals);
  const live = () => { signal.throwIfAborted(); request.control?.assertLive(); };
  const scoped = registry.scoped({
    allows: (name, args) => authority.allows(name, args),
    files: () => authority.files(),
    onFileCreated: name => authority.onFileCreated(name),
    signal, control:request.control,
  }, requestedToolNames(request));
  const suggestions = opts.toolNames === undefined ? undefined : new Set(opts.toolNames);
  let toolsDisabled = false;
  const seenCalls = new Set<string>();

  let messages = providerHistory(request.messages);
  let last: ChatMessage = { role: "assistant", content: "" };

  for (let i = 0; i <= maxIter; i++) {
    live();
    emit({ type: "status", message: i ? "Checking tool results…" : "Processing your request…" });
    const tools = toolsDisabled ? [] : scoped.specs().filter(tool => !suggestions || suggestions.has(tool.name));
    const advertised = new Set(tools.map(tool => tool.name));
    const round: ChatRequest = { ...request, signal, messages: [...messages], tools, toolNames: undefined };
    let prepared = opts.prepare?.(round) ?? round;
    const submit = () => {
      live();
      const allowed = toolsDisabled ? [] : tools.filter(tool => scoped.allows(tool.name));
      advertised.clear();
      for (const tool of allowed) advertised.add(tool.name);
      return adapter.chat({ ...prepared, tools: allowed, toolNames: undefined, signal }, forward, () => {
        toolsDisabled = true;
        advertised.clear();
      });
    };
    // A completed reasoning-only response can request a distinct, bounded generation.
    let visible = false;
    let writing=false;
    const forward = (event: ChatEvent) => { live(); if(event.type === "token" && !writing){writing=true;emit({type:"status",message:"Writing a response…"});} if (event.type === "token" || event.type === "tool_call") visible = true; emit(event); };
    try { last = await submit(); }
    catch (err: any) {
      if(!visible && !signal.aborted && opts.automaticRecovery && err instanceof EffectCompletedError && err.code==='REASONING_BUDGET') {
        const expanded=opts.prepare?.({...round,maxOutputOverride:Number(prepared.params?.max_tokens??512)*2});
        if(!expanded || Number(expanded.params?.max_tokens)<=Number(prepared.params?.max_tokens))throw err;
        prepared=expanded;emit({type:'status',message:'Giving the model more room to finish its answer…'});
      } else throw err;
      last = await submit();
    }

    live();
    const calls = last.toolCalls;
    if (!calls || !calls.length) { opts.onMessage?.(last); return last; }
    if (i === maxIter) throw new Error("Tool iteration budget reached. No further tools were executed; increase the limit in Settings or narrow the task.");
    if (calls.length > MAX_TOOL_CALLS_PER_ROUND) throw Error("Too many tool calls in a single model response.");
    for (const call of calls) {
      call.id ??= "call_" + randomUUID();
      if (typeof call.id !== "string" || !call.id || seenCalls.has(call.id)) throw Error("The model repeated or supplied an invalid tool call ID.");
      seenCalls.add(call.id);
    }
    opts.onMessage?.(last);

    // Resolve every call in this turn, then append the assistant tool-call
    // message ONCE followed by all tool results. (Re-appending the assistant
    // message per call produced duplicate tool_calls on real backends.)
    const results: ChatMessage[] = [];
    for (const call of calls) {
      live();
      emit({type:"status",message:`Using ${call.name.replace(/^mcp__/, "").replace(/__/g," · ").replace(/_/g," ")}…`});
      let result: string;
      try {
        if (!advertised.has(call.name)) throw Error("Unknown tool or operation outside the current scope");
        result = await scoped.invoke(call.name, call.arguments);
      } catch (err: any) {
        live();
        if (err instanceof UncertainEffectError || err instanceof RunControlFailure) throw err;
        result = `tool "${call.name}" errored: ${err?.message ?? err}`;
      }
      live();
      emit({ type: "tool_result", result, toolCallId: call.id });
      const message: ChatMessage = { role: "tool", toolCallId: call.id, content: result, toolResult: result };
      results.push(message);
      opts.onMessage?.(message);
    }
    messages = [
      ...messages,
      { role: "assistant", content: last.content, toolCalls: calls },
      ...results,
    ];
  }

  return last;
}
