import type { ReactNode } from 'react';
import { cn } from '../ui/cn';
import { attachmentUrl } from './attachments';
import type { AnnotationPin, AnnotationView, ConsoleAnnotationView, PinCategory, WebAnnotationView } from './annotation-card-parse';
import { Badge } from './relay/Badge';
import { Icon, type IconName } from './relay/Icon';
import { InlineCard } from './InlineCard';

const CATEGORY_ICON: Record<PinCategory, IconName> = {
  Bug: 'bug', Layout: 'app-window', Performance: 'gauge', Copy: 'pen-line',
};

const MONO_BOX = 'max-h-40 overflow-auto rounded-md bg-background px-3 py-2 font-mono text-xs whitespace-pre-wrap [overflow-wrap:anywhere]';

function Pill({ icon, children, className }: { readonly icon?: IconName; readonly children: ReactNode; readonly className?: string }) {
  return (
    <Badge variant="outline" className={cn('max-w-full min-w-0 font-normal', className)}>
      {icon !== undefined && <Icon name={icon} size={12} />}
      <span className="truncate">{children}</span>
    </Badge>
  );
}

function PinRow({ pin }: { readonly pin: AnnotationPin }) {
  return (
    <li className="flex items-start gap-2">
      <span aria-label={`Pin ${pin.n}`} className="mt-0.5 grid size-5 shrink-0 place-items-center rounded-sm bg-secondary text-xs font-semibold">
        {pin.n}
      </span>
      <div className="flex min-w-0 flex-col items-start gap-1">
        <span className="caption flex items-center gap-1 text-muted-foreground"><Icon name={CATEGORY_ICON[pin.category]} size={16} />{pin.category}</span>
        <p className="text-[13px] whitespace-pre-wrap [overflow-wrap:anywhere]">{pin.note}</p>
      </div>
    </li>
  );
}

function plural(count: number, noun: string): string {
  return `${count} ${noun}${count === 1 ? '' : 's'}`;
}

function TechSection({ title, children }: { readonly title: string; readonly children: ReactNode }) {
  return (
    <div className="flex flex-col gap-1">
      <h4 className="caption font-semibold text-muted-foreground">{title}</h4>
      <pre className={MONO_BOX}>{children}</pre>
    </div>
  );
}

/** A pin's target as Lead reads it: its selector, or the size of the area it boxed. */
function targetOf(pin: AnnotationPin): string {
  return pin.selector !== null ? `#${pin.n} ${pin.selector}` : `#${pin.n} no selector · ${pin.box} box`;
}

/** Targets and live errors: what Lead reads, folded away from the owner's own words. */
function TechnicalDetails({ view }: { readonly view: WebAnnotationView }) {
  const targets = view.pins.filter((pin) => pin.selector !== null || pin.box !== null);
  const selectors = targets.filter((pin) => pin.selector !== null).length;
  const boxes = targets.length - selectors;
  const facts = [
    selectors > 0 && plural(selectors, 'selector'),
    boxes > 0 && plural(boxes, 'boxed area'),
    view.consoleErrors.length > 0 && plural(view.consoleErrors.length, 'console error'),
    view.networkErrors.length > 0 && plural(view.networkErrors.length, 'failed request'),
  ].filter((fact): fact is string => fact !== false);
  if (facts.length === 0) return null;
  return (
    <details className="group border-t border-hairline">
      <summary className="flex cursor-pointer list-none flex-wrap items-center gap-2 py-1.5 text-[13px] max-md:min-h-11 text-muted-foreground hover:text-foreground">
        <Icon name="chevron-right" size={16} className="transition-transform group-open:rotate-90" /> Technical details
        {facts.map((fact) => (
          <Badge key={fact} variant="outline">
            {fact}
          </Badge>
        ))}
      </summary>
      <div className="flex flex-col gap-3">
        {targets.length > 0 && <TechSection title={targets.length === 1 ? 'Target' : 'Targets'}>{targets.map(targetOf).join('\n')}</TechSection>}
        {view.consoleErrors.length > 0 && <TechSection title={`Console errors · ${view.consoleErrors.length}`}>{view.consoleErrors.join('\n')}</TechSection>}
        {view.networkErrors.length > 0 && <TechSection title={`Failed requests · ${view.networkErrors.length}`}>{view.networkErrors.join('\n')}</TechSection>}
      </div>
    </details>
  );
}

interface ScreenshotProps {
  readonly path: string;
  readonly viewport: string;
  readonly fileUrl: (path: string) => string;
  readonly onOpen: (path: string) => void;
}

function Screenshot({ path, viewport, fileUrl, onOpen }: ScreenshotProps) {
  return (
    <div>
      <button type="button" aria-label={`Open annotated screenshot, ${viewport}`} onClick={() => onOpen(path)}
        className="relative block max-w-full overflow-hidden rounded-md border border-hairline hover:border-primary focus-visible:outline-2 focus-visible:outline-primary">
        <img src={attachmentUrl(path, fileUrl)} alt="Annotated screenshot" loading="lazy" className="max-h-48 max-w-full object-contain" />
        <span className="caption absolute right-2 bottom-2 inline-flex items-center gap-1 rounded-sm bg-background/80 px-1.5 py-0.5 text-foreground">
          <Icon name="external-link" size={12} /> Open
        </span>
      </button>
    </div>
  );
}

function WebCard({ view, screenshot, fileUrl, onOpen }: { readonly view: WebAnnotationView; readonly screenshot: string | null } & Omit<ScreenshotProps, 'path' | 'viewport'>) {
  return (
    <InlineCard icon={<Icon name="app-window" />} badge={
      <>
        <span className="text-[13px] font-semibold mr-auto">Preview annotation</span>
        <Pill>{`${view.route} · ${view.viewport}`}</Pill>
        {view.branch !== null && <Pill icon="git-branch">{view.branch}</Pill>}
      </>
    }>
      <ol className="flex flex-col gap-3">
        {view.pins.map((pin) => (
          <PinRow key={pin.n} pin={pin} />
        ))}
      </ol>
      {screenshot !== null && <Screenshot path={screenshot} viewport={view.viewport} fileUrl={fileUrl} onOpen={onOpen} />}
      {view.noScreenshot !== null && (
        <p className="caption flex items-center gap-1.5 text-muted-foreground">
          <Icon name="image" size={12} /> No screenshot: {view.noScreenshot}
        </p>
      )}
      <TechnicalDetails view={view} />
    </InlineCard>
  );
}

function ConsoleCard({ view }: { readonly view: ConsoleAnnotationView }) {
  return (
    <InlineCard icon={<Icon name="square-terminal" />} badge={
      <>
        <span className="text-[13px] font-semibold mr-auto">Console annotation</span>
        <Pill>{`${view.tag} · lines ${view.fromLine}–${view.toLine}`}</Pill>
        {view.exit === '0' && <Pill>exit 0</Pill>}
        {view.exit !== null && view.exit !== '0' && (
          <Pill icon="circle-alert" className="text-destructive">{`exit ${view.exit}`}</Pill>
        )}
      </>
    }>
      {view.note !== '' && <p className="text-[13px] whitespace-pre-wrap [overflow-wrap:anywhere]">{view.note}</p>}
      <pre tabIndex={0} aria-label={`Selected output, lines ${view.fromLine} to ${view.toLine}`} className={cn(MONO_BOX, 'max-h-60 px-0 whitespace-pre')}>
        {view.lines.map((line, index) => (
          <span key={index} className="flex gap-3 px-3">
            <b className="w-8 shrink-0 text-right font-normal text-muted-foreground tabular-nums select-none">{view.fromLine + index}</b>
            <span>{line}</span>
          </span>
        ))}
      </pre>
      {(view.command !== null || view.branch !== null) && (
        <footer className="caption flex min-w-0 flex-wrap items-center gap-2 border-t border-hairline pt-2 text-muted-foreground">
          {view.command !== null && (
            <span className="flex min-w-0 items-center gap-1.5">
              <Icon name="square-terminal" size={12} /> <span className="truncate font-mono">{view.command}</span>
            </span>
          )}
          {view.branch !== null && <Pill icon="git-branch">{view.branch}</Pill>}
        </footer>
      )}
    </InlineCard>
  );
}

interface AnnotationCardProps {
  readonly annotation: AnnotationView;
  /** The annotated screenshot the message carried, docked in the card; null for none. */
  readonly screenshot: string | null;
  readonly fileUrl: (path: string) => string;
  readonly onOpenAttachment: (path: string) => void;
  readonly className?: string;
}

/** The owner's Preview or Console annotation as a card: their notes first, the technical payload folded away. */
export function AnnotationCard({ annotation, screenshot, fileUrl, onOpenAttachment, className }: AnnotationCardProps) {
  return (
    <div className={cn('w-full md:max-w-[85%] min-w-0', className)}>
      <div aria-label={annotation.kind === 'web' ? `Preview annotation, ${plural(annotation.pins.length, 'pin')}` : `Console annotation, lines ${annotation.fromLine} to ${annotation.toLine}`} role="group">
        {annotation.kind === 'web' ? <WebCard view={annotation} screenshot={screenshot} fileUrl={fileUrl} onOpen={onOpenAttachment} /> : <ConsoleCard view={annotation} />}
      </div>
    </div>
  );
}
