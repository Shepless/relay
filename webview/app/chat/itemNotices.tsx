import { Button } from '../Button';
import { TOUCHED_NOTICE } from '../../../src/shared/touched';
import { FileRow } from '../kit';
import type { FileChange } from '../../../src/shared/contracts/changes';
import type { Item } from '../../../src/shared/contracts/journal';
import { Icon } from '../ui';
import type { ItemActions } from './Items';

export const text = (item: Item) => (typeof item.payload.text === 'string' ? item.payload.text : '');

/** What can be looked at, not only read: web pages, PDFs, pictures and videos. */
export const VIEWABLE = 'html?|pdf|png|jpe?g|gif|webp|svg|mp4|webm|mov';
const viewable = new RegExp(`\\.(${VIEWABLE})$`, 'i');

/** A button per page an agent made: one click shows it as a page, beside the chat. */
export function Previews({ pages, actions }: { pages: string[]; actions: ItemActions }) {
  if (!pages.length || !actions.preview) {
    return null;
  }
  return (
    <div className="previews">
      {pages.map((page) => (
        <Button variant="soft" key={page} title={`Show ${page} as a page`} onClick={() => actions.preview?.(page)}>
          <Icon name="eye" /> Preview {page.split('/').slice(-2).join('/')}
        </Button>
      ))}
    </div>
  );
}

const NOTICES: Record<string, string> = {
  turn_failed: 'This reply failed',
  turn_limited: 'This reply ended early',
  runner_exited: 'The agent\'s AI tool stopped',
  runner_start_failed: 'The agent\'s AI tool could not be started',
  resume_busy: 'This chat could not be continued yet',
  continued_after_restart: 'Cut off when the window closed. Relay continued this chat by itself',
  context_not_restored: 'The AI tool started afresh: the agent does not remember the conversation above',
};
const REASONS: Record<string, string> = {
  max_tokens: 'it reached the output limit',
  max_turn_requests: 'it reached the limit of steps for one reply',
  refusal: 'the model refused',
  runner_exited: 'its AI tool closed',
};

export const WORKER_STATE: Record<string, string> = {
  starting: 'Starting',
  ready: 'Working',
  succeeded: 'Done',
  failed: 'Failed',
  stopping: 'Stopping',
  stopped: 'Stopped',
  abandoned: 'Cut off',
  start_unknown: 'Lost track: was starting when the window closed',
  stop_unknown: 'Lost track: could not be seen to stop',
};

export function Notice({ item }: { item: Item }) {
  const kind = String(item.payload.noticeKind ?? '');
  // (what Relay's own tools touched is the links under a reply, never a line of its own)
  if (kind === TOUCHED_NOTICE) {
    return null;
  }
  if (kind === 'plan') {
    const entries = Array.isArray(item.payload.entries) ? (item.payload.entries as { content?: unknown; status?: unknown }[]) : [];
    return (
      <ul className="plan">
        {entries.map((entry, index) => (
          <li key={index} className={`plan-${String(entry.status ?? 'pending')}`}>
            {String(entry.content ?? '')}
          </li>
        ))}
      </ul>
    );
  }
  if (kind === 'setting_unavailable' || kind === 'setting_refused') {
    const offered = Array.isArray(item.payload.offered) ? (item.payload.offered as string[]) : [];
    return (
      <div className="notice">
        This agent asks for {String(item.payload.setting)} "{String(item.payload.wanted)}", which its AI tool does not offer here, so it is running on the tool's own choice.
        {offered.length ? ` Offered: ${offered.join(', ')}.` : ''}
      </div>
    );
  }
  if (kind === 'outside_copy') {
    const files = Array.isArray(item.payload.files) ? (item.payload.files as string[]) : [];
    return (
      <div className="notice warn">
        It wrote {files.join(', ')} in your project folder instead of its own copy. Relay moved {files.length === 1 ? 'it' : 'them'} into its copy (added with the rest of its work) and put your project back as it was.
      </div>
    );
  }
  if (kind === 'read_only_put_back') {
    const files = Array.isArray(item.payload.files) ? (item.payload.files as string[]) : [];
    return (
      <div className="notice notice-turn_failed" role="status">
        This agent is read only, and it changed {files.length} file{files.length === 1 ? '' : 's'}: {files.join(', ')}. Relay put {files.length === 1 ? 'it' : 'them'} back as {files.length === 1 ? 'it was' : 'they were'}.
      </div>
    );
  }
  if (kind === 'read_only_broken') {
    const files = Array.isArray(item.payload.files) ? (item.payload.files as string[]) : [];
    return (
      <div className="notice notice-turn_failed" role="alert">
        This agent is read only, and it changed {files.length} file{files.length === 1 ? '' : 's'}: {files.join(', ')}. Undo the change below if you did not want it.
      </div>
    );
  }
  if (kind === 'route') {
    return <div className="notice notice-route">{text(item)}</div>;
  }
  const reason = typeof item.payload.reason === 'string' ? REASONS[item.payload.reason] : undefined;
  const detail = text(item);
  const known = NOTICES[kind];
  return (
    <div className={`notice notice-${kind}`}>
      {/* A notice Relay has no wording of its own for is shown as it was written, never as its internal name */}
      {known ?? (detail || kind)}
      {known && reason ? `: ${reason}` : ''}
      {known && detail && !reason ? `: ${detail}` : ''}
    </div>
  );
}

/** A markdown file an agent wrote or changed is read as the page it makes; code opens as its diff. (Keeping or undoing a change still shows the diff.) */
export const opensAsPage = (file: Pick<FileChange, 'path' | 'status'>): boolean => file.status !== 'deleted' && /\.(md|markdown)$/i.test(file.path);

export function Edits({ files, actions }: { files: FileChange[]; actions: ItemActions }) {
  return (
    <div className="edits">
      <div className="k-label">
        {files.length} file{files.length === 1 ? '' : 's'} changed
      </div>
      <div className="k-files">
        {files.map((file) => (
          <FileRow key={file.path} path={file.path} added={file.added} removed={file.removed} status={file.status} onClick={() => (file.status === 'deleted' ? actions.openDiff(file.path) : actions.openFile(file.path))} title={file.status === 'deleted' ? 'What it was' : 'Open it in the Viewer (its changes are a button there)'} />
        ))}
      </div>
      <Previews pages={files.filter((file) => file.status !== 'deleted' && viewable.test(file.path)).map((file) => file.path)} actions={actions} />
    </div>
  );
}
