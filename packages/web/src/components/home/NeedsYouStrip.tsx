import { projectHref } from '../../layouts/nav';
import type { ViewValue } from '../../transport/ws';
import { Icon } from '../relay/Icon';

type Project = ViewValue<'projects'>['projects'][number];

const plural = (count: number, one: string, many: string): string => `${count} ${count === 1 ? one : many}`;

/** Where the owner is wanted, one row per project and reason; absent when nothing is. */
export function NeedsYouStrip({ projects }: { readonly projects: readonly Project[] }) {
  const rows = projects.flatMap(({ projectId, summary }) => {
    const title = summary.title || projectId;
    return [
      ...(summary.needs > 0 ? [{ key: `${projectId}/lead`, title, text: `Lead is waiting on ${plural(summary.needs, 'decision', 'decisions')}`, go: 'Open Lead', href: projectHref(projectId, 'lead') }] : []),
      ...(summary.releaseReady > 0 ? [{ key: `${projectId}/releases`, title, text: `${plural(summary.releaseReady, 'release is', 'releases are')} ready`, go: 'Releases', href: projectHref(projectId, 'releases') }] : []),
    ];
  });
  if (rows.length === 0) return null;
  return (
    <section aria-label="Needs you" className="flex flex-col gap-1 rounded-lg border border-warning/25 bg-warning/10 px-1 pt-2.5 pb-1 md:flex-row md:items-center md:gap-4 md:py-1.5 md:pr-2 md:pl-4">
      <h2 className="m-0 flex shrink-0 items-center gap-2 px-3 text-[13px] font-semibold whitespace-nowrap text-warning tabular-nums md:px-0">
        <Icon name="triangle-alert" />
        Needs you · {rows.length}
      </h2>
      <ul aria-label="Needs you" className="grid min-w-0 flex-1 gap-1 md:grid-cols-2 md:gap-x-2">
        {rows.map((row) => (
          <li key={row.key} className="min-w-0">
            <a href={row.href} className="touch-row flex min-h-9 min-w-0 items-center gap-2.5 rounded-md px-3 py-1.5 text-[13px] leading-[18px] hover:bg-warning/10 focus-visible:outline-2 focus-visible:-outline-offset-2 focus-visible:outline-primary md:px-2.5">
              <span className="flex min-w-0 flex-col md:flex-row md:items-baseline md:gap-1.5">
                <b className="truncate font-semibold">{row.title}</b>
                <span className="truncate text-muted-foreground tabular-nums">{row.text}</span>
              </span>
              <span className="ml-auto inline-flex shrink-0 items-center gap-1 font-medium whitespace-nowrap">
                {row.go}
                <Icon name="arrow-right" size={14} />
              </span>
            </a>
          </li>
        ))}
      </ul>
    </section>
  );
}
