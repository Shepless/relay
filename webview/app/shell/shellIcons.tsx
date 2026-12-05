import type { ReactNode } from 'react';
import type { HostResult } from '../bridge';
import { subStatus } from '../next/SubsDrawer';
import { useClock } from '../ui';
import type { Section } from './shellSections';

export const ICONS: Record<Section | 'home' | 'collapse' | 'search' | 'dots' | 'chev' | 'plus', ReactNode> = {
  home: (
    <>
      <path d="M4 11l8-7 8 7" />
      <path d="M6 10v10h12V10" />
      <path d="M10 20v-6h4v6" />
    </>
  ),
  needs: (
    <>
      <path d="M6 16v-5a6 6 0 0 1 12 0v5l1.5 2h-15z" />
      <path d="M10 21h4" />
    </>
  ),
  slices: (
    <>
      <path d="M4 6a2 2 0 0 1 2-2h12a2 2 0 0 1 2 2v9a2 2 0 0 1-2 2H9l-4 3.5V17H6a2 2 0 0 1-2-2z" />
      <path d="M8 9h8" />
      <path d="M8 12.5h5" />
    </>
  ),
  product: (
    <>
      <rect x="3" y="4" width="18" height="16" rx="2" />
      <path d="M3 8.5h18" />
      <path d="M10 11.5l5 2.75-5 2.75z" />
    </>
  ),
  roadmap: (
    <>
      <path d="M5 4v16" />
      <path d="M5 5h11l-2 3.5 2 3.5H5" />
    </>
  ),
  board: (
    <>
      <rect x="3.5" y="4.5" width="4.5" height="15" rx="1.2" />
      <rect x="9.75" y="4.5" width="4.5" height="10" rx="1.2" />
      <rect x="16" y="4.5" width="4.5" height="13" rx="1.2" />
    </>
  ),
  knowledge: (
    <>
      <path d="M4 5.5A2.5 2.5 0 0 1 6.5 3H12v16H6.5A2.5 2.5 0 0 0 4 21.5z" />
      <path d="M20 5.5A2.5 2.5 0 0 0 17.5 3H12v16h5.5A2.5 2.5 0 0 1 20 21.5z" />
    </>
  ),
  git: (
    <>
      <circle cx="6" cy="5" r="2" />
      <circle cx="6" cy="19" r="2" />
      <circle cx="18" cy="8" r="2" />
      <path d="M6 7v10" />
      <path d="M18 10c0 4-6 3-11.5 7.5" />
    </>
  ),
  projectSettings: (
    <>
      <path d="M4 7h10M18 7h2M4 17h4M12 17h8" />
      <circle cx="16" cy="7" r="2" />
      <circle cx="10" cy="17" r="2" />
    </>
  ),
  agents: (
    <>
      <circle cx="9.5" cy="8.5" r="3" />
      <path d="M3.5 19.5c.8-3 3.2-4.5 6-4.5s5.2 1.5 6 4.5" />
      <circle cx="17" cy="9.5" r="2.2" />
      <path d="M16.5 14.8c2 .4 3.5 1.7 4 3.7" />
    </>
  ),
  efficiency: (
    <>
      <path d="M3 17l6-6 4 4 8-8" />
      <path d="M15 7h6v6" />
    </>
  ),
  usage: (
    <>
      <path d="M4 16a8 8 0 0 1 16 0" />
      <path d="M12 16l4-5" />
      <circle cx="12" cy="16" r="1.2" />
    </>
  ),
  terminal: (
    <>
      <rect x="3" y="4" width="18" height="16" rx="2" />
      <path d="M7 9l3 3-3 3M12 15h5" />
    </>
  ),
  settings: (
    <>
      <circle cx="12" cy="12" r="3" />
      <path d="M12 3.5v2M12 18.5v2M4.9 6l1.7 1M17.4 17l1.7 1M3.5 12h2M18.5 12h2M4.9 18l1.7-1M17.4 7l1.7-1" />
    </>
  ),
  collapse: (
    <>
      <path d="M3 4h18v16H3z" />
      <path d="M9 4v16" />
    </>
  ),
  search: (
    <>
      <circle cx="11" cy="11" r="7" />
      <path d="M20.5 20.5L16 16" />
    </>
  ),
  dots: (
    <>
      <circle cx="5" cy="12" r="1.4" fill="currentColor" stroke="none" />
      <circle cx="12" cy="12" r="1.4" fill="currentColor" stroke="none" />
      <circle cx="19" cy="12" r="1.4" fill="currentColor" stroke="none" />
    </>
  ),
  chev: <path d="M9 6l6 6-6 6" />,
  plus: <path d="M12 5v14M5 12h14" />,
};

export function RailButton({
  icon,
  label,
  current,
  count: given,
  counted,
  onClick,
  extra,
  sectionId,
}: {
  icon: keyof typeof ICONS;
  label: string;
  current?: boolean;
  count?: number;
  /** Subscriptions: its count is how many are at or near a limit, which changes with time alone (a limit starts again). Counted here, against the shared clock, so this button is drawn again when it ticks and the window is not. */
  counted?: HostResult<'host.subs.get'>;
  onClick(): void;
  extra?: string;
  sectionId?: string;
}) {
  const now = useClock();
  const count = counted ? counted.filter((sub) => subStatus(sub, now) === 'needs' || subStatus(sub, now) === 'prob').length : given;
  return (
    <button
      type="button"
      className={`rl-rb${extra ? ` ${extra}` : ''}`}
      data-rail-section={sectionId}
      aria-current={current ? 'page' : undefined}
      onClick={onClick}
      title={count ? `${label}: ${count} action${count === 1 ? '' : 's'} required` : label}
    >
      <svg viewBox="0 0 24 24" aria-hidden="true">
        {ICONS[icon]}
      </svg>
      <span className="rl-rb-l">{label}</span>
      {count ? <span className="rl-n">{count}</span> : null}
    </button>
  );
}
