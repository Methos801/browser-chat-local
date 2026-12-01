import type {ChatAttachmentView} from "../branchTypes";

/** UTF-16 source offsets match JavaScript document parsers. A displayed boundary never divides a surrogate pair. */
export interface SourcePiece {start:number;text:string}
export interface SourceCoverage {total:number;pieces:SourcePiece[];extractionNote?:string}
export interface AttachmentBudget {maxChars:number;fits:(suffix:string)=>boolean}

/** The old renderer stored a counted prefix, a full extracted length and this fixed header. */
export function legacyClippedAttachment(content:string){
  const header=content.match(/\n\nAttached ([^\r\n]+) \(excerpt: first (\d+) of (\d+) extracted characters; the full file is available through the document tool\):\n/);
  if(!header||header.index===undefined)return;
  const [,name,count,total]=header,prompt=content.slice(0,header.index),excerpt=content.slice(header.index+header[0].length);
  if(!Number.isSafeInteger(+total)||+count<1||+count>16000||+total<=+count||excerpt.length!==+count||prompt.includes("\n\nAttached "))return;
  return {name,count:+count,total:+total,prompt,excerpt,start:header.index,end:content.length};
}

function ranges(total:number,wanted:number):[number,number][] {
  if(wanted>=total)return [[0,total]];
  const side=Math.floor(wanted/3),middle=wanted-2*side,mid=Math.floor((total-middle)/2);
  return [[0,side],[mid,mid+middle],[total-side,total]];
}
function slice(piece:SourcePiece,start:number,end:number):SourcePiece {
  let a=start-piece.start,b=end-piece.start;
  if(a>0&&a<piece.text.length&&/[\uDC00-\uDFFF]/.test(piece.text[a]))a++;
  if(b>0&&b<piece.text.length&&/[\uD800-\uDBFF]/.test(piece.text[b-1]))b--;
  return {start:piece.start+a,text:piece.text.slice(a,b)};
}
export function retainCoverage(source:SourceCoverage,limit:number):SourceCoverage {
  if(source.pieces.reduce((sum,p)=>sum+p.text.length,0)<=limit)return source;
  const pieces=ranges(source.total,limit).flatMap(([a,b])=>source.pieces.filter(p=>p.start<b&&p.start+p.text.length>a)
    .map(p=>slice(p,Math.max(a,p.start),Math.min(b,p.start+p.text.length))));
  return {...source,pieces};
}
/** Max-min fair retention across files, including small sources in full before redistributing unused shares. */
export function boundSources(sources:{coverage:SourceCoverage}[],limit:number):void {
  const sorted=[...sources].sort((a,b)=>a.coverage.total-b.coverage.total);
  for(const [i,source] of sorted.entries()){
    const allocated=Math.min(source.coverage.total,Math.floor(limit/(sorted.length-i)));
    source.coverage=retainCoverage(source.coverage,allocated);
    limit-=allocated;
  }
}
export function parsedCoverage(text:string,limit:number,extractionNote?:string):SourceCoverage {
  return retainCoverage({total:text.length,pieces:[{start:0,text}],...(extractionNote?{extractionNote}:{})},limit);
}
export function attachmentSuffix(sources:{name:string;coverage:SourceCoverage}[],budget:AttachmentBudget) {
  function render(share:number) {
    let partial=false;
    const blocks:string[]=[];
    const sections:ChatAttachmentView["files"]=[];
    for(const {name,coverage} of sources){
      const entry:ChatAttachmentView["files"][number]={name,coverage:"full",start:0,end:0};
      sections.push(entry);
      const note=coverage.extractionNote;
      if(!coverage.total){entry.coverage="empty";blocks.push(`\n\nAttached ${name}:\n[${note??"No text was extracted from this file."}]`);continue;}
      const sampled=retainCoverage(coverage,share),{pieces,total}=sampled;
      if(pieces.length===1&&pieces[0].start===0&&pieces[0].text.length===total){
        if(note){partial=true;entry.coverage="partial";}
        blocks.push(`\n\nAttached ${name}${note?" (partial extraction)":""}:\n${note?"["+note+"]\n":""}${pieces[0].text}`);continue;
      }
      if(pieces.length!==3||pieces.some(p=>!p.text.length))return undefined;
      partial=true;entry.coverage="partial";
      const excerpts=pieces.map((p,i)=>`[${["Beginning","Middle","End"][i]} · offsets ${p.start}–${p.start+p.text.length} of ${total}]\n${p.text}`);
      blocks.push(`\n\nAttached ${name} (partial coverage; gaps between ranges were omitted):\n${note?"["+note+"]\n":""}${excerpts.join("\n\n")}`);
    }
    const prefix=partial?"\n\nUse the supplied sections to answer what they support. Identify any question the omitted sections leave open.":"";
    let offset=prefix.length;
    blocks.forEach((block,i)=>{sections[i].start=offset;offset+=block.length;sections[i].end=offset;});
    return {suffix:prefix+blocks.join(""),sections};
  }
  const max=Math.min(budget.maxChars,Math.max(...sources.map(s=>s.coverage.total)));
  const all=render(max);
  if(all!==undefined&&budget.fits(all.suffix))return all;
  let best:ReturnType<typeof render>,low=6,high=max;
  while(low<=high){
    const mid=Math.floor((low+high)/2),candidate=render(mid);
    if(candidate===undefined){low=mid+1;continue;}
    if(budget.fits(candidate.suffix)){best=candidate;low=mid+1;}else high=mid-1;
  }
  if(!best)throw Error("The selected documents and your message exceed the available context. Choose fewer files or increase the model's context allowance.");
  return best;
}
