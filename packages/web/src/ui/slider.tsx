import type { ComponentProps } from 'react';
import { cn } from './cn';

type SliderProps = Omit<ComponentProps<'input'>, 'type' | 'value' | 'onChange'> & {
  readonly value: number;
  readonly onValueChange: (value: number) => void;
};

/**
 * shadcn/ui's Slider without a new dependency: a native range input (arrow keys, Home/End and ARIA come with it),
 * its filled track and thumb in the theme highlight (`primary`). `onValueChange` follows the drag; commit with
 * `onPointerUp`, `onKeyUp` or `onBlur`.
 */
export function Slider({ value, onValueChange, min = 0, max = 100, className, style, ...props }: SliderProps) {
  const span = Number(max) - Number(min);
  // a paired field may hold a value outside the range while it is typed in: the track stays within 0–100%
  const filled = span > 0 ? Math.min(100, Math.max(0, ((value - Number(min)) / span) * 100)) : 0;
  return (
    <input
      type="range"
      data-slot="slider"
      min={min}
      max={max}
      value={value}
      onChange={(event) => onValueChange(Number(event.currentTarget.value))}
      style={{ ...style, background: `linear-gradient(to right, var(--primary) ${filled}%, var(--secondary) ${filled}%) center / 100% 6px no-repeat` }}
      className={cn(
        'h-5 pointer-coarse:h-11 w-full min-w-0 cursor-pointer appearance-none rounded-full outline-none focus-visible:ring-2 focus-visible:ring-primary/30 disabled:cursor-not-allowed disabled:opacity-50',
        '[&::-webkit-slider-thumb]:size-4 [&::-webkit-slider-thumb]:appearance-none [&::-webkit-slider-thumb]:rounded-full [&::-webkit-slider-thumb]:border [&::-webkit-slider-thumb]:border-primary [&::-webkit-slider-thumb]:bg-foreground [&::-webkit-slider-thumb]:shadow-sm',
        '[&::-moz-range-thumb]:size-4 [&::-moz-range-thumb]:rounded-full [&::-moz-range-thumb]:border [&::-moz-range-thumb]:border-primary [&::-moz-range-thumb]:bg-foreground',
        className,
      )}
      {...props}
    />
  );
}
