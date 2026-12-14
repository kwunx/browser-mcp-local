(() => {
  'use strict';
  // Presentation only. File handles and operations stay in the extension owner.
  function create(send) {
    const host=document.createElement('aside');
    host.setAttribute('data-local-workspace-drawer','');
    host.setAttribute('aria-label','本地工作区');
    const shadow=host.attachShadow({mode:'closed'});
    const style=document.createElement('style');
    style.textContent=globalThis.WorkspaceStyles+`
      :host{all:initial;display:block;font:14px/1.55 system-ui,"PingFang SC","Microsoft YaHei","Noto Sans CJK SC",sans-serif;background:white;color:#17263e;box-shadow:-3px 0 18px #17263e22}
      .drawer-tools{display:flex;justify-content:space-between;align-items:center;padding:10px 16px;border-bottom:1px solid #d9e1ec;background:white;flex:none}
      .drawer-tools b{font:600 14px/1.5 system-ui,sans-serif}.drawer-tools button{padding:5px 10px}
      .drawer-scroll{overflow:auto;flex:1;min-height:0}#workspace{min-height:100%;padding:18px 20px 14px}
      .drawer-shell{height:100%;display:flex;flex-direction:column}.resize{position:absolute;left:-5px;top:0;bottom:0;width:9px;cursor:ew-resize;touch-action:none}
      .resize:focus-visible{outline:2px solid #6195f3}
    `;
    const shell=document.createElement('section');shell.className='drawer-shell';
    const tools=document.createElement('div');tools.className='drawer-tools';
    const title=document.createElement('b');title.textContent='本地工作区';
    const close=document.createElement('button');close.type='button';close.textContent='收起';
    close.dataset.action='collapse';close.setAttribute('aria-label','收起本地工作区');
    const scroll=document.createElement('div');scroll.className='drawer-scroll';
    const root=document.createElement('main');root.id='workspace';root.setAttribute('aria-label','本地工作区内容');
    scroll.append(root);tools.append(title,close);shell.append(tools,scroll);
    const resize=document.createElement('div');resize.className='resize';resize.tabIndex=0;
    resize.setAttribute('role','separator');resize.setAttribute('aria-label','调整本地工作区宽度');
    resize.setAttribute('aria-orientation','vertical');shadow.append(style,shell,resize);
    let state,revision,visible=false,destroyed=false,width=420,drag=null,localMessage='',localDraft='',dirty=false,serial=0;
    const pending=new Map();
    const pageRoot=document.documentElement;
    let pageWidth=null,ownedWidth='';
    function bounds(value){
      const low=Math.min(300,Math.max(180,innerWidth-48));
      return Math.max(low,Math.min(value,Math.max(low,Math.min(640,innerWidth-48))));
    }
    function layout(){
      width=bounds(width);
      for(const [key,value] of Object.entries({position:'fixed',top:'0px',right:'0px',bottom:'0px',width:width+'px',height:'100%',zIndex:'2147483645',display:visible?'block':'none'})) {
        host.style.setProperty(key.replace(/[A-Z]/g,m=>'-'+m.toLowerCase()),value,'important');
      }
      if(!visible)return;
      if(!pageWidth)pageWidth={value:pageRoot.style.getPropertyValue('width'),priority:pageRoot.style.getPropertyPriority('width')};
      // Restore only the style we own; never overwrite a newer page style.
      if(!ownedWidth||pageRoot.style.getPropertyValue('width')===ownedWidth){
        ownedWidth='calc(100% - '+width+'px)';pageRoot.style.setProperty('width',ownedWidth,'important');
      }
      resize.setAttribute('aria-valuenow',String(Math.round(width)));
    }
    function restore(){
      if(pageWidth&&pageRoot.style.getPropertyValue('width')===ownedWidth&&pageRoot.style.getPropertyPriority('width')==='important') {
        if(pageWidth.value)pageRoot.style.setProperty('width',pageWidth.value,pageWidth.priority);
        else pageRoot.style.removeProperty('width');
      }
      pageWidth=null;ownedWidth='';
    }
    function show(){
      if(destroyed)return;
      if(!host.isConnected&&document.body)document.body.append(host);
      visible=true;layout();
    }
    function hide(){visible=false;drag=null;restore();layout();}
    function draw(){
      if(!state||destroyed)return;
      const shown={...state,pickerInOwner:true,approvalInOwner:!!state.requiresWriteGrant,reconnectInPlace:true};
      if(localMessage)shown.message=localMessage;
      if(state.screen==='manual'&&dirty)shown.requestDraft=localDraft;
      WorkspaceRenderer.render(shown,actions,{root,requireTrusted:true,updateTitle:false,inlineLogo:true,services:{
        snapshot:()=>({}),formatReport:report=>JSON.stringify(report||{},null,2),
        copyReport:report=>navigator.clipboard.writeText(JSON.stringify(report||{},null,2))
      }});
      root.querySelector('#request')?.addEventListener('input',event=>{
        localDraft=event.target.value;dirty=true;
        send({type:'draft',value:localDraft,revision});
      });
    }
    function dispatch(type,extra={}){
      if(destroyed||revision===undefined)return;
      localMessage='';
      if(type==='action'&&['manual','manualOnly'].includes(extra.action))dirty=false;
      const operationId='drawer:'+ ++serial;
      const timer=setTimeout(()=>{
        if(!pending.delete(operationId))return;
        localMessage='工作区尚未回应，当前操作不会自动重试。可打开运行页查看状态。';draw();
      },8000);
      pending.set(operationId,timer);
      send({type,revision,operationId,...extra});
    }
    const actions=Object.fromEntries(['confirm','chooseAgain','cancel','disconnect','reject','showManual','resume','manual','manualOnly','sendResult','waitReply','returnHarness','back'].map(action=>[action,value=>dispatch('action',{action,value})]));
    actions.pick=kind=>dispatch('open-picker',{kind});
    actions.approve=()=>state?.requiresWriteGrant?dispatch('focus-approval'):dispatch('action',{action:'approve'});
    actions.openOwner=()=>dispatch('open-owner');
    actions.returnHarness=()=>revision===undefined?send({type:'reconnect'}):dispatch('action',{action:'returnHarness'});
    close.addEventListener('click',event=>{if(event.isTrusted&&!destroyed){hide();send({type:'bye'});}});
    resize.addEventListener('pointerdown',event=>{
      if(!event.isTrusted||event.button!==0)return;
      drag={x:event.clientX,width};resize.setPointerCapture(event.pointerId);event.preventDefault();
    });
    resize.addEventListener('pointermove',event=>{if(drag){width=drag.width+drag.x-event.clientX;layout();}});
    resize.addEventListener('pointerup',()=>{drag=null;});
    resize.addEventListener('pointercancel',()=>{drag=null;});
    resize.addEventListener('keydown',event=>{
      if(!event.isTrusted||!['ArrowLeft','ArrowRight'].includes(event.key))return;
      event.preventDefault();width+=event.key==='ArrowLeft'?20:-20;layout();
    });
    addEventListener('resize',layout);
    function update(next,nextRevision){
      if(destroyed)return;
      if(next.screen!=='manual'||state?.screen!=='manual')dirty=false;
      if(!dirty)localDraft=next.requestDraft||'';
      state=next;revision=nextRevision;localMessage='';draw();
    }
    function receive(message){
      if(destroyed||!message)return;
      if(message.type==='state')update(message.state,message.revision);
      else if(message.type==='action-result'){
        const timer=pending.get(message.operationId);
        if(timer){clearTimeout(timer);pending.delete(message.operationId);}
        if(message.status!=='accepted'){localMessage=message.message||'操作未执行，请查看当前工作区后重试。';draw();}
      } else if(message.type==='closed'){
        for(const timer of pending.values())clearTimeout(timer);pending.clear();
        dirty=false;revision=undefined;localMessage='';
        state={screen:'disconnected',site:state?.site,message:'本地连接已断开，请回到原对话重新连接。'};draw();
      }
    }
    function destroy(){
      if(destroyed)return;
      hide();destroyed=true;removeEventListener('resize',layout);
      for(const timer of pending.values())clearTimeout(timer);pending.clear();host.remove();
    }
    return {show,hide,update,receive,destroy,get visible(){return visible;}};
  }
  globalThis.WorkspaceDrawer=Object.freeze({create});
})();
