import { useEffect, useRef, useState } from 'react';
import { navigate } from '../../layouts/nav';
import type { ToastItem } from '../../transport/ws';
import { cn } from '../../ui/cn';
import { Button, IconButton } from './Button';
import { Icon, type IconName } from './Icon';

const MAX_VISIBLE = 4;
const DEFAULT_DISMISS_MS = 6_000;
const URGENT_DISMISS_MS = 10_000;

const TONE_ICON: Readonly<Record<ToastItem['tone'], { readonly name: IconName; readonly className: string }>> = {
  info: { name: 'circle-alert', className: 'text-info' },
  success: { name: 'circle-check', className: 'text-success' },
  warning: { name: 'triangle-alert', className: 'text-warning' },
  error: { name: 'octagon-x', className: 'text-destructive' },
};

/** Only allow in-app hash routes (`/#/...` or `#/...`) so a toast can never navigate off-origin. */
function hashOf(url: string | undefined): string | null {
  if (!url) return null;
  if (url.startsWith('/#/')) return url.slice(1);
  if (url.startsWith('#/')) return url;
  return null;
}

interface ToastCardProps {
  readonly toast: ToastItem;
  readonly onDismiss: (id: string) => void;
  readonly onNavigate: (hash: string) => void;
}

function ToastCard({ toast, onDismiss, onNavigate }: ToastCardProps) {
  const [paused, setPaused] = useState(false);
  const hoveredRef = useRef(false);
  const focusedRef = useRef(false);
  const remainingRef = useRef(toast.tone === 'warning' || toast.tone === 'error' ? URGENT_DISMISS_MS : DEFAULT_DISMISS_MS);
  const startedAtRef = useRef<number | null>(null);
  const syncPaused = () => setPaused(hoveredRef.current || focusedRef.current);

  useEffect(() => {
    if (paused) return;
    const wait = remainingRef.current;
    if (wait <= 0) {
      onDismiss(toast.id);
      return;
    }
    startedAtRef.current = Date.now();
    const timer = setTimeout(() => {
      remainingRef.current = 0;
      onDismiss(toast.id);
    }, wait);
    return () => {
      clearTimeout(timer);
      if (startedAtRef.current !== null) {
        remainingRef.current = Math.max(0, remainingRef.current - (Date.now() - startedAtRef.current));
        startedAtRef.current = null;
      }
    };
  }, [paused, toast.id, onDismiss]);

  const urgent = toast.tone === 'error' || toast.tone === 'warning';
  const icon = TONE_ICON[toast.tone];
  const href = hashOf(toast.url);
  const content = (
    <>
      <Icon name={icon.name} size={16} className={cn('mt-0.5 shrink-0', icon.className)} />
      <div className="min-w-0 flex-1">
        <p className={cn('text-[13px] leading-[18px] font-medium text-foreground', urgent ? 'break-words' : 'truncate')}>{toast.title}</p>
        {toast.body !== '' && <p className={cn('mt-0.5 text-xs leading-[17px] text-muted-foreground', urgent ? 'break-words' : 'line-clamp-2')}>{toast.body}</p>}
      </div>
    </>
  );

  return (
    <div
      role={toast.tone === 'error' ? 'alert' : 'status'}
      data-toast-id={toast.id}
      data-tone={toast.tone}
      onMouseEnter={() => {
        hoveredRef.current = true;
        syncPaused();
      }}
      onMouseLeave={() => {
        hoveredRef.current = false;
        syncPaused();
      }}
      onFocus={() => {
        focusedRef.current = true;
        syncPaused();
      }}
      onBlur={(event) => {
        if (event.currentTarget.contains(event.relatedTarget)) return;
        focusedRef.current = false;
        syncPaused();
      }}
      className={cn(
        toast.action === undefined && !urgent ? 'hidden md:flex' : 'flex',
        'pointer-events-auto w-full items-start gap-2.5 rounded-md border border-raised-edge bg-composer p-3 shadow-window',
        'motion-safe:animate-in motion-safe:fade-in-0 motion-safe:slide-in-from-bottom-2 motion-safe:duration-150',
      )}
    >
      {href !== null ? (
        <button
          type="button"
          onClick={() => {
            onNavigate(href);
            onDismiss(toast.id);
          }}
          className="flex min-w-0 flex-1 items-start gap-2.5 rounded-sm text-left focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-ring"
        >
          {content}
        </button>
      ) : (
        <div className="flex min-w-0 flex-1 items-start gap-2.5">{content}</div>
      )}
      {toast.action !== undefined && (
        <Button
          variant="outline"
          size="sm"
          className="shrink-0"
          onClick={() => {
            toast.action?.run();
            onDismiss(toast.id);
          }}
        >
          {toast.action.label}
        </Button>
      )}
      <IconButton
        icon="x"
        size="sm"
        label="Dismiss notification"
        onClick={() => onDismiss(toast.id)}
        className="-mt-1 -mr-1 shrink-0 text-muted-foreground hover:text-foreground"
      />
    </div>
  );
}

interface ToastRegionProps {
  readonly toasts: readonly ToastItem[];
  readonly onDismiss: (id: string) => void;
  readonly onNavigate?: (hash: string) => void;
}

/**
 * Raycast Native bottom-right floating notification stack. Phones show action (Undo), warning, and error toasts. Shows up to 4 newest toasts, supports
 * click-to-navigate on in-app hash routes, pauses auto-dismiss while hovered or focused, and respects reduced motion.
 */
export function ToastRegion({ toasts, onDismiss, onNavigate = navigate }: ToastRegionProps) {
  const visible = toasts.slice(-MAX_VISIBLE);
  if (visible.length === 0) return null;
  return (
    <div
      role="region"
      aria-live="polite"
      aria-label="Notifications"
      className="pointer-events-none fixed right-4 bottom-4 z-[60] flex w-80 max-w-[calc(100vw-2rem)] flex-col gap-2"
    >
      {visible.map((toast) => (
        <ToastCard key={toast.id} toast={toast} onDismiss={onDismiss} onNavigate={onNavigate} />
      ))}
    </div>
  );
}
