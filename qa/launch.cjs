const fs = require('node:fs');
const path = require('node:path');
const os = require('node:os');
const runtime = path.join(os.homedir(), '.cache/codex-runtimes/codex-primary-runtime/dependencies/node');
const { chromium } = require(require.resolve('playwright', { paths: [__dirname, runtime] }));
async function launch(folder) {
  const extension = fs.realpathSync(path.resolve(folder));
  const profile = fs.mkdtempSync(path.join(os.tmpdir(), 'harness-profile-'));
  // Older Chrome for Testing releases predate the Extensions.loadUnpacked CDP command.
  const executablePath = process.env.HARNESS_CHROME_PATH;
  const browser = executablePath ? {executablePath} : {channel:'chrome'};
  const version = executablePath ? require('node:child_process').execFileSync(executablePath, ['--version'], {encoding:'utf8', timeout:5000}) : '';
  const major = Number(version.match(/(?:Chromium|Chrome(?: for Testing)?)\s+(\d+)/)?.[1]);
  const headless = major && major <= 108 ? '--headless=chrome' : '--headless=new';
  const loadArgs = executablePath ? [...(process.env.HARNESS_HEADED === '1' ? [] : [headless]), '--load-extension=' + extension, '--disable-extensions-except=' + extension] : [];
  const context = await chromium.launchPersistentContext(profile, {
    ...browser, headless:process.env.HARNESS_HEADED !== '1', ignoreDefaultArgs:['--disable-extensions'],
    args:[...loadArgs,'--proxy-server=http://127.0.0.1:1','--enable-unsafe-extension-debugging','--disable-background-networking','--disable-sync','--no-first-run','--no-default-browser-check','--disable-component-update','--host-resolver-rules=MAP * ~NOTFOUND, EXCLUDE localhost'],
  });
  try {
    // Tests can add their own context.route() handlers after launch to serve local fixtures.
    await context.route(/^https?:\/\//i, route=>route.abort('blockedbyclient'));
    if (executablePath) {
      const worker = context.serviceWorkers()[0] || await context.waitForEvent('serviceworker', {timeout:10000});
      return { context, id:new URL(worker.url()).hostname, close:()=>context.close() };
    }
    const cdp = await context.browser().newBrowserCDPSession();
    const { id } = await cdp.send('Extensions.loadUnpacked',{path:extension});
    await cdp.detach();
    return { context, id, close:()=>context.close() };
  } catch (e) {
    await context.close();
    throw e;
  }
}
module.exports={ launch };
if (require.main === module) (async()=>{
  const {context,id,close}=await launch(path.join(__dirname,'runtime-sample'));
  try {
    const p=await context.newPage();
    await p.goto('chrome-extension://'+id+'/demo.html');
    const check=await p.evaluate(()=>({id:chrome.runtime.id, text:document.body.innerText, fileAPI:typeof showDirectoryPicker,secureContext:isSecureContext}));
    check.opfs = await p.evaluate(async()=> (await navigator.storage.getDirectory()).kind);
    console.log(check);
    require('node:assert/strict').equal(check.id,id);
  } finally {await close()}
})().catch(e=>{console.error(e);process.exitCode=1});
