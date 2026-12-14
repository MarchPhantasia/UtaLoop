import { trackData } from './library.js';
import { music, musicQuality, MUSIC_QUALITIES } from './music-api.js';
import { showCover } from './music-art.js';
import { saveFile } from './native.js';
import { downloadMedia, lyricFiles, songBundle } from './song-files.js';
import { fmtSize, fmtTime, toast } from './util.js';

export function openSongDownload(song) {
  if (document.querySelector('.song-download[open]')) return;
  const dialog = document.createElement('dialog');
  dialog.className = 'song-download';
  dialog.setAttribute('aria-labelledby', 'download-title');
  dialog.innerHTML = `
    <header><h2 id="download-title" tabindex="-1" autofocus>下载歌曲与歌词</h2>
      <button class="download-close" type="button" aria-label="关闭下载">×</button>
    </header>
    <div class="download-body">
      <div class="download-track">
        <span aria-hidden="true">♫<img alt=""></span><div><strong></strong><small></small></div>
      </div>
      <fieldset>
        <div class="download-audio">
          <label><input type="checkbox" value="audio" checked>歌曲音频</label>
          <select aria-label="下载音质"></select>
        </div>
        <label class="download-cover"><input type="checkbox" value="cover">专辑封面</label>
        <div class="download-subhead"><b>歌词</b><button type="button" hidden>全选</button></div>
        <div class="download-lyrics"></div>
        <p class="download-note">正在读取歌词…</p>
      </fieldset>
    </div>
    <footer>
      <p role="status"></p>
      <button type="button" class="lyrics-only" hidden>只下载已选歌词</button>
      <progress aria-label="下载进度" hidden></progress>
      <div class="download-actions">
        <button type="button" class="download-cancel">取消</button>
        <button type="button" class="download-start" disabled>下载</button>
      </div>
    </footer>`;
  const $ = selector => dialog.querySelector(selector);
  const content = $('fieldset'), quality = $('select'), audio = $('[value=audio]'), cover = $('[value=cover]');
  const status = $('[role=status]'), note = $('.download-note'), progress = $('progress');
  const start = $('.download-start'), cancel = $('.download-cancel'), toggle = $('.download-subhead button');
  const lyricsOnly = $('.lyrics-only');
  const controller = new AbortController();
  const { signal } = controller;
  const choices = [];
  let loading = true, busy = false;
  for (const [value, label] of Object.entries(MUSIC_QUALITIES)) quality.add(new Option(label, value));
  quality.value = musicQuality();
  $('.download-track strong').textContent = song.name;
  $('.download-track small').textContent = [song.artist, song.duration && fmtTime(song.duration)].filter(Boolean).join(' · ');
  const selectedLyrics = () => choices.filter(({ input }) => input.checked).map(({ file }) => file);
  function refresh() {
    const lyrics = selectedLyrics();
    const count = Number(audio.checked) + Number(cover.checked) + lyrics.length;
    toggle.hidden = choices.length < 2;
    toggle.textContent = lyrics.length === choices.length ? '取消全选' : '全选';
    quality.disabled = !audio.checked;
    content.disabled = busy;
    start.disabled = loading || busy || !count;
    const single = audio.checked ? '下载音频' : cover.checked ? '下载封面' : '下载歌词';
    start.textContent = busy ? '正在下载…' : loading || !count ? '下载' : count > 1 ? '下载 ZIP（' + count + ' 项）' : single;
    cancel.textContent = busy ? '停止下载' : '取消';
    progress.hidden = !busy;
    lyricsOnly.hidden = true;
    status.removeAttribute('data-error');
    status.textContent = audio.checked ? '可下载的音质取决于网易云账号和歌曲权限。'
      : count > 1 ? '所选文件将一起保存为 ZIP。' : count ? '' : '请至少选择一项。';
  }
  async function loadLyrics() {
    try {
      const saved = await trackData('netease-' + song.id).catch(() => null);
      const cached = saved?.sourceLyrics;
      const raw = cached?.lrc || cached?.yrc ? cached : await music('lyrics', { id: song.id }, signal);
      if (signal.aborted) return;
      for (const file of lyricFiles(song, raw)) {
        const label = document.createElement('label');
        const input = document.createElement('input');
        input.type = 'checkbox';
        input.checked = file.suffix === '.lrc';
        input.value = file.suffix;
        const ext = document.createElement('small');
        ext.textContent = file.suffix.split('.').at(-1).toUpperCase();
        label.append(input, file.label, ext);
        choices.push({ input, file });
        $('.download-lyrics').append(label);
      }
      note.textContent = choices.length ? '' : '这首歌暂无可下载的歌词。';
    } catch {
      note.textContent = '歌词读取失败，请重新打开下载窗口重试。';
    }
    loading = false;
    refresh();
  }
  content.onchange = refresh;
  lyricsOnly.onclick = () => {
    audio.checked = cover.checked = false;
    refresh();
    start.click();
  };
  toggle.onclick = () => {
    const check = selectedLyrics().length !== choices.length;
    for (const { input } of choices) input.checked = check;
    refresh();
  };
  function close() {
    controller.abort();
    dialog.close();
    dialog.remove();
  }
  cancel.onclick = $('.download-close').onclick = close;
  dialog.oncancel = event => { event.preventDefault(); close(); };
  window.addEventListener('pagehide', close, { signal });
  window.addEventListener('hashchange', close, { signal });
  start.onclick = async () => {
    if (busy || start.disabled) return;
    busy = true;
    refresh();
    const files = selectedLyrics();
    async function addMedia(kind, label) {
      progress.removeAttribute('value');
      status.textContent = '正在获取' + label + '…';
      const file = await downloadMedia({ kind, id: song.id, level: quality.value }, signal, (loaded, size) => {
        progress.max = size;
        progress.value = loaded;
        status.textContent = '正在下载' + label + ' · ' + fmtSize(loaded) + ' / ' + fmtSize(size);
      });
      files.push(file);
    }
    try {
      if (cover.checked) await addMedia('cover', '封面');
      if (audio.checked) await addMedia('audio', '歌曲');
      signal.throwIfAborted();
      const { name, blob } = songBundle(song, files);
      await saveFile(blob, name);
      if (!signal.aborted) { close(); toast('已提交下载 · ' + name); }
    } catch (error) {
      if (signal.aborted) return;
      busy = false;
      refresh();
      status.dataset.error = '';
      status.textContent = error instanceof TypeError ? '下载中断，请检查网络后重试。' : error.message;
      lyricsOnly.hidden = error.status !== 403 || !selectedLyrics().length;
      (lyricsOnly.hidden ? start : lyricsOnly).focus({ preventScroll: true });
    }
  };
  document.body.append(dialog);
  showCover($('.download-track img'), { cover: song.cover, id: song.id, pixels: 128, signal });
  refresh();
  dialog.showModal();
  void loadLyrics();
}
