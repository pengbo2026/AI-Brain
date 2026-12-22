import { spawn } from 'node:child_process';
import { createHash } from 'node:crypto';
import { mkdir, mkdtemp, readFile, writeFile } from 'node:fs/promises';
import { join, resolve } from 'node:path';
import { latestRelease } from '../public/release.mjs';

// The web page cannot supply a URL, file path, checksum or command to the Windows host.
export async function openUpdateWizard(app, signal) {
  const root = resolve(app, '..');
  const {version} = JSON.parse(await readFile(join(app, 'package.json'), 'utf8'));
  const release = await latestRelease(version, signal);
  if (!release.newer || !release.digest) throw Error('没有可验证的新版安装程序，请查看正式发布页。');
  const response = await fetch(release.url, {signal});
  if (!response.ok) throw Error('下载失败，请检查网络后重试。');
  const bytes = Buffer.from(await response.arrayBuffer());
  if (createHash('sha256').update(bytes).digest('hex') !== release.digest) throw Error('安装包校验失败，请稍后重试。');
  const directory = join(root, '更新下载');
  await mkdir(directory, {recursive:true});
  const folder = await mkdtemp(join(directory, `v${release.version}-`));
  const installer = join(folder, 'AI-Brain-Setup-x64.exe');
  await writeFile(installer, bytes, {flag:'wx'});
  await new Promise((resolve, reject) => {
    const wizard = spawn(installer, ['--upgrade-from', root], {cwd:folder, detached:true, stdio:'ignore'});
    wizard.once('error', reject);
    wizard.once('spawn', () => { wizard.unref(); resolve(); });
  });
  return {version: release.version};
}
