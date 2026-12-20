import { useState, type ReactNode, type RefObject } from 'react';
import { FullScreenStage } from '../relay/FullScreenStage';
import { VIEWPORT_WIDTHS, type ViewportMode } from '../relay/ViewportSwitch';
import { AnnotateOverlay, type Tool } from './AnnotateOverlay';
import { AnnotateBar, AnnotateTray, MobilePinSheet } from './AnnotateTray';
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
 * canvas from `md` up (narrowed to the chosen device width, never given one), edge to edge below it. Annotating adds the
 * overlay over the page and, on a desktop, the tray beside it; on a phone it takes the screen (`FullScreenStage`), as does a
 * desktop's Fullscreen.
 */
export function WebCanvas({ url, mode, frameKey, frame, annotate, fullscreen }: WebCanvasProps) {
  const width = VIEWPORT_WIDTHS[mode];
  const sender = useSendAnnotation(annotate);
  const [tool, setTool] = useState<Tool>('pick');
  return (
    <FullScreenStage {...stageOf(fullscreen, annotate, sender, tool, setTool)}>
      <div className="relative flex h-full min-w-0">
        <div className="h-full min-w-0 flex-1 overflow-auto bg-background md:bg-card md:p-4 md:[background-image:radial-gradient(var(--border)_1px,transparent_1px)] md:[background-size:16px_16px]">
          <div key={frameKey} data-frame={mode} className="relative mx-auto h-full w-full overflow-hidden bg-background md:rounded-lg md:border md:border-border" style={width === null ? undefined : { maxWidth: width }}>
            <iframe ref={frame} title="Product preview" src={url} className="size-full border-0 bg-white" sandbox="allow-forms allow-modals allow-popups allow-same-origin allow-scripts" />
            {annotate === null ? null : <AnnotateOverlay session={annotate} tool={tool} onTool={setTool} error={sender.error} />}
          </div>
        </div>
        {annotate === null ? null : <AnnotateSide session={annotate} sender={sender} />}
      </div>
    </FullScreenStage>
  );
}

/**
 * How the page takes the screen: a desktop's Fullscreen wins (Escape leaves it first, keeping any annotating going in the
 * tray beside the page), else a phone's annotating; otherwise the stage stays closed.
 */
function stageOf(fullscreen: WebCanvasProps['fullscreen'], annotate: AnnotateSession | null, sender: Sender, tool: Tool, onTool: (tool: Tool) => void) {
  if (fullscreen !== null) return { open: true, label: 'Fullscreen preview', onClose: fullscreen.onExit, bar: fullscreen.bar };
  if (annotate !== null && annotate.phone) return { open: true, label: 'Annotate', onClose: annotate.onExit, bar: <AnnotateBar session={annotate} sender={sender} tool={tool} onTool={onTool} /> };
  return { open: false, label: 'Annotate', onClose: noop, bar: null };
}

/** Beside the annotated page: the tray on a desktop, the pin sheet on a phone. */
function AnnotateSide({ session, sender }: { readonly session: AnnotateSession; readonly sender: Sender }) {
  return session.phone ? <MobilePinSheet session={session} /> : <AnnotateTray session={session} sender={sender} />;
}
