const assert = require('node:assert/strict');
const path = require('node:path');
const {test} = require('node:test');
const {launch} = require('./launch.cjs');
const {decorateInlineURL} = require('./chatgpt-autolink.cjs');

const sample = JSON.stringify({version:1,result:{text:('示例内容 😀  a\n').repeat(1700)}});

// The current ChatGPT composer turns a large input event into a pasted-text
// attachment. Reproduce that observed boundary using native browser edits,
// without bundling private page code or contacting the real service.
async function fixture(page) {
  await page.goto('https://chatgpt.com/c/long-input-test');
  await page.addScriptTag({path:path.resolve(__dirname, '../harness-local/extension/adapter.js')});
  await page.addScriptTag({content:'window.decorateInlineURL = ' + decorateInlineURL.toString()});
  await page.evaluate(() => {
    window.sent = [];
    window.promotions = 0;
    window.inputCount = 0;
    window.onTestInput = () => {};
    const input = document.querySelector('[contenteditable]');
    window.addAttachment = () => {
      const attachment = document.createElement('button');
      attachment.type = 'button';
      attachment.setAttribute('aria-label', '移除粘贴的文本附件');
      input.before(attachment);
    };
    input.addEventListener('input', event => {
      inputCount++;
      if (event.data?.length > 5000) {
        promotions++;
        addAttachment();
        input.innerHTML = '<p><br class="ProseMirror-trailingBreak"></p>';
      }
      onTestInput();
    });
    document.querySelector('[data-send]').onclick = () => {
      const text = HarnessAdapter.read();
      sent.push(text);
      const message = document.createElement('div');
      message.dataset.messageAuthorRole = 'user';
      message.textContent = text;
      document.querySelector('main').append(message);
    };
  });
}

test('ChatGPT 长结果保持普通正文，附件与中途改稿继续拦截', async t => {
  const {context, close} = await launch(path.join(__dirname, 'runtime-sample'));
  t.after(close);
  await context.route('https://chatgpt.com/**', route => route.fulfill({contentType:'text/html',body:`
    <main></main><form><div data-composer-input><div class="ProseMirror" data-composer-markdown
    contenteditable="true" role="textbox"><p><br class="ProseMirror-trailingBreak"></p></div></div>
    <button type="button" data-send>发送</button></form>`}));
  const page = await context.newPage();

  await t.test('一次大段 insertText 可复现附件转换，分段填入后完整回传且仅点击发送一次', async () => {
    await fixture(page);
    await page.evaluate(text => {
      const input = HarnessAdapter.composer();
      input.focus();
      getSelection().selectAllChildren(input);
      document.execCommand('insertText', false, text);
    }, sample);
    assert.equal(await page.evaluate(() => promotions), 1, 'old insertion must reproduce the attachment conversion');
    assert.equal(await page.evaluate(() => HarnessAdapter.read()), '');

    await fixture(page);
    await page.evaluate(text => HarnessAdapter.send(text, '', () => true), sample);
    assert.deepEqual(await page.evaluate(() => sent), [sample]);
    assert.equal(await page.evaluate(() => promotions), 0);
    assert.equal(await page.getByRole('button', {name:'移除粘贴的文本附件'}).count(), 0);
    assert.equal(await page.evaluate(() => HarnessAdapter.diagnosticTrace().at(-1).category), 'ack-confirmed');
  });

  await t.test('短 JSON 中的网址图标有两层不可编辑元素，仍按原文发送一次', async () => {
    await fixture(page);
    const text=JSON.stringify({version:1,result:{text:'参见 [说明](https://example.invalid/docs)。'}});
    await page.evaluate(() => { onTestInput = () => decorateInlineURL(HarnessAdapter.composer()); });
    await page.evaluate(text => HarnessAdapter.send(text, '', () => true), text);
    assert.equal(await page.locator('[contenteditable="false"]').count(), 2, 'fixture reproduces both noneditable globe spans');
    assert.deepEqual(await page.evaluate(() => sent), [text]);
    assert.deepEqual(await page.evaluate(() => HarnessAdapter.diagnosticTrace().at(-1).guards),
      {composing:false,readonly:false,attachments:0});
  });

  await t.test('分段填入的长结果在中途出现网址图标后仍完整回传', async () => {
    await fixture(page);
    const text=JSON.stringify({version:1,result:{text:'示例 '.repeat(1300)+'https://example.invalid/docs '+'后续内容 '.repeat(1600)}});
    await page.evaluate(() => { onTestInput = () => decorateInlineURL(HarnessAdapter.composer()); });
    await page.evaluate(text => HarnessAdapter.send(text, '', () => true), text);
    assert.deepEqual(await page.evaluate(() => sent), [text]);
    assert.equal(await page.evaluate(() => promotions), 0);
    assert.equal(await page.locator('[data-inline-url-icon]').count(), 1);
  });

  for (const kind of ['image-in-link','image-in-icon','unknown-widget','icon-with-text','lexical-widget','interactive-icon']) {
    await t.test('保留真实附件及其他嵌入内容的拦截 · '+kind, async () => {
      await fixture(page);
      const text='https://example.invalid/docs';
      await page.locator('[contenteditable=true]').fill(text);
      await page.evaluate(kind => {
        const input=HarnessAdapter.composer();
        const link=decorateInlineURL(input), icon=link.querySelector('[data-inline-url-icon]');
        if(kind==='image-in-link'||kind==='image-in-icon') {
          const image=document.createElement('img');
          (kind==='image-in-link'?link:icon).append(image);
        } else if(kind==='unknown-widget') {
          const widget=document.createElement('span');widget.contentEditable='false';link.append(widget);
        } else if(kind==='icon-with-text') icon.append(document.createTextNode('unrecognized content'));
        else if(kind==='lexical-widget') icon.querySelector('span').setAttribute('data-lexical-decorator','true');
        else icon.setAttribute('role','button');
      },kind);
      await assert.rejects(page.evaluate(() => HarnessAdapter.send(HarnessAdapter.read(), HarnessAdapter.read(), () => true)), /附件或无法识别的嵌入内容/);
      assert.deepEqual(await page.evaluate(() => sent), []);
      assert.ok(await page.locator('[contenteditable="false"]').count()>=2, 'blocked content is preserved');
    });
  }

  await t.test('同名图标在非 ChatGPT 页面不获得例外', async () => {
    await fixture(page);
    await page.route('https://fixture.invalid/**',route=>route.fulfill({contentType:'text/html',body:
      '<main></main><form><div data-composer-input class="ProseMirror" contenteditable="true">https://example.invalid/docs</div><button data-send type="button">发送</button></form>'}));
    await page.goto('https://fixture.invalid/');
    await page.addScriptTag({path:path.resolve(__dirname, '../harness-local/extension/adapter.js')});
    await page.addScriptTag({content:'('+decorateInlineURL.toString()+')(document.querySelector("[contenteditable]"))'});
    await assert.rejects(page.evaluate(() => HarnessAdapter.send(HarnessAdapter.read(), HarnessAdapter.read(), () => true)), /附件或无法识别/);
  });

  await t.test('预先存在的正文外附件不被发送或移除，诊断区分附件原因', async () => {
    await fixture(page);
    await page.evaluate(() => addAttachment());
    await assert.rejects(page.evaluate(text => HarnessAdapter.send(text, '', () => true), sample), /附件/);
    assert.deepEqual(await page.evaluate(() => sent), []);
    assert.equal(await page.getByRole('button', {name:'移除粘贴的文本附件'}).count(), 1);
    const last = await page.evaluate(() => HarnessAdapter.diagnosticTrace().at(-1));
    assert.equal(last.category, 'attachment');
    assert.deepEqual(last.guards, {composing:false,readonly:false,attachments:1});
  });

  await t.test('分段间用户改稿时保留用户文字，不继续追加或发送', async () => {
    await fixture(page);
    await page.evaluate(() => {
      onTestInput = () => {
        if (inputCount === 1) setTimeout(() => { HarnessAdapter.composer().textContent = '用户的新草稿'; }, 0);
      };
    });
    await assert.rejects(page.evaluate(text => HarnessAdapter.send(text, '', () => true), sample), /输入框内容/);
    assert.equal(await page.evaluate(() => HarnessAdapter.read()), '用户的新草稿');
    assert.deepEqual(await page.evaluate(() => sent), []);
  });

  await t.test('分段间添加附件时保留附件和当前草稿，不执行回滚删除', async () => {
    await fixture(page);
    await page.evaluate(() => {
      onTestInput = () => { if (inputCount === 1) setTimeout(addAttachment, 0); };
    });
    await assert.rejects(page.evaluate(text => HarnessAdapter.send(text, '', () => true), sample), /附件/);
    assert.equal(await page.getByRole('button', {name:'移除粘贴的文本附件'}).count(), 1);
    assert.ok(sample.startsWith(await page.evaluate(() => HarnessAdapter.read())));
    assert.notEqual(await page.evaluate(() => HarnessAdapter.read()), '');
    assert.deepEqual(await page.evaluate(() => sent), []);
  });

  await t.test('分段间会话失效时停止，不自动发送或重试', async () => {
    await fixture(page);
    await page.evaluate(() => {
      window.valid = true;
      onTestInput = () => { if (inputCount === 1) setTimeout(() => { valid = false; }, 0); };
    });
    await assert.rejects(page.evaluate(text => HarnessAdapter.send(text, '', () => valid), sample), /会话或编辑器/);
    assert.deepEqual(await page.evaluate(() => sent), []);
    assert.equal(await page.evaluate(() => inputCount), 1);
  });
});
