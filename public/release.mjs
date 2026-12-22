export const releasesUrl = 'https://github.com/pengbo2026/AI-Brain/releases';
const endpoint = 'https://api.github.com/repos/pengbo2026/AI-Brain/releases/latest';
const installerName = 'AI-Brain-Setup-x64.exe';

export function newerVersion(candidate, current) {
  const parts = [candidate, current].map(value => {
    if (!/^\d{1,6}\.\d{1,6}\.\d{1,6}$/.test(value)) throw Error('无法识别版本号。');
    return value.split('.').map(Number);
  });
  for (let i = 0; i < 3; i++) {
    if (parts[0][i] !== parts[1][i]) return parts[0][i] > parts[1][i];
  }
  return false;
}

export async function latestRelease(current, signal) {
  const response = await fetch(endpoint, {signal, cache: 'no-store', redirect: 'error', credentials: 'omit', referrerPolicy: 'no-referrer'});
  if (!response.ok) throw Error('暂时无法查询 GitHub 发布记录，请稍后重试。');
  const release = await response.json();
  if (release.draft || release.prerelease || !/^v\d+\.\d+\.\d+$/.test(release.tag_name)) throw Error('未找到可用的正式版本。');
  const version = release.tag_name.slice(1);
  const url = `${releasesUrl}/download/v${version}/${installerName}`;
  const file = release.assets?.find(asset => asset.name === installerName && asset.browser_download_url === url);
  const digest = /^sha256:[a-f0-9]{64}$/i.test(file?.digest) ? file.digest.slice(7).toLowerCase() : null;
  return {version, newer: newerVersion(version, current), notes: String(release.body || '').slice(0, 5000), url, digest};
}
