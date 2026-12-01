(() => {
  'use strict';
  const el=id=>document.getElementById(id);
  const states=new Map();
  function render(mode){
    const state=states.get(mode),container=el(mode+'-preview-text');
    container.replaceChildren();
    if(!state)return;
    const blocks=state.originalView?state.original:state.blocks;
    let used=0,index=0,truncated=false;
    for(;index<blocks.length&&used<state.limit;index++){
      const text=blocks[index].slice(0,state.limit-used);
      truncated=text.length<blocks[index].length;
      const p=document.createElement('p');
      if(!state.originalView){
        let offset=0;
        for(const ref of JobEngine.references(text)){
          p.append(document.createTextNode(text.slice(offset,ref.start)));
          const mark=document.createElement('span');mark.className='mask';mark.textContent=ref.token;
          mark.title='Dato protegido';p.append(mark);offset=ref.end;
        }
        p.append(document.createTextNode(text.slice(offset)));
      }else p.textContent=text;
      container.append(p);used+=text.length;
    }
    el(mode+'-preview-more').hidden=!truncated&&index===blocks.length;
  }
  function set(mode,blocks,original=[]){
    states.set(mode,{blocks,original,originalView:false,limit:18000});
    el(mode+'-preview').hidden=!blocks?.length;
    if(mode==='anon'){
      el('preview-original').hidden=!original.length;
      el('preview-original').setAttribute('aria-pressed','false');
      el('preview-protected').setAttribute('aria-pressed','true');
    }
    render(mode);
  }
  function clear(mode){states.delete(mode);el(mode+'-preview').hidden=true;el(mode+'-preview-text').replaceChildren();}
  for(const mode of ['anon','restore'])el(mode+'-preview-more').onclick=()=>{states.get(mode).limit+=18000;render(mode);};
  for(const [id,originalView] of [['preview-original',true],['preview-protected',false]])el(id).onclick=()=>{
    const state=states.get('anon');if(!state)return;state.originalView=originalView;
    el('preview-original').setAttribute('aria-pressed',String(originalView));el('preview-protected').setAttribute('aria-pressed',String(!originalView));render('anon');
  };
  globalThis.PreviewUI={set,clear};
})();
