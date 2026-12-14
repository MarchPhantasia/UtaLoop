import { songLyrics } from './music-lyrics.js';

const utf8 = new TextEncoder();

export function songFileName({ name, artist, id }) {
  const text = [artist, name].filter(Boolean).join(' - ').normalize('NFC')
    .replace(/[\x00-\x1f<>:"/\\|?*\u202a-\u202e\u2066-\u2069]/g, '_').trim();
  // Leave room for the suffix on filesystems with a 255-byte component limit.
  let base = '';
  for (const char of text) {
    if (utf8.encode(base + char).length > 210) break;
    base += char;
  }
  base = base.replace(/[. ]+$/, '') || (/^\d{1,20}$/.test(id) ? 'UtaLoop-' + id : 'UtaLoop');
  return /^(?:con|prn|aux|nul|com\d|lpt\d)(?:\.|$)/i.test(base) ? '_' + base : base;
}

function stamp(seconds) {
  const ms = Math.round(seconds * 1000);
  const pair = n => String(n).padStart(2, '0');
  return '[' + pair(Math.floor(ms / 60000)) + ':' + pair(Math.floor(ms / 1000) % 60)
    + '.' + String(ms % 1000).padStart(3, '0') + ']';
}

export function lyricFiles(song, raw) {
  const { sentences } = songLyrics(song, raw);
  const lines = field => sentences.filter(row => row[field]).map(row => stamp(row.start) + row[field]).join('\r\n');
  const bilingual = sentences.some(row => row.translation) ? sentences.map(row =>
    stamp(row.start) + [row.text, row.translation].filter(Boolean).join(' / ')).join('\r\n') : '';
  const files = [
    ['原文', '.lrc', raw.lrc?.trim() ? raw.lrc : lines('text')],
    ['双语', '.双语.lrc', bilingual],
    ['中文翻译', '.翻译.lrc', raw.tlyric?.trim() ? raw.tlyric : lines('translation')],
    ['罗马音', '.罗马音.lrc', raw.romalrc?.trim() ? raw.romalrc : lines('sourceRoman')],
    ['逐字歌词', '.yrc', raw.yrc],
  ];
  return files.filter(([, , text]) => text?.trim()).map(([label, suffix, text]) =>
    ({ label, suffix, type: 'text/plain;charset=utf-8', chunks: [utf8.encode(text)] }));
}

const types = new Map([
  ['audio/mpeg', '.mp3'], ['audio/flac', '.flac'], ['audio/mp4', '.m4a'], ['audio/aac', '.aac'],
  ['audio/wav', '.wav'], ['audio/ogg', '.ogg'], ['image/jpeg', '.jpg'], ['image/png', '.png'], ['image/webp', '.webp'],
]);

export async function downloadMedia(input, signal, progress) {
  const response = await fetch('/music/download', { method: 'POST', signal,
    headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(input) });
  if (!response.ok) {
    const payload = await response.json().catch(() => null);
    throw Object.assign(Error(payload?.error || '下载失败，请检查音乐服务后重试'), { status: response.status });
  }
  const type = response.headers.get('content-type')?.split(';')[0];
  const suffix = types.get(type);
  const size = Number(response.headers.get('content-length'));
  if (!suffix || !type.startsWith(input.kind === 'cover' ? 'image/' : 'audio/') || !response.body
      || response.status !== 200 || !Number.isSafeInteger(size) || size <= 0) {
    await response.body?.cancel();
    throw Error('未取得有效文件，请重试');
  }
  const chunks = [], reader = response.body.getReader();
  let received = 0;
  while (true) {
    const { done, value } = await reader.read();
    if (done) break;
    chunks.push(value);
    received += value.length;
    progress(received, size);
  }
  if (received !== size) throw Error('下载中断，请重试');
  return { type, suffix, chunks };
}

// ZIP "store" mode. Audio is already compressed. Keep the original chunks
// as Blob parts instead of allocating a second contiguous audio buffer.
const crcTable = Uint32Array.from({ length: 256 }, (_, value) => {
  for (let i = 0; i < 8; i++) value = (value >>> 1) ^ (value & 1 ? 0xedb88320 : 0);
  return value;
});

function header(length, fields) {
  const view = new DataView(new ArrayBuffer(length));
  for (const [offset, value] of fields) view.setUint32(offset, value, true);
  return view.buffer;
}

export function songBundle(song, files) {
  const base = songFileName(song);
  if (files.length === 1) {
    const [file] = files;
    return { name: base + file.suffix, blob: new Blob(file.chunks, { type: file.type }) };
  }
  const parts = [], directory = [];
  const now = new Date();
  const date = ((now.getFullYear() - 1980) << 9) | ((now.getMonth() + 1) << 5) | now.getDate();
  const time = (now.getHours() << 11) | (now.getMinutes() << 5) | (now.getSeconds() >> 1);
  let offset = 0, directorySize = 0;
  for (const { suffix, chunks } of files) {
    const name = utf8.encode(base + suffix);
    let crc = -1, size = 0;
    for (const chunk of chunks) {
      size += chunk.length;
      for (let i = 0; i < chunk.length; i++) crc = (crc >>> 8) ^ crcTable[(crc ^ chunk[i]) & 255];
    }
    // Shared fields from version-needed through extra-field length.
    const fields = header(26, [[0, 20 | (0x800 << 16)], [6, time | (date << 16)],
      [10, ~crc], [14, size], [18, size], [22, name.length]]);
    parts.push(header(4, [[0, 0x04034b50]]), fields, name);
    for (const chunk of chunks) parts.push(chunk);
    directory.push(new Uint8Array([0x50, 0x4b, 0x01, 0x02, 20, 0]), fields, header(14, [[10, offset]]), name);
    offset += 30 + name.length + size;
    directorySize += 46 + name.length;
  }
  if (offset + directorySize >= 0xffffffff) throw Error('文件过大，请分开下载');
  const end = header(22, [[0, 0x06054b50], [8, files.length | (files.length << 16)], [12, directorySize], [16, offset]]);
  return { name: base + '.zip', blob: new Blob([...parts, ...directory, end], { type: 'application/zip' }) };
}
