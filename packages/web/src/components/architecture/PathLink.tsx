// A repo path in the Architecture views: opens in Source when an opener is given, plain monospace text otherwise.
import { Fragment, type ReactNode } from 'react';
import { cn } from '../../ui/cn';

export type OpenFile = (path: string, line?: number) => void;

/** A long path wraps after a folder, not mid-name. */
const breakable = (path: string): ReactNode =>
  path.split('/').map((segment, index) => <Fragment key={index}>{index > 0 && <>/<wbr /></>}{segment}</Fragment>);

export function PathLink({ path, line, label, onOpen, className }: {
  readonly path: string;
  readonly line?: number | undefined;
  /** Shown in place of the path, e.g. a sub-module's name. */
  readonly label?: string;
  readonly onOpen?: OpenFile | undefined;
  readonly className?: string | undefined;
}) {
  const text = label ?? breakable(line === undefined ? path : `${path}:${line}`);
  const style = cn('max-w-full font-mono text-xs leading-5 wrap-anywhere', className);
  if (!onOpen) return <code className={style}>{text}</code>;
  return (
    <button
      type="button" data-open-path={path} title={label === undefined ? undefined : path} onClick={() => onOpen(path, line)}
      className={cn(style, '-mx-1 inline-flex cursor-pointer items-center rounded-sm px-1 text-left underline decoration-hairline underline-offset-3 touch-row hover:bg-secondary hover:decoration-current focus-visible:outline-2 focus-visible:outline-primary')}
    >
      <span className="min-w-0">{text}</span>
    </button>
  );
}
