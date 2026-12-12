import { useState } from 'react';
import { Badge } from '../relay/Badge';
import { Button } from '../relay/Button';
import { IconTile } from '../relay/Panel';
import { Button as LinkButton } from '../../ui/button';
import { Icon } from '../relay/Icon';

/** The address when it is a plain http(s) one, else null: nothing else is framed or linked. */
export function httpUrl(url: string | null): string | null {
  if (url === null) return null;
  try {
    const protocol = new URL(url).protocol;
    return protocol === 'http:' || protocol === 'https:' ? url : null;
  } catch {
    return null;
  }
}

interface EmbedCanvasProps {
  readonly url: string | null;
  readonly mode: 'iframe' | 'handoff';
  /** Whether the provider can be reached. */
  readonly available: boolean;
  readonly integrationKey: string | undefined;
  readonly frameKey: string;
}

/** A third-party page: framed when its provider allows it, else a card that hands the owner to it in a new tab. */
export function EmbedCanvas({ url, mode, available, integrationKey, frameKey }: EmbedCanvasProps) {
  const safe = httpUrl(url);
  if (mode === 'iframe' && available && safe !== null) {
    return <iframe key={frameKey} title="Embedded page" src={safe} className="size-full border-0 bg-white" sandbox="allow-forms allow-modals allow-popups allow-same-origin allow-scripts" />;
  }
  return <HandoffCard url={safe} integrationKey={integrationKey} {...handoffCopy(mode, available, safe)} />;
}

/** Why the page is not framed: shown in its own tab by choice, a provider Relay cannot reach, or no usable address. */
function handoffCopy(mode: EmbedCanvasProps['mode'], available: boolean, safe: string | null): { readonly title: string; readonly description: string } {
  if (!available) return { title: 'The provider cannot be reached', description: 'Relay cannot reach this page right now, so it is not shown here.' };
  if (safe === null) return { title: 'No preview URL configured', description: 'Add an http(s) address to this preview to open it.' };
  return { title: 'Opens in its own tab', description: 'This page is not shown inside Relay.' };
}

interface HandoffCardProps {
  readonly url: string | null;
  readonly integrationKey: string | undefined;
  readonly title: string;
  readonly description: string;
}

function HandoffCard({ url, integrationKey, title, description }: HandoffCardProps) {
  // which address was copied, so a new address reads "Copy" again
  const [copiedUrl, setCopiedUrl] = useState<string | null>(null);
  const copied = url !== null && copiedUrl === url;
  const copy = () => {
    if (url === null) return;
    // a denied or missing clipboard leaves the URL on screen to copy by hand
    void navigator.clipboard?.writeText(url).then(() => setCopiedUrl(url)).catch(() => undefined);
  };
  return (
    <div role="status" className="grid h-full place-items-center p-4">
      <div className="flex w-full max-w-md flex-col items-center gap-3 rounded-lg border border-border bg-card p-6 text-center">
        <IconTile icon="external-link" size="lg" />
        <span className="title">{title}</span>
        <span className="small text-muted-foreground">{description}</span>
        {integrationKey === undefined ? null : <Badge variant="outline">{integrationKey}</Badge>}
        {url === null ? null : (
          <div className="flex w-full min-w-0 items-center gap-2">
            <code className="code min-w-0 flex-1 truncate rounded-md bg-secondary px-2 py-1.5 text-left" title={url}>{url}</code>
            <Button size="sm" icon={copied ? 'check' : 'copy'} onClick={copy}>{copied ? 'Copied' : 'Copy'}</Button>
          </div>
        )}
        {url === null ? null : (
          <LinkButton asChild variant="primary">
            <a href={url} target="_blank" rel="noreferrer"><Icon name="external-link" size={14} />Open in new tab</a>
          </LinkButton>
        )}
      </div>
    </div>
  );
}
