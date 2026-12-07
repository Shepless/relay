import type { PreviewAdapterKind } from '@relay-v3/contract';
import { Loader2, MonitorOff, TriangleAlert } from 'lucide-react';
import type { ReactNode } from 'react';
import { cn } from '../ui/cn';

/** The viewport the product is shown at: Desktop fills the canvas, Tablet and Mobile are the common device widths. */
export const FRAME_MODES = { desktop: { label: 'Desktop', width: null }, tablet: { label: 'Tablet', width: 768 }, mobile: { label: 'Mobile', width: 390 } } as const;
export type FrameMode = keyof typeof FRAME_MODES;

type RunState = 'stopped' | 'starting' | 'running' | 'failed';

/**
 * How each kind of preview is shown, given its URL. Keyed by every adapter kind, so a new kind does not compile until
 * it says how it renders; both web kinds show the page.
 */
const RENDERERS: Record<PreviewAdapterKind, (url: string) => ReactNode> = {
  'web-compose': (url) => <PageFrame url={url} />,
  'web-process': (url) => <PageFrame url={url} />,
};

function PageFrame({ url }: { readonly url: string }) {
  return <iframe title="Product preview" src={url} className="size-full border-0 bg-white" sandbox="allow-forms allow-modals allow-popups allow-same-origin allow-scripts" />;
}

interface PreviewFrameProps {
  readonly adapter: PreviewAdapterKind;
  readonly state: RunState;
  readonly url: string | null;
  readonly mode: FrameMode;
  /** Changes when the page shown is a new one (another target, a refresh), so the frame loads it again. */
  readonly frameKey: string;
}

/** The preview canvas, edge to edge: the running product at the chosen width, or what stands in its place until it runs. */
export function PreviewFrame({ adapter, state, url, mode, frameKey }: PreviewFrameProps) {
  const width = FRAME_MODES[mode].width;
  return (
    <div className="flex min-h-0 min-w-0 flex-1 justify-center overflow-hidden bg-muted/30">
      {state === 'running' && url !== null ? (
        <div key={frameKey} data-frame={mode} className={cn('h-full w-full', width !== null && 'border-x shadow-sm')} style={width === null ? undefined : { maxWidth: width }}>
          {RENDERERS[adapter](url)}
        </div>
      ) : (
        <Standby state={state} />
      )}
    </div>
  );
}

const STANDBY = {
  stopped: { icon: MonitorOff, title: 'The preview is stopped', detail: 'Start it to see the product here.' },
  starting: { icon: Loader2, title: 'Starting the preview…', detail: 'The product shows here once it answers.' },
  running: { icon: Loader2, title: 'Waiting for the preview’s address…', detail: 'The product shows here once it has one.' },
  failed: { icon: TriangleAlert, title: 'The preview failed', detail: 'Open Logs to see why, then start it again.' },
} as const satisfies Record<RunState, unknown>;

function Standby({ state }: { readonly state: RunState }) {
  const { icon: Icon, title, detail } = STANDBY[state];
  return (
    <div role="status" className="flex flex-col items-center justify-center gap-2 p-6 text-center">
      <Icon className={cn('size-8 text-muted-foreground', Icon === Loader2 && 'animate-spin', state === 'failed' && 'text-destructive')} />
      <p className="font-medium">{title}</p>
      <p className="text-sm text-muted-foreground">{detail}</p>
    </div>
  );
}
