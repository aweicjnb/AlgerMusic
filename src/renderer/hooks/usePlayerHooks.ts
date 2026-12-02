import { cloneDeep } from 'lodash';
import { createDiscreteApi } from 'naive-ui';

import i18n from '@/../i18n/renderer';
import { getMusicLrc, getMusicUrl, getParsingMusicUrl } from '@/api/music';
import { playbackRequestManager } from '@/services/playbackRequestManager';
import { SongSourceConfigManager } from '@/services/SongSourceConfigManager';
import type { ILyric, ILyricText, IWordData, SongResult } from '@/types/music';
import { getImgUrl, isElectron } from '@/utils';
import { getImageLinearBackground } from '@/utils/linearColor';
import {
  emptyLyric,
  failedLyric,
  getOnlineLyricId,
  isLyricResponse,
  isRetryableLyricError,
  lyricFailureReason,
  LyricLoadError,
  type LyricRequestOptions
} from '@/utils/lyricState';
import { audioSourceKind, logPlayback, playbackErrorFields } from '@/utils/playbackLog';
import { isPlaybackUrlExpired, ONLINE_URL_TTL_MS } from '@/utils/playbackUrl';
import { parseLyrics as parseYrcLyrics } from '@/utils/yrcParser';

import type { PlaybackLogData } from '../../shared/playbackLog';

const { message } = createDiscreteApi(['message']);

type DiskCacheResolveResult = {
  url?: string;
  cached?: boolean;
  queued?: boolean;
};

const getSongArtistText = (songData: SongResult): string => {
  if (songData?.ar?.length) {
    return songData.ar.map((artist) => artist.name).join(' / ');
  }

  if (songData?.song?.artists?.length) {
    return songData.song.artists.map((artist) => artist.name).join(' / ');
  }

  return '';
};

// 主进程据此拒绝时长明显不足的缓存（例如被缓存下来的 30 秒试听片段）。
const expectedDurationMs = (songData: SongResult): number | undefined => {
  const duration = Number(songData.dt ?? songData.duration);
  return Number.isFinite(duration) && duration > 0 ? duration : undefined;
};

const resolveCachedPlaybackUrl = async (
  url: string | null | undefined,
  songData: SongResult,
  requestId?: string
): Promise<string | null | undefined> => {
  if (!url || !isElectron || !/^https?:\/\//i.test(url)) {
    return url;
  }

  try {
    const result = (await window.electron.ipcRenderer.invoke('resolve-cached-music-url', {
      songId: Number(songData.id),
      source: songData.source,
      url,
      title: songData.name,
      artist: getSongArtistText(songData),
      expectedDurationMs: expectedDurationMs(songData),
      requestId
    })) as DiskCacheResolveResult;

    if (result?.url) {
      return result.url;
    }
  } catch (error) {
    if (requestId) logPlayback('cache.resolve-error', { requestId, ...playbackErrorFields(error) });
    console.warn('解析缓存播放地址失败，回退到在线地址:', error);
  }

  return url;
};

/**
 * 查找已完整缓存到磁盘的歌曲。命中时无需再请求任何音源，听过的歌不受音源故障影响。
 */
const findDiskCachedSong = async (
  songData: SongResult,
  requestId?: string
): Promise<string | null> => {
  const songId = Number(songData.id);
  if (!isElectron || !Number.isSafeInteger(songId) || songId <= 0) return null;
  try {
    const result = (await window.electron.ipcRenderer.invoke('get-cached-music-file', {
      songId,
      source: songData.source,
      expectedDurationMs: expectedDurationMs(songData),
      requestId
    })) as { url?: string | null } | undefined;
    return typeof result?.url === 'string' && result.url ? result.url : null;
  } catch (error) {
    if (requestId) logPlayback('cache.lookup-error', { requestId, ...playbackErrorFields(error) });
    return null;
  }
};

/**
 * 获取歌曲播放URL（独立函数）
 */
export const getSongUrl = async (
  id: string | number,
  songData: SongResult,
  isDownloaded: boolean = false,
  requestId?: string
) => {
  const numericId = typeof id === 'string' ? parseInt(id, 10) : id;
  const logSource = (route: string, reason?: string) => {
    if (requestId) logPlayback('source.route', { requestId, route, reason });
  };
  const attempt = async <T>(
    route: string,
    run: () => Promise<T>,
    summarize: (result: T) => PlaybackLogData
  ): Promise<T> => {
    if (!requestId) return run();
    const startedAt = performance.now();
    let result: T;
    try {
      result = await run();
    } catch (error) {
      logPlayback('source.attempt', {
        requestId,
        route,
        outcome: 'error',
        elapsedMs: Math.round(performance.now() - startedAt),
        ...playbackErrorFields(error)
      });
      throw error;
    }
    logPlayback('source.attempt', {
      requestId,
      route,
      elapsedMs: Math.round(performance.now() - startedAt),
      ...summarize(result)
    });
    return result;
  };
  const resolve = (url: string | null | undefined) =>
    resolveCachedPlaybackUrl(url, songData, requestId);
  const parse = (route: 'configured' | 'fallback') =>
    attempt(
      route,
      () => getParsingMusicUrl(numericId, cloneDeep(songData), requestId),
      (result) => {
        const url = result?.data?.data?.url;
        return {
          outcome: url ? 'url' : 'no-url',
          sourceKind: audioSourceKind(url),
          appCode: typeof result?.data?.code === 'number' ? result.data.code : undefined
        };
      }
    );

  // 动态导入 settingsStore
  const { useSettingsStore } = await import('@/store/modules/settings');
  const settingsStore = useSettingsStore();

  try {
    // 在开始处理前验证请求
    if (requestId && !playbackRequestManager.isRequestValid(requestId)) {
      console.log(`[getSongUrl] 请求已失效: ${requestId}`);
      throw new Error('Request cancelled');
    }

    if (!isDownloaded && !songData.playMusicUrl) {
      const cachedUrl = await findDiskCachedSong(songData, requestId);
      if (requestId && !playbackRequestManager.isRequestValid(requestId)) {
        throw new Error('Request cancelled');
      }
      if (cachedUrl) {
        logSource('disk-cache');
        return cachedUrl;
      }
    }

    if (songData.playMusicUrl) {
      logSource('stored', audioSourceKind(songData.playMusicUrl));
      if (isDownloaded) return songData.playMusicUrl;
      return await resolve(songData.playMusicUrl);
    }

    // ==================== 自定义API最优先 ====================
    const globalSources = settingsStore.setData.enabledMusicSources || [];
    const useCustomApiGlobally = globalSources.includes('custom');

    const songConfig = SongSourceConfigManager.getConfig(id);
    const useCustomApiForSong = songConfig?.sources.includes('custom' as any) ?? false;

    // 如果全局或歌曲专属设置中启用了自定义API，则最优先尝试
    if ((useCustomApiGlobally || useCustomApiForSong) && settingsStore.setData.customApiPlugin) {
      console.log(`优先级 1: 尝试使用自定义API解析歌曲 ${id}...`);
      try {
        const { parseFromCustomApi } = await import('@/api/parseFromCustomApi');
        const customResult = await attempt(
          'custom',
          () =>
            parseFromCustomApi(
              numericId,
              cloneDeep(songData),
              settingsStore.setData.musicQuality || 'higher'
            ),
          (result) => ({
            outcome: result?.data?.data?.url ? 'url' : 'no-url',
            sourceKind: audioSourceKind(result?.data?.data?.url)
          })
        );

        // 验证请求
        if (requestId && !playbackRequestManager.isRequestValid(requestId)) {
          console.log(`[getSongUrl] 自定义API解析后请求已失效: ${requestId}`);
          throw new Error('Request cancelled');
        }

        if (
          customResult &&
          customResult.data &&
          customResult.data.data &&
          customResult.data.data.url
        ) {
          console.log('自定义API解析成功！');
          logSource('custom');
          if (isDownloaded) return customResult.data.data as any;
          return await resolve(customResult.data.data.url);
        } else {
          logSource('custom', 'no-url');
          console.log('自定义API解析失败，将使用默认降级流程...');
          message.warning(i18n.global.t('player.reparse.customApiFailed'));
        }
      } catch (error) {
        if (requestId) {
          logPlayback('source.error', {
            requestId,
            route: 'custom',
            ...playbackErrorFields(error)
          });
        }
        console.error('调用自定义API时发生错误:', error);
        if ((error as Error).message === 'Request cancelled') {
          throw error;
        }
        message.error(i18n.global.t('player.reparse.customApiError'));
      }
    }

    // 如果有自定义音源设置，直接使用getParsingMusicUrl获取URL
    if (songConfig) {
      try {
        console.log(`使用自定义音源解析歌曲 ID: ${id}`);
        const res = await parse('configured');
        console.log('res', res);

        // 验证请求
        if (requestId && !playbackRequestManager.isRequestValid(requestId)) {
          console.log(`[getSongUrl] 自定义音源解析后请求已失效: ${requestId}`);
          throw new Error('Request cancelled');
        }

        if (res && res.data && res.data.data && res.data.data.url) {
          logSource('configured');
          return await resolve(res.data.data.url);
        }
        logSource('configured', 'no-url');
        console.warn('自定义音源解析失败，使用默认音源');
      } catch (error) {
        console.error('error', error);
        if ((error as Error).message === 'Request cancelled') {
          throw error;
        }
        console.error('自定义音源解析出错:', error);
      }
    }

    // 正常获取URL流程
    const { data } = await attempt(
      'official',
      () =>
        getMusicUrl(
          numericId,
          isDownloaded,
          requestId ? playbackRequestManager.getAbortSignal(requestId) : undefined
        ),
      (result) => {
        const detail = result?.data?.data?.[0];
        return {
          outcome: !detail
            ? 'empty'
            : !detail.url
              ? 'no-url'
              : detail.freeTrialInfo
                ? 'trial'
                : 'url',
          appCode: typeof result?.data?.code === 'number' ? result.data.code : undefined,
          itemCode: typeof detail?.code === 'number' ? detail.code : undefined,
          sourceKind: audioSourceKind(detail?.url)
        };
      }
    );

    // 验证请求
    if (requestId && !playbackRequestManager.isRequestValid(requestId)) {
      console.log(`[getSongUrl] 获取官方URL后请求已失效: ${requestId}`);
      throw new Error('Request cancelled');
    }

    if (data && data.data && data.data[0]) {
      const songDetail = data.data[0];
      const hasNoUrl = !songDetail.url;
      const isTrial = !!songDetail.freeTrialInfo;

      if (hasNoUrl || isTrial) {
        logSource('fallback', hasNoUrl ? 'official-no-url' : 'official-trial');
        console.log(`官方URL无效 (无URL: ${hasNoUrl}, 试听: ${isTrial})，进入内置备用解析...`);
        const res = await parse('fallback');
        // 验证请求
        if (requestId && !playbackRequestManager.isRequestValid(requestId)) {
          console.log(`[getSongUrl] 备用解析后请求已失效: ${requestId}`);
          throw new Error('Request cancelled');
        }
        if (isDownloaded) return res?.data?.data as any;
        const parsedUrl = res?.data?.data?.url || null;
        return await resolve(parsedUrl);
      }

      console.log('官方API解析成功！');
      logSource('official');
      if (isDownloaded) return songDetail as any;
      return await resolve(songDetail.url);
    }

    console.log('官方API返回数据结构异常，进入内置备用解析...');
    logSource('fallback', 'official-empty-response');
    const res = await parse('fallback');
    // 验证请求
    if (requestId && !playbackRequestManager.isRequestValid(requestId)) {
      console.log(`[getSongUrl] 备用解析后请求已失效: ${requestId}`);
      throw new Error('Request cancelled');
    }
    if (isDownloaded) return res?.data?.data as any;
    const parsedUrl = res?.data?.data?.url || null;
    return await resolve(parsedUrl);
  } catch (error) {
    if (requestId && !playbackRequestManager.isRequestValid(requestId))
      throw new Error('Request cancelled');
    if ((error as Error).message === 'Request cancelled') {
      throw error;
    }
    console.error('官方API请求失败，进入内置备用解析流程:', error);
    if (requestId) {
      logPlayback('source.error', { requestId, route: 'official', ...playbackErrorFields(error) });
    }
    logSource('fallback', 'official-error');
    const res = await parse('fallback');
    if (isDownloaded) return res?.data?.data as any;
    const parsedUrl = res?.data?.data?.url || null;
    return await resolve(parsedUrl);
  }
};

/**
 * useSongUrl hook（兼容旧代码）
 */
export const useSongUrl = () => {
  return { getSongUrl };
};

/**
 * 使用新的yrcParser解析歌词（独立函数）
 */
const parseLyrics = (lyricsString: string): { lyrics: ILyricText[]; times: number[] } => {
  if (!lyricsString || typeof lyricsString !== 'string') {
    return { lyrics: [], times: [] };
  }

  try {
    const parseResult = parseYrcLyrics(lyricsString);

    if (!parseResult.success) {
      console.error('歌词解析失败:', parseResult.error.message);
      return { lyrics: [], times: [] };
    }

    const { lyrics: parsedLyrics } = parseResult.data;
    const lyrics: ILyricText[] = [];
    const times: number[] = [];

    for (const line of parsedLyrics) {
      // 检查是否有逐字歌词
      const hasWords = line.words && line.words.length > 0;

      lyrics.push({
        text: line.fullText,
        trText: '', // 翻译文本稍后处理
        words: hasWords ? (line.words as IWordData[]) : undefined,
        hasWordByWord: hasWords,
        startTime: line.startTime,
        duration: line.duration
      });

      // 时间数组使用秒为单位（与原有逻辑保持一致）
      times.push(line.startTime / 1000);
    }

    return { lyrics, times };
  } catch (error) {
    console.error('解析歌词时发生错误:', error);
    return { lyrics: [], times: [] };
  }
};

/**
 * 加载歌词（独立函数）
 */
export const loadLrc = async (
  id: string | number,
  options: LyricRequestOptions = {}
): Promise<ILyric> => {
  const startedAt = performance.now();
  let source = 'lyric-service';
  logPlayback('lyric.load-start', { songId: id });
  try {
    const numericId = getOnlineLyricId(id);
    if (numericId === null) {
      logPlayback('lyric.load-skipped', { songId: id, reason: 'no-online-lyric-id' });
      return emptyLyric();
    }
    options.signal?.throwIfAborted();
    let lyricData: any;

    if (isElectron && !options.forceRefresh) {
      try {
        lyricData = await window.electron.ipcRenderer.invoke('get-cached-lyric', numericId);
        options.signal?.throwIfAborted();
        if (lyricData && !isLyricResponse(lyricData)) {
          logPlayback('lyric.cache-invalid', { songId: id, source: 'disk-cache' });
          lyricData = undefined;
        }
        if (lyricData) source = 'disk-cache';
      } catch (error) {
        console.warn('读取磁盘歌词缓存失败:', error);
      }
    }

    if (!lyricData) {
      options.signal?.throwIfAborted();
      const { data } = await getMusicLrc(numericId, options);
      lyricData = data;
    }

    const data = lyricData ?? {};
    if (!isLyricResponse(data)) throw new LyricLoadError('response');
    const { lyrics, times } = parseLyrics(data?.yrc?.lyric || data?.lrc?.lyric);
    const rawText = data?.yrc?.lyric || data?.lrc?.lyric || '';
    const confirmedEmpty =
      data.nolyric === true || data.uncollected === true || data.pureMusic === true;
    if (!confirmedEmpty && rawText.trim() && !lyrics.some((line) => line.text.trim())) {
      throw new LyricLoadError('parse');
    }

    // 检查是否有逐字歌词
    let hasWordByWord = false;
    for (const lyric of lyrics) {
      if (lyric.hasWordByWord) {
        hasWordByWord = true;
        break;
      }
    }

    if (data.tlyric && data.tlyric.lyric) {
      const { lyrics: tLyrics } = parseLyrics(data.tlyric.lyric);

      // 按索引顺序一一对应翻译歌词
      if (tLyrics.length === lyrics.length) {
        // 数量相同，直接按索引对应
        lyrics.forEach((item, index) => {
          item.trText = item.text && tLyrics[index] ? tLyrics[index].text : '';
        });
      } else {
        // 数量不同，构建时间戳映射并尝试匹配
        const tLyricMap = new Map<number, string>();
        tLyrics.forEach((lyric) => {
          if (lyric.text && lyric.startTime !== undefined) {
            const timeInSeconds = lyric.startTime / 1000;
            tLyricMap.set(timeInSeconds, lyric.text);
          }
        });

        // 为每句歌词查找最接近的翻译
        lyrics.forEach((item, index) => {
          if (!item.text) {
            item.trText = '';
            return;
          }

          const currentTime = times[index];
          let closestTime = -1;
          let minDiff = 2.0; // 最大允许差异2秒

          // 查找最接近的时间戳
          for (const [tTime] of tLyricMap.entries()) {
            const diff = Math.abs(tTime - currentTime);
            if (diff < minDiff) {
              minDiff = diff;
              closestTime = tTime;
            }
          }

          item.trText = closestTime !== -1 ? tLyricMap.get(closestTime) || '' : '';
        });
      }
    } else {
      // 没有翻译歌词，清空 trText
      lyrics.forEach((item) => {
        item.trText = '';
      });
    }

    options.signal?.throwIfAborted();
    if (isElectron && source !== 'disk-cache') {
      void window.electron.ipcRenderer
        .invoke('cache-lyric', numericId, data)
        .catch((error) => console.warn('写入磁盘歌词缓存失败:', error));
    }
    logPlayback('lyric.load-complete', {
      songId: id,
      source,
      format: data?.yrc?.lyric ? 'yrc' : 'lrc',
      rawLength: (data?.yrc?.lyric || data?.lrc?.lyric || '').length,
      lineCount: lyrics.length,
      timedLineCount: times.filter((time) => Number.isFinite(time) && time >= 0).length,
      wordByWord: hasWordByWord,
      elapsedMs: Math.round(performance.now() - startedAt)
    });
    return {
      lrcTimeArray: confirmedEmpty ? [] : times,
      lrcArray: confirmedEmpty ? [] : lyrics,
      hasWordByWord: confirmedEmpty ? false : hasWordByWord,
      loadState: confirmedEmpty || !lyrics.some((line) => line.text.trim()) ? 'empty' : 'ready'
    };
  } catch (err) {
    logPlayback('lyric.load-failed', {
      songId: id,
      source,
      reason: lyricFailureReason(err),
      elapsedMs: Math.round(performance.now() - startedAt),
      ...playbackErrorFields(err)
    });
    console.error('Error loading lyrics:', err);
    return failedLyric(lyricFailureReason(err), isRetryableLyricError(err));
  }
};

/**
 * useLyrics hook（兼容旧代码）
 */
export const useLyrics = () => {
  return { loadLrc, parseLyrics };
};

/**
 * 获取歌曲详情
 */
export const useSongDetail = () => {
  const { getSongUrl } = useSongUrl();

  const getSongDetail = async (playMusic: SongResult, requestId?: string) => {
    // 验证请求
    if (requestId && !playbackRequestManager.isRequestValid(requestId)) {
      console.log(`[getSongDetail] 请求已失效: ${requestId}`);
      throw new Error('Request cancelled');
    }

    // 本地音乐（local:// 协议）不会过期
    if (isPlaybackUrlExpired(playMusic)) {
      console.info(`歌曲已过期，重新获取: ${playMusic.name}`);
      playMusic.playMusicUrl = undefined;
    }

    try {
      const playMusicUrl =
        playMusic.playMusicUrl || (await getSongUrl(playMusic.id, playMusic, false, requestId));

      // 验证请求
      if (requestId && !playbackRequestManager.isRequestValid(requestId)) {
        console.log(`[getSongDetail] URL获取后请求已失效: ${requestId}`);
        throw new Error('Request cancelled');
      }

      // 只有本次拿到地址才重新计时；没取到地址时不能留下“仍有效”的过期时间。
      if (playMusicUrl && playMusicUrl !== playMusic.playMusicUrl) {
        playMusic.createdAt = Date.now();
        playMusic.expiredAt = playMusic.createdAt + ONLINE_URL_TTL_MS;
      } else if (!playMusicUrl) {
        playMusic.expiredAt = undefined;
      }
      const { backgroundColor, primaryColor } =
        playMusic.backgroundColor && playMusic.primaryColor
          ? playMusic
          : await getImageLinearBackground(getImgUrl(playMusic?.picUrl, '30y30'));

      // 验证请求
      if (requestId && !playbackRequestManager.isRequestValid(requestId)) {
        console.log(`[getSongDetail] 背景色获取后请求已失效: ${requestId}`);
        throw new Error('Request cancelled');
      }

      playMusic.playLoading = false;
      return { ...playMusic, playMusicUrl, backgroundColor, primaryColor } as SongResult;
    } catch (error) {
      if ((error as Error).message === 'Request cancelled') {
        throw error;
      }
      console.error('获取音频URL失败:', error);
      playMusic.playLoading = false;
      throw error;
    }
  };

  return { getSongDetail };
};
