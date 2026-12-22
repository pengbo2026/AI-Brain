import { randomUUID } from 'node:crypto';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StreamableHTTPClientTransport } from '@modelcontextprotocol/sdk/client/streamableHttp.js';
import { webUrl } from './model-providers.mjs';
import { createBridge } from './agent-bridge.mjs';

function fail(message) { throw Object.assign(Error(message), {status:400}); }
const groups = {
  filesRead:'读取工作区文件',filesWrite:'新建或修改工作区文件',program:'运行本机程序',
  skillRead:'读取 Skill 内容',skillRun:'运行 Skill 脚本',browser:'操作独立浏览器',
  screenRead:'读取屏幕与窗口内容',desktopControl:'控制鼠标与键盘',mcp:'调用外接 MCP',
  write:'修改 AI Brain 资料与对话',
};
const defaults = Object.fromEntries(Object.keys(groups).map(key => [key, true]));
const legacyGroups = {files:['filesRead','filesWrite'],skill:['skillRead','skillRun'],desktop:['screenRead','desktopControl']};
const readActions = new Set(['list','search','read','inspect','ocr']);
const text = {type:'string'}, int = {type:'integer'}, argv = {type:'array',items:text};
const choice = (...values) => ({type:'string', enum:values});
const tools = [
  ['files','workspace','工作区文件','在本机工作区列出目录、搜索文件内容、分页读取或写入 UTF-8 文本。path 使用相对路径，根目录填写 . 。list 可附 query 模糊查找。write 创建文件，覆盖和 edit 局部编辑必须传上次读取的 sha256。edit 使用 oldText 定位唯一内容并替换为 content。',
    {action:choice('list','search','read','write','edit','mkdir'),path:text,query:text,oldText:text,content:text,sha256:text,offset:int},['action','path']],
  ['program','run_program','运行本机程序','使用 Windows 执行器当前权限（普通或管理员模式）运行本机程序，工作目录在工作区内。program 是可执行文件名，args 是独立参数。',
    {program:text,args:argv,cwd:text},['program','args']],
  ['skill','skill_files','查看技能资源','列出已选 Skill 资源或读取其脚本、模板和参考文档。path 相对于技能目录。',
    {skill:text,path:text,offset:int},['skill']],
  ['skill','run_skill','执行技能脚本','执行已选 Skill 目录中的 Python、JS 或 PowerShell 文件，工作目录是本机工作区。dependencies=true 时加载该技能的 requirements.txt 或安装 package.json 依赖。',
    {skill:text,path:text,args:argv,dependencies:{type:'boolean'}},['skill','path']],
  ['browser','browser','操作独立浏览器','独立浏览器。先 open 一个 HTTP(S) 网页，read 获取网页文字和元素列表。可使用元素 ref 或 CSS selector，fill 输入 text，press 使用 key。',
    {action:choice('open','read','click','fill','press','back','scroll','close'),url:text,ref:int,selector:text,text,key:text,dy:int},['action']],
  ['desktop','desktop','操作 Windows 桌面','inspect 读取前台窗口的控件和坐标，ocr 在本机识别主屏幕文字。点击、滚动、输入、按键需传入刚读取的前台窗口 windowId。坐标单位为屏幕像素。',
    {action:choice('inspect','ocr','click','doubleClick','scroll','type','key'),windowId:text,x:int,y:int,dy:int,text,key:text},['action']],
];
export function normalizeAgentPermissions(saved = {}) {
  const source = saved && typeof saved === 'object' && !Array.isArray(saved) ? saved : {};
  const permissions = {...defaults};
  for (const key of Object.keys(groups)) {
    if (typeof source[key] === 'boolean') permissions[key] = source[key];
  }
  for (const [legacyKey, keys] of Object.entries(legacyGroups)) {
    if (typeof source[legacyKey] !== 'boolean') continue;
    for (const key of keys) {
      if (typeof source[key] !== 'boolean') permissions[key] = source[legacyKey];
    }
  }
  return permissions;
}
function permissionFor(tool, args = {}) {
  if (tool.name === 'workspace') return readActions.has(args.action) ? 'filesRead' : 'filesWrite';
  if (tool.name === 'skill_files') return 'skillRead';
  if (tool.name === 'run_skill') return 'skillRun';
  if (tool.name === 'desktop') return readActions.has(args.action) ? 'screenRead' : 'desktopControl';
  return tool.group || 'write';
}
function capabilityAvailable(name, group, permissions) {
  if (name === 'workspace') return permissions.filesRead || permissions.filesWrite;
  if (name === 'desktop') return permissions.screenRead || permissions.desktopControl;
  return permissions[permissionFor({name,group}, {})] === true;
}
function servers(state) {
  const list = state.agentServers || [];
  return state.mcpUrl ? [{id:'legacy',name:'原有 MCP',type:'http',url:state.mcpUrl,token:state.mcpToken,enabled:true},...list] : list;
}
function normalize(body, old) {
  const name = String(body.name || '').trim();
  if (!name || name.length>80) fail('请输入服务名称，最多 80 字。');
  const base = {id:old?.id || randomUUID(), enabled:old?.enabled ?? true, name, type:body.type};
  if (base.type === 'http') {
    const url = webUrl(body.url);
    return {...base, url, token:String(body.token || (old?.url === url && !body.clearToken ? old.token : '') || '').trim()};
  }
  if (base.type !== 'stdio' || !body.command?.trim() || !Array.isArray(body.args) || body.args.some(a => typeof a !== 'string')) fail('请填写命令并逐行填写启动参数。');
  return {...base,command:body.command.trim(),args:body.args};
}
export async function connectHttp(server, signal) {
  const client = new Client({name:'ai-brain',version:'1.0'});
  const transport = new StreamableHTTPClientTransport(new URL(server.url), {requestInit:{redirect:'error',
    ...(server.token && {headers:{Authorization:'Bearer '+server.token}})}});
  const close = async () => {
    if (transport.sessionId) await transport.terminateSession().catch(()=>{});
    await client.close().catch(()=>{});
  };
  try {
    await client.connect(transport,{signal,timeout:15000});
    const items=[];
    let cursor;
    do {
      const page = await client.listTools({cursor},{signal,timeout:15000});
      items.push(...page.tools);
      cursor=page.nextCursor;
    } while (cursor);
    return {items,close,call:(name,args)=>client.callTool({name,arguments:args},undefined,{signal,timeout:90000})};
  } catch (error) { await close(); throw error; }
}
export function agentTools(directory, providers) {
  const bridge=createBridge(directory);
  let elevationRequest=false;
  async function describe() {
    const state=await providers.read('chat');
    return {groups, permissions:normalizeAgentPermissions(state.agentPermissions), host:bridge.status(),
      servers:servers(state).map(({token,...s})=>({...s,hasToken:!!token}))};
  }
  async function connect(server, signal) {
    if(server.type==='http') return connectHttp(server,signal);
    const session=randomUUID();
    const items=await bridge.call('stdio_open',server,signal,session);
    return {items, call:(name,args)=>bridge.call('stdio_call',{name,args},signal,session),
      close:()=>bridge.call('stdio_close',{},AbortSignal.timeout(3000),session).catch(()=>{})};
  }
  async function change(action, body) {
    if(action==='elevate') {
      const host=bridge.status();
      if(!host.online) fail('Windows 执行器离线，请先运行「启动 AI Brain.bat」。');
      if(host.administrator) return describe();
      if(host.running>1) fail('本机还有其他操作正在执行，请完成后再切换权限。');
      if(elevationRequest) fail('管理员权限请求正在等待 Windows 确认。');
      elevationRequest=true;
      try {
        await bridge.call('elevate',{},AbortSignal.timeout(175000));
        for(let attempt=0;attempt<40;attempt++) {
          const current=bridge.status();
          if(current.online && current.administrator) break;
          await new Promise(resolve=>setTimeout(resolve,250));
        }
        return describe();
      } finally {elevationRequest=false;}
    }
    if(action==='test') {
      const state=await providers.read('chat');
      if(!normalizeAgentPermissions(state.agentPermissions).mcp) fail('请先启用 MCP 权限。');
      const server=servers(state).find(s=>s.id===body.id);
      if(!server) fail('服务已移除。');
      let connection;
      try {
        connection=await connect(server,AbortSignal.timeout(25000));
        return {tools:connection.items.map(t=>t.name)};
      } catch {fail('连接失败，请核对服务地址、启动参数和执行器状态。');}
      finally {await connection?.close();}
    }
    await providers.update('chat',state=>{
      if(action==='permission') {
        if(typeof body.enabled!=='boolean') fail('权限无效。');
        const targets=legacyGroups[body.group] || (Object.hasOwn(groups,body.group)?[body.group]:null);
        if(!targets) fail('权限无效。');
        const current=normalizeAgentPermissions(state.agentPermissions);
        state.agentPermissions={...current,...Object.fromEntries(targets.map(key=>[key,body.enabled]))};
        return;
      }
      const list=servers(state), old=list.find(s=>s.id===body.id);
      if((body.id || action!=='save') && !old) fail('找不到所选服务。');
      if(action==='save') {
        const entry=normalize(body,old);
        if(list.some(s=>s.id!==entry.id && s.name===entry.name)) fail('已有同名服务，请换一个名称。');
        if(old) list[list.indexOf(old)]=entry; else list.push(entry);
      } else if(action==='toggle') old.enabled=body.enabled===true;
      else if(action==='remove') list.splice(list.indexOf(old),1);
      else fail('操作无效。');
      state.agentServers=list;
      state.mcpUrl=''; state.mcpToken='';
    });
    return describe();
  }
  async function prepare(turn, session, signal, notify) {
    const state=await providers.read('chat');
    const allowed=normalizeAgentPermissions(state.agentPermissions);
    const chosen=new Set((turn.skills || []).map(item=>item.name));
    const result=[], connections=[];
    const close=()=>Promise.allSettled(connections.map(connection=>connection.close()));
    if(turn.computer) {
      if(!bridge.status().online) notify('Windows 执行器离线，请启动本机执行器。');
      else for(const [group,name,label,description,properties,required] of tools) {
        if(!capabilityAvailable(name,group,allowed) || (name.startsWith('skill_') && !chosen.size)) continue;
        result.push({name,label,description,write:true,group,inputSchema:{type:'object',properties,required,additionalProperties:false},
          run:args=>{
            if(name.startsWith('skill_') && !chosen.has(args.skill)) fail('请在本轮选择相应技能。');
            return bridge.call(name,args,signal,session);
          }});
      }
    }
    if(turn.mcp && allowed.mcp) {
      const list=servers(state).filter(s=>s.enabled && (turn.mcp===true || (Array.isArray(turn.mcp) && turn.mcp.includes(s.id))));
      if(!list.length) notify('所选 MCP 服务已停用或移除。');
      await Promise.all(list.map(async server=>{
        try {
          const connection=await connect(server,signal);
          connections.push(connection);
          for(const [i,item] of connection.items.entries()) {
            const name=`mcp_${server.id.replaceAll('-','').slice(0,12)}_${i}_`+item.name.replace(/[^a-zA-Z0-9_-]/g,'_').slice(0,35);
            result.push({name,label:server.name+' · '+item.name,description:server.name+' / '+item.name+' '+(item.description || ''),
              inputSchema:item.inputSchema,write:true,group:'mcp',server,run:async args=>{
                const data=await connection.call(item.name,args);
                return {success:!data.isError,result:data.structuredContent ?? data.content};
              }});
          }
        } catch {notify(server.name+' 连接失败，其他可用工具可继续使用。');}
      }));
    }
    async function check(tool,args) {
      if(tool.group==='select') return;
      const now=await providers.read('chat');
      const permission=permissionFor(tool,args);
      if(!normalizeAgentPermissions(now.agentPermissions)[permission]) {
        fail('设置中已关闭“'+(groups[permission] || '相关能力')+'”，本次操作未执行。');
      }
      if(tool.server && !servers(now).some(s=>s.enabled && JSON.stringify(s)===JSON.stringify(tool.server))) fail('工具服务配置已变化，请重新发起请求。');
    }
    return {tools:result,check,close,canWrite:allowed.write};
  }
  return {bridge,describe,change,prepare};
}
