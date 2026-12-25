// What needs attention about the map: a header alert over a mapped view, a plain list before there is one.
import { useState } from 'react';
import { cn } from '../../ui/cn';
import { Popover, PopoverContent, PopoverTrigger } from '../../ui/popover';
import { BELOW_MD, useMediaQuery } from '../../ui/use-media-query';
import { Button, IconButton } from '../relay/Button';
import { Icon, type IconName } from '../relay/Icon';
import { StatusDot } from '../relay/Status';
import { Sheet } from '../relay/Templates';

interface NoticeAction {
  readonly label: string;
  readonly icon?: IconName;
  /** A second way on, drawn without an outline. */
  readonly quiet?: boolean;
  readonly onSelect: () => void;
}

export interface ArchitectureNotice {
  readonly id: string;
  readonly tone: 'error' | 'warning' | 'info';
  /** Names the notice for assistive tech when its title alone would not. */
  readonly label?: string;
  readonly title: string;
  readonly detail?: string;
  readonly actions?: readonly NoticeAction[];
  readonly link?: { readonly label: string; readonly href: string };
}

const TONE: Readonly<Record<ArchitectureNotice['tone'], { readonly icon: IconName; readonly text: string }>> = {
  error: { icon: 'triangle-alert', text: 'text-destructive' },
  warning: { icon: 'refresh-cw', text: 'text-warning' },
  info: { icon: 'check', text: 'text-muted-foreground' },
};

function Notice({ notice, onAct }: { readonly notice: ArchitectureNotice; readonly onAct?: (() => void) | undefined }) {
  const { tone, title, detail, actions, link } = notice;
  return (
    <li className="flex items-start gap-2.5 px-3.5 py-3 text-xs">
      <Icon name={TONE[tone].icon} size={14} className={cn('mt-0.5 shrink-0', TONE[tone].text)} />
      <div role={tone === 'error' ? 'alert' : 'status'} aria-label={notice.label} className="flex min-w-0 flex-1 flex-col items-start gap-1 wrap-anywhere">
        <span className="text-[13px] font-medium text-foreground">{title}</span>
        {detail && <span className="text-muted-foreground">{detail}</span>}
        {link && <a className="text-foreground underline underline-offset-4" href={link.href} onClick={onAct}>{link.label}</a>}
        {actions && (
          <div className="mt-1 flex flex-wrap items-center gap-2">
            {actions.map((action) => (
              <Button
                key={action.label} size="sm" variant={action.quiet ? 'ghost' : 'outline'} {...(action.icon && { icon: action.icon })}
                onClick={() => { onAct?.(); action.onSelect(); }}
              >
                {action.label}
              </Button>
            ))}
          </div>
        )}
      </div>
    </li>
  );
}

export function NoticeList({ notices, onAct, className }: { readonly notices: readonly ArchitectureNotice[]; readonly onAct?: () => void; readonly className?: string }) {
  return (
    <ul className={cn('m-0 flex shrink-0 list-none flex-col divide-y divide-hairline p-0', className)}>
      {notices.map((notice) => <Notice key={notice.id} notice={notice} onAct={onAct} />)}
    </ul>
  );
}

const TITLE = 'Architecture notices';

function NoticesDisclosure({ notices }: { readonly notices: readonly ArchitectureNotice[] }) {
  const phone = useMediaQuery(BELOW_MD);
  const [open, setOpen] = useState(false);
  const close = () => setOpen(false);
  const tone = notices.some((notice) => notice.tone === 'error') ? 'failed' : 'needs_user';
  const button = { icon: 'triangle-alert', label: TITLE, 'aria-haspopup': 'dialog', 'aria-expanded': open } as const;
  const dot = <StatusDot tone={tone} className="pointer-events-none absolute top-1 right-1" />;
  const list = <NoticeList notices={notices} onAct={close} />;
  if (phone) {
    return (
      <>
        <span className="relative inline-flex">
          <IconButton {...button} onClick={() => setOpen(true)} />
          {dot}
        </span>
        <Sheet open={open} onOpenChange={setOpen} kind="picker" side="bottom" title={TITLE}>{list}</Sheet>
      </>
    );
  }
  return (
    <Popover open={open} onOpenChange={setOpen}>
      <span className="relative inline-flex">
        <PopoverTrigger asChild><IconButton {...button} /></PopoverTrigger>
        {dot}
      </span>
      <PopoverContent align="end" aria-label={TITLE} className="max-h-[var(--radix-popover-content-available-height)] w-80 overflow-y-auto p-0">{list}</PopoverContent>
    </Popover>
  );
}

/** The header's alert button; nothing without notices, so the next one never finds it already open. */
export function ArchitectureNoticesButton({ notices }: { readonly notices: readonly ArchitectureNotice[] }) {
  return notices.length === 0 ? null : <NoticesDisclosure notices={notices} />;
}
