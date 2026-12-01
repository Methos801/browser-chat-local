import { isDeepStrictEqual } from "node:util";
import type { WorkRoute } from "../workTypes";
import type { AppDb } from "./db";

const installed=(db:AppDb)=>!!db.get("SELECT 1 FROM sqlite_master WHERE type='table' AND name='chat_branch_routes'");
function ensureInstalled(db:AppDb):void {
  if(installed(db))return;
  db.run("CREATE TABLE chat_branch_routes(session_id TEXT NOT NULL,branch_id TEXT NOT NULL,route_json TEXT NOT NULL,"+
    "PRIMARY KEY(session_id,branch_id),FOREIGN KEY(session_id,branch_id) REFERENCES branch_heads(session_id,id) ON DELETE CASCADE)");
  db.run("CREATE TABLE chat_run_routes(run_id TEXT PRIMARY KEY NOT NULL REFERENCES branch_runs(id) ON DELETE CASCADE,"+
    "session_id TEXT NOT NULL,branch_id TEXT NOT NULL,route_json TEXT NOT NULL,reported_model TEXT,"+
    "FOREIGN KEY(session_id,branch_id) REFERENCES branch_heads(session_id,id) ON DELETE CASCADE)");
  db.run("CREATE TRIGGER chat_run_route_immutable BEFORE UPDATE OF run_id,session_id,branch_id,route_json ON chat_run_routes "+
    "BEGIN SELECT RAISE(ABORT,'A submitted model route is immutable'); END");
}
function checked(value:unknown):WorkRoute {
  const pin=value as WorkRoute;
  if(!pin||typeof pin!=="object"||Object.keys(pin).length!==5||
      ![pin.connectionId,pin.modelId].every(id=>typeof id==="string"&&id.length>0&&id.length<=2048)||
      !["openai","anthropic","ollama"].includes(pin.protocol)||typeof pin.accountGeneration!=="string"||!/^[a-f0-9]{64}$/.test(pin.accountGeneration))throw Error("Invalid saved branch route.");
  const url=new URL(pin.destination);
  if(!["http:","https:"].includes(url.protocol)||url.username||url.password||url.search||url.hash)throw Error("Invalid saved model destination.");
  return Object.freeze({...pin});
}

/** Route assignments affect future turns. Each accepted turn acquires its own immutable account/model/destination pin. */
export class ChatBranchRoutes {
  constructor(private readonly db:AppDb){}

  private requireOwner(sessionId:string,branchId:string):void {
    if(!this.db.get("SELECT 1 FROM branch_heads b WHERE b.session_id=? AND b.id=? AND NOT EXISTS "+
      "(SELECT 1 FROM branch_tasks t WHERE t.session_id=b.session_id AND t.controller_id='work:v1')",[sessionId,branchId])) {
      throw Error("Choose a Chat branch belonging to this conversation.");
    }
  }
  get(sessionId:string,branchId:string):WorkRoute|undefined {
    this.requireOwner(sessionId,branchId);
    if(!installed(this.db))return;
    const row=this.db.get<{route_json:string}>("SELECT route_json FROM chat_branch_routes WHERE session_id=? AND branch_id=?",[sessionId,branchId]);
    return row && checked(JSON.parse(row.route_json));
  }
  assign(sessionId:string,branchId:string,route:WorkRoute,expectedGeneration?:string|null):void {
    this.db.transaction(()=>{
      const current=this.get(sessionId,branchId),pin=checked(route);
      if(expectedGeneration!==undefined && (current?.accountGeneration??null)!==expectedGeneration)throw Error("This branch route changed. Review the current model.");
      if(isDeepStrictEqual(current,pin))return;
      ensureInstalled(this.db);
      this.db.run("INSERT INTO chat_branch_routes(session_id,branch_id,route_json) VALUES(?,?,?) "+
        "ON CONFLICT(session_id,branch_id) DO UPDATE SET route_json=excluded.route_json",[sessionId,branchId,JSON.stringify(pin)]);
    });
  }
  bindRun(sessionId:string,branchId:string,runId:string,route:WorkRoute):void {
    this.db.transaction(()=>{
      const current=this.get(sessionId,branchId),pin=checked(route),already=this.run(sessionId,branchId,runId);
      if(already){
        if(!isDeepStrictEqual(already,pin))throw Error("The earlier submission used another model route.");
        return;
      }
      if(current && !isDeepStrictEqual(current,pin))throw Error("The selected branch route changed before submission.");
      if(!this.db.get("SELECT 1 FROM branch_runs WHERE id=? AND session_id=? AND branch_id=? AND status='running' AND task_id IS NULL",
        [runId,sessionId,branchId]))throw Error("This turn is no longer active on the selected branch.");
      if(!current){
        const saved=this.db.get<{connection_id:string;model_id:string}>("SELECT connection_id,model_id FROM conversations WHERE id=?",[sessionId]);
        if(saved?.connection_id!==pin.connectionId||saved.model_id!==pin.modelId)throw Error("Review this model route before sending branch history.");
        this.assign(sessionId,branchId,pin,null);
      }
      this.db.run("INSERT INTO chat_run_routes(run_id,session_id,branch_id,route_json) VALUES(?,?,?,?)",
        [runId,sessionId,branchId,JSON.stringify(pin)]);
    });
  }
  run(sessionId:string,branchId:string,runId:string):WorkRoute|undefined {
    if(!installed(this.db))return;
    const row=this.db.get<{route_json:string}>("SELECT route_json FROM chat_run_routes WHERE session_id=? AND branch_id=? AND run_id=?",[sessionId,branchId,runId]);
    return row && checked(JSON.parse(row.route_json));
  }
  active(sessionId:string,branchId:string,runId:string):WorkRoute {
    const pin=this.run(sessionId,branchId,runId);
    if(!pin||!this.db.get("SELECT 1 FROM branch_runs WHERE session_id=? AND branch_id=? AND id=? AND status='running'",[sessionId,branchId,runId])){
      throw Error("This model request does not belong to the active branch turn.");
    }
    return pin;
  }
  observation(sessionId:string,branchId:string,runId:string):string|undefined {
    if(!installed(this.db))return;
    return this.db.get<{reported_model:string|null}>("SELECT reported_model FROM chat_run_routes WHERE session_id=? AND branch_id=? AND run_id=?",
      [sessionId,branchId,runId])?.reported_model??undefined;
  }
  dropSession(sessionId:string):void {
    if(!installed(this.db))return;
    this.db.run("DELETE FROM chat_run_routes WHERE session_id=?",[sessionId]);
    this.db.run("DELETE FROM chat_branch_routes WHERE session_id=?",[sessionId]);
  }
  noteReportedModel(sessionId:string,branchId:string,runId:string,model:string):void {
    if(typeof model!=="string"||!model.trim()||model.length>1024||/[\x00-\x1f\x7f]/.test(model))return;
    const previous=this.observation(sessionId,branchId,runId);
    if(previous===model)return;
    this.active(sessionId,branchId,runId);
    if(previous)throw Error("The provider reported conflicting model identities for this turn.");
    this.db.run("UPDATE chat_run_routes SET reported_model=? WHERE session_id=? AND branch_id=? AND run_id=? AND reported_model IS NULL",
      [model,sessionId,branchId,runId]);
  }
}
