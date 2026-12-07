import { Code2, Eye, Maximize2, Monitor, Smartphone } from 'lucide-react';
import { useState, type ReactNode } from 'react';
import { Card } from '../ui/card';
import { cn } from '../ui/cn';
import { Sheet, SheetContent, SheetDescription, SheetHeader, SheetTitle } from '../ui/sheet';
import { CodeBlock } from './CodeBlock';

type View = 'preview' | 'code';
type Device = 'desktop' | 'mobile';

/**
 * A page Lead wrote, live in the chat: run in an `<iframe sandbox="allow-scripts">`, so its scripts run with an opaque
 * origin and can reach neither Relay nor its cookies. Preview or its code, at desktop or phone width, or expanded.
 */
export function InlineHtmlPreview({ html }: { readonly html: string }) {
  const [view, setView] = useState<View>('preview');
  const [device, setDevice] = useState<Device>('desktop');
  const [expanded, setExpanded] = useState(false);
  return (
    <Card className="gap-0 overflow-hidden py-0">
      <div className="flex flex-wrap items-center gap-1 border-b bg-muted/40 px-2 py-1.5">
        <Segmented label="View" value={view} onChange={setView} options={[['preview', <Eye key="i" />, 'Preview'], ['code', <Code2 key="i" />, 'Code']]} />
        {view === 'preview' && (
          <Segmented label="Width" value={device} onChange={setDevice} options={[['desktop', <Monitor key="i" />, 'Desktop'], ['mobile', <Smartphone key="i" />, 'Mobile']]} />
        )}
        <div className="flex-1" />
        <button type="button" aria-label="Expand" onClick={() => setExpanded(true)} className={TOGGLE}>
          <Maximize2 /> <span className="hidden sm:inline">Expand</span>
        </button>
      </div>
      {view === 'preview' ? <Frame html={html} device={device} className="h-80" /> : <CodeBlock lang="html" text={html} className="rounded-none border-0" />}
      <Sheet open={expanded} onOpenChange={setExpanded}>
        <SheetContent side="right" className="w-full gap-0 sm:max-w-5xl">
          <SheetHeader>
            <SheetTitle>Preview</SheetTitle>
            <SheetDescription>A page from this chat, run sandboxed</SheetDescription>
          </SheetHeader>
          <Frame html={html} device={device} className="min-h-0 flex-1" />
        </SheetContent>
      </Sheet>
    </Card>
  );
}

function Frame({ html, device, className }: { readonly html: string; readonly device: Device; readonly className: string }) {
  return (
    <div className={cn('flex justify-center bg-background', className)}>
      <iframe
        title="Inline preview"
        sandbox="allow-scripts"
        srcDoc={html}
        className={cn('h-full border-0 bg-white', device === 'mobile' ? 'w-[390px] max-w-full border-x' : 'w-full')}
      />
    </div>
  );
}

const TOGGLE =
  'inline-flex h-7 items-center gap-1.5 rounded-md px-2 text-xs text-muted-foreground outline-none hover:text-foreground focus-visible:ring-[3px] focus-visible:ring-ring/50 aria-checked:bg-background aria-checked:text-foreground aria-checked:shadow-xs [&_svg]:size-3.5';

function Segmented<T extends string>({
  label,
  value,
  onChange,
  options,
}: {
  readonly label: string;
  readonly value: T;
  readonly onChange: (value: T) => void;
  readonly options: readonly (readonly [T, ReactNode, string])[];
}) {
  return (
    <div role="radiogroup" aria-label={label} className="flex rounded-md bg-muted p-0.5">
      {options.map(([option, icon, text]) => (
        <button key={option} type="button" role="radio" aria-checked={option === value} onClick={() => onChange(option)} className={TOGGLE}>
          {icon} {text}
        </button>
      ))}
    </div>
  );
}
