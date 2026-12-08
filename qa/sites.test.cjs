const test=require('node:test');
const assert=require('node:assert/strict');
const fs=require('node:fs');
const vm=require('node:vm');
const manifest=JSON.parse(fs.readFileSync('harness-local/extension/manifest.json'));
const context=vm.createContext({URL,chrome:{runtime:{getManifest:()=>manifest}}});
vm.runInContext(fs.readFileSync('harness-local/extension/sites.js','utf8'),context);
const sites=context.WorkspaceSite;

test('仅允许既定内网工作台及两个明确的官方 ChatGPT HTTPS 域名',()=>{
  for(const url of [
    'http://150.68.17.20/auth/cloud/dsh',
    'http://150.68.17.20/auth/cloud/dsh/?x=1#chat',
    'http://150.68.17.20/auth/cloud/dsh/session/one',
    'https://chatgpt.com/',
    'https://chatgpt.com/c/example',
    'https://chatgpt.com/g/g-one/c/example',
    'https://chat.openai.com/c/example'
  ]) assert.equal(sites.allowed(url),true,url);
  for(const url of [
    'http://150.68.17.20/auth/cloud/dsh-other',
    'http://150.68.17.20/other',
    'https://150.68.17.20/auth/cloud/dsh/',
    'http://chatgpt.com/',
    'https://chatgpt.com.evil.test/',
    'https://evil.test/?url=https://chatgpt.com/',
    'https://chatgpt.com@evil.test/',
    'https://chatgpt.com:1234/',
    'file:///tmp/project',
    'not-a-url'
  ]) assert.equal(sites.allowed(url),false,url);
  assert.equal(sites.label('https://chatgpt.com/'),'ChatGPT');
  assert.equal(sites.label('https://chat.openai.com/'),'ChatGPT');
  assert.equal(sites.label('http://150.68.17.20/auth/cloud/dsh/'),'Harness');
});
