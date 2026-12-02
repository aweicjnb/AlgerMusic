import type { SongResult } from '@/types/music';

/**
 * 在线播放地址的有效期。网易云及多数解灰音源返回的签名地址约 20 分钟后失效，
 * 超过这个时间继续复用会在预加载或拖动进度时得到 403。
 */
export const ONLINE_URL_TTL_MS = 20 * 60 * 1000;

type PlaybackUrlSong = Pick<SongResult, 'id' | 'playMusicUrl' | 'expiredAt'>;

const isLocalUrl = (url?: string | null): boolean => Boolean(url?.startsWith('local://'));

/**
 * 本地扫描的音乐使用字符串 ID，只能从文件播放；在线歌曲（数字 ID）即使当前地址是
 * 本地缓存或下载文件，文件丢失后也可以重新获取在线地址。
 */
export function canRefreshPlaybackUrl(song: PlaybackUrlSong): boolean {
  if (!isLocalUrl(song.playMusicUrl)) return true;
  return typeof song.id === 'number' || /^\d+$/.test(String(song.id ?? ''));
}

/**
 * 在线地址过期后需要重新解析；本地文件地址不随时间失效。
 * 没有记录获取时间的地址（例如列表接口直接带来的地址）保持原有行为，不视为过期。
 */
export function isPlaybackUrlExpired(song: PlaybackUrlSong, now = Date.now()): boolean {
  if (!song.playMusicUrl || isLocalUrl(song.playMusicUrl)) return false;
  return Boolean(song.expiredAt && song.expiredAt <= now);
}
