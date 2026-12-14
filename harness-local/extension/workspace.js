import {
  allowed, allowedDir, checkLocation, checkNewTarget, createChecked, encodeText, fatal,
  ioError, officeFormat, readFile, readOfficeBytes, resolveEntry, unchanged, validatePath, waitForRead, writeChecked
} from './files.js';
import {readOfficeFile, stageOffice, saveOffice} from './office-files.js';
import {DirectoryView} from './directory-view.js';

const pageSize = 100;
const readLimit = 16 * 1024;
const scanBytes = 10 * 1024 * 1024;
const scanEntries = 5000;
const encoder = new TextEncoder();

export function validateSelection(handle) {
  if (handle?.kind === 'file' && allowed(handle.name)) return;
  if (handle?.kind === 'directory' && allowedDir(handle.name) && typeof handle.resolve === 'function') return;
  throw Error('请选择项目目录、文本或 docx/xlsx/pptx 文件。隐藏项、密钥和依赖目录不可选。');
}

function sliceText(text, startLine = 1, endLine) {
  const lines = text.split('\n');
  if (endLine === undefined) endLine = lines.length;
  if (!Number.isSafeInteger(startLine) || startLine < 1 || startLine > lines.length ||
      !Number.isSafeInteger(endLine) || endLine < startLine) {
    throw Error('行号从 1 开始，请检查读取范围。');
  }
  endLine = Math.min(endLine, lines.length);
  const full = lines.slice(startLine - 1, endLine).join('\n');
  const buffer = new Uint8Array(readLimit);
  const {read} = encoder.encodeInto(full, buffer);
  const truncated = read < full.length;
  let chunk = full.slice(0, read);
  const boundary = chunk.lastIndexOf('\n');
  if (truncated && boundary > 0) chunk = chunk.slice(0, boundary);
  const last = startLine + chunk.split('\n').length - 1;
  return {
    text: chunk, startLine, endLine: last, totalLines: lines.length, truncated,
    ...(truncated && boundary < 0 ? {partialLine: true} : {})
  };
}

function replaceEdits(snapshot, edits) {
  if (!Array.isArray(edits) || !edits.length || edits.length > 64) {
    throw Error('请提供 1 至 64 处精确替换。');
  }
  const changes = edits.map(edit => {
    if (typeof edit?.old !== 'string' || !edit.old || typeof edit.new !== 'string' ||
        /[\r\0]/.test(edit.old + edit.new)) {
      throw Error('修改必须提供非空原文和替换文本，使用 LF 换行。');
    }
    const at = snapshot.text.indexOf(edit.old);
    if (at === -1 || snapshot.text.indexOf(edit.old, at + 1) !== -1) {
      throw Error('原文不存在或出现多次，请重新读取并提供唯一的上下文。');
    }
    return {at, end: at + edit.old.length, replacement: edit.new};
  });
  let start = 0;
  let text = '';
  for (const change of changes.sort((a, b) => a.at - b.at)) {
    if (change.at < start) throw Error('修改范围重叠，请合并后重试。');
    text += snapshot.text.slice(start, change.at) + change.replacement;
    start = change.end;
  }
  text += snapshot.text.slice(start);
  if (!text.trim() || text === snapshot.text) throw Error('不能清空文件或提交无变化的内容。');
  encodeText(text, snapshot);
  return text;
}

// 目录枚举和搜索复用相同过滤策略。禁止继续使用已失效的权限或越界句柄。
async function readCandidate(handle, reserveBytes, guard) {
  try {
    if(officeFormat(handle.name))return await readOfficeFile(handle,reserveBytes,guard);
    return await readFile(handle, reserveBytes);
  } catch (e) {
    if (e.fatal || e.budget || e.readTimeout) throw e;
    return null;
  }
}

async function* children(root, directory, path, guard, scan, offset = 0) {
  let count = 0;
  const iterator = directory.values()[Symbol.asyncIterator]();
  while (true) {
    const {value:handle, done} = await waitForRead(iterator.next());
    if (done) return;
    const index = count++;
    if (index < offset) {
      await guard({local: count % 32 !== 0});
      continue;
    }
    if (scan.inspected >= scanEntries) {
      scan.limited = true;
      return;
    }
    await guard({local: ++scan.inspected % 32 !== 0});
    const child = path === '.' ? handle.name : path + '/' + handle.name;
    try {
      validatePath(child, handle.kind);
    } catch {
      continue;
    }
    await checkLocation(root, child, handle);
    yield {path: child, handle, index};
  }
}

async function list(root, path, offset, guard) {
  if (root.kind !== 'directory') throw Error('单文件授权无法列出目录。');
  if (!Number.isSafeInteger(offset) || offset < 0) throw Error('分页偏移量必须是非负整数。');
  const dir = await resolveEntry(root, path, 'directory');
  const entries = [];
  const scan = {inspected:0};
  let bytes = 0;
  const reserve = size => {
    if (bytes + size > scanBytes) throw Object.assign(Error('已达到目录检查字节上限。'),{budget:true});
    bytes += size;
  };
  for await (const entry of children(root, dir, path, guard, scan, offset)) {
    if (entries.length === pageSize) return {entries, nextOffset: entry.index};
    const {handle} = entry;
    if (handle.kind === 'file') {
      try { if (!await readCandidate(handle,reserve,guard)) continue; }
      catch (error) {
        if (error.budget) return {entries, nextOffset:entry.index};
        throw error;
      }
    }
    const format=handle.kind==='file' && officeFormat(handle.name);
    entries.push({path: entry.path, kind: handle.kind,...(format?{format}:{} )});
  }
  return {entries, nextOffset: scan.limited ? offset + scan.inspected : null};
}

async function search(root, path, query, guard) {
  if (typeof query !== 'string' || !query.trim() || query.length > 512 || /[\r\n\0]/.test(query)) {
    throw Error('请输入 1 至 512 个字符的单行搜索词。');
  }
  if (root.kind === 'file' && path === '.') path = root.name;
  const target = await resolveEntry(root, path);
  const matches = [];
  const scan = {inspected:0};
  let scanned = 0;
  let bytes = 0;
  let truncated = false;

  const reserve = size => {
    if (bytes + size > scanBytes) {
      truncated = true;
      throw Error('已达到搜索字节上限。');
    }
    bytes += size;
  };
  async function visit(handle, current) {
    if (handle.kind === 'directory') {
      for await (const entry of children(root, handle, current, guard, scan)) {
        await visit(entry.handle, entry.path);
        if (truncated) return;
      }
      if (scan.limited) truncated = true;
      return;
    }
    if (scanned >= 500) {
      truncated = true;
      return;
    }
    scanned++;
    const snapshot = await readCandidate(handle, reserve,guard);
    if (!snapshot) return;
    if (handle.name.includes(query)) matches.push({path: current, kind: 'name'});
    if (matches.length >= 30) {
      truncated = true;
      return;
    }
    if(snapshot.model) {
      for(const unit of snapshot.model.units) {
        const at=unit.text.indexOf(query);
        if(at<0)continue;
        matches.push({path:current,unit:unit.id,section:unit.section,location:unit.location,text:unit.text.slice(Math.max(0,at-60),at+120)});
        if(matches.length>=30){truncated=true;break;}
      }
      return;
    }
    const lines = snapshot.text.split('\n');
    for (const [i, line] of lines.entries()) {
      const at = line.indexOf(query);
      if (at < 0) continue;
      matches.push({path: current, line: i + 1, text: line.slice(Math.max(0, at - 60), at + 120)});
      if (matches.length >= 30) {
        truncated = true;
        return;
      }
    }
  }
  await visit(target, path);
  return {matches, scanned, bytes, truncated,
    ...(scan.limited ? {note:'本次已检查 5000 个目录项，请指定相关子目录继续搜索。'} : {})};
}

export class Workspace {
  #root;
  #reads = new Map();
  #officeReads = new Map();
  #running = false;
  #view;

  constructor(handle) {
    validateSelection(handle);
    this.#root = handle;
    this.#view = new DirectoryView(handle,readCandidate);
  }

  async run(tool, args, {approve, guard, cached}) {
    if (this.#running) throw Error('上一项操作尚未完成。');
    this.#running = true;
    try {
      await guard();
      if (await waitForRead(this.#root.queryPermission({mode: 'read'})) !== 'granted') {
        throw fatal('读取权限已失效，请重新连接。');
      }
      const result = cached && await this.#canReuse(tool,args,cached,guard) ? cached : await this.#dispatch(tool, args, approve, guard);
      if(result?.written||result?.created)this.#view.clear();
      await guard();
      return result;
    } catch (e) {
      throw ioError(e);
    } finally {
      this.#running = false;
    }
  }

  async #canReuse(tool,args,cached,guard) {
    if(tool==='local_read_many') {
      for(const file of cached.files||[]) {
        if(file.error||file.deferred||!await this.#canReuse(officeFormat(file.path)?'local_office_read':'local_read',{path:file.path},file,guard))return false;
      }
      return cached.files?.length===args.paths.length;
    }
    if(!['local_read','local_office_read'].includes(tool))return true;
    const base=(tool==='local_read'?this.#reads:this.#officeReads).get(args.path);
    if(!base||base.version!==cached.version)return false;
    await guard();
    try {
      const handle=await resolveEntry(this.#root,args.path,'file');
      if(!await waitForRead(handle.isSameEntry(base.handle)))return false;
      if(tool==='local_read')unchanged(await readFile(handle),base.snapshot);
      else unchanged(await readOfficeBytes(handle),base.snapshot.raw);
      await guard();return true;
    } catch(error) {if(error.fatal||error.readTimeout)throw error;return false;}
  }

  async #dispatch(tool, args, approve, guard) {
    const root = this.#root;
    const {path} = args;
    switch (tool) {
      case 'local_overview':
        return this.#view.read(args,guard);
      case 'local_read_many': {
        if(!Array.isArray(args.paths)||!args.paths.length||args.paths.length>4||args.paths.some(path=>typeof path!=='string'||path.length>1024)||new Set(args.paths).size!==args.paths.length)throw Error('每次批量读取 1–4 个不同文件。');
        const files=[];
        for(const [index,path] of args.paths.entries()) {
          await guard();
          try {
            const result=await this.#dispatch(officeFormat(path)?'local_office_read':'local_read',{path,...(officeFormat(path)?{limit:20}:{})},approve,guard);
            const candidate={...result,...(result.truncated&&!result.partialLine?{nextStartLine:result.endLine+1}:{})};
            const deferred=path=>({path,deferred:true,reason:'批量结果已达上限，请单独读取此文件。'});
            const size=encoder.encode(JSON.stringify({files:[...files,candidate,...args.paths.slice(index+1).map(deferred)]})).length;
            if(size>24*1024){files.push(deferred(path));continue;}
            files.push(candidate);
          } catch(error) {if(error.fatal)throw error;files.push({path,error:ioError(error).message});}
        }
        return {files};
      }
      case 'local_list':
        return list(root, path, args.offset ?? 0, guard);
      case 'local_search':
        return search(root, path, args.query, guard);
      case 'local_office_read': {
        const handle=await resolveEntry(root,path,'file');
        const snapshot=await readOfficeFile(handle,undefined,guard);
        const result=snapshot.model.read(args),version=crypto.randomUUID();
        this.#officeReads.set(path,{snapshot,handle,version});
        return {path,version,...result};
      }
      case 'local_office_edit': {
        const base=this.#officeReads.get(path);
        if(!base||args.version!==base.version)throw Error('请先用 local_office_read 读取当前办公文件并引用最新版本。');
        const {snapshot,handle}=base;
        const verify=async()=>{
          await guard();
          const current=await resolveEntry(root,path,'file');
          if(!await waitForRead(current.isSameEntry(handle)))throw Error('办公文件身份已变化，请重新读取。');
        };
        await verify();
        unchanged(await readOfficeBytes(handle),snapshot.raw);
        const plan=await stageOffice(snapshot,args.edits);
        await guard();
        const accepted=await approve({tool,path,format:plan.format,changes:plan.changes,before:plan.before,after:plan.after});
        if(!accepted)return {rejected:true};
        this.#officeReads.delete(path);
        await verify();
        const saved=await saveOffice(handle,snapshot,plan,verify);
        return {path,written:true,bytes:saved.bytes,format:plan.format,...(plan.format==='xlsx'?{recalculateOnOpen:true}:{})};
      }
      case 'local_read': {
        const handle = await resolveEntry(root, path, 'file');
        await guard();
        const snapshot = await readFile(handle);
        const result = sliceText(snapshot.text, args.startLine, args.endLine);
        const version = crypto.randomUUID();
        this.#reads.set(path, {snapshot, handle, version});
        return {path, version, ...result};
      }
      case 'local_edit': {
        const base = this.#reads.get(path);
        if (!base || args.version !== base.version) throw Error('请先读取当前文件并引用最新版本。');
        const {snapshot, handle} = base;
        const verify = async () => {
          await guard();
          const current = await resolveEntry(root, path, 'file');
          if (!await waitForRead(current.isSameEntry(handle))) throw Error('文件身份已变化，请重新读取。');
        };
        await verify();
        unchanged(await readFile(handle), snapshot);
        const after = replaceEdits(snapshot, args.edits);
        await guard();
        const accepted = await approve({tool, path, before: snapshot.text, after});
        if (!accepted) return {rejected: true};
        this.#reads.delete(path);
        await verify();
        const saved = await writeChecked(handle, snapshot, after, verify);
        return {path, written: true, bytes: saved.bytes};
      }
      case 'local_create_file':
      case 'local_create_directory': {
        const kind = tool === 'local_create_file' ? 'file' : 'directory';
        const after = kind === 'file' ? args.text : '';
        if(kind==='file'&&officeFormat(path))throw Error('首版暂不支持新建办公文件，请选择现有 docx/xlsx/pptx 文件。');
        if (kind === 'file') encodeText(after);
        const {parent} = await checkNewTarget(root, path, kind);
        await guard();
        const accepted = await approve({tool, path, before: '', after});
        if (!accepted) return {rejected: true};
        await guard();
        await createChecked(root, path, after, kind, guard, parent);
        return {path, created: true, kind};
      }
      default:
        throw Error('不支持该工具。');
    }
  }
}
