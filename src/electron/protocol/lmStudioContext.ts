import type {ModelInfo} from "../ipc";
import {tokenLimit} from "../services/modelBudget";
import {boundedText} from "./adapter";

/** Read-only metadata on explicit discovery. An installed model's maximum and a running instance's context can differ. */
export async function lmStudioContext(models:ModelInfo[],base:string,name:string,auth?:string):Promise<ModelInfo[]|undefined> {
  const url=new URL(base);
  if(!models.length||!(/lm[ -]?studio/i.test(name)||url.port==="1234")||!url.pathname.replace(/\/$/,"").endsWith("/v1"))return models;
  url.pathname=url.pathname.replace(/\/v1\/?$/,"/api/v1/models");
  try{
    const response=await fetch(url,{redirect:"error",signal:AbortSignal.timeout(2000),headers:auth?{authorization:"Bearer "+auth}:{}});
    if(!response.ok){await response.body?.cancel();return;}
    const catalog=JSON.parse(await boundedText(response,4*1024*1024));
    type Entry={key?:string;max_context_length?:number;loaded_instances?:{id?:string;config?:{context_length?:number}}[]};
    if(!Array.isArray(catalog?.models) || !catalog.models.every((m:Entry)=>m&&typeof m.key==="string"&&
      Array.isArray(m.loaded_instances)&&m.loaded_instances.every(instance=>instance&&typeof instance.id==="string"))) return;
    const entries:Entry[]=catalog.models;
    const enriched:ModelInfo[]=[];
    for (const model of models) {
      const entry=entries.find(m=>m.loaded_instances?.some(i=>i?.id===model.id))??entries.find(m=>m.key===model.id);
      if(!entry){enriched.push(model);continue;}
      const instances=entry.loaded_instances??[];
      const match=instances.find(i=>i?.id===model.id)??(entry.key===model.id&&instances.length===1?instances[0]:undefined);
      const loadedContextWindow=tokenLimit(match?.config?.context_length);
      if(match && loadedContextWindow===undefined) return;
      enriched.push({...model,contextWindow:tokenLimit(entry.max_context_length)??model.contextWindow,loadedContextWindow});
    }
    return enriched;
  }catch{return;}
}
