import {configureAgent,showTasks,showPlan,showServices} from './agent.mjs';
import { createModelPicker } from './think-model-picker.mjs';
import { initializeWorkspaceBackground } from './think-welcome.mjs';
import { createChatLibrary } from './think-library.mjs';
import { icon } from './workspace.mjs';
import { markdown } from './message-markdown.mjs';
import { createRecapPanel } from './recap.mjs';

const byId=id=>document.getElementById(id);
const log=byId('thinkLog'),prompt=byId('thinkPrompt'),status=byId('thinkStatus'),dialog=byId('thinkDialog'),dialogBody=byId('thinkDialogBody');
const more = byId('thinkMore'), extras = byId('thinkExtras'), uploadDialog = byId('thinkUpload');
const runStatus=byId('thinkRunStatus'),runTitle=byId('thinkRunTitle'),runDetail=byId('thinkRunDetail');
const runElapsed=byId('thinkRunElapsed'),runAction=byId('thinkRunAction');
const fileInput = byId('thinkFiles'), uploadMessage = byId('uploadMessage');
let chat={id:null,title:'新聊天',project_id:null,messages:[]}, files=[], selected=new Set(), useComputer=false;
const services=new Map();
configureAgent(api);
function selectedTools(){return {computer:useComputer,mcp:services.size?[...services.keys()]:false};}
let busy=false,uploading=false,settings,loadingChat=false;
let sendingController;
let taskRunning=false,runStartedAt=0,runTimer;
const imagePreviews = new Map();
const recapPanel = createRecapPanel();
const modelPicker = createModelPicker(api);
const chatStorage = type => type === 'recap' ? 'think-recap-chat-id' : 'think-chat-id';
const chatsByType = new Map([['chat',chat]]);
const library = createChatLibrary({api, current:() => chat, start:reset, open:openChat, drawHeading, copyChat, showDialog, isBusy:() => busy || uploading || loadingChat});
function el(tag,text,cls) {
  const e=document.createElement(tag);
  if(text!=null)e.textContent=text;
  if(cls)e.className=cls;
  return e;
}
function button(label,action,cls='button') {
  const b=el('button',label,cls);b.type='button';b.addEventListener('click',()=>Promise.resolve(action()).catch(e=>{status.textContent=e.message;}));return b;
}
async function api(path,method='GET',body) {
  const r=await fetch('/api/think/'+path,{method,...(body && {headers:{'content-type':'application/json'},body:JSON.stringify(body)})});
  const data=await r.json();if(!r.ok)throw Error(data.error || '操作未完成。');return data;
}
function updateControls(){
  const sendButton = byId('thinkSend');
  sendButton.title = busy ? '停止生成' : '发送';
  sendButton.setAttribute('aria-label', sendButton.title);
  sendButton.dataset.generating = String(busy);
  sendButton.disabled=taskRunning || uploading || loadingChat || (!busy && !prompt.value.trim() && !files.length);
  for(const id of ['thinkComputer','thinkTasks','thinkSkills','thinkAttach','thinkMcp','thinkMore','uploadBrowse']) byId(id).disabled=busy || uploading || loadingChat;
  // Model changes during generation apply to the next message. The active request keeps its captured model choice.
  byId('thinkModel').disabled=uploading || loadingChat;
  byId('thinkDeleteQuick').disabled=busy || uploading || loadingChat;
  if (byId('thinkModel').disabled) modelPicker.close();
  byId('thinkShelf').inert = busy || uploading || loadingChat;
  // Keep top-level navigation available so an active response never traps the user on another page.
  byId('thinkChatMenu').inert = busy || uploading || loadingChat;
  prompt.readOnly=busy;
  byId('thinkMcp').setAttribute('aria-pressed',String(services.size>0));
  byId('thinkComputer').setAttribute('aria-pressed',String(useComputer));
}
function chips(){
  const box=byId('thinkChips');box.replaceChildren();
  for (const [file, url] of imagePreviews) {
    if (files.includes(file)) continue;
    URL.revokeObjectURL(url);
    imagePreviews.delete(file);
  }
  for (const [i, file] of files.entries()) {
    const preview = imagePreviews.get(file);
    const chip = button(null, () => { files.splice(i, 1); chips(); }, 'think-chip' + (preview ? ' think-image-chip' : ''));
    chip.setAttribute('aria-label', '移除附件 ' + file.name);
    chip.title = file.name + (preview ? ' · 已读取图片文字，点击移除' : ' · 点击移除');
    if (preview) {
      const image = el('img');
      image.src = preview;
      image.alt = file.name;
      chip.append(image);
    }
    chip.append(el('span', file.name), el('span', '×', 'think-chip-remove'));
    box.append(chip);
  }
  for(const name of selected)box.append(button(name+' ×',()=>{selected.delete(name);chips();},'think-chip'));
  if(useComputer)box.append(button('使用本机 ×',()=>{useComputer=false;chips();},'think-chip'));
  for(const [id,name] of services)box.append(button(name+' ×',()=>{services.delete(id);chips();},'think-chip'));
  for(const b of box.children)b.disabled=busy || uploading;
  if (uploadDialog.open) renderUploadNames();
  updateControls();
}
let dialogVersion = 0;
function showDialog(title) {
  dialog.querySelector('h3').textContent=title;dialogBody.replaceChildren();
  if(!dialog.open) dialog.showModal();
  dialogBody.textContent='正在读取…';
  return ++dialogVersion;
}
dialog.querySelector('header button').onclick=()=>dialog.close();
dialog.addEventListener('close', () => { dialogVersion++; });
function toolDetails(tool) {
  const disclosure = el('details', null, 'think-tool');
  disclosure.append(el('summary', (tool.label || tool.name)+(tool.state==='failed'?' · 执行失败':tool.state==='skipped'?' · 已跳过':'')));
  const body = el('div', null, 'think-tool-body');
  disclosure.append(body);
  disclosure.addEventListener('toggle', () => {
    if (!disclosure.open || body.hasChildNodes()) return;
    let result = tool.result;
    try { result = JSON.parse(tool.result); } catch { /* Plain text and truncated results are shown as received. */ }
    const output = typeof result === 'string' ? result : JSON.stringify(result, null, 2);
    const args = JSON.stringify(tool.args, null, 2);
    const raw = el('pre', [args, output].filter(Boolean).join('\n\n'));
    if (tool.name === 'find_recap_sources' && Array.isArray(result?.items)) {
      body.append(el('p',result.theme + ' · ' + result.total + ' 份候选资料','think-tool-caption'));
      const items = el('ul',null,'think-tool-entries');
      for (const item of result.items) {
        const line = el('li');
        line.append(el('strong',item.title),el('p',item.association_reason));
        items.append(line);
      }
      body.append(items);
    } else if (tool.name === 'browse_library' && Array.isArray(result?.items)) {
      const libraries = { information:'信息库', tool:'工具库', knowledge:'知识库', cognition:'认知库' };
      const heading = [libraries[result.bucket], result.transit && '中转区', Number.isInteger(result.total) && `共 ${result.total} 条`];
      body.append(el('p', heading.filter(Boolean).join(' · '), 'think-tool-caption'));
      const list = el('ul', null, 'think-tool-entries');
      for (const item of result.items) {
        const line = el('li');
        line.append(el('strong', item?.title || item?.data_id));
        if (item?.excerpt) line.append(el('p', item.excerpt));
        list.append(line);
      }
      const source = el('details', null, 'think-tool-source');
      source.append(el('summary', '查看原始记录'), raw);
      body.append(list, source);
    } else {
      body.append(raw);
    }
  });
  return disclosure;
}
initializeWorkspaceBackground(document.querySelector('.app'));
const welcome=el('div',null,'eternal-welcome');
const greeting=el('h2','Welcome to Eternal');
greeting.lang='en';
welcome.append(greeting);

function animateChatSwitch() {
  const reduced = matchMedia('(prefers-reduced-motion: reduce)').matches;
  for (const part of [log, byId('thinkTitle')]) {
    part.getAnimations().forEach(animation => animation.cancel());
    if (reduced) continue;
    part.animate([{ opacity:.3, transform:'translateY(7px)' }, { opacity:1, transform:'none' }],
      { duration:230, easing:'cubic-bezier(.2,.75,.3,1)' });
  }
}
function drawHeading() {
  byId('thinkTitle').textContent=chat.title;
  byId('thinkTitle').title=chat.title;
  const project=byId('thinkProjectLabel');
  project.textContent=library.projectName(chat.project_id);
  project.hidden=!project.textContent;
  byId('thinkChatMenu').hidden=!chat.id;
  byId('thinkDeleteQuick').hidden=!chat.id;
  byId('thinkMove').hidden=chat.chat_type==='recap';
  recapPanel.setChat(chat);
  byId('thinkCopy').disabled=!chat.messages.length;
}
async function copyChat() {
  const turns = chat.messages.map(msg => {
    const lines=[msg.role === 'user' ? '你' : 'AI智库', msg.text];
    if(msg.files?.length) lines.push('附件：' + msg.files.map(file => file.name).join('、'));
    if(msg.skills?.length) lines.push('引用技能：' + msg.skills.map(skill => skill.name).join('、'));
    if(msg.tools?.length) lines.push('使用工具：' + msg.tools.map(tool => tool.name).join('、'));
    if(msg.error) lines.push(msg.error);
    return lines.filter(Boolean).join('\n');
  });
  await navigator.clipboard.writeText([chat.title, ...turns].join('\n\n'));
  status.textContent='已复制整段对话。';
}
function messageButton(label, name, run) {
  const control=button(null,run,'think-message-button');
  control.append(icon(name));
  control.setAttribute('aria-label',label);
  control.title=label;
  return control;
}
function formatRunElapsed() {
  if(!runStartedAt)return;
  const seconds=Math.floor((Date.now()-runStartedAt)/1000);
  const minutes=String(Math.floor(seconds/60)).padStart(2,'0');
  runElapsed.textContent='用时 '+minutes+':'+String(seconds%60).padStart(2,'0');
}
function setRunStatus(phase,title,detail,actionLabel,action) {
  runStatus.hidden=false;runStatus.dataset.phase=phase;
  runTitle.textContent=title;runDetail.textContent=detail||'';
  runAction.hidden=typeof action!=='function';
  runAction.textContent=actionLabel||'';runAction.onclick=action||null;
  status.textContent=[title,detail].filter(Boolean).join(' · ');
}
function beginRun() {
  clearInterval(runTimer);runStartedAt=Date.now();
  setRunStatus('connecting','正在连接模型','准备本轮对话');
  formatRunElapsed();runTimer=setInterval(formatRunElapsed,1000);
}
function finishRun() {
  clearInterval(runTimer);runTimer=null;formatRunElapsed();
}
function clearRunStatus() {
  clearInterval(runTimer);runTimer=null;runStartedAt=0;
  runStatus.hidden=true;runStatus.removeAttribute('data-phase');
  runTitle.textContent='';runDetail.textContent='';runElapsed.textContent='';
  runAction.hidden=true;runAction.textContent='';runAction.onclick=null;
}
function thinkingIndicator(label='正在思考') {
  const indicator=el('div',null,'think-thinking');
  indicator.setAttribute('role','status');
  indicator.setAttribute('aria-live','polite');
  indicator.append(el('span',label,'think-thinking-label'),el('span','···','think-thinking-dots'));
  return indicator;
}
function showThinking(text, attachments=[]) {
  draw();
  const pending=el('div',null,'think-pending');
  if(text || attachments.length) {
    const user=el('article',null,'think-msg user think-pending-user');
    user.append(el('h3','你'));
    const body=el('div',null,'think-prose');
    body.textContent=text || '已添加附件';
    user.append(body);
    if(attachments.length) user.append(el('small',attachments.map(file=>file.name).join(' · ')));
    pending.append(user);
  }
  const assistant=el('article',null,'think-msg assistant think-pending-answer');
  assistant.append(el('h3','AI智库'),thinkingIndicator());
  pending.append(assistant);
  log.querySelector('.eternal-welcome')?.remove();
  log.classList.remove('has-welcome');
  log.append(pending);
  log.scrollTop=log.scrollHeight;
}
function draw() {
  drawHeading();
  library.markCurrent();
  if(!chat.messages.length) {
    greeting.textContent=chat.chat_type==='recap' ? '想复盘什么？' : 'Welcome to Eternal';
    greeting.lang=chat.chat_type==='recap' ? 'zh-CN' : 'en';
    if(welcome.parentElement !== log) log.replaceChildren(welcome);
    log.classList.add('has-welcome');
    return;
  }
  log.classList.remove('has-welcome');
  log.replaceChildren();
  for(const [index,msg] of chat.messages.entries()){
    const row=el('article',null,'think-msg '+msg.role);
    row.append(el('h3',msg.role==='user'?'你':'AI智库'));
    const body=el('div',null,'think-prose');
    if(msg.role==='assistant') {
      if(msg.text) body.append(markdown(msg.text));
      else if(busy) body.append(thinkingIndicator());
    } else body.textContent=msg.text;
    row.append(body);
    if(msg.files?.length || msg.skills?.length || msg.mcp || msg.computer || msg.taskId)row.append(el('small',[...(msg.files||[]).map(x=>x.name),...(msg.skills||[]).map(x=>x.name),...(msg.mcp?['MCP 工具']:[]),...(msg.computer?['本机']:[]),...(msg.taskId?['定时任务']:[])].join(' · ')));
    if(msg.plan)showPlan(row,msg.plan);
    for(const t of msg.tools||[])if(t.name!=='update_plan')row.append(toolDetails(t));
    if(msg.error) row.append(el('p',msg.error,'think-error'));
    if(msg.role==='assistant' && !busy){
      const actions=el('div',null,'think-msg-actions');
      if(msg.text)actions.append(messageButton('复制这条回答','copy',async()=>{await navigator.clipboard.writeText(msg.text);status.textContent='已复制这条回答。';}));
      if(index===chat.messages.length-1){
        actions.append(messageButton('重新生成','retry',()=>send(true)));
        const extra=el('details',null,'message-more'), toggle=el('summary');
        toggle.title='更多回答操作';toggle.setAttribute('aria-label',toggle.title);toggle.append(icon('dots'));
        const copy=button('复制整段对话',async()=>{extra.open=false;await copyChat();},'turn-copy');
        extra.append(toggle,copy);actions.append(extra);
      }
      row.append(actions);
    } else if(!busy && index===chat.messages.length-1 && msg.role==='user')row.append(button('继续生成',()=>send(true)));
    log.append(row);
  }
  log.scrollTop=log.scrollHeight;
}
function reset(projectId=null,type='chat',focus=true) {
  taskRunning=false;
  chat={id:null,title:type==='recap'?'新复盘':'新聊天',project_id:projectId,messages:[],chat_type:type};
  chatsByType.set(type,chat);
  files=[];selected.clear();useComputer=false;services.clear();prompt.value='';status.textContent='';clearRunStatus();
  localStorage.removeItem(chatStorage(type));
  synchronizePage(type);chips();draw();animateChatSwitch();
  if (focus) prompt.focus();
  library.reveal(projectId);
}
function synchronizePage(type) {
  const target = type === 'recap' ? 'recap' : 'think';
  if (['think','recap'].includes(document.body.dataset.page) && document.body.dataset.page !== target)
    document.querySelector('[data-tab="' + target + '"]').click();
  prompt.placeholder = type === 'recap' ? '说说你想复盘的主题…' : '给 AI智库发消息…可粘贴图片读取文字';
}
async function openChat(id) {
  loadingChat=true;updateControls();
  try {
    const result=await api('chats/'+id);taskRunning=false;chat=result;
    chatsByType.set(chat.chat_type,chat);
    localStorage.setItem(chatStorage(chat.chat_type),id);
    loadingChat=false;
    updateControls();
    synchronizePage(chat.chat_type);
    files=[];selected.clear();useComputer=false;services.clear();prompt.value='';status.textContent='';clearRunStatus();chips();draw();animateChatSwitch();
  } finally { loadingChat=false;updateControls(); }
}
function setExtras(open, focusTrigger = false) {
  extras.hidden = !open;
  extras.inert = !open;
  more.setAttribute('aria-expanded', String(open));
  if (open) byId('thinkSkills').focus();
  else if (focusTrigger) more.focus();
}
more.onclick = () => setExtras(extras.hidden);
document.addEventListener('pointerdown', event => {
  if (!extras.hidden && !more.contains(event.target) && !extras.contains(event.target)) setExtras(false);
});
document.addEventListener('focusin', event => {
  if (!extras.hidden && !extras.contains(event.target) && event.target !== more) setExtras(false);
});
more.parentElement.addEventListener('keydown', event => {
  if (event.key === 'Escape' && !extras.hidden) {
    event.stopPropagation();
    setExtras(false, true);
  }
  if (event.key === 'ArrowDown' || event.key === 'ArrowUp') {
    if (event.target === more) setExtras(true);
    else if (extras.contains(event.target)) {
      const items=[...extras.querySelectorAll('button')];
      items[(items.indexOf(event.target)+(event.key==='ArrowUp'?-1:1)+items.length)%items.length].focus();
    } else return;
    event.preventDefault();
  }
});
byId('thinkSkills').onclick=async()=>{
  setExtras(false, true);
  const version = showDialog('引用本机技能');
  try {const {items}=await api('skills');
    if(version!==dialogVersion || !dialog.open)return;
    dialogBody.replaceChildren();
    if(!items.length)dialogBody.append(el('p','当前 Codex 技能目录里未找到 SKILL.md。'));
    for(const name of items){const label=el('label',null,'think-skill');const box=el('input');box.type='checkbox';box.checked=selected.has(name);
      box.onchange=()=>{if(box.checked)selected.add(name);else selected.delete(name);chips();};label.append(box,el('span',name));dialogBody.append(label);}
  } catch(e){if(version===dialogVersion)dialogBody.textContent=e.message;}
};
byId('thinkMcp').onclick=async()=>{
  setExtras(false,true);showDialog('选择 MCP 服务');
  const body=el('div');dialogBody.replaceChildren(body);
  try{await showServices({api,selection:services,changed:chips,body});}catch(e){body.textContent=e.message;}
};
byId('thinkComputer').onclick=async()=>{
  setExtras(false,true);
  if(useComputer){useComputer=false;chips();return;}
  try {
    const {host}=await api('agent/settings');
    if(!host.online){status.textContent='本机离线，请通过「启动 AI Brain.bat」连接 Windows。';return;}
    useComputer=true;chips();status.textContent='工作区 · '+host.workspace+' · '+(host.administrator?'Windows 管理员模式':'普通用户模式')+' · 本机操作逐次确认。';
  }catch(e){status.textContent=e.message;}
};
byId('thinkTasks').onclick=()=>{
  setExtras(false,true);showDialog('智库任务');
  showTasks({api,body:dialogBody,options:{chatId:chat.id,project_id:chat.project_id,chat_type:chat.chat_type,text:prompt.value,skills:[...selected],modelChoice:modelPicker.choice(),...selectedTools()},
    open:async id=>{dialog.close();await openChat(id);},created:result=>{
      void library.refresh();prompt.value='';chips();
      if(!chat.id)void openChat(result.chatId);
    }});
};
function renderUploadNames() {
  const names = byId('uploadNames');
  names.replaceChildren();
  for (const [index, file] of files.entries()) {
    const row = el('li');
    const remove = button('移除', () => { files.splice(index, 1); chips(); }, 'upload-remove');
    remove.setAttribute('aria-label', '移除 ' + file.name);
    remove.disabled = uploading;
    row.append(el('span', file.name + (file.partial ? '（部分文字）' : '')), remove);
    names.append(row);
  }
}
byId('thinkAttach').onclick = () => {
  setExtras(false);
  uploadMessage.textContent = '';
  renderUploadNames();
  uploadDialog.showModal();
  byId('uploadBrowse').focus();
};
byId('uploadDone').onclick = () => uploadDialog.close();
byId('uploadBrowse').onclick = () => fileInput.click();
function reportUpload(message) {
  status.textContent = message;
  uploadMessage.textContent = message;
}
async function upload(list) {
  if (!list.length || uploading || busy || loadingChat) return;
  uploading = true;
  chips();
  const errors = [];
  let added = 0;
  try {
    for (const file of list) {
      reportUpload('正在读取 ' + file.name + '…');
      try {
        if (file.size > 30 * 1024 * 1024) throw Error('单个文件最多 30 MB');
        const response = await fetch('/api/think/attachment?' + new URLSearchParams({name:file.name}), {method:'POST', body:file});
        const data = await response.json();
        if (!response.ok) throw Error(data.error || '读取失败');
        files.push(data);
        if (file.type.startsWith('image/')) imagePreviews.set(data, URL.createObjectURL(file));
        added++;
        chips();
      } catch (error) { errors.push(file.name + '：' + error.message); }
    }
    reportUpload(['已添加 ' + added + ' 个附件', ...errors].join('。'));
  } finally {
    fileInput.value = '';
    uploading = false;
    chips();
  }
}
fileInput.onchange = event => upload([...event.target.files]);
prompt.addEventListener('paste', event => {
  const clipboard = event.clipboardData;
  if (!clipboard) return;
  let images = [...clipboard.items]
    .filter(item => item.kind === 'file' && item.type.startsWith('image/'))
    .map(item => item.getAsFile()).filter(Boolean);
  if (!images.length) images = [...clipboard.files].filter(file => file.type.startsWith('image/'));
  if (!images.length) return;
  event.preventDefault();
  if (uploading || busy || loadingChat) {
    reportUpload('请等待当前操作完成后再粘贴图片。');
    return;
  }
  const text = clipboard.getData('text/plain');
  if (text) prompt.setRangeText(text, prompt.selectionStart, prompt.selectionEnd, 'end');
  const stamp = new Date().toISOString().replace(/[:.]/g, '-');
  const namedImages = images.map((file, index) => {
    if (/\.[a-z0-9]+$/i.test(file.name)) return file;
    const extension = { 'image/jpeg':'jpg', 'image/png':'png', 'image/webp':'webp', 'image/gif':'gif', 'image/bmp':'bmp' }[file.type] || 'png';
    return new File([file], `剪贴板图片-${stamp}-${index + 1}.${extension}`, {type:file.type});
  });
  void upload(namedImages);
});
for (const target of [document.querySelector('.think-compose'), byId('uploadDrop')]) {
  target.ondragover = event => {
    if (!event.dataTransfer.types.includes('Files')) return;
    event.preventDefault();
    event.dataTransfer.dropEffect = uploading || busy || loadingChat ? 'none' : 'copy';
    target.classList.add('dragging');
  };
  target.ondragleave = event => {
    if (!target.contains(event.relatedTarget)) target.classList.remove('dragging');
  };
  target.ondrop = event => {
    event.preventDefault();
    target.classList.remove('dragging');
    upload([...event.dataTransfer.files]);
  };
}
for (const eventName of ['dragover', 'drop']) {
  uploadDialog.addEventListener(eventName, event => event.preventDefault());
}
function showApproval(event,container) {
  const block=el('div',null,'think-approval');
  block.append(el('strong','请确认 · '+(event.label||event.name)));
  if(['desktop','run_program','run_skill'].includes(event.name))block.append(el('p','使用本机执行器当前权限。允许后请在系统弹窗核对本次操作。'));
  if(event.name==='desktop' && event.args.action==='ocr')block.append(el('p','主屏幕由本机 OCR 识别，识别文字会发送给所选对话模型。'));
  if(event.name==='enable_tools'){
    const selected=[event.args.computer?'本机工作区与电脑操作':'',...(Array.isArray(event.args.skills)?event.args.skills:[]).map(name=>'技能 · '+name),...(Array.isArray(event.args.services)?event.args.services:[]).map(name=>'MCP · '+name)].filter(Boolean);
    block.append(el('p',selected.join('、')),el('small','仅本轮使用，操作前会显示具体内容。'));
  } else if(event.name==='workspace'){
    const names={list:'查看目录',search:'查找内容',read:'读取文本',write:'写入文本',edit:'替换指定原文',mkdir:'创建文件夹'};
    block.append(el('p',(names[event.args.action] || '文件操作')+' · '+(event.args.path || '.')));
    if(event.args.sha256)block.append(el('small','将覆盖此前读取的版本，若文件已更新会停止写入。'));
    if(event.args.query)block.append(el('p','搜索 '+event.args.query));
    if(event.args.oldText)block.append(el('small','原文'),el('pre',event.args.oldText),el('small','替换为'));
    if(event.args.content!==undefined)block.append(el('pre',event.args.content));
  } else if(event.name==='schedule_task'){
    const cadence={once:'仅一次',hourly:'每小时',daily:'每天',weekly:'每周'};
    block.append(el('p',event.args.text),el('small',new Date(event.args.at).toLocaleString('zh-CN')+' · '+cadence[event.args.cadence]));
  } else if(event.name==='edit_library_entry' && event.args?.changes) {
    const names={title:'标题',summary:'摘要',content:'正文',claim:'认知判断',domain:'领域',scope:'适用范围',limitations:'限制条件',
      extracted_text:'文本化正文',capabilities:'能力',dependencies:'依赖',publisher:'发布者',component_type:'工具类型',side_effect_class:'影响范围',
      trigger_conditions:'触发条件',exceptions:'例外情况',decision_effect:'决策影响',operationalization:'行动说明'};
    block.append(el('small',({knowledge:'知识库',information:'信息库',tool:'工具库',cognition:'认知库'})[event.args.bucket]+' · '+event.args.data_id));
    for(const [key,value] of Object.entries(event.args.changes))block.append(el('p',(names[key]||key)+' → '+(Array.isArray(value)?value.join('、'):value)));
  } else block.append(el('pre',JSON.stringify(event.args,null,2)));
  async function decide(allow){for(const b of block.querySelectorAll('button'))b.disabled=true;
    try {await api('chats/'+chat.id+'/approve','POST',{token:event.token,allow});block.remove();}
    catch(e){for(const b of block.querySelectorAll('button'))b.disabled=false;throw e;}}
  block.append(button('允许本次调用',()=>decide(true)),button('跳过',()=>decide(false)));container.append(block);log.scrollTop=log.scrollHeight;
}
async function send(retry=false) {
  if(taskRunning) {status.textContent='当前对话的任务正在执行，请稍后发送。';return;}
  if(busy || uploading || loadingChat || (!retry && !prompt.value.trim() && !files.length))return;
  const modelChoice = modelPicker.choice();
  const text=prompt.value.trim();busy=true;chips();beginRun();
  sendingController=new AbortController();
  try{
    if(!chat.id){
      chat.title=(text||files[0].name).replace(/\s+/g,' ').slice(0,80);
      chat.id=(await api('chats','POST',{title:chat.title,project_id:chat.project_id,chat_type:chat.chat_type})).id;
      localStorage.setItem(chatStorage(chat.chat_type),chat.id);
      drawHeading();void library.refresh();
    }
    const path='chats/'+chat.id;
    showThinking(text, files);
    sendingController.signal.throwIfAborted();
    const r=await fetch('/api/think/'+path+'/send',{method:'POST',signal:sendingController.signal,headers:{'content-type':'application/json'},body:JSON.stringify({modelChoice,text,files,skills:[...selected],...selectedTools(),retry,expected:chat.messages.length})});
    if(!r.ok){const data=await r.json();throw Error(data.error);}
    if(retry){if(chat.messages.at(-1)?.role==='assistant')chat.messages.pop();}
    else {chat.messages.push({role:'user',text,files,skills:[...selected].map(name=>({name})),...selectedTools()});files=[];prompt.value='';}
    const msg={role:'assistant',text:'',tools:[]};chat.messages.push(msg);chips();draw();
    const row=log.lastElementChild,body=row.querySelector('.think-prose');
    let buffer='',done=false;
    const reader=r.body.pipeThrough(new TextDecoderStream()).getReader();
    for(;;){const {value,done:ended}=await reader.read();if(ended)break;
      buffer+=value;let index;
      while((index=buffer.indexOf('\n'))!==-1){
        const e=JSON.parse(buffer.slice(0,index));buffer=buffer.slice(index+1);
        if(e.type==='start'){
          msg.model=e.model;
          setRunStatus('thinking','正在思考',e.model?'模型 · '+e.model:'模型已连接');
        }
        if(e.type==='text'){
          const pinned=log.scrollHeight-log.scrollTop-log.clientHeight<90;
          body.querySelector('.think-thinking')?.remove();
          if(!msg.text)setRunStatus('responding','正在生成回答','模型正在整理并输出内容');
          msg.text+=e.text;body.append(e.text);if(pinned)log.scrollTop=log.scrollHeight;
        }
        if(e.type==='approval'){
          showApproval(e,row);
          const label=e.label||e.name||'本机操作';
          setRunStatus('waiting','等待你确认','即将调用：'+label,'查看确认',()=>row.querySelector('.think-approval')?.scrollIntoView({behavior:'smooth',block:'center'}));
        }
        if(e.type==='step'){
          const device=e.label?.includes('Windows 确认窗口');
          setRunStatus(device?'device-confirm':'working',device?'请在 Windows 确认':e.label,e.label||'正在处理当前步骤');
        }
        if(e.type==='plan'){
          msg.plan=e;showPlan(row,e);
          const index=Math.min(Math.max(1,e.current||1),e.steps?.length||1);
          setRunStatus('working','任务计划已更新','第 '+index+'/'+(e.steps?.length||1)+' 步 · '+(e.steps?.[index-1]||'正在执行'));
        }
        if(e.type==='recap')void recapPanel.refresh(true);
        if(e.type==='tool'){
          msg.tools.push(e);if(e.name!=='update_plan')row.append(toolDetails(e));
          const label=e.label||e.name||'工具';
          const title=e.state==='failed'?'工具执行遇到问题':e.state==='skipped'?'已跳过工具':'工具已返回，继续思考';
          setRunStatus(e.state==='failed'?'failed':'working',title,label);
        }
        if(e.type==='done'){
          msg.error=e.error;done=true;
          setRunStatus(e.error?'failed':'completed',e.error?'本轮未完成':'本轮已完成',e.error||'回答已保存');
        }
      }
    }
    if(!done)throw Error('连接已中断。');
  }catch(e){
    const stopped=sendingController.signal.aborted;
    setRunStatus(stopped?'stopped':'failed',stopped?'已停止':'本轮未完成',stopped?'已停止生成':e.message);
    if(chat.id){try{chat=await api('chats/'+chat.id);chatsByType.set(chat.chat_type,chat);}catch{}}
  }
  finally{finishRun();busy=false;sendingController=null;chips();draw();prompt.focus();void library.refresh();}
}
byId('thinkSend').onclick=async()=>{if(busy){
  setRunStatus('stopping','正在停止本轮','正在请求停止当前操作');
  if(chat.id){try{const result=await api('chats/'+chat.id+'/stop','POST',{});if(!result.running)sendingController?.abort();}catch{sendingController?.abort();}}
  else sendingController?.abort();
}else await send();};
prompt.oninput=updateControls;
prompt.onkeydown=e=>{if(e.key==='Enter' && !e.shiftKey && !e.isComposing && e.keyCode!==229){e.preventDefault();send();}};
let visitVersion = 0;
const visited = new Set();
async function visit(){
  const version = ++visitVersion;
  modelPicker.close();
  const page=document.body.dataset.page;
  if(!['think','recap'].includes(page))return;
  const type = page === 'recap' ? 'recap' : 'chat';
  void library.refresh();
  if (!loadingChat && !busy && !uploading) {
    if (!visited.has(type)) {
      visited.add(type);
      const id = localStorage.getItem(chatStorage(type));
      try { if (id) await openChat(id); else if ((chat.chat_type || 'chat') !== type) reset(null,type,false); }
      catch(error) { reset(null,type,false); status.textContent=error.message; }
    } else if ((chat.chat_type || 'chat') !== type) {
      const cached = chatsByType.get(type);
      try { if (cached?.id) await openChat(cached.id); else reset(null,type,false); }
      catch(error) { reset(null,type,false); status.textContent=error.message; }
    }
  }
  try {
    const data = await api('settings');
    if (version !== visitVersion) return;
    settings = data;
    modelPicker.update(data);
  } catch(e) { if (version === visitVersion) status.textContent=e.message; }
}
new MutationObserver(visit).observe(document.body,{attributes:true,attributeFilter:['data-page']});draw();chips();visit();

let progressRequest=false;
async function refreshProgress(){
  const id=chat.id;
  if(!id || busy || loadingChat || document.hidden || progressRequest || !['think','recap'].includes(document.body.dataset.page))return;
  progressRequest=true;
  try {
    const info=await api('agent-progress?chat='+encodeURIComponent(id));
    if(busy || loadingChat || chat.id!==id)return;
    const wasRunning=taskRunning;
    taskRunning=!!info.taskId;
    if(info.count!==undefined && (info.count!==chat.messages.length || (wasRunning && !taskRunning))) {
      const refreshed=await api('chats/'+id);
      if(busy || loadingChat || chat.id!==id)return;
      chat=refreshed;chatsByType.set(chat.chat_type,chat);draw();void library.refresh();
    }
    if(taskRunning){
      status.textContent=info.approval?'任务正在等待确认':(info.step || '正在执行智库任务')+'…';
      let live=log.querySelector('.task-live');
      if(!live){live=el('article',null,'think-msg assistant task-live');live.append(el('h3','AI 智库 · 正在执行任务'));log.append(live);}
      if(info.plan)showPlan(live,info.plan);
      if(info.approval?.token!==live.dataset.token){
        live.querySelector('.think-approval')?.remove();
        if(info.approval){showApproval(info.approval,live);live.dataset.token=info.approval.token;}
        else delete live.dataset.token;
      }
    } else if(wasRunning) {
      log.querySelector('.task-live')?.remove();
      status.textContent='任务记录已更新';
    }
    if(wasRunning!==taskRunning) updateControls();
  }catch{}finally{progressRequest=false;}
}
setInterval(refreshProgress,3000);
document.addEventListener('visibilitychange',refreshProgress);




