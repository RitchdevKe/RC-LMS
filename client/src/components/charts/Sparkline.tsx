import React, { useId } from 'react';

function smoothPath(points: Array<{ x: number; y: number }>): string {
  if (points.length === 0) return '';
  if (points.length === 1) return `M ${points[0].x} ${points[0].y}`;
  let d = `M ${points[0].x.toFixed(1)} ${points[0].y.toFixed(1)}`;
  for (let i = 0; i < points.length - 1; i++) {
    const p0 = points[i];
    const p1 = points[i + 1];
    const cx = ((p0.x + p1.x) / 2).toFixed(1);
    d += ` C ${cx} ${p0.y.toFixed(1)}, ${cx} ${p1.y.toFixed(1)}, ${p1.x.toFixed(1)} ${p1.y.toFixed(1)}`;
  }
  return d;
}

export const Sparkline: React.FC<{
  data: number[];
  color: string;
  backgroundMode?: boolean;
}> = ({ data, color, backgroundMode = false }) => {
  const uid = useId().replace(/:/g, '');
  if (!data || data.length < 2) return null;

  const max = Math.max(...data, 1);
  const min = Math.min(...data, 0);
  const span = Math.max(max - min, 1);
  const w = backgroundMode ? 240 : 88;
  const h = backgroundMode ? 76 : 28;
  const padTop = backgroundMode ? 12 : 3;
  const padBottom = backgroundMode ? 4 : 3;
  const usableH = h - padTop - padBottom;

  const coords = data.map((v, i) => ({
    x: (i / (data.length - 1)) * w,
    y: padTop + usableH - ((v - min) / span) * usableH,
  }));

  const lineD = smoothPath(coords);
  const areaD = `${lineD} L ${w} ${h} L 0 ${h} Z`;
  const last = coords[coords.length - 1];

  if (!backgroundMode) {
    return (
      <svg width={w} height={h} viewBox={`0 0 ${w} ${h}`} className="overflow-visible">
        <path d={lineD} fill="none" stroke={color} strokeWidth="2.2" strokeLinecap="round" />
      </svg>
    );
  }

  return (
    <svg
      viewBox={`0 0 ${w} ${h}`}
      preserveAspectRatio="none"
      className="h-full w-full"
      aria-hidden="true"
    >
      <defs>
        <linearGradient id={`bgGrad_${uid}`} x1="0%" y1="0%" x2="0%" y2="100%">
          <stop offset="0%" stopColor={color} stopOpacity="0.22" />
          <stop offset="65%" stopColor={color} stopOpacity="0.08" />
          <stop offset="100%" stopColor={color} stopOpacity="0.01" />
        </linearGradient>
      </defs>
      <path d={areaD} fill={`url(#bgGrad_${uid})`} />
      <path
        d={lineD}
        fill="none"
        stroke={color}
        strokeWidth="2.2"
        strokeOpacity="0.48"
        strokeLinecap="round"
      />
      <circle cx={last.x} cy={last.y} r="3.2" fill={color} fillOpacity="0.65" />
    </svg>
  );
};
