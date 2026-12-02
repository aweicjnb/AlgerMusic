import match from '@unblockneteasemusic/server';

type Platform = 'qq' | 'migu' | 'kugou' | 'kuwo' | 'pyncmd' | 'joox';

interface SongData {
  name: string;
  artists: Array<{ name: string }>;
  album?: { name: string };
  ar?: Array<{ name: string }>;
  al?: { name: string };
  duration?: number;
  dt?: number;
}

interface ResponseData {
  url: string;
  br: number;
  size: number;
  md5?: string;
  platform?: Platform;
  gain?: number;
}

interface UnblockResult {
  data: {
    data: ResponseData;
    params: {
      id: number;
      type: 'song';
    };
  };
  attempts: number;
}

type MatchFn = (id: number, platforms: Platform[], data: unknown) => Promise<ResponseData>;

// 所有可用平台
export const ALL_PLATFORMS: Platform[] = ['migu', 'kugou', 'kuwo', 'pyncmd'];

// 各平台并发匹配，全部失败多是限流或瞬时网络问题，短暂等待后再试一次。
// pyncmd 平时就要 1～5 秒才响应，所以 8 秒内的失败都值得重试；
// 若首轮已接近库内 10 秒的请求超时，再试只会让用户多等，直接返回失败。
const DEFAULT_ATTEMPTS = 2;
const RETRY_DELAY_MS = 600;
const FAST_FAILURE_MS = 8000;

/**
 * 确保对象数据结构完整，处理null或undefined的情况
 * @param data 需要处理的数据对象
 */
function ensureDataStructure(data: any): any {
  // 如果数据本身为空，则返回一个基本结构
  if (!data) {
    return {
      name: '',
      artists: [],
      album: { name: '' }
    };
  }

  // 确保name字段存在
  if (data.name === undefined || data.name === null) {
    data.name = '';
  }

  // 确保artists字段存在且为数组
  if (!data.artists || !Array.isArray(data.artists)) {
    data.artists = data.ar && Array.isArray(data.ar) ? data.ar : [];
  }

  // 确保artists中的每个元素都有name属性
  if (data.artists.length > 0) {
    data.artists = data.artists.map((artist) => {
      return artist ? { name: artist.name || '' } : { name: '' };
    });
  }

  // 确保album对象存在并有name属性
  if (!data.album || typeof data.album !== 'object') {
    data.album = data.al && typeof data.al === 'object' ? data.al : { name: '' };
  }

  if (!data.album.name) {
    data.album.name = '';
  }

  // 解灰库按时长（毫秒）在前 5 个搜索结果里挑同一版本；网易云接口的时长字段叫 dt。
  // 缺少时长时库只能取第一条结果，容易匹配到翻唱或现场版。
  if (!(Number(data.duration) > 0) && Number(data.dt) > 0) {
    data.duration = Number(data.dt);
  }

  return data;
}

const describeError = (error: unknown): string => {
  if (error instanceof AggregateError) return '所有音源均未匹配到';
  if (error instanceof Error && error.message) return error.message;
  if (typeof error === 'string' && error) return error;
  return '未匹配到音源';
};

/**
 * 创建音乐解析函数。match 可注入，便于在测试中替换真实网络请求。
 */
export function createUnblockMusic(
  matchFn: MatchFn,
  options: { retryDelayMs?: number; fastFailureMs?: number } = {}
) {
  const retryDelayMs = options.retryDelayMs ?? RETRY_DELAY_MS;
  const fastFailureMs = options.fastFailureMs ?? FAST_FAILURE_MS;
  // 同一首歌在解析中时（用户连点、预加载与正式播放同时触发），共用同一次解析。
  const inFlight = new Map<string, Promise<UnblockResult>>();

  /**
   * @param id 歌曲ID
   * @param songData 歌曲信息
   * @param maxAttempts 最多尝试次数
   * @param enabledPlatforms 启用的平台列表，默认为所有平台
   */
  return (
    id: number | string,
    songData: SongData,
    maxAttempts = DEFAULT_ATTEMPTS,
    enabledPlatforms?: Platform[]
  ): Promise<UnblockResult> => {
    const numericId = parseInt(String(id), 10);
    const platforms = enabledPlatforms
      ? enabledPlatforms.filter((platform) => ALL_PLATFORMS.includes(platform))
      : ALL_PLATFORMS;
    const key = `${numericId}:${platforms.join(',')}`;
    const existing = inFlight.get(key);
    if (existing) return existing;

    const processedSongData = ensureDataStructure(songData);
    const task = (async () => {
      let lastError: unknown;
      for (let attempt = 1; attempt <= Math.max(1, maxAttempts); attempt++) {
        const startedAt = Date.now();
        try {
          const data = await matchFn(numericId, platforms, processedSongData);
          if (!data?.url) throw new Error('音源未返回播放地址');
          return {
            data: { data, params: { id: numericId, type: 'song' as const } },
            attempts: attempt
          };
        } catch (error) {
          lastError = error;
          const slowFailure = Date.now() - startedAt > fastFailureMs;
          if (attempt >= maxAttempts || slowFailure) {
            throw Object.assign(new Error(`音乐解析失败 (ID: ${id}): ${describeError(error)}`), {
              attempts: attempt
            });
          }
          await new Promise((resolve) => setTimeout(resolve, retryDelayMs));
        }
      }
      throw lastError;
    })();

    inFlight.set(key, task);
    const release = () => {
      if (inFlight.get(key) === task) inFlight.delete(key);
    };
    task.then(release, release);
    return task;
  };
}

const unblockMusic = createUnblockMusic(match as MatchFn);

export { type Platform, type ResponseData, type SongData, unblockMusic, type UnblockResult };
