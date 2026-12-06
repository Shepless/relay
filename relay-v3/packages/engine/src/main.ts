// The `relay-engine` program: opens its project's store and tells the server it is ready.
import { LIFECYCLE_STATES } from '@relay-v3/contract';
import { openDatabase } from '@relay-v3/storage';
import { join } from 'node:path';
import { parseEngineArgs } from './index';

const { projectDir } = parseEngineArgs(process.argv.slice(2));
const db = openDatabase(join(projectDir, 'project.db'));
process.send?.({ type: 'ready', states: LIFECYCLE_STATES.length });
process.on('disconnect', () => db.close());
