import { createHash, randomUUID } from 'node:crypto';
import { mkdir, readFile, rename, writeFile } from 'node:fs/promises';
import { dirname, join } from 'node:path';

function fail(message, status=400) { throw Object.assign(new Error(message), {status}); }
export function webUrl(value) {
  let url;
  try { url = new URL(value); } catch { fail('请填写完整的 HTTP 或 HTTPS 地址。'); }
  if (!['https:', 'http:'].includes(url.protocol) || url.username || url.password || url.hash || url.search)
    fail('地址应只包含协议、主机和路径。');
  return url.href.replace(/\/+$/, '');
}
const fallbackId = 'deployment';
const noChatProviderId = 'unconfigured';
const scopes = ['chat','analysis','cognition'];
async function readJson(path) {
  try { return JSON.parse(await readFile(path,'utf8')); }
  catch (error) { if (error.code === 'ENOENT') return null; throw error; }
}
function configFrom(body, old, scope, probe=false) {
  if (!body || typeof body !== 'object') fail('配置格式有误。');
  const endpoint = webUrl(body.endpoint || '');
  if (scope !== 'chat' && !endpoint.startsWith('https://')) fail('后台 Agent 需要 HTTPS 接口。');
  if (!['chat','responses'].includes(body.protocol) || (scope !== 'chat' && body.protocol !== 'responses')) fail('此用途不支持所选协议。');
  const key = String(body.key || (old?.endpoint === endpoint ? old.key : '') || '').trim();
  if (!key) fail('请填写这个 API 请求地址对应的密钥。');
  const model = String(body.model || '').trim();
  const name = String(body.name || '').trim();
  if (!probe && (!model || !name)) fail('请填写供应商名称并选择默认模型。');
  const models = [...new Set([...(Array.isArray(body.models) ? body.models : []), model].filter(id => typeof id === 'string' && id.trim()).map(id=>id.trim()))];
  return {id:old?.id || randomUUID(), name, note:String(body.note || '').trim(), website:body.website ? webUrl(body.website) : '',
    key, endpoint, protocol:body.protocol, model, models};
}

async function requestProvider(config, path, payload) {
  try {
    const response = await fetch(config.endpoint + path, {
      headers: {Authorization:'Bearer ' + config.key, 'Content-Type':'application/json'},
      method: payload ? 'POST' : 'GET', redirect:'error',
      signal: AbortSignal.timeout(payload ? 45000 : 15000),
      body: payload ? JSON.stringify(payload) : undefined,
    });
    if (response.status === 429) fail('供应商请求限流（HTTP 429），请稍后重试。', 429);
    if (!response.ok) fail('供应商返回 HTTP ' + response.status + (payload ? '，请核对地址、密钥和模型。' : '，可使用「手动添加」。'), 422);
    return await response.json();
  } catch (error) {
    if (error.status) throw error;
    fail('无法读取供应商响应，请检查网络、接口地址和协议。', 502);
  }
}
async function fetchModels(config) {
  const result = await requestProvider(config, '/models');
  const items = Array.isArray(result?.data) ? result.data : result?.models;
  const ids = Array.isArray(items) ? items.map(item => typeof item === 'string' ? item : item?.id || item?.slug) : [];
  const models = [...new Set(ids.filter(id => typeof id === 'string' && id.trim()).map(id => id.trim()))];
  if (!models.length) fail('接口未提供模型列表，可以手动添加模型 ID。', 422);
  return models;
}
async function testModel(config) {
  if (!config.model) fail('请先填写要测试的模型名称。');
  const responses = config.protocol === 'responses';
  const payload = responses ? {model:config.model,input:'Reply with OK.',store:false} :
    {model:config.model,messages:[{role:'user',content:'Reply with OK.'}]};
  const result = await requestProvider(config, responses ? '/responses' : '/chat/completions', payload);
  const output = responses ? result.output_text || result.output?.flatMap(x=>x.content||[]).find(x=>x.type==='output_text')?.text : result.choices?.[0]?.message?.content;
  if (!output || result.error) fail('接口已响应，但没有返回文本。', 422);
  return {ok:true};
}

export function providerManager(managementDirectory, analysisKeyPath) {
  const root=join(managementDirectory,'agent_secrets');
  const chatPath=join(root,'think-settings.json');
  const pathFor=scope=>scope==='chat' ? chatPath : join(root,'providers',scope,'providers.json');
  async function readRaw(scope) {
    if (!scopes.includes(scope)) fail('模型用途不存在。',404);
    const old=await readJson(pathFor(scope)) || {};
    if (Array.isArray(old.providers)) return {...old,activeId:old.activeId || fallbackId};
    const providers=[];
    if (scope==='chat' && old.endpoint && old.model && old.key) {
      providers.push({id:'previous',name:'原有智库供应商',note:'',website:'',models:[old.model],model:old.model,
        key:old.key,protocol:old.protocol,endpoint:webUrl(old.endpoint)});
    }
    return {activeId:old.mode==='custom' && providers.length ? 'previous' : fallbackId, providers,
      ...(scope==='chat' && {mcpUrl:old.mcpUrl || '',mcpToken:old.mcpToken || ''})};
  }
  async function writeState(scope,state) {
    const path=pathFor(scope);
    await mkdir(dirname(path),{recursive:true});
    const tmp=path+'.'+randomUUID();
    await writeFile(tmp,JSON.stringify(state),{mode:scope==='chat'?0o600:0o640});
    await rename(tmp,path);
  }
  let chatMigration;
  async function migrateChatDeployment() {
    if (chatMigration) return chatMigration;
    chatMigration=(async()=>{
      const current=await readRaw('chat');
      if (current.activeId!==fallbackId) return current;
      let profile=current.providers.find(item=>item.name==='对话可用模型') || current.providers[0];
      if (!profile) {
        const source=await active('analysis');
        if (source.endpoint && source.key && source.model) {
          profile={...source,id:randomUUID(),name:'AI 智库独立配置',
            note:'首次配置时从当前分析模型复制，之后单独管理。',
            models:[...new Set([...(source.models || []),source.model].filter(Boolean))]};
          current.providers.push(profile);
        }
      }
      current.activeId=profile?.id || noChatProviderId;
      await writeState('chat',current);
      return current;
    })().finally(()=>{chatMigration=undefined;});
    return chatMigration;
  }
  async function read(scope) {
    const state=await readRaw(scope);
    return scope==='chat' && state.activeId===fallbackId ? migrateChatDeployment() : state;
  }
  let writing=Promise.resolve();
  function update(scope, change) {
    const task=writing.then(async()=>{
      const state=await read(scope);
      await change(state);
      await writeState(scope,state);
      if (scope === 'chat' || scope === 'analysis') catalog = undefined;
      return state;
    });
    writing=task.catch(()=>{});
    return task;
  }
  async function fallback(scope) {
    if (scope==='chat') return {id:noChatProviderId,name:'尚未配置 AI 智库模型',note:'请为 AI 智库添加独立模型接口。',
      website:'',endpoint:'',protocol:'responses',key:'',model:'',models:[]};
    const analysis=scope==='analysis';
    const keyPath=analysis ? analysisKeyPath : join(root,'cognition_api_key');
    const key=(await readFile(keyPath,'utf8').catch(err=>{if(err.code==='ENOENT')return '';throw err;})).trim();
    const endpoint=analysis ? process.env.ANALYSIS_MODEL_BASE_URL : process.env.COGNITION_MODEL_BASE_URL;
    const model=analysis ? process.env.ANALYSIS_MODEL || 'gpt-6.1-terra' : process.env.COGNITION_MODEL || 'gpt-6.1-sol';
    return {id:fallbackId,name:'部署时的配置',note:'',website:'',endpoint:endpoint||'',protocol:'responses',key,model,models:[model]};
  }
  async function active(scope,state) {
    state ??= await read(scope);
    if(state.activeId===fallbackId || (scope==='chat' && state.activeId===noChatProviderId)) return fallback(scope);
    const provider=state.providers.find(p=>p.id===state.activeId);
    if(!provider) fail('当前供应商已不存在，请重新选择。',409);
    return provider;
  }
  // Keep the live catalogue in memory. A chat choice never edits a provider's defaults.
  let catalog;
  async function chatConfig(state) {
    state ??= await read('chat');
    const cfg = await active('chat', state);
    // Use matching chat profiles only for model names. The active account sends every request.
    const profiles = [...state.providers];
    const saved = profiles.filter(p => p.endpoint === cfg.endpoint && p.protocol === cfg.protocol)
      .flatMap(p => [p.model, ...(p.models || [])]);
    return {...cfg, models:[...new Set([...(cfg.models || []), ...saved])]};
  }
  function chatOptions(cfg) {
    const identity = [cfg.id, cfg.sourceId, cfg.endpoint, cfg.protocol, cfg.model];
    const modelScope = createHash('sha256').update(JSON.stringify(identity)).digest('hex');
    const live = catalog?.scope === modelScope ? catalog.models : [];
    const models = [...new Set([cfg.model, ...(cfg.models || []), ...live].filter(Boolean))];
    return {modelScope, providerName:cfg.name, activeModel:cfg.model, models};
  }
  async function chatModels(cfg) {
    if (!cfg.key || !cfg.endpoint) return {...chatOptions(cfg), notice:'请先在模型设置中配置对话接口。'};
    const scope = chatOptions(cfg).modelScope;
    if (catalog?.scope !== scope) catalog = {scope, models:[]};
    const current = catalog;
    // Reopening the menu during a pending request shares that request.
    current.pending ??= fetchModels(cfg).then(models => { current.models = models; })
      .finally(() => { current.pending = null; });
    try {
      await current.pending;
      return chatOptions(cfg);
    } catch (error) {
      const reason = error.status === 429 ? '供应商限流（429）' : '在线列表暂不可用';
      return {...chatOptions(cfg), notice:reason + '，显示本机已有模型。'};
    }
  }
  async function forChat(state, choice) {
    const cfg = await chatConfig(state);
    if (!cfg.endpoint || !cfg.key || !cfg.model) fail('请先在设置中为 AI 智库添加并启用独立模型配置。',409);
    if (choice == null) return cfg;
    let options = chatOptions(cfg);
    if (choice.modelScope !== options.modelScope) fail('对话配置已更新，请重新打开模型列表后再发送。', 409);
    if (!options.models.includes(choice.model) && (catalog?.scope !== options.modelScope || !catalog.models.length)) {
      options = await chatModels(cfg);
    }
    if (!options.models.includes(choice.model)) fail('该模型当前不可用，请重新选择对话模型。', 409);
    return {...cfg, model:choice.model};
  }
  async function list(scope,state) {
    state ??= await read(scope);
    const profiles=scope==='chat' ? state.providers : [await fallback(scope), ...state.providers];
    return {activeId:state.activeId, providers:profiles.map(({key,...p})=>({...p,hasKey:!!key})), ...(scope==='chat' && {mcpUrl:state.mcpUrl,hasToken:!!state.mcpToken})};
  }
  function configureMcp(state,body) {
    const url=body.mcpUrl ? webUrl(body.mcpUrl) : '';
    state.mcpToken=url ? String(body.mcpToken || (url===state.mcpUrl ? state.mcpToken : '') || '') : '';
    state.mcpUrl=url;
  }
  async function handle(scope, operation, method, body) {
    if (method==='GET' && !operation) return list(scope);
    if (method!=='POST') fail('操作不支持。',405);
    if (operation==='copy') {
      if (scope==='chat') fail('AI 智库的模型配置需要单独管理。');
      if (body.id!==fallbackId) fail('只能复制当前部署配置。',404);
      const source=await fallback(scope);
      if (!source.endpoint || !source.key || !source.model) fail('当前部署配置不完整，暂时无法复制。');
      const id=randomUUID();
      const {sourceId,...profile}=source;
      const entry={...profile,id,name:source.name+'（独立配置）',note:'从部署配置复制，可独立编辑。'};
      const next=await update(scope,state=>{state.providers.push(entry);state.activeId=id;});
      return {...await list(scope,next),copiedId:id};
    }
    if (operation==='models' || operation==='test') {
      const state=await read(scope);
      const old=state.providers.find(p=>p.id===body.id);
      const draft=configFrom(body,old,scope,true);
      return operation === 'models' ? {models:await fetchModels(draft)} : testModel(draft);
    }
    const state=await update(scope,state=>{
      const index=state.providers.findIndex(p=>p.id===body.id);
      if(operation==='save') {
        if(body.id && index===-1) fail('该配置已不存在。',404);
        const entry=configFrom(body,state.providers[index],scope);
        if(index===-1) state.providers.push(entry); else state.providers[index]=entry;
      } else if(operation==='activate') {
        if(scope==='chat' && body.id===fallbackId) fail('AI 智库不能切换到分析 Agent 的部署配置。');
        if(body.id!==fallbackId && index===-1) fail('该配置已不存在。',404);
        state.activeId=body.id;
      } else if(operation==='remove') {
        if(index===-1) fail('找不到可删除的配置。',404);
        if(body.id===state.activeId) state.activeId=scope==='chat' ? noChatProviderId : fallbackId;
        state.providers.splice(index,1);
      } else if(scope==='chat' && operation==='mcp') configureMcp(state,body);
      else fail('操作不存在。',404);
    });
    return list(scope,state);
  }
  async function legacySave(body) {
    if(!['shared','custom'].includes(body.mode)) fail('配置模式无效。');
    return update('chat',state=>{
      if(body.mode==='custom'){
        const old=state.providers.find(p=>p.id===state.activeId) || state.providers.find(p=>p.id==='previous');
        const entry=configFrom({...old,...body,name:old?.name||'独立供应商'},old,'chat');
        if(old) Object.assign(old,entry);else state.providers.push(entry);
        state.activeId=entry.id;
      } else if(state.activeId===noChatProviderId && state.providers.length) {
        state.activeId=state.providers[0].id;
      }
      configureMcp(state,body);
    });
  }
  return {read,update,active,handle,legacySave,chatConfig,chatOptions,chatModels,forChat};
}
