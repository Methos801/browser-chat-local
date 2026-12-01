import { createHash } from "node:crypto";
import { isMainThread, parentPort, workerData } from "node:worker_threads";
import type { PreparedContent, PreparationUnit } from "../preparationTypes";

interface Job {
  kind:"work-source-prepare";
  bytes:ArrayBuffer;
  sha256:string;
  limits:{maxBytes:number;maxLineBytes:number;maxLines:number};
}

const digest=(bytes:Uint8Array)=>createHash("sha256").update(bytes).digest("hex");

function parse(job:Job):PreparedContent {
  const bytes=new Uint8Array(job.bytes);
  if (bytes.length>job.limits.maxBytes) throw Error("Source exceeds the preparation size limit.");
  const sourceSha256=digest(bytes);
  if (sourceSha256!==job.sha256) throw Error("Source bytes differ from the selected revision.");
  const decoder=new TextDecoder("utf-8",{fatal:true,ignoreBOM:true});
  const units:PreparationUnit[]=[];
  const coverage={totalLines:0,extractedLines:0,blankLines:0,skippedLines:0};
  let start=0, tailStart=0, lastEnd=0;
  while (start<bytes.length) {
    let end=start;
    while (end<bytes.length && bytes[end]!==13 && bytes[end]!==10) end++;
    const line=++coverage.totalLines;
    if (line<=job.limits.maxLines) {
      const raw=bytes.subarray(start,end);
      const extent={unitId:"L"+line,firstLine:line,lastLine:line,byteStart:start,byteEnd:end,sha256:digest(raw)};
      let unit:PreparationUnit;
      if (raw.length>job.limits.maxLineBytes) {
        unit={...extent,status:"skipped",reason:"line-byte-limit"};
      } else {
        try {
          let text=decoder.decode(raw);
          if (start===0 && text.startsWith("\uFEFF")) text=text.slice(1);
          if (/[\x00-\x08\x0b\x0c\x0e-\x1f\x7f-\x9f]/.test(text)) unit={...extent,status:"skipped",reason:"binary-control"};
          else if (!text.trim()) unit={...extent,status:"blank"};
          else unit={...extent,status:"extracted",text};
        } catch {
          unit={...extent,status:"skipped",reason:"invalid-utf8"};
        }
      }
      units.push(unit);
      if (unit.status==="extracted") coverage.extractedLines++;
      else if (unit.status==="blank") coverage.blankLines++;
      else coverage.skippedLines++;
    } else {
      if (line===job.limits.maxLines+1) tailStart=start;
      coverage.skippedLines++;
    }
    lastEnd=end;
    // CR, LF and CRLF terminate physical lines. A final terminator does not create another line.
    start=end+(bytes[end]===13 && bytes[end+1]===10 ? 2 : 1);
  }
  if (coverage.totalLines>job.limits.maxLines) {
    const firstLine=job.limits.maxLines+1, lastLine=coverage.totalLines;
    const unitId=firstLine===lastLine ? "L"+firstLine : "L"+firstLine+"-L"+lastLine;
    units.push({unitId,firstLine,lastLine,byteStart:tailStart,byteEnd:lastEnd,
      sha256:digest(bytes.subarray(tailStart,lastEnd)),status:"skipped",reason:"unit-limit"});
  }
  return {sourceSha256,byteLength:bytes.length,status:coverage.skippedLines?"partial":"success",coverage,units};
}

if (!isMainThread && parentPort && workerData?.kind==="work-source-prepare") {
  try { parentPort.postMessage({value:parse(workerData)}); }
  catch (error) { parentPort.postMessage({error:error instanceof Error?error.message:"Source preparation failed."}); }
}
