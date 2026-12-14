import assert from 'node:assert/strict';
import { once } from 'node:events';
import test from 'node:test';
import { crc32 } from 'node:zlib';
import { unzipSync } from 'fflate';
import musicServer from '../services/netease/server.cjs';
import { lyricFiles, songBundle, songFileName } from '../web/js/song-files.js';

const song = { id: 123, name: '春の練習', artist: 'A/B', duration: 2 };
const raw = { lrc: '[00:01.25]春の練習', tlyric: '[00:01.25]春天的练习', romalrc: '[00:01.25]haru no renshuu',
  yrc: '[1250,500](1250,500,0)春の練習' };

test('download keeps raw originals, aligns bilingual lines and supports YRC-only tracks', async () => {
  const files = lyricFiles(song, raw);
  assert.equal(files.length, 5);
  const get = async suffix => {
    const { name, blob } = songBundle(song, files.filter(file => file.suffix === suffix));
    assert.equal(name, 'A_B - 春の練習' + suffix);
    return blob.text();
  };
  assert.equal(await get('.lrc'), raw.lrc);
  assert.equal(await get('.双语.lrc'), '[00:01.250]春の練習 / 春天的练习');
  assert.equal(await get('.yrc'), raw.yrc);
  assert.equal(await get('.翻译.lrc'), raw.tlyric);
  assert.equal(await get('.罗马音.lrc'), raw.romalrc);
  assert.deepEqual(lyricFiles(song, {}), []);
  const [original] = lyricFiles(song, { yrc: raw.yrc });
  assert.equal(await songBundle(song, [original]).blob.text(), '[00:01.250]春の練習');
});

test('download file names are safe components and Unicode ZIP entries preserve binary bytes and CRC', async () => {
  assert.equal(songFileName({ name: 'NUL.' }), '_NUL');
  assert.equal(songFileName({ name: '..', id: 7 }), 'UtaLoop-7');
  assert.ok(Buffer.byteLength(songFileName({ name: '🎤'.repeat(300) })) <= 210);
  const chunks = [Buffer.from('fLaC'), Buffer.alloc(130000, 142)];
  const { name, blob } = songBundle(song, [{ suffix: '.flac', chunks }, ...lyricFiles(song, raw)]);
  assert.equal(name, 'A_B - 春の練習.zip');
  const bytes = Buffer.from(await blob.arrayBuffer());
  const files = unzipSync(bytes);
  assert.equal(Object.keys(files).length, 6);
  assert.deepEqual(Buffer.from(files['A_B - 春の練習.flac']), Buffer.concat(chunks));
  assert.equal(bytes.readUInt32LE(14), crc32(Buffer.concat(chunks)));
  assert.equal(Buffer.from(files['A_B - 春の練習.lrc']).toString(), raw.lrc);
});

async function fixture(t) {
  const calls = [];
  const audio = Buffer.from('ID3-mock-audio');
  const item = { code: 200, id: 123, url: 'https://m7.music.126.net/123.mp3', level: 'standard', size: audio.length };
  const api = {
    song_download_url_v1: args => { calls.push(args); return { body: { code: 200, data: item } }; },
    song_detail: ({ ids }) => ({ body: { songs: [{ id: ids, al: { picUrl: 'https://p1.music.126.net/cover.jpg' } }] } }),
    song_url_v1: () => assert.fail('must never request playback for a download'),
  };
  const upstream = { requests: [], fetch: () => new Response(audio, {
    headers: { 'Content-Type': 'audio/mpeg', 'Content-Length': audio.length },
  }) };
  const server = musicServer.createMusicServer(api, undefined, Date.now, null, 'fixture', async (url, options) => {
    upstream.requests.push(url);
    assert.equal(options.redirect, 'manual');
    return upstream.fetch();
  });
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  t.after(() => new Promise(resolve => server.close(resolve)));
  const post = (input = {}) => fetch('http://127.0.0.1:' + server.address().port + '/download', {
    method: 'POST', headers: { 'X-UtaLoop': 'fixture' },
    body: JSON.stringify({ id: song.id, kind: 'audio', level: 'standard', ...input }),
  });
  return { calls, audio, item, api, post, upstream };
}

test('only provider-approved audio and cover responses are streamed', async t => {
  const { audio, item, calls, post, api, upstream } = await fixture(t);
  const response = await post({ url: 'https://example.org' });
  assert.equal(response.status, 200);
  assert.equal(response.headers.get('content-type'), 'audio/mpeg');
  assert.deepEqual(Buffer.from(await response.arrayBuffer()), audio);
  assert.equal(calls[0].id, '123');
  assert.equal(calls[0].level, 'standard');
  assert.equal(upstream.requests[0].href, item.url);
  api.song_download_url_v1 = () => ({ body: { data: [item] } });
  assert.equal((await post()).status, 200);
  upstream.fetch = () => new Response('img', { headers: { 'content-type': 'image/jpeg', 'content-length': 3 } });
  const cover = await post({ kind: 'cover' });
  assert.equal(cover.headers.get('content-type'), 'image/jpeg');
  assert.equal(await cover.text(), 'img');
});

test('downloads refuse unapproved qualities, previews, foreign redirects and incomplete files', async t => {
  const { item, calls, post, upstream, api } = await fixture(t);
  assert.equal((await post({ level: 'unknown' })).status, 400);
  assert.equal((await post({ id: '../bad' })).status, 400);
  assert.equal(calls.length, 0);
  assert.equal((await post({ level: 'hires' })).status, 403);
  item.freeTrialInfo = { end: 30 };
  assert.equal((await post()).status, 403);
  delete item.freeTrialInfo;
  item.code = 403;
  assert.equal((await post()).status, 403);
  item.code = 200;
  const original = item.url;
  item.url = 'https://example.org/song.mp3';
  assert.equal((await post()).status, 502);
  assert.equal(upstream.requests.length, 0);
  item.url = original;
  upstream.fetch = () => Response.redirect('https://example.org/song.mp3');
  assert.equal((await post()).status, 502);
  assert.equal(upstream.requests.length, 1);
  upstream.fetch = () => new Response('bad', { headers: { 'content-type': 'audio/mpeg', 'content-length': 3 } });
  assert.equal((await post()).status, 502);
  upstream.fetch = () => new Response('bad', { status: 206 });
  assert.equal((await post()).status, 502);
  api.song_download_url_v1 = () => ({ body: { data: null } });
  assert.equal((await post()).status, 403);
});
