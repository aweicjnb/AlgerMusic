import assert from 'node:assert/strict';
import { registerHooks } from 'node:module';
import test from 'node:test';

// unblockMusic.ts 默认导入真实解灰库；测试只用注入的 match，避免任何网络请求。
registerHooks({
  resolve(specifier, context, next) {
    if (specifier === '@unblockneteasemusic/server') {
      return {
        url: `data:text/javascript,${encodeURIComponent('export default async()=>{throw new Error("network disabled in tests")}')}`,
        shortCircuit: true
      };
    }
    return next(specifier, context);
  }
});

const { createUnblockMusic } = await import('../src/main/unblockMusic.ts');
const { canRefreshPlaybackUrl, isPlaybackUrlExpired, ONLINE_URL_TTL_MS } =
  await import('../src/renderer/utils/playbackUrl.ts');
const { migrateMusicSources, MUSIC_SOURCES_REVISION } =
  await import('../src/renderer/utils/musicSourceMigration.ts');

const songData = () => ({
  name: '我们俩',
  ar: [{ name: '郭顶' }],
  al: { name: '飞行器的执行周期' },
  dt: 193600
});
const audio = { url: 'https://example.test/a.mp3', br: 128000, size: 1 };

test('a fast all-source failure is retried once and can then succeed', async () => {
  let calls = 0;
  const unblock = createUnblockMusic(
    async () => {
      calls++;
      if (calls === 1) throw new AggregateError([], 'All promises were rejected');
      return audio;
    },
    { retryDelayMs: 1 }
  );
  const result = await unblock(85571, songData(), undefined, ['kuwo']);
  assert.equal(calls, 2);
  assert.equal(result.attempts, 2);
  assert.equal(result.data.data.url, audio.url);
  assert.deepEqual(result.data.params, { id: 85571, type: 'song' });
});

test('a slow failure (sources already timed out) is not retried', async () => {
  let calls = 0;
  const unblock = createUnblockMusic(
    async () => {
      calls++;
      await new Promise((resolve) => setTimeout(resolve, 30));
      throw new Error('timeout');
    },
    { retryDelayMs: 1, fastFailureMs: 10 }
  );
  await assert.rejects(unblock(1, songData(), undefined, ['kuwo']), (error) => {
    assert.equal(error.attempts, 1);
    assert.match(error.message, /timeout/);
    return true;
  });
  assert.equal(calls, 1);
});

test('retries stop at the attempt limit and a result without url counts as failure', async () => {
  let calls = 0;
  const unblock = createUnblockMusic(
    async () => {
      calls++;
      return { url: '' };
    },
    { retryDelayMs: 1 }
  );
  await assert.rejects(unblock(2, songData(), 3, ['kuwo']), (error) => error.attempts === 3);
  assert.equal(calls, 3);
});

test('concurrent requests for the same song share one resolution', async () => {
  let calls = 0;
  const waiting = [];
  const releaseAll = () => waiting.splice(0).forEach((resolve) => resolve());
  const unblock = createUnblockMusic(async () => {
    calls++;
    await new Promise((resolve) => waiting.push(resolve));
    return audio;
  });
  const first = unblock(3, songData(), undefined, ['kuwo', 'pyncmd']);
  const second = unblock('3', songData(), undefined, ['kuwo', 'pyncmd']);
  assert.equal(first, second);
  const otherSources = unblock(3, songData(), undefined, ['kuwo']);
  assert.notEqual(first, otherSources, 'different platform sets resolve separately');
  await new Promise((resolve) => setImmediate(resolve));
  releaseAll();
  await Promise.all([first, otherSources]);
  assert.equal(calls, 2);
  // 结束后再次请求会重新解析，不会一直返回旧结果
  const again = unblock(3, songData(), undefined, ['kuwo', 'pyncmd']);
  await new Promise((resolve) => setImmediate(resolve));
  releaseAll();
  await again;
  assert.equal(calls, 3);
});

test('song duration is passed to the matcher from the NetEase dt field', async () => {
  let received;
  const unblock = createUnblockMusic(async (_id, platforms, data) => {
    received = { platforms, data };
    return audio;
  });
  await unblock(4, songData(), undefined, ['kuwo', 'gdmusic', 'pyncmd']);
  assert.equal(received.data.duration, 193600);
  assert.deepEqual(received.data.artists, [{ name: '郭顶' }]);
  assert.equal(received.data.album.name, '飞行器的执行周期');
  assert.deepEqual(received.platforms, ['kuwo', 'pyncmd'], 'unknown platforms are dropped');
});

test('online songs may refresh a local cache URL, scanned local music may not', () => {
  assert.equal(canRefreshPlaybackUrl({ id: 1, playMusicUrl: 'https://x.test/a.mp3' }), true);
  assert.equal(
    canRefreshPlaybackUrl({ id: 1, playMusicUrl: 'local:///C%3A%2Fcache%2F1.mp3' }),
    true
  );
  assert.equal(canRefreshPlaybackUrl({ id: '85571', playMusicUrl: 'local:///C:/a.mp3' }), true);
  assert.equal(canRefreshPlaybackUrl({ id: 'a1b2c3', playMusicUrl: 'local:///C:/a.mp3' }), false);
  assert.equal(canRefreshPlaybackUrl({ id: 'a1b2c3' }), true);
});

test('only online URLs with a recorded expiry are treated as expired', () => {
  const now = 1_000_000;
  assert.equal(ONLINE_URL_TTL_MS, 20 * 60 * 1000);
  assert.equal(
    isPlaybackUrlExpired({ id: 1, playMusicUrl: 'https://x.test', expiredAt: now }, now),
    true
  );
  assert.equal(
    isPlaybackUrlExpired({ id: 1, playMusicUrl: 'https://x.test', expiredAt: now + 1 }, now),
    false
  );
  assert.equal(isPlaybackUrlExpired({ id: 1, playMusicUrl: 'https://x.test' }, now), false);
  assert.equal(
    isPlaybackUrlExpired({ id: 1, playMusicUrl: 'local:///a.mp3', expiredAt: 1 }, now),
    false
  );
  assert.equal(isPlaybackUrlExpired({ id: 1, expiredAt: 1 }, now), false);
});

test('kuwo is added once for users on the legacy default sources', () => {
  assert.deepEqual(migrateMusicSources({ enabledMusicSources: ['kugou', 'migu', 'pyncmd'] }), {
    enabledMusicSources: ['kuwo', 'kugou', 'migu', 'pyncmd'],
    musicSourcesRevision: MUSIC_SOURCES_REVISION
  });
  // 用户自选过其他音源：只记录版本，不改动选择
  assert.deepEqual(migrateMusicSources({ enabledMusicSources: ['gdmusic', 'migu'] }), {
    musicSourcesRevision: MUSIC_SOURCES_REVISION
  });
  assert.deepEqual(migrateMusicSources({ enabledMusicSources: ['kuwo'] }), {
    musicSourcesRevision: MUSIC_SOURCES_REVISION
  });
  // 迁移过之后用户关掉酷我，不会再加回来
  assert.equal(
    migrateMusicSources({
      enabledMusicSources: ['migu'],
      musicSourcesRevision: MUSIC_SOURCES_REVISION
    }),
    null
  );
  assert.deepEqual(migrateMusicSources(undefined), {
    musicSourcesRevision: MUSIC_SOURCES_REVISION
  });
});
