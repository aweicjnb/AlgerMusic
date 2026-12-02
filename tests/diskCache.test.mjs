import assert from 'node:assert/strict';
import { existsSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import http from 'node:http';
import { registerHooks } from 'node:module';
import { tmpdir } from 'node:os';
import path from 'node:path';
import test, { after } from 'node:test';

// 主进程缓存模块的真实文件读写、HTTP 下载与时长解析；只替换 Electron 与配置存储。
const root = mkdtempSync(path.join(tmpdir(), 'alger-disk-cache-'));
const cacheDir = path.join(root, 'cache');

const getPath = (object, key) => key.split('.').reduce((value, part) => value?.[part], object);
const setPath = (object, key, value) => {
  const parts = key.split('.');
  const last = parts.pop();
  let target = object;
  for (const part of parts) target = target[part] ??= {};
  target[last] = value;
};
class MemoryStore {
  constructor(options = {}) {
    this.data = structuredClone(options.defaults ?? {});
    this.writes = 0;
  }
  get(key) {
    return structuredClone(getPath(this.data, key));
  }
  set(key, value) {
    this.writes++;
    setPath(this.data, key, structuredClone(value));
  }
}
const state = {
  events: [],
  config: new MemoryStore({
    defaults: {
      set: {
        enableDiskCache: true,
        diskCacheDir: cacheDir,
        diskCacheMaxSizeMB: 4096,
        diskCacheCleanupPolicy: 'lru'
      }
    }
  })
};
globalThis.__diskCacheTest = { MemoryStore, state };

const repoSrc = new URL('../src/', import.meta.url).href;
const mainModules = new URL('../src/main/modules/', import.meta.url).href;
const stub = (body) => `data:text/javascript,${encodeURIComponent(body)}`;
registerHooks({
  resolve(specifier, context, next) {
    const parent = context.parentURL ?? '';
    if (specifier === 'electron') {
      return {
        url: stub(
          `export const app={getPath:()=>${JSON.stringify(root)}};export const ipcMain={handle(){},on(){}};`
        ),
        shortCircuit: true
      };
    }
    if (specifier === 'electron-store') {
      return {
        url: stub('export default globalThis.__diskCacheTest.MemoryStore;'),
        shortCircuit: true
      };
    }
    if (parent.startsWith(mainModules) && specifier === './config') {
      return {
        url: stub('export const getStore=()=>globalThis.__diskCacheTest.state.config;'),
        shortCircuit: true
      };
    }
    if (parent.startsWith(mainModules) && specifier === './playbackLog') {
      return {
        url: stub(
          'export const writePlaybackLog=(event,data)=>globalThis.__diskCacheTest.state.events.push({event,data});'
        ),
        shortCircuit: true
      };
    }
    if (specifier.startsWith('.') && parent.startsWith(repoSrc) && !path.extname(specifier)) {
      return next(`${specifier}.ts`, context);
    }
    return next(specifier, context);
  }
});

const { cacheManager } = await import('../src/main/modules/cache.ts');
cacheManager.initialize();

// 8kHz 单声道 16 位 PCM：每秒 16000 字节，便于构造指定时长且超过最小体积的音频。
const wav = (seconds) => {
  const dataBytes = seconds * 16000;
  const buffer = Buffer.alloc(44 + dataBytes);
  buffer.write('RIFF', 0);
  buffer.writeUInt32LE(36 + dataBytes, 4);
  buffer.write('WAVE', 8);
  buffer.write('fmt ', 12);
  buffer.writeUInt32LE(16, 16);
  buffer.writeUInt16LE(1, 20);
  buffer.writeUInt16LE(1, 22);
  buffer.writeUInt32LE(8000, 24);
  buffer.writeUInt32LE(16000, 28);
  buffer.writeUInt16LE(2, 32);
  buffer.writeUInt16LE(16, 34);
  buffer.write('data', 36);
  buffer.writeUInt32LE(dataBytes, 40);
  for (let i = 44; i < buffer.length; i += 2)
    buffer.writeInt16LE(Math.round(Math.sin(i) * 3000), i);
  return buffer;
};

const hits = new Map();
const server = http.createServer((req, res) => {
  const route = new URL(req.url, 'http://local').pathname;
  hits.set(route, (hits.get(route) ?? 0) + 1);
  if (route === '/song.wav' || route === '/preview.wav') {
    const body = wav(route === '/song.wav' ? 6 : 5);
    res.writeHead(200, { 'Content-Type': 'audio/wav', 'Content-Length': body.length });
    res.end(body);
  } else if (route === '/expired.html') {
    res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' });
    res.end('<html>' + 'x'.repeat(100_000) + '</html>');
  } else if (route === '/truncated.wav') {
    const body = wav(6);
    res.writeHead(200, { 'Content-Type': 'audio/wav', 'Content-Length': body.length });
    res.write(body.subarray(0, 70_000));
    setTimeout(() => res.destroy(), 20);
  } else {
    res.writeHead(404);
    res.end();
  }
});
await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
const base = `http://127.0.0.1:${server.address().port}`;

after(async () => {
  await new Promise((resolve) => server.close(resolve));
  rmSync(root, { recursive: true, force: true });
});

const waitForDownload = async (predicate) => {
  const deadline = Date.now() + 5000;
  while (Date.now() < deadline) {
    if (predicate()) return;
    await new Promise((resolve) => setTimeout(resolve, 20));
  }
  throw new Error('download did not finish');
};
const downloadEvents = (songId) =>
  state.events.filter((e) => e.data?.songId === songId && e.event.startsWith('cache.download'));

test('a cached song hits regardless of the signed URL and is not downloaded again', async () => {
  const songId = 1001;
  const first = await cacheManager.resolveMusicUrl({
    songId,
    source: 'netease',
    url: `${base}/song.wav?sig=first`,
    expectedDurationMs: 6000,
    requestId: 'playback_1_1'
  });
  assert.equal(first.cached, false);
  assert.equal(first.queued, true);
  await waitForDownload(() => downloadEvents(songId).length > 0);
  assert.equal(downloadEvents(songId)[0].event, 'cache.downloaded');

  const second = await cacheManager.resolveMusicUrl({
    songId,
    source: 'netease',
    url: `${base}/song.wav?sig=second`,
    expectedDurationMs: 6000
  });
  assert.equal(second.cached, true);
  assert.match(second.url, /^local:\/\/\//);
  assert.equal(hits.get('/song.wav'), 1, 'the new signature must not trigger another download');

  // 没有在线地址时也能直接按歌曲找到；缺少 source 的旧记录与 netease 视为同一首
  const lookup = await cacheManager.lookupMusicFile({ songId, expectedDurationMs: 6000 });
  assert.equal(lookup.url, second.url);
});

test('invalidating a song removes its file so another source can be cached', async () => {
  const songId = 1001;
  const before = await cacheManager.lookupMusicFile({ songId, source: 'netease' });
  const filePath = decodeURIComponent(before.url.slice('local:///'.length));
  assert.equal(existsSync(filePath), true);
  assert.equal(await cacheManager.invalidateMusic({ songId, source: 'unknown' }), true);
  assert.equal(existsSync(filePath), false);
  assert.equal((await cacheManager.lookupMusicFile({ songId, source: 'netease' })).url, null);
  assert.equal(await cacheManager.invalidateMusic({ songId, source: 'netease' }), false);
});

test('an HTML error page served with status 200 is never cached as audio', async () => {
  const songId = 1002;
  await cacheManager.resolveMusicUrl({ songId, source: 'netease', url: `${base}/expired.html` });
  await waitForDownload(() => downloadEvents(songId).length > 0);
  assert.equal(downloadEvents(songId)[0].event, 'cache.download-error');
  assert.equal(downloadEvents(songId)[0].data.errorCode, 'UNEXPECTED_CONTENT_TYPE');
  assert.equal((await cacheManager.lookupMusicFile({ songId, source: 'netease' })).url, null);
});

test('a preview clip far shorter than the song is not cached', async () => {
  const songId = 1003;
  await cacheManager.resolveMusicUrl({
    songId,
    source: 'netease',
    url: `${base}/preview.wav`,
    expectedDurationMs: 60_000
  });
  await waitForDownload(() => downloadEvents(songId).length > 0);
  assert.equal(downloadEvents(songId)[0].data.errorCode, 'TRUNCATED_AUDIO');
  assert.equal((await cacheManager.lookupMusicFile({ songId })).url, null);
});

test('a download cut off before Content-Length is discarded', async () => {
  const songId = 1004;
  await cacheManager.resolveMusicUrl({ songId, source: 'netease', url: `${base}/truncated.wav` });
  await waitForDownload(() => downloadEvents(songId).length > 0);
  assert.equal(downloadEvents(songId)[0].event, 'cache.download-error');
  assert.equal((await cacheManager.lookupMusicFile({ songId })).url, null);
});

test('an existing preview clip in the cache is rejected and removed on lookup', async () => {
  const songId = 1005;
  // 先作为完整歌曲缓存（期望时长 5 秒），再以真实歌曲时长 60 秒查询
  await cacheManager.resolveMusicUrl({
    songId,
    source: 'unknown',
    url: `${base}/preview.wav?legacy`,
    expectedDurationMs: 5000,
    requestId: 'playback_1_3'
  });
  await waitForDownload(() => downloadEvents(songId).length > 0);
  const cached = await cacheManager.lookupMusicFile({ songId, expectedDurationMs: 5000 });
  assert.ok(cached.url);
  const filePath = decodeURIComponent(cached.url.slice('local:///'.length));

  const lookup = await cacheManager.lookupMusicFile({
    songId,
    source: 'netease',
    expectedDurationMs: 60_000,
    requestId: 'playback_1_2'
  });
  assert.equal(lookup.url, null);
  assert.equal(existsSync(filePath), false);
  const logged = state.events.findLast((e) => e.event === 'cache.lookup');
  assert.equal(logged.data.reason, 'truncated');
});

test('cache entries below the minimum audio size are rejected', async () => {
  const songId = 1006;
  const filePath = path.join(cacheDir, 'music', `${songId}_netease_tiny.mp3`);
  writeFileSync(filePath, Buffer.alloc(1024));
  // 通过公开接口写不进这么小的文件，这里直接模拟旧版本留下的索引
  const store = cacheManager.metadataStore;
  const entries = store.get('musicEntries');
  entries[`${songId}_netease`] = {
    key: `${songId}_netease`,
    songId,
    source: 'netease',
    filePath,
    urlHash: 'legacy',
    size: 1024,
    createdAt: 1,
    lastAccessAt: 1,
    playCount: 1
  };
  cacheManager.setMusicEntries(entries);
  assert.equal((await cacheManager.lookupMusicFile({ songId, source: 'netease' })).url, null);
  assert.equal(existsSync(filePath), false);
});

test('looking up the cache no longer rewrites the user config file', async () => {
  const writesBefore = state.config.writes;
  for (let i = 0; i < 5; i++) await cacheManager.lookupMusicFile({ songId: 1001 });
  assert.equal(state.config.writes, writesBefore);
});
