import test from 'node:test';
import assert from 'node:assert/strict';
import {Workspace, validateSelection} from '../harness-local/extension/workspace.js';
import {validatePath} from '../harness-local/extension/files.js';

// In-memory handles model browser identity, detached entries, temporary writes and failures.
// No host filesystem permission or real project is needed for these regression tests.
class Entry {
  constructor(name, parent, kind) {
    this.name = name;
    this.kind = kind;
    this.parent = parent;
    this.permission = 'granted';
  }
  async queryPermission() { return this.permission; }
  async requestPermission() { return this.permission; }
  async isSameEntry(entry) { return this === entry; }
}

class Folder extends Entry {
  constructor(name = 'sample', parent) {
    super(name, parent, 'directory');
    this.entries = new Map();
  }
  add(name, text) {
    const handle = text === undefined ? new Folder(name, this) : new Document(name, this, text);
    this.entries.set(name, handle);
    return handle;
  }
  async *values() { yield* this.entries.values(); }
  async resolve(handle) {
    const path = [];
    while (handle !== this) {
      if (!handle.parent || handle.parent.entries.get(handle.name) !== handle) return null;
      path.unshift(handle.name);
      handle = handle.parent;
    }
    return path;
  }
  lookup(name, kind, options) {
    const found = this.entries.get(name);
    if (found && kind !== found.kind) throw new DOMException('', 'TypeMismatchError');
    if (found) return found;
    if (!options.create) throw new DOMException('', 'NotFoundError');
    return this.add(name, kind === 'file' ? '' : undefined);
  }
  async getFileHandle(name, options) { return this.lookup(name, 'file', options); }
  async getDirectoryHandle(name, options) { return this.lookup(name, 'directory', options); }
}

class Document extends Entry {
  constructor(name, parent, text) {
    super(name, parent, 'file');
    this.bytes = Buffer.from(text);
    this.modified = 5;
    this.streams = 0;
  }
  async getFile() {
    return new File([this.bytes], this.name, {lastModified: this.modified});
  }
  async createWritable() {
    this.streams++;
    let staged;
    return {
      write: async data => {
        staged = Buffer.from(data);
        this.duringWrite?.();
      },
      close: async () => {
        this.bytes = staged;
        this.modified++;
        this.afterClose?.();
      },
      abort: async () => { this.aborted = true; }
    };
  }
}

function connect(root) {
  const workspace = new Workspace(root);
  return (tool, args, approve = () => assert.fail('unexpected approval'), guard = async () => {}) =>
    workspace.run('local_' + tool, args, {guard, approve});
}

test('单次磁盘读取无响应会退出忙碌状态，迟到结果不会覆盖新版本或重复写入',async t=>{
  t.mock.timers.enable({apis:['setTimeout']});
  const root=new Folder(),file=root.add('a.txt','new text'),run=connect(root);
  const get=file.getFile.bind(file);let release,started;
  const blocked=new Promise(resolve=>started=resolve);
  file.getFile=()=>new Promise(resolve=>{release=resolve;started();});
  const pending=assert.rejects(run('read',{path:'a.txt'}),{readTimeout:true});
  await blocked;t.mock.timers.tick(60000);await pending;
  file.getFile=get;
  const fresh=await run('read',{path:'a.txt'});
  release(new File(['old'],'a.txt'));
  await new Promise(resolve=>setImmediate(resolve));
  const result=await run('edit',{path:'a.txt',version:fresh.version,edits:[{old:'new',new:'saved'}]},()=>true);
  assert.equal(result.written,true);assert.equal(file.streams,1);assert.equal(file.bytes.toString(),'saved text');
});

test('目录枚举无响应不能被当作空目录，单独批准写入的等待不设读取超时',async t=>{
  t.mock.timers.enable({apis:['setTimeout']});
  const root=new Folder(),file=root.add('a.txt','old'),run=connect(root);
  for(const tool of ['overview','search','list']){
    let started;
    const blocked=new Promise(resolve=>started=resolve);
    root.values=async function*(){started();await new Promise(()=>{});};
    const pending=assert.rejects(run(tool,{path:'.',...(tool==='search'?{query:'old'}:{})}),{readTimeout:true});
    await blocked;t.mock.timers.tick(60000);await pending;
  }
  const fresh=await run('read',{path:'a.txt'});
  const saved=await run('edit',{path:'a.txt',version:fresh.version,edits:[{old:'old',new:'approved'}]},async()=>{
    t.mock.timers.tick(600000);assert.equal(file.streams,0);return true;
  });
  assert.ok(saved.written);assert.equal(file.streams,1);
});

test('cached reads verify identity and content even when size and modification time match',async()=>{
  const root=new Folder(),file=root.add('hello.txt','hello'),workspace=new Workspace(root);
  const options={guard:async()=>{},approve:()=>assert.fail('unexpected approval')};
  const first=await workspace.run('local_read',{path:'hello.txt'},options);
  const reused=await workspace.run('local_read',{path:'hello.txt'},{...options,cached:{...first,cached:true}});
  assert.equal(reused.cached,true);assert.equal(reused.version,first.version);
  file.bytes=Buffer.from('world');
  const changed=await workspace.run('local_read',{path:'hello.txt'},{...options,cached:{...first,cached:true}});
  assert.equal(changed.text,'world');assert.notEqual(changed.version,first.version);assert.equal(changed.cached,undefined);
  const batch=await workspace.run('local_read_many',{paths:['hello.txt']},options);
  root.add('hello.txt','other');
  const replaced=await workspace.run('local_read_many',{paths:['hello.txt']},{...options,cached:{...batch,cached:true}});
  assert.equal(replaced.files[0].text,'other');assert.equal(replaced.cached,undefined);
  root.permission='denied';
  await assert.rejects(workspace.run('local_read',{path:'hello.txt'},{...options,cached:first}),{fatal:true});
});

test('overview priority probes use the returned file name on case-insensitive filesystems',async()=>{
  const root=new Folder(),file=root.add('README.MD','guide'),lookup=root.getFileHandle.bind(root);
  root.getFileHandle=(name,options)=>name==='README.md'?file:lookup(name,options);
  const overview=await connect(root)('overview',{path:'.'});
  assert.deepEqual(overview.entries,[{path:'README.MD',kind:'file'}]);
  assert.deepEqual(overview.suggestedReads,['README.MD']);
});

test('bounded overview walks breadth-first locally, filters content and marks depth limits',async()=>{
  const root=new Folder();
  root.add('README.md','project guide');
  root.add('app.yml','password: demo');
  root.add('.git').add('history.js','hidden');
  root.add('node_modules').add('lib.js','dependency');
  const nested=root.add('src');nested.add('app.js','hello');nested.add('inner').add('deep.js','deep');
  const run=connect(root);
  const overview=await run('overview',{path:'.',depth:2});
  assert.deepEqual(overview.entries.map(x=>x.path),['README.md','src','src/app.js','src/inner']);
  assert.deepEqual(overview.suggestedReads,['README.md']);
  assert.equal(overview.limits.depth,true);assert.equal(overview.truncated,true);
  assert.ok(!JSON.stringify(overview).includes('password'));
  const deeper=await run('overview',{path:'src',depth:2});
  assert.equal(deeper.truncated,false);assert.ok(deeper.entries.some(x=>x.path==='src/inner/deep.js'));
});

test('overview cursors continue one bounded scan without duplicates and reject another scope',async()=>{
  const root=new Folder();for(let i=0;i<11;i++)root.add('file-'+i+'.md','text');
  root.add('other');const run=connect(root),all=[];let cursor,first;
  do {
    const page=await run('overview',{path:'.',limit:2,...(cursor?{cursor}:{})});
    all.push(...page.entries.map(x=>x.path));cursor=page.nextCursor;first??=cursor;
    assert.ok(Buffer.byteLength(JSON.stringify(page.entries))<=12*1024);
  }while(cursor);
  assert.equal(all.length,12);assert.equal(new Set(all).size,12);
  await assert.rejects(run('overview',{path:'.',cursor:first}),/游标/);
  const page=await run('overview',{path:'.',limit:1});
  await assert.rejects(run('overview',{path:'other',cursor:page.nextCursor}),/范围/);
});

test('filename query does not require model turns per subdirectory and raw scans are bounded',async()=>{
  const root=new Folder();for(let i=0;i<2001;i++)root.add('ignored-'+i+'.exe','skip');
  root.add('docs').add('target.md','target content');
  const run=connect(root);
  const first=await run('overview',{path:'.',query:'target'});
  assert.equal(first.scanned,2000);assert.equal(first.entries.length,0);assert.equal(first.limits.scan,true);assert.ok(first.nextCursor);
  const second=await run('overview',{path:'.',cursor:first.nextCursor});
  assert.deepEqual(second.entries.map(x=>x.path),['docs/target.md']);assert.equal(second.truncated,false);
});

test('按文件名查找不打开无关文件，命中文件仍经内容检查，目录结果含分隔符不超限',async()=>{
  const root=new Folder();let opened=0;
  for(let i=0;i<16;i++){
    const file=root.add('unrelated-'+i+'.txt','X'.repeat(700000));
    const get=file.getFile.bind(file);
    file.getFile=async()=>{opened++;return get();};
  }
  root.add('report-1.txt','password: demo');
  root.add('report-2.txt','safe');
  const run=connect(root);
  const query=await run('overview',{path:'.',query:'REPORT'});
  assert.equal(opened,0);assert.equal(query.truncated,false);
  assert.deepEqual(query.entries,[{path:'report-2.txt',kind:'file'}]);
  const longNames=new Folder();
  for(let i=0;i<120;i++)longNames.add('文'.repeat(60)+i+'.txt','x');
  const list=connect(longNames);let cursor;const names=[];
  do {
    const result=await list('overview',{path:'.',cursor});
    assert.ok(Buffer.byteLength(JSON.stringify(result.entries))<=12*1024);
    names.push(...result.entries.map(entry=>entry.path));cursor=result.nextCursor;
  }while(cursor);
  assert.equal(new Set(names).size,120);
});

test('海量不支持项或空目录不会使搜索无限扫描，列表可按原位置继续',async()=>{
  const root=new Folder();
  for(let i=0;i<5001;i++)root.add('ignored-'+i+'.exe','skip');
  root.add('visible.txt','hello');
  const run=connect(root);
  const first=await run('list',{path:'.'});
  assert.deepEqual(first.entries,[]);assert.equal(first.nextOffset,5000);
  const second=await run('list',{path:'.',offset:first.nextOffset});
  assert.deepEqual(second.entries,[{path:'visible.txt',kind:'file'}]);assert.equal(second.nextOffset,null);
  const search=await run('search',{path:'.',query:'hello'});
  assert.equal(search.truncated,true);assert.match(search.note,/5000/);
  const dirs=new Folder();
  for(let i=0;i<5001;i++)dirs.add('sub-'+i);
  assert.equal((await connect(dirs)('search',{path:'.',query:'hello'})).truncated,true);
});

test('root README is returned before pages of directories, without creating probe files',async()=>{
  const root=new Folder();for(let i=0;i<500;i++)root.add('dir-'+i);
  root.add('README.md','project guide');const count=root.entries.size;
  const first=await connect(root)('overview',{path:'.',limit:3});
  assert.equal(first.entries[0].path,'README.md');assert.ok(first.nextCursor);
  assert.equal(root.entries.size,count,'entry probes never create files');
});

test('overview page byte budget resumes inspected files and enforces cancellation and boundaries',async()=>{
  const root=new Folder();for(let i=0;i<10;i++)root.add('file-'+i+'.txt','x'.repeat(900000));
  const run=connect(root),first=await run('overview',{path:'.'});
  assert.ok(first.checkedBytes<=8*1024*1024);assert.equal(first.limits.bytes,true);assert.ok(first.nextCursor);
  const second=await run('overview',{path:'.',cursor:first.nextCursor});
  assert.equal(new Set([...first.entries,...second.entries].map(x=>x.path)).size,10);
  await assert.rejects(run('overview',{path:'.'},undefined,async()=>{throw Object.assign(Error('cancelled'),{fatal:true});}),{fatal:true});
  const foreign=new Folder('outside').add('outside.md','text'),other=new Folder();other.entries.set(foreign.name,foreign);
  await assert.rejects(connect(other)('overview',{path:'.'}),{fatal:true});
});

test('batch reads return exact versions and bounded pages, no writes or grant expansion',async()=>{
  const root=new Folder();root.add('README.md','project');root.add('app.js','line\n'.repeat(5000));root.add('extra.js','x'.repeat(30000));
  const run=connect(root),result=await run('read_many',{paths:['README.md','app.js','extra.js','missing.js']});
  assert.equal(result.files[0].text,'project');assert.ok(result.files[0].version);
  assert.equal(result.files[1].truncated,true);assert.equal(result.files[1].nextStartLine,result.files[1].endLine+1);
  assert.equal(result.files[2].deferred,true);assert.ok(result.files[3].error);
  assert.ok(Buffer.byteLength(JSON.stringify(result))<=24*1024);
  await assert.rejects(run('read_many',{paths:['README.md','README.md']}));
  const single=connect(root.entries.get('README.md'));
  const denied=await single('read_many',{paths:['README.md','app.js']});
  assert.equal(denied.files[0].text,'project');assert.ok(denied.files[1].error);
});

test('path, type, hidden, credential and dependency rules apply to every directory level', () => {
  for (const bad of [
    'a/../b.txt', '..', 'a/./b.txt', '/a.txt', 'dir//a.txt', 'C:\\file.txt', 'a:b.txt',
    'COM1.txt', 'x/.git/y.js', '.env', 'id_ed25519.txt', 'a/passwords.json', 'private.key',
    'node_modules/a.js', 'dist/out.js', '．env/a.txt', 'a／b.txt', 'a\u202e.js', 'image.jpg'
  ]) assert.throws(() => validatePath(bad), undefined, bad);
  assert.throws(() => validateSelection(new Folder('node_modules')));
  validatePath('src/界面.ts');
});

test('single-file grant cannot enumerate, search siblings, read siblings, or create', async () => {
  const root = new Folder();
  const file = root.add('readme.md', 'Hello\nWorld');
  root.add('sibling.txt', 'World');
  const run = connect(file);
  assert.equal((await run('read', {path: file.name, startLine: 2})).text, 'World');
  assert.equal((await run('search', {path: '.', query: 'World'})).matches.length, 1);
  await assert.rejects(run('list', {path: '.'}));
  await assert.rejects(run('read', {path: 'sibling.txt'}));
  await assert.rejects(run('search', {path: 'sibling.txt', query: 'World'}));
  await assert.rejects(run('create_file', {path: 'extra.txt', text: 'Hi'}));
  await assert.rejects(run('create_directory', {path: 'extra'}));
  file.permission = 'denied';
  await assert.rejects(run('read', {path: file.name}), {fatal: true});
});

test('list and search never reveal sensitive files, binary or oversized content', async () => {
  const root = new Folder();
  root.add('app.yml', 'welcome: hello\npassword: demo');
  root.add('settings.json', '{"apiKey":"fake","message":"hello"}');
  root.add('secret.md', 'hello');
  root.add('src').add('example.js', 'hello');
  root.add('node_modules').add('lib.js', 'hello');
  root.add('data.md', '\0hello');
  root.add('large.md', 'hello'.repeat(220000));
  root.add('lines.md', 'hello\r\nnext\n');
  root.add('binary.md', new Uint8Array([255,254]));
  const run = connect(root);
  const {entries} = await run('list', {path: '.'});
  assert.deepEqual(entries, [{path: 'src', kind: 'directory'}]);
  assert.deepEqual((await run('search', {path: '.', query: 'hello'})).matches, [
    {path: 'src/example.js', line: 1, text: 'hello'}
  ]);
  await assert.rejects(run('read', {path: 'app.yml', endLine: 1}), /凭据/);
  await assert.rejects(run('read', {path: 'large.md'}), /1 MiB/);
  await assert.rejects(run('create_file', {path: 'hello.json', text: '{"password":"fake"}'}), /凭据/);
});

test('directory boundary rejects entries that resolve outside the granted tree', async () => {
  const root = new Folder();
  const foreign = new Folder('other').add('external.js', 'external');
  root.entries.set(foreign.name, foreign);
  const run = connect(root);
  await assert.rejects(run('list', {path: '.'}), {fatal: true});
  await assert.rejects(run('read', {path: foreign.name}), {fatal: true});
  await assert.rejects(run('search', {path: '.', query: 'external'}), {fatal: true});
});

test('pagination, result, scan count, UTF-8 and byte budgets', async () => {
  const root = new Folder();
  for (let i = 0; i < 501; i++) root.add('file-' + i + '.txt', 'abc');
  const run = connect(root);
  const first = await run('list', {path: '.'});
  assert.equal(first.entries.length, 100);
  assert.equal(first.nextOffset, 100);
  const second = await run('list', {path: '.', offset: first.nextOffset});
  assert.equal(second.entries[0].path, 'file-100.txt');
  assert.equal((await run('search', {path: '.', query: 'abc'})).matches.length, 30);
  assert.equal((await run('search', {path: '.', query: 'xyz'})).scanned, 500);
  root.add('wide.txt', '中'.repeat(9000));
  const read = await run('read', {path: 'wide.txt'});
  assert.ok(read.truncated && read.partialLine && Buffer.byteLength(read.text) <= 16384);
  assert.ok(!read.text.includes('\ufffd'));
  const large = new Folder();
  for (let i = 0; i < 11; i++) large.add(i + '.txt', 'x'.repeat(1024 * 1024));
  const scan = await connect(large)('search', {path: '.', query: 'missing'});
  assert.equal(scan.bytes, 10 * 1024 * 1024);
  assert.equal(scan.truncated, true);
  const list=connect(large),page=await list('list',{path:'.'});
  assert.equal(page.entries.length,10);assert.equal(page.nextOffset,10);
  assert.deepEqual((await list('list',{path:'.',offset:page.nextOffset})).entries,[{path:'10.txt',kind:'file'}]);
});

async function prepare() {
  const root = new Folder();
  const path = 'src/greeting.js';
  const file = root.add('src').add('greeting.js', '\ufeff你好\r\nold\r\n');
  const run = connect(root);
  const {version} = await run('read', {path});
  const args = {path, version, edits: [{old: 'old', new: 'new'}]};
  return {root, file, run, args};
}

test('approval binds exact text, identity, latest version and original encoding', async () => {
  const {file, run, args} = await prepare();
  const initial = file.bytes;
  await assert.rejects(run('edit', {...args, version: 'wrong'}), /版本/);
  await assert.rejects(run('edit', {...args, edits: [{old: '\n', new: 'X'}]}), /唯一/);
  await assert.rejects(run('edit', {...args, edits: [...args.edits, {old: 'ld', new: 'x'}]}), /重叠/);
  assert.deepEqual(await run('edit', args, () => false), {rejected: true});
  assert.equal(file.streams, 0);
  const result = await run('edit', args, preview => {
    assert.deepEqual(preview, {tool: 'local_edit', path: args.path, before: '你好\nold\n', after: '你好\nnew\n'});
    assert.equal(file.bytes, initial);
    return true;
  });
  assert.ok(result.written);
  assert.equal(file.bytes.toString(), '\ufeff你好\r\nnew\r\n');
  await assert.rejects(run('edit', args, () => true), /版本/);
});

test('same-size, same-mtime changes and replaced handles invalidate approvals', async () => {
  const {run, args, file} = await prepare();
  await assert.rejects(run('edit', args, () => {
    file.bytes = Buffer.from('\ufeff你好\r\next\r\n');
    return true;
  }), /变化/);
  assert.equal(file.streams, 0);
  const next = await prepare();
  await assert.rejects(next.run('edit', next.args, () => {
    next.file.parent.add(next.file.name, next.file.bytes);
    return true;
  }), /身份/);
  assert.equal(next.file.streams, 0);
});

test('staged writes abort on conflict or session loss; ambiguous close is fatal', async () => {
  const {run, args, file} = await prepare();
  file.duringWrite = () => { file.bytes = Buffer.from('changed elsewhere'); };
  await assert.rejects(run('edit', args, () => true), /变化/);
  assert.ok(file.aborted);
  assert.equal(file.bytes.toString(), 'changed elsewhere');
  const cancelled = await prepare();
  let active = true;
  cancelled.file.duringWrite = () => { active = false; };
  await assert.rejects(cancelled.run('edit', cancelled.args, () => true, () => {
    if (!active) throw Error('stale');
  }), /stale/);
  assert.ok(cancelled.file.aborted);
  const ambiguous = await prepare();
  ambiguous.file.afterClose = () => { throw Error('Stream interrupted'); };
  await assert.rejects(ambiguous.run('edit', ambiguous.args, () => true), {fatal: true});
  const corrupt = await prepare();
  corrupt.file.afterClose = () => { corrupt.file.bytes = Buffer.from('unexpected'); };
  await assert.rejects(corrupt.run('edit', corrupt.args, () => true), {fatal: true});
});

test('file and directory creation require individual approval and existing parent, preserve collisions', async () => {
  const root = new Folder();
  const run = connect(root);
  const path = 'new/example.txt';
  const create = approve => run('create_file', {path, text: 'OK'}, approve);
  await assert.rejects(create(), /父目录/);
  assert.deepEqual(await run('create_directory', {path: 'new'}, () => false), {rejected: true});
  assert.equal(root.entries.size, 0);
  await run('create_directory', {path: 'new'}, () => true);
  await assert.rejects(run('create_directory', {path: 'new'}), /同名/);
  await create(preview => preview.after === 'OK');
  assert.equal((await run('read', {path})).text, 'OK');
  await assert.rejects(create(), /同名/);
  await assert.rejects(run('create_file', {path: 'new/race.txt', text: 'AI'}, () => {
    root.entries.get('new').add('race.txt', 'existing');
    return true;
  }), /同名/);
  assert.equal((await run('read', {path: 'new/race.txt'})).text, 'existing');
});
