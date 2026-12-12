import type { RefObject } from 'react';
import { FullScreenStage } from '../relay/FullScreenStage';
import { VIEWPORT_WIDTHS, type ViewportMode } from '../relay/ViewportSwitch';
import { AnnotateOverlay } from './AnnotateOverlay';
import { AnnotateBar, AnnotateTray, MobilePinSheet } from './AnnotateTray';
import { useSendAnnotation, type AnnotateSession } from './useAnnotation';

interface WebCanvasProps {
  readonly url: string;
  readonly mode: ViewportMode;
  /** Changes when the page shown is a new one (another target, a refresh), so the frame loads it again. */
  readonly frameKey: string;
  readonly frame: RefObject<HTMLIFrameElement | null>;
  /** Set while the owner annotates the page; null otherwise. */
  readonly annotate: AnnotateSession | null;
}

const noop = () => undefined;

/**
 * The running web page. One nesting at every width, so crossing `md` never reloads the frame: a framed panel on a dotted
 * canvas from `md` up (narrowed to the chosen device width, never given one), edge to edge below it. Annotating adds the
 * overlay over the page and, on a desktop, the tray beside it; on a phone it takes the screen (`FullScreenStage`).
 */
export function WebCanvas({ url, mode, frameKey, frame, annotate }: WebCanvasProps) {
  const width = VIEWPORT_WIDTHS[mode];
  const sender = useSendAnnotation(annotate);
  const stage = annotate !== null && annotate.phone;
  return (
    <FullScreenStage open={stage} label="Annotate" onClose={annotate?.onExit ?? noop} bar={annotate === null ? null : <AnnotateBar session={annotate} sender={sender} />}>
      <div className="relative flex h-full min-w-0">
        <div className="h-full min-w-0 flex-1 overflow-auto bg-background md:bg-card md:p-4 md:[background-image:radial-gradient(var(--border)_1px,transparent_1px)] md:[background-size:16px_16px]">
          <div key={frameKey} data-frame={mode} className="relative mx-auto h-full w-full overflow-hidden bg-background md:rounded-lg md:border md:border-border" style={width === null ? undefined : { maxWidth: width }}>
            <iframe ref={frame} title="Product preview" src={url} className="size-full border-0 bg-white" sandbox="allow-forms allow-modals allow-popups allow-same-origin allow-scripts" />
            {annotate === null ? null : <AnnotateOverlay session={annotate} error={sender.error} />}
          </div>
        </div>
        {annotate === null || annotate.phone ? null : <AnnotateTray session={annotate} sender={sender} />}
        {annotate !== null && annotate.phone ? <MobilePinSheet session={annotate} /> : null}
      </div>
    </FullScreenStage>
  );
}
