const repository = 'MarchPhantasia/UtaLoop';
const releasesURL = `https://api.github.com/repos/${repository}/releases?per_page=30`;
const releasePrefix = `/${repository}/releases/download/`;
const appId = 'app.linguatrack.mobile';
const manifestName = 'android-update.json';

function httpsURL(input, base) {
  const url = new URL(input, base);
  if (url.protocol !== 'https:' || url.username || url.password || url.hash || url.hostname === 'localhost') {
    throw Error('更新源和安装包须使用 HTTPS 地址');
  }
  return url;
}

export const normalizeAndroidUpdateSource = input => input.trim() ? httpsURL(input.trim()).href : '';

function githubAsset(url, suffix) {
  return url.origin === 'https://github.com' && url.pathname.startsWith(releasePrefix) && url.pathname.endsWith(suffix);
}

export async function findAndroidUpdate(source, installed, getJson) {
  const build = Number(installed?.build);
  if (!/^[1-9]\d*$/.test(installed?.build) || !Number.isSafeInteger(build)) throw Error('无法读取当前 Android 版本');
  let manifest = source;
  if (!manifest) {
    const releases = await getJson(releasesURL);
    if (!Array.isArray(releases)) throw Error('发行列表格式无效');
    const asset = releases.filter(release => !release.draft && !release.prerelease)
      .flatMap(release => release.assets || []).find(asset => asset.name === manifestName);
    if (!asset) return null;
    const url = httpsURL(asset.browser_download_url);
    if (!githubAsset(url, '/' + manifestName)) throw Error('官方更新清单地址无效');
    manifest = url.href;
  }
  const data = await getJson(manifest);
  if (data?.appId !== appId || !Number.isSafeInteger(data.versionCode) || data.versionCode < 1
      || !/^\d+\.\d+\.\d+$/.test(data.version) || typeof data.apk !== 'string' || !data.apk) {
    throw Error('Android 更新清单无效');
  }
  const url = httpsURL(data.apk, manifest);
  if (!url.pathname.endsWith('.apk') || (source ? url.origin !== new URL(source).origin : !githubAsset(url, '.apk'))) {
    throw Error('Android 安装包地址与更新源不匹配');
  }
  return data.versionCode > build ? { version: data.version, url: url.href } : null;
}
