/**
 * OpenAI-style adapter: POST /v1/chat/completions with streaming SSE.
 *
 * Covers oMLX (OpenAI mode), LM Studio, and Ollama's OpenAI shim. oMLX
 * abstracts per-family tool-call markup, so we just send standard `tools`
 * and parse the normalized tool_calls array back out.
 */

import { ModelResponseError } from "../agent/runControl";
import { sseData } from "./sse";
import { MAX_TOOL_CALLS_PER_ROUND,finishModelAnswer,fetchModelCatalog,boundedText,extractText,extractToolCalls,generationParameters,submitModel } from "./adapter";
import type { ProtocolAdapter } from "./adapter";
import type { ChatEvent, ChatMessage, ChatRequest, ModelInfo, ToolCallPart } from "../ipc";

export class OpenAIChatAdapter implements ProtocolAdapter {
  readonly kind = "openai";

  constructor(
    private readonly baseUrl: string,
    private readonly apiKey?: string,
    private readonly isStrataModel:(modelId:string)=>boolean=()=>false,
    private readonly catalogKind: "openai" | "ollama" = "openai",
  ) {}

  get inferenceEndpoint():string {
    return `${this.baseUrl.replace(/\/$/, "")}/chat/completions`;
  }

  listModels(): Promise<ModelInfo[]> {
    const headers = this.catalogKind === "ollama" ? undefined : this.authHeaders();
    return fetchModelCatalog(this.baseUrl, this.catalogKind, headers);
  }

  private requestBody(req:ChatRequest) {
    const body: any = {
      model: req.modelId,
      messages: this.buildMessages(req.messages),
      stream: true,
      ...generationParameters(req.params),
    };
    const question=req.messages.filter(m=>m.role==="user").slice(-1)[0]?.content;
    if(req.conversationId && question && /\n\nAttached [^\n]+:\n/.test(question) && this.isStrataModel(req.modelId) && Number.isSafeInteger(body.max_tokens)){
      // Strata otherwise assigns up to 75% of the output allowance to thinking. Leave time for a visible document answer.
      body.stream_options={include_usage:true};
      body.reasoning_budget_tokens=Math.max(1,Math.min(1024,Math.floor(body.max_tokens/4)));
    }
    if (req.tools && req.tools.length) {
      body.tools = req.tools.map((t) => ({
        type: "function",
        function: { name: t.name, description: t.description, parameters: t.parameters },
      }));
      // Let the model decide whether to call tools.
      if (body.tool_choice === undefined) body.tool_choice = "auto";
    }

    return body;
  }
  serializedRequestBytes(req:ChatRequest):number {return Buffer.byteLength(JSON.stringify(this.requestBody(req)));}
  async chat(req: ChatRequest, emit: (e: ChatEvent) => void, onToolsDisabled?: () => void,onReportedModel?:(id:string)=>void): Promise<ChatMessage> {
    const body=this.requestBody(req);
    return submitModel(req, this.inferenceEndpoint, {"content-type":"application/json", ...this.authHeaders()}, body,
      (response, observe) => this.readResponse(response, event => {
        req.control?.assertLive();
        req.signal?.throwIfAborted();
        emit(event);
      }, observe, !!req.control),
      () => {
        onToolsDisabled?.();
        delete body.tools;
        delete body.tool_choice;
        const notice = "This model cannot use tools. Answer only from the supplied text and state any resulting limitation. Never claim a tool or file operation was performed.";
        body.messages.unshift({role:"system", content:notice});
        emit({type:"status", message:"This model cannot use tools; continuing with the supplied text…"});
      },onReportedModel);
  }

  private async readResponse(res: Response, emit: (event:ChatEvent) => void, observe: (block:any) => void, managed: boolean): Promise<ChatMessage> {
    if(res.headers.get('content-type')?.includes('application/json')) {
      const raw=JSON.parse(await boundedText(res, 16 * 1024 * 1024));observe(raw);const text=extractText(raw),calls=extractToolCalls(raw);
      if(text)emit({type:'token',text});for(const call of calls)emit({type:'tool_call',call});
      return finishModelAnswer(text,calls,raw.choices?.[0]?.finish_reason==="length",!!(raw.choices?.[0]?.message?.reasoning_content||raw.choices?.[0]?.message?.reasoning));
    }
    let fullText = "";
    const toolCalls: ToolCallPart[] = [];
    let reasoningReported=false;
    let finished=false;
    let limited=false;
    for await (const data of sseData(res.body!)) {
        if (data === "[DONE]") { finished = true; break; }
        const json = safeParse(data);
        observe(json);
        if(json?.choices?.[0]?.finish_reason==="length")limited=true;
        if (json?.choices?.some((choice:any) => choice.finish_reason != null)) finished = true;
        if (json?.error) throw new Error(json.error.message ?? "Backend stream error");
        const delta: any = json?.choices?.[0]?.delta ?? {};
        if ((delta.reasoning_content || delta.reasoning) && !reasoningReported) {reasoningReported=true;emit({type:"status",message:"Model is reasoning…"});}
        if (delta.content) {
          fullText += delta.content;
          emit({ type: "token", text: delta.content });
        }
        if (delta.tool_calls) {
          for (const tc of delta.tool_calls) {
            // Real backends include `index`; tolerate a missing one by
            // appending so the array actually grows.
            const idx = tc.index ?? (tc.id ? toolCalls.findIndex(t=>t.id === tc.id) : (tc.function?.name ? -1 : toolCalls.length - 1));
            const slot = idx < 0 ? toolCalls.length : idx;
            if (!Number.isSafeInteger(slot) || slot >= MAX_TOOL_CALLS_PER_ROUND) throw Error("Invalid tool call index.");
            const existing = toolCalls[slot];
            const merged: ToolCallPart = {
              id: tc.id ?? existing?.id,
              name: tc.function?.name ?? existing?.name ?? "",
              // Accumulate streamed JSON; parse once valid, else keep the raw
              // string. Normalized to an object when complete.
              arguments: mergeArgs(existing?.arguments, tc.function?.arguments ?? ""),
            };
            toolCalls[slot] = merged;
            emit({ type: "tool_call", call: merged });
          }
        }
    }

    if (Object.keys(toolCalls).length !== toolCalls.length) throw Error("Incomplete tool call sequence.");
    if (managed && !finished) throw new ModelResponseError("The model connection closed before the reply finished.");
    return finishModelAnswer(fullText,toolCalls,limited,reasoningReported && finished);
  }

  private buildMessages(messages: ChatMessage[]): any[] {
    return messages.map(m=>{
      if (m.role === "tool") return {role:"tool",tool_call_id:m.toolCallId,content:m.content ?? m.toolResult ?? ""};
      const content = m.images?.length ? [ ...(m.content ? [{type:"text",text:m.content}] : []), ...m.images.map(img=>({type:"image_url",image_url:{url:`data:${img.mimeType};base64,${img.data}`}})) ] : (m.content ?? "");
      return {role:m.role,content,...(m.toolCalls?.length ? {tool_calls:m.toolCalls.map(tc=>({id:tc.id,type:"function",function:{name:tc.name,arguments:typeof tc.arguments === "string" ? tc.arguments : JSON.stringify(tc.arguments)}}))} : {})};
    });
  }

  private authHeaders(): Record<string,string> {
    return this.apiKey ? { authorization: `Bearer ${this.apiKey}` } : {};
  }
}

/* ------------------------------ helpers ------------------------------- */

/**
 * Merge a tool-call argument fragment into a single value. Accumulates
 * streamed JSON strings and parses to an object once valid; otherwise keeps
 * the raw (incomplete) string.
 */
function mergeArgs(
  existing: string | Record<string, unknown> | undefined,
  raw: string,
): string | Record<string, unknown> {
  const prev =
    typeof existing === "string"
      ? existing
      : existing && typeof existing === "object"
        ? JSON.stringify(existing)
        : "";
  const combined = prev + raw;
  try {
    const parsed = JSON.parse(combined);
    return parsed && typeof parsed === "object" && !Array.isArray(parsed) ? parsed : combined;
  } catch {
    return combined;
  }
}

function safeParse(s: string): any {
  try {
    return JSON.parse(s);
  } catch {
    return null;
  }
}
