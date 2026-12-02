/** @jsxImportSource react */
import './exam.css';

import { useReducedMotion } from 'framer-motion';
import {
  useCallback,
  useEffect,
  useId,
  useMemo,
  useRef,
  useState,
  useSyncExternalStore
} from 'react';

import type { VisualizerSharedProps } from '../definition';
import {
  buildExamPages,
  EXAM_PAPER,
  examInkProgress,
  type ExamPage,
  findExamPage
} from './examLayout';
import ExamPaper from './ExamPaper';

function InkPage({
  page,
  currentTime,
  reducedMotion,
  id
}: {
  page: ExamPage;
  currentTime: VisualizerSharedProps['currentTime'];
  reducedMotion: boolean;
  id: string;
}) {
  const group = useRef<SVGGElement>(null);
  useEffect(() => {
    const elements = [...(group.current?.querySelectorAll<SVGGElement>('[data-exam-glyph]') ?? [])];
    const states = elements.map((element) => ({
      element,
      clip: element.querySelector<SVGRectElement>('clipPath rect'),
      progress: -1
    }));
    const draw = () => {
      const time = currentTime.get();
      let written = 0;
      states.forEach((state, index) => {
        const progress = examInkProgress(page.glyphs[index], time, reducedMotion);
        if (progress > 0) written++;
        if (state.progress === progress) return;
        state.progress = progress;
        state.element.style.opacity = progress > 0 ? '1' : '0';
        state.element.dataset.inkWritten = progress > 0 ? 'true' : 'false';
        const size = page.glyphs[index].size;
        state.clip?.setAttribute('height', String(size * 1.5 * progress));
      });
      group.current?.setAttribute('data-written-count', String(written));
    };
    draw();
    return currentTime.on('change', draw);
  }, [page, currentTime, reducedMotion]);
  return (
    <g ref={group} data-exam-ink="" data-written-count="0">
      {page.glyphs.map((glyph) => (
        <g
          key={glyph.index}
          data-exam-glyph={glyph.char}
          data-ink-written="false"
          style={{ opacity: 0 }}
          transform={`translate(${glyph.x} ${glyph.y}) rotate(${glyph.rotation})`}
        >
          <defs>
            <clipPath id={`${id}-ink-${glyph.index}`}>
              <rect
                x={-glyph.size * 0.75}
                y={-glyph.size * 0.75}
                width={glyph.size * 1.5}
                height="0"
              />
            </clipPath>
          </defs>
          <g
            clipPath={`url(#${id}-ink-${glyph.index})`}
            fontSize={glyph.size}
            className="exam-marker-writing"
          >
            <text
              data-exam-pen-trace=""
              fill="none"
              stroke="#29313a"
              strokeWidth=".8"
              opacity=".52"
              transform="translate(1.4 -.8) rotate(.35)"
            >
              {glyph.char}
            </text>
            <text
              data-exam-pen-trace=""
              fill="none"
              stroke="#29313a"
              strokeWidth=".65"
              opacity=".38"
              transform="translate(-.7 .6) rotate(-.3)"
            >
              {glyph.char}
            </text>
            <text data-exam-pen-main="" fill="#242d36" stroke="none" opacity=".93">
              {glyph.char}
            </text>
          </g>
        </g>
      ))}
    </g>
  );
}

export default function VisualizerExam({
  lines,
  currentTime,
  seed = 'exam',
  showText = true,
  staticMode = false,
  currentLineIndex
}: VisualizerSharedProps) {
  const [fontsReady, setFontsReady] = useState(false);
  const id = useId().replace(/[^a-zA-Z0-9_-]/g, '');
  const reducedMotion = useReducedMotion() === true || staticMode;
  useEffect(() => {
    let alive = true;
    void document.fonts
      .load('24px "Exam Pen"', '我的青春')
      .then(() => {
        if (alive) setFontsReady(true);
      })
      .catch(() => {
        if (alive) setFontsReady(false);
      });
    return () => {
      alive = false;
    };
  }, []);
  const pages = useMemo(
    () => buildExamPages(showText ? lines : [], String(seed)),
    [lines, seed, showText]
  );
  const subscribe = useCallback(
    (notify: () => void) => currentTime.on('change', notify),
    [currentTime]
  );
  const snapshot = useCallback(() => findExamPage(pages, currentTime.get()), [pages, currentTime]);
  const pageIndex = useSyncExternalStore(subscribe, snapshot);
  const page = pages[pageIndex];
  return (
    <div
      className="exam-stage"
      data-exam-page={pageIndex}
      data-exam-pages={pages.length}
      data-exam-fonts={fontsReady ? 'ready' : 'loading'}
    >
      <svg
        className="exam-paper"
        viewBox={`0 0 ${EXAM_PAPER.width} ${EXAM_PAPER.height}`}
        aria-hidden="true"
      >
        <ExamPaper id={id} />
        <InkPage
          key={pageIndex}
          page={page}
          currentTime={currentTime}
          reducedMotion={reducedMotion}
          id={id}
        />
        <text x="1720" y="1045" textAnchor="end" className="exam-print" fontSize="14">
          {String(pageIndex + 1).padStart(2, '0')}
        </text>
      </svg>
      <span className="exam-accessible-lyric" aria-live="polite">
        {lines[currentLineIndex]?.fullText ?? ''}
      </span>
    </div>
  );
}
