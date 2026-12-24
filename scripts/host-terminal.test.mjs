// The raw-host terminal's guards: the proxy refuses another site's WebSocket, holds Access tokens to the rules of
// packages/server/src/auth/cloudflare.ts, and the installer leaves the access-control config owned by root.
// Needs python3 and bash; `cryptography` is stubbed, so claims and key loading are tested but no signature is.
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { after, test } from 'node:test';
import { fileURLToPath } from 'node:url';

const scripts = path.dirname(fileURLToPath(import.meta.url));
const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'relay-term-'));
after(() => fs.rmSync(tmp, { recursive: true, force: true }));

const LOAD_PROXY = `
import asyncio, importlib.util, json, sys, types
for name in ("cryptography", "cryptography.exceptions", "cryptography.hazmat", "cryptography.hazmat.primitives",
             "cryptography.hazmat.primitives.asymmetric"):
    sys.modules[name] = types.ModuleType(name)
sys.modules["cryptography.exceptions"].InvalidSignature = Exception
sys.modules["cryptography.hazmat.primitives"].hashes = types.SimpleNamespace(SHA256=lambda: None)
asym = sys.modules["cryptography.hazmat.primitives.asymmetric"]
asym.padding = types.SimpleNamespace(PKCS1v15=lambda: None)
asym.rsa = types.SimpleNamespace(RSAPublicKey=object)
spec = importlib.util.spec_from_file_location("proxy", sys.argv[1])
mod = importlib.util.module_from_spec(spec)
spec.loader.exec_module(mod)
`;

/** Starts the proxy over a fake ttyd and prints, per case, [status, whether the request reached ttyd]. */
const DRIVER = `${LOAD_PROXY}
class Admit:
    async def verify_headers(self, headers):
        return True, "owner"

async def main():
    reached = []
    async def ttyd(reader, writer):
        reached.append(await reader.readuntil(b"\\r\\n\\r\\n"))
        writer.write(b"HTTP/1.1 101 Switching Protocols\\r\\n\\r\\n")
        await writer.drain()
        writer.close()
    await asyncio.start_unix_server(ttyd, sys.argv[2])
    proxy = mod.HostTerminalProxy("127.0.0.1", 0, sys.argv[2], Admit())
    host, port = await proxy.start()
    results = []
    for origin in json.loads(sys.argv[3]):
        reached.clear()
        reader, writer = await asyncio.open_connection(host, port)
        lines = ["GET /terminal/ws HTTP/1.1", "Host: relay.example", "Upgrade: websocket", "Connection: Upgrade"]
        if origin is not None:
            lines.append("Origin: " + origin)
        writer.write(("\\r\\n".join(lines) + "\\r\\n\\r\\n").encode())
        writer.write_eof()
        status = (await reader.read()).split(b" ")[1]
        results.append([int(status), bool(reached)])
        writer.close()
    await proxy.stop()
    print(json.dumps(results))

asyncio.run(main())
`;

/** Prints whether each claim set is admitted, then [admitted, key loads so far] along a timeline of key lookups. */
const ACCESS_DRIVER = `${LOAD_PROXY}
import base64
clock = [1000.0]
mod.time = types.SimpleNamespace(time=lambda: clock[0], monotonic=lambda: clock[0])
part = lambda value: base64.urlsafe_b64encode(json.dumps(value).encode()).decode().rstrip("=")
claims = {"iss": "https://team.example.com", "aud": ["aud"], "sub": "owner-1", "email": "Owner@Example.com", "exp": 1001}
loads, served = [], {}

def fetch():
    loads.append(clock[0])
    if served.get("down"):
        raise RuntimeError("down")
    return {kid: types.SimpleNamespace(verify=lambda *a: None) for kid in served["kids"]}

def verifier():
    v = mod.CfAccessVerifier("team.example.com", "aud", ["owner@example.com"])
    v._fetch_jwks_sync = fetch
    return v

async def admits(v, payload, kid="k1"):
    token = ".".join([part({"alg": "RS256", "kid": kid}), part(payload), "c2ln"])
    return (await v.verify_headers({"cf-access-jwt-assertion": token}))[0]

async def main():
    served["kids"] = ["k1"]
    v = verifier()
    results = [await admits(v, {**claims, **change}) for change in json.loads(sys.argv[2])]
    results.append(await admits(v, {k: x for k, x in claims.items() if k != "sub"}))

    loads.clear()
    v = verifier()
    timeline = []
    async def look(at, kid, down=False, kids=("k1",)):
        clock[0] = at
        served.update(down=down, kids=list(kids))
        timeline.append([await admits(v, {**claims, "exp": at + 1}, kid), len(loads)])
    await look(2000, "k1", down=True)
    await look(2059, "k1")
    await look(2060, "k1")
    await look(9000, "k1", down=True)
    await look(9000, "k2", down=True)
    await look(9059, "k2", kids=("k2",))
    await look(9060, "k2", kids=("k2",))
    await look(9061, "k1")
    print(json.dumps([results, timeline]))

asyncio.run(main())
`;

test('the terminal proxy judges Access claims and refetches keys as the server does', () => {
  const admitted = [{}, { nbf: 1000 }, { email: 'OWNER@EXAMPLE.COM' }, { aud: 'aud' }];
  const refused = [
    { exp: 1000 }, { exp: true }, { exp: '2000' }, { nbf: 1001 }, { nbf: null }, { sub: 7 },
    { email: ' owner@example.com ' }, { email: 42 }, { iss: 'https://team.example.com/' }, { aud: ['other'] },
  ];
  const run = spawnSync('python3', ['-I', '-B', '-c', ACCESS_DRIVER, path.join(scripts, 'server', 'host-terminal-proxy.py'),
    JSON.stringify([...admitted, ...refused])], { encoding: 'utf8', timeout: 20_000 });
  assert.equal(run.status, 0, run.stderr);
  const [results, timeline] = JSON.parse(run.stdout);
  // The last result is the token with no `sub` at all.
  assert.deepEqual(results, [...admitted.map(() => true), ...refused.map(() => false), false]);
  assert.deepEqual(timeline, [
    [false, 1], [false, 1], // a failed load is not retried within 60 s
    [true, 2], [true, 2], // then it is, and a known key is never refetched
    [false, 3], [false, 3], // an unknown key refetches once, and a failure keeps the cached keys
    [true, 4], [false, 4], // the next load replaces the key set, so a rotated-out key is refused
  ]);
});

test('the terminal proxy upgrades only its own origin (or none) and refuses any other with 403', () => {
  const own = [null, 'https://relay.example', 'https://RELAY.example:443'];
  const foreign = ['https://evil.example', 'https://relay.example.evil.example', 'https://relay.example:8443', 'null'];
  const run = spawnSync('python3', ['-I', '-B', '-c', DRIVER, path.join(scripts, 'server', 'host-terminal-proxy.py'),
    path.join(tmp, 'ttyd.sock'), JSON.stringify([...own, ...foreign])], { encoding: 'utf8', timeout: 20_000 });
  assert.equal(run.status, 0, run.stderr);
  assert.deepEqual(JSON.parse(run.stdout), [...own.map(() => [101, true]), ...foreign.map(() => [403, false])]);
});

test('the installer leaves the access-control directory and env file owned by root, not the shell account', () => {
  const source = fs.readFileSync(path.join(scripts, 'install-host-terminal.sh'), 'utf8');
  const start = source.indexOf('echo "==> Installing host-terminal proxy and config..."');
  const end = source.indexOf('echo "==> Installing and starting systemd services..."');
  assert.ok(start >= 0 && end > start, 'the config install step is missing');
  // Only that step runs, with every command that changes the host replaced by a logger.
  // `install` also drains a piped stdin as the real one does; otherwise `printf` can die of SIGPIPE under pipefail.
  const stubs = `install() { echo install "$*"; case "$*" in *" /dev/stdin "*) cat >/dev/null ;; esac; }
    chown() { echo chown "$*"; }
    chmod() { echo chmod "$*"; }`;
  const run = spawnSync('bash', ['-c', `set -euo pipefail\n${stubs}\n${source.slice(start, end)}`], {
    encoding: 'utf8', env: { ...process.env, TERM_USER: 'shell-user', ENV_CONTENT: 'A=1', PROXY_SRC: '/nowhere' },
  });
  assert.equal(run.status, 0, run.stderr);
  const config = run.stdout.split('\n').filter((line) => line.includes('/etc/relay-host-terminal'));
  assert.deepEqual(config, [
    'install -d -m 0755 -o root -g root /etc/relay-host-terminal',
    'install -m 0640 -o root -g root /dev/stdin /etc/relay-host-terminal/env',
  ]);
});
