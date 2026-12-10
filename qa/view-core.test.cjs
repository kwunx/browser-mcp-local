const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const {test} = require('node:test');
const {launch} = require('./launch.cjs');

const extension = path.resolve(__dirname, '../harness-local/extension');

test('渲染核心是无模块、无动态执行、无网络请求和 iframe 的普通脚本', () => {
  const source = fs.readFileSync(path.join(extension, 'view-core.js'), 'utf8');
  assert.doesNotMatch(source, /^\s*(?:import|export)\s/m);
  assert.doesNotMatch(source, /\b(?:eval|fetch)\s*\(|\bnew\s+Function\b/);
  assert.doesNotMatch(source, /createElement\s*\(\s*['"]iframe['"]/);
});

test('closed ShadowRoot 抽屉渲染、可信动作、授权提示和 HTTP 复制回退', async t => {
  const {context, close} = await launch(path.join(__dirname, 'runtime-sample'));
  t.after(close);
  const page = await context.newPage();
  await page.route('http://fixture.invalid/**', async route => {
    const name = new URL(route.request().url()).pathname;
    if (name.startsWith('/modules/')) {
      const file = name.slice('/modules/'.length);
      if (!['view.js', 'view-core.js', 'diagnostics.js'].includes(file)) return route.abort();
      return route.fulfill({contentType:'text/javascript',body:fs.readFileSync(path.join(extension,file),'utf8')});
    }
    if (name === '/extension/icon48.png') return route.fulfill({contentType:'image/png',body:fs.readFileSync(path.join(extension,'icon48.png'))});
    return route.fulfill({contentType:'text/html; charset=utf-8',body:'<meta charset="utf-8"><title>原网页标题</title><div id="workspace">原网页内容</div><div id="drawer"></div>'});
  });
  await page.goto('http://fixture.invalid/');
  await page.evaluate(() => {
    window.chrome = {runtime:{getManifest:()=>({version:'1.4.0'}),getURL:file=>'http://fixture.invalid/extension/'+file}};
  });
  await page.addScriptTag({path:path.join(extension,'view-core.js')});
  await page.addScriptTag({path:path.join(extension,'view-styles.js')});
  await page.evaluate(() => {
    const shadow = document.getElementById('drawer').attachShadow({mode:'closed'});
    const style = document.createElement('style');
    style.textContent = WorkspaceStyles;
    window.mount = document.createElement('main');
    mount.id = 'workspace';
    shadow.append(style,mount);
    window.calls = [];
    window.actionSet = Object.fromEntries(['pick','confirm','cancel','approve','reject','disconnect','chooseAgain',
      'showManual','manual','manualOnly','sendResult','resume','back','returnHarness','openOwner'].map(name =>
      [name,(...args)=>calls.push({name,args})]));
    window.options = {root:mount,requireTrusted:true,updateTitle:false,inlineLogo:true,services:{
      snapshot:()=>({schema:1,events:[]}),formatReport:report=>JSON.stringify(report),
      copyReport:async()=>{throw Error('Clipboard unavailable over HTTP');}
    }};
    window.draw = state => WorkspaceRenderer.render({site:'Fixture',...state},actionSet,options);
  });
  const click = async action => {
    const handle = await page.evaluateHandle(action => mount.querySelector('[data-action="'+action+'"]'),action);
    await handle.asElement().click();
    await handle.dispose();
  };

  await t.test('实际 mount 隔离原页面、样式变量生效且标题不变', async () => {
    await page.evaluate(() => draw({screen:'pick'}));
    assert.equal(await page.title(),'原网页标题');
    assert.equal(await page.locator('#workspace').innerText(),'原网页内容');
    assert.equal(await page.evaluate(() => document.getElementById('drawer').shadowRoot),null);
    assert.equal(await page.evaluate(() => mount.querySelectorAll('header img').length),0);
    assert.equal(await page.evaluate(() => mount.querySelector('header svg').style.width),'36px');
    assert.deepEqual(await page.evaluate(() => [getComputedStyle(mount).fontSize,getComputedStyle(mount).getPropertyValue('--blue').trim()]),['14px','#2055b8']);
  });

  await t.test('脚本 click 不能授权或审批，真实点击仍可操作', async () => {
    await page.evaluate(() => {
      for (const button of mount.querySelectorAll('button')) button.click();
    });
    assert.deepEqual(await page.evaluate(() => calls),[]);
    await click('pick-file');
    assert.deepEqual(await page.evaluate(() => calls),[{name:'pick',args:['file']}]);
    await page.evaluate(() => draw({screen:'confirm',kind:'directory',name:'fixture'}));
    await page.evaluate(() => mount.querySelector('[data-action="confirm"]').click());
    assert.equal(await page.evaluate(() => calls.length),1);
    await click('confirm');
    await page.evaluate(() => draw({screen:'approval',name:'fixture',approvalInOwner:true,
      proposal:{tool:'local_edit',path:'sample.js',before:'old\n',after:'new\n'}}));
    assert.equal(await page.evaluate(() => mount.querySelector('[data-action="approve"]').textContent),'到授权页批准写入');
    assert.match(await page.evaluate(() => mount.textContent),/首次写入权限需要在授权页确认/);
    await page.evaluate(() => {
      mount.querySelector('[data-action="approve"]').click();
      mount.querySelector('[data-action="reject"]').click();
    });
    assert.equal(await page.evaluate(() => calls.length),2);
    await click('approve');
    assert.equal(await page.evaluate(() => calls.at(-1).name),'approve');
  });

  await t.test('HTTP 上复制诊断失败时选中本抽屉的完整报告', async () => {
    assert.equal(await page.evaluate(() => isSecureContext),false);
    await page.evaluate(() => { mount.querySelector('.support').open = true; });
    await click('copy-diagnostics');
    await page.waitForFunction(() => mount.querySelector('[data-action="copy-diagnostics"]').textContent.includes('Ctrl+C'));
    assert.deepEqual(await page.evaluate(() => {
      const report=mount.querySelector('#diagnostic-report');
      return [report.value,report.selectionStart,report.selectionEnd];
    }),['{"schema":1,"events":[]}',0,'{"schema":1,"events":[]}'.length]);
  });

  await t.test('另一个非可信保护渲染实例不改变已有抽屉的动作保护', async () => {
    await page.evaluate(() => {
      draw({screen:'pick'});
      WorkspaceRenderer.render({screen:'pick',site:'Owner'},actionSet,{inlineLogo:true});
      document.querySelector('[data-action="pick-directory"]').click();
      mount.querySelector('[data-action="pick-directory"]').click();
    });
    assert.equal(await page.evaluate(() => calls.filter(call=>call.name==='pick').length),2);
    assert.equal(await page.title(),'访问本地文件 · 本地工作区');
  });

  await t.test('旧 ES module 包装保留默认诊断服务、按钮行为和扩展图标 URL', async () => {
    await page.evaluate(async () => {
      const {render}=await import('/modules/view.js');
      render({screen:'pick',site:'Owner'},actionSet);
    });
    assert.equal(await page.locator('#workspace header img').getAttribute('src'),'http://fixture.invalid/extension/icon48.png');
    const report=JSON.parse(await page.locator('#workspace #diagnostic-report').inputValue());
    assert.equal(report.schema,1);
    assert.equal(report.extensionVersion,'1.4.0');
    await page.evaluate(() => document.querySelector('[data-action="pick-file"]').click());
    assert.equal(await page.evaluate(() => calls.at(-1).name),'pick');
    assert.deepEqual(await page.evaluate(() => calls.at(-1).args),['file']);
  });
});
