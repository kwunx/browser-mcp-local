const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');
const {test} = require('node:test');
const {buildSource, run} = require('./build-ui-styles.cjs');

const directory = path.resolve(__dirname, '../harness-local/extension');
const target = path.join(directory, 'view-styles.js');

test('抽屉样式与唯一人工源 popup.css 保持同步，检查模式不写文件', () => {
  const css = fs.readFileSync(path.join(directory, 'popup.css'), 'utf8');
  const actual = fs.readFileSync(target, 'utf8');
  const stat = fs.statSync(target);
  assert.equal(actual, buildSource(css));
  assert.match(run([]), /matches/);
  assert.equal(fs.readFileSync(target, 'utf8'), actual);
  assert.equal(fs.statSync(target).mtimeMs, stat.mtimeMs);
  assert.throws(() => run(['--output=other.js']), /Only --write/);
  assert.equal(fs.statSync(target).mtimeMs, stat.mtimeMs);
});

test('生成结果可直接作为普通脚本使用，仅将根选择器适配为 ShadowRoot host', () => {
  const css = fs.readFileSync(path.join(directory, 'popup.css'), 'utf8');
  const context = vm.createContext({});
  vm.runInContext(fs.readFileSync(target, 'utf8'), context);
  assert.equal(context.WorkspaceStyles, css.replace(/:root\b/g, ':host'));
  assert.match(context.WorkspaceStyles, /:host\s*\{/);
  assert.doesNotMatch(context.WorkspaceStyles, /:root\b/);
  assert.notEqual(buildSource(css + '\n/* source changed */\n'), fs.readFileSync(target, 'utf8'));
});
