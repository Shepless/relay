// The `relay-server` program: one per host.
import { openDatabase } from '@relay-v3/storage';
import { mkdirSync } from 'node:fs';
import { createServer } from 'node:http';
import { homedir } from 'node:os';
import { dirname, join } from 'node:path';
import { handleRequest } from './index';

const globalDbPath = process.env['RELAY_GLOBAL_DB'] ?? join(homedir(), '.relay-v3', 'global.db');
const port = Number(process.env['PORT'] ?? 8080);

let db;
try {
  mkdirSync(dirname(globalDbPath), { recursive: true });
  db = openDatabase(globalDbPath);
} catch (error) {
  process.stderr.write(`relay-server: cannot open ${globalDbPath}: ${error instanceof Error ? error.message : String(error)}\n`);
  process.exit(1);
}
const store = db;
createServer((req, res) => handleRequest(store, req, res)).listen(port, () => {
  process.stdout.write(`relay-server listening on ${port}\n`);
});
