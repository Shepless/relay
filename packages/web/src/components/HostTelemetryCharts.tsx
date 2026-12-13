/** Rolling samples kept for the CPU line; at the server view's 5 s cadence this is two minutes. */
export const CPU_SAMPLES = 24;

const WIDTH = 120;
const HEIGHT = 36;

/** Appends a reading and keeps only the newest {@link CPU_SAMPLES}. */
export const pushSample = (samples: readonly number[], next: number): readonly number[] => [...samples, next].slice(-CPU_SAMPLES);

/** A live CPU line with a soft area under it; one sample draws a dot, none draws an empty frame. */
export function CpuSparkline({ samples }: { readonly samples: readonly number[] }) {
  const step = samples.length > 1 ? WIDTH / (samples.length - 1) : 0;
  const points = samples.map((percent, index) => [index * step, HEIGHT - (Math.min(100, Math.max(0, percent)) / 100) * HEIGHT] as const);
  const line = points.map(([x, y]) => `${x.toFixed(1)},${y.toFixed(1)}`).join(' ');
  const last = points.at(-1);
  return (
    <svg role="img" aria-label={`CPU usage over the last ${samples.length} readings`} viewBox={`0 0 ${WIDTH} ${HEIGHT}`} className="h-9 w-full overflow-visible" preserveAspectRatio="none">
      <line x1="0" y1={HEIGHT} x2={WIDTH} y2={HEIGHT} stroke="var(--border)" strokeWidth="1" vectorEffect="non-scaling-stroke" />
      {points.length > 1 && <polygon points={`0,${HEIGHT} ${line} ${WIDTH},${HEIGHT}`} fill="var(--series-1)" fillOpacity="0.15" />}
      {points.length > 1 && <polyline points={line} fill="none" stroke="var(--series-1)" strokeWidth="1.5" strokeLinejoin="round" vectorEffect="non-scaling-stroke" />}
      {points.length === 1 && last && <circle cx={WIDTH / 2} cy={last[1]} r="2" fill="var(--series-1)" />}
    </svg>
  );
}

const RADIUS = 15.9155; // circumference 100, so dash lengths are percentages

/** A compact donut of how much is used; the rest is the track. */
export function Donut({ label, used, series = 1 }: { readonly label: string; readonly used: number; readonly series?: 1 | 2 | 3 | 4 | 5 }) {
  const percent = Math.min(100, Math.max(0, used));
  return (
    <svg role="img" aria-label={`${label}: ${Math.round(percent)}% used`} viewBox="0 0 40 40" className="size-12 shrink-0 -rotate-90">
      <circle cx="20" cy="20" r={RADIUS} fill="none" stroke="var(--border)" strokeWidth="5" />
      {percent > 0 && <circle cx="20" cy="20" r={RADIUS} fill="none" stroke={`var(--series-${series})`} strokeWidth="5" strokeDasharray={`${percent} ${100 - percent}`} />}
    </svg>
  );
}
