// In-memory support data only. Never keep text, handles, paths, IDs or URLs.
const started=Date.now(), events=[];
const keys=new Set(('schema extensionVersion kernelVersion context events trace view owner adapter details capabilities stats expected actual observed before after editor shape children tag stage phase status category kind errorName atMs revision expectedRevision length LF CR NBSP spaces invisible ZWSP ZWNJ ZWJ WJ BOM trailingWhitespace firstDifference index count P BR DIV SPAN nodes paragraphs breaks textNodes editorAvailable sendAvailable sessionAvailable directoryPickerAvailable filePickerAvailable directoryResolveAvailable channelAvailable busy elapsedMs sent pending accepted cancelled stale timeout acknowledged file directory matches exact userInput lexical editorKind differenceCategory submitted code enabled available expectedLength actualLength expectedLF actualLF expectedNBSP actualNBSP').split(' '));
const enums=new Set(('page runner sidebar file directory owner tab idle pending accepted stale timeout cancelled error success failed waiting picker validating confirm selection opening-picker awaiting-owner prefill focus after-fill wait-send ack after-ack start fill check draft changed mismatch text whitespace linebreak linebreaks nbsp invisible other unknown unavailable function undefined contenteditable textarea lexical TEXTAREA INPUT DIV P BR SPAN BODY #text exact equal length-only newline-only text-changed editor-changed composing attachment disabled precondition unchanged user-input stopped sending sent readonly metadata channel transfer transport closed ready rejected fallback adapter ok missing OTHER TEXT A B STRONG EM CODE PRE UL OL LI SECTION no-editor send-active state-changed editor-replaced input-blocked line-breaks zero-width fill-failed send-unavailable ack-pending ack-confirmed ack-unconfirmed send-error').split(' '));
for(const stage of 'owner-broadcast owner-receive owner-selection owner-action owner-focus owner-picker panel-broadcast panel-selection panel-action panel-picker panel-owner-focus panel-approval panel-receipt panel-receive'.split(' '))enums.add(stage);
for(const tag of ['I','U','S','BLOCKQUOTE'])enums.add(tag);
for(const value of ['delivery','submitted','blocked','correcting'])enums.add(value);
const errors=new Set(('Error TypeError SyntaxError AbortError SecurityError NotAllowedError NotFoundError NotReadableError NoModificationAllowedError DataCloneError InvalidStateError TimeoutError UnknownError QuotaExceededError').split(' '));
for(const key of ['guards','composing','readonly','attachments'])keys.add(key);
function safe(value,key='',depth=0){
  if(depth>9)return undefined;
  if(value===null||typeof value==='boolean')return value;
  if(typeof value==='number')return Number.isFinite(value)?value:undefined;
  if(typeof value==='string'){
    if(['extensionVersion','kernelVersion'].includes(key))return /^\d+(?:\.\d+){0,3}$/.test(value)?value:undefined;
    return enums.has(value)||errors.has(value)?value:undefined;
  }
  if(Array.isArray(value))return value.slice(-40).map(v=>safe(v,key,depth+1)).filter(v=>v!==undefined);
  if(value&&typeof value==='object'){
    const result={};
    for(const name of Object.keys(value).slice(0,100))if(keys.has(name)){
      const item=safe(value[name],name,depth+1);if(item!==undefined)result[name]=item;
    }
    return result;
  }
}
function context(){
  const name=globalThis.location?.pathname?.split('/').pop();
  return name==='panel-view.html'?'sidebar':name==='index.html'?'runner':'page';
}
export const diagnostics={
  record(stage,details={}){
    events.push({stage:enums.has(stage)?stage:'unknown',atMs:Date.now()-started,details:safe(details)});
    if(events.length>32)events.shift();
  },
  snapshot(){
    return safe({schema:1,extensionVersion:globalThis.chrome?.runtime?.getManifest?.()?.version,
      kernelVersion:globalThis.navigator?.userAgent?.match(/(?:Chrome|Chromium)\/([\d.]+)/)?.[1],context:context(),
      capabilities:{directoryPickerAvailable:typeof globalThis.showDirectoryPicker==='function',filePickerAvailable:typeof globalThis.showOpenFilePicker==='function',
        directoryResolveAvailable:typeof globalThis.FileSystemDirectoryHandle?.prototype?.resolve==='function',channelAvailable:typeof globalThis.BroadcastChannel==='function'},events});
  }
};
export function formatReport(report=diagnostics.snapshot()){
  return JSON.stringify(safe(report),null,2);
}
export async function copyReport(report){
  const text=formatReport(report);
  await navigator.clipboard.writeText(text);
}
