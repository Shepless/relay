import type { Look } from '../shared/contracts/adding';

// How a project runs, read from its compose files and Makefile (moved from `look.ts`).

export const COMPOSE_NAMES = /^(docker-)?compose(\.[\w-]+)?\.ya?ml$/;
const DATA_IMAGE = /(^|\/)(postgres|postgis|mysql|mariadb|mongo)(:|$)/;

/** A compose file read line by line: its `name:`, its services with the ports they publish, its secrets' files, a database service. */
export function composeOf(file: string, text: string): Look['compose'][number] {
  const lines = text.replace(/\r\n/g, '\n').split('\n');
  let top = '';
  let service = '';
  let inPorts = false;
  let secret = '';
  const out: Look['compose'][number] = { file, name: null, services: [], ports: [], secrets: [], data: null };
  for (const raw of lines) {
    if (!raw.trim() || raw.trim().startsWith('#')) {
      continue;
    }
    const indent = raw.length - raw.trimStart().length;
    const line = raw.trim();
    if (indent === 0) {
      top = line.replace(/:.*$/, '');
      const name = /^name:\s*["']?([^"'\s#]+)/.exec(line);
      if (name) {
        out.name = name[1];
      }
      service = '';
      continue;
    }
    if (top === 'services') {
      if (indent <= 2 && /^[\w.-]+:\s*$/.test(line)) {
        service = line.slice(0, -1);
        out.services.push(service);
        inPorts = false;
        continue;
      }
      if (/^ports:\s*$/.test(line)) {
        inPorts = true;
        continue;
      }
      if (/^[\w-]+:/.test(line)) {
        inPorts = false;
        const image = /^image:\s*["']?([^"'\s]+)/.exec(line);
        if (image && DATA_IMAGE.test(image[1]) && !out.data) {
          out.data = service;
        }
        continue;
      }
      if (inPorts && line.startsWith('-')) {
        const value = line.replace(/^-\s*/, '').replace(/^["']|["']$/g, '');
        const port = /^(?:[\d.]+:)?(?:\$\{(\w+)(?::?-(\d+))?\}|(\d+)):\d+/.exec(value);
        const number = port ? Number(port[2] ?? port[3]) : NaN;
        if (port && number) {
          out.ports.push({ service, port: number, variable: port[1] ?? null });
        }
      }
    } else if (top === 'secrets') {
      if (indent <= 2 && /^[\w.-]+:\s*$/.test(line)) {
        secret = line.slice(0, -1);
        continue;
      }
      const from = /^file:\s*["']?([^"'\s]+)/.exec(line);
      if (from && secret) {
        out.secrets.push(from[1].replace(/^\.\//, ''));
      }
    }
  }
  return out;
}

/** A Makefile's targets, in its order, with the help it gives each (`target: ## help`, or a `##` line just above). */
export function makeOf(text: string): { targets: Look['make']; notes: string[] } {
  const targets: Look['make'] = [];
  const notes: string[] = [];
  let above: string | null = null;
  for (const raw of text.replace(/\r\n/g, '\n').split('\n')) {
    const target = /^([A-Za-z0-9][\w.-]*)\s*:(?!=)[^#\n]*(?:##\s*(.*))?$/.exec(raw);
    if (target && target[1] !== '.PHONY' && !target[1].includes('%')) {
      if (!targets.some((one) => one.name === target[1])) {
        targets.push({ name: target[1], help: target[2]?.trim() || above });
      }
      above = null;
      continue;
    }
    const help = /^##\s*(.+)$/.exec(raw.trim());
    above = help ? help[1].trim() : null;
    // (a line that says an order to do things in: what the owner is told a guess was made from)
    const said = raw.replace(/^\s*@?(echo|printf)\s+/, '').replace(/^\s*#+\s*/, '').replace(/^["']|["']$/g, '').trim();
    if (/\bfirst\b/i.test(said) && /\bthen\b/i.test(said) && said.length < 200 && !notes.includes(said)) {
      notes.push(said);
    }
  }
  return { targets, notes };
}
