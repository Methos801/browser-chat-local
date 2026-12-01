import type { AppDb } from "./db";
import type { AppSettings, Fact, SettingsUpdate } from "../ipc";
import { DEFAULT_CONTEXT_TOKENS, DEFAULT_OUTPUT_TOKENS, MAX_WORKING_TOKENS } from "../services/modelBudget";
import { MAX_CHAT_TIMEOUT_MS } from "../services/chatTimeout";
import { defaultBranchId } from "./branchSchema";
export function chatMemoryScope(sessionId:string,branchId?:string):string {
  return branchId===undefined||branchId===defaultBranchId(sessionId)?sessionId:"chat-branch-memory:"+JSON.stringify([sessionId,branchId]);
}
export const DEFAULT_SETTINGS: AppSettings = { automatic: true, contextTokens: DEFAULT_CONTEXT_TOKENS, maxOutputTokens: DEFAULT_OUTPUT_TOKENS, maxToolIterations: 6, timeoutMs: 180000, memoryRecall: true };
export class SettingsStore {
  constructor(private db: AppDb) {}
  get(): AppSettings {
    const row = this.db.get<{config_json: string}>("SELECT config_json FROM skills WHERE name = 'settings'");
    return { ...DEFAULT_SETTINGS, ...(row ? JSON.parse(row.config_json) : {}) };
  }
  save(value: AppSettings): void {
    if (typeof value.automatic !== "boolean" || typeof value.memoryRecall !== "boolean") throw new Error("Invalid settings mode");
    for (const [key, min, max] of [["contextTokens",2048,MAX_WORKING_TOKENS],["maxOutputTokens",64,MAX_WORKING_TOKENS],["maxToolIterations",0,20],["timeoutMs",1000,MAX_CHAT_TIMEOUT_MS]] as const) {
      if (!Number.isInteger(value[key]) || value[key] < min || value[key] > max) throw new Error(`Invalid ${key}: expected ${min}–${max}`);
    }
    if(value.timeoutConfigured!==undefined&&typeof value.timeoutConfigured!=="boolean")throw Error("Invalid General timeout setting.");
    const prior=this.get();
    if(prior.timeoutConfigured||value.timeoutMs!==prior.timeoutMs)value={...value,timeoutConfigured:true};
    if(value.chatTimeoutMs!==undefined&&(!Number.isSafeInteger(value.chatTimeoutMs)||value.chatTimeoutMs<0||value.chatTimeoutMs>MAX_CHAT_TIMEOUT_MS))throw Error("Choose a supported Chat wait time.");
    this.db.run("INSERT OR REPLACE INTO skills (name, enabled, config_json) VALUES ('settings',1,?)", [JSON.stringify(value)]);
  }
  update(update:SettingsUpdate):AppSettings {
    const current=this.get();
    switch(update?.kind){
      case "general": {
        const {limits}=update;
        const fields=["contextTokens","maxOutputTokens","maxToolIterations","timeoutMs","timeoutConfigured"];
        if(!limits||typeof limits!=="object"||Array.isArray(limits)||Object.keys(limits).some(key=>!fields.includes(key))||
          (Object.prototype.hasOwnProperty.call(limits,"timeoutConfigured")&&
            (limits.timeoutConfigured!==true||!Object.prototype.hasOwnProperty.call(limits,"timeoutMs")))){
          throw Error("Invalid General settings update.");
        }
        if(Object.keys(limits).length)this.save({...current,...limits,automatic:false});
        break;
      }
      case "context":
        this.save({...current,automatic:false,contextTokens:update.contextTokens});
        break;
      case "chatWait":
        if(update.timeoutMs===undefined)throw Error("Choose a supported Chat wait time.");
        if(update.timeoutMs===null)delete current.chatTimeoutMs;
        else current.chatTimeoutMs=update.timeoutMs;
        this.save(current);
        break;
      case "memory":
        this.save({...current,memoryRecall:update.memoryRecall});
        break;
      default:throw Error("Invalid settings update.");
    }
    return this.get();
  }
  facts(allowed?:string[]): Fact[] {
    const scope="COALESCE(meta.value,'legacy')";
    const where=allowed ? " WHERE "+scope+" IN ("+allowed.map(()=>"?").join(",")+")" : "";
    return this.db.all<Fact>("SELECT facts.*,"+scope+" AS scope FROM facts LEFT JOIN meta ON meta.key = 'fact-scope:' || facts.id"+where+" ORDER BY facts.id DESC",allowed??[]);
  }
  recall(conversationId?:string,branchId?:string):Fact[]{return this.facts(conversationId?["shared",chatMemoryScope(conversationId,branchId)]:["shared"]);}
  forgetChatFacts(sessionId:string):void {
    const scopes=this.db.all<{id:string}>("SELECT id FROM branch_heads WHERE session_id=?",[sessionId]).map(b=>chatMemoryScope(sessionId,b.id));
    for(const scope of new Set([sessionId,...scopes]))for(const fact of this.facts([scope]))this.forget(fact.id);
  }
  assign(id:number,scope:string):void{this.db.run("INSERT OR REPLACE INTO meta(key,value) VALUES(?,?)",["fact-scope:"+id,scope]);}
  remember(text: string, source = "user", scope="shared"): void {
    if (!text.trim() || text.length > 4000) throw new Error("Memory must contain 1–4000 characters");
    this.db.transaction(()=>{
      this.db.run("INSERT INTO facts (text,source,created_at) VALUES (?,?,?)", [text.trim(),source,new Date().toISOString()]);
      this.assign(this.db.get<{id:number}>("SELECT last_insert_rowid() AS id")!.id,scope);
    });
  }
  forget(id: number): void { this.db.transaction(()=>{this.db.run("DELETE FROM facts WHERE id = ?", [id]);this.db.run("DELETE FROM meta WHERE key = ?",["fact-scope:"+id]);}); }
}
