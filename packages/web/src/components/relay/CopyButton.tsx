import { useState } from 'react';
import { Button, IconButton } from './Button';

/**
 * Copies `text` to the clipboard and says so. The clipboard is missing outside a secure context (plain http on a host
 * other than localhost): Copy then says it failed. Shared by code blocks and quotes, so copying is written once.
 */
export function CopyButton({ text, label, iconOnly }: { readonly text: string; readonly label: string; readonly iconOnly?: boolean }) {
  const [copied, setCopied] = useState<boolean | 'failed'>(false);
  const copy = () => {
    const clipboard = navigator.clipboard as Clipboard | undefined;
    if (clipboard === undefined) {
      setCopied('failed');
      return;
    }
    clipboard.writeText(text).then(
      () => setCopied(true),
      () => setCopied('failed'),
    );
  };
  const said = copied === 'failed' ? 'Copy failed' : copied ? 'Copied' : 'Copy';
  const ariaLabel = copied === false ? label : said;
  const icon = copied === true ? 'check' : 'copy';
  if (iconOnly) {
    return (
      <>
        <IconButton variant="ghost" size="sm" icon={icon} label={ariaLabel} onClick={copy} onBlur={() => setCopied(false)} />
        <span aria-live="polite" className="sr-only">{copied === false ? '' : said}</span>
      </>
    );
  }
  return (
    <Button variant="ghost" size="sm" icon={icon} aria-label={ariaLabel} onClick={copy} onBlur={() => setCopied(false)}>
      <span aria-live="polite">{said}</span>
    </Button>
  );
}
