import type { RefObject } from 'react';
import { VIEWPORT_WIDTHS, type ViewportMode } from '../relay/ViewportSwitch';

interface WebCanvasProps {
  readonly url: string;
  readonly mode: ViewportMode;
  /** Changes when the page shown is a new one (another target, a refresh), so the frame loads it again. */
  readonly frameKey: string;
  readonly frame: RefObject<HTMLIFrameElement | null>;
}

/**
 * The running web page. One nesting at every width, so crossing `md` never reloads the frame: a framed panel on a dotted
 * canvas from `md` up (narrowed to the chosen device width, never given one), edge to edge below it.
 */
export function WebCanvas({ url, mode, frameKey, frame }: WebCanvasProps) {
  const width = VIEWPORT_WIDTHS[mode];
  return (
    <div className="h-full overflow-auto bg-background md:bg-card md:p-4 md:[background-image:radial-gradient(var(--border)_1px,transparent_1px)] md:[background-size:16px_16px]">
      <div key={frameKey} data-frame={mode} className="mx-auto h-full w-full overflow-hidden bg-background md:rounded-lg md:border md:border-border" style={width === null ? undefined : { maxWidth: width }}>
        <iframe ref={frame} title="Product preview" src={url} className="size-full border-0 bg-white" sandbox="allow-forms allow-modals allow-popups allow-same-origin allow-scripts" />
      </div>
    </div>
  );
}
