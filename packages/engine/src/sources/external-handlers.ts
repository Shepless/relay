// The `external.items` and `external.react` procedures: the one way the web app and Lead reach the project's GitHub Issues,
// Work Source settings and pull-request alerts. Each op is one call to `GithubActions`; a failure of GitHub is an answer
// (`fault`), never a throw.
import type { RpcHandlerMap } from '@relay-v3/contract';
import type { GithubActions } from '../external/github-actions';

type Handlers = Pick<RpcHandlerMap, 'external.items' | 'external.react'>;

export function externalHandlers(github: GithubActions): Handlers {
  return {
    'external.items': async (input) => {
      switch (input.op) {
        case 'settings_get': return { op: 'settings', settings: github.settings() };
        case 'settings_set': return { op: 'settings', settings: github.setSettings(input) };
        case 'list': return github.list(input);
        case 'inspect': return github.inspect(input.remoteId);
        case 'import': return github.importIssue(input);
        case 'links': return github.linksFor(input);
        case 'unlink': return github.unlink(input.linkId);
      }
    },
    'external.react': (input) => github.reactToPullAlert(input),
  };
}
