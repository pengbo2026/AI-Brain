import { chromium } from 'playwright-core';
import { existsSync } from 'node:fs';
import { join } from 'node:path';
const sessions=new Map();
const selector='a[href],button,input:not([type=hidden]),textarea,select,[role=button],[contenteditable=true]';
export async function browser(session, args, signal) {
  let entry=sessions.get(session);
  if(args.action==='close') {
    sessions.delete(session);
    await entry?.browser.close();
    return {closed:true};
  }
  if(!entry) {
    if(args.action!=='open') throw Error('请先打开网页。');
    const paths=[chromium.executablePath(),join(process.env['ProgramFiles(x86)'],'Microsoft','Edge','Application','msedge.exe'),join(process.env.ProgramFiles,'Google','Chrome','Application','chrome.exe')];
    const executablePath=paths.find(path=>existsSync(path));
    if(!executablePath) throw Error('请安装 Edge 或 Chrome。');
    const instance=await chromium.launch({executablePath,headless:true,chromiumSandbox:true});
    const page=await instance.newPage({acceptDownloads:false});
    page.setDefaultTimeout(15000);
    entry={browser:instance,page};
    sessions.set(session,entry);
    instance.on('disconnected',()=>{if(sessions.get(session)===entry)sessions.delete(session);});
  }
  clearTimeout(entry.timer);
  const close=()=>entry.browser.close().catch(()=>{});
  entry.timer=setTimeout(close,600000).unref();
  signal.addEventListener('abort',close,{once:true});
  const {page}=entry;
  try {
    signal.throwIfAborted();
    const element=Number.isInteger(args.ref)?page.locator(selector).nth(args.ref):args.selector?page.locator(args.selector).first():null;
    switch(args.action) {
      case 'open': {
        const url=new URL(args.url);
        if(!['https:','http:'].includes(url.protocol) || url.username || url.password) throw Error('请输入完整的网页地址。');
        await page.goto(url.href,{waitUntil:'domcontentloaded'});
        break;
      }
      case 'read': break;
      case 'back': await page.goBack({waitUntil:'domcontentloaded'}); break;
      case 'scroll': await page.mouse.wheel(0,Number(args.dy)||500); break;
      case 'click': await element.click(); break;
      case 'fill': await element.fill(args.text); break;
      case 'press': await (element||page.keyboard).press(args.key); break;
      default: throw Error('未知浏览器操作。');
    }
    return {url:page.url(),title:await page.title(),text:(await page.locator('body').innerText()).slice(0,12500),
      controls:await page.locator(selector).evaluateAll(items=>items.slice(0,90).map((el,ref)=>({ref,tag:el.tagName,label:(el.getAttribute('aria-label')||el.innerText||el.placeholder||el.name||'').slice(0,80)})))};
  } finally {signal.removeEventListener('abort',close);}
}
