import { TextSearchIndex } from '@deepseek-ai/dsh-util-text-search';
import { createHash, randomUUID } from 'node:crypto';
import { link, lstat, readFile, mkdir, readdir, writeFile, rename, unlink, cp } from 'node:fs/promises';
import { join, resolve, dirname, extname, isAbsolute } from 'node:path';
import { spawn } from 'node:child_process';
import { fileURLToPath } from 'node:url';

const hash = buf => createHash('sha256').update(buf).digest('hex');
const privateName = /^(?:\.env(?:\..*)?|\.git|_管理|agent_secrets|id_ed25519|id_rsa|credentials\.json|.*\.(?:pem|key|pfx|p12))$/i;
export async function inside(root, path='.') {
  if(typeof path!=='string' || isAbsolute(path) || /[:\0*?"<>|]/.test(path)) throw Error('需要工作区内的相对路径。');
  let target=resolve(root);
  for (const part of path.split(/[\\/]/)) {
    if (!part || part==='.') continue;
    if (/[ .]$/.test(part) || privateName.test(part) || /^(con|prn|aux|nul|com\d|lpt\d)(\.|$)/i.test(part)) throw Error('此路径无法访问。');
    target=join(target,part);
    const info=await lstat(target).catch(e=>{if(e.code!=='ENOENT') throw e;});
    if(info?.isSymbolicLink() || info?.nlink>1 && info.isFile()) throw Error('请选取普通文件或目录。');
  }
  return target;
}
async function browse(root,args,signal) {
  const target=await inside(root,args.path);
  const offset=Math.max(0,Number(args.offset)||0);
  if(args.action==='list') {
    const entries=await readdir(target,{withFileTypes:true});
    const names=entries.filter(e=>!privateName.test(e.name) && !e.isSymbolicLink()).map(e=>e.name+(e.isDirectory()?'/':''));
    const sorted=args.query?new TextSearchIndex(names,name=>({fuzzy:[name]})).search(args.query):names;
    return {items:sorted.slice(offset,offset+180),total:sorted.length};
  }
  if(args.action==='read') {
    if((await lstat(target)).size>8_000_000) throw Error('文本文件超过 8 MB。');
    const bytes=await readFile(target,{signal});
    if(bytes.includes(0)) throw Error('仅支持读取文本文件。');
    const text=bytes.toString('utf8');
    return {sha256:hash(bytes),total:text.length,text:text.slice(offset,offset+18000)};
  }
  if(args.action==='search') {
    if(!args.query?.trim()) throw Error('请输入查询内容。');
    const matches=[], dirs=[args.path];
    let scanned=0;
    while(dirs.length && matches.length<60 && scanned<2500) {
      signal.throwIfAborted();
      const dir=dirs.pop();
      for(const entry of await readdir(await inside(root,dir),{withFileTypes:true})) {
        if (entry.isSymbolicLink() || privateName.test(entry.name) || entry.name==='node_modules') continue;
        const path=join(dir,entry.name);
        if(entry.isDirectory()) dirs.push(path);
        if(!entry.isFile()) continue;
        if(++scanned>2500 || matches.length>=60) break;
        const file=await inside(root,path);
        if((await lstat(file)).size>2_000_000) continue;
        const content=await readFile(file,'utf8');
        if(content.includes('\0')) continue;
        const index=content.toLowerCase().indexOf(args.query.toLowerCase());
        if(index>=0) matches.push({path,snippet:content.slice(Math.max(0,index-60),index+140)});
      }
    }
    return {scanned,matches,truncated:!!dirs.length || scanned>=2500 || matches.length>=60};
  }
  if(args.action==='mkdir') {await mkdir(target,{recursive:true});return {directory:target};}
  if(!['write','edit'].includes(args.action) || typeof args.content!=='string') throw Error('无效文件操作。');
  let content=args.content;
  if(args.action==='edit') {
    if(!args.sha256 || !args.oldText || typeof args.oldText!=='string')throw Error('请先读取文件并指定原文。');
    if((await lstat(target)).size>8000000)throw Error('文本文件超过 8 MB。');
    const old=await readFile(target,'utf8');
    const at=old.indexOf(args.oldText);
    if(at<0 || at!==old.lastIndexOf(args.oldText))throw Error('要替换的原文需要在文件中恰好出现一次。');
    content=old.slice(0,at)+args.content+old.slice(at+args.oldText.length);
  }
  await mkdir(dirname(target),{recursive:true});
  const tmp=target+'.'+randomUUID()+'.tmp';
  await writeFile(tmp,content,{flag:'wx',signal});
  try {
    signal.throwIfAborted();
    if(args.sha256) {
      if(hash(await readFile(target))!==args.sha256) throw Error('文件已变化，请重新读取。');
      await rename(tmp,target);
    } else {
      await link(tmp,target);
    }
    return {file:target,sha256:hash(content)};
  } finally {await unlink(tmp).catch(()=>{});}
}
function stringArgs(list=[]) {
  if(!Array.isArray(list) || list.some(x=>typeof x!=='string')) throw Error('程序参数须为字符串数组。');
  return list;
}
export function execute(program,args,cwd,signal,options={}) {
  signal.throwIfAborted();
  return new Promise((resolve,reject)=>{
    const {SystemRoot,USERPROFILE,LOCALAPPDATA,APPDATA,TEMP,TMP,PATH,ProgramFiles,ComSpec,PATHEXT}=process.env;
    const env={SystemRoot,USERPROFILE,LOCALAPPDATA,APPDATA,TEMP,TMP,PATH,ProgramFiles,ComSpec,PATHEXT,PYTHONUTF8:'1',...options.env};
    const proc=spawn(program,stringArgs(args),{cwd,env,windowsHide:options.windowsHide ?? true,shell:false,stdio:['pipe','pipe','pipe']});
    let stdout='',stderr='';
    proc.stdout.setEncoding('utf8');proc.stderr.setEncoding('utf8');
    proc.stdout.on('data',chunk=>{stdout=(stdout+chunk).slice(0,55000);});
    proc.stderr.on('data',chunk=>{stderr=(stderr+chunk).slice(0,8000);});
    proc.stdin.on('error',()=>{});
    proc.stdin.end(options.input || '');
    const stop=()=>{
      if(proc.pid && proc.exitCode===null) spawn(join(SystemRoot,'System32','taskkill.exe'),['/pid',String(proc.pid),'/t','/f'],{windowsHide:true,stdio:'ignore'}).on('error',()=>proc.kill());
    };
    signal.addEventListener('abort',stop,{once:true});
    proc.once('error',reject);
    proc.once('close',code=>{
      signal.removeEventListener('abort',stop);
      if(signal.aborted) reject(signal.reason);
      else resolve({code,stdout,stderr});
    });
  });
}
export function createActions({workspace,skills,cache}) {
  const writes=new Map();
  return async function run(operation,args,signal) {
    if(operation==='workspace') {
      if(!['mkdir','write','edit'].includes(args.action)) return browse(workspace,args,signal);
      const target=(await inside(workspace,args.path)).toLowerCase();
      if(writes.has(target)) throw Error('文件正在写入，请稍后重试。');
      writes.set(target,true);
      try{return await browse(workspace,args,signal);}finally{writes.delete(target);}
    }
    if(operation==='run_program') {
      const cwd=await inside(workspace,args.cwd);
      return execute(args.program,args.args,cwd,signal);
    }
    if(operation==='desktop') {
      const script=await readFile(fileURLToPath(new URL('desktop.ps1',import.meta.url)),'utf8');
      const reply=await execute('powershell.exe',['-NoProfile','-NonInteractive','-Command',script],workspace,signal,{input:JSON.stringify(args)});
      if(reply.code!==0) throw Error(reply.stderr || '桌面操作失败。');
      return JSON.parse(reply.stdout);
    }
    if(!['skill_files','run_skill'].includes(operation) || !/^(?:\.system\/)?[^\\/]+$/.test(args.skill)) throw Error('无效技能。');
    const root=await inside(skills,args.skill);
    await lstat(await inside(root,'SKILL.md'));
    const file=await inside(root,args.path);
    if(operation==='skill_files') {
      return browse(root,{...args,action:(await lstat(file)).isDirectory()?'list':'read'},signal);
    }
    const params=stringArgs(args.args);
    const extension=extname(file).toLowerCase();
    if(extension==='.py') {
      const requirements=await inside(root,'requirements.txt');
      const flags=args.dependencies ? ['--with-requirements',requirements] : [];
      try {return await execute('uv.exe',['run','--no-project',...flags,'--','python',file,...params],workspace,signal);}
      catch(error){
        if(error.code!=='ENOENT')throw error;
        if(args.dependencies)throw Error('请先安装 uv，以便为技能准备独立的 Python 依赖。');
        return execute('python.exe',[file,...params],workspace,signal);
      }
    }
    if(extension==='.ps1') {
      const reply=await execute('powershell.exe',['-NoProfile','-NonInteractive','-File',file,...params],workspace,signal);
      if(reply.code!==0 && /UnauthorizedAccess|PSSecurityException/.test(reply.stderr)) throw Error('Windows 的脚本执行策略阻止了这个 PowerShell 技能。');
      return reply;
    }
    if(!['.js','.mjs','.cjs'].includes(extension)) throw Error('支持 Python、JavaScript 和 PowerShell 脚本。');
    if(!args.dependencies) return execute(process.execPath,[file,...params],workspace,signal);
    const packageFile=await inside(root,'package.json');
    const target=join(cache,hash(root+await readFile(packageFile,'utf8')).slice(0,24));
    await cp(root,target,{recursive:true,filter:async path=>!(await lstat(path)).isSymbolicLink() && !path.split(/[\\/]/).some(part=>privateName.test(part)||part==='node_modules')});
    const npm=join(process.env.ProgramFiles,'nodejs','node_modules','npm','bin','npm-cli.js');
    const install=await execute(process.execPath,[npm,'install','--no-audit','--no-fund','--ignore-scripts'],target,signal);
    if(install.code!==0) return install;
    return execute(process.execPath,[await inside(target,args.path),...params],workspace,signal);
  };
}
