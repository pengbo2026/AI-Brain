import { randomBytes, randomUUID } from 'node:crypto';
import { readFile, mkdir, writeFile } from 'node:fs/promises';
import { join,resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { homedir } from 'node:os';
import { setTimeout as delay } from 'node:timers/promises';
import {stdio, closeClients} from './stdio.mjs';
import { createActions, execute } from './actions.mjs';
import { browser } from './browser.mjs';

const app=fileURLToPath(new URL('../',import.meta.url));
const env=await readFile(join(app,'.env'),'utf8');
const directory=key=>env.split(/\r?\n/).find(line=>line.startsWith(key+'='))?.slice(key.length+1).trim().replace(/^['"]|['"]$/g,'');
const root=resolve(app,directory('AI_INFRA_DATA_DIR') || '..');
const secret=join(root,'_管理','agent_secrets');
const workspace=join(root,'智库工作区');
const skills=join(directory('CODEX_HOME') || join(homedir(),'.codex'),'skills');
const cache=join(root,'_管理','skill_runtime');
await mkdir(secret,{recursive:true});
await mkdir(workspace,{recursive:true});
const keyPath=join(secret,'windows-agent.key');
try {await writeFile(keyPath,randomBytes(32).toString('hex'),{flag:'wx',mode:0o600});}
catch(e){if(e.code!=='EEXIST') throw e;}
const key=(await readFile(keyPath,'utf8')).trim();
const scriptPath=fileURLToPath(import.meta.url);
const quotePowerShell=value=>"'"+value.replaceAll("'","''")+"'";
const privilegeCheck=await execute('powershell.exe',['-NoProfile','-NonInteractive','-Command','([Security.Principal.WindowsPrincipal][Security.Principal.WindowsIdentity]::GetCurrent()).IsInRole([Security.Principal.WindowsBuiltInRole]::Administrator)'],workspace,AbortSignal.timeout(8000));
const administrator=privilegeCheck.code===0 && privilegeCheck.stdout.trim().toLowerCase()==='true';
if(process.env.AI_BRAIN_ELEVATED_START==='1') await delay(1800);
const instance=randomUUID();
const running=new Map();
const actions=createActions({workspace,skills,cache});
async function request(payload) {
  const response=await fetch('http://127.0.0.1:4173/api/think/agent/bridge',{
    method:'POST',headers:{'Content-Type':'application/json',Authorization:'Bearer '+key},redirect:'error',
    body:JSON.stringify({instance,...payload}),signal:AbortSignal.timeout(10000)});
  if(response.status===409) process.exit(0);
  if(!response.ok) throw Error('AI Brain '+response.status);
  return response.json();
}
// Keep native program approval on the interactive Windows desktop.
const confirmScript=await readFile(new URL('confirm.ps1',import.meta.url),'utf8');
let confirmation=Promise.resolve();
function consent(job,signal) {
  const prompt=confirmation.then(async()=>{
    signal.throwIfAborted();
    const label={run_program:'运行程序',run_skill:'执行技能脚本',desktop:'操作桌面',stdio_open:'启动本机 MCP 服务'}[job.operation];
    const input=label+'\n'+JSON.stringify(job.args,null,2);
    const reply=await execute('powershell.exe',['-NoProfile','-STA','-WindowStyle','Hidden','-Command',confirmScript],workspace,signal,{input,windowsHide:false});
    if(reply.code!==0 || reply.stdout.trim()!=='approved') throw Error('本机未允许此次操作。');
  });
  confirmation=prompt.catch(()=>{});
  return prompt;
}
async function startElevated() {
  const command=`$env:AI_BRAIN_ELEVATED_START='1'; $p=Start-Process -FilePath ${quotePowerShell(process.execPath)} -ArgumentList ${quotePowerShell('\"'+scriptPath+'\"')} -WorkingDirectory ${quotePowerShell(app)} -Verb RunAs -WindowStyle Normal -PassThru; if(-not $p){exit 1}`;
  const reply=await execute('powershell.exe',['-NoProfile','-NonInteractive','-Command',command],app,AbortSignal.timeout(175000));
  if(reply.code!==0) throw Error(reply.stderr || 'Windows 管理员确认未完成，可能已取消系统提示。');
}
async function run(job) {
  const ctrl=new AbortController();
  const signal=AbortSignal.any([ctrl.signal,AbortSignal.timeout(175000)]);
  running.set(job.id,ctrl);
  const result={id:job.id};
  try {
    if (job.operation === 'open_update_wizard') {
      if (running.size > 1) throw Error('请先等待本机任务完成。');
      const {openUpdateWizard} = await import('./update.mjs');
      result.value = await openUpdateWizard(app, signal);
    } else if(job.operation==='elevate') {
      if(administrator) throw Error('Windows 执行器已经处于管理员模式。');
      await startElevated();
      result.value={started:true};
    } else {
      if(['run_program','run_skill','desktop','stdio_open'].includes(job.operation)) await consent(job,signal);
      if(job.operation==='browser') result.value=await browser(job.session,job.args,signal);
      else if(job.operation.startsWith('stdio_')) result.value=await stdio(job,signal,workspace);
      else result.value=await actions(job.operation,job.args,signal);
    }
    if(Buffer.byteLength(JSON.stringify(result))>1800000) throw Error('结果过大，请缩小查询范围。');
  } catch(e) {delete result.value;result.error=e.message.slice(0,2000);}
  try {
    for(let attempt=0;attempt<3 && !ctrl.signal.aborted;attempt++) {
      try {await request({result,handoff:job.operation==='elevate' && result.value?.started===true});if(job.operation==='elevate' && result.value?.started) process.exit(0);break;} catch {await delay(1000);}
    }
  } finally {running.delete(job.id);}
}
console.log('AI 智库 · 本机操作已就绪，关闭窗口即可结束连接。工作区',workspace);
let failures=0;
while(failures<15) {
  try {
    const {job,cancel}=await request({host:{workspace,version:'1.0',interactive:true,administrator,running:running.size},running:[...running.keys()]});
    failures=0;
    for(const id of cancel) running.get(id)?.abort();
    if(job) void run(job);
    else if(running.size) await delay(350);
  } catch {
    failures++;
    await delay(2000);
  }
}
for(const job of running.values()) job.abort();
await closeClients();

