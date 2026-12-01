import type { AppDb } from "./db";
import { scratchFileName } from "../services/scratchPad";
import { defaultBranchId } from "./branchSchema";

const namespace = "chat-access:v1:";
const filePrefix = `${namespace}file:`;
const branchFilePrefix="chat-access:v2:file-branch:";
const branchGrants=(id:string)=>"chat-access:v2:grants:"+JSON.stringify(id)+":";

function identity(value: unknown): string {
  if (typeof value !== "string" || !value || value !== value.trim() || /[\x00-\x1f\x7f]/.test(value)) {
    throw Error("Invalid conversation or operation identifier");
  }
  return value;
}

// HTTP request identity includes path and query. A fragment never reaches the destination.
export function canonicalDestination(raw: string): string {
  if (typeof raw !== "string" || raw !== raw.trim() || !/^https?:\/\//i.test(raw) ||
      /[\x00-\x20\x7f\\]/.test(raw)) throw Error("Expected an absolute HTTP or HTTPS URL");
  let url: URL;
  try { url = new URL(raw); }
  catch { throw Error("Expected an absolute HTTP or HTTPS URL"); }
  if (url.username || url.password) throw Error("Credentials cannot be stored in a destination grant");
  for (const field of url.searchParams.keys()) {
    if (/(?:token|secret|signature|credential|authorization|password|api[-_]?key)|^(?:key|sig|auth)$/i.test(field)) {
      throw Error("Credentials cannot be stored in a destination grant");
    }
  }
  url.hash = "";
  return url.href;
}

type ListKind = "tools" | "destinations";

function grantList(kind: ListKind, values: unknown): string[] {
  if (!Array.isArray(values)) throw Error("Invalid stored grant list");
  const normalize = kind === "tools" ? identity : canonicalDestination;
  return [...new Set(Array.from(values, normalize))];
}

export class ChatAccessStore {
  constructor(private readonly db: AppDb) {}

  ownsBranch(id:string,branch?:string):boolean {
    if(branch===undefined)return true;
    if(typeof branch!=="string"||!branch)return false;
    return !!this.db.get("SELECT 1 FROM branch_heads WHERE session_id=? AND id=?",[identity(id),branch]);
  }
  private requireBranch(id:string,branch?:string):void {
    if(!this.ownsBranch(id,branch))throw Error("This branch does not belong to the conversation.");
  }

  owner(name: string): string | undefined {
    const row = this.db.get<{ value: string }>("SELECT value FROM meta WHERE key = ?", [filePrefix + scratchFileName(name)]);
    return row && identity(row.value);
  }

  // Only call after the host has created a new scratch file for this conversation.
  // Existing unassigned uploads stay on the manual legacy shelf.
  claimFile(conversationId: string, name: string,branchId?:string): void {
    this.requireActive(conversationId);
    this.requireBranch(conversationId,branchId);
    const key = filePrefix + scratchFileName(name);
    if (process.platform === "win32" || process.platform === "darwin") {
      const alias = this.db.get<{ key: string }>("SELECT key FROM meta WHERE key = ? COLLATE NOCASE AND key <> ?", [key, key]);
      if (alias) throw Error("File name aliases an existing scoped file");
    }
    this.db.transaction(()=>{
      const inserted=this.db.run("INSERT OR IGNORE INTO meta(key,value) VALUES(?,?)", [key, conversationId]);
      const branch=branchId??defaultBranchId(conversationId);
      if(inserted && branch!==defaultBranchId(conversationId))this.db.run("INSERT INTO meta(key,value) VALUES(?,?)",[branchFilePrefix+name,branch]);
      if (this.owner(name) !== conversationId) throw Error("File belongs to another conversation");
      const assigned=this.db.get<{value:string}>("SELECT value FROM meta WHERE key=?",[branchFilePrefix+name])?.value??defaultBranchId(conversationId);
      if(assigned!==branch)throw Error("File belongs to another branch.");
    });
  }

  forgetFile(conversationId: string, name: string,branchId?:string): void {
    identity(conversationId);
    if (!this.files(conversationId,branchId).includes(name)) throw Error("File is outside this conversation branch");
    this.db.run("DELETE FROM meta WHERE key IN (?,?)", [filePrefix + name,branchFilePrefix+name]);
  }

  files(conversationId: string,branchId?:string): string[] {
    if (this.retired(conversationId)||!this.ownsBranch(conversationId,branchId)) return [];
    const root=defaultBranchId(conversationId);
    const rows = this.db.all<{ key: string }>("SELECT f.key FROM meta f LEFT JOIN meta b ON b.key=?||substr(f.key,?) "+
      "WHERE f.key GLOB ? AND f.value=? AND COALESCE(b.value,?)=? ORDER BY f.key",
      [branchFilePrefix,filePrefix.length+1,filePrefix + "*", conversationId,root,branchId??root]);
    return rows.map(row => scratchFileName(row.key.slice(filePrefix.length)));
  }

  getToolGrants(conversationId: string,branchId?:string): string[] {
    return this.getList(conversationId, "tools",branchId);
  }

  setToolGrants(conversationId: string, names: string[],branchId?:string): void {
    this.setList(conversationId, "tools", names,branchId);
  }

  getDestinations(conversationId: string,branchId?:string): string[] {
    return this.getList(conversationId, "destinations",branchId);
  }

  setDestinations(conversationId: string, urls: string[],branchId?:string): void {
    this.setList(conversationId, "destinations", urls,branchId);
  }

  dropConversation(conversationId: string): void {
    identity(conversationId);
    this.db.transaction(() => {
      this.db.run("INSERT OR REPLACE INTO meta(key,value) VALUES(?,?)", [`${namespace}retired:${conversationId}`, "1"]);
      this.db.run("DELETE FROM meta WHERE key IN (?,?)", [`${namespace}tools:${conversationId}`, `${namespace}destinations:${conversationId}`]);
      const prefix=branchGrants(conversationId);
      this.db.run("DELETE FROM meta WHERE substr(key,1,length(?))=?",[prefix,prefix]);
    });
    // Surviving bytes retain their previous owner and cannot reappear on the legacy shelf.
  }

  private retired(conversationId: string): boolean {
    return !!this.db.get("SELECT 1 FROM meta WHERE key = ?", [`${namespace}retired:${identity(conversationId)}`]);
  }

  private requireActive(conversationId: string): void {
    if (this.retired(conversationId)) throw Error("Conversation access is retired");
  }

  private key(id:string,kind:ListKind,branch?:string):string {
    return branch===undefined || branch===defaultBranchId(id)?`${namespace}${kind}:${id}`:branchGrants(id)+JSON.stringify([branch,kind]);
  }
  private getList(conversationId: string, kind: ListKind,branchId?:string): string[] {
    if (this.retired(conversationId)||!this.ownsBranch(conversationId,branchId)) return [];
    const row = this.db.get<{ value: string }>("SELECT value FROM meta WHERE key = ?", [this.key(conversationId,kind,branchId)]);
    if (!row) return [];
    try { return grantList(kind, JSON.parse(row.value)); }
    catch { throw Error("Invalid stored chat grants. Configure the conversation's access again."); }
  }

  private setList(conversationId: string, kind: ListKind, input: string[],branchId?:string): void {
    this.requireActive(conversationId);
    this.requireBranch(conversationId,branchId);
    const values = grantList(kind, input);
    this.db.run("INSERT OR REPLACE INTO meta(key,value) VALUES(?,?)", [this.key(conversationId,kind,branchId), JSON.stringify(values)]);
  }
}
