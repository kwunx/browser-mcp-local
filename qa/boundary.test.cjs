const {test} = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const os = require('node:os');
const {launch} = require('./launch.cjs');

test('Chrome 真实磁盘句柄 · 目录内文件可读，外部链接不可读或搜索', async t => {
  const temp = fs.mkdtempSync(path.join(os.tmpdir(), 'harness-boundary-'));
  const project = path.join(temp, 'sample');
  const outside = path.join(temp, 'external');
  fs.mkdirSync(project);
  fs.mkdirSync(outside);
  fs.writeFileSync(path.join(project, 'inside.txt'), 'inside');
  fs.writeFileSync(path.join(outside, 'marker.txt'), 'outside');
  fs.symlinkSync(outside, path.join(project, 'linked'), process.platform === 'win32' ? 'junction' : 'dir');
  if (process.platform !== 'win32') {
    fs.symlinkSync(path.join(outside, 'marker.txt'), path.join(project, 'link.txt'));
  }
  const {context,id,close} = await launch(path.resolve(__dirname, '../harness-local/extension'));
  t.after(close);
  const page = await context.newPage();
  // A passive same-origin document receives an actual OS handle via CDP drag/drop.
  await page.goto('chrome-extension://' + id + '/LICENSE-claudeFS.txt');
  await page.evaluate(() => {
    for (const type of ['dragenter','dragover','drop']) {
      addEventListener(type, e => {
        e.preventDefault();
        if (e.type === 'drop') window.handle = e.dataTransfer.items[0].getAsFileSystemHandle();
      });
    }
  });
  const cdp = await context.newCDPSession(page);
  for (const type of ['dragEnter', 'dragOver', 'drop']) {
    await cdp.send('Input.dispatchDragEvent', {
      type, x:50, y:50, data:{items:[],files:[project],dragOperationsMask:1}
    });
  }
  const results = await page.evaluate(async () => {
    const {Workspace} = await import('./workspace.js');
    const root = await window.handle;
    const workspace = new Workspace(root);
    const run = (tool, args) => workspace.run(tool,args,{guard:async () => {}});
    const inside = await run('local_read',{path:'inside.txt'});
    const blocked = [];
    for (const file of ['link.txt','linked/marker.txt']) {
      try { await run('local_read',{path:file}); }
      catch { blocked.push(file); }
    }
    const list = await run('local_list',{path:'.'});
    const search = await run('local_search',{path:'.',query:'outside'});
    return {inside:inside.text, blocked, entries:list.entries, matches:search.matches};
  });
  assert.equal(results.inside, 'inside');
  assert.deepEqual(results.blocked, ['link.txt','linked/marker.txt']);
  assert.deepEqual(results.entries, [{path:'inside.txt',kind:'file'}]);
  assert.deepEqual(results.matches, []);
});
