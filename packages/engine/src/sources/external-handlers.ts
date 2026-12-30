// The `external.items` and `external.react` procedures: the one way the web app and Lead reach the project's GitHub Issues,
// Work Source settings and pull-request alerts. Until GitHub is wired in, every call answers an honest `unsupported`
// fault (a valid answer to every op), never a throw, so the window and Lead already speak the final contract.
import type { RpcHandlerMap, RpcOutput } from '@relay-v3/contract';

type Handlers = Pick<RpcHandlerMap, 'external.items' | 'external.react'>;

const UNSUPPORTED: Extract<RpcOutput<'external.react'>, { op: 'fault' }> = {
  op: 'fault', fault: { code: 'unsupported', message: 'GitHub Issues and pull-request alerts are not available in this version of Relay yet.' },
};

export function externalHandlers(): Handlers {
  return {
    'external.items': () => Promise.resolve(UNSUPPORTED),
    'external.react': () => Promise.resolve(UNSUPPORTED),
  };
}
