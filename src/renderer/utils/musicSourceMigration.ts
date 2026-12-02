/**
 * 解灰音源设置的版本号。每次调整默认音源时递增，并在下方补一段一次性迁移。
 *
 * v1：酷我加入默认音源。2026-12 实测咪咕、酷狗的搜索接口已不可用，
 * pyncmd 时常被限流，酷我是唯一稳定的平台；旧默认组合下大量歌曲取不到地址。
 */
export const MUSIC_SOURCES_REVISION = 1;

const LEGACY_DEFAULT_SOURCES = ['migu', 'kugou', 'pyncmd', 'bilibili'];

interface SavedMusicSourceSettings {
  enabledMusicSources?: unknown;
  musicSourcesRevision?: unknown;
}

/**
 * 只给仍在使用旧默认组合（没有自选其他音源）的用户补上酷我。迁移只做一次，
 * 之后用户在设置里关掉酷我也不会再被加回来。
 * @returns 需要写回的字段；已是最新版本时返回 null
 */
export function migrateMusicSources(
  saved: SavedMusicSourceSettings | null | undefined
): { enabledMusicSources?: string[]; musicSourcesRevision: number } | null {
  const revision = Number(saved?.musicSourcesRevision) || 0;
  if (revision >= MUSIC_SOURCES_REVISION) return null;

  const sources = saved?.enabledMusicSources;
  if (
    Array.isArray(sources) &&
    sources.length > 0 &&
    !sources.includes('kuwo') &&
    sources.every((source) => LEGACY_DEFAULT_SOURCES.includes(source))
  ) {
    return {
      enabledMusicSources: ['kuwo', ...sources],
      musicSourcesRevision: MUSIC_SOURCES_REVISION
    };
  }
  return { musicSourcesRevision: MUSIC_SOURCES_REVISION };
}
