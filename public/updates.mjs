import { latestRelease } from './release.mjs';

const get = id => document.getElementById(id);
const check = get('checkRelease');
const install = get('installRelease');
const status = get('releaseStatus');
const notes = get('releaseNotes');
const toggle = get('autoRelease');
const badge = document.querySelector('button[data-tab="settings"]');
const tab = document.querySelector('[data-scope="updates"]');
const preference = 'ai-brain.check-releases';

async function installed() {
  const result = await fetch('/api/version', {cache:'no-store'});
  if (!result.ok) throw Error('无法读取本机版本，请重新启动 AI Brain。');
  const info = await result.json();
  get('installedVersion').textContent = `当前版本 v${info.version} · ${info.windows ? 'Windows 安装版' : '源码部署'}`;
  get('releaseGuide').textContent = info.windows
    ? '升级向导会在原安装目录备份程序和数据。确认升级前，请先保存工作并等待任务结束。'
    : '此实例使用源码部署。请在原项目中更新代码并重新构建服务。';
  return info;
}
async function checkNow() {
  check.disabled = true;
  install.hidden = notes.hidden = true;
  status.textContent = '正在检查正式版本…';
  try {
    const info = await installed();
    const release = await latestRelease(info.version, AbortSignal.timeout(12000));
    status.textContent = release.newer ? `发现新版 v${release.version}` :
      release.version === info.version ? '当前已是最新正式版' : `当前版本高于已发布的 v${release.version}`;
    for (const button of [badge, tab]) button?.classList.toggle('has-update', release.newer);
    if (!release.newer) return;
    notes.querySelector('div').textContent = release.notes;
    notes.hidden = !release.notes;
    notes.open = true;
    install.hidden = !info.windows || !release.digest;
    if (info.windows && !release.digest) status.textContent += ' · 请到发布页核对安装包。';
  } catch (error) {
    status.textContent = '更新检查失败，请检查网络或查看发布记录。';
  } finally { check.disabled = false; }
}
install.onclick = async () => {
  check.disabled = install.disabled = true;
  status.textContent = '正在下载并校验安装包…';
  try {
    const response = await fetch('/api/think/agent/upgrade', {
      method:'POST', headers:{'Content-Type':'application/json'}, body:'{}', signal:AbortSignal.timeout(155000)
    });
    const result = await response.json();
    if (!response.ok) throw Error(result.error);
    status.textContent = `请在 Windows 向导中确认升级到 v${result.version}，完成后刷新此页。`;
  } catch (error) {
    status.textContent = `${error.message} 也可从发布记录下载安装程序，选择原安装目录。`;
  } finally { check.disabled = install.disabled = false; }
};
check.onclick = checkNow;
toggle.checked = localStorage.getItem(preference) !== 'off';
toggle.onchange = () => localStorage.setItem(preference, toggle.checked ? 'on' : 'off');
if (toggle.checked) void checkNow();
else void installed().catch(error => { status.textContent = error.message; });
