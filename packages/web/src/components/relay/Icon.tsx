import { cn } from '../../ui/cn';
import { ICONS, ICON_STROKE_WIDTH } from './icons';

export type IconName = keyof typeof ICONS;

/**
 * Each size is also a `size-*` class: the primitives around it (`ui/button.tsx`, `ui/select.tsx`) size every svg that
 * has none to 16 px, which would otherwise win over the `size` attribute.
 */
const SIZE_CLASS = { 12: 'size-3', 14: 'size-3.5', 16: 'size-4', 18: 'size-[18px]', 20: 'size-5' } as const;

interface IconProps {
  readonly name: IconName;
  /** 12 in badges, 14 in buttons and tiles, 16 in rows and navigation, 18 to 20 on touch. */
  readonly size?: keyof typeof SIZE_CLASS;
  readonly className?: string | undefined;
}

/** `loader-circle` always spins (except under reduced motion): a still C-arc reads as a frozen app. */
export function Icon({ name, size = 16, className }: IconProps) {
  const Glyph = ICONS[name];
  return <Glyph size={size} aria-hidden strokeWidth={ICON_STROKE_WIDTH} className={cn('shrink-0', SIZE_CLASS[size], name === 'loader-circle' && 'motion-safe:animate-spin', className)} />;
}

/** Decorative loader. Its surrounding label or busy control conveys progress. */
export function Spinner({ size, className }: Pick<IconProps, 'size' | 'className'>) {
  return <Icon name="loader-circle" size={size ?? 16} className={className} />;
}
