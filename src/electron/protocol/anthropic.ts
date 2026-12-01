/**
 * Anthropic-style adapter: POST /v1/messages with streaming SSE.
 *
 * Covers the Anthropic cloud API, oMLX (Anthropic mode), and LM Studio.
 * Tool calls arrive as content blocks {type:"tool_use", id, name, input};
 * results are sent back as {type:"tool_result", ...}.
 */

import { ModelResponseError } from "../agent/runControl";
import { sseData } from "./sse";
import { MAX_TOOL_CALLS_PER_ROUND,finishModelAnswer,fetchModelCatalog,boundedText,extractText,extractToolCalls,generationParameters,submitModel } from "./adapter";
import type { ProtocolAdapter } from "./adapter";
import type { ChatEvent, ChatMessage, ChatRequest, ModelInfo, ToolCallPart } from "../ipc";

export class AnthropicAdapter implements ProtocolAdapter {
  readonly kind = "anthropic";

  constructor(
    private readonly baseUrl: string,
    private readonly apiKey: string,
  ) {}

  get inferenceEndpoint():string {
    return `${this.baseUrl.replace(/\/$/, "")}/messages`;
  }

  listModels(): Promise<ModelInfo[]> {
    return fetchModelCatalog(this.baseUrl, this.kind, this.authHeaders());
  }

  private requestBody(req:ChatRequest) {
    const body: any = {
      model: req.modelId,
      messages: this.buildMessages(req.messages),
      system: this.buildSystem(req.messages),
      stream: true,
      max_tokens: 1024,
      ...generationParameters(req.params),
    };
    if (req.tools && req.tools.length) {
      body.tools = req.tools.map((t) => ({
        name: t.name,
        description: t.description,
        input_schema: t.parameters,
      }));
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
        body.system = (body.system ?? "") + "\n" + notice;
        emit({type:"status", message:"This model cannot use tools; continuing with the supplied text…"});
      },onReportedModel);
  }

  private async readResponse(res: Response, emit: (event:ChatEvent) => void, observe: (block:any) => void, managed: boolean): Promise<ChatMessage> {
    if(res.headers.get('content-type')?.includes('application/json')) {
      const raw=JSON.parse(await boundedText(res, 16 * 1024 * 1024));observe(raw);const text=extractText(raw),calls=extractToolCalls(raw);
      if(text)emit({type:'token',text});for(const call of calls)emit({type:'tool_call',call});
      return finishModelAnswer(text,calls,raw.stop_reason==="max_tokens",!!raw.content?.some((b:any)=>b.type==="thinking"));
    }
    let fullText = "";
    const toolCalls: ToolCallPart[] = [];
    let reasoningReported=false;
    let finished=false;
    let limited=false;
    const blockCalls = new Map<number, number>();
    const inputs = new Map<number, string>();
    for await (const data of sseData(res.body!)) {
        if (data === "[DONE]") { finished = true; break; }
        const json = safeParse(data);
        observe(json);
        if(json?.delta?.stop_reason==="max_tokens"||json?.stop_reason==="max_tokens")limited=true;
        if (json?.type === "message_stop" || json?.type === "message") finished = true;
        if (!json) continue;
        if (json.type === "error") throw new Error(json.error?.message ?? "Backend stream error");

        if (json.type === "content_block_delta") {
          const delta = json.delta ?? {};
          if (delta.type === "thinking_delta" && !reasoningReported){reasoningReported=true;emit({type:"status",message:"Model is reasoning…"});}
          if (delta.type === "text_delta" && delta.text) {
            fullText += delta.text;
            emit({ type: "token", text: delta.text });
          }
          if (delta.type === "input_json_delta") {
            const slot = blockCalls.get(json.index);
            if (slot !== undefined) {
              const raw = (inputs.get(json.index) ?? "") + (delta.partial_json ?? "");
              inputs.set(json.index,raw);
              toolCalls[slot].arguments = raw;
              emit({type:"tool_call",call:{...toolCalls[slot]}});
            }
          }
        } else if (json.type === "content_block_start") {
          const block = json.content_block;
          if (block?.type === "tool_use") {
            if (toolCalls.length >= MAX_TOOL_CALLS_PER_ROUND) throw Error("Too many tool calls in a single response.");
            blockCalls.set(json.index,toolCalls.length);
            toolCalls.push({ id: block.id, name: block.name, arguments: block.input && typeof block.input === "object" ? block.input : "" });
            emit({ type: "tool_call", call: { id: block.id, name: block.name, arguments: block.input && typeof block.input === "object" ? block.input : "" } });
          }
        } else if (json.type === "message") {
          // Final message: capture any trailing tool_use not streamed.
          for (const block of json.content ?? []) {
            if (block.type === "tool_use" && !toolCalls.some((t) => t.id === block.id)) {
              toolCalls.push({ id: block.id, name: block.name, arguments: block.input && typeof block.input === "object" ? block.input : "" });
            }
          }
        }
    }

    if (managed && !finished) throw new ModelResponseError("The model connection closed before the reply finished.");
    return finishModelAnswer(fullText,toolCalls,limited,reasoningReported && finished);
  }

  private buildMessages(messages: ChatMessage[]): any[] {
    const out: any[] = [];
    for (const m of messages) {
      if (m.role === "system") continue;
      const role = m.role === "tool" ? "user" : m.role;
      const content: any[] = [];
      if (m.role === "tool") content.push({type:"tool_result",tool_use_id:m.toolCallId,content:m.content ?? m.toolResult ?? ""});
      else {
        if (m.content) content.push({type:"text",text:m.content});
        for (const img of m.images ?? []) content.push({type:"image",source:{type:"base64",media_type:img.mimeType,data:img.data}});
        for (const tc of m.toolCalls ?? []) content.push({type:"tool_use",id:tc.id,name:tc.name,input:normalizeArgs(tc.arguments)});
      }
      if (!content.length) continue;
      const prev = out[out.length-1];
      if (prev?.role === role) prev.content.push(...content);
      else out.push({role,content});
    }
    return out;
  }

  private buildSystem(messages: ChatMessage[]): string {
    return messages.filter((m) => m.role === "system").map((m) => m.content ?? "").join("\n");
  }

  private authHeaders() {
    return { "x-api-key": this.apiKey, authorization: `Bearer ${this.apiKey}`, "anthropic-version": "2023-06-01" };
  }
}

/* ------------------------------ helpers ------------------------------- */

function safeParse(s: string): any {
  try {
    return JSON.parse(s);
  } catch {
    return null;
  }
}

function normalizeArgs(args: string | Record<string, unknown>): Record<string, unknown> {
  if (typeof args === "string") {
    try {
      return args.trim() ? (JSON.parse(args) as Record<string, unknown>) : {};
    } catch {
      return {};
    }
  }
  return args ?? {};
}

function genId() {
  return `tooluse_${Math.random().toString(36).slice(2, 10)}`;
}
