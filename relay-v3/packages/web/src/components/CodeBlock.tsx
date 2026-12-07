import { Check, Copy } from 'lucide-react';
import { memo, useState, type ReactNode } from 'react';
import { cn } from '../ui/cn';

/**
 * One token class per match, in order: comments, strings, numbers, keywords. Deliberately small: it colours what most
 * languages share instead of parsing any one of them, so a code block never waits on a grammar.
 */
const TOKEN = /(\/\/[^\n]*|#[^\n]*|\/\*[\s\S]*?\*\/|<!--[\s\S]*?-->)|("(?:\\.|[^"\\\n])*"|'(?:\\.|[^'\\\n])*'|`(?:\\.|[^`\\])*`)|(\b\d+(?:\.\d+)?\b)|(\b(?:const|let|var|function|return|if|else|for|while|import|export|from|class|interface|type|new|async|await|true|false|null|undefined|def|fn|pub|use|struct|impl|SELECT|FROM|WHERE|INSERT|UPDATE|CREATE)\b)/g;
const TOKEN_CLASS = ['text-muted-foreground italic', 'text-success', 'text-warning', 'text-info'] as const;

function highlight(text: string): ReactNode[] {
  const parts: ReactNode[] = [];
  let last = 0;
  for (const match of text.matchAll(TOKEN)) {
    const at = match.index;
    if (at > last) parts.push(text.slice(last, at));
    const group = match.slice(1).findIndex((value) => value !== undefined);
    parts.push(
      <span key={at} className={TOKEN_CLASS[group]}>
        {match[0]}
      </span>,
    );
    last = at + match[0].length;
  }
  if (last < text.length) parts.push(text.slice(last));
  return parts;
}

/** A fenced code block: its language, syntax colours and a Copy button. Memoised, so a reply streaming below it never redraws it. */
export const CodeBlock = memo(function CodeBlock({ lang, text, className }: { readonly lang: string; readonly text: string; readonly className?: string }) {
  const [copied, setCopied] = useState<boolean | 'failed'>(false);
  /** The clipboard is missing outside a secure context (plain http on a host other than localhost): Copy says it failed. */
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
  return (
    <div className={cn('group/code min-w-0 overflow-hidden rounded-lg border bg-muted/60', className)}>
      <div className="flex h-8 items-center justify-between border-b px-3 text-[11px] text-muted-foreground">
        <span className="font-mono">{lang || 'text'}</span>
        <button
          type="button"
          aria-label={copied === false ? 'Copy code' : said}
          onClick={copy}
          onBlur={() => setCopied(false)}
          className="inline-flex items-center gap-1 rounded px-1.5 py-0.5 outline-none hover:bg-accent hover:text-foreground focus-visible:ring-[3px] focus-visible:ring-ring/50 [&_svg]:size-3"
        >
          {copied === true ? <Check /> : <Copy />} {said}
        </button>
      </div>
      <pre className="overflow-x-auto px-3 py-2.5 font-mono text-xs leading-relaxed">
        <code>{highlight(text)}</code>
      </pre>
    </div>
  );
});
