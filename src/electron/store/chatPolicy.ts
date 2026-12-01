import { createHash } from "node:crypto";
import { basename, resolve } from "node:path";
import type { ChatRequest, ChatAccessView, ToolSpec } from "../ipc";
import type { McpServerView } from "../features";
import type { InvocationAuthority, ToolArguments } from "../agent/invocation";
import { ChatAccessStore, canonicalDestination } from "./chatAccess";

export interface ChatPolicyCatalog {
  servers(): McpServerView[];
  schema(name: string): ToolSpec | undefined;
  generation(server: string): string;
  nativeSearchGeneration(): string;
  enabledSkills(request: ChatRequest): string[];
  conversationExists(id: string): boolean;
  scratchPath(name: string): string;
}

const BUILTIN_SEARCH = "web_search";
const TAVILY = "https://api.tavily.com/search";

type OperationView = Omit<ChatAccessView["operations"][number], "allowed"> & { unavailableReason?: string };
type CallPolicy = (args: ToolArguments) => boolean;
interface Operation {
  view: OperationView;
  check?: CallPolicy;
}

function record(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === "object" && !Array.isArray(value) &&
    (Object.getPrototypeOf(value) === Object.prototype || Object.getPrototypeOf(value) === null);
}

function only(args: Record<string, unknown>, names: string[]): boolean {
  return record(args) && Object.keys(args).every(key => names.includes(key));
}

// Check the installed interface before offering a grant. The narrower host
// contract below also checks every submitted value, regardless of the advertised
// schema's additionalProperties or optional provider-specific parameters.
function reviewedCall(server: McpServerView, name: string, spec: ToolSpec): CallPolicy | undefined {
  const schema = spec.parameters;
  if (schema.type !== "object" || !record(schema.properties)) return;
  const fields = schema.properties;
  const required = schema.required ?? [];
  if (!Array.isArray(required) || required.some(field => typeof field !== "string")) return;
  const scalar = (field: string, type: string) => record(fields[field]) && fields[field].type === type;
  if (name === "echo" && scalar("text", "string") && only(fields, ["text"]) && required.every(key => key === "text")) {
    return args => only(args, ["text"]) && typeof args.text === "string";
  }
  if (name === "mock_add" && scalar("a", "number") && scalar("b", "number") &&
      only(fields, ["a", "b"]) && required.every(key => key === "a" || key === "b")) {
    return args => only(args, ["a", "b"]) && Number.isFinite(args.a) && Number.isFinite(args.b);
  }

  const tavily = server.provider === "tavily" && (name === "tavily_search" || name === "tavily-search");
  const exa = server.provider === "exa" && name === "web_search_exa";
  if ((!tavily && !exa) || !scalar("query", "string")) return;
  const limit = tavily ? "max_results" : "numResults";
  if (required.some(field => field !== "query" && field !== limit)) return;
  return args => {
    if (!only(args, ["query", limit]) || typeof args.query !== "string" || !args.query.trim()) return false;
    const count = args[limit];
    if (count === undefined) return !required.includes(limit);
    return limit in fields && typeof count === "number" && Number.isInteger(count) && count >= 1 && count <= 10;
  };
}

export class ChatPolicy {
  constructor(private readonly access: ChatAccessStore, private readonly catalog: ChatPolicyCatalog) {}

  private searchKey(): string | undefined {
    const generation = this.catalog.nativeSearchGeneration();
    if (!generation) return;
    const pin = createHash("sha256").update(JSON.stringify([BUILTIN_SEARCH, TAVILY, generation])).digest("hex");
    return `${BUILTIN_SEARCH}@${pin}`;
  }

  view(id: string,branchId?:string): ChatAccessView {
    const stored = new Set(this.access.getToolGrants(id,branchId));
    return {
      operations: this.operations().map(({ view }) => ({
        ...view, allowed: !view.unavailableReason && stored.has(view.key),
      })),
      destinations: this.access.getDestinations(id,branchId),
      files: this.access.files(id,branchId),
    };
  }

  update(id: string, keys: string[], destinations: string[],branchId?:string): void {
    const valid = new Set(this.operations().filter(item => !item.view.unavailableReason).map(item => item.view.key));
    if (!Array.isArray(keys) || keys.some(key => !valid.has(key))) {
      throw Error("These operations changed. Reopen Chat access and review the current list.");
    }
    if (!Array.isArray(destinations) || destinations.length > 128) throw Error("Choose up to 128 destinations.");
    const urls = destinations.map(canonicalDestination);
    this.access.setDestinations(id, urls,branchId);
    this.access.setToolGrants(id, keys,branchId);
  }

  permitsUrl(id: string, value: unknown,branchId?:string): boolean {
    if (typeof value !== "string" || !this.catalog.conversationExists(id)) return false;
    try { return this.access.getDestinations(id,branchId).includes(canonicalDestination(value)); }
    catch { return false; }
  }

  authority(request: ChatRequest): InvocationAuthority {
    const id = request.conversationId;
    const branch=request.branchId;
    const live = () => !!id && !request.signal?.aborted && this.catalog.conversationExists(id) && this.access.ownsBranch(id,branch);
    const files = () => id && live() ? this.access.files(id,branch) : [];
    return {
      signal: request.signal,
      files,
      onFileCreated: name => {
        if (!id || !live()) throw Error("This chat is no longer active.");
        this.access.claimFile(id, name,branch);
      },
      allows: (name, args) => {
        if (!id || !live()) return false;
        switch (name) {
          case "scratch_list": return files().length > 0;
          case "scratch_read": return args ? files().includes(String(args.name)) : files().length > 0;
          case "document_parse": {
            if (!args) return files().length > 0;
            if (typeof args.path !== "string") return false;
            const file = basename(args.path);
            return files().includes(file) && resolve(args.path) === this.catalog.scratchPath(file);
          }
          case "skill_reference": {
            const active = this.catalog.enabledSkills(request);
            return args ? active.includes(String(args.skillId)) : active.length > 0;
          }
          case "document_assemble":
          case "machine_info": return true;
          case "web_extract": return args ? this.permitsUrl(id, args.url,branch) : this.access.getDestinations(id,branch).length > 0;
          case BUILTIN_SEARCH: {
            const key = this.searchKey();
            if (!key || !this.access.getToolGrants(id,branch).includes(key)) return false;
            if (!args) return true;
            return only(args, ["query", "max_results", "url"]) && typeof args.query === "string" && !!args.query.trim() &&
              (args.max_results === undefined || Number.isFinite(args.max_results)) &&
              (!("url" in args) || (args.url === TAVILY && this.permitsUrl(id, args.url,branch)));
          }
          default: {
            const operation = this.operations().find(item => item.view.name === name);
            return !!operation?.check && !operation.view.unavailableReason &&
              this.access.getToolGrants(id,branch).includes(operation.view.key) && (!args || operation.check(args));
          }
        }
      },
    };
  }

  private operations(): Operation[] {
    const searchKey = this.searchKey();
    const operations: Operation[] = [{ view: {
      key: searchKey ?? BUILTIN_SEARCH, name: BUILTIN_SEARCH, label: "Web search",
      destination: "An approved search connector or the approved Tavily URL",
      description: "Send search terms using a separately authorized search operation.",
      unavailableReason: searchKey ? undefined : "The host could not verify the current search account.",
    } }];
    const counts = new Map<string, number>();
    for (const server of this.catalog.servers()) {
      if (!server.enabled || server.status !== "connected") continue;
      const endpoint = server.transport === "stdio" ? [server.command, server.args] : server.url;
      for (const tool of server.tools) {
        const name = `mcp__${server.name}__${tool.name}`;
        counts.set(name, (counts.get(name) ?? 0) + 1);
        const schema = this.catalog.schema(name);
        if (!schema) continue;
        const identity = [server.name, server.provider, server.implementation, server.transport, endpoint, server.oauth, server.hasToken,
          this.catalog.generation(server.name), schema];
        const pin = createHash("sha256").update(JSON.stringify(identity)).digest("hex");
        const check = reviewedCall(server, tool.name, schema);
        const view: OperationView = { key: `${name}@${pin}`, name, label: tool.name,
          destination: `${server.name} · ${server.url ? new URL(server.url).origin : "local process"}`,
          description: tool.description };
        if (!check) view.unavailableReason = "This operation has no reviewed Chat input and destination contract.";
        operations.push({ view, check });
      }
    }
    for (const { view } of operations) {
      if ((counts.get(view.name) ?? 0) > 1) {
        view.unavailableReason = "Multiple installed tools have this operation name. Rename the connector and review it again.";
      }
    }
    return operations;
  }
}
