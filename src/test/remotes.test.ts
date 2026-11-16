import * as assert from 'assert';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as nodePath from 'node:path';
import { isReadOnly, loadRemotes, saveRemote } from '../remotes/Remotes';

suite('Remote servers', () => {
  test('commands that only look run without asking', () => {
    for (const c of [
      'docker compose ps', 'docker compose logs --since 10m backend', 'docker ps -a', 'docker logs wan-backend --tail 200',
      'systemctl status nginx', 'journalctl -u relay --since "1 hour ago"', 'df -h && free -m', 'ls -la /opt/wan-editor',
      'tail -n 100 logs/app.log | grep -i error', 'curl -s localhost:8000/health', 'curl -sS -X GET http://localhost:8000/api/status',
      'git log --oneline -5', 'cat package.json', 'uptime', 'ps aux | grep node', 'docker compose logs backend 2>&1 | tail -50', 'top -bn1 | head -20',
    ]) { assert.ok(isReadOnly(c), `read-only: ${c}`); }
  });

  test('anything that changes something, or that this check cannot read, asks first', () => {
    for (const c of [
      'docker compose restart backend', 'docker compose up -d', 'docker rm -f x', 'systemctl restart nginx', 'rm -rf /tmp/x', 'git pull',
      'echo hi > /tmp/x', 'cat a >> b', 'sed -i s/a/b/ f', 'find . -name "*.log" -delete', 'curl -X POST localhost/api/generate', 'curl -d x=1 host',
      'sudo journalctl', 'echo $(rm x)', 'ls `rm x`', 'cat .env', 'grep TOKEN config', 'npm install', 'tee /etc/x', 'ls | xargs rm', 'awk "{system(\\"rm x\\")}"',
      'docker compose', 'docker compose config', 'wget http://x/file',
    ]) { assert.ok(!isReadOnly(c), `asks: ${c}`); }
  });

  test('servers load from the shared file and a project one (project wins), with read-only as the default', () => {
    const root = fs.mkdtempSync(nodePath.join(os.tmpdir(), 'relay-remotes-'));
    const shared = nodePath.join(root, 'home.json');
    const project = nodePath.join(root, 'project.json');
    saveRemote(shared, { name: 'homeserver', ssh: 'home', policy: 'ask' });
    saveRemote(project, { name: 'homeserver', ssh: 'home', root: '/opt/wan-editor', notes: 'docker compose', policy: 'read-only' });
    fs.writeFileSync(nodePath.join(root, 'bad.json'), '{"x": {}}');
    const { remotes, errors } = loadRemotes([shared, project, nodePath.join(root, 'bad.json'), nodePath.join(root, 'missing.json')]);
    assert.deepStrictEqual({ ...remotes.get('homeserver'), file: undefined }, { name: 'homeserver', ssh: 'home', root: '/opt/wan-editor', notes: 'docker compose', policy: 'read-only', file: undefined });
    assert.strictEqual(errors.length, 1);
    assert.match(errors[0], /"x" has no ssh host/);
  });
});
