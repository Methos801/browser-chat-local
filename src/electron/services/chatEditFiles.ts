import { createHash, randomUUID } from "node:crypto";
import { extname } from "node:path";
import type { AcceptedTurn, TurnIntent, ChatAttachmentView, BranchMessage } from "../branchTypes";
import type { ChatEditFiles } from "../chatPaneTypes";
import { documentJob } from "../agent/documentWorker";
import { validateAttachments } from "../store/chatPanes";
import type { ChatAccessStore } from "../store/chatAccess";
import type { AppDb } from "../store/db";
import { scratchFileName, scratchMimeType, type ScratchPad } from "./scratchPad";
import {attachmentSuffix,boundSources,parsedCoverage,legacyClippedAttachment,type AttachmentBudget,type SourceCoverage} from "./attachmentCoverage";

const hash = (value:Uint8Array|string) => createHash("sha256").update(value).digest("hex");
interface SelectedFile { name:string; type:string; bytes:Uint8Array; sha256:string }
interface PreparedEditFiles { sections?:ChatAttachmentView["files"]; suffix:string; files:SelectedFile[]; digest:string }
interface Publication { name:string; type:string; bytes:Uint8Array; sha256:string; session_id:string; branch_id:string }

/** These bytes stay on the native side of the chat stream. Only the selected excerpt enters the transcript. */
function selectedFiles(input:ChatEditFiles):SelectedFile[] {
  if(!input||Object.keys(input).some(key=>key!=="files"&&key!=="excerptLimit"))throw Error("Invalid Chat attachments.");
  validateAttachments(input.files);
  if (!input.files.length) throw Error("Choose a file for this turn.");
  return input.files.map(file=>{
    const name=scratchFileName(file.name),bytes=Uint8Array.from(new Uint8Array(file.data));
    const type=scratchMimeType(name)==="application/octet-stream"?file.type:scratchMimeType(name);
    return {name,type,bytes,sha256:hash(bytes)};
  });
}
function receiptDigest(input:ChatEditFiles,files:SelectedFile[]):string {
  return hash(JSON.stringify([input.excerptLimit??"chat-context-v1",files.map(f=>[f.name,f.type,f.sha256])]));
}
export async function prepareEditFiles(input:ChatEditFiles,intent:TurnIntent|undefined,signal:AbortSignal,budget?:AttachmentBudget):Promise<PreparedEditFiles> {
  const legacy=input?.excerptLimit;
  if(!intent||(!budget&&(!intent.forkAt||legacy===undefined||!Number.isSafeInteger(legacy)||legacy<1||legacy>16000)))throw Error("Invalid edited turn attachments.");
  signal.throwIfAborted();
  const files=selectedFiles(input),digest=receiptDigest(input,files);
  const stop=signal;
  const excerpts:string[]=[];
  const sources:{name:string;coverage:SourceCoverage}[]=[];
  for(const file of files){
    stop.throwIfAborted();
    if(budget){
      const coverage=await documentJob({kind:"coverage",name:file.name,mime:file.type,bytes:file.bytes.slice().buffer,maxChars:budget.maxChars},stop,"foreground");
      sources.push({name:file.name,coverage});boundSources(sources,budget.maxChars);continue;
    }
    const section=await documentJob({kind:"parse",name:file.name,mime:file.type,bytes:file.bytes.slice().buffer,
      offset:0,maxChars:legacy!},stop,"foreground");
    const size=section.text.length<section.total?` (excerpt: first ${section.text.length} of ${section.total} extracted characters; this message contains only the saved excerpt)`:"";
    excerpts.push(`\n\nAttached ${file.name}${size}:\n${section.text}`);
  }
  stop.throwIfAborted();
  return {files,digest,...(budget?attachmentSuffix(sources,budget):{suffix:excerpts.join("")})};
}

/** Rebudget a prior immutable excerpt when its archived bytes cannot be proven. Coordinates refer only to the saved excerpt. */
export function admitSavedEvidence(suffix:string,sections:ChatAttachmentView["files"],budget:AttachmentBudget){
  if(budget.fits(suffix))return {suffix,sections};
  const sources=sections.map(section=>{
    const block=suffix.slice(section.start,section.end).trimStart(),header=block.indexOf("\n");
    const text=header>=0?block.slice(header+1):block;
    const name=section.name+(section.coverage==="partial"?" (from saved excerpts only; attach the original for full coverage)":"");
    return {name,coverage:parsedCoverage(text,budget.maxChars)};
  });
  boundSources(sources,budget.maxChars);
  const result=attachmentSuffix(sources,budget);
  result.sections.forEach((section,i)=>{section.name=sections[i].name;if(sections[i].coverage!=="full")section.coverage=sections[i].coverage;});
  return result;
}

export class ChatEditFileStore {
  constructor(private readonly db:AppDb,private readonly scratch:ScratchPad,private readonly access:ChatAccessStore){}

  private installed():boolean {
    return !!this.db.get("SELECT 1 FROM sqlite_master WHERE type='table' AND name='chat_edit_file_receipts'");
  }

  replayRenewed(runId:string,submitted:string):{content:string;receipt?:PreparedEditFiles}|undefined {
    if(!this.db.get("SELECT 1 FROM sqlite_master WHERE name='chat_attachment_questions'"))return;
    const receipt=this.installed()?"(SELECT digest FROM chat_edit_file_receipts WHERE run_id=q.run_id)":"NULL";
    const row=this.db.get<{digest:string;json:string;file_digest:string|null}>(
      "SELECT q.digest,m.json,"+receipt+" AS file_digest FROM chat_attachment_questions q JOIN branch_runs r ON r.id=q.run_id JOIN session_messages m ON m.id=r.user_message_id AND m.session_id=r.session_id WHERE q.run_id=? AND q.renewed=1",[runId]);
    if(!row)return;
    if(hash(submitted)!==row.digest)throw Error("This send ID belongs to a different edited question.");
    return {content:JSON.parse(row.json).content,receipt:row.file_digest?{digest:row.file_digest,suffix:"",files:[]}:undefined};
  }

  /** A prior message is an immutable text view. Reopen only independently proven files still owned by its submitting branch. */
  async original(session:string,branch:string,target:BranchMessage,text:string,signal:AbortSignal){
    const prior=target.message.content??"",view=target.attachments?.legacy?undefined:target.attachments;
    const old=legacyClippedAttachment(prior);
    if(!view&&!old){
      // Several historical attachments lack reliable individual boundaries. Preserve the saved evidence and remove the stale tool promise.
      if(text===prior&&prior.includes(" extracted characters; the full file is available through the document tool)")){
        const start=prior.indexOf("\n\nAttached ");
        if(start>=0){
          const prompt=prior.slice(0,start),suffix=prior.slice(start).split("; the full file is available through the document tool)").join("; saved excerpt only, attach the original for full coverage)");
          return {prompt,suffix,sections:[{name:"Saved attachments",coverage:"partial" as const,start:0,end:suffix.length}]};
        }
      }
      return;
    }
    let prompt=view?.prompt??old!.prompt;
    if(text!==prior)prompt=text;
    const fallback=()=>{
      if(view){
        const suffix=prior.slice(view.prompt.length);
        const sections=view.files.map(f=>({...f,start:f.start-view.prompt.length,end:f.end-view.prompt.length}));
        return {prompt,suffix,sections};
      }
      const {name,excerpt}=old!;
      const suffix="\n\nAttached "+name+" (saved excerpt only; attach the original for full coverage):\n"+excerpt;
      return {prompt,suffix,sections:[{name,coverage:"partial" as const,start:0,end:suffix.length}]};
    };
    const files:ChatEditFiles["files"]=[],pins:{name:string;revision:string}[]=[];
    const allowed=this.access.files(session,branch);
    let candidateSetUnchanged:((owned:string[])=>boolean)|undefined;
    try{
      if(view){
        const hasRefs=this.db.get("SELECT 1 FROM sqlite_master WHERE name='chat_attachment_sources'");
        if(!hasRefs)return fallback();
        const refs=this.db.all<{name:string;file_name:string;sha256:string;type:string}>(
          "SELECT f.name,f.file_name,f.sha256,f.type FROM chat_attachment_sources f JOIN branch_runs r ON r.id=f.run_id WHERE r.session_id=? AND r.user_message_id=? ORDER BY f.position",[session,target.id]);
        if(!refs.length||refs.length!==view.files.length)return fallback();
        for(const [i,f] of refs.entries()){
          if(f.name!==view.files[i].name||!allowed.includes(f.file_name))return fallback();
          const meta=this.scratch.list([f.file_name])[0];if(!meta?.revision)return fallback();
          const bytes=this.scratch.read(f.file_name,meta.revision);
          if(hash(bytes)!==f.sha256)return fallback();
          files.push({name:f.name,type:f.type,data:Uint8Array.from(bytes).buffer});pins.push({name:f.file_name,revision:meta.revision});
        }
      }else{
        const {name,count,total,excerpt}=old!;
        scratchFileName(name);
        const ext=extname(name);if(!ext)return fallback();
        const stem=name.slice(0,-ext.length).replace(/[^a-zA-Z0-9._-]/g,"_").slice(0,100);
        const matchesName=(n:string)=>n.endsWith(ext)&&n.startsWith(stem)&&/^(?:_\d+)?$/.test(n.slice(stem.length,-ext.length));
        const names=allowed.filter(matchesName);
        if(!names.length)return fallback();
        const identity=(owned:string[])=>JSON.stringify(this.scratch.list(owned.filter(matchesName)).map(f=>[f.name,f.revision]).sort((a,b)=>String(a[0]).localeCompare(String(b[0]))));
        const before=identity(names);
        candidateSetUnchanged=owned=>{const matching=owned.filter(matchesName);return matching.length===names.length&&identity(matching)===before;};
        for(const meta of this.scratch.list(names)){
          signal.throwIfAborted();
          if(!meta.revision)continue;
          const bytes=this.scratch.read(meta.name,meta.revision);
          const section=await documentJob({kind:"parse",name,mime:meta.type,bytes:Uint8Array.from(bytes).buffer,offset:0,maxChars:count},signal,"foreground");
          if(section.total!==total||section.text!==excerpt)continue;
          files.push({name,type:meta.type,data:Uint8Array.from(bytes).buffer});pins.push({name:meta.name,revision:meta.revision});
          if(files.length>1)return fallback();
        }
        if(files.length!==1)return fallback();
      }
    }catch{signal.throwIfAborted();return fallback();}
    const live=()=>{
      signal.throwIfAborted();
      const current=this.access.files(session,branch);
      if((candidateSetUnchanged&&!candidateSetUnchanged(current))||!pins.every(p=>current.includes(p.name)&&this.scratch.list([p.name])[0]?.revision===p.revision))throw Error("The original attachment changed. Attach the file again.");
    };
    live();
    return {prompt,input:{files},live};
  }

  /** Explicitly reattach one source from the actual edit/retry ancestry. No sibling or session-wide filename lookup. */
  async recoverOriginal(session:string,branch:string,target:BranchMessage,signal:AbortSignal) {
    const selected=target.message.content??"";
    const savedPrefix=(message:BranchMessage)=>{
      const content=message.message.content??"";
      const legacy=legacyClippedAttachment(content);
      if(legacy)return {name:legacy.name,text:legacy.excerpt};
      const view=message.attachments;
      if(view?.files.length!==1||view.files[0].coverage!=="partial")return;
      const file=view.files[0],marker="\n\nAttached "+file.name+" (saved excerpt only; attach the original for full coverage):\n";
      const block=content.slice(file.start,file.end);
      if(block.startsWith(marker))return {name:file.name,text:block.slice(marker.length)};
    };
    const expected=savedPrefix(target);
    if(!expected||!expected.text)throw Error("Choose an earlier document review that contains a saved excerpt.");
    const prompt=target.attachments?.prompt??legacyClippedAttachment(selected)!.prompt;
    const seen=new Set<string>();
    let source=target;
    while(!seen.has(branch)){
      signal.throwIfAborted();
      seen.add(branch);
      const match=await this.original(session,branch,source,source.message.content??"",signal);
      if(match&&"input" in match)return {...match,prompt};
      // The first turn created by an edit identifies its one exact replaced user message on the parent.
      const prior=this.db.get<{branch:string;id:string;json:string}>(`
        SELECT h.parent_id AS branch,p.message_id AS id,p.json FROM branch_runs r
        JOIN branch_heads h ON h.session_id=r.session_id AND h.id=r.branch_id AND h.parent_id=r.source_branch_id
        JOIN branch_transcript p ON p.session_id=r.session_id AND p.branch_id=h.parent_id AND p.message_id=h.fork_message_id
        WHERE r.session_id=? AND r.branch_id=? AND r.user_message_id=? AND p.role='user' AND r.accepted_revision=p.position+1`,
        [session,branch,source.id]);
      if(!prior)break;
      const saved=this.db.get("SELECT 1 FROM sqlite_master WHERE name='chat_attachment_questions'")&&
        this.db.get<{view_json:string}>("SELECT q.view_json FROM chat_attachment_questions q JOIN branch_runs r ON r.id=q.run_id WHERE r.session_id=? AND r.user_message_id=?",[session,prior.id]);
      source={id:prior.id,message:JSON.parse(prior.json),...(saved?{attachments:JSON.parse(saved.view_json)}:{})};
      const prefix=savedPrefix(source);
      if(!prefix||prefix.name!==expected.name||prefix.text!==expected.text)break;
      branch=prior.branch;
    }
    throw Error("The original file could not be matched to this review. Attach it again for a full review, or use Retry response to work from the saved text.");
  }

  /** Reuse the exact previously admitted excerpt even if context settings or the branch head have since changed. */
  replay(runId:string,input:ChatEditFiles,originalText:string):PreparedEditFiles {
    const files=selectedFiles(input),digest=receiptDigest(input,files);
    const row=this.installed()?this.db.get<{digest:string;json:string}>(`SELECT f.digest,m.json FROM chat_edit_file_receipts f
      JOIN branch_runs r ON r.id=f.run_id JOIN session_messages m ON m.id=r.user_message_id AND m.session_id=r.session_id WHERE f.run_id=?`,[runId]):undefined;
    const content=row&&JSON.parse(row.json).content;
    if(row?.digest!==digest||typeof content!=="string"||!content.startsWith(originalText))throw Error("The previous attachment submission differs from this one.");
    // The caller's acceptTurn also checks the remaining intent fields and images.
    const hasPrompts=this.db.get("SELECT 1 FROM sqlite_master WHERE type='table' AND name='chat_attachment_questions'");
    const prompt=hasPrompts&&this.db.get<{digest:string}>("SELECT digest FROM chat_attachment_questions WHERE run_id=?",[runId]);
    if(prompt?prompt.digest!==hash(originalText):input.excerptLimit===undefined||!content.startsWith(originalText+"\n\nAttached "+files[0].name)){
      throw Error("This send ID belongs to a different attachment question.");
    }
    return {files,digest,suffix:content.slice(originalText.length)};
  }
  recordQuestion(runId:string,prompt:string,sections:ChatAttachmentView["files"],originalText=prompt,renewed=false):void {
    this.db.run("CREATE TABLE IF NOT EXISTS chat_attachment_questions(run_id TEXT PRIMARY KEY NOT NULL REFERENCES branch_runs(id),digest TEXT NOT NULL,view_json TEXT NOT NULL,renewed INTEGER NOT NULL)");
    this.db.run("CREATE TRIGGER IF NOT EXISTS chat_attachment_question_cleanup AFTER DELETE ON branch_runs BEGIN DELETE FROM chat_attachment_questions WHERE run_id=OLD.id; END");
    const files=sections.map(s=>({...s,start:s.start+prompt.length,end:s.end+prompt.length}));
    this.db.run("INSERT INTO chat_attachment_questions VALUES(?,?,?,?)",[runId,hash(originalText),JSON.stringify({prompt,files}),Number(renewed)]);
  }

  /** Called inside the transaction admitting the branch/run and pinning its route. */
  record(accepted:AcceptedTurn,prepared?:PreparedEditFiles,preserveNames=false):void {
    if(accepted.duplicate){
      const prior=this.installed()?this.db.get<{digest:string}>("SELECT digest FROM chat_edit_file_receipts WHERE run_id=?",[accepted.runId]):undefined;
      if(prior?.digest!==prepared?.digest)throw Error("This send ID already belongs to a different set of attachments.");
      return;
    }
    if(!prepared)return;
    if(!this.installed()){
      this.db.run("CREATE TABLE chat_edit_file_receipts(run_id TEXT PRIMARY KEY NOT NULL REFERENCES branch_runs(id),digest TEXT NOT NULL)");
      this.db.run("CREATE TABLE chat_edit_file_pending(run_id TEXT NOT NULL REFERENCES branch_runs(id),name TEXT PRIMARY KEY NOT NULL,type TEXT NOT NULL,sha256 TEXT NOT NULL,bytes BLOB NOT NULL)");
      this.db.run("CREATE TRIGGER chat_edit_file_cleanup AFTER DELETE ON branch_runs BEGIN DELETE FROM chat_edit_file_pending WHERE run_id=OLD.id; DELETE FROM chat_edit_file_receipts WHERE run_id=OLD.id; END");
    }
    this.db.run("INSERT INTO chat_edit_file_receipts(run_id,digest) VALUES(?,?)",[accepted.runId,prepared.digest]);
    this.db.run("CREATE TABLE IF NOT EXISTS chat_attachment_sources(run_id TEXT NOT NULL,position INTEGER NOT NULL,name TEXT NOT NULL,file_name TEXT NOT NULL,type TEXT NOT NULL,sha256 TEXT NOT NULL,PRIMARY KEY(run_id,position))");
    this.db.run("CREATE TRIGGER IF NOT EXISTS chat_attachment_sources_cleanup AFTER DELETE ON branch_runs BEGIN DELETE FROM chat_attachment_sources WHERE run_id=OLD.id; END");
    for(const [position,file] of prepared.files.entries()){
      const extension=extname(file.name);
      const stem=(extension?file.name.slice(0,-extension.length):file.name).slice(0,90);
      const original=file.name.replace(/[^a-zA-Z0-9._-]/g,"_");
      const free=preserveNames&&original.length<=180&&!this.scratch.list([original]).length&&!this.access.owner(original)&&
        !this.db.get("SELECT 1 FROM chat_edit_file_pending WHERE name=? COLLATE NOCASE",[original]);
      const name=free?original:stem+"_"+randomUUID()+extension.slice(0,24);
      this.db.run("INSERT INTO chat_attachment_sources VALUES(?,?,?,?,?,?)",[accepted.runId,position,file.name,name,file.type,file.sha256]);
      this.db.run("INSERT INTO chat_edit_file_pending(run_id,name,type,sha256,bytes) VALUES(?,?,?,?,?)",
        [accepted.runId,name,file.type,file.sha256,file.bytes]);
    }
  }

  /** Persist the accepted owner and exact inputs before publishing. Restart can finish safely after any individual write. */
  publish(runId:string):void {
    if(!this.installed())return;
    const files=this.db.all<Publication>(`SELECT p.name,p.type,p.sha256,p.bytes,r.session_id,r.branch_id FROM chat_edit_file_pending p
      JOIN branch_runs r ON r.id=p.run_id WHERE p.run_id=? ORDER BY p.rowid`,[runId]);
    if(!files.length)return;
    this.db.flushSync();
    this.db.transaction(()=>{
      for(const file of files){
        if(hash(file.bytes)!==file.sha256)throw Error("The pending attachment differs from the accepted bytes.");
        if(this.scratch.list([file.name]).length){
          if(hash(this.scratch.read(file.name))!==file.sha256)throw Error("The saved edited attachment changed before publication.");
        }else this.scratch.save(file.name,file.type,file.bytes,true);
        this.access.claimFile(file.session_id,file.name,file.branch_id);
      }
      this.db.run("DELETE FROM chat_edit_file_pending WHERE run_id=?",[runId]);
    });
    this.db.flushSync();
  }

  recover():void {
    if(!this.installed())return;
    for(const row of this.db.all<{run_id:string}>("SELECT DISTINCT run_id FROM chat_edit_file_pending"))this.publish(row.run_id);
  }
}
