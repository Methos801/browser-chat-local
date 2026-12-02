/**
 * documentParse: extract text/markdown from PDF, DOCX, XLSX and Markdown files
 * so the model can read them (small local models can't consume raw files).
 *
 * Runs in the main (Node) process. PDF uses pdfjs-dist, loaded via dynamic
 * import because pdfjs-dist v6 is ESM-only while the main process compiles to
 * CommonJS. PDF extraction is best-effort: a scanned PDF with no text layer —
 * or any extraction failure — returns a graceful "could not extract" note
 * rather than throwing, because the primary image path is an OCR/vision model.
 */

import { readFileSync } from "node:fs";
import { pathToFileURL } from "node:url";
import mammoth from "mammoth";
import { Workbook, ValueType, type Cell, type CellValue } from "exceljs";

export interface DocumentParseResult {
  mimeType: string;
  text: string;
  extractionNote?: string;
}

/**
 * mammoth's `.d.ts` only declares `convertToHtml`; `convertToMarkdown` exists at
 * runtime, so narrow it here. Mammoth's input accepts { path | buffer | file }.
 */
const { convertToMarkdown } = mammoth as unknown as {
  convertToMarkdown: (input:{buffer:ArrayBuffer},options:{convertImage:()=>never[];externalFileAccess:false})=>Promise<{value:string}>;
};

// Bound expanded workbooks even when a small compressed file contains millions of cells.
const workbookLimits={cells:250000,bytes:8*1024*1024};
type Extracted=Omit<DocumentParseResult,"mimeType">;

/**
 * Parse a file on disk into `{ mimeType, text }`. `mimeType` may be omitted and
 * is derived from the file extension. Throws for unsupported types.
 */
export async function parseDocument(
  path: string,
  mimeType?: string,
): Promise<DocumentParseResult> {
  const mime = mimeType ?? mimeTypeFromPath(path);
  // `readFileSync` buffers may share a single backing ArrayBuffer (Node reuses
  // it across calls), so copy the bytes into a fresh ArrayBuffer before
  // parsing — otherwise a later read would overwrite an earlier file's bytes.
  // The copy is accepted by pdfjs (data), mammoth (source) and exceljs (load)
  // without conversion, avoiding Buffer/Uint8Array typing churn across the libs.
  return parseDocumentBytes(path, readFileSync(path), mime);
}

export async function parseDocumentBytes(
  path: string, bytes: Uint8Array, mime: string = mimeTypeFromPath(path)
): Promise<DocumentParseResult> {
  const copy = new Uint8Array(bytes.length);
  copy.set(bytes);
  const arrayBuffer: ArrayBuffer = copy.buffer;

  switch (mime) {
    case "application/pdf":
      return { mimeType: mime, ...await extractPdf(arrayBuffer) };
    case "application/vnd.openxmlformats-officedocument.wordprocessingml.document":
      return { mimeType: mime, ...await extractDocx(arrayBuffer) };
    case "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet":
      return { mimeType: mime, ...await extractXlsx(arrayBuffer) };
    case "text/markdown":
    case "text/plain":
      return { mimeType: mime, text: new TextDecoder().decode(arrayBuffer) };
    default:
      throw new Error(`unsupported file type "${mime}" for ${path}`);
  }
}

/* ----------------------------- parsers ------------------------------ */

/** pdfjs-dist v6 is ESM-only; dynamic import + a file:// worker URL. */
async function loadPdfJs() {
  const pdfjs = await import("pdfjs-dist/legacy/build/pdf.mjs");
  try {
    const { createRequire } = await import("node:module");
    const workerPath = createRequire(__filename).resolve(
      "pdfjs-dist/legacy/build/pdf.worker.min.mjs",
    );
    pdfjs.GlobalWorkerOptions.workerSrc = pathToFileURL(workerPath).href;
  } catch {
    /* worker is optional — pdfjs runs inline (slower) if it can't be found */
  }
  return pdfjs;
}

/**
 * Best-effort text extraction. Scanned/image PDFs return a graceful note.
 *
 * No standardFontDataUrl: pdfjs loads base-14 font data with fetch(), which
 * can't read file:// URLs in the Node worker thread — passing the bundled
 * pdfjs-dist/standard_fonts dir trades one console warning for a failed
 * fetch. Text extraction needs no font data; real PDFs embed font subsets
 * anyway, so the warning only appears for the rare non-embedded base-14 PDF.
 */
async function extractPdf(bytes:ArrayBuffer):Promise<Extracted> {
  const pdfjs=await loadPdfJs();
  const loading=pdfjs.getDocument({data:bytes});
  const pages:string[]=[],missing:number[]=[];
  try {
    const doc=await loading.promise;
    for(let i=1;i<=doc.numPages;i++){
      try {
        const page=await doc.getPage(i),content=await page.getTextContent();
        const text=content.items.map(item=>"str" in item?item.str:"").join(" ").trim();
        if(text)pages.push("--- Page "+i+"/"+doc.numPages+" ---\n"+text);
        else missing.push(i);
      }catch{missing.push(i);}
    }
    if(!pages.length)return {text:"",extractionNote:"No readable PDF text layer was found. Use OCR for scanned pages."};
    const extractionNote=missing.length?"No readable text was extracted from "+missing.length+" of "+doc.numPages+" PDF pages ("+
      missing.slice(0,12).join(", ")+(missing.length>12?", …":"")+"). Check those pages in the original.":undefined;
    return {text:pages.join("\n\n"),...(extractionNote?{extractionNote}:{})};
  }finally{await loading.destroy();}
}

async function extractDocx(bytes:ArrayBuffer):Promise<Extracted> {
  let images=0;
  // Mammoth otherwise embeds the image data as a base64 Markdown URL.
  const {value}=await convertToMarkdown({buffer:bytes},{convertImage:()=>{images++;return [];},externalFileAccess:false});
  const text=value.trim();
  if(images)return {text,extractionNote:(text?"":"No readable body text. ")+images+" embedded image"+(images===1?" was":"s were")+" excluded from text extraction. Use OCR to read image content."};
  return text?{text}:{text:"",extractionNote:"No readable body text was extracted from this Word document."};
}

/** Preserve actual addresses, including sparse rows, columns and later worksheets. */
async function extractXlsx(bytes:ArrayBuffer):Promise<Extracted>{
  const book=new Workbook();
  await book.xlsx.load(bytes);
  const parts:string[]=[];
  let size=0,cells=0,stoppedAt:string|undefined;
  for(const sheet of book.worksheets){
    if(stoppedAt)break;
    let started=false;
    sheet.eachRow(row=>{
      if(stoppedAt)return;
      row.eachCell(cell=>{
        if(stoppedAt||cell.type===ValueType.Merge)return;
        const value=cellValue(cell);
        if(!value.trim())return;
        const head=started?"":(parts.length?"\n":"")+"### Sheet: "+sheet.name+"\n\n| Cell | Value |\n| --- | --- |\n";
        const line=head+"| "+cell.address+" | "+value.replace(/\|/g,"\\|").replace(/\r\n?|\n/g," ↵ ")+" |\n";
        const width=Buffer.byteLength(line);
        if(cells>=workbookLimits.cells||size+width>workbookLimits.bytes){
          stoppedAt=sheet.name+"!"+cell.address;return;
        }
        started=true;parts.push(line);size+=width;cells++;
      });
    });
  }
  const text=parts.join("").trimEnd();
  if(stoppedAt)return {text,extractionNote:"Workbook extraction stopped before "+stoppedAt+" after "+cells.toLocaleString("en-US")+
    " populated cells. Later cells and worksheets were omitted (250,000 cells or 8 MiB of rendered text per workbook)."};
  return cells?{text}:{text:"",extractionNote:"No populated worksheet cells were found."};
}

function simpleValue(value:CellValue|undefined):string {
  if(value==null)return "";
  if(value instanceof Date)return value.toISOString();
  if(typeof value!=="object")return String(value);
  if("error" in value)return value.error;
  if("richText" in value)return value.richText.map(part=>part.text).join("");
  if("hyperlink" in value)return value.text===value.hyperlink?value.text:value.text+" ("+value.hyperlink+")";
  return "";
}

function cellValue(cell:Cell):string {
  if(cell.type!==ValueType.Formula)return simpleValue(cell.value);
  const literal=cell.value;
  const formula=cell.formula||(literal&&typeof literal==="object"&&"sharedFormula" in literal?"shared formula from "+literal.sharedFormula:"formula");
  const cached=simpleValue(cell.result);
  return "="+formula+(cached?" → "+cached:" (no stored result)");
}

/* ------------------------------ helpers ----------------------------- */

function mimeTypeFromPath(path: string): string {
  const ext = path.replace(/.*[.]/, "").toLowerCase();
  return (
    {
      pdf: "application/pdf",
      txt: "text/plain",
      md: "text/markdown",
      markdown: "text/markdown",
      docx: "application/vnd.openxmlformats-officedocument.wordprocessingml.document",
      xlsx: "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet",
    }[ext] || "application/octet-stream"
  );
}
