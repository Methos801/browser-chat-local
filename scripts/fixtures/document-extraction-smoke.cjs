'use strict';
const assert=require('node:assert/strict'),test=require('node:test');
const {Workbook}=require('exceljs'),JSZip=require('jszip');
const {documentJob}=require('../../dist/agent/documentWorker');
const {attachmentSuffix,retainCoverage}=require('../../dist/services/attachmentCoverage');
const xlsx='application/vnd.openxmlformats-officedocument.spreadsheetml.sheet';
const docx='application/vnd.openxmlformats-officedocument.wordprocessingml.document';
const controller=new AbortController();
const job=(kind,name,mime,bytes,maxChars)=>documentJob({kind,name,mime,bytes:Uint8Array.from(bytes).buffer,maxChars,offset:0},controller.signal);
async function card(name,mime,bytes,budget=300000){
  const coverage=await job('coverage',name,mime,bytes,budget);
  return attachmentSuffix([{name,coverage}],{maxChars:budget,fits:s=>s.length<=budget+1000});
}
function pdf(withText) {
  const text='BT /F1 12 Tf 20 20 Td (Readable first page.) Tj ET',image='q 20 0 0 20 0 0 cm /Im Do Q';
  const bodies=['<< /Type /Catalog /Pages 2 0 R >>','<< /Type /Pages /Kids ['+(withText?'3 0 R ':'')+'5 0 R] /Count '+(withText?2:1)+' >>',
    '<< /Type /Page /Parent 2 0 R /MediaBox [0 0 600 800] /Resources << /Font << /F1 7 0 R >> >> /Contents 4 0 R >>',
    '<< /Length '+text.length+' >>\nstream\n'+text+'\nendstream',
    '<< /Type /Page /Parent 2 0 R /MediaBox [0 0 100 100] /Resources << /XObject << /Im 8 0 R >> >> /Contents 6 0 R >>',
    '<< /Length '+image.length+' >>\nstream\n'+image+'\nendstream','<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica >>',
    '<< /Type /XObject /Subtype /Image /Width 1 /Height 1 /ColorSpace /DeviceGray /BitsPerComponent 8 /Filter /ASCIIHexDecode /Length 3 >>\nstream\n00>\nendstream'];
  let file='%PDF-1.4\n';const offsets=[];
  bodies.forEach((body,i)=>{offsets.push(file.length);file+=(i+1)+' 0 obj\n'+body+'\nendobj\n';});
  const xref=file.length;
  file+='xref\n0 '+(bodies.length+1)+'\n0000000000 65535 f \n'+offsets.map(n=>String(n).padStart(10,'0')+' 00000 n \n').join('')+
    'trailer\n<< /Size '+(bodies.length+1)+' /Root 1 0 R >>\nstartxref\n'+xref+'\n%%EOF';
  return Buffer.from(file);
}
test('actual workbook worker retains sparse coordinates, distant cells, formulas, rich text and links across sheets',async()=>{
  const book=new Workbook(),s=book.addWorksheet('Ledger');
  s.getCell('A1').value='Header';
  for(let row=2;row<=320;row++)s.getCell('A'+row).value='Item '+row;
  s.getCell('AO317').value='Far marker';s.getCell('D319').value={formula:'SUM(B319:C319)',result:42};
  s.getCell('M240').value={richText:[{text:'Blue'},{text:' item'}]};
  s.getCell('B314').value={text:'Reference',hyperlink:'https://example.invalid/fixture'};
  book.addWorksheet('Later').getCell('Z12').value=false;
  const bytes=await book.xlsx.writeBuffer(),result=await card('ledger.xlsx',xlsx,bytes);
  assert.equal(result.sections[0].coverage,'full');
  for(const str of ['| AO317 | Far marker |','| A320 | Item 320 |','| D319 | =SUM(B319:C319) → 42 |','| M240 | Blue item |','| B314 | Reference (https://example.invalid/fixture) |','| Z12 | false |'])
    assert.ok(result.suffix.includes(str),str);
  assert.doesNotMatch(result.suffix,/\[object Object\]|truncated/i);
});
test('oversized extracted workbooks record partial coverage in both attachment and offset-based tool output',async()=>{
  const book=new Workbook(),s=book.addWorksheet('Large');
  for(let row=1;row<=280;row++)s.getCell('A'+row).value='x'.repeat(32000);
  book.addWorksheet('Later').getCell('B4').value='AFTER LIMIT';
  const bytes=await book.xlsx.writeBuffer(),coverage=await job('coverage','large.xlsx',xlsx,bytes,900);
  assert.match(coverage.extractionNote,/Large!A\d+.*omitted/);assert.ok(coverage.total>8_000_000);
  const summary=attachmentSuffix([{name:'large.xlsx',coverage:retainCoverage(coverage,300)}],{maxChars:300,fits:()=>true});
  assert.equal(summary.sections[0].coverage,'partial');assert.match(summary.suffix,/Workbook extraction stopped/);
  const tool=await job('parse','large.xlsx',xlsx,bytes,100);
  assert.equal(tool.extractionNote,coverage.extractionNote);assert.equal(tool.total,coverage.total);
});
test('image-only PDF and empty DOCX have zero source text; mixed PDF keeps extracted page and records unreadable pages',async()=>{
  const scan=await card('scan.pdf','application/pdf',pdf(false));
  assert.equal(scan.sections[0].coverage,'empty');assert.match(scan.suffix,/No readable PDF text layer|OCR/);
  const mixed=await card('mixed.pdf','application/pdf',pdf(true));
  assert.equal(mixed.sections[0].coverage,'partial');assert.match(mixed.suffix,/Readable first page/);assert.match(mixed.suffix,/1 of 2 PDF pages \(2\)/);
  const zip=new JSZip();
  zip.file('[Content_Types].xml','<Types xmlns="http://schemas.openxmlformats.org/package/2006/content-types"><Override PartName="/word/document.xml" ContentType="'+docx+'.main+xml"/></Types>');
  zip.file('_rels/.rels','<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships"><Relationship Id="rId1" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/officeDocument" Target="word/document.xml"/></Relationships>');
  zip.file('word/document.xml','<w:document xmlns:w="http://schemas.openxmlformats.org/wordprocessingml/2006/main"><w:body><w:p/></w:body></w:document>');
  const empty=await card('empty.docx',docx,await zip.generateAsync({type:'nodebuffer'}));
  assert.equal(empty.sections[0].coverage,'empty');assert.match(empty.suffix,/No readable body text/);
  zip.file('word/_rels/document.xml.rels','<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships"><Relationship Id="rId2" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/image" Target="media/image.png"/></Relationships>');
  zip.file('[Content_Types].xml','<Types xmlns="http://schemas.openxmlformats.org/package/2006/content-types"><Default Extension="png" ContentType="image/png"/><Override PartName="/word/document.xml" ContentType="'+docx+'.main+xml"/></Types>');
  zip.file('word/media/image.png',Buffer.from('private image data only'));
  const image='<w:r><w:drawing><wp:inline><wp:docPr id="1" name="Picture"/><a:graphic><a:graphicData><pic:pic><pic:blipFill><a:blip r:embed="rId2"/></pic:blipFill></pic:pic></a:graphicData></a:graphic></wp:inline></w:drawing></w:r>';
  const header='<w:document xmlns:w="http://schemas.openxmlformats.org/wordprocessingml/2006/main" xmlns:wp="http://schemas.openxmlformats.org/drawingml/2006/wordprocessingDrawing" xmlns:a="http://schemas.openxmlformats.org/drawingml/2006/main" xmlns:pic="http://schemas.openxmlformats.org/drawingml/2006/picture" xmlns:r="http://schemas.openxmlformats.org/officeDocument/2006/relationships"><w:body><w:p>';
  for(const text of ['','Written evidence']){
    zip.file('word/document.xml',header+(text?'<w:r><w:t>'+text+'</w:t></w:r>':'')+image+'</w:p></w:body></w:document>');
    const captured=await card('image.docx',docx,await zip.generateAsync({type:'nodebuffer'}));
    assert.equal(captured.sections[0].coverage,text?'partial':'empty');assert.match(captured.suffix,/embedded image/);
    assert.doesNotMatch(captured.suffix,/base64|cHJpdmF0ZSBpbWFnZQ/);
  }
});
