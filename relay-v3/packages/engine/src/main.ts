// The `relay-engine` program: owns its project's `project.db`, answers the server over IPC through one
// `EngineSession`, and exits once the session has drained and closed the database.
import { BlobStore, openProjectDatabase, RoadmapExporter } from '@relay-v3/storage';
import { join } from 'node:path';
import { EngineSession, parseEngineArgs } from './index';

const ENGINE_VERSION = '3.0.0';

const fail = (what: string) => (error: unknown): void => {
  console.error(`relay-engine: ${what}:`, error);
};

const { projectDir } = parseEngineArgs(process.argv.slice(2));
const conn = openProjectDatabase(join(projectDir, 'project.db'));
const session = new EngineSession({
  conn,
  blobs: new BlobStore(join(projectDir, 'blobs')),
  // The engine is given only the project folder: its knowledge packs are kept in it, checked against it.
  knowledge: { dir: join(projectDir, 'knowledge'), repoDir: projectDir },
  exporter: new RoadmapExporter(conn, join(projectDir, 'records'), fail('exporting the records')),
  // Once the server has gone, `process.send` throws: what it would have been told is dropped, and the drain still closes.
  send: (message) => {
    if (process.connected) process.send?.(message);
  },
  version: ENGINE_VERSION,
  onClosed: () => {
    if (process.connected) process.disconnect();
  },
});

process.on('message', (message) => void session.receive(message).catch(fail('handling a server message')));
// The server went away without a drain: still leave the database and records complete.
process.on('disconnect', () => void session.drain().catch(fail('draining')));
