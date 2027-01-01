// Lead's `workspace` tool: the owner's pairing-workspace controls through the one `git.workspace` procedure. Listing,
// starting and reading a diff run at once; a hand-off or discard is put to the owner as a card (`approval-tools.ts`).
import type { RpcHandlerMap } from '@relay-v3/contract';
import type { ToolParts } from './actions';
import { idOf, optionalId, optionalText, type Args } from './pipeline-tools';

type Procedures = Pick<RpcHandlerMap, 'git.workspace'>;

/** The title of the workspace of the chat `args` name, refused unless it is still being worked in: what a hand-off or discard card names. */
export async function workingWorkspaceTitle(procedures: Procedures, args: Args): Promise<string> {
  const sessionId = idOf(args, 'sessionId', 'session');
  const answer = await procedures['git.workspace']({ op: 'list' });
  const found = answer.op === 'list' ? answer.workspaces.find((each) => each.sessionId === sessionId) : undefined;
  if (!found) throw new Error('This chat has no pairing workspace');
  if (found.state === 'handed_to_lead') throw new Error('This chat’s workspace is locked while Lead reviews it');
  if (found.state !== 'working') throw new Error(`This chat’s workspace was already ${found.state === 'handed_off' ? 'handed off' : 'discarded'}`);
  return found.title;
}

export function workspaceTools(procedures: Procedures): ToolParts {
  return {
    workspace: {
      list: () => procedures['git.workspace']({ op: 'list' }),
      start: (args) => {
        const sessionId = optionalId(args, 'sessionId', 'session');
        const title = optionalText(args, 'title');
        const prompt = optionalText(args, 'prompt');
        const milestoneId = optionalId(args, 'milestoneId', 'milestone');
        const sliceId = optionalId(args, 'sliceId', 'slice');
        return procedures['git.workspace']({
          op: 'start', ...(sessionId === undefined ? {} : { sessionId }),
          ...(title === undefined ? {} : { title }), ...(prompt === undefined ? {} : { prompt }),
          ...(milestoneId === undefined ? {} : { milestoneId }), ...(sliceId === undefined ? {} : { sliceId }),
        });
      },
      diff: (args) => {
        const path = optionalText(args, 'path');
        return procedures['git.workspace']({
          op: 'diff', sessionId: idOf(args, 'sessionId', 'session'),
          ...(path === undefined ? {} : { path }), ...(args.fullFile === undefined ? {} : { fullFile: args.fullFile === true }),
        });
      },
    },
  };
}
