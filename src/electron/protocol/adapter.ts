/**
 * Protocol adapter: normalizes the four things backends disagree about so the
 * rest of the app is backend-agnostic.
 *
 *  1. Model listing    — /v1/models + /api/tags → {id, name}
 *  2. Chat request     — {model, messages, tools, params} → backend shape
 *  3. Response shape   — OpenAI {choices:[...]} ↔ Anthropic {type:"message",...}
 *  4. Streaming        — unify SSE chunk formats
 *
 * Backends: oMLX (OpenAI *and* Anthropic), Ollama (OpenAI + Anthropic),
 * LM Studio (OpenAI + Anthropic), raw mlx_lm.server (OpenAI), the Anthropic
 * cloud API (Anthropic). oMLX and LM Studio are covered by the two /v1
 * adapters because they use the same endpoints.
 */

import { EffectCompletedError,EffectNotStarted, ModelResponseError, runEffect, type EffectUsage } from "../agent/runControl";
import type { ChatEvent, ChatMessage, ChatRequest, ModelInfo, ToolCallPart } from "../ipc";
import type { Dispatcher } from "undici";
import { MAX_CHAT_TIMEOUT_MS } from "../services/chatTimeout";
import type { RoleLimits } from "../modelRoleTypes";

export const MAX_TOOL_CALLS_PER_ROUND = 64;
// Only a host-issued role can set these limits on the final protocol request object.
const roleWireLimits=new WeakMap<ChatRequest,Readonly<RoleLimits>>();
export function limitRoleRequest(request:ChatRequest,limits:Readonly<RoleLimits>):void {roleWireLimits.set(request,limits);}
const workAnswerBudgets=new WeakMap<ChatRequest,string>();
export function setWorkAnswerBudget(request:ChatRequest,description:string):void {workAnswerBudgets.set(request,description);}

export type AdapterKind = "openai" | "anthropic" | "ollama";

export interface ProtocolAdapter {
  serializedRequestBytes?(req:ChatRequest):number;
  readonly inferenceEndpoint:string;
  /** Stable identifier for this adapter (used in diagnostics). */
  readonly kind: AdapterKind;
  /** List the models the backend exposes. */
  listModels(): Promise<ModelInfo[]>;
  /**
   * Run a single (possibly multi-tool-call) chat turn, streaming events.
   * Returns the final assistant message. The loop calls this repeatedly;
   * it handles one request and streams token / tool_call / tool_result / done.
   */
  chat(req: ChatRequest, emit: (e: ChatEvent) => void, onToolsDisabled?: () => void, onReportedModel?:(id:string)=>void): Promise<ChatMessage>;
}

/** Only generation settings may cross into a provider body. Protocol fields are host-owned. */
export function generationParameters(params: ChatRequest["params"] = {}): Record<string, unknown> {
  const result: Record<string, unknown> = {};
  for (const name of ["temperature", "top_p", "top_k", "min_p", "frequency_penalty", "presence_penalty", "repetition_penalty", "seed", "max_tokens", "stop", "stop_sequences", "reasoning_effort"]) {
    if (Object.prototype.hasOwnProperty.call(params, name)) result[name] = params[name];
  }
  return result;
}

/** Keep the application's active dispatcher and proxy selection. Override only the two model-response inactivity timers. */
function modelResponseDispatcher():Dispatcher{
  const {getGlobalDispatcher}=require("undici") as typeof import("undici");
  return getGlobalDispatcher().compose(dispatch=>(options,handler)=>dispatch({...options,headersTimeout:0,bodyTimeout:0},handler));
}

class UnsupportedTools extends EffectNotStarted {}

export function finishModelAnswer(text:string, calls:ToolCallPart[], limited:boolean, reasoning:boolean):ChatMessage {
  if(limited && calls.length)throw new EffectCompletedError("The answer allowance ran out during a tool request. The incomplete request was discarded.");
  if(!text.trim()&&!calls.length){
    if(reasoning||limited)throw new EffectCompletedError("The model returned no answer before finishing its reasoning. Increase the output token allowance or choose another model.","REASONING_BUDGET");
    throw new EffectCompletedError("The server ended the response without an answer. Check the loaded model and try again.");
  }
  return {role:"assistant",content:text,toolCalls:calls.length?calls:undefined,...(limited?{finishReason:"length" as const}:{})};
}

export async function boundedText(response: Response, maxBytes: number): Promise<string> {
  if (!response.body) return "";
  const reader = response.body.getReader();
  const chunks: Uint8Array[] = [];
  let size = 0;
  try {
    while (true) {
      const {done,value} = await reader.read();
      if (done) break;
      size += value.byteLength;
      if (size > maxBytes) throw Error("Provider response exceeds its byte limit.");
      chunks.push(value);
    }
  } finally { await reader.cancel().catch(() => {}); reader.releaseLock(); }
  return Buffer.concat(chunks, size).toString("utf8");
}

/** Account for each submission from prior to fetch through the end of its response stream. */
export async function submitModel(
  req: ChatRequest, endpoint: string, headers: Record<string,string>, body: Record<string,any>,
  decode: (response: Response, observe: (block: any) => void) => Promise<ChatMessage>, disableTools: () => void,onReportedModel?:(id:string)=>void,
): Promise<ChatMessage> {
  const submit = () => {
    const policy=roleWireLimits.get(req),encoded=JSON.stringify(body);
    const workBudget=workAnswerBudgets.get(req);
    if(policy && (Buffer.byteLength(encoded)>policy.maxInputBytes || !Number.isSafeInteger(body.max_tokens) ||
        body.max_tokens<1 || body.max_tokens>policy.maxOutputTokens))throw new EffectNotStarted("This request exceeds the model role's input or output limit.");
    const usage: EffectUsage = {};
    const observe = (block: any) => {
      const reported=block?.model??block?.message?.model;
      if(typeof reported==="string" && reported.trim() && reported.length<=1024 && !/[\x00-\x1f\x7f]/.test(reported))onReportedModel?.(reported);
      const data = block?.usage ?? block?.message?.usage;
      const input = data?.input_tokens ?? data?.prompt_tokens, output = data?.output_tokens ?? data?.completion_tokens;
      if (Number.isSafeInteger(input) && input >= 0) usage.inputTokens = input;
      if (Number.isSafeInteger(output) && output >= 0) {
        usage.outputTokens = output;
        if(policy && output>policy.maxOutputTokens)throw new EffectCompletedError("The provider exceeded the approved role output limit.");
      }
    };
    return runEffect(req.control, {kind:"model", operation:"chat", destination:new URL(endpoint).origin, external:true, usage:() => usage}, async () => {
      const foreground=req.foregroundTimeoutMs;
      if(foreground!==undefined&&(!Number.isSafeInteger(foreground)||foreground<0||foreground>MAX_CHAT_TIMEOUT_MS))throw new EffectNotStarted("Invalid foreground Chat wait time.");
      const ownedWait=req.control?.chatWait;
      if(ownedWait&&foreground!==undefined)throw new EffectNotStarted("The request conflicts with the run's foreground Chat wait.");
      // The run signal already enforces the selected deadline across submissions and retries.
      const timeout=ownedWait?0:foreground??Number(req.params?.timeout??120000);
      if(!ownedWait&&foreground===undefined&&(!Number.isSafeInteger(timeout)||timeout<1||timeout>MAX_CHAT_TIMEOUT_MS))throw new EffectNotStarted("Invalid model request timeout.");
      const signals:AbortSignal[]=timeout?[AbortSignal.timeout(timeout)]:[];
      if (req.signal) signals.push(req.signal);
      if (req.control) signals.push(req.control.signal);
      const signal = AbortSignal.any(signals);
      signal.throwIfAborted();
      const options:RequestInit={redirect:"error",method:"POST",headers,body:encoded,signal};
      Object.assign(options,{dispatcher:modelResponseDispatcher()});
      const response=await fetch(endpoint,options);
      if (!response.ok) {
        const detail = await boundedText(response, 32 * 1024);
        if (response.status === 400 && body.tools && /(?:tools?|tool.calling|function.calling).{0,60}(?:(?:not |un)supported|unsupported)|(?:does not support|doesn't support|unsupported).{0,60}(?:tools?|tool.calling|function.calling)/i.test(detail)) {
          throw new UnsupportedTools("Provider rejected the requested tool schemas.");
        }
        const contextError=/context.{0,40}(?:length|limit|window|overflow)|too many (?:input )?tokens|prompt.{0,25}too long/i.test(detail);
        if([400,401,403,404,413,422,429].includes(response.status))throw new EffectNotStarted(contextError?
          (workBudget?`The model server rejected the input length. ${workBudget} Confirm the context currently loaded on the selected server, or choose fewer source lines.`:
            "The model server rejected the input length. Check the loaded context in Conversation context."):
          `The model server declined the request (HTTP ${response.status}). Check the selected model and connection.`);
        throw new ModelResponseError(`The model server returned HTTP ${response.status} before a complete reply arrived.`);
      }
      if (!response.body) throw Error("The provider returned an empty response.");
      const message = await decode(response, observe);
      if(message.finishReason==="length"&&(!req.chatRunId||req.chatBroadcast)&&!workBudget)throw new EffectCompletedError("The model stopped at its output limit. Increase the answer allowance or narrow the request.");
      usage.outputBytes = Buffer.byteLength(message.content ?? "") + (message.toolCalls ? Buffer.byteLength(JSON.stringify(message.toolCalls)) : 0);
      return message;
    });
  };
  try { return await submit(); }
  catch (error) {
    if (!(error instanceof UnsupportedTools)) throw error;
    req.control?.assertLive();
    req.signal?.throwIfAborted();
    disableTools();
    return submit();
  }
}

/** Minimal HTTP chat request the adapters build on. */
export interface HttpChatRequest {
  method: string;
  path: string;
  body: unknown;
  apiKey?: string;
  timeoutMs?: number;
}

/* --------------------------- Auto-detection ----------------------------- */

/**
 * Probe a connection and lock in the adapter that best matches it.
 *
 * Strategy:
 *  1. Try /v1/models (OpenAI & Anthropic & oMLX & LM Studio) and
 *     /api/tags (Ollama).
 *  2. The native Anthropic host selects the Messages adapter. Local
 *     OpenAI-compatible /models servers select the OpenAI adapter.
 *  3. Connecting never sends an inference request or loads a model.
 */
export async function detectAdapter(
  baseUrl: string,
  apiKey?: string,
): Promise<{ kind: AdapterKind; models: ModelInfo[] }> {
  const trimmed = baseUrl.replace(/\/$/, "");
  if (new URL(trimmed).hostname === "api.anthropic.com") {
    const headers: Record<string, string> = apiKey ? { authorization: `Bearer ${apiKey}`, "x-api-key": apiKey, "anthropic-version": "2023-06-01" } : {};
    const models = await fetchModelCatalog(trimmed, "anthropic", headers).catch(() => []);
    if (!models.length) throw new Error("Anthropic model listing failed. Check the API key and base URL.");
    return {kind:"anthropic",models};
  }

  // Ollama exposes /api/tags (and an OpenAI /v1/chat/completions shim).
  const ollamaModels = await fetchModelCatalog(trimmed, "ollama").catch(() => []);

  // /v1/models (OpenAI / Anthropic / oMLX / LM Studio).
  const v1ModelsList = await fetchModelCatalog(trimmed, "openai", apiKey ? { authorization: `Bearer ${apiKey}` } : {}).catch(() => []);

  if (v1ModelsList.length === 0 && ollamaModels.length === 0) {
    throw new Error(`connection did not expose any models (${trimmed})`);
  }

  // Listing must not trigger inference or load a large/embedding model.
  // Local dual-protocol servers expose the OpenAI shim; the native
  // Anthropic host is identified above without a generation request.
  if (v1ModelsList.length) return {kind:"openai",models:v1ModelsList};

  return { kind: "ollama", models: ollamaModels };
}

export function strataModelMetadata(model:any):Partial<ModelInfo> {
  if(model?.owned_by!=="strata")return {};
  const loaded=model.status?.value==="loaded" && Number.isSafeInteger(model.context_length) && model.context_length>0;
  const output=model.limit?.output;
  return {providerFamily:"strata",...(loaded?{loadedContextWindow:model.context_length}:{}),
    ...(Number.isSafeInteger(output)&&output>0?{maxOutputTokens:output}:{})};
}

/** Read a complete catalog. An empty list can be authoritative, a failed or partial response cannot. */
export async function fetchModelCatalog(baseUrl: string, kind: AdapterKind, headers?: Record<string, string>): Promise<ModelInfo[]> {
  const base = baseUrl.replace(/\/$/, "");
  const endpoint = new URL(kind === "ollama" ? `${base.replace(/\/v1$/, "")}/api/tags` : `${base}/models`);
  const catalogDeadline = AbortSignal.timeout(30_000);
  const models = new Map<string, ModelInfo>();
  while (true) {
    const signal = AbortSignal.any([catalogDeadline, AbortSignal.timeout(4000)]);
    const response = await fetch(endpoint.toString(), { headers, redirect: "error", signal });
    if (!response.ok) {
      await response.body?.cancel().catch(() => {});
      throw Error(`Model catalog refresh failed (HTTP ${response.status}).`);
    }
    const payload: unknown = await response.json().catch(() => {
      signal.throwIfAborted();
      throw Error("The model server returned invalid JSON for its catalog.");
    });
    const envelope = modelRecord(payload);
    const entries: unknown = kind === "openai" && Array.isArray(payload) ? payload : envelope?.[kind === "ollama" ? "models" : "data"];
    if (!Array.isArray(entries) || envelope?.type === "error" || envelope?.error != null ||
        (envelope?.has_more !== undefined && typeof envelope.has_more !== "boolean")) {
      throw Error("The model server returned an invalid catalog.");
    }
    let lastId: string | undefined;
    for (const entry of entries) {
      const record = modelRecord(entry);
      const id = kind === "ollama" ? record?.name : record?.id ?? (kind === "openai" ? record?.name ?? record?.model : undefined);
      if (!record || typeof id !== "string" || !id.length || id !== id.trim() || models.has(id)) {
        throw Error("The model server returned an invalid or duplicate model ID.");
      }
      lastId = id;
      const name = typeof record.name === "string" && record.name ? record.name : id;
      const baseModel = id.split(":")[0];
      const context = kind === "anthropic" ? record.context ?? record.context_length : record.context_length;
      models.set(id, {
        id, name,
        contextWindow: typeof context === "number" ? context : undefined,
        maxOutputTokens: typeof record.max_output_tokens === "number" ? record.max_output_tokens : undefined,
        vision: !!record.vision || /vision|vlm|ocr|glm-4v|pixtral|deepseek-ocr/.test(baseModel),
        ocr: /ocr/.test(baseModel),
        ...strataModelMetadata(record),
      });
    }
    if (!envelope?.has_more) break;
    if (kind !== "anthropic" || lastId === undefined || envelope.last_id !== lastId) {
      throw Error("The model server returned an incomplete catalog.");
    }
    endpoint.searchParams.set("after_id", lastId);
  }
  return [...models.values()].filter(model => kind === "ollama" || !/embed/i.test(model.id));
}

function modelRecord(value: unknown): Record<string, unknown> | undefined {
  return value && typeof value === "object" && !Array.isArray(value) ? value as Record<string, unknown> : undefined;
}

/** Extract a tool call from a backend response (backend-normalized). */
export function extractToolCalls(raw: any): ToolCallPart[] {
  if (!raw) return [];
  const calls: ToolCallPart[] = [];

  // OpenAI: choices[i].message.tool_calls = [{id, function:{name, arguments}}]
  for (const choice of raw.choices ?? []) {
    for (const tc of choice.message?.tool_calls ?? []) {
      let args: string | Record<string, unknown> = tc.function?.arguments ?? "";
      try {
        if (typeof args === "string" && args.trim()) {
          const parsed = JSON.parse(args);
          if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) args = parsed;
        }
      } catch {
        /* keep raw string */
      }
      calls.push({ id: tc.id, name: tc.function?.name ?? "", arguments: args });
    }
  }

  // Anthropic: content = [{type:"tool_use", id, name, input}]
  if (!calls.length && Array.isArray(raw.content)) {
    for (const block of raw.content) {
      if (block.type === "tool_use") {
        calls.push({ id: block.id, name: block.name, arguments: block.input && typeof block.input === "object" ? block.input : "" });
      }
    }
  }

  return calls;
}

/** Extract plain text from a backend response (backend-normalized). */
export function extractText(raw: any): string {
  if (!raw) return "";
  // Anthropic: content = [{type:"text", text}]
  if (Array.isArray(raw.content)) {
    return raw.content
      .filter((c: any) => c.type === "text")
      .map((c: any) => c.text ?? "")
      .join("");
  }
  // OpenAI: choices[i].message.content
  return raw.choices?.[0]?.message?.content ?? "";
}
