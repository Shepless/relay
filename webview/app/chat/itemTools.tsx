import { stepTitle } from '../../../src/shared/steps';
import { useState } from 'react';
import { relativeInside } from '../../../src/shared/contracts/changes';
import type { Item } from '../../../src/shared/contracts/journal';
import { hasMoved, isSameOutput, previewOf } from '../../../src/shared/blobRef';
import type { ItemActions } from './Items';

const TOOL_STATE_LABEL: Record<string, string> = { pending: 'Waiting', running: 'Running', completed: 'Done', failed: 'Failed' };

export function ToolRow({ item, actions }: { item: Item; actions: ItemActions }) {
  const [open, setOpen] = useState(false);
  // (a step whose output is kept in a file comes with its start only: read whole when it is unfolded, and only then)
  const [whole, setWhole] = useState<Item | undefined>(undefined);
  const state = typeof item.payload.state === 'string' ? item.payload.state : 'pending';
  const title = stepTitle(item);
  const locations = Array.isArray(item.payload.locations) ? (item.payload.locations as { path?: unknown; line?: unknown }[]).filter((location) => typeof location.path === 'string') : [];
  const shown = whole && whole.revision === item.revision ? whole : item;
  const detail = toolDetail(shown);
  const unfold = () => {
    if (!open && shown === item && hasMoved(item.payload) && actions.wholeItem) {
      void actions.wholeItem(item.itemId).then((read) => (read ? setWhole(read) : undefined));
    }
    setOpen(!open);
  };
  return (
    <div className={`tool tool-${state}`} data-call={String(item.payload.callId ?? '')}>
      <button type="button" className="tool-head" aria-expanded={open} disabled={!detail} onClick={unfold}>
        <span className={`dot dot-${state}`} aria-hidden="true" />
        <span className="tool-title">{title.split('\n')[0]}</span>
        <span className="tool-state">{TOOL_STATE_LABEL[state] ?? state}</span>
      </button>
      {locations.length ? (
        <div className="tool-files">
          {locations.map((location, index) => (
            <FileRef key={index} path={location.path as string} line={typeof location.line === 'number' ? location.line : undefined} actions={actions} />
          ))}
        </div>
      ) : null}
      {open && detail ? <pre className="tool-detail">{detail}</pre> : null}
    </div>
  );
}

/** The text of a tool call's result, cut to a size a transcript can hold. */
function toolDetail(item: Item): string {
  const parts: string[] = [];
  for (const piece of Array.isArray(item.payload.content) ? (item.payload.content as any[]) : []) {
    if (piece?.type === 'content' && piece.content?.type === 'text') {
      parts.push(String(previewOf(piece.content.text)));
    } else if (piece?.type === 'diff' && typeof piece.path === 'string') {
      parts.push(`Changed ${piece.path}`);
    }
  }
  const raw = previewOf(item.payload.rawOutput);
  if (!parts.length && raw !== undefined && !isSameOutput(raw)) {
    parts.push(typeof raw === 'string' ? raw : JSON.stringify(raw, null, 2));
  }
  const joined = parts.join('\n');
  return joined.length > 20000 ? `${joined.slice(0, 20000)}\n… (${joined.length - 20000} more characters)` : joined;
}

/**
 * A path an agent mentioned. Inside the session's folder it opens in the editor; outside it is a
 * plain reference with its full path, never something to keep or undo.
 */
export function FileRef({ path, line, actions }: { path: string; line?: number; actions: ItemActions }) {
  const inside = actions.cwd ? relativeInside(actions.cwd, path) : undefined;
  if (!inside) {
    return (
      <span className="file-ref file-ref-outside" title="Outside this chat's folder">
        {path}
      </span>
    );
  }
  return (
    <button type="button" className="file-ref" onClick={() => actions.openFile(inside, line)}>
      {inside}
      {line ? `:${line}` : ''}
    </button>
  );
}
