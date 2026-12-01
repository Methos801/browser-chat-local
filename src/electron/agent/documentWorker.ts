import { isMainThread, parentPort, Worker, workerData } from "node:worker_threads";
import { parsedCoverage,type SourceCoverage } from "../services/attachmentCoverage";

type ParseJob = {kind:"parse"; name:string; mime:string; bytes:ArrayBuffer; offset:number; maxChars:number};
type CoverageJob={kind:"coverage";name:string;mime:string;bytes:ArrayBuffer;maxChars:number};
type RenderJob = {kind:"render"; args:Record<string,unknown>};
type Job = ParseJob | RenderJob | CoverageJob;
type Section = {mimeType:string; total:number; text:string;extractionNote?:string};
type Rendered = {name:string; mime:string; bytes:ArrayBuffer};

async function execute(job: Job): Promise<Section | Rendered | SourceCoverage> {
  if (job.kind !== "render") {
    const {parseDocumentBytes} = await import("../services/documentParse");
    const {text,mimeType,extractionNote}=await parseDocumentBytes(job.name,new Uint8Array(job.bytes),job.mime);
    return job.kind==="coverage"?parsedCoverage(text,job.maxChars,extractionNote):{mimeType,total:text.length,
      text:text.slice(job.offset,job.offset+job.maxChars),...(extractionNote?{extractionNote}:{})};
  }
  const {renderDocument} = await import("../services/documentAssemble");
  const {name,mime,data} = await renderDocument(job.args);
  if (data.length > 25 * 1024 * 1024) throw Error("Document exceeds the scratch file size limit.");
  return {name, mime, bytes:Uint8Array.from(data).buffer};
}

if (!isMainThread && parentPort && workerData?.task === "browser-chat-document") {
  const port = parentPort;
  execute(workerData.job).then(value => port.postMessage({value}, "bytes" in value ? [value.bytes] : []),
    error => port.postMessage({error:error instanceof Error ? error.message : "Document processing failed."}));
}

export function documentJob(job: ParseJob, signal: AbortSignal, mode?:"foreground"): Promise<Section>;
export function documentJob(job: RenderJob, signal: AbortSignal, mode?:"foreground"): Promise<Rendered>;
export function documentJob(job:CoverageJob,signal:AbortSignal,mode?:"foreground"):Promise<SourceCoverage>;
export function documentJob(job: Job, signal: AbortSignal, mode?:"foreground"): Promise<Section | Rendered | SourceCoverage> {
  // Dedicated byte-processing entry point. The main process retains the scratch writer and grants.
  const stop = mode==="foreground"?signal:AbortSignal.any([signal, AbortSignal.timeout(60000)]);
  stop.throwIfAborted();
  return new Promise((resolve,reject) => {
    const worker = new Worker(__filename, {
      workerData:{task:"browser-chat-document",job}, transferList:job.kind === "render" ? [] : [job.bytes],
      resourceLimits:{maxOldGenerationSizeMb:256,maxYoungGenerationSizeMb:32}, env:{},
    });
    let settled = false;
    const finish = (action:()=>void) => {
      if (settled) return;
      settled = true;
      stop.removeEventListener("abort", cancel);
      void worker.terminate().then(action, reject);
    };
    const cancel = () => finish(() => reject(stop.reason));
    stop.addEventListener("abort", cancel, {once:true});
    worker.once("message", (reply: {value?:Section|Rendered|SourceCoverage;error?:string}) => finish(() => {
      if (stop.aborted) reject(stop.reason);
      else if (reply.value) resolve(reply.value);
      else reject(Error(reply.error ?? "Document processing failed."));
    }));
    worker.once("error", error => finish(() => reject(error)));
    worker.once("exit", () => finish(() => reject(Error("Document worker stopped before returning a result."))));
  });
}
