// The owner's morning, scripted (docs/plans/performance.md, "Owner's morning, 2026-11-30"): runs it once on the
// compiled engine (`npm run compile-tests` first) and prints what it cost as JSON.
//   node scripts/morning.mjs [chats] [toolCalls] [firstMessageKb]
import { createRequire } from 'node:module';
import * as path from 'node:path';
import { fileURLToPath } from 'node:url';

const here = path.dirname(fileURLToPath(import.meta.url));
const require = createRequire(import.meta.url);
const { ownersMorning } = require(path.join(here, '..', 'out', 'app', 'morningBench.js'));
const [chats, toolCalls, firstMessageKb] = process.argv.slice(2).map(Number);
const measures = await ownersMorning({ chats: chats || undefined, toolCalls: toolCalls || undefined, firstMessageKb: firstMessageKb || undefined });
console.log(JSON.stringify(measures, null, 2));
process.exit(0);
