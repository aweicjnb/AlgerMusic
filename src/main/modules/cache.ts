import { createHash } from 'node:crypto';
import { performance } from 'node:perf_hooks';

import axios from 'axios';
import { app, ipcMain } from 'electron';
import Store from 'electron-store';
import * as fs from 'fs';
import * as mm from 'music-metadata';
import * as path from 'path';

import { playbackErrorFields, playbackRequestIdField } from '../../shared/playbackLog';
import { getStore } from './config';
import { mediaSourceKey } from './mediaTransportLog';
import { writePlaybackLog } from './playbackLog';

type CacheCleanupPolicy = 'lru' | 'fifo';
type CacheItemType = 'music' | 'lyrics';
type CacheScope = 'all' | CacheItemType;
type CacheSwitchAction = 'migrate' | 'destroy' | 'keep';

type DiskCacheConfig = {
  enabled: boolean;
  directory: string;
  maxSizeMB: number;
  cleanupPolicy: CacheCleanupPolicy;
};

type MusicCacheEntry = {
  key: string;
  songId: number;
  source: string;
  filePath: string;
  urlHash: string;
  size: number;
  createdAt: number;
  lastAccessAt: number;
  playCount: number;
  title?: string;
  artist?: string;
  /** 首次校验时读出的实际时长（秒），用于识别被缓存下来的试听片段 */
  durationSeconds?: number;
};

type LyricCacheEntry = {
  key: string;
  songId: number;
  filePath: string;
  size: number;
  createdAt: number;
  lastAccessAt: number;
  title?: string;
  artist?: string;
};

type CacheStoreSchema = {
  musicEntries: Record<string, MusicCacheEntry>;
  lyricEntries: Record<string, LyricCacheEntry>;
};

type ResolveMusicUrlPayload = {
  songId: number;
  source?: string;
  url: string;
  title?: string;
  artist?: string;
  requestId?: string;
  /** 歌曲应有的时长（毫秒，网易云的 dt），用于拒绝试听片段或残缺文件 */
  expectedDurationMs?: number;
};

type MusicLookupPayload = Pick<ResolveMusicUrlPayload, 'songId' | 'source' | 'expectedDurationMs'>;

type ResolveMusicUrlResult = {
  url: string;
  cached: boolean;
  queued: boolean;
};

type DiskCacheStats = {
  enabled: boolean;
  directory: string;
  maxSizeMB: number;
  cleanupPolicy: CacheCleanupPolicy;
  totalSizeBytes: number;
  musicSizeBytes: number;
  lyricSizeBytes: number;
  totalFiles: number;
  musicFiles: number;
  lyricFiles: number;
  usage: number;
};

type SwitchCacheDirectoryPayload = {
  directory: string;
  action?: CacheSwitchAction;
};

type SwitchCacheDirectoryResult = {
  success: boolean;
  config: DiskCacheConfig;
  migratedFiles: number;
  destroyedFiles: number;
};

type CacheEvictionItem = {
  type: CacheItemType;
  key: string;
  filePath: string;
  size: number;
  createdAt: number;
  lastAccessAt: number;
};

const DEFAULT_CACHE_MAX_SIZE_MB = 4096;
const MIN_CACHE_SIZE_MB = 256;
const MAX_CACHE_SIZE_MB = 102400;
const DEFAULT_CLEANUP_POLICY: CacheCleanupPolicy = 'lru';
const CACHE_ROOT_DIR_NAME = 'cache';
const MUSIC_CACHE_DIR = 'music';
const LYRIC_CACHE_DIR = 'lyrics';

const AUDIO_EXTENSION_BY_CONTENT_TYPE: Record<string, string> = {
  'audio/mpeg': '.mp3',
  'audio/mp3': '.mp3',
  'audio/mp4': '.m4a',
  'audio/x-m4a': '.m4a',
  'audio/aac': '.aac',
  'audio/flac': '.flac',
  'audio/x-flac': '.flac',
  'audio/wav': '.wav',
  'audio/x-wav': '.wav',
  'audio/ogg': '.ogg',
  'audio/webm': '.webm'
};

// 低于这个大小的“音频”几乎都是错误页或被截断的响应。
const MIN_CACHED_AUDIO_BYTES = 64 * 1024;
const NON_AUDIO_CONTENT_TYPE = /^\s*(text\/|application\/(json|xml|xhtml\+xml|problem\+json))/i;

class DiskCacheManager {
  private metadataStore: Store<CacheStoreSchema>;

  private pendingMusicDownloads = new Map<string, Promise<void>>();

  constructor() {
    this.metadataStore = new Store<CacheStoreSchema>({
      name: 'disk-cache',
      defaults: {
        musicEntries: {},
        lyricEntries: {}
      }
    });
  }

  public initialize(): void {
    this.ensureConfigDefaults();
    this.ensureDirectories();
  }

  private getDefaultCacheDirectory(): string {
    return path.join(app.getPath('userData'), CACHE_ROOT_DIR_NAME);
  }

  private normalizeCacheDirectory(directory: string): string {
    const trimmed = directory?.trim();
    if (!trimmed) {
      return this.getDefaultCacheDirectory();
    }
    if (path.isAbsolute(trimmed)) {
      return path.normalize(trimmed);
    }
    return path.resolve(trimmed);
  }

  private normalizeCacheSize(maxSizeMB: number): number {
    if (!Number.isFinite(maxSizeMB)) {
      return DEFAULT_CACHE_MAX_SIZE_MB;
    }
    return Math.min(MAX_CACHE_SIZE_MB, Math.max(MIN_CACHE_SIZE_MB, Math.floor(maxSizeMB)));
  }

  private ensureConfigDefaults(): void {
    const configStore = getStore();
    if (!configStore) return;

    const defaultDirectory = this.getDefaultCacheDirectory();

    if (configStore.get('set.enableDiskCache') === undefined) {
      configStore.set('set.enableDiskCache', true);
    }
    if (!configStore.get('set.diskCacheDir')) {
      configStore.set('set.diskCacheDir', defaultDirectory);
    }
    if (configStore.get('set.diskCacheMaxSizeMB') === undefined) {
      configStore.set('set.diskCacheMaxSizeMB', DEFAULT_CACHE_MAX_SIZE_MB);
    }
    if (!configStore.get('set.diskCacheCleanupPolicy')) {
      configStore.set('set.diskCacheCleanupPolicy', DEFAULT_CLEANUP_POLICY);
    }
  }

  private saveConfig(config: DiskCacheConfig): void {
    const configStore = getStore();
    if (!configStore) return;

    configStore.set('set.enableDiskCache', config.enabled);
    configStore.set('set.diskCacheDir', config.directory);
    configStore.set('set.diskCacheMaxSizeMB', config.maxSizeMB);
    configStore.set('set.diskCacheCleanupPolicy', config.cleanupPolicy);
  }

  private getMusicCacheDir(directory: string): string {
    return path.join(directory, MUSIC_CACHE_DIR);
  }

  private getLyricCacheDir(directory: string): string {
    return path.join(directory, LYRIC_CACHE_DIR);
  }

  private ensureDirectories(config?: DiskCacheConfig): void {
    const currentConfig = config ?? this.getCacheConfig();
    try {
      fs.mkdirSync(currentConfig.directory, { recursive: true });
      fs.mkdirSync(this.getMusicCacheDir(currentConfig.directory), { recursive: true });
      fs.mkdirSync(this.getLyricCacheDir(currentConfig.directory), { recursive: true });
    } catch (error) {
      console.error('创建缓存目录失败:', error);
    }
  }

  private isPathInsideDirectory(filePath: string, directory: string): boolean {
    const normalizedFile = path.resolve(filePath);
    const normalizedDir = path.resolve(directory);
    const relativePath = path.relative(normalizedDir, normalizedFile);
    return (
      relativePath === '' || (!relativePath.startsWith('..') && !path.isAbsolute(relativePath))
    );
  }

  private async moveFile(sourcePath: string, targetPath: string): Promise<void> {
    try {
      await fs.promises.rename(sourcePath, targetPath);
      return;
    } catch {
      await fs.promises.copyFile(sourcePath, targetPath);
      await fs.promises.unlink(sourcePath);
    }
  }

  private generateAvailableFilePath(directory: string, fileName: string): string {
    const extension = path.extname(fileName);
    const baseName = extension ? fileName.slice(0, -extension.length) : fileName;
    let nextPath = path.join(directory, fileName);
    let index = 1;

    while (fs.existsSync(nextPath)) {
      nextPath = path.join(directory, `${baseName}_${index}${extension}`);
      index++;
    }

    return nextPath;
  }

  private async migrateEntriesToDirectory(
    type: CacheItemType,
    oldDirectory: string,
    newDirectory: string
  ): Promise<number> {
    let migratedCount = 0;

    if (type === 'music') {
      const entries = this.getMusicEntries();
      for (const [key, entry] of Object.entries(entries)) {
        if (!this.isPathInsideDirectory(entry.filePath, oldDirectory)) {
          continue;
        }

        if (!fs.existsSync(entry.filePath)) {
          delete entries[key];
          continue;
        }

        try {
          const targetPath = this.generateAvailableFilePath(
            newDirectory,
            path.basename(entry.filePath)
          );
          await this.moveFile(entry.filePath, targetPath);
          const latestSize = fs.statSync(targetPath).size;
          entries[key] = {
            ...entry,
            filePath: targetPath,
            size: latestSize
          };
          migratedCount++;
        } catch (error) {
          console.error(`迁移音乐缓存失败: ${key}`, error);
        }
      }
      this.setMusicEntries(entries);
      return migratedCount;
    }

    const entries = this.getLyricEntries();
    for (const [key, entry] of Object.entries(entries)) {
      if (!this.isPathInsideDirectory(entry.filePath, oldDirectory)) {
        continue;
      }

      if (!fs.existsSync(entry.filePath)) {
        delete entries[key];
        continue;
      }

      try {
        const targetPath = this.generateAvailableFilePath(
          newDirectory,
          path.basename(entry.filePath)
        );
        await this.moveFile(entry.filePath, targetPath);
        const latestSize = fs.statSync(targetPath).size;
        entries[key] = {
          ...entry,
          filePath: targetPath,
          size: latestSize
        };
        migratedCount++;
      } catch (error) {
        console.error(`迁移歌词缓存失败: ${key}`, error);
      }
    }
    this.setLyricEntries(entries);

    return migratedCount;
  }

  private async removeEntriesInDirectory(type: CacheItemType, directory: string): Promise<number> {
    let removedCount = 0;

    if (type === 'music') {
      const entries = this.getMusicEntries();
      for (const [key, entry] of Object.entries(entries)) {
        if (!this.isPathInsideDirectory(entry.filePath, directory)) {
          continue;
        }

        if (fs.existsSync(entry.filePath)) {
          try {
            await fs.promises.unlink(entry.filePath);
          } catch (error) {
            console.error(`删除音乐缓存文件失败: ${entry.filePath}`, error);
          }
        }

        delete entries[key];
        removedCount++;
      }
      this.setMusicEntries(entries);
      return removedCount;
    }

    const entries = this.getLyricEntries();
    for (const [key, entry] of Object.entries(entries)) {
      if (!this.isPathInsideDirectory(entry.filePath, directory)) {
        continue;
      }

      if (fs.existsSync(entry.filePath)) {
        try {
          await fs.promises.unlink(entry.filePath);
        } catch (error) {
          console.error(`删除歌词缓存文件失败: ${entry.filePath}`, error);
        }
      }

      delete entries[key];
      removedCount++;
    }
    this.setLyricEntries(entries);

    return removedCount;
  }

  private async cleanupCacheDirectory(oldDirectory: string): Promise<void> {
    const oldMusicDir = this.getMusicCacheDir(oldDirectory);
    const oldLyricDir = this.getLyricCacheDir(oldDirectory);

    for (const targetDir of [oldMusicDir, oldLyricDir, oldDirectory]) {
      if (!fs.existsSync(targetDir)) {
        continue;
      }

      try {
        const files = await fs.promises.readdir(targetDir);
        if (files.length === 0) {
          await fs.promises.rmdir(targetDir);
        }
      } catch (error) {
        // 目录不为空或权限不足时忽略
        console.warn(`清理缓存目录失败: ${targetDir}`, error);
      }
    }
  }

  public getCacheConfig(): DiskCacheConfig {
    const configStore = getStore();
    const defaultDirectory = this.getDefaultCacheDirectory();
    // electron-store 每次 get/set 都同步读写整个配置文件；这里在切歌热路径上，
    // 只读一次，且仅在规范化结果与已保存值不同时才写回。
    const stored = (configStore?.get('set') ?? {}) as Record<string, unknown>;

    const enabled = Boolean(stored.enableDiskCache ?? true);
    const directory = this.normalizeCacheDirectory(String(stored.diskCacheDir || defaultDirectory));

    const rawMaxSize = Number(stored.diskCacheMaxSizeMB ?? DEFAULT_CACHE_MAX_SIZE_MB);
    const maxSizeMB = this.normalizeCacheSize(rawMaxSize);

    const rawPolicy = String(stored.diskCacheCleanupPolicy || DEFAULT_CLEANUP_POLICY);
    const cleanupPolicy: CacheCleanupPolicy = rawPolicy === 'fifo' ? 'fifo' : 'lru';

    const normalizedConfig: DiskCacheConfig = {
      enabled,
      directory,
      maxSizeMB,
      cleanupPolicy
    };

    if (
      stored.enableDiskCache !== enabled ||
      stored.diskCacheDir !== directory ||
      stored.diskCacheMaxSizeMB !== maxSizeMB ||
      stored.diskCacheCleanupPolicy !== cleanupPolicy
    ) {
      this.saveConfig(normalizedConfig);
    }
    return normalizedConfig;
  }

  public async updateCacheConfig(partial: Partial<DiskCacheConfig>): Promise<DiskCacheConfig> {
    const current = this.getCacheConfig();
    const updated: DiskCacheConfig = {
      enabled: partial.enabled ?? current.enabled,
      directory: this.normalizeCacheDirectory(partial.directory ?? current.directory),
      maxSizeMB: this.normalizeCacheSize(partial.maxSizeMB ?? current.maxSizeMB),
      cleanupPolicy:
        partial.cleanupPolicy === 'fifo' || partial.cleanupPolicy === 'lru'
          ? partial.cleanupPolicy
          : current.cleanupPolicy
    };

    this.saveConfig(updated);
    this.ensureDirectories(updated);
    await this.enforceCacheLimit();

    return updated;
  }

  public async switchCacheDirectory(
    payload: SwitchCacheDirectoryPayload
  ): Promise<SwitchCacheDirectoryResult> {
    const currentConfig = this.getCacheConfig();
    const targetDirectory = this.normalizeCacheDirectory(payload.directory);
    const action: CacheSwitchAction =
      payload.action === 'migrate' || payload.action === 'destroy' || payload.action === 'keep'
        ? payload.action
        : 'keep';

    if (targetDirectory === currentConfig.directory) {
      return {
        success: true,
        config: currentConfig,
        migratedFiles: 0,
        destroyedFiles: 0
      };
    }

    await this.pruneMissingEntries();

    const oldDirectory = currentConfig.directory;
    const oldMusicDir = this.getMusicCacheDir(oldDirectory);
    const oldLyricDir = this.getLyricCacheDir(oldDirectory);
    const newMusicDir = this.getMusicCacheDir(targetDirectory);
    const newLyricDir = this.getLyricCacheDir(targetDirectory);

    let migratedFiles = 0;
    let destroyedFiles = 0;

    try {
      fs.mkdirSync(targetDirectory, { recursive: true });
      fs.mkdirSync(newMusicDir, { recursive: true });
      fs.mkdirSync(newLyricDir, { recursive: true });

      if (action === 'migrate') {
        migratedFiles += await this.migrateEntriesToDirectory('music', oldMusicDir, newMusicDir);
        migratedFiles += await this.migrateEntriesToDirectory('lyrics', oldLyricDir, newLyricDir);
      } else if (action === 'destroy') {
        destroyedFiles += await this.removeEntriesInDirectory('music', oldMusicDir);
        destroyedFiles += await this.removeEntriesInDirectory('lyrics', oldLyricDir);
        await this.cleanupCacheDirectory(oldDirectory);
      }

      const updatedConfig: DiskCacheConfig = {
        ...currentConfig,
        directory: targetDirectory
      };

      this.saveConfig(updatedConfig);
      this.ensureDirectories(updatedConfig);
      await this.enforceCacheLimit();

      return {
        success: true,
        config: updatedConfig,
        migratedFiles,
        destroyedFiles
      };
    } catch (error) {
      console.error('切换缓存目录失败:', error);
      return {
        success: false,
        config: currentConfig,
        migratedFiles,
        destroyedFiles
      };
    }
  }

  // electron-store 每次 get 都会同步读取并解析整个 JSON（数百条缓存时约数百 KB），
  // 切歌时又处在主进程热路径上，所以保留一份内存副本，写入时同步落盘。
  // 返回浅拷贝，调用方修改后必须 set 才生效，与直接读文件时的语义一致。
  private musicEntriesMemo: Record<string, MusicCacheEntry> | null = null;
  private lyricEntriesMemo: Record<string, LyricCacheEntry> | null = null;

  private getMusicEntries(): Record<string, MusicCacheEntry> {
    this.musicEntriesMemo ??= this.metadataStore.get('musicEntries') || {};
    return { ...this.musicEntriesMemo };
  }

  private getLyricEntries(): Record<string, LyricCacheEntry> {
    this.lyricEntriesMemo ??= this.metadataStore.get('lyricEntries') || {};
    return { ...this.lyricEntriesMemo };
  }

  private setMusicEntries(entries: Record<string, MusicCacheEntry>): void {
    this.musicEntriesMemo = { ...entries };
    this.metadataStore.set('musicEntries', entries);
  }

  private setLyricEntries(entries: Record<string, LyricCacheEntry>): void {
    this.lyricEntriesMemo = { ...entries };
    this.metadataStore.set('lyricEntries', entries);
  }

  private buildMusicKey(songId: number, source?: string): string {
    const safeSource = (source || 'unknown').replace(/[^a-zA-Z0-9_-]/g, '_');
    return `${songId}_${safeSource}`;
  }

  private buildLyricKey(songId: number): string {
    return String(songId);
  }

  private buildUrlHash(url: string): string {
    return createHash('sha1').update(url).digest('hex');
  }

  private toLocalUrl(filePath: string): string {
    const normalized = path.normalize(filePath).replace(/\\/g, '/');
    return `local:///${encodeURIComponent(normalized)}`;
  }

  private isRemoteAudioUrl(url: string): boolean {
    return /^https?:\/\//i.test(url);
  }

  private getExtensionFromUrl(url: string): string {
    try {
      const pathname = new URL(url).pathname;
      const ext = path.extname(pathname).toLowerCase();
      if (ext && ext.length <= 6) {
        return ext;
      }
    } catch {
      // 忽略 URL 解析错误，回退到默认扩展名
    }
    return '';
  }

  private getExtensionFromContentType(contentType?: string): string {
    if (!contentType) {
      return '';
    }
    const normalizedType = contentType.split(';')[0].trim().toLowerCase();
    return AUDIO_EXTENSION_BY_CONTENT_TYPE[normalizedType] || '';
  }

  private resolveAudioExtension(url: string, contentType?: string): string {
    const urlExtension = this.getExtensionFromUrl(url);
    if (urlExtension) {
      return urlExtension;
    }
    const contentTypeExtension = this.getExtensionFromContentType(contentType);
    if (contentTypeExtension) {
      return contentTypeExtension;
    }
    return '.mp3';
  }

  /**
   * 逐个核对缓存文件是否还在、大小是否变化。使用异步 stat，几百个文件也不会卡住主进程。
   * 核对期间可能有新下载写入条目，所以最后基于最新条目只应用本次发现的变化。
   */
  private async pruneMissingEntries(): Promise<void> {
    const statSize = async (filePath: string): Promise<number | null> => {
      try {
        return (await fs.promises.stat(filePath)).size;
      } catch {
        return null;
      }
    };

    const musicChanges = new Map<string, { filePath: string; size: number | null }>();
    for (const [key, entry] of Object.entries(this.getMusicEntries())) {
      const size = await statSize(entry.filePath);
      if (size !== entry.size) musicChanges.set(key, { filePath: entry.filePath, size });
    }
    if (musicChanges.size > 0) {
      const latest = this.getMusicEntries();
      for (const [key, { filePath, size }] of musicChanges) {
        if (latest[key]?.filePath !== filePath) continue;
        if (size === null) delete latest[key];
        else latest[key] = { ...latest[key], size };
      }
      this.setMusicEntries(latest);
    }

    const lyricChanges = new Map<string, { filePath: string; size: number | null }>();
    for (const [key, entry] of Object.entries(this.getLyricEntries())) {
      const size = await statSize(entry.filePath);
      if (size !== entry.size) lyricChanges.set(key, { filePath: entry.filePath, size });
    }
    if (lyricChanges.size > 0) {
      const latest = this.getLyricEntries();
      for (const [key, { filePath, size }] of lyricChanges) {
        if (latest[key]?.filePath !== filePath) continue;
        if (size === null) delete latest[key];
        else latest[key] = { ...latest[key], size };
      }
      this.setLyricEntries(latest);
    }
  }

  private getEvictionItems(): CacheEvictionItem[] {
    const musicItems: CacheEvictionItem[] = Object.entries(this.getMusicEntries()).map(
      ([key, entry]) => ({
        type: 'music',
        key,
        filePath: entry.filePath,
        size: entry.size,
        createdAt: entry.createdAt,
        lastAccessAt: entry.lastAccessAt
      })
    );

    const lyricItems: CacheEvictionItem[] = Object.entries(this.getLyricEntries()).map(
      ([key, entry]) => ({
        type: 'lyrics',
        key,
        filePath: entry.filePath,
        size: entry.size,
        createdAt: entry.createdAt,
        lastAccessAt: entry.lastAccessAt
      })
    );

    return [...musicItems, ...lyricItems];
  }

  private async removeEntry(type: CacheItemType, key: string): Promise<number> {
    if (type === 'music') {
      const entries = this.getMusicEntries();
      const entry = entries[key];
      if (!entry) return 0;

      if (fs.existsSync(entry.filePath)) {
        try {
          await fs.promises.unlink(entry.filePath);
        } catch (error) {
          console.error('删除音乐缓存文件失败:', error);
        }
      }

      delete entries[key];
      this.setMusicEntries(entries);
      return entry.size;
    }

    const entries = this.getLyricEntries();
    const entry = entries[key];
    if (!entry) return 0;

    if (fs.existsSync(entry.filePath)) {
      try {
        await fs.promises.unlink(entry.filePath);
      } catch (error) {
        console.error('删除歌词缓存文件失败:', error);
      }
    }

    delete entries[key];
    this.setLyricEntries(entries);
    return entry.size;
  }

  private async enforceCacheLimit(): Promise<void> {
    const config = this.getCacheConfig();
    await this.pruneMissingEntries();

    const maxBytes = config.maxSizeMB * 1024 * 1024;
    const items = this.getEvictionItems();
    let totalBytes = items.reduce((sum, item) => sum + item.size, 0);

    if (totalBytes <= maxBytes) {
      return;
    }

    items.sort((a, b) => {
      if (config.cleanupPolicy === 'fifo') {
        return a.createdAt - b.createdAt;
      }
      return a.lastAccessAt - b.lastAccessAt;
    });

    for (const item of items) {
      if (totalBytes <= maxBytes) break;
      const removedSize = await this.removeEntry(item.type, item.key);
      totalBytes -= removedSize;
    }
  }

  private updateMusicAccess(key: string): void {
    const entries = this.getMusicEntries();
    const entry = entries[key];
    if (!entry) return;

    entries[key] = {
      ...entry,
      lastAccessAt: Date.now(),
      playCount: entry.playCount + 1
    };
    this.setMusicEntries(entries);
  }

  private updateLyricAccess(key: string): void {
    const entries = this.getLyricEntries();
    const entry = entries[key];
    if (!entry) return;

    entries[key] = {
      ...entry,
      lastAccessAt: Date.now()
    };
    this.setLyricEntries(entries);
  }

  /**
   * 早期不少歌曲对象缺少 source，网易云歌曲被记成 unknown；两种键指的是同一首歌。
   */
  private musicKeyCandidates(songId: number, source?: string): string[] {
    const primary = this.buildMusicKey(songId, source);
    if (source && source !== 'netease' && source !== 'unknown') return [primary];
    return [
      ...new Set([
        primary,
        this.buildMusicKey(songId, 'netease'),
        this.buildMusicKey(songId, 'unknown')
      ])
    ];
  }

  private async readAudioDuration(filePath: string): Promise<number | undefined> {
    try {
      const metadata = await mm.parseFile(filePath, { duration: false, skipCovers: true });
      const duration = metadata.format.duration;
      return typeof duration === 'number' && Number.isFinite(duration) && duration > 0
        ? duration
        : undefined;
    } catch {
      return undefined;
    }
  }

  /** 实际时长不到应有时长的一半且相差超过 10 秒：多半是 30 秒试听片段或被截断的文件 */
  private isTruncatedAudio(durationSeconds: number | undefined, expectedDurationMs?: number) {
    const expected = Number(expectedDurationMs) / 1000;
    if (!(expected > 0) || durationSeconds === undefined) return false;
    return durationSeconds < expected * 0.5 && expected - durationSeconds > 10;
  }

  /**
   * 校验一条缓存是否可用；不可用时删除并返回原因。
   */
  private async rejectUnusableMusicEntry(
    key: string,
    entry: MusicCacheEntry,
    expectedDurationMs?: number
  ): Promise<string | null> {
    if (!fs.existsSync(entry.filePath)) {
      await this.removeEntry('music', key);
      return 'file-missing';
    }
    if (entry.size < MIN_CACHED_AUDIO_BYTES) {
      await this.removeEntry('music', key);
      return 'invalid-size';
    }
    if (!(Number(expectedDurationMs) > 0)) return null;

    let duration = entry.durationSeconds;
    if (duration === undefined) {
      duration = await this.readAudioDuration(entry.filePath);
      const entries = this.getMusicEntries();
      if (duration !== undefined && entries[key]?.filePath === entry.filePath) {
        entries[key] = { ...entries[key], durationSeconds: duration };
        this.setMusicEntries(entries);
      }
    }
    if (this.isTruncatedAudio(duration, expectedDurationMs)) {
      await this.removeEntry('music', key);
      return 'truncated';
    }
    return null;
  }

  private async getCachedMusicUrl(payload: MusicLookupPayload): Promise<{
    url: string | null;
    reason: string;
    fileBytes?: number;
  }> {
    // 同一首歌的音频内容不随地址变化；在线地址每次都带新的签名，
    // 若按完整地址比对，缓存永远不会命中，还会在后台重复下载整首歌。
    // 换音源时由 invalidateMusic() 主动作废。
    let reason = 'no-entry';
    for (const key of this.musicKeyCandidates(payload.songId, payload.source)) {
      const entry = this.getMusicEntries()[key];
      if (!entry) continue;
      const problem = await this.rejectUnusableMusicEntry(key, entry, payload.expectedDurationMs);
      if (problem) {
        reason = problem;
        continue;
      }
      this.updateMusicAccess(key);
      return { url: this.toLocalUrl(entry.filePath), reason: 'hit', fileBytes: entry.size };
    }
    return { url: null, reason };
  }

  /**
   * 只按歌曲查找已完整缓存的文件，不需要先拿到在线地址。
   */
  public async lookupMusicFile(
    payload: MusicLookupPayload & { requestId?: string }
  ): Promise<{ url: string | null }> {
    const startedAt = performance.now();
    const songId = Number(payload?.songId);
    if (!Number.isSafeInteger(songId) || songId <= 0) return { url: null };

    const result = this.getCacheConfig().enabled
      ? await this.getCachedMusicUrl({
          songId,
          source: payload.source,
          expectedDurationMs: payload.expectedDurationMs
        })
      : { url: null, reason: 'disabled' };
    const requestId = playbackRequestIdField(payload.requestId);
    if (requestId) {
      writePlaybackLog('cache.lookup', {
        requestId,
        songId,
        reason: result.reason,
        hit: Boolean(result.url),
        mediaKey: mediaSourceKey(result.url),
        fileBytes: result.fileBytes,
        elapsedMs: Math.round(performance.now() - startedAt)
      });
    }
    return { url: result.url };
  }

  /**
   * 用户手动换音源后作废这首歌的缓存，让新音源重新下载。
   */
  public async invalidateMusic(payload: { songId: number; source?: string }): Promise<boolean> {
    const songId = Number(payload?.songId);
    if (!Number.isSafeInteger(songId) || songId <= 0) return false;
    let removed = false;
    for (const key of this.musicKeyCandidates(songId, payload.source)) {
      if (!this.getMusicEntries()[key]) continue;
      await this.removeEntry('music', key);
      removed = true;
    }
    return removed;
  }

  private async downloadAndCacheMusic(payload: ResolveMusicUrlPayload): Promise<void> {
    const config = this.getCacheConfig();
    if (!config.enabled || !this.isRemoteAudioUrl(payload.url)) {
      return;
    }

    this.ensureDirectories(config);

    const key = this.buildMusicKey(payload.songId, payload.source);
    const source = payload.source || 'unknown';
    const urlHash = this.buildUrlHash(payload.url);
    const musicDir = this.getMusicCacheDir(config.directory);

    // 已有完整文件就不再重复下载；换音源时由 invalidateMusic() 先删掉旧条目。
    const knownEntries = this.getMusicEntries();
    if (
      this.musicKeyCandidates(payload.songId, payload.source).some(
        (candidate) => knownEntries[candidate] && fs.existsSync(knownEntries[candidate].filePath)
      )
    ) {
      return;
    }
    const existingEntry = knownEntries[key];

    const tempFilePath = path.join(musicDir, `${key}_${Date.now()}.tmp`);
    let contentType: string | undefined;
    let stage = 'download';
    const startedAt = performance.now();
    const requestId = playbackRequestIdField(payload.requestId);
    const inputMediaKey = mediaSourceKey(payload.url);

    try {
      const response = await axios({
        url: payload.url,
        method: 'GET',
        responseType: 'stream',
        timeout: 30000,
        maxRedirects: 5
      });

      contentType =
        typeof response.headers['content-type'] === 'string'
          ? response.headers['content-type']
          : undefined;
      // 过期或被拒绝的地址有时返回 200 的网页/JSON 错误说明，不能当成音频缓存下来。
      if (contentType && NON_AUDIO_CONTENT_TYPE.test(contentType)) {
        response.data.destroy();
        throw Object.assign(new Error('Unexpected content type'), {
          code: 'UNEXPECTED_CONTENT_TYPE'
        });
      }
      const contentEncoding = String(response.headers['content-encoding'] || 'identity');
      const expectedBytes =
        contentEncoding === 'identity' ? Number(response.headers['content-length']) : NaN;
      stage = 'write';

      const writer = fs.createWriteStream(tempFilePath);
      await new Promise<void>((resolve, reject) => {
        response.data.on('error', reject);
        // 连接被提前关闭时流可能没有 error，只会 aborted/close，需一并视为失败。
        response.data.on('aborted', () =>
          reject(Object.assign(new Error('Download aborted'), { code: 'ECONNRESET' }))
        );
        writer.on('error', reject);
        writer.on('finish', resolve);
        response.data.pipe(writer);
      });

      stage = 'verify';
      const writtenBytes = (await fs.promises.stat(tempFilePath)).size;
      if (Number.isFinite(expectedBytes) && expectedBytes > 0 && writtenBytes !== expectedBytes) {
        throw Object.assign(new Error('Incomplete download'), { code: 'INCOMPLETE_DOWNLOAD' });
      }
      if (writtenBytes < MIN_CACHED_AUDIO_BYTES) {
        throw Object.assign(new Error('Downloaded file too small'), { code: 'FILE_TOO_SMALL' });
      }
      const durationSeconds = await this.readAudioDuration(tempFilePath);
      if (this.isTruncatedAudio(durationSeconds, payload.expectedDurationMs)) {
        throw Object.assign(new Error('Downloaded audio is a preview or truncated'), {
          code: 'TRUNCATED_AUDIO'
        });
      }

      stage = 'finalize';
      const extension = this.resolveAudioExtension(payload.url, contentType);
      const filePath = path.join(musicDir, `${key}_${urlHash}${extension}`);

      if (fs.existsSync(filePath)) {
        await fs.promises.unlink(tempFilePath);
      } else {
        await fs.promises.rename(tempFilePath, filePath);
      }

      if (
        existingEntry?.filePath &&
        existingEntry.filePath !== filePath &&
        fs.existsSync(existingEntry.filePath)
      ) {
        await fs.promises.unlink(existingEntry.filePath);
      }

      const size = fs.statSync(filePath).size;
      const now = Date.now();

      const entries = this.getMusicEntries();
      entries[key] = {
        key,
        songId: payload.songId,
        source,
        filePath,
        urlHash,
        size,
        createdAt: existingEntry?.createdAt || now,
        lastAccessAt: now,
        playCount: (existingEntry?.playCount || 0) + 1,
        title: payload.title,
        artist: payload.artist,
        durationSeconds
      };
      this.setMusicEntries(entries);

      await this.enforceCacheLimit();
      if (requestId) {
        writePlaybackLog('cache.downloaded', {
          requestId,
          songId: payload.songId,
          inputMediaKey,
          mediaKey: mediaSourceKey(this.toLocalUrl(filePath)),
          fileBytes: size,
          httpStatus: response.status,
          elapsedMs: Math.round(performance.now() - startedAt)
        });
      }
    } catch (error) {
      writePlaybackLog('cache.download-error', {
        requestId,
        songId: Number.isFinite(payload.songId) ? payload.songId : undefined,
        inputMediaKey,
        stage,
        elapsedMs: Math.round(performance.now() - startedAt),
        ...playbackErrorFields(error)
      });
      console.error(`缓存音乐失败: ${payload.songId}`, error);
      if (fs.existsSync(tempFilePath)) {
        try {
          await fs.promises.unlink(tempFilePath);
        } catch {
          // 忽略临时文件清理错误
        }
      }
    }
  }

  private queueMusicCache(payload: ResolveMusicUrlPayload): boolean {
    const key = this.buildMusicKey(payload.songId, payload.source);
    const task = this.pendingMusicDownloads.get(key);
    if (task) return false;

    const pendingTask = this.downloadAndCacheMusic(payload).finally(() => {
      this.pendingMusicDownloads.delete(key);
    });
    this.pendingMusicDownloads.set(key, pendingTask);
    return true;
  }

  public async resolveMusicUrl(payload: ResolveMusicUrlPayload): Promise<ResolveMusicUrlResult> {
    const requestId = playbackRequestIdField(payload?.requestId);
    const startedAt = performance.now();
    const report = (
      result: ResolveMusicUrlResult,
      reason: string,
      fileBytes?: number,
      downloadStarted?: boolean
    ) => {
      if (requestId) {
        writePlaybackLog('cache.resolve', {
          requestId,
          reason,
          songId: Number.isFinite(payload.songId) ? payload.songId : undefined,
          inputMediaKey: mediaSourceKey(payload.url),
          mediaKey: mediaSourceKey(result.url),
          cached: result.cached,
          queued: result.queued,
          downloadStarted,
          fileBytes,
          elapsedMs: Math.round(performance.now() - startedAt)
        });
      }
      return result;
    };
    if (!payload || !payload.url || !payload.songId) {
      return report(
        {
          url: payload?.url || '',
          cached: false,
          queued: false
        },
        'invalid-input'
      );
    }

    if (/^(local|file):\/\//i.test(payload.url)) {
      return report(
        {
          url: payload.url,
          cached: true,
          queued: false
        },
        'already-local'
      );
    }

    const config = this.getCacheConfig();
    if (!config.enabled) {
      return report(
        {
          url: payload.url,
          cached: false,
          queued: false
        },
        'disabled'
      );
    }

    // 只核对这首歌自己的文件；全量核对放在下载完成后的容量清理里异步进行。
    const cached = await this.getCachedMusicUrl(payload);
    if (cached.url) {
      return report(
        {
          url: cached.url,
          cached: true,
          queued: false
        },
        cached.reason,
        cached.fileBytes
      );
    }

    const downloadStarted = this.queueMusicCache(payload);
    return report(
      {
        url: payload.url,
        cached: false,
        queued: true
      },
      cached.reason,
      undefined,
      downloadStarted
    );
  }

  public async cacheLyric(songId: number, lyricData: unknown): Promise<boolean> {
    try {
      const config = this.getCacheConfig();
      if (!config.enabled) {
        return false;
      }

      this.ensureDirectories(config);
      const key = this.buildLyricKey(songId);
      const lyricDir = this.getLyricCacheDir(config.directory);
      const filePath = path.join(lyricDir, `${key}.json`);
      const content = JSON.stringify(lyricData);

      await fs.promises.writeFile(filePath, content, 'utf8');

      const now = Date.now();
      const entries = this.getLyricEntries();
      entries[key] = {
        key,
        songId,
        filePath,
        size: Buffer.byteLength(content, 'utf8'),
        createdAt: entries[key]?.createdAt || now,
        lastAccessAt: now
      };
      this.setLyricEntries(entries);

      await this.enforceCacheLimit();
      return true;
    } catch (error) {
      console.error('缓存歌词失败:', error);
      return false;
    }
  }

  public async getCachedLyric(songId: number): Promise<unknown | undefined> {
    try {
      const config = this.getCacheConfig();
      if (!config.enabled) {
        return undefined;
      }

      const key = this.buildLyricKey(songId);
      const entries = this.getLyricEntries();
      const entry = entries[key];
      if (!entry) {
        return undefined;
      }

      if (!fs.existsSync(entry.filePath)) {
        delete entries[key];
        this.setLyricEntries(entries);
        return undefined;
      }

      const content = await fs.promises.readFile(entry.filePath, 'utf8');
      this.updateLyricAccess(key);
      return JSON.parse(content);
    } catch (error) {
      console.error('读取缓存歌词失败:', error);
      return undefined;
    }
  }

  private async clearByType(type: CacheItemType): Promise<void> {
    if (type === 'music') {
      const keys = Object.keys(this.getMusicEntries());
      for (const key of keys) {
        await this.removeEntry('music', key);
      }
      return;
    }

    const keys = Object.keys(this.getLyricEntries());
    for (const key of keys) {
      await this.removeEntry('lyrics', key);
    }
  }

  public async clearCache(scope: CacheScope = 'all'): Promise<boolean> {
    try {
      if (scope === 'all' || scope === 'music') {
        await this.clearByType('music');
      }
      if (scope === 'all' || scope === 'lyrics') {
        await this.clearByType('lyrics');
      }
      return true;
    } catch (error) {
      console.error('清理缓存失败:', error);
      return false;
    }
  }

  public async clearLyricCache(): Promise<boolean> {
    return await this.clearCache('lyrics');
  }

  public async getCacheStats(): Promise<DiskCacheStats> {
    const config = this.getCacheConfig();
    await this.pruneMissingEntries();

    const musicEntries = Object.values(this.getMusicEntries());
    const lyricEntries = Object.values(this.getLyricEntries());

    const musicSizeBytes = musicEntries.reduce((sum, entry) => sum + entry.size, 0);
    const lyricSizeBytes = lyricEntries.reduce((sum, entry) => sum + entry.size, 0);
    const totalSizeBytes = musicSizeBytes + lyricSizeBytes;
    const totalLimitBytes = config.maxSizeMB * 1024 * 1024;
    const usage = totalLimitBytes > 0 ? Math.min(1, totalSizeBytes / totalLimitBytes) : 0;

    return {
      enabled: config.enabled,
      directory: config.directory,
      maxSizeMB: config.maxSizeMB,
      cleanupPolicy: config.cleanupPolicy,
      totalSizeBytes,
      musicSizeBytes,
      lyricSizeBytes,
      totalFiles: musicEntries.length + lyricEntries.length,
      musicFiles: musicEntries.length,
      lyricFiles: lyricEntries.length,
      usage
    };
  }
}

export const cacheManager = new DiskCacheManager();

export function initializeCacheManager(): void {
  const CLEAR_LYRIC_CHANNELS = ['clear-lyric-cache', 'clear-lyrics-cache'] as const;
  cacheManager.initialize();

  ipcMain.handle('cache-lyric', async (_, id: number, lyricData: unknown) => {
    return await cacheManager.cacheLyric(id, lyricData);
  });

  ipcMain.handle('get-cached-lyric', async (_, id: number) => {
    return await cacheManager.getCachedLyric(id);
  });

  ipcMain.handle('resolve-cached-music-url', async (_, payload: ResolveMusicUrlPayload) => {
    return await cacheManager.resolveMusicUrl(payload);
  });

  ipcMain.handle(
    'get-cached-music-file',
    async (
      _,
      payload: { songId: number; source?: string; expectedDurationMs?: number; requestId?: string }
    ) => {
      return await cacheManager.lookupMusicFile(payload);
    }
  );

  ipcMain.handle(
    'invalidate-cached-music',
    async (_, payload: { songId: number; source?: string }) => {
      return await cacheManager.invalidateMusic(payload);
    }
  );

  ipcMain.handle('get-disk-cache-config', async () => {
    return cacheManager.getCacheConfig();
  });

  ipcMain.handle('set-disk-cache-config', async (_, partial: Partial<DiskCacheConfig>) => {
    return await cacheManager.updateCacheConfig(partial);
  });

  ipcMain.handle('switch-disk-cache-directory', async (_, payload: SwitchCacheDirectoryPayload) => {
    return await cacheManager.switchCacheDirectory(payload);
  });

  ipcMain.handle('get-disk-cache-stats', async () => {
    return await cacheManager.getCacheStats();
  });

  ipcMain.handle('clear-disk-cache', async (_, scope: CacheScope = 'all') => {
    return await cacheManager.clearCache(scope);
  });

  for (const channel of CLEAR_LYRIC_CHANNELS) {
    ipcMain.handle(channel, async () => {
      return await cacheManager.clearLyricCache();
    });
  }
}
