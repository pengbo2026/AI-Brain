const $=id=>document.getElementById(id);
const ui=(tag,text,cls='')=>{const node=document.createElement(tag);node.className=cls;if(text!=null)node.textContent=text;return node;};
function action(text,fn) {
  const b=ui('button',text,'agent-button');b.type='button';
  b.onclick=async()=>{
    b.disabled=true;
    try{await fn();}catch(e){($('thinkDialog').open ? $('taskFeedback') : $('agentFeedback')).textContent=e.message;}
    finally{b.disabled=false;}
  };
  return b;
}
function check(title,description,enabled,fn) {
  const row=ui('label',null,'agent-check'),box=ui('input'),copy=ui('span',null,'agent-check-copy');
  box.type='checkbox';box.checked=enabled;
  box.onchange=async()=>{
    box.disabled=true;
    try {await fn(box.checked);} catch(e){box.checked=!box.checked;$('agentFeedback').textContent=e.message;}
    finally {box.disabled=false;}
  };
  copy.append(ui('strong',title),ui('small',description));
  row.append(box,copy);return row;
}
export function configureAgent(api) {
  const editor=$('agentEditor'), f=editor.elements,feedback=$('agentFeedback');
  let editing;
  const post=(path,body)=>api('agent/'+path,'POST',body);
  function transport() {
    const http=f.transport.value==='http';
    for(const input of [f.url,f.token])input.parentElement.hidden=!http;
    for(const input of [f.command,f.args])input.parentElement.hidden=http;
    f.url.required=http; f.command.required=!http;
  }
  function edit(item={}) {
    editing=item.id;editor.reset();editor.hidden=false;f.transport.value=item.type||'http';
    f.serviceName.value=item.name||'';f.url.value=item.url||'';f.command.value=item.command||'';
    f.args.value=(item.args||[]).join('\n');transport();f.serviceName.focus();
  }
  function render({host,servers,permissions,groups}) {
    $('agentHost').textContent=host.online ? `已连接 · ${host.administrator?'Windows 管理员模式':'普通用户模式'} · ${host.workspace}` : '本机离线 · 通过「启动 AI Brain.bat」连接 Windows';
    $('agentHost').classList.toggle('online',host.online);
    const sections=[
      {title:'工作区文件',hint:'决定 AI 智库能查看或修改哪些工作区内容。',items:[
        ['filesRead','读取文件','搜索文件、列出目录并查看文件内容。'],
        ['filesWrite','新建或修改文件','新建文件、编辑内容、覆盖文件或创建目录。'],
      ]},
      {title:'本机操作',hint:'仅在你勾选“使用本机”后提供给对话使用。',items:[
        ['program','运行本机程序','启动本机应用或命令行程序。'],
        ['screenRead','读取屏幕与窗口','查看前台窗口控件或识别屏幕文字。'],
        ['desktopControl','控制鼠标与键盘','点击、输入文字、滚动或发送按键。'],
        ['browser','操作独立浏览器','打开网页并读取或操作独立浏览器页面。'],
      ]},
      {title:'技能与外接服务',hint:'管理对话所选的 Skill 与已启用 MCP 服务。',items:[
        ['skillRead','读取 Skill 内容','将你选择的 Skill 指令和参考内容提供给模型。'],
        ['skillRun','运行 Skill 脚本','执行所选 Skill 文件夹中的脚本。'],
        ['mcp','调用外接 MCP','连接已启用的服务并调用它提供的工具。'],
      ]},
      {title:'AI Brain 数据',hint:'只在当前消息明确提出时，直接处理四库资料。删除后可在智库中恢复，原件会保留。',items:[
        ['write','修改 AI Brain 资料与对话','允许智库直接新增、编辑或移除四库条目。关闭后，智库只能读取资料。'],
      ]},
    ];
    const rights=$('agentRights');rights.replaceChildren();
    for(const section of sections){
      const group=ui('section',null,'agent-rights-section');
      group.append(ui('h4',section.title),ui('p',section.hint));
      for(const [key,title,description] of section.items){
        if(!Object.hasOwn(groups,key))continue;
        group.append(check(title,description,permissions[key],async enabled=>{
          await post('permission',{group:key,enabled});feedback.textContent=title+(enabled?'已开启':'已关闭');
        }));
      }
      rights.append(group);
    }
    const elevation=ui('section',null,'agent-elevation');
    elevation.append(ui('h4','Windows 管理员模式'),ui('p',host.administrator
      ? '本机执行器正在以 Windows 管理员身份运行。关闭本机执行器窗口后，重新运行启动文件即可回到普通权限。'
      : '仅提升 Windows 本机执行器。点击后会出现 Windows 安全确认，允许后本机程序、技能脚本、桌面操作及本机 MCP 子进程可以使用管理员权限。现有权限开关、工作区文件范围和逐次操作确认仍然有效。'));
    const elevate=action(host.administrator?'管理员模式已启用':'请求管理员权限',async()=>{
      feedback.textContent='正在等待 Windows 安全确认…';
      const next=await post('elevate',{});
      render(next);
      feedback.textContent=next.host.administrator?'本机执行器已切换到 Windows 管理员模式。':'已发出请求，请完成 Windows 安全确认后刷新状态。';
    });
    elevate.disabled=host.administrator || !host.online || host.running>0;
    elevation.append(elevate);
    if(host.running>0 && !host.administrator) elevation.append(ui('small','本机操作进行中，完成后即可切换权限。'));
    rights.after(elevation);
    const list=$('agentServers');list.replaceChildren();
    if(!servers.length)list.append(ui('p','还没有连接服务，可添加网络地址或本机程序。'));
    for(const item of servers){
      const row=ui('div',null,'ps-row');
      const info=ui('div',null,'ps-info');
      info.append(ui('h4',item.name),ui('p',item.type==='stdio'?'本机 · '+item.command:item.url));
      const buttons=ui('div',null,'ps-actions');
      buttons.append(action('测试',async()=>{
        feedback.textContent=item.type==='stdio'?'请在 Windows 弹窗确认启动此服务。':'正在获取工具列表…';
        const result=await post('test',{id:item.id});feedback.textContent=item.name+' · '+result.tools.length+' 个工具 '+result.tools.join('、');
      }),action(item.enabled?'停用':'启用',async()=>render(await post('toggle',{id:item.id,enabled:!item.enabled}))),action('编辑',()=>edit(item)),
      action('移除',async()=>{if(confirm('移除服务「'+item.name+'」？')){render(await post('remove',{id:item.id}));if(editing===item.id)editor.hidden=true;}}));
      row.append(info,buttons);list.append(row);
    }
  }
  async function load(){try{render(await api('agent/settings'));}catch(e){feedback.textContent=e.message;}}
  f.transport.onchange=transport;$('agentRefresh').onclick=load;$('agentAdd').onclick=()=>edit();
  $('agentCancel').onclick=()=>{editor.reset();editor.hidden=true;};
  editor.onsubmit=async event=>{
    event.preventDefault();editor.inert=true;
    try {
      render(await post('save',{id:editing,name:f.serviceName.value,type:f.transport.value,url:f.url.value,token:f.token.value,
        command:f.command.value,args:f.args.value.split(/\r?\n/).filter(Boolean)}));
      editor.reset();editor.hidden=true;feedback.textContent='服务已保存。在智库输入框的「＋」中选择服务。';
    }catch(e){feedback.textContent=e.message;}finally{editor.inert=false;}
  };
  document.addEventListener('agent-settings',load);
  if(document.body.dataset.page==='settings')void load();
}
export function showPlan(row,plan) {
  row.querySelector('.agent-plan')?.remove();
  const list=ui('ol',null,'agent-plan');
  plan.steps.forEach((step,i)=>{
    const item=ui('li',step);item.dataset.phase=i+1<plan.current?'done':i+1===plan.current?'now':'later';list.append(item);
  });
  row.querySelector('h3').after(list);
}
export async function showServices({api,selection,changed,body}) {
  const config=await api('agent/settings');
  if(!body.isConnected)return;
  body.replaceChildren();
  const available=config.servers.filter(item=>item.enabled && config.permissions.mcp);
  if(!available.length) body.append(ui('p','请在「设置 → AI 智库 → MCP 服务」添加并启用服务。'));
  for(const item of available) body.append(check(item.name+(item.type==='stdio'?' · 本机程序':''),selection.has(item.id),enabled=>{
    if(enabled)selection.set(item.id,item.name);else selection.delete(item.id);changed();
  }));
}
const cadence={once:'仅一次',hourly:'每小时',daily:'每天',weekly:'每周'};
const state={queued:'待执行',running:'执行中',failed:'执行失败',completed:'已完成',cancelled:'已取消'};
export function showTasks({api,body,options,open,created}) {
  const form=ui('form',null,'agent-form');
  const prompt=ui('textarea');prompt.required=true;prompt.rows=3;prompt.value=options.text;prompt.placeholder='例如，整理今天新增的知识并给出摘要';prompt.setAttribute('aria-label','任务内容');
  const date=ui('input');date.type='datetime-local';date.setAttribute('aria-label','执行时间，留空立即执行');
  const cycle=ui('select');cycle.setAttribute('aria-label','重复周期');
  for(const [value,label] of Object.entries(cadence))cycle.add(new Option(label,value));
  const send=ui('button','安排任务','agent-button primary');send.type='submit';
  const label=ui('small','执行时间留空即开始 · 使用当前对话、模型及已选工具');
  const feedback=ui('p');feedback.id='taskFeedback';feedback.setAttribute('role','status');
  form.append(prompt,label,date,cycle,send);
  const list=ui('div',null,'agent-tasks');body.replaceChildren(form,feedback,list);
  let version=0,stamp;
  async function change(id,action,data={}) {await api('agent/tasks','POST',{id,action,...data});await refresh();}
  async function refresh() {
    const request=++version;
    try {
      const {items}=await api('agent/tasks');
      if(request!==version || !form.isConnected || stamp===JSON.stringify(items))return;
      stamp=JSON.stringify(items);list.replaceChildren();
      if(!items.length) list.append(ui('p','还没有安排任务。'));
      for (const item of items) {
        const row=ui('section'), upcoming=['queued','running'].includes(item.state);
        const at=new Date(upcoming?item.due_at:item.updated_at).toLocaleString('zh-CN',{hour12:false});
        const status=ui('small',[item.approval?'待确认':state[item.state],cadence[item.cadence],at].join(' · '));
        row.append(status,ui('strong',item.prompt));
        if(item.step)row.append(ui('p',item.step));
        if(item.last_result)row.append(ui('p',item.last_result.slice(0,180)));
        const buttons=ui('div');
        if(item.approval){
          const {token,label,args}=item.approval;
          row.append(ui('strong',label),ui('pre',JSON.stringify(args,null,2)));
          buttons.append(action('允许本次调用',()=>change(item.id,'approve',{token,allow:true})),action('跳过',()=>change(item.id,'approve',{token,allow:false})));
        }
        buttons.append(action('查看对话',()=>open(item.chat_id)),action(upcoming?'取消任务':'再次执行',()=>change(item.id,upcoming?'cancel':'retry')));
        row.append(buttons);list.append(row);
      }
    } catch(error){feedback.textContent=error.message;}
  }
  form.onsubmit=async e=>{
    e.preventDefault();send.disabled=true;
    try {
      const result=await api('agent/schedule','POST',{...options,text:prompt.value,at:date.value?new Date(date.value).toISOString():undefined,cadence:cycle.value});
      options.chatId=result.chatId;prompt.value='';feedback.textContent='任务已安排，结果会保存到对话。';created(result);await refresh();
    }catch(error){feedback.textContent=error.message;}finally{send.disabled=false;}
  };
  void refresh();
  const timer=setInterval(()=>{if(!form.isConnected || !$('thinkDialog').open)clearInterval(timer);else void refresh();},2500);
}
