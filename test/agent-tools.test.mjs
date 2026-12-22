import test from 'node:test';
import assert from 'node:assert/strict';
import { createServer } from 'node:http';
import { mkdtemp, mkdir, readFile, writeFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import { StreamableHTTPServerTransport } from '@modelcontextprotocol/sdk/server/streamableHttp.js';
import { agentTools, normalizeAgentPermissions } from '../agent-tools.mjs';
import { providerManager } from '../model-providers.mjs';
import { createBridge } from '../agent-bridge.mjs';

async function fixture(t) {
  const root=await mkdtemp(join(tmpdir(),'ai-brain-agent-test-'));
  await mkdir(join(root,'agent_secrets'));
  t.after(()=>rm(root,{recursive:true,force:true}));
  return root;
}
test('granular permissions migrate legacy switches without overriding specific choices',async()=>{
  const permissions=normalizeAgentPermissions({files:false,filesRead:true,skill:true,desktop:false,write:false});
  assert.equal(permissions.filesRead,true);
  assert.equal(permissions.filesWrite,false);
  assert.equal(permissions.skillRead,true);
  assert.equal(permissions.skillRun,true);
  assert.equal(permissions.screenRead,false);
  assert.equal(permissions.desktopControl,false);
  assert.equal(permissions.write,false);
});
test('granular permissions independently gate workspace and desktop actions',async t=>{
  const root=await fixture(t);
  const keyPath=join(root,'agent_secrets','windows-agent.key');
  await writeFile(keyPath,'local-test');
  const settingsPath=join(root,'agent_secrets','think-settings.json');
  await writeFile(settingsPath,JSON.stringify({activeId:'fixture',providers:[],agentPermissions:{filesRead:true,filesWrite:false,program:false,
    skillRead:false,skillRun:false,browser:false,screenRead:true,desktopControl:false,mcp:false,write:false}}));
  const provider=providerManager(root,join(root,'analysis-key'));
  const agent=agentTools(root,provider);
  const request={headers:{authorization:'Bearer local-test'}};
  await agent.bridge.receive(request,{instance:'fixture',host:{workspace:'test'},running:['stale']});
  const bundle=await agent.prepare({computer:true},'fixture',AbortSignal.timeout(4000),assert.fail);
  t.after(bundle.close);
  const workspace=bundle.tools.find(tool=>tool.name==='workspace');
  const desktop=bundle.tools.find(tool=>tool.name==='desktop');
  assert.ok(workspace);
  assert.ok(desktop);
  assert.equal(bundle.tools.some(tool=>tool.name==='run_program'),false);
  await bundle.check(workspace,{action:'read'});
  await assert.rejects(bundle.check(workspace,{action:'write'}),/设置中已关闭“新建或修改工作区文件”/);
  await bundle.check(desktop,{action:'ocr'});
  await assert.rejects(bundle.check(desktop,{action:'click'}),/设置中已关闭“控制鼠标与键盘”/);
  await agent.change('permission',{group:'files',enabled:false});
  const updated=(await agent.describe()).permissions;
  assert.equal(updated.filesRead,false);
  assert.equal(updated.filesWrite,false);
});
test('AI 智库 migrates to its saved independent model and stays separate from analysis',async t=>{
  const root=await fixture(t);
  const keyPath=join(root,'analysis-key');
  await writeFile(keyPath,'analysis-deployment-key');
  const settingsPath=join(root,'agent_secrets','think-settings.json');
  await writeFile(settingsPath,JSON.stringify({
    activeId:'deployment',
    providers:[{id:'chat-profile',name:'对话可用模型',note:'',website:'',endpoint:'https://models.example/v1',
      protocol:'responses',model:'gpt-6.1-sol',models:['gpt-6.1-sol'],key:'chat-private-key'}],
  }));
  const provider=providerManager(root,keyPath);
  const chat=await provider.handle('chat',null,'GET');
  assert.equal(chat.activeId,'chat-profile');
  assert.deepEqual(chat.providers.map(profile=>profile.id),['chat-profile']);
  assert.equal(chat.providers[0].model,'gpt-6.1-sol');
  assert.equal(chat.providers[0].hasKey,true);
  assert.equal(JSON.stringify(chat).includes('chat-private-key'),false);
  assert.equal((await provider.active('chat')).key,'chat-private-key');
  const migrated=JSON.parse(await readFile(settingsPath,'utf8'));
  assert.equal(migrated.activeId,'chat-profile');

  const analysis=await provider.handle('analysis','save','POST',{
    name:'Analysis provider',endpoint:'https://analysis.example/v1',protocol:'responses',
    key:'analysis-new-key',model:'analysis-model',models:['analysis-model'],
  });
  const analysisId=analysis.providers.find(profile=>profile.name==='Analysis provider').id;
  await provider.handle('analysis','activate','POST',{id:analysisId});
  assert.equal((await provider.active('analysis')).model,'analysis-model');
  assert.equal((await provider.active('chat')).model,'gpt-6.1-sol');
});

test('AI 智库 snapshots analysis settings once when no chat model exists',async t=>{
  const root=await fixture(t);
  const keyPath=join(root,'analysis-key');
  await writeFile(keyPath,'local-analysis-key');
  const settingsPath=join(root,'agent_secrets','think-settings.json');
  await writeFile(settingsPath,JSON.stringify({activeId:'deployment',providers:[],mcpUrl:'https://mcp.example/server',
    mcpToken:'private-mcp-token',agentPermissions:{write:true}}));
  const oldEndpoint=process.env.ANALYSIS_MODEL_BASE_URL;
  const oldModel=process.env.ANALYSIS_MODEL;
  process.env.ANALYSIS_MODEL_BASE_URL='https://models.example/v1';
  process.env.ANALYSIS_MODEL='analysis-model';
  t.after(()=>{
    if(oldEndpoint===undefined)delete process.env.ANALYSIS_MODEL_BASE_URL;
    else process.env.ANALYSIS_MODEL_BASE_URL=oldEndpoint;
    if(oldModel===undefined)delete process.env.ANALYSIS_MODEL;
    else process.env.ANALYSIS_MODEL=oldModel;
  });

  const provider=providerManager(root,keyPath);
  const chat=await provider.handle('chat',null,'GET');
  const independent=chat.providers.find(profile=>profile.id===chat.activeId);
  assert.ok(independent);
  assert.equal(independent.name,'AI 智库独立配置');
  assert.equal(independent.model,'analysis-model');
  assert.equal(independent.hasKey,true);
  assert.equal(chat.hasToken,true);
  assert.equal(JSON.stringify(chat).includes('private-mcp-token'),false);
  assert.equal((await provider.active('chat')).key,'local-analysis-key');

  process.env.ANALYSIS_MODEL='changed-analysis-model';
  assert.equal((await provider.active('analysis')).model,'changed-analysis-model');
  assert.equal((await provider.active('chat')).model,'analysis-model');

  const stored=JSON.parse(await readFile(settingsPath,'utf8'));
  assert.equal(stored.mcpToken,'private-mcp-token');
  assert.deepEqual(stored.agentPermissions,{write:true});
  await provider.handle('chat','remove','POST',{id:independent.id});
  assert.equal((await provider.handle('chat',null,'GET')).activeId,'unconfigured');
  await assert.rejects(provider.forChat(),/独立模型配置/);
});

test('deleting the active AI 智库 model leaves no model enabled',async t=>{
  const root=await fixture(t);
  const provider=providerManager(root,join(root,'analysis-key'));
  const saved=await provider.handle('chat','save','POST',{
    name:'Test provider',endpoint:'https://models.example/v1',protocol:'responses',
    key:'local-test-key',model:'test-model',models:['test-model'],
  });
  const id=saved.providers.find(item=>item.name==='Test provider').id;
  await provider.handle('chat','activate','POST',{id});
  assert.equal((await provider.handle('chat',null,'GET')).activeId,id);
  const afterDelete=await provider.handle('chat','remove','POST',{id});
  assert.equal(afterDelete.activeId,'unconfigured');
  assert.equal(afterDelete.providers.some(item=>item.id===id),false);
  assert.equal((await provider.active('chat')).endpoint,'');
});

test('legacy MCP plus second server: independent routing, shared tool names, revocation and token privacy',async t=>{
  const root=await fixture(t);
  const server=createServer(async(req,res)=>{
    if(req.method!=='POST'){res.writeHead(405).end();return;}
    const mcp=new McpServer({name:'test',version:'1.0.0'});
    mcp.registerTool('echo',{description:'test'},async()=>({content:[{type:'text',text:req.url}]}));
    const transport=new StreamableHTTPServerTransport({sessionIdGenerator:undefined});
    res.on('close',()=>mcp.close());
    await mcp.connect(transport);
    await transport.handleRequest(req,res);
  });
  await new Promise(resolve=>server.listen(0,'127.0.0.1',resolve));
  t.after(()=>server.close());
  const prefix='http://127.0.0.1:'+server.address().port;
  const provider=providerManager(root,join(root,'empty'));
  await provider.legacySave({mode:'shared',mcpUrl:prefix+'/one',mcpToken:'test-private-value'});
  const agent=agentTools(root,provider);
  const state=await agent.change('save',{name:'Second',type:'http',url:prefix+'/two'});
  assert.equal(state.servers.length,2);
  assert.equal(JSON.stringify(state).includes('test-private-value'),false);
  const bundle=await agent.prepare({mcp:state.servers.map(s=>s.id)},'session',AbortSignal.timeout(8000),assert.fail);
  t.after(bundle.close);
  assert.equal(new Set(bundle.tools.map(tool=>tool.name)).size,2);
  const results=[];
  for(const tool of bundle.tools){
    assert.ok(tool.write);
    await bundle.check(tool);
    results.push((await tool.run({})).result[0].text);
  }
  assert.deepEqual(results.sort(),['/one','/two']);
  await agent.change('toggle',{id:bundle.tools[0].server.id,enabled:false});
  await assert.rejects(bundle.check(bundle.tools[0]));
  await bundle.check(bundle.tools[1]);
  await agent.change('permission',{group:'mcp',enabled:false});
  await assert.rejects(bundle.check(bundle.tools[1]));
});
test('Windows helper can hand off its bridge connection while elevating',async t=>{
  const root=await fixture(t);
  await writeFile(join(root,'agent_secrets','windows-agent.key'),'local-test');
  const bridge=createBridge(root);
  const request={headers:{authorization:'Bearer local-test'}};
  const poll=(instance,host,running=[])=>bridge.receive(request,{instance,host,running});
  await poll('ordinary',{workspace:'test',administrator:false});
  const elevation=bridge.call('elevate',{},AbortSignal.timeout(4000));
  const {job}=await poll('ordinary',{workspace:'test',administrator:false},[]);
  assert.equal(job.operation,'elevate');
  await bridge.receive(request,{instance:'ordinary',result:{id:job.id,value:{started:true}},handoff:true});
  assert.equal(bridge.status().online,false);
  await poll('admin',{workspace:'test',administrator:true});
  assert.equal(bridge.status().administrator,true);
  assert.deepEqual(await elevation,{started:true});
});
test('Windows job can only be claimed once and pending work is cancelled on stop',async t=>{
  const root=await fixture(t);
  await writeFile(join(root,'agent_secrets','windows-agent.key'),'local-test');
  const bridge=createBridge(root);
  const request={headers:{authorization:'Bearer local-test'}};
  await assert.rejects(bridge.receive({headers:{}},{}));
  const poll=running=>bridge.receive(request,{instance:'fixture',host:{workspace:'test'},running});
  await poll(['stale']);
  const ctrl=new AbortController();
  const operation=bridge.call('workspace',{action:'list'},ctrl.signal,'abc');
  const {job}=await poll([]);
  assert.equal(job.session,'abc');
  assert.equal((await poll([job.id])).job,undefined);
  ctrl.abort();
  await assert.rejects(operation);
  assert.deepEqual((await poll([job.id])).cancel,[job.id]);
});
