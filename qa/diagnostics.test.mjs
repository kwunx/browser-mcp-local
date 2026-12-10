import test from 'node:test';
import assert from 'node:assert/strict';
import {diagnostics,formatReport} from '../harness-local/extension/diagnostics.js';

test('support report excludes arbitrary text, secrets, IDs, paths and URLs at every depth',()=>{
  diagnostics.record('adapter',{stage:'after-fill',expectedLength:1240,actualLength:1250,
    text:'private text',path:'/home/user/private.txt',taskId:'private-id',url:'http://internal.invalid/',message:'secret failure',
    details:{errorName:'DataCloneError',category:'secret-content',actual:{length:12,text:'private content'},shape:{tag:'DIV',children:['P','BR','private']}}});
  const output=formatReport(diagnostics.snapshot());
  for(const secret of ['private','secret','internal.invalid','taskId','/home/'])assert.ok(!output.includes(secret),output);
  assert.match(output,/after-fill/);assert.match(output,/DataCloneError/);assert.match(output,/1250/);
  assert.ok(!formatReport({events:[{stage:'http://leak.invalid',details:{length:NaN}}]}).includes('leak'));
});
test('support history and collections are bounded and copies cannot mutate the recorder',()=>{
  for(let i=0;i<80;i++)diagnostics.record('picker',{revision:i,shape:{children:Array(100).fill('DIV')}});
  const snapshot=diagnostics.snapshot();assert.equal(snapshot.events.length,32);
  assert.equal(snapshot.events.at(-1).details.shape.children.length,40);
  snapshot.events.length=0;assert.equal(diagnostics.snapshot().events.length,32);
});
test('input guards retain only fixed booleans and attachment counts',()=>{
  diagnostics.record('adapter',{category:'attachment',guards:{composing:false,readonly:false,attachments:1,
    path:'/private/file',text:'private text'}});
  const last=diagnostics.snapshot().events.at(-1).details;
  assert.deepEqual(last,{category:'attachment',guards:{composing:false,readonly:false,attachments:1}});
});
