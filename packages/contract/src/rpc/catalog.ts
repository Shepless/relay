import type { Infer } from '../schema';
import { ARCHITECTURE_PROCEDURES } from './architecture';
import { CHAT_PROCEDURES } from './chat';
import { EFFICIENCY_PROCEDURES } from './efficiency';
import { EXTERNAL_PROCEDURES } from './external';
import { FILES_PROCEDURES } from './files';
import { GIT_PROCEDURES } from './git';
import { GLOBAL_PROCEDURES } from './global';
import { INBOX_PROCEDURES } from './inbox';
import { INTEGRATION_PROCEDURES } from './integrations';
import { PIPELINE_PROCEDURES } from './pipeline';
import { PREVIEW_PROCEDURES } from './preview';
import { PROJECT_PROCEDURES } from './project';
import { RELEASE_PROCEDURES } from './release';
import { ROADMAP_PROCEDURES } from './roadmap';
import { TERMINAL_PROCEDURES } from './terminal';
import { TRIGGER_PROCEDURES } from './triggers';
import { WORK_PROCEDURES } from './work';
import { WORKSPACE_PROCEDURES } from './workspace';

/** The one typed RPC catalog: every procedure the web app (and Lead's tools) may call, by `namespace.procedure`. */
export const RPC_CATALOG = {
  ...GLOBAL_PROCEDURES,
  ...ROADMAP_PROCEDURES,
  ...PIPELINE_PROCEDURES,
  ...CHAT_PROCEDURES,
  ...PREVIEW_PROCEDURES,
  ...RELEASE_PROCEDURES,
  ...EFFICIENCY_PROCEDURES,
  ...TERMINAL_PROCEDURES,
  ...TRIGGER_PROCEDURES,
  ...FILES_PROCEDURES,
  ...GIT_PROCEDURES,
  ...INTEGRATION_PROCEDURES,
  ...ARCHITECTURE_PROCEDURES,
  ...PROJECT_PROCEDURES,
  ...INBOX_PROCEDURES,
  ...WORKSPACE_PROCEDURES,
  ...WORK_PROCEDURES,
  ...EXTERNAL_PROCEDURES,
} as const;

type RpcCatalog = typeof RPC_CATALOG;

export type RpcName = keyof RpcCatalog;
export type RpcInput<N extends RpcName> = Infer<RpcCatalog[N]['input']>;
export type RpcOutput<N extends RpcName> = Infer<RpcCatalog[N]['output']>;

/** Serves one procedure: given its checked input, it answers with its output. */
export type RpcHandler<N extends RpcName> = (input: RpcInput<N>) => Promise<RpcOutput<N>>;

/** A handler for every procedure: one left out, or one with the wrong types, fails to compile. */
export type RpcHandlerMap = { readonly [N in RpcName]: RpcHandler<N> };
