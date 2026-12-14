import { music, musicQuality, saveMusicQuality, MUSIC_QUALITIES } from './music-api.js';
import { button, navRow, segRow } from './rows.js';
import { closeSheet, openSheet } from './sheet.js';
import { el, fmtSize } from './util.js';

const preference = 'utaloop.music.retention';
const periods = [['session', '仅本次'], ['30d', '30 天'], ['long', '长期记住']];

function preferredMode() {
  try {
    const value = localStorage.getItem(preference);
    if (periods.some(([mode]) => mode === value)) return value;
  } catch { /* Storage may be disabled. */ }
  return '30d';
}

function rememberMode(mode) {
  try { localStorage.setItem(preference, mode); } catch { /* Keep the in-memory selection. */ }
}

export function musicSettingsEntry({ onBack } = {}) {
  const row = navRow('网易云设置', '扫码登录、播放音质与歌曲缓存', {
    onPick: () => openMusicSettings({ onBack, onQuality: refresh }),
  });
  row.setAttribute('aria-haspopup', 'dialog');
  function refresh() { row.setValue(MUSIC_QUALITIES[musicQuality()]); }
  refresh();
  return row;
}

function cacheSettings(signal) {
  const box = el('section', 'music-cache');
  box.hidden = true;
  box.innerHTML = `
    <div class="music-cache-head"><h3>歌曲缓存</h3><span></span></div>
    <form novalidate>
      <label for="song-cache-limit">容量上限（MB）</label>
      <input id="song-cache-limit" inputmode="numeric" autocomplete="off">
      <button type="submit" class="btn">应用</button>
    </form>
    <p class="music-hint">设为 0 会清空缓存，之后只在线播放。</p>
    <details><summary>缓存位置与清理</summary>
      <p class="music-hint"></p><button type="button" class="btn">清理歌曲缓存</button>
    </details>
    <p role="status"></p>`;
  const input = box.querySelector('input'), form = box.querySelector('form');
  const details = box.querySelector('details'), hint = box.querySelector('.music-hint'), message = box.querySelector('[role=status]');
  let timer, revision = 0;
  signal.addEventListener('abort', () => clearTimeout(timer), { once: true });
  async function update(action = 'cache-info', limitMiB) {
    const current = ++revision;
    clearTimeout(timer);
    const change = action !== 'cache-info';
    const controls = box.querySelectorAll('input, button');
    if (change) {
      for (const item of controls) item.disabled = true;
      message.textContent = '正在更新歌曲缓存…';
    }
    try {
      const data = await music(action, limitMiB === undefined ? {} : { limitMiB }, signal);
      if (current !== revision || !data || signal.aborted) return;
      box.hidden = false;
      form.hidden = details.hidden = hint.hidden = !data.available;
      box.querySelector('details p').textContent = data.directory;
      box.querySelector('.music-cache-head span').textContent = data.available ? fmtSize(data.usedBytes) + ' 已用' : '';
      if (!data.available) {
        message.textContent = '歌曲缓存不可用，请检查缓存目录的写入权限。';
        return;
      }
      if (change || !input.value) input.value = data.limitMiB;
      message.textContent = data.pendingBytes ? fmtSize(data.pendingBytes) + ' 正在使用，播放结束后清理。'
        : action === 'cache-clear' ? '歌曲缓存已清空。' : change ? '容量上限已更新。' : '';
      if (data.pendingBytes) timer = setTimeout(() => update(), 2500);
    } catch (error) {
      if (current !== revision || signal.aborted) return;
      box.hidden = false;
      if (!change && !input.value) form.hidden = details.hidden = hint.hidden = true;
      message.textContent = error.message;
    } finally {
      if (change) for (const item of controls) item.disabled = false;
    }
  }
  form.onsubmit = event => {
    event.preventDefault();
    const value = input.value.trim(), limit = Number(value);
    if (!/^\d+$/.test(value) || !Number.isSafeInteger(limit * 1024 * 1024)) {
      input.setAttribute('aria-invalid', 'true');
      message.textContent = '请输入大于或等于 0 的整数。';
      input.focus();
      return;
    }
    input.removeAttribute('aria-invalid');
    void update('cache-limit', limit);
  };
  details.querySelector('button').onclick = () => void update('cache-clear');
  void update();
  return box;
}

// The account belongs to the music service. Opening this sheet never starts
// a login or changes the retention period unless the user requests it.
export function openMusicSettings({ onBack, onQuality, onSession, signIn = false } = {}) {
  const page = new AbortController();
  const { signal } = page;
  const body = el('div', 'music-preferences');
  const name = el('b', '', '正在检查登录…');
  const action = button('扫码登录');
  const forget = button('退出本机登录', { onPick: signOut });
  forget.hidden = true;
  const profile = el('div', 'music-profile');
  profile.append(el('span', 'record-icon'), name, action);
  const message = el('p');
  message.setAttribute('role', 'status');
  const qr = el('img');
  qr.alt = '网易云音乐登录二维码';
  qr.width = qr.height = 158;
  qr.hidden = true;
  let mode = preferredMode(), signedIn = false, pending = true, failed = false, login, timer;
  const retention = segRow('登录保留时间', '', () => mode, async next => {
    if (pending || login) return;
    pending = true;
    paint('正在保存…');
    try {
      const active = await music('retention', { mode: next }, signal);
      mode = active || next;
      rememberMode(mode);
      if (signedIn && !active) { signedIn = false; name.textContent = '未登录'; onSession?.(); }
      paint(active ? '已应用到当前登录。' : '下次扫码登录时生效。');
    } catch (error) { paint(error.message); }
    finally { pending = false; paint(); }
  }, periods);
  const qualityStatus = el('p');
  qualityStatus.setAttribute('role', 'status');
  const quality = segRow('播放音质', '', musicQuality, value => {
    const saved = saveMusicQuality(value);
    quality.refresh();
    qualityStatus.textContent = saved ? '音质设置已保存。' : '无法保存音质设置。';
    if (saved) onQuality?.();
  }, Object.entries(MUSIC_QUALITIES));
  const hint = el('p', 'music-hint');
  function paint(text) {
    if (signal.aborted) return;
    if (text !== undefined) message.textContent = text;
    action.disabled = pending && !login;
    forget.hidden = pending || !failed || !signedIn;
    action.querySelector('span').textContent = login ? '取消扫码' : failed ? '重试' : signedIn ? '退出登录' : '扫码登录';
    action.classList.toggle('btn-main', !signedIn && !login);
    retention.refresh();
    for (const item of retention.querySelectorAll('button')) item.disabled = pending || !!login || failed;
    hint.textContent = { session: '关闭本机音乐服务后需重新登录。', '30d': '在本机加密保存 30 天，授权失效后需重新扫码。',
      long: '在本机加密保存，持续使用时自动续期。' }[mode];
  }
  function stopScan() {
    clearTimeout(timer);
    login?.abort();
    login = null;
    qr.hidden = true;
    qr.removeAttribute('src');
  }
  async function scan() {
    login = new AbortController();
    const scanSignal = login.signal;
    paint('正在获取二维码…');
    function fail(error) {
      if (scanSignal.aborted) return;
      stopScan();
      paint(error.message);
    }
    async function poll() {
      try {
        if (document.hidden) { timer = setTimeout(poll, 2500); return; }
        const code = await music('poll', {}, scanSignal);
        if (code === 803) {
          stopScan();
          onSession?.();
          await readAccount();
          return;
        }
        if (code === 800) throw Error('二维码已过期，请重新扫码。');
        paint(code === 802 ? '已扫码，等待手机确认。' : '请用网易云音乐扫码。');
        timer = setTimeout(poll, 2200);
      } catch (error) { fail(error); }
    }
    try {
      qr.src = await music('qr', { mode }, scanSignal);
      qr.hidden = false;
      paint('请用网易云音乐扫码。');
      timer = setTimeout(poll, 1500);
    } catch (error) { fail(error); }
  }
  async function readAccount(autoScan = false) {
    pending = true;
    paint('');
    try {
      const active = await music('retention', {}, signal);
      signedIn = !!active;
      if (active) { mode = active; rememberMode(mode); }
      const account = active && await music('account', {}, signal);
      signedIn = !!account;
      failed = false;
      name.textContent = account?.name || '未登录';
    } catch (error) {
      failed = true;
      name.textContent = signedIn ? '已保存登录，账号信息暂不可用' : '无法确认登录状态';
      paint(error.message);
    } finally { pending = false; paint(); }
    if (autoScan && !signedIn && !failed && !signal.aborted) void scan();
  }
  action.onclick = () => {
    if (login) { stopScan(); paint(''); return; }
    if (failed) return readAccount();
    if (!signedIn) return scan();
    return signOut();
  };
  async function signOut() {
    pending = true;
    paint('正在退出…');
    try {
      await music('logout', {}, signal);
      failed = false;
      signedIn = false;
      name.textContent = '未登录';
      paint('本机登录已清除。');
      onSession?.();
    } catch (error) { paint(error.message); }
    finally { pending = false; paint(); }
  }
  body.append(profile, qr, message, forget, retention, hint, quality,
    el('p', 'music-hint', '下次打开歌曲时生效。下载时可单独选择音质。'), qualityStatus, cacheSettings(signal));
  const actions = onBack ? [button('返回', { glyph: 'i-back', onPick: closeSheet })] : [];
  const view = openSheet('网易云设置', body, { cls: 'sheet-tall music-settings-sheet', actions, onBack,
    onClose: () => { stopScan(); page.abort(); } });
  window.addEventListener('pagehide', () => view.close(), { once: true, signal });
  void readAccount(signIn);
}
