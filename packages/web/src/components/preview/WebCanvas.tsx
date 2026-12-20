import type { ReactNode, RefObject } from 'react';
import { FullScreenStage } from '../relay/FullScreenStage';
import { VIEWPORT_WIDTHS, type ViewportMode } from '../relay/ViewportSwitch';
import { AnnotateOverlay } from './AnnotateOverlay';
import { FeedbackError, FeedbackPill, MobileFeedbackDock } from './AnnotateTray';
import { useSendAnnotation, type AnnotateSession, type Sender } from './useAnnotation';

interface WebCanvasProps {
  readonly url: string;
  readonly mode: ViewportMode;
  /** Changes when the page shown is a new one (another target, a refresh), so the frame loads it again. */
  readonly frameKey: string;
  readonly frame: RefObject<HTMLIFrameElement | null>;
  /** Set while the owner annotates the page; null otherwise. */
  readonly annotate: AnnotateSession | null;
  /** Set while a desktop owner has the page full screen: the compact bar to show and how to leave. */
  readonly fullscreen: { readonly bar: ReactNode; readonly onExit: () => void } | null;
}

const noop = () => undefined;

/**
 * The running web page. One nesting at every width, so crossing `md` never reloads the frame: a framed panel on a dotted
 * canvas from `md` up (narrowed to the chosen device width, never given one), edge to edge below it. Feedback overlays
 * the frame with click-or-drag pins, a desktop floating popover or slim mobile docked input, and a floating action pill.
 */
export function WebCanvas({ url, mode, frameKey, frame, annotate, fullscreen }: WebCanvasProps) {
  const width = VIEWPORT_WIDTHS[mode];
  const sender = useSendAnnotation(annotate);
  const stage =
    fullscreen === null
      ? { open: false, label: 'Fullscreen preview', onClose: noop, bar: null }
      : { open: true, label: 'Fullscreen preview', onClose: fullscreen.onExit, bar: fullscreen.bar };
  return (
    <FullScreenStage {...stage}>
      <div className="relative flex h-full min-w-0 flex-col">
        <div className="h-full min-w-0 flex-1 overflow-auto bg-background md:bg-card md:p-4 md:[background-image:radial-gradient(var(--border)_1px,transparent_1px)] md:[background-size:16px_16px]">
          <div key={frameKey} data-frame={mode} className="relative mx-auto h-full w-full overflow-hidden bg-background md:rounded-lg md:border md:border-border" style={width === null ? undefined : { maxWidth: width }}>
            <iframe ref={frame} title="Product preview" src={url} className="size-full border-0 bg-white" sandbox="allow-forms allow-modals allow-popups allow-same-origin allow-scripts" />
            {annotate === null ? null : <AnnotateOverlay session={annotate} escapeExits={fullscreen === null} />}
          </div>
        </div>
        {annotate === null ? null : <AnnotateChrome session={annotate} sender={sender} />}
      </div>
    </FullScreenStage>
  );
}

/** Floating feedback pill (or docked input on mobile when a pin is active) and send error banner. */
function AnnotateChrome({ session, sender }: { readonly session: AnnotateSession; readonly sender: Sender }) {
  const showDock = session.phone && session.annotation.selected !== null;
  return (
    <>
      <FeedbackError error={sender.error} phone={session.phone} />
      {showDock ? <MobileFeedbackDock session={session} /> : <FeedbackPill session={session} sender={sender} />}
    </>
  );
}
