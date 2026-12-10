const assert = require('node:assert/strict');
const path = require('node:path');
const {test} = require('node:test');
const {launch} = require('./launch.cjs');

const adapterPath = path.resolve(__dirname, '../harness-local/extension/adapter.js');
const lexicalPath = path.join(__dirname, 'vendor/lexical-fixture-0.49.0.min.js');

async function fixture(page, lexical = false) {
  await page.setContent(`<main data-conversation-id="private-session-never-export"></main>
    <form><div data-composer-input contenteditable="true"
      style="white-space:normal!important;color:rgb(1,2,3)"><p>原草稿</p></div>
      <button type="button" data-send>发送</button></form>`);
  await page.addScriptTag({path: adapterPath});
  if (lexical) await page.addScriptTag({path: lexicalPath});
  await page.evaluate(lexical => {
    window.sent = [];
    window.clicks = 0;
    const input = document.querySelector('[contenteditable]');
    if (lexical) {
      window.editorFixture = LexicalFixture.create(input);
      editorFixture.reset('原草稿');
    }
    document.querySelector('button').onclick = () => {
      window.clicks++;
      const text = lexical ? editorFixture.text() : HarnessAdapter.read();
      sent.push(text);
      const message = document.createElement('div');
      message.dataset.messageAuthorRole = 'user';
      message.textContent = text;
      document.querySelector('main').append(message);
    };
  }, lexical);
}

test('原生富文本字符保真、阶段诊断与草稿保护', async t => {
  const {context, close} = await launch(path.join(__dirname, 'runtime-sample'));
  t.after(close);
  const page = await context.newPage();

  await t.test('真实 insertText 的 NBSP 改写可复现；适配器保持空白并恢复单项样式', async () => {
    await fixture(page);
    const text = '  a  \n b \n\n\t缩进\u00a0保留\u200b';
    const native = await page.evaluate(text => {
      const input = HarnessAdapter.composer();
      input.focus();
      getSelection().selectAllChildren(input);
      document.execCommand('insertText', false, text);
      const actual = HarnessAdapter.read();
      input.textContent = '原草稿';
      return actual;
    }, text);
    assert.notEqual(native, text, 'Chromium normal whitespace must reproduce the old failure');
    assert.ok(native.includes('\u00a0'));
    await page.evaluate(text => HarnessAdapter.send(text, '原草稿', () => true), text);
    assert.deepEqual(await page.evaluate(() => sent), [text]);
    assert.deepEqual(await page.locator('[contenteditable]').evaluate(e => [
      e.style.getPropertyValue('white-space'), e.style.getPropertyPriority('white-space'), e.style.color,
    ]), ['normal', 'important', 'rgb(1, 2, 3)']);
    const trace = await page.evaluate(() => HarnessAdapter.diagnosticTrace());
    assert.deepEqual([...new Set(trace.map(e => e.stage))], ['prefill', 'focus', 'after-fill', 'wait-send', 'ack']);
    assert.equal(trace.at(-1).category, 'ack-confirmed');
    assert.deepEqual(await page.evaluate(() => HarnessAdapter.diagnostics()), {editor:true, sendButton:true, session:true});
  });

  await t.test('严格核对空格、NBSP、零宽和换行，不覆盖预填之前的新草稿', async () => {
    await fixture(page);
    for (const [expected, actual, category] of [
      ['a b', 'a  b', 'whitespace'], ['a b', 'a\u00a0b', 'nbsp'],
      ['ab', 'a\u200bb', 'zero-width'], ['a\nb', 'a\n\nb', 'line-breaks'],
    ]) {
      await page.locator('[contenteditable]').evaluate((e, value) => { e.textContent = value; }, actual);
      await assert.rejects(page.evaluate(expected => HarnessAdapter.send('替换', expected, () => true), expected), /输入框内容/);
      assert.equal(await page.evaluate(() => HarnessAdapter.read()), actual);
      const entry = await page.evaluate(() => HarnessAdapter.diagnosticTrace().at(-1));
      assert.equal(entry.stage, 'prefill');
      assert.equal(entry.category, category);
      assert.equal(entry.status, 'failed');
    }
    assert.equal(await page.evaluate(() => clicks), 0);
  });

  for (const phase of ['focus', 'after-fill', 'wait-send']) await t.test(`${phase} 中的新草稿不会被覆盖或发送`, async () => {
    await fixture(page);
    await page.evaluate(phase => {
      const input = HarnessAdapter.composer();
      const change = () => { input.textContent = '用户更新的草稿'; };
      if (phase === 'focus') input.addEventListener('focus', change, {once:true});
      else input.addEventListener('input', () => setTimeout(change, phase === 'after-fill' ? 0 : 130), {once:true});
      if (phase === 'wait-send') document.querySelector('button').disabled = true;
    }, phase);
    await assert.rejects(page.evaluate(() => HarnessAdapter.send('自动填入', '原草稿', () => true)), /输入框内容/);
    assert.equal(await page.evaluate(() => HarnessAdapter.read()), '用户更新的草稿');
    assert.equal(await page.evaluate(() => clicks), 0);
    assert.equal(await page.evaluate(() => HarnessAdapter.diagnosticTrace().at(-1).stage), phase);
  });

  await t.test('编辑器被替换时保留替换节点的草稿并分类', async () => {
    await fixture(page);
    await page.evaluate(() => {
      const input = HarnessAdapter.composer();
      input.addEventListener('input', () => setTimeout(() => {
        const next = input.cloneNode(false);
        next.textContent = '替换节点的新草稿';
        input.replaceWith(next);
      }, 0), {once:true});
    });
    await assert.rejects(page.evaluate(() => HarnessAdapter.send('自动填入', '原草稿', () => true)), /会话或编辑器状态/);
    assert.equal(await page.evaluate(() => HarnessAdapter.read()), '替换节点的新草稿');
    assert.equal(await page.evaluate(() => clicks), 0);
    assert.equal(await page.evaluate(() => HarnessAdapter.diagnosticTrace().at(-1).category), 'editor-replaced');
  });

  await t.test('诊断只包含固定枚举、计数和标签；返回副本不可改写内部记录', async () => {
    await fixture(page);
    await page.locator('[contenteditable]').evaluate(e => {
      e.innerHTML = '<p title="private-attribute"><span>private-body-正文</span><private-custom-tag></private-custom-tag></p>';
    });
    await assert.rejects(page.evaluate(() => HarnessAdapter.send('private-new-prompt', 'private-old-draft', () => true)), /输入框内容/);
    const trace = await page.evaluate(() => HarnessAdapter.diagnosticTrace());
    const serialized = JSON.stringify(trace);
    for (const secret of ['private', '正文', 'about:', 'http', 'session', 'taskId']) assert.ok(!serialized.includes(secret), secret);
    assert.equal(trace.at(-1).shape.children[0].children[1].tag, 'OTHER');
    await page.evaluate(() => { HarnessAdapter.diagnosticTrace()[0].category = 'private-injected'; });
    assert.ok(!JSON.stringify(await page.evaluate(() => HarnessAdapter.diagnosticTrace())).includes('private-injected'));
  });

  await t.test('发送点击后的确认超时只点击一次且不回滚后来的草稿', async () => {
    await fixture(page);
    await page.evaluate(() => {
      document.querySelector('button').onclick = () => {
        clicks++;
        HarnessAdapter.composer().textContent = '发送之后的新草稿';
      };
    });
    await assert.rejects(page.evaluate(() => HarnessAdapter.send('待确认消息', '原草稿', () => true)), /无法确认消息是否送达/);
    assert.equal(await page.evaluate(() => clicks), 1);
    assert.equal(await page.evaluate(() => HarnessAdapter.read()), '发送之后的新草稿');
    const last = await page.evaluate(() => HarnessAdapter.diagnosticTrace().at(-1));
    assert.equal(last.stage, 'ack');
    assert.equal(last.category, 'ack-unconfirmed');
  });
});

test('真实 Lexical 0.49.0 多行填入与模型回读', async t => {
  const {context, close} = await launch(path.join(__dirname, 'runtime-sample'));
  t.after(close);
  const page = await context.newPage();

  await t.test('旧式多行 insertText 失败可以在真实模型中复现', async () => {
    await fixture(page, true);
    await page.waitForTimeout(40);
    const text = '第一行\n第二行';
    const actual = await page.evaluate(async text => {
      const input = HarnessAdapter.composer();
      input.focus();
      getSelection().selectAllChildren(input);
      document.execCommand('insertText', false, text);
      await new Promise(resolve => setTimeout(resolve, 80));
      return {dom: HarnessAdapter.read(), model: editorFixture.text()};
    }, text);
    assert.notEqual(actual.model, text);
    assert.notEqual(actual.dom, text);
  });

  await t.test('受控填入替换现有草稿并保留空行、缩进、尾换行与特殊空白', async () => {
    for (const text of ['第一行\n第二行', 'a\n\nb\n', '\n', '\n\n', '\n\na', 'a\r\nb', '  a  \n b\t c\u00a0\u200b\r']) {
      await fixture(page, true);
      await page.waitForTimeout(40);
      await page.evaluate(text => HarnessAdapter.send(text, '原草稿', () => true), text);
      assert.deepEqual(await page.evaluate(() => sent), [text]);
      assert.equal(await page.evaluate(() => editorFixture.text()), text);
      assert.equal(await page.evaluate(() => HarnessAdapter.read()), text);
    }
  });

  await t.test('模型保留旧 selection 时仍从当前 DOM 全选范围替换而不追加', async () => {
    await fixture(page, true);
    // reset selects the model end; send selects the DOM range and immediately
    // dispatches beforeinput without waiting for a selectionchange event.
    await page.evaluate(() => HarnessAdapter.send('新首行\n新尾行\n', '原草稿', () => true));
    assert.deepEqual(await page.evaluate(() => sent), ['新首行\n新尾行\n']);
  });

  await t.test('已接管但未执行的 beforeinput 不再执行 execCommand', async () => {
    await fixture(page, true);
    await page.evaluate(() => {
      const input = HarnessAdapter.composer();
      input.addEventListener('beforeinput', event => {
        event.preventDefault();
        event.stopImmediatePropagation();
      }, {capture:true});
    });
    await assert.rejects(page.evaluate(() => HarnessAdapter.send('不能偷偷重试', '原草稿', () => true)), /输入框内容/);
    assert.equal(await page.evaluate(() => editorFixture.text()), '原草稿');
    assert.equal(await page.evaluate(() => HarnessAdapter.read()), '原草稿');
    assert.equal(await page.evaluate(() => clicks), 0);
  });

  await t.test('受控事件之后产生的新用户草稿会暂停，不再覆盖', async () => {
    await fixture(page, true);
    await page.evaluate(() => {
      HarnessAdapter.composer().addEventListener('beforeinput', () => {
        setTimeout(() => editorFixture.reset('用户后写的草稿'), 0);
      }, {once:true});
    });
    await assert.rejects(page.evaluate(() => HarnessAdapter.send('自动文本\n下一行', '原草稿', () => true)), /输入框内容/);
    assert.equal(await page.evaluate(() => editorFixture.text()), '用户后写的草稿');
    assert.equal(await page.evaluate(() => HarnessAdapter.read()), '用户后写的草稿');
    assert.equal(await page.evaluate(() => clicks), 0);
  });

  await t.test('只忽略有明确标记的 Lexical 光标占位 BR，正常 BR 保留', async () => {
    await fixture(page);
    await page.locator('[contenteditable]').evaluate(e => {
      e.innerHTML = '<p>a<br><br data-lexical-managed-linebreak="true"></p><p>b<br>c</p>';
    });
    assert.equal(await page.evaluate(() => HarnessAdapter.read()), 'a\n\nb\nc');
  });
});
