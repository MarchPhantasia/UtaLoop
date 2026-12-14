/** Exercise both local servers with synthetic media. Run from the project root:
 * node tests/check_music_download.cjs [playwright-module] [python-executable]
 */
const assert = require('node:assert/strict');
const { spawn } = require('node:child_process');
const { once } = require('node:events');
const { readFile } = require('node:fs/promises');
const { createInterface } = require('node:readline');
const { chromium } = require(process.argv[2] || 'playwright');
const { unzipSync } = require('fflate');
const { createMusicServer } = require('../services/netease/server.cjs');

const wav = Buffer.alloc(44 + 160000);
wav.write('RIFF'); wav.writeUInt32LE(wav.length - 8, 4); wav.write('WAVEfmt ', 8);
wav.writeUInt32LE(16, 16); wav.writeUInt16LE(1, 20); wav.writeUInt16LE(1, 22);
wav.writeUInt32LE(8000, 24); wav.writeUInt32LE(16000, 28); wav.writeUInt16LE(2, 32);
wav.writeUInt16LE(16, 34); wav.write('data', 36); wav.writeUInt32LE(wav.length - 44, 40);
for (let i = 44; i < wav.length; i += 2) wav.writeInt16LE(Math.round(3000 * Math.sin((i - 44) * Math.PI * 440 / 8000)), i);
const cover = Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII=', 'base64');
const song = { id: 73, name: '音の練習', ar: [{ name: '合成' }], dt: 10000, al: { picUrl: 'https://p1.music.126.net/test.png' } };
const lrc = '[00:01.00]合成音';
const requested = [];
let hold;
const api = {
  cloudsearch: () => ({ body: { result: { songs: [song] } } }),
  song_detail: () => ({ body: { songs: [song] } }),
  lyric_new: () => ({ body: { lrc: { lyric: lrc }, tlyric: { lyric: '[00:01.00]测试音' } } }),
  song_download_url_v1: ({ id, level }) => {
    requested.push([id, level]);
    return { body: { data: level === 'hires' ? null : { id, level, size: wav.length, url: 'https://m7.music.126.net/song.wav' } } };
  },
};
const service = createMusicServer(api, undefined, Date.now, null, '1', async url => {
  const image = url.pathname.endsWith('.png');
  if (!image && hold) await hold.promise;
  const bytes = image ? cover : wav;
  return new Response(bytes, { headers: { 'Content-Type': image ? 'image/png' : 'audio/wav', 'Content-Length': bytes.length } });
});

(async () => {
  let site, browser;
  try {
    service.listen(0, '127.0.0.1');
    await once(service, 'listening');
    site = spawn(process.argv[3] || 'python', ['-u', '-c', [
      'from functools import partial',
      'from pipeline.serve import BoundedHTTPServer, RangeHandler',
      'RangeHandler.music_port = ' + service.address().port,
      'site = BoundedHTTPServer(("127.0.0.1", 0), partial(RangeHandler, directory="web"))',
      'print(site.server_port)',
      'site.serve_forever()',
    ].join('\n')], { cwd: process.cwd(), windowsHide: true, stdio: ['ignore', 'pipe', 'inherit'] });
    const [port] = await Promise.race([once(createInterface({ input: site.stdout }), 'line'),
      once(site, 'exit').then(() => { throw Error('Local web server stopped'); })]);
    const origin = 'http://127.0.0.1:' + port;
    browser = await chromium.launch({ headless: true });
    const page = await browser.newPage({ viewport: { width: 1120, height: 740 }, reducedMotion: 'reduce' });
    const errors = [], downloads = [];
    page.setDefaultTimeout(7000);
    page.on('pageerror', e => errors.push(e.message));
    page.on('download', download => downloads.push(download));
    await page.route('**/*', route => {
      const url = new URL(route.request().url());
      if (url.origin === origin) return route.continue();
      if (url.hostname === 'p1.music.126.net') return route.fulfill({ contentType: 'image/png', body: cover });
      return route.abort();
    });
    await page.goto(origin + '/music.html#search?query=test');
    const trigger = page.locator('.song-menu-trigger').first();
    const open = async () => {
      await trigger.click();
      await page.getByRole('menuitem', { name: '下载歌曲与歌词' }).click();
      await page.locator('.download-lyrics input').first().waitFor();
    };
    const start = page.locator('.download-start');
    async function save(suffix, button = start) {
      const ready = page.waitForEvent('download');
      await button.click();
      const download = await ready;
      assert.equal(download.suggestedFilename(), '合成 - 音の練習' + suffix);
      return readFile(await download.path());
    }
    await open();
    await page.getByLabel('专辑封面').check();
    await page.locator('.download-subhead button').click();
    const files = unzipSync(await save('.zip'));
    assert.deepEqual(Buffer.from(files['合成 - 音の練習.wav']), wav);
    assert.deepEqual(Buffer.from(files['合成 - 音の練習.png']), cover);
    assert.equal(Buffer.from(files['合成 - 音の練習.lrc']).toString(), lrc);
    assert.equal(Object.keys(files).length, 5);
    await page.setViewportSize({ width: 360, height: 640 });
    await open();
    await page.getByLabel('下载音质').selectOption('hires');
    await start.click();
    await page.locator('.song-download [data-error]').waitFor();
    assert.equal(downloads.length, 1);
    assert.equal((await save('.lrc', page.getByRole('button', { name: '只下载已选歌词' }))).toString(), lrc);
    assert.deepEqual(requested, [['73', 'standard'], ['73', 'hires']]);
    await open();
    hold = Promise.withResolvers();
    const pending = page.waitForRequest('**/music/download');
    await start.click();
    await pending;
    await page.getByRole('button', { name: '停止下载' }).click();
    hold.resolve();
    await page.goto(origin + '/index.html');
    await page.evaluate(async () => {
      const { put } = await import('/js/store.js');
      await put('tracks', 'netease-73', { id: 'netease-73', musicId: 73, title: '音の練習', artist: '合成',
        lang: 'ja', duration: 10, status: 'ready', audio: { type: 'audio/wav' } });
    });
    await page.reload();
    await page.locator('.card-a').click();
    await page.getByRole('menuitem', { name: '下载歌曲与歌词' }).click();
    await page.locator('.download-lyrics input').first().uncheck();
    assert.deepEqual(await save('.wav'), wav);
    assert.equal(downloads.length, 3);
    assert.deepEqual(errors, []);
    console.log('PASS song menu, ZIP, audio, cover, lyrics, denied quality, cancellation and home library');
  } finally {
    hold?.resolve();
    await browser?.close();
    site?.kill();
    service.closeAllConnections();
    service.close();
  }
})().catch(error => { console.error(error); process.exitCode = 1; });
