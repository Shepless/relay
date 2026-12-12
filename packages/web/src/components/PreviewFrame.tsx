import type { PreviewAdapterKind } from '@relay-v3/contract';
import type { ReactNode } from 'react';
import { cn } from '../ui/cn';
import type { IconName } from './relay/Icon';
import { EmptyState } from './relay/Panel';

/** The viewport the product is shown at: Desktop fills the canvas, Tablet and Mobile are the common device widths. */
export const FRAME_MODES = { desktop: { label: 'Desktop', width: null }, tablet: { label: 'Tablet', width: 768 }, mobile: { label: 'Mobile', width: 390 } } as const;
export type FrameMode = keyof typeof FRAME_MODES;

type RunState = 'stopped' | 'starting' | 'running' | 'failed';

/**
 * How each kind of preview is shown, given its URL. Keyed by every adapter kind, so a new kind does not compile until
 * it says how it renders; the web kinds and an external page show the page, a console has no page to frame.
 */
const RENDERERS: Record<PreviewAdapterKind, (url: string) => ReactNode> = {
  'web-compose': (url) => <PageFrame url={url} />,
  'web-process': (url) => <PageFrame url={url} />,
  external: (url) => <PageFrame url={url} />,
  console: () => null,
};

function PageFrame({ url }: { readonly url: string }) {
  return <iframe title="Product preview" src={url} className="size-full border-0 bg-white" sandbox="allow-forms allow-modals allow-popups allow-same-origin allow-scripts" />;
}

interface CanvasNoticeProps {
  /** `status` for what is on its way, `alert` for what went wrong. */
  readonly role: 'status' | 'alert';
  readonly icon: IconName;
  readonly title: string;
  readonly description: string;
  readonly action?: ReactNode;
}

/** What stands in the canvas's place: one page-size `EmptyState`, centred. */
export function CanvasNotice({ role, icon, title, description, action }: CanvasNoticeProps) {
  return (
    <div role={role} className="grid h-full place-items-center">
      <EmptyState size="page" icon={icon} title={title} description={description} {...(action === undefined ? {} : { action })} />
    </div>
  );
}

const STANDBY = {
  stopped: { icon: 'monitor-off', title: 'The preview is stopped', description: 'Start it to see the product here.' },
  starting: { icon: 'loader-circle', title: 'Starting the preview…', description: 'The product shows here once it answers.' },
  running: { icon: 'loader-circle', title: 'Waiting for the preview’s address…', description: 'The product shows here once it has one.' },
  failed: { icon: 'triangle-alert', title: 'The preview failed', description: 'Open Logs to see why, then start it again.' },
} as const satisfies Record<RunState, { readonly icon: IconName; readonly title: string; readonly description: string }>;

interface PreviewFrameProps {
  readonly adapter: PreviewAdapterKind;
  readonly state: RunState;
  readonly url: string | null;
  readonly mode: FrameMode;
  /** Changes when the page shown is a new one (another target, a refresh), so the frame loads it again. */
  readonly frameKey: string;
  /** Why the last control call failed, above the canvas. */
  readonly error: string | null;
}

/** The preview canvas: the running product at the chosen width in one framed panel, or what stands in its place until it runs. */
export function PreviewFrame({ adapter, state, url, mode, frameKey, error }: PreviewFrameProps) {
  const width = FRAME_MODES[mode].width;
  return (
    <div className="flex h-full min-w-0 flex-col">
      {error !== null && <p role="alert" className="small shrink-0 border-b border-border bg-destructive/12 px-4 py-2 text-destructive">{error}</p>}
      <div className="flex min-h-0 min-w-0 flex-1 justify-center p-3 md:p-4">
        {state === 'running' && url !== null ? (
          <div key={frameKey} data-frame={mode} className={cn('h-full w-full overflow-hidden rounded-lg border border-border bg-card')} style={width === null ? undefined : { maxWidth: width }}>
            {RENDERERS[adapter](url)}
          </div>
        ) : (
          <CanvasNotice role="status" {...STANDBY[state]} />
        )}
      </div>
    </div>
  );
}
