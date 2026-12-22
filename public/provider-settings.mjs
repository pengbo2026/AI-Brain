const byId=id=>document.getElementById(id);
const panel=byId('panel-settings'), editor=byId('providerEditor'), library=byId('providerLibrary');
const fields=editor.elements, status=byId('providerStatus');
const scopes={chat:'AI 智库',analysis:'知识与工具分析',cognition:'认知提炼'};
const presets={openai:{name:'OpenAI 官方',website:'https://openai.com',endpoint:'https://api.openai.com/v1',protocol:'responses'},
  deepseek:{name:'DeepSeek 官方',website:'https://www.deepseek.com',endpoint:'https://api.deepseek.com',protocol:'chat'}};
let scope='chat', state, draft, generation=0, busy=false;
function message(text,error=false){status.textContent=text;status.classList.toggle('ps-error',error);}
async function request(operation='',body) {
  const response=await fetch('/api/think/providers/'+scope+(operation?'/'+operation:''),body?{method:'POST',headers:{'Content-Type':'application/json'},body:JSON.stringify(body)}:{cache:'no-store'});
  const result=await response.json();
  if(!response.ok)throw Error(result.error || '无法读取供应商配置。');
  return result;
}
function node(tag,text,cls=''){const n=document.createElement(tag);n.textContent=text;n.className=cls;return n;}
function action(text,handler,cls=''){const b=node('button',text,cls);b.type='button';b.onclick=handler;return b;}
function showList(){
  draft=null; editor.reset();fields.key.value=''; editor.hidden=true;library.hidden=false;
  byId('analysisDeployment').hidden=scope!=='analysis';
  byId('providerMcp').hidden=scope!=='chat';
}
function render(data){
  state=data; showList();
  const rows=byId('providerRows');rows.replaceChildren();
  if(scope==='chat' && !data.providers.length)rows.append(node('p','AI 智库还没有独立模型配置。添加一个模型接口后即可开始对话。','ps-empty'));
  for(const p of data.providers){
    const row=node('article','','ps-row'), active=p.id===data.activeId;
    row.classList.toggle('is-active',active);
    const avatar=node('span',p.id==='deployment'?'◇':Array.from(p.name)[0],'ps-avatar');avatar.setAttribute('aria-hidden','true');
    const info=node('div','','ps-info'), title=node('h4',p.name);
    if(active)title.append(node('small','已启用'));
    info.append(title,node('p',[p.model,p.protocol==='responses'?'Responses':'Chat Completions',p.hasKey?'已配置密钥':'待配置密钥'].filter(Boolean).join(' · ')));
    if(p.note)info.append(node('p',p.note));
    const controls=node('div','','ps-actions');
    if(!active)controls.append(action('启用',()=>run(async()=>{render(await request('activate',{id:p.id}));message('已启用，下次模型调用生效。');})));
    if(p.id!=='deployment'){
      controls.append(action('编辑',()=>edit(p)));
      controls.append(action('删除',()=>{
        const consequence=active && scope==='chat'?'删除后 AI 智库将暂时没有可用模型。':'此操作不可撤销。';
        if(confirm('删除供应商「'+p.name+'」？'+consequence))run(async()=>{
          render(await request('remove',{id:p.id}));
          message(active && scope==='chat'?'已删除供应商，AI 智库当前没有启用模型。':'已删除供应商。');
        });
      }));
    } else if(scope!=='chat'){
      controls.append(action('编辑副本',()=>run(async()=>{
        const copied=await request('copy',{id:p.id});
        render(copied);
        const profile=copied.providers.find(item=>item.id===copied.copiedId);
        if(!profile)throw Error('独立配置已创建，但无法打开编辑页面。');
        edit(profile);
      },'正在创建可编辑配置…')));
    }
    row.append(avatar,info,controls);rows.append(row);
  }
  if(scope==='chat') document.dispatchEvent(new Event('agent-settings'));
  if(scope==='analysis')document.dispatchEvent(new Event('provider-analysis-changed'));
}
function lock(value){
  busy=value;
  for(const el of [panel.querySelector('.provider-scopes'),library,editor])el.inert=value;
  panel.setAttribute('aria-busy',String(value));
}
async function run(work,progress=''){
  if(busy)return;
  lock(true);message(progress);
  try{await work();}catch(e){message(e.message,true);}finally{lock(false);}
}
async function load(){
  const version=++generation;
  byId('updatePanel').hidden=scope!=='updates';
  byId('modelSettings').hidden=scope==='updates';
  if(scope==='updates')return;
  state=null;showList();message('正在读取供应商…');
  byId('providerScopeLabel').textContent=scopes[scope]+'使用的模型接口';
  byId('providerRows').replaceChildren();byId('providerAdd').disabled=true;byId('providerRetry').hidden=true;
  try{
    const data=await request();
    if(version!==generation)return;
    render(data);message('');byId('providerAdd').disabled=false;
  }catch(e){if(version===generation){message(e.message,true);byId('providerRetry').hidden=false;}}
}
function fillModels(models,chosen){
  fields.model.replaceChildren(new Option('请选择默认模型',''));
  for(const id of models)fields.model.add(new Option(id,id));
  fields.model.value=models.includes(chosen)?chosen:models[0]||'';
}
function edit(p=null){
  byId('analysisDeployment').hidden=true;library.hidden=true;editor.hidden=false;
  editor.reset();draft=p;message('');
  for(const name of ['name','note','website','endpoint'])fields.namedItem(name).value=p?.[name]||'';
  fields.protocol.value=p?.protocol || (scope==='chat'?'chat':'responses');
  fields.protocol.disabled=scope!=='chat';fields.preset.querySelector('[value=deepseek]').disabled=scope!=='chat';
  fields.key.required=!p?.hasKey;fields.key.placeholder=p?.hasKey?'已保存，留空沿用当前地址的密钥':'输入供应商提供的密钥';
  fillModels(p?.models||[],p?.model);byId('providerManualRow').hidden=true;byId('providerModelId').value='';
  byId('providerEditorTitle').textContent=p?'编辑供应商':'添加供应商';
  byId('providerEditorScope').textContent=scopes[scope];byId('providerSave').textContent=p?'保存':'添加';
  fields.namedItem('name').focus();
}
function values(){
  const body=Object.fromEntries(new FormData(editor));
  return {...body,id:draft?.id,protocol:fields.protocol.value,models:[...fields.model.options].map(o=>o.value).filter(Boolean)};
}
fields.preset.onchange=()=>{
  const template=presets[fields.preset.value];if(!template)return;
  if(fields.endpoint.value!==template.endpoint){fields.key.value='';fillModels([],'');}
  for(const [key,value] of Object.entries(template))fields.namedItem(key).value=value;
};
fields.endpoint.oninput=()=>{fields.key.required=!draft?.hasKey || fields.endpoint.value.trim().replace(/\/+$/,'')!==draft.endpoint;};
byId('providerAdd').onclick=()=>edit();
byId('providerCancel').onclick=byId('providerBack').onclick=()=>{showList();message('');byId('providerAdd').focus();};
byId('providerRetry').onclick=load;
byId('providerManual').onclick=()=>{byId('providerManualRow').hidden=false;byId('providerModelId').focus();};
function addModel(){
  const input=byId('providerModelId'), id=input.value.trim();if(!id){input.focus();return;}
  if(![...fields.model.options].some(o=>o.value===id))fields.model.add(new Option(id,id));
  fields.model.value=id;input.value='';byId('providerManualRow').hidden=true;fields.model.focus();
}
byId('providerModelAdd').onclick=addModel;
byId('providerModelId').onkeydown=e=>{if(e.key==='Enter'){e.preventDefault();addModel();}};
byId('providerFetch').onclick=()=>run(async()=>{
  const result=await request('models',values());
  fillModels([...new Set([...values().models,...result.models])],fields.model.value);
  message('已获取 '+result.models.length+' 个模型。');
},'正在获取模型列表…');
byId('providerTest').onclick=()=>run(async()=>{await request('test',values());message('连接成功，所选模型已返回文本。');},'正在使用简短消息测试模型…');
editor.onsubmit=e=>{e.preventDefault();const body=values();run(async()=>{
  render(await request('save',body));message('供应商已保存。'+(state.activeId===body.id?'':'点击「启用」即可切换。'));
});};
for(const tab of panel.querySelectorAll('[data-scope]'))tab.onclick=()=>{
  if(busy || scope===tab.dataset.scope)return;
  scope=tab.dataset.scope;
  for(const button of panel.querySelectorAll('[data-scope]'))button.setAttribute('aria-pressed',String(button===tab));
  load();
};
function visit(){if(document.body.dataset.page==='settings' && !busy)load();}
new MutationObserver(visit).observe(document.body,{attributes:true,attributeFilter:['data-page']});
visit();
