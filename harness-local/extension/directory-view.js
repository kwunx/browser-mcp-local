import {validatePath,checkLocation,resolveEntry,waitForRead} from './files.js';

const encoder=new TextEncoder();
const pageBytes=12*1024, inspectBytes=8*1024*1024, scanLimit=2000, queueLimit=2000;

// Breadth-first traversal is local. The model receives a bounded, filtered
// overview rather than spending a conversation turn on each directory.
export class DirectoryView {
  #root; #inspect; #cursors=new Map();
  constructor(root,inspect) {this.#root=root;this.#inspect=inspect;}
  clear() {this.#cursors.clear();}
  async read(args,guard) {
    if(this.#root.kind!=='directory')throw Error('单文件授权无法建立目录概览。');
    const now=Date.now();
    for(const [key,state] of this.#cursors)if(state.expires<now)this.#cursors.delete(key);
    let state;
    if(args.cursor) {
      state=this.#cursors.get(args.cursor);
      if(!state||state.path!==args.path||['depth','limit','query'].some(key=>args[key]!==undefined&&args[key]!==state[key])) {
        throw Error('目录概览游标已失效或范围不匹配，请重新建立概览。');
      }
      this.#cursors.delete(args.cursor);
    } else {
      const depth=args.depth??(args.query?8:3),limit=args.limit??120,query=args.query??'';
      if(!Number.isSafeInteger(depth)||depth<1||depth>8||!Number.isSafeInteger(limit)||limit<1||limit>200||
          typeof query!=='string'||query.length>128||/[\r\n\0]/.test(query))throw Error('概览深度为 1–8，每页为 1–200 项，文件名查询最多 128 字符。');
      const handle=await resolveEntry(this.#root,args.path,'directory');
      state={path:args.path,depth,limit,query,queue:[{handle,path:args.path,level:0,iterator:null}],head:0,
        pending:null,priority:[],probed:new Set(),depthLimited:false,queueLimited:false,totalScanned:0};
      // Directly probe common entry files so a flat directory containing many
      // subdirectories cannot push its README/config behind pages of names.
      for(const name of ['README.md','README','package.json','manifest.json','pyproject.toml','Cargo.toml','go.mod']) {
        await guard();
        try {
          const file=await waitForRead(handle.getFileHandle(name,{create:false}));
          const path=args.path==='.'?file.name:args.path+'/'+file.name;
          validatePath(path,'file');
          await checkLocation(this.#root,path,file);
          state.priority.push({handle:file,path,level:1});state.probed.add(path);
        } catch(error) {if(error.fatal||error.readTimeout)throw error;}
      }
    }
    const entries=[];
    let scanned=0,bytes=0,wireBytes=2,budgetReached=false,steps=0;
    const query=state.query.toLocaleLowerCase();
    const reserve=size=>{
      if(size>inspectBytes||bytes+size>inspectBytes)throw Object.assign(Error('目录检查已达到本页字节上限。'),{budget:true,oversized:size>inspectBytes});
      bytes+=size;
    };
    while((state.pending||state.priority.length||state.head<state.queue.length)&&scanned<scanLimit&&entries.length<state.limit) {
      await guard({local:steps++%32!==0});
      let item=state.pending||state.priority.shift();state.pending=null;
      if(!item) {
        const dir=state.queue[state.head];
        if(dir.path!=='.')await checkLocation(this.#root,dir.path,dir.handle);
        if(!dir.iterator)dir.iterator=dir.handle.values()[Symbol.asyncIterator]();
        const next=await waitForRead(dir.iterator.next());
        if(next.done){state.head++;continue;}
        scanned++;state.totalScanned++;
        const handle=next.value,path=dir.path==='.'?handle.name:dir.path+'/'+handle.name;
        if(state.probed.has(path))continue;
        try{validatePath(path,handle.kind);}catch{continue;}
        item={handle,path,level:dir.level+1};
      }
      const {handle,path,level}=item;
      await checkLocation(this.#root,path,handle);
      // A filename filter does not require opening unrelated files. Matching
      // files still pass the full content checks before revealing their names.
      const matches=!query||handle.name.toLocaleLowerCase().includes(query);
      if(handle.kind==='file'&&!matches)continue;
      const entry={path,kind:handle.kind};
      const size=encoder.encode(JSON.stringify(entry)).length+(entries.length?1:0);
      if(matches&&wireBytes+size>pageBytes) {state.pending=item;break;}
      if(handle.kind==='file') {
        try {if(!await this.#inspect(handle,reserve,guard))continue;}
        catch(error) {
          if(!error.budget)throw error;
          if(error.oversized)continue;
          state.pending=item;budgetReached=true;break;
        }
      }
      if(matches){entries.push(entry);wireBytes+=size;}
      if(handle.kind==='directory') {
        if(level>=state.depth)state.depthLimited=true;
        else if(state.queue.length>=queueLimit)state.queueLimited=true;
        else state.queue.push({handle,path,level,iterator:null});
      }
    }
    const unfinished=!!state.pending||state.priority.length>0||state.head<state.queue.length;
    let nextCursor=null;
    if(unfinished) {
      nextCursor=crypto.randomUUID();state.expires=Date.now()+10*60000;
      if(this.#cursors.size>=4)this.#cursors.delete(this.#cursors.keys().next().value);
      this.#cursors.set(nextCursor,state);
    }
    const rank=path=>{
      const name=path.split('/').at(-1).toLowerCase(),depth=path.split('/').length;
      return (/^readme(?:\.(?:md|txt|rst))?$/.test(name)?0:3)+depth;
    };
    const suggestedReads=entries.filter(entry=>entry.kind==='file'&&
      /(?:^|\/)(?:readme(?:\.(?:md|txt|rst))?|package\.json|manifest\.json|pyproject\.toml|cargo\.toml|go\.mod)$/i.test(entry.path))
      .map(entry=>entry.path).sort((a,b)=>rank(a)-rank(b)||a.localeCompare(b)).slice(0,6);
    return {path:state.path,depth:state.depth,query:state.query,entries,suggestedReads,scanned,totalScanned:state.totalScanned,
      checkedBytes:bytes,nextCursor,truncated:unfinished||state.depthLimited||state.queueLimited,
      limits:{depth:state.depthLimited,queue:state.queueLimited,scan:scanned>=scanLimit,bytes:budgetReached},
      note:'这是有边界的目录概览，不是完整文件清单。nextCursor 非空时可继续；深度受限时可指定相关子目录。文件正文仅在后续读取结果中提供。'};
  }
}
