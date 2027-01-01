// `preview.annotate`: the owner's callouts over their running page (or a selection of a console preview's output),
// written up as one Markdown message to the workspace or primary Lead chat. It is served here, not by the host, because the browser
// that draws the callouts and the chat that receives them are the engine's alone; only the preview's address comes over the bridge.
import { ANNOTATE_LIMITS, type RpcHandlerMap, type RpcInput, type RpcOutput } from '@relay-v3/contract';
import type { SqlConnection } from '@relay-v3/storage';
import { AnnotationMessage } from './chat-writes';
import { pairingFolder } from '../acp/pairing-place';
import { assertChatOpenToChange } from './handover-cutover';
import { saveClientAnnotatedScreenshot, type InspectOptions } from '../visual-qa/preview-inspect';

type Annotate = RpcInput<'preview.annotate'>;
type WebAnnotation = Extract<Annotate, { kind: 'web' }>;
type ConsoleAnnotation = Extract<Annotate, { kind: 'console' }>;

interface Upstream {
  readonly upstream: string | null;
  readonly surface: string;
}

interface PreviewPlaces {
  readonly conn: Pick<SqlConnection, 'prepare'>;
  /** The host's preview commands: only `upstream` is asked here. */
  readonly bridge: { preview(tool: 'upstream', input: Pick<Annotate, 'sessionId'>): Promise<unknown> };
  readonly chat: Pick<RpcHandlerMap, 'chat.open' | 'chat.send'>;
  readonly recordsDir: string;
  readonly inspect?: InspectOptions;
}

/** Terminal colour and cursor escapes, which mean nothing in a chat. */
const ANSI = /\u001B\[[0-9;?]*[ -/]*[@-~]/g;
const CATEGORY = { layout: 'Layout', bug: 'Bug', performance: 'Performance', copy: 'Copy' } as const;

const NO_SHOT = 'no screenshot was captured (open in Relay’s Preview Browser or enable Live tab capture to include one)';
const BAD_SHOT = 'the captured image was invalid or exceeded the 2.5 MB limit';

const branchOf = (target: { branch?: string | null } | string | null | undefined): string => (typeof target === 'string' ? target : (target?.branch ?? ''));

function pinLine({ n, category, selector, rect, note }: WebAnnotation['pins'][number]): string {
  const where = selector ? `\`${selector}\`` : `\`${Math.round(rect.width)}×${Math.round(rect.height)}\` box`;
  return `${n}. **[${CATEGORY[category]}]** (${where}) — ${note.trim() || 'no note'}`;
}

function liveContext(input: WebAnnotation): string[] {
  const sections: [string, readonly string[] | undefined][] = [['Console errors', input.consoleErrors], ['Failed requests', input.networkErrors]];
  return sections.flatMap(([title, lines]) => (lines && lines.length > 0 ? ['', `**${title}**`, ...lines.map((line) => `- \`${line}\``)] : []));
}

function webMessage(input: WebAnnotation, target: string, fallbackReason: string | null): string {
  const { width, height } = input.viewport;
  const header = `**Preview annotation** · \`${input.route}\` · \`${width}×${height}\`${target === '' ? '' : ` · branch \`${target}\``}`;
  const note = fallbackReason === null ? [] : ['', `_No screenshot: ${fallbackReason}. The callouts above are the owner's own._`];
  return [header, '', ...input.pins.map(pinLine), ...liveContext(input), ...note].join('\n');
}

function consoleMessage(input: ConsoleAnnotation, target: string): string {
  const meta = [
    input.command ? `command \`${input.command}\`` : '', target === '' ? '' : `branch \`${target}\``,
    input.exitCode === undefined || input.exitCode === null ? '' : `exit ${input.exitCode}`,
  ].filter((part) => part !== '');
  const body = input.lines.map((line) => line.replace(ANSI, '')).join('\n');
  return [
    `**Console annotation** · ${input.tag} · lines ${input.fromLine}–${input.toLine}${meta.length > 0 ? ` · ${meta.join(' · ')}` : ''}`,
    ...(input.note.trim() === '' ? [] : ['', input.note.trim()]),
    '', '```', body.replaceAll('```', "'''"), '```',
  ].join('\n');
}

function checked(input: Annotate): void {
  if (input.kind === 'web') {
    if (input.pins.length < 1 || input.pins.length > ANNOTATE_LIMITS.pins) throw new Error(`An annotation has 1 to ${ANNOTATE_LIMITS.pins} callouts`);
  } else if (input.lines.length < 1 || input.lines.length > ANNOTATE_LIMITS.consoleLines || input.toLine < input.fromLine) {
    throw new Error(`A console selection is 1 to ${ANNOTATE_LIMITS.consoleLines} lines, from the first to the last`);
  }
}

async function checkAnnotationPreview(conn: PreviewPlaces['conn'], bridge: PreviewPlaces['bridge'], input: Annotate): Promise<void> {
  const { sessionId } = input;
  if (sessionId !== undefined) {
    assertChatOpenToChange(conn, sessionId);
    if (pairingFolder(conn, sessionId) === null) throw new Error('This chat has no live pairing workspace');
  } else if (input.kind === 'console') return;

  const preview = await bridge.preview('upstream', sessionId === undefined ? {} : { sessionId }) as Upstream;
  if (input.kind === 'web' && (preview?.surface !== 'web' || preview.upstream === null)) {
    throw new Error('The preview is not running a web page to annotate');
  }
}

export function previewHandlers({ conn, bridge, chat, recordsDir, inspect }: PreviewPlaces): Pick<RpcHandlerMap, 'preview.annotate'> {
  return {
    'preview.annotate': async (input): Promise<RpcOutput<'preview.annotate'>> => {
      checked(input);
      await checkAnnotationPreview(conn, bridge, input);
      let text: string;
      let shot: { screenshotPath: string | null; absolutePath: string | null } = { screenshotPath: null, absolutePath: null };
      if (input.kind === 'web') {
        // Never a headless capture: it would show the page logged out of whatever the owner's own session reached.
        const live = input.screenshotDataUrl === undefined ? null : await saveClientAnnotatedScreenshot(recordsDir, input.screenshotDataUrl, inspect);
        if (live !== null) shot = live;
        const missing = input.screenshotDataUrl === undefined ? NO_SHOT : BAD_SHOT;
        text = webMessage(input, branchOf(input.target), live === null ? missing : null);
      } else text = consoleMessage(input, branchOf(input.target));
      const sessionId = input.sessionId ?? (await chat['chat.open']({ kind: 'lead' })).sessionId;
      await chat['chat.send'](new AnnotationMessage(sessionId, text, shot.absolutePath === null ? [] : [shot.absolutePath]));
      return { sessionId, screenshotPath: shot.screenshotPath, messageSent: true };
    },
  };
}
