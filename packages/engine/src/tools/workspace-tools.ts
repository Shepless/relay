// Lead's `workspace` tool: the owner's pairing-workspace controls through the one `git.workspace` procedure. Listing,
// starting (a new prototype's card joins Lead's turn) and reading a diff run at once; a hand-off or discard is put to the owner as a card (`approval-tools.ts`).
import type { RpcHandlerMap } from '@relay-v3/contract';
import type { ToolParts } from './actions';
import type { ToolCaller } from './server';
import { idOf, optionalId, optionalText, type Args } from './pipeline-tools';

type Procedures = Pick<RpcHandlerMap, 'git.workspace'>;

/** The title of the workspace of the chat `args` name, refused once handed off or discarded (one handed to Lead is not): what a hand-off or discard card names. */
export async function workingWorkspaceTitle(procedures: Procedures, args: Args): Promise<string> {
  const sessionId = idOf(args, 'sessionId', 'session');
  const answer = await procedures['git.workspace']({ op: 'list' });
  const found = answer.op === 'list' ? answer.workspaces.find((each) => each.sessionId === sessionId) : undefined;
  if (!found) throw new Error('This chat has no pairing workspace');
  if (found.state === 'handed_off' || found.state === 'discarded') throw new Error(`This chat’s workspace was already ${found.state === 'handed_off' ? 'handed off' : 'discarded'}`);
  return found.title;
}

/** A prototype just started, as its card names it. */
interface StartedPrototype {
  readonly sessionId: string;
  readonly title: string;
  readonly branch: string;
}

export function workspaceTools(procedures: Procedures, show: (caller: ToolCaller, made: StartedPrototype) => void): ToolParts {
  return {
    workspace: {
      list: () => procedures['git.workspace']({ op: 'list' }),
      start: async (args, caller) => {
        const sessionId = optionalId(args, 'sessionId', 'session');
        const title = optionalText(args, 'title');
        const prompt = optionalText(args, 'prompt');
        const milestoneId = optionalId(args, 'milestoneId', 'milestone');
        const sliceId = optionalId(args, 'sliceId', 'slice');
        const started = await procedures['git.workspace']({
          op: 'start', ...(sessionId === undefined ? {} : { sessionId }),
          ...(title === undefined ? {} : { title }), ...(prompt === undefined ? {} : { prompt }),
          ...(milestoneId === undefined ? {} : { milestoneId }), ...(sliceId === undefined ? {} : { sliceId }),
        });
        if (sessionId === undefined && started.op === 'start') {
          const answer = await procedures['git.workspace']({ op: 'list' });
          const made = answer.op === 'list' ? answer.workspaces.find((each) => each.sessionId === started.sessionId) : undefined;
          if (made) show(caller, { sessionId: made.sessionId, title: made.title, branch: made.branch });
        }
        return started;
      },
      diff: (args) => {
        const path = optionalText(args, 'path');
        return procedures['git.workspace']({
          op: 'diff', sessionId: idOf(args, 'sessionId', 'session'),
          ...(path === undefined ? {} : { path }), ...(args.fullFile === undefined ? {} : { fullFile: args.fullFile === true }),
          ...(typeof args.startLine === 'number' ? { startLine: args.startLine } : {}),
        });
      },
    },
  };
}
