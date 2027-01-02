import { Fragment } from 'react';
import { SETTINGS_NAV, type SettingsSection } from '../layouts/nav';
import { NAV_ICON } from '../layouts/nav-labels';
import { cn } from '../ui/cn';
import { Tooltip, TooltipContent, TooltipTrigger } from '../ui/tooltip';
import { Icon } from './relay/Icon';

interface SettingsDockProps {
  readonly activeSection: SettingsSection | null;
  readonly touch: boolean;
  readonly offline: boolean;
  readonly onPick: (id: SettingsSection) => void;
}

const DOCK_SHORT_LABEL: Readonly<Record<SettingsSection, string>> = {
  general: 'General',
  subscriptions: 'Accounts',
  workers: 'Workers',
  workflows: 'Workflows',
  server: 'Server',
};

const dockLabel = (name: string, offline: boolean): string =>
  offline ? `${name}, unavailable while offline` : name;

/** One icon per System settings area, in `SETTINGS_NAV`'s order. Touch screens show short labels with no tooltips. */
export function SettingsDock({ activeSection, touch, offline, onPick }: SettingsDockProps) {
  return (
    <div role="toolbar" aria-label="System settings" className={touch ? 'grid grid-cols-5 gap-0.5' : 'flex gap-0.5'}>
      {SETTINGS_NAV.map((item) => {
        const active = activeSection === item.id;
        const button = (
          <button
            type="button"
            aria-haspopup="dialog"
            aria-expanded={active}
            aria-label={dockLabel(item.label, offline)}
            data-settings-section={item.id}
            disabled={offline}
            onClick={() => onPick(item.id)}
            className={cn(
              'relative cursor-pointer text-muted-foreground transition-colors duration-100 hover:bg-hairline hover:text-foreground focus-visible:outline-2 focus-visible:-outline-offset-2 focus-visible:outline-primary disabled:cursor-not-allowed disabled:opacity-50 disabled:hover:bg-transparent disabled:hover:text-muted-foreground',
              touch ? 'flex min-w-0 flex-col items-center justify-center gap-0.5 rounded-md px-0.5 py-1.5 touch-target' : 'grid h-8 min-w-0 flex-1 place-items-center rounded-full touch-target',
              active && (touch ? 'bg-sidebar-accent text-foreground' : 'bg-secondary text-foreground shadow-pill ring-1 ring-inset ring-raised-edge hover:bg-secondary'),
            )}
          >
            <Icon name={NAV_ICON[item.id]} size={18} />
            {touch && <span className="max-w-full truncate text-[10px] leading-3 font-medium">{DOCK_SHORT_LABEL[item.id]}</span>}
          </button>
        );
        return touch ? (
          <Fragment key={item.id}>{button}</Fragment>
        ) : (
          <Tooltip key={item.id}>
            <TooltipTrigger asChild>{button}</TooltipTrigger>
            <TooltipContent side="top">{item.label}</TooltipContent>
          </Tooltip>
        );
      })}
    </div>
  );
}
