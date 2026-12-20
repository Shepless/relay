import { cn } from '../../ui/cn';
import { Badge } from '../relay/Badge';
import { Button, IconButton } from '../relay/Button';
import { SegmentedControl } from '../relay/SegmentedControl';
import { Textarea } from '../relay/Form';
import { Icon } from '../relay/Icon';
import { BridgeDot, ToolSwitch, type Tool } from './AnnotateOverlay';
import type { AnnotateSession, Category, Pin, Sender } from './useAnnotation';

const CATEGORIES: readonly { readonly value: Category; readonly label: string }[] = [
  { value: 'layout', label: 'Layout' },
  { value: 'bug', label: 'Bug' },
  { value: 'performance', label: 'Performance' },
  { value: 'copy', label: 'Copy' },
];

const isCategory = (value: string): value is Category => CATEGORIES.some((each) => each.value === value);

const kindOf = (pin: Pin): string => (pin.mode === 'element' ? 'Element' : 'Box');
const whereOf = (pin: Pin): string => pin.selector ?? `${Math.round(pin.rect.width)}×${Math.round(pin.rect.height)}`;

/** What the page reported, once for the whole annotation: bridge, route and how many errors were caught. */
function ContextPills({ session }: { readonly session: AnnotateSession }) {
  const errors = session.consoleErrors.length + session.networkErrors.length;
  return (
    <div className="flex min-w-0 flex-wrap gap-1.5">
      <Badge variant="outline"><BridgeDot connected={session.connected} />{session.connected ? 'Bridge' : 'Bridge off'}</Badge>
      {session.route === null ? null : <Badge variant="outline" className="max-w-full"><Icon name="globe" size={12} /><span className="truncate">{session.route}</span></Badge>}
      {errors > 0 ? <Badge variant="outline"><Icon name="circle-alert" size={12} className="text-destructive" />{errors} {errors === 1 ? 'error' : 'errors'}</Badge> : null}
    </div>
  );
}

/** A pin's category and note: the two things the owner writes about it. */
function PinFields({ pin, touch, onChange }: { readonly pin: Pin; readonly touch: boolean; readonly onChange: (patch: Partial<Pick<Pin, 'category' | 'note'>>) => void }) {
  return (
    <>
      <SegmentedControl aria-label={`Category for annotation ${pin.n}`} size={touch ? 'touch' : 'sm'} items={CATEGORIES} value={pin.category} onValueChange={(value) => isCategory(value) && onChange({ category: value })} />
      <Textarea aria-label={`Note for annotation ${pin.n}`} placeholder="What's wrong here? (optional)" rows={touch ? 2 : 3} value={pin.note} onChange={(event) => onChange({ note: event.target.value })} />
    </>
  );
}

interface TrayProps {
  readonly session: AnnotateSession;
  readonly sender: Sender;
}

/** The desktop's right-docked list of pins, each with its category and note, and the one Send. */
export function AnnotateTray({ session, sender }: TrayProps) {
  const { annotation, onExit } = session;
  const none = annotation.pins.length === 0;
  return (
    <aside aria-label="Annotations" className="flex w-80 shrink-0 flex-col border-l border-border bg-card">
      <div className="flex h-11 shrink-0 items-center gap-2 border-b border-border px-3">
        <h2 className="m-0 text-sm font-semibold">Annotations</h2>
        <Badge variant="outline">{annotation.pins.length}</Badge>
        <span className="min-w-0 flex-1" />
        <IconButton icon="x" label="Close annotations" size="sm" onClick={onExit} />
      </div>
      <div className="flex min-h-0 flex-1 flex-col gap-3 overflow-y-auto p-3">
        {none ? <p className="small m-0 text-muted-foreground">Draw a box on the page{session.connected ? ' or pick an element' : ''} to add the first annotation.</p> : null}
        {annotation.pins.map((pin) => (
          <section key={pin.n} aria-label={`Annotation ${pin.n}`} onFocus={() => annotation.select(pin.n)} className={cn('flex flex-col gap-2 rounded-lg border bg-background p-2.5', annotation.selected === pin.n ? 'border-primary/60' : 'border-border')}>
            <div className="flex min-w-0 items-center gap-2">
              <span className="grid size-6 shrink-0 place-items-center rounded-full bg-primary text-xs font-medium text-primary-foreground tabular-nums">{pin.n}</span>
              <span className="caption text-muted-foreground">{kindOf(pin)}</span>
              <span className="code min-w-0 flex-1 truncate">{whereOf(pin)}</span>
              <IconButton icon="trash-2" label={`Remove annotation ${pin.n}`} size="sm" onClick={() => annotation.remove(pin.n)} />
            </div>
            <PinFields pin={pin} touch={false} onChange={(patch) => annotation.update(pin.n, patch)} />
          </section>
        ))}
      </div>
      <div className="flex shrink-0 flex-col gap-2 border-t border-border p-3">
        <ContextPills session={session} />
        <Button variant="primary" icon="send" block disabled={none || sender.sending} loading={sender.sending} onClick={sender.send}>Send to Lead Chat</Button>
      </div>
    </aside>
  );
}

/** The phone's one 48px bar in the stage: cancel, Pick | Box, bridge dot, the pins and Send. */
export function AnnotateBar({ session, sender, tool, onTool }: TrayProps & { readonly tool: Tool; readonly onTool: (tool: Tool) => void }) {
  const { annotation, connected, onExit } = session;
  const count = annotation.pins.length;
  const first = annotation.selected ?? 1;
  return (
    <>
      <IconButton icon="x" label="Cancel annotate" size="md" onClick={onExit} />
      <ToolSwitch tool={tool} connected={connected} onChange={onTool} size="sm" />
      <BridgeDot connected={connected} />
      <span className="min-w-0 flex-1" />
      <Button size="sm" aria-label={`Pins, ${count}`} disabled={count === 0} onClick={() => annotation.select(first)}>Pins<Badge variant="outline">{count}</Badge></Button>
      <Button variant="primary" size="sm" icon="send" disabled={count === 0 || sender.sending} loading={sender.sending} onClick={sender.send}>Send</Button>
    </>
  );
}

/**
 * The phone's pin details: a panel along the bottom of the stage that opens when a pin is dropped or tapped, or from
 * Pins. It is not a modal and dims nothing, so the page and the other pins stay in view and can still be tapped.
 */
export function MobilePinSheet({ session }: { readonly session: AnnotateSession }) {
  const { annotation } = session;
  const pin = annotation.pins.find((each) => each.n === annotation.selected);
  if (pin === undefined) return null;
  return (
    <section role="dialog" aria-modal="false" aria-label="Pin details" className="absolute inset-x-0 bottom-0 z-20 flex flex-col gap-3 rounded-t-lg border-t border-border bg-card p-3 shadow-lg">
      <div className="flex items-center gap-2">
        <div className="min-w-0 flex-1 overflow-x-auto">
          <SegmentedControl
            aria-label="Pin"
            size="touch"
            items={annotation.pins.map((each) => ({ value: String(each.n), label: `${each.n} · ${kindOf(each)} · ${whereOf(each)}` }))}
            value={String(pin.n)}
            onValueChange={(value) => annotation.select(Number(value))}
          />
        </div>
        <IconButton icon="x" label="Close pin sheet" size="md" onClick={() => annotation.select(null)} />
      </div>
      <PinFields pin={pin} touch onChange={(patch) => annotation.update(pin.n, patch)} />
      <ContextPills session={session} />
      <div className="flex gap-2">
        <Button variant="danger" size="md" icon="trash-2" onClick={() => annotation.remove(pin.n)}>Delete</Button>
        <Button variant="primary" size="md" icon="check" block onClick={() => annotation.select(null)}>Done</Button>
      </div>
    </section>
  );
}
