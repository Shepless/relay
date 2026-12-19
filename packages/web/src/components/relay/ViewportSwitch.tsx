import { Icon, type IconName } from './Icon';
import { SegmentedControl } from './SegmentedControl';

/** How wide a framed page is shown, in px: desktop fills the canvas (null), tablet and mobile are the common device widths. */
export const VIEWPORT_WIDTHS = { desktop: null, tablet: 768, mobile: 390 } as const;
export type ViewportMode = keyof typeof VIEWPORT_WIDTHS;

const MODES = Object.keys(VIEWPORT_WIDTHS) as ViewportMode[];
const ICONS: Record<ViewportMode, IconName> = { desktop: 'monitor', tablet: 'tablet', mobile: 'smartphone' };
const LABELS: Record<ViewportMode, string> = { desktop: 'Desktop', tablet: 'Tablet', mobile: 'Mobile' };

interface ViewportSwitchProps {
  readonly value: ViewportMode;
  readonly onValueChange: (mode: ViewportMode) => void;
  readonly size?: 'slim' | 'sm' | 'md' | 'touch';
}

/** The one Desktop | Tablet | Mobile control every framed page shares; each mode is an icon with its name for screen readers. */
export function ViewportSwitch({ value, onValueChange, size = 'sm' }: ViewportSwitchProps) {
  return (
    <SegmentedControl
      size={size}
      aria-label="Width"
      value={value}
      items={MODES.map((mode) => ({ value: mode, label: <><Icon name={ICONS[mode]} size={14} /><span className="sr-only">{LABELS[mode]}</span></> }))}
      onValueChange={(next) => {
        const chosen = MODES.find((mode) => mode === next);
        if (chosen !== undefined) onValueChange(chosen);
      }}
    />
  );
}
