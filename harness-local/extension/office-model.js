import {xmlBytes} from './office-package.js';

const W='http://schemas.openxmlformats.org/wordprocessingml/2006/main';
const S='http://schemas.openxmlformats.org/spreadsheetml/2006/main';
const P='http://schemas.openxmlformats.org/presentationml/2006/main';
const A='http://schemas.openxmlformats.org/drawingml/2006/main';
const R='http://schemas.openxmlformats.org/officeDocument/2006/relationships';
const REL='http://schemas.openxmlformats.org/package/2006/relationships';
const TYPES='http://schemas.openxmlformats.org/package/2006/content-types';
const XML='http://www.w3.org/XML/1998/namespace';
const encoder=new TextEncoder();
function preview(text,bytes) {
  const buffer=new Uint8Array(bytes),{read}=encoder.encodeInto(text,buffer);
  return text.slice(0,read);
}
const all=(node,ns,tag)=>[...node.getElementsByTagNameNS(ns,tag)];
const direct=(node,ns,tag)=>[...node.children].filter(n=>n.namespaceURI===ns && n.localName===tag);
const first=(node,ns,tag)=>all(node,ns,tag)[0];
function requireRoot(doc,ns,name) {
  if(doc.documentElement.namespaceURI!==ns || doc.documentElement.localName!==name)throw Error('办公文件部件格式无效或暂不支持该 XML 规范。');
}
const ancestor=(node,ns,tag)=>{
  for(let p=node.parentElement;p;p=p.parentElement) if(p.namespaceURI===ns && p.localName===tag)return p;
  return null;
};
function target(owner,value) {
  if(!value || /[?#\\\x00-\x1f]/.test(value) || /^[a-z][\w+.-]*:/i.test(value))throw Error('文档关系包含不支持的外部路径。');
  let decoded;
  try {decoded=decodeURIComponent(value);}catch {throw Error('文档内部路径编码无效。');}
  const parts=value.startsWith('/')?[]:owner.split('/').slice(0,-1);
  for(const part of decoded.replace(/^\//,'').split('/')) {
    if(part==='..'){if(!parts.length)throw Error('文档关系越过包边界。');parts.pop();}
    else if(part!=='.' && part)parts.push(part);
  }
  return parts.join('/');
}
function relPath(owner) {
  if(!owner)return '_rels/.rels';
  const parts=owner.split('/'),name=parts.pop();
  return [...parts,'_rels',name+'.rels'].join('/');
}
async function relationships(model,owner) {
  const part=relPath(owner), result=new Map();
  if(!model.pkg.has(part))return result;
  const doc=await model.doc(part);
  if(doc.documentElement.namespaceURI!==REL)throw Error('不支持该文档的关系格式。');
  for(const node of direct(doc.documentElement,REL,'Relationship')) {
    const id=node.getAttribute('Id'),type=node.getAttribute('Type');
    if(!id || result.has(id))throw Error('文档包含重复或无效的关系编号。');
    result.set(id,{type,node,part,external:node.getAttribute('TargetMode')==='External',
      name:node.getAttribute('TargetMode')==='External'?null:target(owner,node.getAttribute('Target'))});
  }
  return result;
}
function pathOf(node) {
  const path=[];
  for(let p=node;p.parentNode;p=p.parentNode)path.unshift([...p.parentNode.childNodes].indexOf(p));
  return path;
}
function atPath(doc,path) {return path.reduce((node,i)=>node.childNodes[i],doc);}
function flag(node,ns,name) {return all(node,ns,name).some(n=>!['0','false','off'].includes(n.getAttributeNS(ns,'val')));}
function cellAddress(value) {
  const match=/^([A-Z]{1,3})([1-9]\d{0,6})$/.exec(value);
  if(!match)throw Error('单元格地址必须为 A1 形式。');
  const col=[...match[1]].reduce((n,c)=>n*26+c.charCodeAt(0)-64,0),row=Number(match[2]);
  if(col>16384 || row>1048576)throw Error('单元格地址超出 Excel 范围。');
  return {col,row};
}
function inRange(address,range) {
  const [a,b=a]=range.split(':');
  const start=cellAddress(a),end=cellAddress(b),point=cellAddress(address);
  return point.row>=start.row && point.row<=end.row && point.col>=start.col && point.col<=end.col;
}
function rowLocation(node,ns) {
  const cell=ancestor(node,ns,ns===W?'tc':'tc'),row=cell && ancestor(cell,ns,'tr');
  if(!cell || !row)return '';
  const rowIndex=direct(row.parentElement,ns,'tr').indexOf(row)+1;
  const colIndex=direct(row,ns,'tc').indexOf(cell)+1;
  return '表格第'+rowIndex+'行第'+colIndex+'列 · ';
}
function paragraphText(node,ns) {
  let text='';
  for(const child of node.getElementsByTagNameNS(ns,'*')) {
    if(ancestor(child,ns,'p')!==node)continue;
    if(child.localName==='t')text+=child.textContent;
    else if(child.localName==='tab')text+='\t';
    else if(['br','cr'].includes(child.localName))text+='\n';
  }
  return text;
}
function textNodes(node,ns) {return all(node,ns,'t').filter(t=>!ancestor(t,ns,'rPh'));}
function setText(node,value) {
  node.textContent=value;
  if(/^\s|\s$/.test(value))node.setAttributeNS(XML,'xml:space','preserve');
}
// Change only the smallest text interval across runs. Formatting outside that
// interval and all non-text XML remain in their original nodes.
function replaceRuns(container,ns,prefix,before,after) {
  let nodes=textNodes(container,ns);
  if(!nodes.length) {
    const doc=container.ownerDocument;
    if(ns===S) {
      const node=doc.createElementNS(ns,'t');container.insertBefore(node,container.firstChild);nodes=[node];
    }else{
      const run=doc.createElementNS(ns,prefix+':r'),text=doc.createElementNS(ns,prefix+':t');
      run.append(text);
      container.insertBefore(run,direct(container,ns,'endParaRPr')[0]||null);nodes=[text];
    }
  }
  if(nodes.map(n=>n.textContent).join('')!==before)throw Error('段落结构与读取结果不一致，无法可靠修改。');
  const oldPoints=[...before],newPoints=[...after];
  let head=0,tail=0;
  while(head<oldPoints.length && head<newPoints.length && oldPoints[head]===newPoints[head])head++;
  while(tail<oldPoints.length-head && tail<newPoints.length-head && oldPoints.at(-tail-1)===newPoints.at(-tail-1))tail++;
  const start=oldPoints.slice(0,head).join('').length;
  const end=before.length-oldPoints.slice(oldPoints.length-tail).join('').length;
  const replacement=newPoints.slice(head,newPoints.length-tail).join('');
  let offset=0,inserted=false;
  for(const node of nodes) {
    const original=node.textContent, next=offset+original.length;
    if(!inserted && start>=offset && start<=next) {
      setText(node,original.slice(0,start-offset)+replacement+(end<next?original.slice(end-offset):''));
      inserted=true;
    }else if(inserted && offset<end)setText(node,end<next?original.slice(end-offset):'');
    offset=next;
  }
  if(nodes.map(n=>n.textContent).join('')!==after)throw Error('无法按预览内容修改文本。');
}

export class OfficeDocument {
  parts=new Map(); sections=[]; units=[]; byId=new Map(); readOnlyReason='';
  constructor(pkg,format,guard,checkSecrets){Object.assign(this,{pkg,format,guard,checkSecrets});}
  async doc(part) {
    if(!this.parts.has(part))this.parts.set(part,await this.pkg.xml(part,this.guard));
    return this.parts.get(part);
  }
  add(unit,node) {
    this.checkSecrets(unit.text);
    if(this.units.length>=50000)throw Error('办公文件的文本段或单元格超过 50000 项，请拆分后处理。');
    if(this.byId.has(unit.id))throw Error('文档位置编号重复。');
    unit._path=pathOf(node);
    this.units.push(unit);this.byId.set(unit.id,unit);
  }
  read({section,offset=0,limit=40,sectionOffset=0}={}) {
    if(!Number.isSafeInteger(offset)||offset<0||!Number.isSafeInteger(limit)||limit<1||limit>100||!Number.isSafeInteger(sectionOffset)||sectionOffset<0)throw Error('办公文件分页参数无效，每次 1 至 100 项。');
    if(section && !this.sections.some(s=>s.id===section))throw Error('章节、工作表或幻灯片不存在，或被隐藏。');
    const source=this.units.filter(u=>!section||u.section===section);
    const sections=section?this.sections.filter(s=>s.id===section):this.sections.slice(sectionOffset,sectionOffset+20);
    const result={format:this.format,sections:sections.map(({id,name,count,range,readOnlyReason})=>({id,name,count,...(range?{range}:{}),...(readOnlyReason?{readOnlyReason}:{})})),
      totalSections:this.sections.length,nextSectionOffset:!section&&sectionOffset+20<this.sections.length?sectionOffset+20:null,
      items:[],totalItems:source.length,nextOffset:null,...(this.readOnlyReason?{readOnlyReason:this.readOnlyReason}:{})};
    for(let i=offset;i<source.length && result.items.length<limit;i++) {
      const unit=source[i],text=preview(unit.text,4096);
      const {id,location,type,numberFormat,cached}=unit;
      const item={id,location,type,text,...(numberFormat?{numberFormat:preview(numberFormat,512)}:{}),...(cached!==undefined?{cached:preview(cached,1024)}:{})};
      if(numberFormat && item.numberFormat!==numberFormat)item.numberFormatTruncated=true;
      if(cached!==undefined && item.cached!==cached)item.cachedTruncated=true;
      const reason=this.readOnlyReason||unit.readOnlyReason||(text!==unit.text?'该项超过 4 KiB，首版只读预览，不能修改。':'');
      if(reason)item.readOnlyReason=reason;
      if(text!==unit.text)item.truncated=true;
      const size=()=>encoder.encode(JSON.stringify({...result,items:[...result.items,item]})).length;
      // A long formula cache, number format or heavily escaped text must not
      // produce an empty page whose nextOffset points to itself forever.
      if(!result.items.length) {
        while(size()>14*1024 && item.text.length) {
          item.text=[...item.text].slice(0,Math.floor([...item.text].length/2)).join('');
          item.truncated=true;
          item.readOnlyReason||='该项超出本次回传预算，首版只读预览。';
        }
        if(size()>14*1024)throw Error('文档位置或章节信息过大，请缩小读取范围。');
      }
      if(size()>14*1024){result.nextOffset=i;break;}
      result.items.push(item);
      if(i+1<source.length)result.nextOffset=i+1;
      else result.nextOffset=null;
    }
    return result;
  }
}

async function addParagraphs(model,part,id,name,ns,readOnlyReason='') {
  const doc=await model.doc(part);
  const paragraphs=all(doc,ns,'p').filter(p=>!ancestor(p,ns,'p'));
  let count=0;
  for(let i=0;i<paragraphs.length;i++) {
    const node=paragraphs[i],text=paragraphText(node,ns);
    model.checkSecrets(text);
    if(ns===W && (flag(node,W,'vanish')||flag(node,W,'webHidden')))continue;
    const complex=(ns===W?['fldChar','fldSimple','instrText','hyperlink','drawing','object','del','ins','sdt','ruby','footnoteReference','endnoteReference','tab','br','cr','sym']:['fld','br'])
      .some(tag=>all(node,ns,tag).length);
    const reason=readOnlyReason||(complex||ancestor(node,W,'sdt')?'含域、修订、链接或其他复杂结构，首版仅支持读取。':'');
    model.add({id:id+'/p'+(i+1),section:id,location:name+' · '+rowLocation(node,ns)+'段落'+(i+1),text,type:'text',
      _part:part,_ns:ns,...(reason?{readOnlyReason:reason}:{})},node);
    count++;
  }
  model.sections.push({id,name,count});
}

const builtInFormats={0:'General',1:'0',2:'0.00',9:'0%',10:'0.00%',14:'mm-dd-yy',15:'d-mmm-yy',16:'d-mmm',17:'mmm-yy',18:'h:mm AM/PM',19:'h:mm:ss AM/PM',20:'h:mm',21:'h:mm:ss',22:'m/d/yy h:mm',49:'@'};
async function workbook(model,main) {
  const doc=await model.doc(main),rels=await relationships(model,main);
  requireRoot(doc,S,'workbook');
  model.workbookPart=main;
  model.workbookRelationships=rels;
  const sharedRel=[...rels.values()].find(r=>r.type.endsWith('/sharedStrings'));
  const strings=[];
  if(sharedRel) {
    if(sharedRel.external)throw Error('共享字符串不允许引用外部文件。');
    const shared=await model.doc(sharedRel.name);
    requireRoot(shared,S,'sst');
    for(const node of all(shared,S,'si')) {
      const text=textNodes(node,S).map(t=>t.textContent).join('');
      model.checkSecrets(text); strings.push({node,text});
    }
  }
  const styleRel=[...rels.values()].find(r=>r.type.endsWith('/styles'));
  const formats=[];
  if(styleRel && !styleRel.external) {
    const styles=await model.doc(styleRel.name),custom=new Map(all(styles,S,'numFmt').map(n=>[n.getAttribute('numFmtId'),n.getAttribute('formatCode')]));
    requireRoot(styles,S,'styleSheet');
    for(const xf of direct(first(styles,S,'cellXfs')||styles.documentElement,S,'xf')) {
      const id=xf.getAttribute('numFmtId')||'0';formats.push(custom.get(id)||builtInFormats[id]||'内置格式 #'+id);
    }
  }
  const sheets=all(doc,S,'sheet');
  if(sheets.length>128)throw Error('工作表超过 128 个，请拆分后处理。');
  for(let i=0;i<sheets.length;i++) {
    const sheet=sheets[i],relation=rels.get(sheet.getAttributeNS(R,'id'));
    if(!relation||relation.external||!relation.type.endsWith('/worksheet'))throw Error('工作簿包含不支持的工作表类型或外部引用。');
    const xml=await model.doc(relation.name),root=xml.documentElement;
    requireRoot(xml,S,'worksheet');
    const id='sheet'+(i+1),name=sheet.getAttribute('name')||id;
    if(name.length>31)throw Error('工作表名称超过 Excel 的 31 字符限制。');
    const hidden=!!sheet.getAttribute('state') && sheet.getAttribute('state')!=='visible';
    const reason=all(xml,S,'sheetProtection').length?'工作表受保护，扩展不修改受保护内容。':'';
    const merges=all(xml,S,'mergeCell').map(n=>n.getAttribute('ref'));
    const hiddenCols=all(xml,S,'col').filter(n=>['1','true'].includes(n.getAttribute('hidden'))).map(n=>[Number(n.getAttribute('min')),Number(n.getAttribute('max'))]);
    const arrayRanges=all(xml,S,'f').filter(n=>n.hasAttribute('ref')&&n.getAttribute('t')).map(n=>n.getAttribute('ref'));
    let count=0;
    const addresses=new Set();
    for(const cell of all(xml,S,'c')) {
      const address=cell.getAttribute('r'),point=cellAddress(address);
      if(addresses.has(address))throw Error('工作表包含重复单元格。');
      addresses.add(address);
      const f=direct(cell,S,'f')[0],v=direct(cell,S,'v')[0]?.textContent??'',kind=cell.getAttribute('t');
      let text='',type='blank',sourceNode;
      if(f){text='='+f.textContent;type='formula';}
      else if(kind==='s') {
        sourceNode=strings[Number(v)];
        if(!/^\d+$/.test(v)||!sourceNode)throw Error('共享字符串索引无效。');
        text=sourceNode.text;type='text';
      }else if(kind==='inlineStr'){text=textNodes(cell,S).map(t=>t.textContent).join('');type='text';}
      else if(kind==='b'){text=v==='1'?'true':'false';type='boolean';}
      else if(v!==''){text=v;type=['str','e','d'].includes(kind)?'text':'number';}
      model.checkSecrets(text);
      if(f && v)model.checkSecrets(v);
      if(/^(?:password|passwd|pwd|secret|api[ _-]?key|access[ _-]?token|private[ _-]?key|密码|口令|私钥|密钥|访问令牌)$/iu.test(text.trim()))
        throw Error('检测到疑似凭据字段，已拦截整个工作簿。');
      const row=ancestor(cell,S,'row');
      if(!row || Number(row.getAttribute('r'))!==point.row)throw Error('单元格与行编号不一致。');
      if(hidden||['1','true'].includes(row.getAttribute('hidden'))||hiddenCols.some(([a,b])=>point.col>=a&&point.col<=b))continue;
      const blocked=reason||((f?.getAttribute('t')||arrayRanges.some(range=>inRange(address,range)))?'共享、数组或溢出公式区域首版仅支持读取。':'')||
        (merges.some(range=>inRange(address,range)&&range.split(':')[0]!==address)?'合并单元格请修改左上角单元格。':'')||
        (kind==='e'?'错误单元格首版仅支持读取。':kind==='d'?'ISO 日期单元格首版仅支持读取。':'')||
        (all(sourceNode?.node||cell,S,'rPh').length?'含拼音标注的单元格首版仅支持读取。':'');
      model.add({id:id+'/'+address,section:id,location:'工作表“'+name+'” · '+address,text,type,
        _part:relation.name,_ns:S,...(sourceNode?{_shared:sourceNode.node}:{}),
        ...(f?{cached:v}:{}),numberFormat:formats[Number(cell.getAttribute('s')||0)]||'General',...(blocked?{readOnlyReason:blocked}:{})},cell);
      count++;
    }
    const range=first(xml,S,'dimension')?.getAttribute('ref')||'A1';
    if(!/^[A-Z]{1,3}[1-9]\d{0,6}(?::[A-Z]{1,3}[1-9]\d{0,6})?$/.test(range))throw Error('工作表使用范围无效。');
    for(const address of range.split(':'))cellAddress(address);
    if(!hidden)model.sections.push({id,name,count,range,readOnlyReason:reason,
      _part:relation.name,_merges:merges,_hiddenCols:hiddenCols,_arrayRanges:arrayRanges});
  }
}

export async function loadOffice(pkg,format,checkSecrets,guard=async()=>{}) {
  const model=new OfficeDocument(pkg,format,guard,checkSecrets);
  if(pkg.names().some(name=>/vbaProject\.bin$/i.test(name)))throw Error('含宏的办公文件暂不支持。');
  if(pkg.names().some(name=>/^_xmlsignatures\//i.test(name)))model.readOnlyReason='文件含数字签名，修改会使签名失效，首版仅支持读取。';
  model.types=await model.doc('[Content_Types].xml');
  if(model.types.documentElement.namespaceURI!==TYPES)throw Error('文档内容类型定义无效。');
  const rels=await relationships(model,''),office=[...rels.values()].filter(r=>r.type.endsWith('/officeDocument'));
  if(office.length!==1||office[0].external)throw Error('无法唯一确定文档主体。');
  const main=office[0].name;
  const expected={docx:'application/vnd.openxmlformats-officedocument.wordprocessingml.document.main+xml',
    xlsx:'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet.main+xml',
    pptx:'application/vnd.openxmlformats-officedocument.presentationml.presentation.main+xml'}[format];
  const contentType=all(model.types,TYPES,'Override').filter(n=>target('',n.getAttribute('PartName'))===main);
  if(contentType.length!==1||contentType[0].getAttribute('ContentType')!==expected)throw Error('扩展名与文件内容不一致，或使用了不支持的文档类型。');
  if(format==='docx') {
    const doc=await model.doc(main);
    requireRoot(doc,W,'document');
    const related=await relationships(model,main);
    const settings=[...related.values()].find(r=>r.type.endsWith('/settings'));
    if(settings && !settings.external) {
      const settingsDoc=await model.doc(settings.name);
      if(all(settingsDoc,W,'documentProtection').some(n=>['1','true','on'].includes(n.getAttributeNS(W,'enforcement'))))
        model.readOnlyReason='文档受保护，扩展不修改受保护内容。';
    }
    await addParagraphs(model,main,'body','正文',W);
    let i=0;
    for(const relation of related.values())if(/\/(header|footer|footnotes|endnotes)$/.test(relation.type)) {
      if(relation.external)throw Error('文档文字部件不能引用外部文件。');
      if(++i>128)throw Error('文档部件过多。');
      const kind=relation.type.split('/').at(-1),names={header:'页眉',footer:'页脚',footnotes:'脚注',endnotes:'尾注'};
      await addParagraphs(model,relation.name,kind+i,names[kind]+i,W);
    }
  }else if(format==='xlsx')await workbook(model,main);
  else {
    const doc=await model.doc(main),related=await relationships(model,main);
    requireRoot(doc,P,'presentation');
    if(all(doc,P,'modifyVerifier').length)model.readOnlyReason='演示文稿限制修改，首版仅支持读取。';
    const slides=all(doc,P,'sldId');
    if(slides.length>500)throw Error('幻灯片超过 500 页，请拆分后处理。');
    for(let i=0;i<slides.length;i++) {
      const relation=related.get(slides[i].getAttributeNS(R,'id'));
      if(!relation||relation.external||!relation.type.endsWith('/slide'))throw Error('幻灯片关系无效。');
      const slide=await model.doc(relation.name);
      requireRoot(slide,P,'sld');
      if(['0','false'].includes(slide.documentElement.getAttribute('show'))) {
        for(const p of all(slide,A,'p'))checkSecrets(paragraphText(p,A));
        continue;
      }
      await addParagraphs(model,relation.name,'slide'+(i+1),'第'+(i+1)+'页',A);
    }
  }
  checkSecrets(model.units.map(unit=>unit.text).join('\n'));
  return model;
}

const safeFunctions=new Set(('SUM SUMIF SUMIFS AVERAGE AVERAGEIF AVERAGEIFS MAX MIN COUNT COUNTA COUNTIF COUNTIFS IF IFS IFERROR AND OR NOT ROUND ROUNDUP ROUNDDOWN ABS INT MOD SUBTOTAL SUMPRODUCT CONCAT CONCATENATE TEXTJOIN LEFT RIGHT MID LEN TRIM UPPER LOWER TEXT VALUE DATE YEAR MONTH DAY TODAY NOW VLOOKUP HLOOKUP XLOOKUP INDEX MATCH ISBLANK ISNUMBER ISTEXT TRUE FALSE').split(' '));
function validateFormula(text) {
  if(!text.startsWith('=')||text.length<2||text.length>4096||/[\r\n\[\]|\\]/.test(text))throw Error('公式必须以 = 开头，且不含外部引用或不支持的结构。');
  const expression=text.replace(/"(?:[^"]|"")*"/g,'""');
  for(const match of expression.matchAll(/([A-Z_][A-Z0-9_.]*)\s*\(/gi)) {
    if(!safeFunctions.has(match[1].toUpperCase()))throw Error('首版不支持该公式函数：'+match[1]);
  }
}
function newValue(format,edit) {
  if(typeof edit.new!=='string'||encoder.encode(edit.new).length>4096||/[\u0000-\u0008\u000b\u000c\u000e-\u001f\ud800-\udfff]/u.test(edit.new))throw Error('每项修改必须为最多 4 KiB 的有效文字。');
  const type=edit.type||(format==='xlsx'?'':'text');
  if(format!=='xlsx') {
    if(type!=='text'||/[\r\n\t]/.test(edit.new))throw Error('请按普通段落修改文字，首版不支持在段内增加换行或改变段落结构。');
    return {text:edit.new,type};
  }
  switch(type) {
    case 'text':return {text:edit.new,type};
    case 'number':
      if(!/^[+-]?(?:\d+(?:\.\d*)?|\.\d+)(?:e[+-]?\d+)?$/i.test(edit.new)||!Number.isFinite(Number(edit.new)))throw Error('数字单元格需要有效的有限数字。');
      return {text:String(Number(edit.new)),type};
    case 'boolean':if(!['true','false'].includes(edit.new))throw Error('布尔值只能是 true 或 false。');return {text:edit.new,type};
    case 'formula':validateFormula(edit.new);return {text:edit.new,type};
    case 'blank':if(edit.new!=='')throw Error('清空单元格时 new 必须为空。');return {text:'',type};
    default:throw Error('Excel 修改必须明确指定 type：text、number、boolean、formula 或 blank。');
  }
}
function virtualCell(model,id) {
  const [sectionId,address,...extra]=id.split('/');
  if(extra.length)throw Error('单元格编号无效。');
  const section=model.sections.find(s=>s.id===sectionId);
  if(!section)throw Error('工作表不存在或被隐藏。');
  const point=cellAddress(address),doc=model.parts.get(section._part);
  if(section.readOnlyReason)throw Error(section.readOnlyReason);
  if(all(doc,S,'c').some(n=>n.getAttribute('r')===address))throw Error('该单元格被隐藏或不可修改。');
  if(section._hiddenCols.some(([a,b])=>point.col>=a&&point.col<=b)||
    all(doc,S,'row').some(n=>Number(n.getAttribute('r'))===point.row&&['1','true'].includes(n.getAttribute('hidden'))))throw Error('隐藏单元格不可修改。');
  if(section._merges.some(range=>inRange(address,range)&&range.split(':')[0]!==address)||section._arrayRanges.some(range=>inRange(address,range)))throw Error('合并或数组公式区域不可新增单元格。');
  return {id,section:sectionId,location:'工作表“'+section.name+'” · '+address,text:'',type:'blank',_part:section._part,_address:address};
}
function createCell(doc,address) {
  const {row,col}=cellAddress(address),data=first(doc,S,'sheetData');
  if(!data)throw Error('工作表缺少单元格数据区。');
  let rowNode=direct(data,S,'row').find(n=>Number(n.getAttribute('r'))===row);
  if(!rowNode){rowNode=doc.createElementNS(S,'row');rowNode.setAttribute('r',String(row));data.insertBefore(rowNode,direct(data,S,'row').find(n=>Number(n.getAttribute('r'))>row)||null);}
  const cell=doc.createElementNS(S,'c');cell.setAttribute('r',address);
  rowNode.insertBefore(cell,direct(rowNode,S,'c').find(n=>cellAddress(n.getAttribute('r')).col>col)||null);
  const dimension=first(doc,S,'dimension');
  if(dimension) {
    const [a,b=a]=dimension.getAttribute('ref').split(':'),start=cellAddress(a),end=cellAddress(b);
    const column=n=>{let out='';for(;n;n=Math.floor((n-1)/26))out=String.fromCharCode(65+(n-1)%26)+out;return out;};
    dimension.setAttribute('ref',column(Math.min(start.col,col))+Math.min(start.row,row)+':'+column(Math.max(end.col,col))+Math.max(end.row,row));
  }
  return cell;
}
function updateCell(node,unit,value) {
  const doc=node.ownerDocument;
  let rich;
  if(value.type==='text' && unit.type==='text') {
    const original=unit._shared||direct(node,S,'is')[0];
    if(original){rich=doc.createElementNS(S,'is');for(const child of original.childNodes)rich.append(doc.importNode(child,true));}
  }
  for(const child of [...node.children])if(child.namespaceURI===S && ['f','v','is'].includes(child.localName))child.remove();
  node.removeAttribute('t');
  const add=child=>node.insertBefore(child,direct(node,S,'extLst')[0]||null);
  if(value.type==='text') {
    const text=rich||doc.createElementNS(S,'is');
    replaceRuns(text,S,'',rich?unit.text:'',value.text);node.setAttribute('t','inlineStr');add(text);
  }else if(value.type==='formula') {
    const formula=doc.createElementNS(S,'f');formula.textContent=value.text.slice(1);add(formula);
  }else if(value.type!=='blank') {
    const data=doc.createElementNS(S,'v');data.textContent=value.type==='boolean'?(value.text==='true'?'1':'0'):value.text;
    if(value.type==='boolean')node.setAttribute('t','b');add(data);
  }
}

export async function prepareOfficeEdit(model,edits) {
  if(model.readOnlyReason)throw Error(model.readOnlyReason);
  if(!Array.isArray(edits)||!edits.length||edits.length>64)throw Error('每次请修改 1 至 64 个段落或单元格。');
  const seen=new Set(),documents=new Map(),changes=[],plans=[];
  const clone=part=>{if(!documents.has(part))documents.set(part,model.parts.get(part).cloneNode(true));return documents.get(part);};
  for(const edit of edits) {
    if(typeof edit.id!=='string'||seen.has(edit.id)||typeof edit.old!=='string')throw Error('修改位置无效、重复或缺少原内容。');
    seen.add(edit.id);
    const unit=model.byId.get(edit.id)||(model.format==='xlsx'?virtualCell(model,edit.id):null);
    if(!unit)throw Error('段落或文本位置不存在，请重新读取。');
    if(unit.readOnlyReason)throw Error(unit.readOnlyReason);
    if(encoder.encode(unit.text).length>4096)throw Error('该项过长，首版仅支持读取。');
    if(unit.text!==edit.old)throw Error('原内容与读取结果不一致，请重新读取后修改。');
    const value=newValue(model.format,edit);model.checkSecrets(value.text);
    if(value.text===unit.text&&value.type===unit.type)throw Error('该项修改没有变化。');
    const doc=clone(unit._part),node=unit._path?atPath(doc,unit._path):null;
    plans.push({unit,value,doc,node});
    changes.push({id:unit.id,location:unit.location,before:unit.text,after:value.text,beforeType:unit.type,afterType:value.type});
  }
  for(const {unit,value,doc,node} of plans) {
    if(model.format==='xlsx')updateCell(node||createCell(doc,unit._address),unit,value);
    else replaceRuns(node,unit._ns,model.format==='docx'?'w':'a',unit.text,value.text);
  }
  const output=new Map();
  if(model.format==='xlsx') {
    const workbook=clone(model.workbookPart);
    let calc=first(workbook,S,'calcPr');
    if(!calc){
      calc=workbook.createElementNS(S,'calcPr');
      const after=new Set(['oleSize','customWorkbookViews','pivotCaches','smartTagPr','smartTagTypes','webPublishing','fileRecoveryPr','webPublishObjects','extLst']);
      workbook.documentElement.insertBefore(calc,[...workbook.documentElement.children].find(n=>n.namespaceURI===S&&after.has(n.localName))||null);
    }
    calc.setAttribute('fullCalcOnLoad','1');calc.setAttribute('forceFullCalc','1');calc.setAttribute('calcMode','auto');
    // The calculation chain is a disposable cache. Remove its single package
    // part and references so Excel/WPS rebuild it, without stale formula cells.
    const chain=[...model.workbookRelationships.values()].find(r=>r.type.endsWith('/calcChain'));
    if(chain) {
      if(chain.external)throw Error('计算链引用无效。');
      requireRoot(await model.doc(chain.name),S,'calcChain');
      const typesForChain=all(model.types,TYPES,'Override').filter(n=>target('',n.getAttribute('PartName'))===chain.name);
      if(typesForChain.length!==1 || typesForChain[0].getAttribute('ContentType')!=='application/vnd.openxmlformats-officedocument.spreadsheetml.calcChain+xml')
        throw Error('计算链内容类型无效，已停止修改。');
      const rels=clone(chain.part),types=clone('[Content_Types].xml');
      atPath(rels,pathOf(chain.node)).remove();
      for(const node of all(types,TYPES,'Override'))if(target('',node.getAttribute('PartName'))===chain.name)node.remove();
      output.set(chain.name,null);
    }
  }
  for(const [name,doc] of documents)output.set(name,xmlBytes(doc));
  await model.guard();
  const bytes=model.pkg.write(output);
  return {bytes,changes,format:model.format,
    before:changes.map(c=>c.id+' · '+c.beforeType+'\n'+c.before).join('\n'),
    after:changes.map(c=>c.id+' · '+c.afterType+'\n'+c.after).join('\n')};
}
