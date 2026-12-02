import assert from 'node:assert/strict';
import { existsSync } from 'node:fs';
import { registerHooks } from 'node:module';
import test from 'node:test';
import { fileURLToPath } from 'node:url';

registerHooks({
  resolve(specifier, context, next) {
    if (specifier.startsWith('.') && context.parentURL) {
      const candidate = new URL(`${specifier}.ts`, context.parentURL);
      if (existsSync(fileURLToPath(candidate))) return next(candidate.href, context);
    }
    return next(specifier, context);
  }
});
const { buildExamPages, EXAM_PAPER, examInkProgress, findExamPage, layoutExamEssay, EXAM_ESSAY } =
  await import('../src/renderer/folia/components/visualizer/exam/examLayout.ts');
const { buildFoliaLines } = await import('../src/renderer/folia/adapter.ts');
const line = (text, startTime = 1) => ({
  fullText: text,
  startTime,
  endTime: startTime + 4,
  words: [{ text, startTime, endTime: startTime + 4 }]
});

test('the approved essay fits the left grid without losing text or overlapping the desk', () => {
  const essay = layoutExamEssay();
  const text = EXAM_ESSAY.join('');
  assert.equal(essay.map((item) => item.char).join(''), text);
  assert.ok(essay.every((item) => item.col >= 0 && item.col < EXAM_PAPER.columns && item.row > 0));
  assert.ok(
    essay.every(({ row }) => EXAM_PAPER.gridTop + row * EXAM_PAPER.rowStep + EXAM_PAPER.cell < 788)
  );
  assert.equal(new Set(essay.map(({ row, col }) => `${row}/${col}`)).size, essay.length);
});

test('three lyric rows fit above the schoolbag and blackboard', () => {
  const pages = buildExamPages(
    ['晚风翻过那页纸', '我们走了很远', '才走出那个夏天', '还记得那条小路'].map((text, i) =>
      line(text, i * 5 + 2)
    ),
    'school'
  );
  assert.equal(pages.length, 2);
  assert.equal(
    pages[0].glyphs.map(({ char }) => char).join(''),
    '晚风翻过那页纸我们走了很远才走出那个夏天'
  );
  assert.equal(pages[1].startTime, 17);
  assert.ok(pages[0].glyphs.every(({ x, y, size }) => x - size / 2 >= 621 && y + size / 2 < 780));
});

test('long lyrics, English, combining marks and emoji survive wrapping and page breaks', () => {
  const text = '青春里的夏天'.repeat(25) + ' hello café e\u0301 👨‍👩‍👧‍👦，再见。';
  const pages = buildExamPages([line(text)], 'song');
  assert.ok(pages.length > 1);
  assert.equal(
    pages
      .flatMap((page) => page.glyphs)
      .map((glyph) => glyph.char)
      .join(''),
    text
  );
  assert.equal(
    pages.flatMap((page) => page.glyphs).filter((glyph) => glyph.char === '👨‍👩‍👧‍👦').length,
    1
  );
  for (const page of pages)
    for (const glyph of page.glyphs) {
      assert.ok(glyph.x > 0 && glyph.x < 1800);
      assert.ok(glyph.y > 0 && glyph.y < EXAM_PAPER.height - 100);
    }
});

test('page and handwriting positions are deterministic when seeking backwards or rerendering', () => {
  const lines = Array.from({ length: 16 }, (_, i) => line('写给那年的我们', i * 5 + 2));
  const pages = buildExamPages(lines, 'song-42');
  assert.deepEqual(pages, buildExamPages(lines, 'song-42'));
  assert.equal(findExamPage(pages, 0), 0);
  assert.ok(findExamPage(pages, 72) > 0);
  assert.equal(findExamPage(pages, 0), 0);
  for (const page of pages.slice(1)) {
    assert.equal(findExamPage(pages, page.startTime), page.index);
    assert.equal(findExamPage(pages, page.startTime - 0.001), page.index - 1);
  }
});

test('ink only appears after the real character boundary and rewinding erases future ink', () => {
  const pages = buildExamPages(
    [
      {
        fullText: '青春',
        startTime: 3,
        endTime: 6,
        words: [
          { text: '青', startTime: 3, endTime: 3.7 },
          { text: '春', startTime: 5, endTime: 6 }
        ]
      }
    ],
    'timed'
  );
  const [first, second] = pages[0].glyphs;
  assert.equal(examInkProgress(first, 2.99), 0);
  assert.equal(examInkProgress(first, 4), 1);
  assert.equal(examInkProgress(second, 4.99), 0);
  assert.ok(examInkProgress(second, 5.09) > 0 && examInkProgress(second, 5.09) < 1);
  assert.equal(examInkProgress(second, 6), 1);
  assert.equal(examInkProgress(second, 4.99), 0);
  assert.equal(examInkProgress(first, 3, true), 1);
});

test('untimed LRC uses the existing estimation and empty lyrics leave a blank writing area', () => {
  const lines = buildFoliaLines([{ text: '我们还有明天', startTime: 2000, duration: 6000 }], [2]);
  assert.equal(lines[0].estimatedWordTiming, true);
  const page = buildExamPages(lines, 'lrc')[0];
  assert.ok(page.glyphs[1].startTime > page.glyphs[0].startTime);
  assert.equal(buildExamPages([], 'empty')[0].glyphs.length, 0);
});
