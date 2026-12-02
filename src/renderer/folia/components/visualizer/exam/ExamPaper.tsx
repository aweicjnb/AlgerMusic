/** @jsxImportSource react */
import { memo } from 'react';

import classroom from './art/classroom.png';
import foldedNote from './art/folded-note.png';
import schoolbag from './art/schoolbag.png';
import { EXAM_PAPER, layoutExamEssay } from './examLayout';

const { width, height, columns, cell, rowStep, gridTop, gridRows } = EXAM_PAPER;
const panels = [49, 621, 1193];
const panelWidth = 558;
const gridInset = 23;
const gridWidth = columns * cell;
const warning = '请在各题目的答题区域内作答，超出黑色边框的答案无效';
const timetable = '语数数物化生英英';

const gridPath = Array.from({ length: gridRows }, (_, row) => {
  const y = gridTop + row * rowStep;
  const border = `M${gridInset} ${y}h${gridWidth}v${cell}h-${gridWidth}z`;
  const dividers = Array.from(
    { length: columns - 1 },
    (_, col) => `M${gridInset + (col + 1) * cell} ${y}v${cell}`
  );
  return border + dividers.join('');
}).join('');

const essay = layoutExamEssay();
const notes = [
  { text: '放学等我。', x: 1300, y: 177, size: 29, angle: -5 },
  { text: '笔先借你，明天还我。', x: 1352, y: 338, size: 26, angle: 5 },
  { text: '后面那题，我也没写完。', x: 680, y: 421, size: 26, angle: -5 },
  { text: '把这首歌，写进青春里。', x: 1368, y: 714, size: 27, angle: 4 },
  { text: '好记性不如烂笔头', x: 1272, y: 582, size: 26, angle: 6 },
  { text: '乾坤未定，你我皆是黑马！', x: 751, y: 775, size: 31, angle: -5 },
  { text: '高考加油', x: 1100, y: 853, size: 50, angle: -10 }
] as const;

// The desk and board share a transparent sheet. Each nested SVG crops its own part.
const classroomImage = { src: classroom, width: 2172, height: 724 };
const drawings = [
  {
    name: 'desk',
    image: classroomImage,
    x: 84,
    y: 788,
    w: 288,
    h: 203,
    angle: -6,
    crop: '682.01 162.90 677.66 556.76'
  },
  {
    name: 'schoolbag',
    image: { src: schoolbag, width: 1254, height: 1254 },
    x: 667,
    y: 791,
    w: 218,
    h: 174,
    angle: -7,
    crop: '216.94 111.61 805.07 1016.99'
  },
  {
    name: 'blackboard',
    image: classroomImage,
    x: 1344,
    y: 780,
    w: 386,
    h: 211,
    angle: 3,
    crop: '1453.07 168.69 655.94 412.68'
  },
  {
    name: 'folded-note',
    image: { src: foldedNote, width: 1774, height: 887 },
    x: 1501,
    y: 93,
    w: 162,
    h: 118,
    angle: -10,
    crop: '486.08 205.78 789.43 486.08'
  }
] as const;

export default memo(function ExamPaper({ id }: { id: string }) {
  return (
    <g data-exam-background="">
      <defs>
        <linearGradient id={`${id}-paper`} x2="1" y2=".72">
          <stop stopColor="#fffefa" />
          <stop offset=".57" stopColor="#fcfaf4" />
          <stop offset="1" stopColor="#f4f1e8" />
        </linearGradient>
        <linearGradient id={`${id}-outer`} x2="0" y2="1">
          <stop stopColor="#d8d6cf" />
          <stop offset="1" stopColor="#c7c5bc" />
        </linearGradient>
        <pattern id={`${id}-fiber`} width="83" height="71" patternUnits="userSpaceOnUse">
          <path
            d="M6 7h1m21 15h.7m32 5h1.8M14 67h.8m59-16h.7m-32 9h1"
            stroke="#8e7f68"
            strokeWidth=".55"
            opacity=".18"
          />
        </pattern>
      </defs>
      <rect width={width} height={height} fill={`url(#${id}-outer)`} />
      <rect x="29" y="28" width="1742" height="1033" rx="3" fill="#4c4435" opacity=".10" />
      <rect x="26" y="23" width="1748" height="1034" rx="3" fill={`url(#${id}-paper)`} />
      <rect x="26" y="23" width="1748" height="1034" rx="3" fill={`url(#${id}-fiber)`} />
      {panels.map((x, index) => (
        <g key={x} className="exam-print" transform={`translate(${x} 0)`}>
          <rect
            y="52"
            width={panelWidth}
            height="972"
            rx="22"
            fill="none"
            stroke="#9d9086"
            strokeWidth="1.3"
          />
          <rect
            x="7"
            y="78"
            width={panelWidth - 14}
            height="924"
            fill="none"
            stroke="#555650"
            strokeWidth="1.4"
          />
          {[70, 1017].map((y) => (
            <text
              key={y}
              x={panelWidth / 2}
              y={y}
              style={{ fill: '#a65f58' }}
              fontSize="12"
              textAnchor="middle"
            >
              {warning}
            </text>
          ))}
          <path
            d={gridPath}
            fill="none"
            stroke={index === 0 ? '#858479' : '#a39f90'}
            strokeWidth=".9"
          />
          {[5, 11, 17].map((row, count) => (
            <text
              key={row}
              x={gridInset + gridWidth}
              y={gridTop + row * rowStep + 40}
              fontSize="10"
              textAnchor="end"
              style={{ fill: '#a76c61' }}
            >
              {index * 400 + (count + 1) * 100}字
            </text>
          ))}
        </g>
      ))}
      {[41, 614, 1186, 1735].map((x) => (
        <g key={x} fill="#292a25">
          <rect x={x} y="34" width="22" height="7" />
          <rect x={x} y="1038" width="22" height="7" />
        </g>
      ))}
      <text
        className="exam-small-writing"
        x="81"
        y="148"
        fontSize="82"
        style={{ fill: '#be4639' }}
        transform="rotate(-11 81 148)"
        data-exam-score=""
      >
        0
      </text>
      <text className="exam-print" x="132" y="114" fontSize="17">
        23. 写作（60分）
      </text>
      <g className="exam-small-writing" textAnchor="middle">
        {Array.from('我的青春', (char, col) => (
          <text key={col} x={panels[0] + gridInset + (6.5 + col) * cell} y="183" fontSize="30">
            {char}
          </text>
        ))}
        <g data-exam-essay="" fontSize="27">
          {essay.map(({ char, row, col }) => {
            const seed = row * 17 + col;
            const x = panels[0] + gridInset + (col + 0.5) * cell;
            const y = gridTop + row * rowStep + 25 + (((seed * 17) % 7) - 3) * 0.34;
            return (
              <text
                key={`${row}-${col}`}
                x={x}
                y={y}
                transform={`rotate(${((seed * 11) % 9) - 4} ${x} ${y})`}
              >
                {char}
              </text>
            );
          })}
        </g>
      </g>
      <g opacity=".96">
        {drawings.map(({ name, image, x, y, w, h, angle, crop }) => (
          <g key={name} transform={`rotate(${angle} ${x + w / 2} ${y + h / 2})`}>
            <svg x={x} y={y} width={w} height={h} viewBox={crop} data-exam-drawing={name}>
              <image href={image.src} width={image.width} height={image.height} />
            </svg>
          </g>
        ))}
      </g>
      <g
        className="exam-small-writing"
        data-exam-timetable=""
        textAnchor="middle"
        fontSize="16"
        style={{ fill: '#292825' }}
      >
        {Array.from(timetable, (subject, index) => (
          <text
            key={index}
            x={1663 - index * 0.5 + (((index * 3) % 5) - 2) * 0.55}
            y={830 + index * 17.4}
          >
            {subject}
          </text>
        ))}
      </g>
      <g className="exam-small-writing" data-exam-notes="">
        {notes.map(({ text, x, y, size, angle }) => (
          <text
            key={text}
            data-exam-note=""
            x={x}
            y={y}
            fontSize={size}
            transform={`rotate(${angle} ${x} ${y})`}
          >
            {text}
          </text>
        ))}
        <g data-exam-note="" transform="translate(1186 457) rotate(9)" textAnchor="middle">
          {Array.from('这次我也考砸了', (char, index) => (
            <text key={index} x={((index * 5) % 7) - 3} y={index * 23} fontSize="27">
              {char}
            </text>
          ))}
        </g>
      </g>
      <g fill="none" stroke="#31465c" strokeLinecap="round" strokeLinejoin="round">
        <path
          d="M4 9q47 5 127 1m-99 4q33 1 70 -2"
          transform="translate(1300 177) rotate(-5)"
          strokeWidth="1.35"
          opacity=".66"
        />
        <path
          d="M10 10q105 3 239-4"
          transform="translate(751 775) rotate(-5)"
          strokeWidth="1.35"
          opacity=".66"
        />
        <path d="M1467 173q22 -1 38 -15m-11 3 12-4-4 11" strokeWidth="1.35" opacity=".67" />
        <path
          d="M0 6c8-7 17-10 22-5 4 4-2 11-8 8-8-5 6-12 16-10 9 2 3 13-3 10-6-3 7-12 17-8 5 2 2 7-3 7 6 1 17-1 27-7"
          transform="translate(961 616) rotate(-11)"
          strokeWidth="1.3"
          opacity=".47"
        />
        <path d="M1109 864q66-18 192-39m-157 34q51-15 138-23" strokeWidth="2" opacity=".76" />
        <path
          d="M1087 827l-9-12m4 19-12-3m223-19 10-10m-4 19 14-3"
          strokeWidth="1.7"
          opacity=".71"
        />
      </g>
    </g>
  );
});
