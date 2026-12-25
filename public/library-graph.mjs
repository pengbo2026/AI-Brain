const labels={tool:'工具库',knowledge:'知识库',cognition:'认知库',information:'信息库'};
const el=(tag,text,cls)=>{const n=document.createElement(tag);if(text!=null)n.textContent=text;if(cls)n.className=cls;return n;};
const svg=(tag,attrs={})=>{const n=document.createElementNS('http://www.w3.org/2000/svg',tag);for(const [k,v] of Object.entries(attrs))n.setAttribute(k,v);return n;};
const modal=el('dialog',null,'library-graph');
modal.setAttribute('aria-labelledby','graphTitle');
const ambient=el('div',null,'graph-ambient');ambient.setAttribute('aria-hidden','true');
const bar=el('header',null,'graph-header'),brand=el('div',null,'graph-brand');
brand.append(el('span','AI BRAIN · RELATIONSHIP MAP','graph-kicker'),el('h2','数据图谱'));
const close=el('button','关闭图谱','graph-close');close.type='button';bar.append(brand,close);
const main=el('div',null,'graph-main'),stage=el('section',null,'graph-stage');
const glow=el('div',null,'graph-stage-glow');
const toolbar=el('div',null,'graph-toolbar'),search=el('input');
search.type='search';search.placeholder='搜索并定位条目';search.setAttribute('aria-label','搜索图谱条目');
const stageStatus=el('span','正在读取图谱…','graph-status');
toolbar.append(search,stageStatus);
const canvas=svg('svg',{class:'graph-canvas',viewBox:'0 0 1200 820',role:'img','aria-label':'可交互的数据关系图'});
const defs=svg('defs');
const gradient=svg('linearGradient',{id:'graphNodeGradient',x1:'0%',y1:'0%',x2:'100%',y2:'100%'});
gradient.append(svg('stop',{offset:'0%','stop-color':'#a79aff'}),svg('stop',{offset:'100%','stop-color':'#4d82d9'}));
defs.append(gradient);
const world=svg('g',{class:'graph-world'}),edgesLayer=svg('g'),nodesLayer=svg('g');
world.append(edgesLayer,nodesLayer);canvas.append(world);
canvas.prepend(defs);
const empty=el('div','这里还没有可展示的条目。','graph-empty');empty.hidden=true;
const tip=el('span','拖动节点 · 滚轮缩放 · 点击查看关系','graph-tip');
const zoombar=el('div',null,'graph-zoom');
const minus=el('button','−'),zoomLabel=el('span','100%'),plus=el('button','＋'),fit=el('button','适配画布');
for(const b of [minus,plus,fit])b.type='button';zoombar.append(minus,zoomLabel,plus,fit);
stage.append(glow,toolbar,canvas,empty,tip,zoombar);
const side=el('aside',null,'graph-side'),sideHead=el('header',null,'graph-side-head');
const sideTitle=el('div',null,'graph-side-title');sideTitle.append(el('small','GRAPH INSPECTOR'),el('h3','全库概览'));
const sideActions=el('div',null,'graph-side-actions');
const addRelation=el('button','＋ 新建关系','graph-add-relation');addRelation.type='button';
const reset=el('button','总览','graph-reset');reset.type='button';sideActions.append(addRelation,reset);sideHead.append(sideTitle,sideActions);
const summary=el('p','正在计算关系…','graph-summary');
const relationForm=el('form',null,'graph-relation-composer');relationForm.hidden=true;
const relationFormHead=el('header',null,'graph-relation-form-head');
const relationFormTitle=el('strong','新增结构关系');
const relationCancel=el('button','收起','graph-relation-cancel');relationCancel.type='button';relationFormHead.append(relationFormTitle,relationCancel);
const relationSubject=el('select'),relationType=el('select'),relationObject=el('select'),relationSource=el('select');
const relationEvidence=el('textarea');relationEvidence.rows=3;relationEvidence.maxLength=4000;relationEvidence.placeholder='写明关系依据，或粘贴能支持这条关系的原文片段';
const relationLocator=el('input');relationLocator.type='text';relationLocator.maxLength=1000;relationLocator.placeholder='原文位置（可选）';
function relationField(labelText,control){const field=el('label',null,'graph-relation-field');field.append(el('span',labelText),control);return field;}
const relationFormStatus=el('span',null,'graph-relation-form-status');relationFormStatus.setAttribute('role','status');
const relationSave=el('button','保存关系','graph-relation-save');relationSave.type='submit';
relationForm.append(relationFormHead,relationField('关系主体',relationSubject),relationField('关系类型',relationType),
  relationField('关系对象',relationObject),relationField('依据资料（可选）',relationSource),
  relationField('关系依据',relationEvidence),relationField('原文位置（可选）',relationLocator),relationFormStatus,relationSave);
const legend=el('div',null,'graph-legend');legend.append(el('span','来源关系','source'),el('span','结构化关系','semantic'),el('span','语义相似','similarity'));
const filter=el('input');filter.type='search';filter.placeholder='筛选条目';filter.setAttribute('aria-label','筛选条目列表');
const listTitle=el('div',null,'graph-list-title');listTitle.append(el('span','条目列表'),el('small'));
const list=el('div',null,'graph-list'),pager=el('footer',null,'graph-pager');
const prev=el('button','上一页'),next=el('button','下一页');for(const b of [prev,next])b.type='button';pager.append(prev,next);
side.append(sideHead,summary,relationForm,legend,filter,listTitle,list,pager);main.append(stage,side);
const live=el('p',null,'graph-live');live.setAttribute('role','status');live.setAttribute('aria-live','polite');
modal.append(ambient,bar,main,live);document.body.append(modal);
const s={nodes:[],edges:[],all:new Map(),points:new Map(),anchors:new Map(),vel:new Map(),width:1200,height:820,
  x:0,y:0,scale:1,frame:0,hover:null,drag:null,hubId:null,edgePaths:new Map(),running:false,dragged:null};
let bucket='',offset=0,focus=null,version=0,data={nodes:[],edges:[],connections:[],total:0},debounce,relationSources=[],editingRelation=null;
const pageSize=72,reduced=matchMedia('(prefers-reduced-motion: reduce)');
function setZoom(value,anchor){
  const scale=Math.max(.45,Math.min(2.4,value));
  if(anchor){s.x=anchor.x-(anchor.x-s.x)*scale/s.scale;s.y=anchor.y-(anchor.y-s.y)*scale/s.scale;}
  s.scale=scale;world.setAttribute('transform','translate('+s.x+' '+s.y+') scale('+scale+')');zoomLabel.textContent=Math.round(scale*100)+'%';
}
function fitGraph(){
  if(!s.nodes.length)return;
  const w=canvas.clientWidth,h=canvas.clientHeight,r={width:w,height:h},ps=[...s.points.values()],pad=88;
  const xs=ps.map(p=>p.x),ys=ps.map(p=>p.y),minX=Math.min(...xs),maxX=Math.max(...xs),minY=Math.min(...ys),maxY=Math.max(...ys);
  const scale=Math.min((r.width-pad*2)/Math.max(1,maxX-minX),(r.height-pad*2)/Math.max(1,maxY-minY),1.1);
  s.x=r.width/2-(minX+maxX)/2*scale;s.y=r.height/2-(minY+maxY)/2*scale;setZoom(scale);
}
function adjacent(id){return s.edges.filter(e=>e.source===id||e.target===id);}
function edgeKey(edge){return edge.id||edge.source+'\u0000'+edge.target+'\u0000'+edge.type;}
function edgeDraw(){
  const active=s.hover||focus;
  if(s.edgePaths.size!==s.edges.length){
    edgesLayer.replaceChildren();s.edgePaths.clear();
    for(const edge of s.edges){
      const key=edgeKey(edge),classes=['graph-edge'];
      classes.push(edge.type==='source'?'is-source':edge.type==='similarity'?'is-similarity':'is-semantic');
      if(edge.type==='semantic')classes.push('status-'+edge.review_status);
      const line=svg('line',{'data-source':edge.source,'data-target':edge.target,
        'data-edge-id':key,class:classes.join(' ')});
      const label=svg('title');label.textContent=edge.label||'关联';line.append(label);
      edgesLayer.append(line);s.edgePaths.set(key,line);
    }
  }
  for(const edge of s.edges){
    const line=s.edgePaths.get(edgeKey(edge));
    const a=s.points.get(edge.source),b=s.points.get(edge.target);if(!a||!b)continue;
    const lit=!active||((edge.source===active||edge.target===active));
    const dx=b.x-a.x,dy=b.y-a.y,length=Math.max(1,Math.hypot(dx,dy));
    const inset=15;
    line.setAttribute('x1',a.x+dx/length*inset);line.setAttribute('y1',a.y+dy/length*inset);
    line.setAttribute('x2',b.x-dx/length*inset);line.setAttribute('y2',b.y-dy/length*inset);
    line.classList.toggle('lit',lit);line.classList.toggle('dim',!lit);
  }
}
function nodeDraw(){
  nodesLayer.replaceChildren();const active=s.hover||focus,near=active?new Set(adjacent(active).flatMap(e=>[e.source,e.target])):null;
  s.nodes.forEach(n=>{
    const p=s.points.get(n.data_id);if(!p)return;
    const g=svg('g',{transform:'translate('+p.x+' '+p.y+')',class:'graph-node '+
      (n.data_id===s.hubId?'is-hub ':'')+(n.data_id===focus?'selected ':'')+(!near||near.has(n.data_id)?'lit':'dim'),
      'data-id':n.data_id,tabindex:'0',role:'button','aria-label':n.title,'aria-pressed':String(n.data_id===focus)});
    const core=svg('circle',{class:'node-core',r:12});
    const title=Array.from(n.title||'未命名条目');
    const name=svg('text',{class:'node-label','text-anchor':'middle',y:34});name.textContent=title.length>22?title.slice(0,21).join('')+'…':title.join('');
    const tag=svg('text',{class:'node-tag','text-anchor':'middle',y:48});tag.textContent=n.group_name||labels[bucket];
    const accessible=svg('title');accessible.textContent=n.title+(n.summary?'\n'+n.summary:'');
    g.append(core,name,tag,accessible);
    g.onpointerenter=()=>{s.hover=n.data_id;highlight();};
    g.onpointerleave=()=>{if(s.drag?.id!==n.data_id){s.hover=null;highlight();}};
    g.onpointerdown=e=>dragStart(e,n.data_id,g);
    g.onclick=e=>{if(!s.drag?.moved&&e.detail<2)choose(n.data_id);};
    g.onkeydown=e=>{if(e.key==='Enter'||e.key===' '){e.preventDefault();choose(n.data_id);}};
    nodesLayer.append(g);
  });
}
function highlight(){
  const active=s.hover||focus,near=active?new Set(adjacent(active).flatMap(e=>[e.source,e.target])):null;
  for(const edge of edgesLayer.querySelectorAll('.graph-edge')){
    const connected=!near||near.has(edge.dataset.source)&&near.has(edge.dataset.target);
    edge.classList.toggle('lit',connected);edge.classList.toggle('dim',!connected);
  }
  for(const node of nodesLayer.querySelectorAll('.graph-node')){
    const connected=!near||near.has(node.dataset.id);
    node.classList.toggle('lit',connected);node.classList.toggle('dim',!connected);
    node.classList.toggle('selected',node.dataset.id===focus);
  }
}
function resolveNodeOverlaps(){
  const minimumDistance=44;
  for(let i=0;i<s.nodes.length;i++){
    const first=s.nodes[i],a=s.points.get(first.data_id);
    if(!a)continue;
    for(let j=i+1;j<s.nodes.length;j++){
      const second=s.nodes[j],b=s.points.get(second.data_id);
      if(!b)continue;
      let dx=b.x-a.x,dy=b.y-a.y,distance=Math.hypot(dx,dy);
      if(distance>=minimumDistance)continue;
      if(distance<.001){const angle=(i+1)*2.399;dx=Math.cos(angle);dy=Math.sin(angle);distance=1;}
      const push=minimumDistance-distance,ux=dx/distance,uy=dy/distance;
      const move=(node,point,shift)=>{
        point.x+=ux*shift;point.y+=uy*shift;
        const anchor=s.anchors.get(node.data_id);
        if(anchor){anchor.x+=ux*shift;anchor.y+=uy*shift;}
      };
      if(s.drag?.id===first.data_id)move(second,b,push);
      else if(s.drag?.id===second.data_id)move(first,a,-push);
      else{move(first,a,-push*.5);move(second,b,push*.5);}
    }
  }
}
function simulate(){
  cancelAnimationFrame(s.frame);s.running=true;s.edgePaths.clear();edgesLayer.replaceChildren();
  const center={x:s.width/2,y:s.height/2};
  const degree=new Map(s.nodes.map(node=>[node.data_id,adjacent(node.data_id).length]));
  const ordered=[...s.nodes].sort((a,b)=>degree.get(b.data_id)-degree.get(a.data_id)||a.title.localeCompare(b.title));
  const hub=ordered[0];
  s.hubId=hub?.data_id||null;
  s.nodes.forEach(node=>{if(!s.vel.has(node.data_id))s.vel.set(node.data_id,{x:0,y:0});});
  if(hub)s.points.set(hub.data_id,center);
  ordered.slice(1).forEach((node,index)=>{
    const ring=Math.floor(index/9),slot=index%9,count=Math.min(9,ordered.length-1-ring*9);
    const radius=Math.min(s.height*.31,Math.min(180+s.height*.105*ring,s.width*.35));
    const angle=-Math.PI/2+slot*2*Math.PI/Math.max(1,count)+(ring%2)*.28;
    s.points.set(node.data_id,{x:center.x+Math.cos(angle)*radius,y:center.y+Math.sin(angle)*radius});
  });
  resolveNodeOverlaps();
  s.anchors=new Map([...s.points].map(([id,point])=>[id,{x:point.x,y:point.y}]));
  fitGraph();
  edgeDraw();nodeDraw();
  const driftFactor=reduced.matches?0.72:1;
  let lastFrame=0;
  const tick=time=>{
    if(!s.running||!modal.open)return;
    if(time-lastFrame<32){s.frame=requestAnimationFrame(tick);return;}
    const delta=Math.min(.04,(time-lastFrame)/1000||.016)*60;lastFrame=time;
    s.nodes.forEach((node,index)=>{
      if(s.drag?.id===node.data_id)return;
      const id=node.data_id,p=s.points.get(id),anchor=s.anchors.get(id),v=s.vel.get(id);
      if(!p||!anchor||!v)return;
      const phase=index*2.399963229728653;
      v.x+=(anchor.x-p.x)*.0015*delta+Math.sin(time*.00062+phase)*.005*delta*driftFactor;
      v.y+=(anchor.y-p.y)*.0015*delta+Math.cos(time*.00053+phase*1.37)*.005*delta*driftFactor;
    });
    for(const node of s.nodes){
      if(s.drag?.id===node.data_id)continue;
      const p=s.points.get(node.data_id),v=s.vel.get(node.data_id);
      v.x*=.94;v.y*=.94;
      const speed=Math.hypot(v.x,v.y);if(speed>.34){v.x*=.34/speed;v.y*=.34/speed;}
      p.x=Math.max(60,Math.min(s.width-60,p.x+v.x*delta));p.y=Math.max(70,Math.min(s.height-70,p.y+v.y*delta));
    }
    resolveNodeOverlaps();
    edgeDraw();
    for(const node of s.nodes){const p=s.points.get(node.data_id);nodesLayer.querySelector('[data-id="'+CSS.escape(node.data_id)+'"]')?.setAttribute('transform','translate('+p.x+' '+p.y+')');}
    s.frame=requestAnimationFrame(tick);
  };
  s.frame=requestAnimationFrame(tick);
}
function dragStart(event,id,group){
  if(event.button!==0)return;event.preventDefault();group.setPointerCapture(event.pointerId);
  const p=s.points.get(id),r=canvas.getBoundingClientRect();
  s.drag={id,group,sx:event.clientX,sy:event.clientY,ox:p.x-(event.clientX-r.left-s.x)/s.scale,
    oy:p.y-(event.clientY-r.top-s.y)/s.scale,moved:false};
  group.onpointermove=dragMove;group.onpointerup=dragEnd;group.onpointercancel=dragEnd;
}
function dragMove(event){
  const d=s.drag;if(!d)return;if(Math.hypot(event.clientX-d.sx,event.clientY-d.sy)>4)d.moved=true;
  const r=canvas.getBoundingClientRect(),p={x:(event.clientX-r.left-s.x)/s.scale+d.ox,y:(event.clientY-r.top-s.y)/s.scale+d.oy};
  p.x=Math.max(60,Math.min(s.width-60,p.x));p.y=Math.max(70,Math.min(s.height-70,p.y));
  s.points.set(d.id,p);s.anchors.set(d.id,{x:p.x,y:p.y});s.vel.set(d.id,{x:0,y:0});resolveNodeOverlaps();
  for(const node of s.nodes){const point=s.points.get(node.data_id);nodesLayer.querySelector('[data-id="'+CSS.escape(node.data_id)+'"]')?.setAttribute('transform','translate('+point.x+' '+point.y+')');}
  edgeDraw();
}
function dragEnd(){const d=s.drag;if(!d)return;d.group.onpointermove=null;d.group.onpointerup=null;d.group.onpointercancel=null;
  s.drag={id:d.id,moved:d.moved};setTimeout(()=>{if(s.drag?.id===d.id)s.drag=null;},0);}
const relationStatusLabels={candidate:'待审核',confirmed:'已确认',disputed:'有争议',rejected:'已拒绝'};
const relationOriginLabels={manual:'人工建立',analysis_agent:'Agent 提议',import:'导入'};
function relationOptionLabel(item){return (labels[item.bucket]||'资料')+' · '+item.title;}
function setSelectOptions(select,items,placeholder,selectedValue=''){
  select.replaceChildren();
  const first=el('option',placeholder);first.value='';select.append(first);
  for(const item of items){const option=el('option',relationOptionLabel(item));option.value=item.data_id;select.append(option);}
  select.value=selectedValue;
}
function graphRelationNodes(){return [...new Map([...data.nodes,...(data.connections||[])].map(node=>[node.data_id,node])).values()];}
async function loadRelationSources(){
  if(relationSources.length)return;
  try{const response=await fetch('/api/library/relation-sources');const payload=await response.json();
    if(!response.ok)throw Error(payload.error||'来源资料暂时无法读取。');relationSources=payload.items||[];
  }catch(error){relationFormStatus.textContent=error.message;}
}
async function openRelationForm(edge=null){
  editingRelation=edge?{id:edge.id,updated_at:edge.updated_at}:null;
  relationFormTitle.textContent=edge?'修改结构关系':'新增结构关系';
  relationSave.textContent=edge?'保存修改':'保存关系';relationFormStatus.textContent='';
  await loadRelationSources();
  const subjects=graphRelationNodes().filter(node=>node.bucket===bucket);
  const allNodes=graphRelationNodes();
  const relationTypes=Object.entries(data.relation_types||{});
  relationType.replaceChildren();
  for(const [value,label] of relationTypes){const option=el('option',label);option.value=value;relationType.append(option);}
  setSelectOptions(relationSubject,subjects,'选择关系主体',edge?.source||focus||subjects[0]?.data_id||'');
  relationSubject.disabled=Boolean(edge);
  const currentSubject=relationSubject.value;
  setSelectOptions(relationObject,allNodes.filter(node=>node.data_id!==currentSubject),'选择关系对象',edge?.target||'');
  setSelectOptions(relationSource,relationSources.map(item=>({...item,bucket:'information'})),'不关联具体来源',edge?.evidence_data_id||'');
  relationType.value=edge?Object.keys(data.relation_types||{}).find(key=>(data.relation_types||{})[key]===edge.label)||'related_to':'related_to';
  relationEvidence.value=edge?.evidence_text||'';relationLocator.value=edge?.source_locator||'';
  relationForm.hidden=false;relationEvidence.focus();
}
function closeRelationForm(){relationForm.hidden=true;editingRelation=null;relationFormStatus.textContent='';}
async function saveLibraryRelation(event){
  event.preventDefault();
  const subjectDataId=relationSubject.value,objectDataId=relationObject.value;
  if(!subjectDataId||!objectDataId){relationFormStatus.textContent='请先选择关系主体和关系对象。';return;}
  relationSave.disabled=true;relationFormStatus.textContent='正在保存关系…';
  const body={subject_data_id:subjectDataId,object_data_id:objectDataId,relation_type:relationType.value,
    evidence_data_id:relationSource.value||null,evidence_text:relationEvidence.value,source_locator:relationLocator.value};
  const editing=editingRelation;
  try{
    const response=await fetch('/api/library/'+bucket+'/relations'+(editing?'/'+encodeURIComponent(editing.id):''),{
      method:editing?'PATCH':'POST',headers:{'content-type':'application/json'},
      body:JSON.stringify(editing?{...body,action:'edit',updated_at:editing.updated_at}:body)});
    const payload=await response.json();if(!response.ok)throw Error(payload.error||'关系保存失败。');
    focus=subjectDataId;closeRelationForm();stageStatus.textContent=editing?'关系修改已保存。':'关系已保存并标记为人工确认。';await load();
  }catch(error){relationFormStatus.textContent=error.message;}
  finally{relationSave.disabled=false;}
}
async function updateRelationReview(edge,action){
  try{
    const response=await fetch('/api/library/'+edge.subject_bucket+'/relations/'+encodeURIComponent(edge.id),{
      method:'PATCH',headers:{'content-type':'application/json'},
      body:JSON.stringify({action,updated_at:edge.updated_at})});
    const payload=await response.json();if(!response.ok)throw Error(payload.error||'关系审核失败。');
    stageStatus.textContent='关系状态已更新。';await load();
  }catch(error){stageStatus.textContent=error.message;}
}
function renderList(){
  const q=filter.value.trim().toLocaleLowerCase(),matches=data.nodes.filter(n=>!q||(n.title+' '+(n.summary||'')+' '+(n.group_name||'')).toLocaleLowerCase().includes(q));
  list.replaceChildren();listTitle.lastElementChild.textContent=matches.length+' 条';
  for(const n of matches){const b=el('button',null,'graph-list-item'+(n.data_id===focus?' active':''));b.type='button';b.dataset.id=n.data_id;
    b.append(el('span',Array.from((n.title||'？').trim())[0],'graph-list-glyph'));
    const copy=el('span',null,'graph-list-copy');copy.append(el('strong',n.title),el('small',n.group_name||'未分类条目'));
    b.append(copy,el('span',String(adjacent(n.data_id).length),'graph-list-count'));
    b.onclick=()=>focusNode(n.data_id);b.onpointerenter=()=>{s.hover=n.data_id;highlight();};b.onpointerleave=()=>{s.hover=null;highlight();};list.append(b);}
  if(!matches.length)list.append(el('p','没有匹配条目。','graph-empty-list'));
}
function overview(){
  sideTitle.lastElementChild.textContent='全库概览';
  summary.textContent=(data.total||0)+' 个条目 · '+data.edges.length+' 条关系 · 当前展示 '+data.nodes.length+' 个节点';
  reset.hidden=true;renderList();
}
function inspect(id){
  const node=s.all.get(id),edges=adjacent(id);
  sideTitle.lastElementChild.textContent=node?.title||'条目详情';
  summary.textContent=node?.summary||'暂无条目摘要。';reset.hidden=false;list.replaceChildren();
  for(const edge of edges){
    const otherId=edge.source===id?edge.target:edge.source,other=s.all.get(otherId);if(!other)continue;
    const entry=el('article',null,'graph-relation-entry '+(edge.type==='semantic'?'is-structured':''));
    const link=el('button',null,'graph-relation-target');link.type='button';
    const direction=edge.source===id?node.title+' → '+edge.label+' → '+other.title:other.title+' → '+edge.label+' → '+node.title;
    link.append(el('span',edge.label||'关联','relation-kind'),el('strong',other.title),
      el('small',(labels[other.bucket]||'库外来源')+' · '+(other.group_name||'未分类')));
    link.setAttribute('aria-label',direction);link.onclick=()=>focusNode(otherId);entry.append(link);
    if(edge.type==='similarity'&&edge.score!=null)entry.append(el('small','语义相似度 '+Math.round(edge.score*100)+'%','graph-relation-meta'));
    if(edge.type==='semantic'){
      const statusLabel=relationStatusLabels[edge.review_status]||'状态未知';
      const status=el('span',statusLabel+(edge.stale?' · 关联版本已更新':''),'graph-relation-status status-'+edge.review_status+(edge.stale?' is-stale':''));
      entry.append(status,el('p',edge.evidence_text||'未记录关系依据。','graph-relation-evidence'));
      const metadata=el('div',null,'graph-relation-meta');
      metadata.append(el('span',relationOriginLabels[edge.origin]||'来源未记录'));
      if(edge.confidence!=null)metadata.append(el('span','置信度 '+Math.round(edge.confidence*100)+'%'));
      if(edge.review_note)metadata.append(el('span',edge.review_note));
      if(edge.evidence_title){
        const sourceLink=el('a','打开依据资料 ↗','graph-relation-source');
        sourceLink.href='/?tab=library&data_id='+encodeURIComponent(edge.evidence_data_id);sourceLink.target='_blank';sourceLink.rel='noopener';
        metadata.append(sourceLink);
      }
      if(edge.source_locator)metadata.append(el('span','原文位置：'+edge.source_locator));
      entry.append(metadata);
      const actions=el('div',null,'graph-relation-actions');
      if(edge.subject_bucket===bucket){const edit=el('button','修改关系');edit.type='button';edit.onclick=()=>void openRelationForm(edge);actions.append(edit);}
      if(edge.review_status==='candidate'||edge.review_status==='disputed'){
        const confirm=el('button','确认关系','is-primary');confirm.type='button';confirm.onclick=()=>void updateRelationReview(edge,'confirm');actions.append(confirm);
        const reject=el('button','拒绝');reject.type='button';reject.onclick=()=>void updateRelationReview(edge,'reject');actions.append(reject);
      }else if(edge.review_status==='confirmed'){
        const dispute=el('button','标记争议');dispute.type='button';dispute.onclick=()=>void updateRelationReview(edge,'dispute');actions.append(dispute);
      }
      if(actions.childElementCount)entry.append(actions);
    }
    list.append(entry);
  }
  if(!list.childElementCount)list.append(el('p','暂无已记录或推测的关联。','graph-empty-list'));
}
function focusNode(id){
  focus=id;s.hover=null;
  if(!s.points.has(id)&&s.all.has(id)){
    const node=s.all.get(id),index=s.nodes.length,angle=index*2.399963,radius=90+38*Math.sqrt(index);
    s.nodes.push(node);s.points.set(id,{x:s.width/2+Math.cos(angle)*radius,y:s.height/2+Math.sin(angle)*radius});s.vel.set(id,{x:0,y:0});
    nodeDraw();edgeDraw();
  }
  renderList();inspect(id);highlight();
  const p=s.points.get(id);if(p){const r=canvas.getBoundingClientRect(),scale=Math.max(1,s.scale);s.x=r.width/2-p.x*scale;s.y=r.height/2-p.y*scale;setZoom(scale);}
}
function choose(id){focus=focus===id?null:id;if(focus)focusNode(focus);else{renderList();overview();highlight();}}
function initialize(payload){
  data=payload;s.nodes=[...(payload.nodes||[]),...(payload.connections||[]).slice(0,48)];s.edges=payload.edges||[];s.edgePaths.clear();edgesLayer.replaceChildren();
  addRelation.disabled=!(payload.nodes||[]).length;
  s.all=new Map([...s.nodes,...(payload.connections||[])].map(n=>[n.data_id,n]));
  s.points=new Map();s.anchors=new Map();s.vel=new Map();
  s.nodes.forEach((n,i)=>{const angle=i*2.399963,r=90+38*Math.sqrt(i);s.points.set(n.data_id,{x:s.width/2+Math.cos(angle)*r,y:s.height/2+Math.sin(angle)*r});s.vel.set(n.data_id,{x:0,y:0});});
  if(focus&&!s.all.has(focus))focus=null;
  renderList();focus?inspect(focus):overview();empty.hidden=(payload.nodes||[]).length>0;canvas.hidden=!s.nodes.length;simulate();
}
async function load(){
  const token=++version,p=new URLSearchParams({offset:String(offset)});if(focus)p.set('focus',focus);
  stageStatus.textContent='正在整理条目关系…';stage.classList.add('loading');prev.disabled=next.disabled=true;
  try{const r=await fetch('/api/library/'+bucket+'/graph?'+p),payload=await r.json();if(!r.ok)throw Error(payload.error||'图谱暂时不可用。');
    if(token!==version)return;
    s.width=canvas.clientWidth;s.height=canvas.clientHeight;
    canvas.setAttribute('viewBox','0 0 '+s.width+' '+s.height);
    initialize(payload);stageStatus.textContent=(payload.total||0)+' 个条目 · '+(payload.edges||[]).length+' 条关系';
    prev.disabled=offset===0;next.disabled=offset+(payload.nodes||[]).length>=(payload.total||0);
  }catch(error){if(token===version){stageStatus.textContent=error.message;empty.hidden=false;canvas.hidden=true;}}
  finally{if(token===version)stage.classList.remove('loading');}
}
function zoomStep(delta){const r=stage.getBoundingClientRect();setZoom(s.scale+delta,{x:r.width/2,y:r.height/2});}
addRelation.onclick=()=>void openRelationForm();
relationCancel.onclick=closeRelationForm;
relationForm.addEventListener('submit',saveLibraryRelation);
relationSubject.onchange=()=>{
  if(editingRelation)return;
  const currentValue=relationObject.value;
  setSelectOptions(relationObject,graphRelationNodes().filter(node=>node.data_id!==relationSubject.value),'选择关系对象',currentValue);
};minus.onclick=()=>zoomStep(-.15);plus.onclick=()=>zoomStep(.15);fit.onclick=fitGraph;
reset.onclick=()=>{focus=null;s.hover=null;renderList();overview();highlight();};
prev.onclick=()=>{offset=Math.max(0,offset-pageSize);focus=null;void load();};
next.onclick=()=>{offset+=pageSize;focus=null;void load();};
filter.oninput=renderList;
search.oninput=()=>{clearTimeout(debounce);debounce=setTimeout(()=>{const q=search.value.trim().toLocaleLowerCase();
  const match=data.nodes.find(n=>(n.title+' '+(n.summary||'')+' '+(n.group_name||'')).toLocaleLowerCase().includes(q));
  if(match)focusNode(match.data_id);else if(!q){focus=null;renderList();overview();highlight();}else stageStatus.textContent='当前页未找到，可在右侧列表筛选。';},100);};
canvas.onwheel=e=>{e.preventDefault();const r=stage.getBoundingClientRect();setZoom(s.scale*(e.deltaY<0?1.08:.92),{x:e.clientX-r.left,y:e.clientY-r.top});};
let pan=null;
canvas.onpointerdown=e=>{if(e.target.closest('.graph-node')||e.button!==0)return;pan={x:e.clientX,y:e.clientY,tx:s.x,ty:s.y};canvas.setPointerCapture(e.pointerId);canvas.classList.add('panning');};
canvas.onpointermove=e=>{if(!pan)return;s.x=pan.tx+e.clientX-pan.x;s.y=pan.ty+e.clientY-pan.y;setZoom(s.scale);};
const stopPan=()=>{pan=null;canvas.classList.remove('panning');};canvas.onpointerup=stopPan;canvas.onpointercancel=stopPan;
close.onclick=()=>modal.close();modal.addEventListener('close',()=>{version++;s.running=false;cancelAnimationFrame(s.frame);});
modal.addEventListener('click',e=>{if(e.target===modal)modal.close();});
modal.addEventListener('keydown',e=>{if(e.key==='Escape'){modal.close();return;}if(e.target.matches('input'))return;if(e.key==='+'||e.key==='=')zoomStep(.1);if(e.key==='-')zoomStep(-.1);});
window.addEventListener('resize',()=>{
  if(!modal.open)return;
  s.width=canvas.clientWidth;s.height=canvas.clientHeight;
  canvas.setAttribute('viewBox','0 0 '+s.width+' '+s.height);
  fitGraph();
});
for(const button of document.querySelectorAll('[data-library-graph]'))button.onclick=()=>{
  bucket=button.dataset.libraryGraph;offset=0;focus=null;search.value='';filter.value='';brand.lastElementChild.textContent=labels[bucket]+' · 数据图谱';
  empty.hidden=true;canvas.hidden=false;modal.showModal();void load();
};
