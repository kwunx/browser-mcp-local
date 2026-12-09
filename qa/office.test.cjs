const {test}=require('node:test');
const assert=require('node:assert/strict');
const fs=require('node:fs');
const path=require('node:path');
const {launch}=require('./launch.cjs');

const examples=path.resolve(__dirname,'../harness-local/sample/office');
const files=Object.fromEntries(fs.readdirSync(examples).map(name=>[name,fs.readFileSync(path.join(examples,name)).toString('base64')]));
const savedDir=process.env.OFFICE_QA_OUTPUT;
async function setup(t) {
  const {context,id,close}=await launch(path.resolve(__dirname,'../harness-local/extension'));
  t.after(close);
  const page=await context.newPage();
  await page.goto('chrome-extension://'+id+'/LICENSE-claudeFS.txt');
  await page.evaluate(async files=>{
    window.workspaceModule=await import('./workspace.js');
    window.fileModule=await import('./files.js');
    window.officeModule=await import('./office-files.js');
    window.root=await (await navigator.storage.getDirectory()).getDirectoryHandle('office-demo',{create:true});
    window.put=async(name,base64)=>{
      const handle=await root.getFileHandle(name,{create:true});
      const stream=await handle.createWritable();
      await stream.write(Uint8Array.from(atob(base64),c=>c.charCodeAt(0)));await stream.close();return handle;
    };
    for(const [name,base64] of Object.entries(files))await put(name,base64);
    window.workspace=new workspaceModule.Workspace(root);
    window.run=(tool,args,approve=()=>{throw Error('unexpected approval');},guard=async()=>{})=>workspace.run('local_'+tool,args,{approve,guard});
    window.bytes=async name=>{
      const data=new Uint8Array(await (await (await root.getFileHandle(name)).getFile()).arrayBuffer());
      return btoa(String.fromCharCode(...data));
    };
  },files);
  return page;
}

test('Office 文件读取、定位编辑、拒绝和保留部件',async t=>{
  const page=await setup(t);
  await t.test('Word 正文、表格、页眉和只读域，拒绝后字节不变，跨 run 编辑保留格式',async()=>{
    const result=await page.evaluate(async()=>{
      const file='word-demo.docx',before=await bytes(file);
      const read=await run('office_read',{path:file});
      const paragraph=read.items.find(i=>i.text==='欢迎使用本地工作区');
      if(!paragraph)throw Error(JSON.stringify(read));
      const change={id:paragraph.id,old:paragraph.text,new:'欢迎使用办公文件',type:'text'};
      const denied=await run('office_edit',{path:file,version:read.version,edits:[change]},()=>false);
      const rejectionUnchanged=before===await bytes(file);
      let preview;
      const edit=await run('office_edit',{path:file,version:read.version,edits:[change]},p=>{preview=p;return true;});
      return {read,denied,rejectionUnchanged,edit,preview,base64:await bytes(file)};
    });
    assert.ok(result.read.items.some(i=>i.text==='20%'&&i.location.includes('表格')));
    assert.ok(result.read.items.some(i=>i.text==='示例资料页眉'));
    assert.ok(result.read.items.some(i=>i.text==='1'&&i.readOnlyReason));
    assert.deepEqual(result.denied,{rejected:true});assert.ok(result.rejectionUnchanged);
    assert.equal(result.preview.changes[0].before,'欢迎使用本地工作区');
    assert.equal(result.preview.changes[0].after,'欢迎使用办公文件');
    assert.equal(result.edit.written,true);
    if(savedDir)fs.writeFileSync(path.join(savedDir,'word-demo.docx'),Buffer.from(result.base64,'base64'));
  });
  await t.test('Excel 数字、公式、文本和空白单元格，保留样式和图表',async()=>{
    const result=await page.evaluate(async()=>{
      const file='sheet-demo.xlsx',read=await run('office_read',{path:file});
      const number=read.items.find(i=>i.id==='sheet1/B2'),formula=read.items.find(i=>i.id==='sheet1/B4');
      const edits=[{id:number.id,old:number.text,new:'21',type:'number'},
        {id:formula.id,old:formula.text,new:'=SUM(B2:B3)*2',type:'formula'},
        {id:'sheet1/C2',old:'原始文字',new:'更新文字',type:'text'},
        {id:'sheet1/D5',old:'',new:'新增单元格',type:'text'}];
      const edit=await run('office_edit',{path:file,version:read.version,edits},()=>true);
      const after=await run('office_read',{path:file});
      return {read,edit,after,base64:await bytes(file)};
    });
    assert.equal(result.read.sections.length,1);
    assert.ok(result.read.items.every(i=>!i.text.includes('隐藏')));
    assert.equal(result.read.items.find(i=>i.id==='sheet1/B2').numberFormat,'0.00');
    assert.equal(result.after.items.find(i=>i.id==='sheet1/B2').text,'21');
    assert.equal(result.after.items.find(i=>i.id==='sheet1/B4').text,'=SUM(B2:B3)*2');
    assert.equal(result.after.items.find(i=>i.id==='sheet1/D5').text,'新增单元格');
    assert.equal(result.edit.recalculateOnOpen,true);
    if(savedDir)fs.writeFileSync(path.join(savedDir,'sheet-demo.xlsx'),Buffer.from(result.base64,'base64'));
  });
  await t.test('PowerPoint 多页正文和表格，保持图片、布局与其他页',async()=>{
    const result=await page.evaluate(async()=>{
      const file='slides-demo.pptx',read=await run('office_read',{path:file});
      const paragraph=read.items.find(i=>i.text==='欢迎使用本地工作区');
      const cell=read.items.find(i=>i.text==='20%');
      const edit=await run('office_edit',{path:file,version:read.version,edits:[
        {id:paragraph.id,old:paragraph.text,new:'欢迎使用办公文件',type:'text'},
        {id:cell.id,old:cell.text,new:'40%',type:'text'}]},()=>true);
      return {read,edit,base64:await bytes(file)};
    });
    assert.equal(result.read.sections.length,2);
    assert.ok(result.read.items.some(i=>i.text==='20%'&&i.location.includes('表格')));
    assert.equal(result.edit.written,true);
    if(savedDir)fs.writeFileSync(path.join(savedDir,'slides-demo.pptx'),Buffer.from(result.base64,'base64'));
  });
  await t.test('办公文件可搜索，分页保留稳定位置标识，普通文本工具拒绝二进制写入',async()=>{
    const result=await page.evaluate(async()=>{
      const search=await run('search',{path:'.',query:'办公文件'});
      const first=await run('office_read',{path:'word-demo.docx',limit:1});
      const next=await run('office_read',{path:'word-demo.docx',offset:first.nextOffset,limit:1});
      const blocked=[];
      for(const [tool,args] of [['read',{path:'word-demo.docx'}],['create_file',{path:'new.docx',text:'bad'}]]) {
        try{await run(tool,args);}catch(e){blocked.push(e.message);}
      }
      return {search,first,next,blocked};
    });
    assert.ok(result.search.matches.some(i=>i.unit&&i.path==='word-demo.docx'));
    assert.equal(result.first.items.length,1);assert.equal(result.first.nextOffset,1);
    assert.notEqual(result.first.items[0].id,result.next.items[0].id);
    assert.equal(result.blocked.length,2);
  });
});

test('Office 写入安全：外部修改、版本失效、隐藏区域与不安全公式',async t=>{
  const page=await setup(t);
  await t.test('拒绝修改受保护域、隐藏区域、合并从属单元格和危险公式',async()=>{
    const result=await page.evaluate(async()=>{
      const word=await run('office_read',{path:'word-demo.docx'}),sheet=await run('office_read',{path:'sheet-demo.xlsx'});
      const field=word.items.find(i=>i.text==='1'&&i.readOnlyReason);
      const before=await bytes('sheet-demo.xlsx'), errors=[];
      for(const [path,version,edits] of [
        ['word-demo.docx',word.version,[{id:field.id,old:field.text,new:'2'}]],
        ['sheet-demo.xlsx',sheet.version,[{id:'sheet1/A6',old:'隐藏行',new:'changed',type:'text'}]],
        ['sheet-demo.xlsx',sheet.version,[{id:'sheet2/A1',old:'隐藏内容',new:'changed',type:'text'}]],
        ['sheet-demo.xlsx',sheet.version,[{id:'sheet1/F1',old:'',new:'changed',type:'text'}]],
        ['sheet-demo.xlsx',sheet.version,[{id:'sheet1/B2',old:'20',new:'=WEBSERVICE("https://example.invalid")',type:'formula'}]],
        ['sheet-demo.xlsx',sheet.version,[{id:'sheet1/B2',old:'20',new:'21'}]]
      ])try{await run('office_edit',{path,version,edits});}catch(e){errors.push(e.message);}
      return {errors,unchanged:before===await bytes('sheet-demo.xlsx')};
    });
    assert.equal(result.errors.length,6);assert.ok(result.unchanged);
    assert.ok(result.errors.every(e=>!e.includes('unexpected approval')));
  });
  await t.test('审批期间外部修改阻止旧内容覆盖，单文件授权限制仍生效',async()=>{
    const result=await page.evaluate(async original=>{
      const file='word-demo.docx';await put(file,original);
      const read=await run('office_read',{path:file}),unit=read.items.find(i=>i.text==='欢迎使用本地工作区');
      let error;
      try{await run('office_edit',{path:file,version:read.version,edits:[{id:unit.id,old:unit.text,new:'不要写入'}]},async()=>{
        const handle=await root.getFileHandle(file),stream=await handle.createWritable();await stream.write(new Uint8Array([1,2,3]));await stream.close();return true;
      });}catch(e){error=e.message;}
      const after=await bytes(file);
      await put(file,original);
      const single=new workspaceModule.Workspace(await root.getFileHandle(file));
      const denied=[];
      for(const [tool,args] of [['local_list',{path:'.'}],['local_office_read',{path:'sheet-demo.xlsx'}]])
        try{await single.run(tool,args,{guard:async()=>{}});}catch(e){denied.push(e.message);}
      return {error,after,denied};
    },files['word-demo.docx']);
    assert.match(result.error,/发生变化/);assert.equal(result.after,Buffer.from([1,2,3]).toString('base64'));
    assert.equal(result.denied.length,2);
  });
});

test('Office 包验证拦截伪装文件、异常 ZIP、外部实体及敏感内容',async t=>{
  const page=await setup(t);
  const {unzipSync,zipSync,strFromU8,strToU8}=await import('../harness-local/extension/vendor/fflate.js');
  const original=unzipSync(Buffer.from(files['word-demo.docx'],'base64'));
  const variants=[];
  const pack=change=>{const parts=Object.fromEntries(Object.entries(original).map(([k,v])=>[k,v.slice()]));change(parts);return Buffer.from(zipSync(parts)).toString('base64');};
  variants.push(Buffer.from('not an office file').toString('base64'));
  variants.push(pack(parts=>parts['../outside.xml']=strToU8('<x/>')));
  variants.push(pack(parts=>parts['WORD/document.xml']=parts['word/document.xml']));
  variants.push(pack(parts=>parts['word/document.xml']=strToU8('<!DOCTYPE x [<!ENTITY t SYSTEM "file:///etc/passwd">]><x>&t;</x>')));
  variants.push(pack(parts=>parts['word/document.xml']=strToU8(strFromU8(parts['word/document.xml']).replace('欢迎','password: demo'))));
  const centralOffset=bytes=>new DataView(bytes.buffer,bytes.byteOffset,bytes.byteLength).getUint32(bytes.length-6,true);
  const bomb=Buffer.from(files['word-demo.docx'],'base64');bomb.writeUInt32LE(100*1024*1024,centralOffset(bomb)+24);variants.push(bomb.toString('base64'));
  const damaged=Buffer.from(files['word-demo.docx'],'base64');damaged.writeUInt32LE((damaged.readUInt32LE(centralOffset(damaged)+16)^1)>>>0,centralOffset(damaged)+16);variants.push(damaged.toString('base64'));
  const encrypted=Buffer.from(files['word-demo.docx'],'base64');encrypted.writeUInt16LE(encrypted.readUInt16LE(centralOffset(encrypted)+8)|1,centralOffset(encrypted)+8);variants.push(encrypted.toString('base64'));
  const errors=await page.evaluate(async variants=>{
    const errors=[];
    for(let i=0;i<variants.length;i++) {
      await put('invalid'+i+'.docx',variants[i]);
      try{await run('office_read',{path:'invalid'+i+'.docx'});errors.push('NOT BLOCKED');}catch(e){errors.push(e.message);}
    }
    return errors;
  },variants);
  assert.equal(errors.length,8);assert.ok(errors.every(e=>e!=='NOT BLOCKED'));
  assert.match(errors[4],/凭据/);assert.match(errors[5],/50 MiB/);assert.match(errors[6],/校验/);assert.match(errors[7],/加密/);
});

test('Excel 共享富文本按单元格修改，计算链缓存正确失效',async t=>{
  const page=await setup(t);
  const {unzipSync,zipSync,strFromU8,strToU8}=await import('../harness-local/extension/vendor/fflate.js');
  const parts=unzipSync(Buffer.from(files['sheet-demo.xlsx'],'base64'));
  let sheet=strFromU8(parts['xl/worksheets/sheet1.xml']);
  for(const address of ['C2','C3']) {
    const pattern=new RegExp('<c\\b[^>]*r="'+address+'"[^>]*>[\\s\\S]*?<\\/c>');
    assert.match(sheet,pattern);sheet=sheet.replace(pattern,'<c r="'+address+'" t="s"><v>0</v></c>');
  }
  parts['xl/worksheets/sheet1.xml']=strToU8(sheet);
  parts['xl/sharedStrings.xml']=strToU8('<sst xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main" count="2" uniqueCount="1"><si><r><rPr><b/></rPr><t>原始</t></r><r><rPr><i/></rPr><t>文字</t></r></si></sst>');
  parts['xl/calcChain.xml']=strToU8('<calcChain xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main"><c r="B4" i="1"/></calcChain>');
  parts['xl/_rels/workbook.xml.rels']=strToU8(strFromU8(parts['xl/_rels/workbook.xml.rels']).replace('</Relationships>',
    '<Relationship Id="rIdSharedText" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/sharedStrings" Target="sharedStrings.xml"/><Relationship Id="rIdCalculation" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/calcChain" Target="calcChain.xml"/></Relationships>'));
  parts['[Content_Types].xml']=strToU8(strFromU8(parts['[Content_Types].xml']).replace('</Types>',
    '<Override PartName="/xl/sharedStrings.xml" ContentType="application/vnd.openxmlformats-officedocument.spreadsheetml.sharedStrings+xml"/><Override PartName="/xl/calcChain.xml" ContentType="application/vnd.openxmlformats-officedocument.spreadsheetml.calcChain+xml"/></Types>'));
  const base64=Buffer.from(zipSync(parts)).toString('base64');
  const result=await page.evaluate(async base64=>{
    await put('shared-calc.xlsx',base64);
    const read=await run('office_read',{path:'shared-calc.xlsx'});
    await run('office_edit',{path:'shared-calc.xlsx',version:read.version,edits:[
      {id:'sheet1/C2',old:'原始文字',new:'原始更新',type:'text'},
      {id:'sheet1/B4',old:'=SUM(B2:B3)',new:'=SUM(B2:B3)*2',type:'formula'}]},()=>true);
    const after=await run('office_read',{path:'shared-calc.xlsx'});
    return {after,base64:await bytes('shared-calc.xlsx')};
  },base64);
  assert.equal(result.after.items.find(i=>i.id==='sheet1/C2').text,'原始更新');
  assert.equal(result.after.items.find(i=>i.id==='sheet1/C3').text,'原始文字');
  const saved=unzipSync(Buffer.from(result.base64,'base64'));
  assert.equal(saved['xl/calcChain.xml'],undefined);
  assert.equal(strFromU8(saved['xl/sharedStrings.xml']),strFromU8(parts['xl/sharedStrings.xml']));
  assert.doesNotMatch(strFromU8(saved['xl/_rels/workbook.xml.rels']),/calcChain/);
  assert.doesNotMatch(strFromU8(saved['[Content_Types].xml']),/calcChain/);
  if(savedDir)fs.writeFileSync(path.join(savedDir,'shared-calc.xlsx'),Buffer.from(result.base64,'base64'));
});

test('Office 临时写入期间失去会话，必须中止且不改变原文件',async t=>{
  const page=await setup(t);
  const result=await page.evaluate(async()=>{
    const before=await bytes('word-demo.docx'),read=await run('office_read',{path:'word-demo.docx'});
    const paragraph=read.items.find(i=>i.text==='欢迎使用本地工作区');
    const original=FileSystemFileHandle.prototype.createWritable;
    let active=true,error;
    FileSystemFileHandle.prototype.createWritable=async function(...args){
      const stream=await original.apply(this,args),write=stream.write.bind(stream);
      stream.write=async data=>{await write(data);active=false;};return stream;
    };
    try {
      await run('office_edit',{path:'word-demo.docx',version:read.version,edits:[{id:paragraph.id,old:paragraph.text,new:'不能保存'}]},()=>true,
        async()=>{if(!active)throw fileModule.fatal('会话已停止');});
    }catch(e){error=e.message;}
    finally{FileSystemFileHandle.prototype.createWritable=original;}
    return {error,unchanged:before===await bytes('word-demo.docx')};
  });
  assert.match(result.error,/会话已停止/);assert.ok(result.unchanged);
});

test('签名与文档、工作表保护允许读取，但不能进入写入审批',async t=>{
  const page=await setup(t);
  const {unzipSync,zipSync,strFromU8,strToU8}=await import('../harness-local/extension/vendor/fflate.js');
  const signed=unzipSync(Buffer.from(files['word-demo.docx'],'base64'));
  signed['_xmlsignatures/sig1.xml']=strToU8('<Signature/>');
  const protectedWord=unzipSync(Buffer.from(files['word-demo.docx'],'base64'));
  protectedWord['word/settings.xml']=strToU8(strFromU8(protectedWord['word/settings.xml']).replace('</w:settings>','<w:documentProtection w:edit="readOnly" w:enforcement="1"/></w:settings>'));
  const protectedSheet=unzipSync(Buffer.from(files['sheet-demo.xlsx'],'base64'));
  protectedSheet['xl/worksheets/sheet1.xml']=strToU8(strFromU8(protectedSheet['xl/worksheets/sheet1.xml']).replace('</sheetData>','</sheetData><sheetProtection sheet="1"/>'));
  const variants=[['signed.docx',signed],['protected.docx',protectedWord],['protected.xlsx',protectedSheet]]
    .map(([name,parts])=>[name,Buffer.from(zipSync(parts)).toString('base64')]);
  const results=await page.evaluate(async variants=>{
    const results=[];
    for(const [name,data] of variants) {
      await put(name,data);
      const read=await run('office_read',{path:name});
      const item=read.items.find(i=>i.text==='欢迎使用本地工作区'||i.id==='sheet1/B2');
      let error;
      try{await run('office_edit',{path:name,version:read.version,edits:[{id:item.id,old:item.text,new:'21',type:item.type}]});}catch(e){error=e.message;}
      results.push({reason:item.readOnlyReason,error,unchanged:await bytes(name)===data});
    }
    return results;
  },variants);
  assert.equal(results.length,3);
  for(const result of results) {
    assert.match(result.reason,/保护|签名/);assert.match(result.error,/保护|签名/);assert.ok(result.unchanged);
  }
});

test('大量章节分页有界，隐藏幻灯片不进入读取或搜索',async t=>{
  const page=await setup(t);
  const {unzipSync,zipSync,strFromU8,strToU8}=await import('../harness-local/extension/vendor/fflate.js');
  const parts=unzipSync(Buffer.from(files['slides-demo.pptx'],'base64'));
  let presentation=strFromU8(parts['ppt/presentation.xml']);
  let rels=strFromU8(parts['ppt/_rels/presentation.xml.rels']);
  let types=strFromU8(parts['[Content_Types].xml']);
  for(let i=3;i<=25;i++) {
    parts['ppt/slides/slide'+i+'.xml']=parts['ppt/slides/slide2.xml'];
    presentation=presentation.replace('</p:sldIdLst>','<p:sldId id="'+(300+i)+'" r:id="rIdPage'+i+'"/></p:sldIdLst>');
    rels=rels.replace('</Relationships>','<Relationship Id="rIdPage'+i+'" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/slide" Target="slides/slide'+i+'.xml"/></Relationships>');
    types=types.replace('</Types>','<Override PartName="/ppt/slides/slide'+i+'.xml" ContentType="application/vnd.openxmlformats-officedocument.presentationml.slide+xml"/></Types>');
  }
  parts['ppt/presentation.xml']=strToU8(presentation);
  parts['ppt/_rels/presentation.xml.rels']=strToU8(rels);
  parts['[Content_Types].xml']=strToU8(types);
  parts['ppt/slides/slide2.xml']=strToU8(strFromU8(parts['ppt/slides/slide2.xml']).replace('<p:sld ','<p:sld show="false" ').replace('第二页保持不变','不应读取的隐藏页'));
  const data=Buffer.from(zipSync(parts)).toString('base64');
  const result=await page.evaluate(async data=>{
    await put('many-slides.pptx',data);
    const first=await run('office_read',{path:'many-slides.pptx',limit:1});
    const next=await run('office_read',{path:'many-slides.pptx',sectionOffset:first.nextSectionOffset,limit:1});
    const search=await run('search',{path:'many-slides.pptx',query:'不应读取的隐藏页'});
    let error;
    try{await run('office_read',{path:'many-slides.pptx',section:'slide2'});}catch(e){error=e.message;}
    return {first,next,search,error};
  },data);
  assert.equal(result.first.totalSections,24);assert.equal(result.first.sections.length,20);
  assert.equal(result.next.sections.length,4);assert.equal(result.next.nextSectionOffset,null);
  assert.equal(result.search.matches.length,0);assert.match(result.error,/隐藏/);
  assert.ok(Buffer.byteLength(JSON.stringify(result.first))<16*1024);
});

test('很长的公式缓存和数字格式不阻塞内容分页或超出回传预算',async t=>{
  const page=await setup(t);
  const {unzipSync,zipSync,strFromU8,strToU8}=await import('../harness-local/extension/vendor/fflate.js');
  const parts=unzipSync(Buffer.from(files['sheet-demo.xlsx'],'base64'));
  parts['xl/worksheets/sheet1.xml']=strToU8(strFromU8(parts['xl/worksheets/sheet1.xml'])
    .replace(/<c r="B4"[^>]*>[\s\S]*?<\/c>/,'<c r="B4" s="1" t="str"><f>"'+('x'.repeat(5000))+'"</f><v>'+('缓存'.repeat(6000))+'</v></c>'));
  parts['xl/styles.xml']=strToU8(strFromU8(parts['xl/styles.xml'])
    .replace('<numFmts count="0"/>','<numFmts count="1"><numFmt numFmtId="164" formatCode="'+('0'.repeat(6000))+'"/></numFmts>')
    .replace('numFmtId="2"','numFmtId="164"'));
  const data=Buffer.from(zipSync(parts)).toString('base64');
  const result=await page.evaluate(async data=>{
    await put('long-cache.xlsx',data);
    const pages=[];let offset=0;
    for(let i=0;i<30;i++) {
      const page=await run('office_read',{path:'long-cache.xlsx',offset,limit:1});pages.push(page);
      if(page.nextOffset===null)break;
      if(page.nextOffset<=offset)throw Error('分页没有前进');offset=page.nextOffset;
    }
    return pages;
  },data);
  const formula=result.flatMap(p=>p.items).find(i=>i.id==='sheet1/B4');
  assert.ok(formula.truncated);assert.ok(formula.readOnlyReason);assert.ok(formula.cachedTruncated);
  assert.ok(formula.numberFormatTruncated);assert.ok(Buffer.byteLength(formula.numberFormat)<=512);
  assert.ok(Buffer.byteLength(formula.cached)<=1024);
  assert.ok(result.every(p=>p.items.length===1&&Buffer.byteLength(JSON.stringify(p))<16*1024));
});
