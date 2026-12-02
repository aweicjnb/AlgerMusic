import type { Line } from '../../../types';
import {
  buildLineGraphemeTimeline,
  splitLyricGraphemes
} from '../../../utils/lyrics/graphemeTiming';

export const EXAM_ESSAY = [
  '那时候，夏天是从教室最后一排的风扇声里开始的。卷子的边角被翻得发软，窗边的光一天比一天长。我们把将来挂在嘴边，却舍不得晚自习结束后，绕远路走回去的那几分钟。',
  '后来我记住的，是有人替我留的座位，课桌间传过来的纸条，还有一句没来得及认真听的“明天见”。',
  '最后一节课结束时，大家照常收拾书包。我站在门口回了一次头，那时还不知道，有些再普通不过的下午，以后再也不会有了。'
] as const;

// Paper and lyrics share these coordinates so changing window size scales the whole sheet.
export const EXAM_PAPER = {
  width: 1800,
  height: 1080,
  columns: 16,
  cell: 32,
  rowStep: 43,
  gridTop: 158,
  gridRows: 19,
  lyricLeft: 665,
  lyricRight: 1665,
  lyricTop: 327,
  lyricStep: 177,
  lyricRows: 3,
  lyricSize: 122
} as const;

interface EssayGlyph {
  char: string;
  row: number;
  col: number;
}

export function layoutExamEssay(): EssayGlyph[] {
  const result: EssayGlyph[] = [];
  let row = 1; // Row zero is the title.
  for (const paragraph of EXAM_ESSAY) {
    const chars = splitLyricGraphemes(paragraph);
    let start = 0;
    while (start < chars.length) {
      const indent = start === 0 ? 2 : 0;
      let end = Math.min(start + EXAM_PAPER.columns - indent, chars.length);
      // Keep closing punctuation off the leading cell and opening quotes with the next word.
      while (end > start + 1 && /^[，。！？、；：”）]$/u.test(chars[end] ?? '')) end--;
      if (end > start + 1 && /^[“（]$/u.test(chars[end - 1])) end--;
      for (let i = start; i < end; i++)
        result.push({ char: chars[i], row, col: indent + i - start });
      start = end;
      row++;
    }
  }
  return result;
}

export interface ExamGlyph {
  char: string;
  startTime: number;
  endTime: number;
  x: number;
  y: number;
  size: number;
  rotation: number;
  index: number;
}

export interface ExamPage {
  index: number;
  startTime: number;
  glyphs: ExamGlyph[];
}

function randomValue(seed: string, index: number) {
  let value = 2166136261;
  for (const char of seed + ':' + index) value = Math.imul(value ^ char.charCodeAt(0), 16777619);
  return (value >>> 0) / 4294967295;
}

const advanceRatio = (char: string) =>
  /\s/u.test(char)
    ? 0.34
    : /^[\p{P}\p{S}]$/u.test(char)
      ? 0.48
      : /^[\x20-\x7e]$/u.test(char)
        ? 0.57
        : 0.9;

/** The printed sheet determines pagination even when the viewport changes size. */
export function buildExamPages(lines: Line[], seed: string): ExamPage[] {
  const geometry = EXAM_PAPER;
  const pages: ExamPage[] = [{ index: 0, startTime: -Infinity, glyphs: [] }];
  const maxWidth = geometry.lyricRight - geometry.lyricLeft - 24;
  const size = geometry.lyricSize;
  let row = 0;
  let index = 0;
  for (const line of lines) {
    const timed = buildLineGraphemeTimeline(line).filter(
      (item) => item.char !== '\n' && item.char !== '\r'
    );
    if (!timed.some((item) => item.char.trim())) continue;
    const chunks: (typeof timed)[] = [];
    let chunk: typeof timed = [];
    let width = 0;
    for (const item of timed) {
      const advance = size * advanceRatio(item.char);
      if (chunk.length && width + advance > maxWidth) {
        chunks.push(chunk);
        chunk = [];
        width = 0;
      }
      chunk.push(item);
      width += advance;
    }
    if (chunk.length) chunks.push(chunk);
    // Keep a short sentence together on one sheet when there is room on the next.
    if (row && chunks.length <= geometry.lyricRows && row + chunks.length > geometry.lyricRows)
      row = geometry.lyricRows;
    for (const items of chunks) {
      if (row >= geometry.lyricRows) {
        pages.push({
          index: pages.length,
          startTime: Math.max(pages.at(-1)!.startTime, items[0].startTime),
          glyphs: []
        });
        row = 0;
      }
      const page = pages.at(-1)!;
      const totalWidth = items.reduce((sum, item) => sum + size * advanceRatio(item.char), 0);
      const slack = Math.max(0, maxWidth - totalWidth);
      let cursor = geometry.lyricLeft + 12 + slack * (0.16 + randomValue(seed, index) * 0.5);
      for (const item of items) {
        const advance = size * advanceRatio(item.char);
        page.glyphs.push({
          ...item,
          index,
          x: cursor + advance / 2,
          y:
            geometry.lyricTop +
            row * geometry.lyricStep +
            (randomValue(seed + 'y', index) - 0.5) * 11,
          size: size * (0.96 + randomValue(seed + 'size', index) * 0.06),
          rotation: (randomValue(seed + 'angle', index) - 0.5) * 9
        });
        cursor += advance;
        index++;
      }
      row++;
    }
  }
  return pages;
}

export function findExamPage(pages: readonly ExamPage[], time: number): number {
  let low = 0,
    high = pages.length - 1,
    result = 0;
  while (low <= high) {
    const mid = (low + high) >>> 1;
    if (pages[mid].startTime <= time) {
      result = mid;
      low = mid + 1;
    } else high = mid - 1;
  }
  return result;
}

export function examInkProgress(
  glyph: Pick<ExamGlyph, 'startTime' | 'endTime'>,
  time: number,
  reducedMotion = false
) {
  if (time < glyph.startTime) return 0;
  if (reducedMotion) return 1;
  const duration = Math.min(0.18, Math.max(0.045, (glyph.endTime - glyph.startTime) * 0.55));
  return Math.min(1, Math.max(0, (time - glyph.startTime) / duration));
}
