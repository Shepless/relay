import type { ReactNode } from 'react';

const docker = <path d="M1 8h11q1-3 3-2l-1 2h2q-3 6-9 6T1 8M2 5h2v2H2zm3 0h2v2H5zm3 0h2v2H8zM5 2h2v2H5z" />;
const picture = <path fillRule="evenodd" d="M1 2h14v12H1zm1 1v9l4-5 3 3 2-2 3 4V3zM9 5a1.2 1.2 0 1 0 2.4 0A1.2 1.2 0 1 0 9 5" />;
const atom = <g><circle cx="8" cy="8" r="1.5" />{[0, 60, 120].map(angle =>
  <ellipse key={angle} cx="8" cy="8" rx="7.5" ry="3" fill="none" stroke="currentColor" transform={`rotate(${angle} 8 8)`} />)}</g>;
const lock = <path fillRule="evenodd" d="M3 7h1V5a4 4 0 0 1 8 0v2h1v8H3zm3 0h4V5a2 2 0 0 0-4 0zm1 3v3h2v-3z" />;
type Mark = readonly [string, ReactNode];
const files = new Map<string, Mark>([
  ['ts', ['text-info', 'TS']], ['tsx', ['text-series-4', atom]], ['jsx', ['text-warning', atom]],
  ['js', ['text-warning', 'JS']], ['mjs', ['text-warning', 'MJ']], ['json', ['text-warning', '{}']],
  ['css', ['text-series-2', '#']], ['html', ['text-del', '<>']], ['md', ['text-info', 'M↓']],
  ['rs', ['text-series-3', <><circle cx="8" cy="8" r="6" stroke="currentColor" strokeWidth="3" strokeDasharray="2 1" fill="none" /><text x="8" y="11">R</text></>]],
  ['py', ['text-info', 'Py']], ['sql', ['text-warning', <path d="M2 4a6 2.6 0 1 0 12 0A6 2.6 0 1 0 2 4m0 2q6 4 12 0v3q-6 4-12 0zm0 5q6 4 12 0v2q-6 4-12 0z" />]],
  ['dockerfile', ['text-info', docker]], ['yaml', ['text-del', 'Y']], ['toml', ['text-warning', 'T']],
  ['sh', ['text-add', '>_']], ['lock', ['text-warning', lock]], ['svg', ['text-series-3', picture]], ['image', ['text-series-2', picture]],
]);

function kind(name: string) {
  const ext = name.slice(name.lastIndexOf('.') + 1);
  // Image extensions win over filename rules: isImageFile routes these to the viewer, so `lock.png` must stay an image.
  if (ext === 'svg') return 'svg';
  if (/^(png|jpe?g|gif|webp|avif|bmp|ico)$/.test(ext)) return 'image';
  if (/^dockerfile(?:\.|$)/.test(name)) return 'dockerfile';
  if (/(?:^|[-.])lock(?:\.|$)/.test(name)) return 'lock';
  return ext === 'yml' ? 'yaml' : ext;
}

export function isImageFile(name: string) {
  const fileKind = kind(name.toLowerCase());
  return fileKind === 'image' || fileKind === 'svg';
}

const folders = new Map<string, Mark>([
  ['src', ['text-add', '<>']], ['tests', ['text-del', '✓']], ['docker', ['text-info', docker]],
  ['packages', ['text-warning', '◆']], ['components', ['text-series-4', atom]], ['styles', ['text-series-2', '#']],
]);

export function FileIcon({ name, expanded }: { name: string; expanded?: boolean }) {
  const folder = expanded !== undefined;
  const key = name.toLowerCase();
  const [color, symbol] = (folder ? folders.get(key) : files.get(kind(key))) ??
    (folder ? ['text-series-3', null] : ['text-muted-foreground', <path d="M3 1h6v5h4v9H3zm7 0 4 4h-4z" />]);
  return (
    <svg aria-hidden="true" viewBox="0 0 16 16" fill="currentColor" textAnchor="middle" fontSize="10" fontWeight="800" className={`size-4 ${color}`}>
      {folder && <g opacity={symbol ? 0.55 : 1}>
        <path d="M2 5h6l1-2h6v10H2z" />
        {expanded && <path stroke="var(--background)" d="M0 6h12l3 8H3z" />}
      </g>}
      <g transform={folder ? 'translate(5 5) scale(.75)' : undefined}>
        {typeof symbol === 'string' ? <text x="8" y="12">{symbol}</text> : symbol}
      </g>
    </svg>
  );
}
