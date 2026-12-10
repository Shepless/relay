// Linted as if it sat in each package that may not import the engine: only the engine's own IPC peers may start it.
import { parseEngineArgs } from '@relay-v3/engine';

export const args = parseEngineArgs(['--project-dir', '/p']);
