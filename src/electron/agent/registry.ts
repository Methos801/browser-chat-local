import { AjvJsonSchemaValidator } from "@modelcontextprotocol/sdk/validation/ajv-provider.js";
import { runEffect } from "./runControl";
import type { ToolSpec } from "../ipc";
import { performScopedOperation, toolArguments, type InvocationAuthority, type InvocationContext, type ToolArguments } from "./invocation";

export type ToolHandler = (args: ToolArguments, context: InvocationContext) => Promise<string>;
export interface Tool extends ToolSpec {
  /** Network wrappers account for their concrete child operation/redirects. */
  accountsForDispatch?: boolean;
  handler: ToolHandler;
}

export class ToolsRegistry {
  private tools = new Map<string, Tool>();
  private validators = new WeakMap<Tool, (args: ToolArguments) => boolean>();

  register(tool: Tool): boolean {
    if (this.tools.has(tool.name)) return false;
    this.tools.set(tool.name, tool);
    return true;
  }

  remove(names: readonly string[]): void {
    for (const name of names) this.tools.delete(name);
  }

  removePrefix(prefix: string): void {
    for (const name of this.tools.keys()) if (name.startsWith(prefix)) this.tools.delete(name);
  }

  names(): string[] { return [...this.tools.keys()]; }
  has(name: string): boolean { return this.tools.has(name); }

  /** Host catalog metadata. An explicit empty selection returns no schemas. */
  specs(names: readonly string[] = this.names()): ToolSpec[] {
    const result: ToolSpec[] = [];
    for (const name of new Set(names)) {
      const tool = this.tools.get(name);
      if (tool) result.push({ name, description: tool.description, parameters: structuredClone(tool.parameters) });
    }
    return result;
  }

  /** Capture precise catalog versions and upper bounds, then check live scope at every effect. */
  scoped(authority: InvocationAuthority, selection: readonly string[] = this.names()): InvocationContext {
    const pinned = new Map<string, Tool>();
    for (const name of selection) {
      const tool = this.tools.get(name);
      if (tool && authority.allows(name)) pinned.set(name, tool);
    }
    type Step = { name: string; args: ToolArguments };
    const permits = (name: string, args?: ToolArguments): boolean =>
      pinned.has(name) && this.tools.get(name) === pinned.get(name) && authority.allows(name, args);
    const contextFor = (parents: Step[]): InvocationContext => {
      const active = () => !authority.signal?.aborted && parents.every(parent => permits(parent.name, parent.args));
      const allows = (name: string, args?: ToolArguments) => active() && permits(name, args);
      const scoped: InvocationContext = {
        signal: authority.signal, control: authority.control,
        allows,
        files: () => active() ? authority.files() : [],
        onFileCreated: name => {
          if (!active() || parents[parents.length - 1]?.name !== "document_assemble") throw Error("Output creation is outside the current scope");
          authority.onFileCreated(name);
        },
        specs: () => this.specs([...pinned.keys()].filter(name => allows(name))),
        invoke: async (name, raw) => {
          authority.signal?.throwIfAborted();
          if (!allows(name)) throw Error("Unknown tool or operation outside the current scope");
          const args = toolArguments(raw);
          if (!allows(name, args)) throw Error("Operation is outside the current scope");
          if (parents.length >= 8 || parents.some(parent => parent.name === name)) throw Error("Tool delegation limit reached");
          const tool = pinned.get(name)!;
          let validate = this.validators.get(tool);
          if (!validate) {
            // Per-operation instance keeps schemas with the same remote $id independent.
            const validator = new AjvJsonSchemaValidator().getValidator(tool.parameters);
            validate = value => validator(value).valid;
            this.validators.set(tool, validate);
          }
          if (!validate(args)) throw Error("Arguments do not match the tool schema");
          const childContext = contextFor([...parents, { name, args }]);
          const start = () => performScopedOperation(scoped, name, args, () => tool.handler(args, childContext));
          if (tool.accountsForDispatch) return start();
          return runEffect(authority.control, {
            kind:"file", operation:name, destination:name === "machine_info" || name === "skill_reference" ? "host metadata" : "chat scratch",
            external:false, authorize:() => allows(name,args),
          }, start);
        },
      };
      return scoped;
    };
    return contextFor([]);
  }
}
