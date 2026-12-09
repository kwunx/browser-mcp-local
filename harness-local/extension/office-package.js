// Office packages remain in memory; no ZIP entry is ever extracted to disk.
// Unchanged entries retain their original compressed bytes and metadata.
import {Inflate, deflateSync} from './vendor/fflate.js';

export const officeLimit = 10 * 1024 * 1024;
const partLimit = 8 * 1024 * 1024;
const expandedLimit = 50 * 1024 * 1024;
const utf8 = new TextDecoder('utf-8', {fatal:true});
const encoder = new TextEncoder();
const table = Uint32Array.from({length:256}, (_, i) => {
  for (let j=0; j<8; j++) i = (i & 1) ? 0xedb88320 ^ (i >>> 1) : i >>> 1;
  return i >>> 0;
});
function crc32(bytes) {
  let crc=0xffffffff;
  for (const byte of bytes) crc=table[(crc ^ byte)&255] ^ (crc>>>8);
  return (crc ^ 0xffffffff) >>> 0;
}
function error(message='办公文件包损坏或使用了不支持的 ZIP 格式。') { throw Error(message); }
function nameOf(bytes, flags) {
  if (!(flags & 0x800) && bytes.some(b=>b>127)) error('ZIP 内部名称编码不受支持，请用 Office/WPS 重新另存。');
  let name;
  try { name=utf8.decode(bytes); } catch { error(); }
  if (!name || name.startsWith('/') || /[\\\x00-\x1f\x7f]/.test(name) ||
      name.replace(/\/$/,'').split('/').some(p=>!p || p==='.' || p==='..')) error();
  return name;
}
function concat(parts) {
  const out=new Uint8Array(parts.reduce((n,b)=>n+b.length,0));
  let offset=0;
  for (const part of parts) { out.set(part,offset); offset+=part.length; }
  return out;
}

export class OfficePackage {
  #bytes; #entries=new Map(); #order=[]; #end; #cache=new Map(); #xml=new Map();
  constructor(bytes) {
    if (!(bytes instanceof Uint8Array) || bytes.length>officeLimit || bytes.length<22) error('办公文件不得超过 10 MiB；加密或旧版二进制格式暂不支持。');
    this.#bytes=bytes;
    const view=new DataView(bytes.buffer,bytes.byteOffset,bytes.byteLength);
    let end=bytes.length-22;
    while (end>=Math.max(0,bytes.length-65557) && view.getUint32(end,true)!==0x06054b50) end--;
    if (end<0 || end<bytes.length-65557 || view.getUint32(end,true)!==0x06054b50) error();
    if (end+22+view.getUint16(end+20,true)!==bytes.length || view.getUint16(end+4,true) || view.getUint16(end+6,true)) error();
    const count=view.getUint16(end+10,true), size=view.getUint32(end+12,true), start=view.getUint32(end+16,true);
    if (!count || count>2048 || count!==view.getUint16(end+8,true) || start+size!==end) error('ZIP 条目过多、分卷或 ZIP64 格式暂不支持。');
    this.#end=bytes.slice(end);
    let at=start,total=0;
    const names=new Set();
    for (let i=0;i<count;i++) {
      if (at+46>end || view.getUint32(at,true)!==0x02014b50) error();
      const flags=view.getUint16(at+8,true), method=view.getUint16(at+10,true);
      const compressed=view.getUint32(at+20,true), expanded=view.getUint32(at+24,true);
      const nameLength=view.getUint16(at+28,true), extra=view.getUint16(at+30,true), comment=view.getUint16(at+32,true);
      const next=at+46+nameLength+extra+comment, offset=view.getUint32(at+42,true);
      if (flags & 1) error('加密办公文件暂不支持，请先在本地另存为无密码副本。');
      if (next>end || (method!==0 && method!==8) || view.getUint16(at+34,true) || offset+30>start || compressed===0xffffffff || expanded===0xffffffff) error();
      const name=nameOf(bytes.subarray(at+46,at+46+nameLength),flags);
      const key=name.normalize('NFC').toLowerCase();
      if (names.has(key)) error('文件包包含重复或歧义的内部路径。');
      names.add(key);
      total+=expanded;
      if (total>expandedLimit || expanded>expandedLimit) error('办公文件解压后不得超过 50 MiB。');
      if (view.getUint32(offset,true)!==0x04034b50 || view.getUint16(offset+8,true)!==method || view.getUint16(offset+6,true)!==flags) error();
      const localName=view.getUint16(offset+26,true), header=30+localName+view.getUint16(offset+28,true);
      if (offset+header+compressed>start || nameOf(bytes.subarray(offset+30,offset+30+localName),flags)!==name) error();
      const entry={name,flags,method,compressed,expanded,offset,header,crc:view.getUint32(at+16,true),central:bytes.slice(at,next)};
      this.#entries.set(name,entry);
      this.#order.push(entry);
      at=next;
    }
    if (at!==end) error();
    const local=[...this.#order].sort((a,b)=>a.offset-b.offset);
    if (local[0].offset!==0) error();
    for (let i=0;i<local.length;i++) {
      const entry=local[i], next=local[i+1]?.offset ?? start;
      if (entry.offset+entry.header+entry.compressed>next) error();
      entry.raw=bytes.subarray(entry.offset,next);
    }
    if (!this.has('[Content_Types].xml') || !this.has('_rels/.rels')) error('请选择有效的 docx、xlsx 或 pptx 文件。');
  }
  has(name) { return this.#entries.has(name); }
  names() { return [...this.#entries.keys()]; }
  async data(name,guard=async()=>{}) {
    if (this.#cache.has(name)) return this.#cache.get(name);
    const entry=this.#entries.get(name);
    if (!entry || entry.expanded>partLimit) error('所需的文档部件不存在或超过 8 MiB。');
    const raw=this.#bytes.subarray(entry.offset+entry.header,entry.offset+entry.header+entry.compressed);
    let output;
    if (entry.method===0) output=raw.slice();
    else {
      let total=0;
      const chunks=[];
      const stream=new Inflate(chunk=>{
        total+=chunk.length;
        if (total>entry.expanded || total>partLimit) error('解压内容超出声明大小，已停止处理。');
        chunks.push(chunk);
      });
      for (let at=0;at<raw.length;at+=4096) {
        await guard({local:true});
        stream.push(raw.subarray(at,at+4096),at+4096>=raw.length);
        if (at && at%65536===0) await new Promise(resolve=>setTimeout(resolve,0));
      }
      output=concat(chunks);
    }
    if (output.length!==entry.expanded || crc32(output)!==entry.crc) error('文档部件的大小或校验值不一致。');
    this.#cache.set(name,output);
    return output;
  }
  async xml(name,guard) {
    if (this.#xml.has(name)) return this.#xml.get(name);
    let text;
    try { text=utf8.decode(await this.data(name,guard)); } catch (e) { throw Error('无法读取文档 XML：'+e.message); }
    if (/<!DOCTYPE|<!ENTITY/i.test(text)) error('不支持含外部实体或 DTD 的文档。');
    const doc=new DOMParser().parseFromString(text,'application/xml');
    if (!doc.documentElement || doc.getElementsByTagName('parsererror').length || doc.documentElement.localName==='parsererror') error('文档 XML 无效。');
    this.#xml.set(name,doc);
    return doc;
  }
  write(changes) {
    const locals=[], records=new Map();
    let offset=0;
    for (const entry of [...this.#order].sort((a,b)=>a.offset-b.offset)) {
      if (changes.has(entry.name) && changes.get(entry.name)===null) continue;
      let raw=entry.raw, central=entry.central.slice();
      const view=new DataView(central.buffer);
      if (changes.has(entry.name)) {
        const bytes=changes.get(entry.name);
        if (!(bytes instanceof Uint8Array) || bytes.length>partLimit) error('修改后的文档部件过大。');
        const data=entry.method===8 ? deflateSync(bytes,{level:6}) : bytes;
        const header=entry.raw.slice(0,entry.header), local=new DataView(header.buffer);
        const flags=entry.flags & ~8, crc=crc32(bytes);
        local.setUint16(6,flags,true); local.setUint32(14,crc,true);
        local.setUint32(18,data.length,true); local.setUint32(22,bytes.length,true);
        view.setUint16(8,flags,true); view.setUint32(16,crc,true);
        view.setUint32(20,data.length,true); view.setUint32(24,bytes.length,true);
        raw=concat([header,data]);
      }
      view.setUint32(42,offset,true);
      locals.push(raw); records.set(entry.name,central); offset+=raw.length;
    }
    for (const name of changes.keys()) if (!this.has(name)) error('不允许新增文档内部部件。');
    const kept=this.#order.filter(entry=>records.has(entry.name));
    const central=concat(kept.map(entry=>records.get(entry.name)));
    const end=this.#end.slice(), tail=new DataView(end.buffer);
    tail.setUint32(12,central.length,true); tail.setUint32(16,offset,true);
    tail.setUint16(8,kept.length,true); tail.setUint16(10,kept.length,true);
    const out=concat([...locals,central,end]);
    if (out.length>officeLimit) error('修改后的办公文件超过 10 MiB。');
    new OfficePackage(out);
    return out;
  }
}

export function xmlBytes(doc) {
  const text=new XMLSerializer().serializeToString(doc);
  return encoder.encode(text);
}
