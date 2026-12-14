// 所有读写共用同一套路径、编码、敏感信息与版本检查。
const limit = 1024 * 1024;
const ownership = new WeakMap();
const encoder = new TextEncoder();
const binary = /[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f-\u009f]/u;
const unsafeName = /[\\/:*?"<>|\x00-\x1f\x7f-\x9f\u061c\u200b-\u200f\u202a-\u202e\u2060-\u206f\ufeff]/u;
const reserved = /^(?:con|prn|aux|nul|com[0-9]|lpt[0-9])(?:\.|$)/i;
const sensitive = /(?:^|[. _-])(?:env|dotenv|secrets?|secretkey|credentials?|passwords?|passwd|tokens?|accesskey|private|privatekey|api[._-]?key|keystore|id_rsa|id_dsa|id_ecdsa|id_ed25519|kubeconfig|ssh|ssh_config|netrc|npmrc|authinfo|pem|pfx|p12|key|jks|keytab|pgpass|shadow|service[._-]?account)(?:$|[. _-])|密钥|私钥|口令|密码|凭据/i;
const ignoredDirs = /^(?:node_modules|bower_components|vendor|dist|build|coverage|out|target|obj|bin|venv|virtualenv|__pycache__|__pypackages__|site-packages|cache|tmp|temp|generated|third_party|cmake-build-.*)$/i;
const source = /\.(?:txt|md|mdx|rst|adoc|html?|css|less|scss|sass|styl|js|jsx|mjs|cjs|ts|tsx|mts|cts|vue|svelte|astro|wxml|wxss|wxs|json|jsonc|json5|xml|yaml|yml|toml|ini|cfg|conf|properties|sql|graphql|gql|prisma|proto|py|pyi|rb|java|kts?|gradle|groovy|scala|go|mod|rs|c|cc|cpp|cxx|h|hh|hpp|cs|csproj|fs|vb|swift|dart|php|jsp|sh|bash|zsh|ps1|bat|cmd|lua|r|pl|ex|exs|clj|hs|erl|jl|tex|tf|cmake|tsv|csv)$/i;

function safeSegment(name) {
  if (typeof name !== 'string' || !name || name.length > 255) return false;
  const n = name.normalize('NFKC');
  return n === n.trim() && !n.startsWith('.') && !n.endsWith('.') && !/[\ud800-\udfff]/u.test(n) &&
    !unsafeName.test(n) && !reserved.test(n) && !sensitive.test(n);
}

export function allowed(name) {
  return safeSegment(name) && (source.test(name) || !!officeFormat(name) || /^(?:README|LICENSE|Makefile|Dockerfile|Jenkinsfile|Gemfile|Rakefile|Procfile)$/i.test(name));
}

export function officeFormat(name) { return typeof name==='string' ? name.match(/\.(docx|xlsx|pptx)$/i)?.[1].toLowerCase() || null : null; }

export function allowedDir(name) {
  return safeSegment(name) && !ignoredDirs.test(name.normalize('NFKC'));
}

export function validatePath(path, kind = 'file') {
  if (typeof path !== 'string' || !path || path.length > 1024 || !['file','directory'].includes(kind)) {
    throw Error('请指定有效的项目相对路径和类型。');
  }
  const parts = path.split('/');
  const leaf = parts.pop();
  if (parts.length > 32 || !parts.every(allowedDir) || !(kind === 'file' ? allowed(leaf) : allowedDir(leaf))) {
    throw Error('路径不安全或文件类型不支持。请使用项目内的相对路径，用 / 分隔目录。');
  }
  return path;
}

function checkHandle(handle) {
  if (!handle || handle.kind !== 'file' || !allowed(handle.name)) throw Error('只处理已授权的代码、文本和支持的办公文件。');
}
export function fatal(message) {
  return Object.assign(Error(message), { fatal: true });
}

// Bound an individual, side-effect-free browser read. A delayed result is
// discarded before it can replace a snapshot or trigger a second action.
// Never race an approval, permission prompt, creation or write against a clock.
export async function waitForRead(operation) {
  let timer;
  try {
    return await Promise.race([operation, new Promise((_, reject) => {
      timer = setTimeout(() => reject(Object.assign(Error('浏览器读取超过 60 秒未响应，请检查文件或磁盘。'),
        {readTimeout:true})), 60000);
    })]);
  } catch (error) {
    if (error.name === 'NotAllowedError' || error.name === 'SecurityError') throw ioError(error);
    throw error;
  } finally {
    clearTimeout(timer);
  }
}

export function ioError(e) {
  switch (e.name) {
    case 'SecurityError':
    case 'NotAllowedError': return fatal('缺少文件权限，请重新连接并在浏览器中允许访问。');
    case 'NotFoundError': return Error('原文件已移动或不存在，请重新选择文件。');
    case 'NotReadableError':
    case 'NoModificationAllowedError': return Error('文件已变化、不可访问或正被占用，请关闭其他编辑程序后重新读取。');
    case 'AbortError': return Error('浏览器已取消文件操作，请检查原文件。');
    case 'QuotaExceededError': return Error('可用空间不足，无法写入。');
    default: return e instanceof DOMException ? Error('浏览器未能完成文件操作，请检查文件和权限。') : e;
  }
}
function withinLimit(bytes) {
  if (bytes > limit) throw Error('单个文件不得超过 1 MiB。');
}

export function checkSecrets(text) {
  const assignment = /(?:^|[^\p{L}\p{N}])(?:password|passwd|pwd|secret|secret[_-]?key|access[_-]?key(?:[_-]?id)?|private[_-]?key|api[_-]?key|client[_-]?secret|(?:access[_-]?|refresh[_-]?|auth[_-]?)?token|authorization|密码|口令|私钥|密钥)["']?\s*[:=]\s*["']?[^"'\s,;}\]]/iu;
  const embedded = /-----BEGIN [A-Z0-9 ]*PRIVATE KEY-----|\bBearer\s+[\w.+/=-]{8,}|:\/\/[^\s/:@]+:[^\s/@]+@|\b(?:AKIA[A-Z0-9]{16}|gh[pousr]_\w{20,}|sk-[\w-]{16,})/i;
  if (assignment.test(text) || embedded.test(text)) throw Error('检测到疑似凭据，已拦截整个文件。');
}

async function sha256(bytes) {
  const hash = new Uint8Array(await crypto.subtle.digest('SHA-256', bytes));
  return Array.from(hash, byte => byte.toString(16).padStart(2, '0')).join('');
}

export async function readFile(handle, reserveBytes) {
  checkHandle(handle);
  if (officeFormat(handle.name)) throw Error('办公文件请使用 local_office_read 读取结构化内容。');
  try {
    const file = await waitForRead(handle.getFile());
    withinLimit(file.size);
    reserveBytes?.(file.size);
    const data = new Uint8Array(await waitForRead(file.arrayBuffer()));
    withinLimit(data.length);
    const bom = data[0] === 239 && data[1] === 187 && data[2] === 191;
    let raw;
    try {
      raw = new TextDecoder('utf-8', { fatal: true }).decode(data);
    } catch {
      throw Error('文件不是有效的 UTF-8 文本，请先检查编码。');
    }
    if (binary.test(raw)) throw Error('文件可能包含二进制或控制字符，无法编辑。');
    checkSecrets(raw);
    const eol = raw.includes('\r\n') ? '\r\n' : '\n';
    const text = raw.replace(/\r\n/g, '\n');
    if (text.includes('\r') || (eol === '\r\n' && /(?:^|[^\r])\n/.test(raw))) {
      throw Error('文件使用混合换行或单独的 CR，请先统一为 LF 或 CRLF。');
    }
    const snapshot = Object.freeze({
      text, bytes: data.length, bom, eol, lastModified: file.lastModified, digest: await sha256(data)
    });
    ownership.set(snapshot, handle);
    return snapshot;
  } catch (e) {
    throw ioError(e);
  }
}

export function unchanged(now, base) {
  if (now.digest !== base.digest || now.lastModified !== base.lastModified) {
    throw Error('原文件在预览后已发生变化，已阻止覆盖。请重新读取并生成修改。');
  }
}

export function encodeText(newText, { bom = false, eol = '\n' } = {}) {
  if (typeof newText === 'string') withinLimit(newText.length);
  if (typeof newText !== 'string' || binary.test(newText) || /[\ud800-\udfff]/u.test(newText) || newText.includes('\r')) {
    throw Error('修改内容必须是使用 LF 换行的有效文本。');
  }
  if (!bom && newText.startsWith('\ufeff')) throw Error('修改内容不应新增 BOM。');
  checkSecrets(newText);
  const data = encoder.encode((bom ? '\ufeff' : '') + newText.replace(/\n/g, eol));
  withinLimit(data.length);
  return data;
}

export async function checkLocation(root, path, handle) {
  const segments = await waitForRead(root.resolve(handle));
  if (!segments || segments.join('/') !== path || segments.at(-1) !== handle.name) {
    throw fatal('无法确认文件位于授权范围内，请重新连接。');
  }
}

// 从根句柄重新逐段获取，避免复用已经被外部程序替换的中间目录。
export async function resolveEntry(root, path, kind) {
  if (root.kind === 'file') {
    if (kind === 'directory' || path !== root.name) throw Error('仅允许访问已授权的单个文件。');
    checkHandle(root);
    return root;
  }
  if (path === '.' && kind !== 'file') return root;
  validatePath(path, kind || 'directory');
  const parts = path.split('/');
  let current = root;
  for (const [i, part] of parts.entries()) {
    const parent = current;
    const last = i === parts.length - 1;
    if (last && (kind === 'file' || (!kind && allowed(part)))) {
      try {
        current = await waitForRead(parent.getFileHandle(part, {create: false}));
      } catch (e) {
        if (kind || e.name !== 'TypeMismatchError') throw e;
        current = await waitForRead(parent.getDirectoryHandle(part, {create: false}));
      }
    } else {
      current = await waitForRead(parent.getDirectoryHandle(part, {create: false}));
    }
    await checkLocation(root, parts.slice(0, i + 1).join('/'), current);
  }
  return current;
}

export async function requestWrite(handle) {
  if (await handle.requestPermission({mode: 'readwrite'}) !== 'granted') {
    throw fatal('未获得写入权限，请重新连接。');
  }
}

export async function writeChecked(handle, snapshot, newText, guard = async () => {}) {
  checkHandle(handle);
  if (officeFormat(handle.name)) throw Error('办公文件请使用 local_office_edit 修改，不能作为普通文本写入。');
  if (ownership.get(snapshot) !== handle) throw Error('文件与预览不匹配，请重新读取原文件。');
  const data = encodeText(newText, snapshot);
  let stream, committing = false;
  try {
    await requestWrite(handle);
    const expected = await sha256(data);
    await guard();
    unchanged(await readFile(handle), snapshot);
    if (newText === snapshot.text) return snapshot;
    await guard();
    stream = await handle.createWritable({mode: 'exclusive'});
    await guard();
    await stream.write(data);
    // 最后一次复核在临时流提交前。浏览器 API 无法原子锁定外部编辑器。
    await guard();
    unchanged(await readFile(handle), snapshot);
    await guard();
    committing = true;
    await stream.close();
    await guard();
    const saved = await readFile(handle);
    if (saved.digest !== expected) throw Error('回读内容不一致。');
    if (!newText.includes('\n') && snapshot.eol !== saved.eol) {
      const retained = Object.freeze({ ...saved, eol: snapshot.eol });
      ownership.set(retained, handle);
      return retained;
    }
    return saved;
  } catch (e) {
    if (committing) throw fatal('写入结果未能确认，请在本地检查，勿重复写入。');
    if (stream) { try { await stream.abort(); } catch { /* 流可能已关闭 */ } }
    throw ioError(e);
  }
}

export async function checkNewTarget(root, path, kind) {
  validatePath(path, kind);
  if (root?.kind !== 'directory') throw Error('仅文件夹授权允许新建。');
  const parts = path.split('/');
  const name = parts.pop();
  let parent;
  try {
    parent = await resolveEntry(root, parts.join('/') || '.', 'directory');
  } catch (e) {
    if (['TypeMismatchError','NotFoundError'].includes(e.name)) throw Error('请先单独创建所需的父目录。');
    throw e;
  }
  const get = kind === 'file' ? 'getFileHandle' : 'getDirectoryHandle';
  try {
    await waitForRead(parent[get](name, {create: false}));
  } catch (e) {
    if (e.name === 'NotFoundError') return {parent, get, name};
    if (e.name !== 'TypeMismatchError') throw e;
  }
  throw Error('同名文件或目录已存在，已阻止覆盖。');
}

// File System Access API 没有原子 create-if-absent，创建前再核对名称和父目录。
export async function createChecked(root, path, text = '', kind = 'file', guard = async () => {}, expectedParent) {
  if (kind==='file' && officeFormat(path)) throw Error('首版支持修改已有办公文件，暂不支持新建办公文件。');
  if (kind === 'file') encodeText(text);
  else if (text !== '') throw Error('新建文件夹不能携带文件内容。');
  const create = async () => {
    await guard();
    const {parent, get, name} = await checkNewTarget(root, path, kind);
    if (expectedParent && !await waitForRead(parent.isSameEntry(expectedParent))) {
      throw Error('审批期间父目录发生变化，已阻止新建。');
    }
    await guard();
    try {
      const handle = await parent[get](name, {create: true});
      const verify = async () => {
        await guard();
        const fresh = await resolveEntry(root, path, kind);
        if (!await waitForRead(fresh.isSameEntry(handle))) throw Error('创建的对象已变化。');
      };
      await verify();
      if (kind === 'file') {
        const blank = await readFile(handle);
        if (blank.bytes !== 0) throw Error('出现同名文件，已阻止覆盖。');
        if (text) await writeChecked(handle, blank, text, verify);
      }
      return handle;
    } catch (e) {
      throw fatal(ioError(e).message + ' 创建结果未能确认，可能已生成空文件或文件夹，请在本地核对，勿重复操作。');
    }
  };
  try {
    validatePath(path, kind);
    if (root?.kind !== 'directory') throw Error('请先选择本地项目目录。');
    await requestWrite(root);
    return await (globalThis.navigator?.locks ? navigator.locks.request('project-create', create) : create());
  } catch (e) { throw ioError(e); }
}

export async function readOfficeBytes(handle,reserveBytes) {
  checkHandle(handle);
  if(!officeFormat(handle.name))throw Error('请选择 docx、xlsx 或 pptx 文件。');
  try {
    const file=await waitForRead(handle.getFile());
    if(file.size>10*1024*1024)throw Error('办公文件不得超过 10 MiB。');
    reserveBytes?.(file.size);
    const data=new Uint8Array(await waitForRead(file.arrayBuffer()));
    if(data.length>10*1024*1024)throw Error('办公文件不得超过 10 MiB。');
    const snapshot=Object.freeze({data,bytes:data.length,lastModified:file.lastModified,digest:await sha256(data)});
    ownership.set(snapshot,handle);
    return snapshot;
  }catch(e){throw ioError(e);}
}

export async function writeOfficeBytes(handle,snapshot,data,guard=async()=>{}) {
  checkHandle(handle);
  if(!officeFormat(handle.name)||ownership.get(snapshot)!==handle)throw Error('办公文件与审批原件不匹配。');
  if(!(data instanceof Uint8Array)||data.length>10*1024*1024)throw Error('办公文件写入数据无效或过大。');
  let stream,committing=false;
  try {
    await requestWrite(handle);
    const expected=await sha256(data);
    await guard();
    unchanged(await readOfficeBytes(handle),snapshot);
    if(expected===snapshot.digest)return snapshot;
    stream=await handle.createWritable({mode:'exclusive'});
    await guard();
    await stream.write(data);
    await guard();
    unchanged(await readOfficeBytes(handle),snapshot);
    await guard();
    committing=true;
    await stream.close();
    await guard();
    const saved=await readOfficeBytes(handle);
    if(saved.digest!==expected)throw Error('回读内容不一致。');
    return saved;
  }catch(e){
    if(committing)throw fatal('办公文件写入结果未能确认，请在本地检查，勿重复写入。');
    if(stream){try{await stream.abort();}catch{/* The temporary stream may be closed. */}}
    throw ioError(e);
  }
}
