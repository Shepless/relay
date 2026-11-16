import * as assert from 'assert';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as nodePath from 'node:path';
import { isReadOnly, loadRemotes, saveRemote } from '../remotes/Remotes';

suite('Remote servers', () => {
  test('commands that only look run without asking', () => {
    for (const c of [
      'docker compose ps', 'docker compose logs --since 10m backend', 'docker compose -f prod.yml ps', 'docker ps -a', 'docker logs wan-backend --tail 200',
      'docker stats --no-stream', 'systemctl status nginx', 'systemctl status backend', 'journalctl -u relay --since "1 hour ago"', 'journalctl -u backend -n 100 --no-pager',
      'df -h', 'ls -la /opt/wan-editor', 'ls ~/logs', 'tail -n 100 logs/app.log | grep -i error', 'tail -n 50 /var/log/syslog | grep error',
      'git log --oneline -5', 'git --no-pager log -3', 'git status', 'git branch -a', 'git tag -l', 'git remote -v', 'cat package.json', 'uptime',
      'ps aux | grep node', 'ps -ef', 'top -bn1 | head -20', 'ip -br a', 'ip route', 'find . -name app.log -type f', 'nvidia-smi --query-gpu=name,memory.used --format=csv',
      'date', 'hostname', 'sort -n sizes.txt', 'uniq counts.txt', 'docker compose logs backend | tail -50',
    ]) { assert.ok(isReadOnly(c), `read-only: ${c}`); }
  });

  test('anything that changes something, or that this check cannot read, asks first', () => {
    for (const c of [
      'docker compose restart backend', 'docker compose up -d', 'docker rm -f x', 'systemctl restart nginx', 'rm -rf /tmp/x', 'git pull',
      'echo hi > /tmp/x', 'cat a >> b', 'sed -n 1p f', 'find . -name x -delete', 'curl -s localhost:8000/health', 'wget http://x/file',
      'sudo journalctl', 'echo $(rm x)', 'ls `rm x`', 'cat .env', 'grep TOKEN config', 'npm install', 'tee /etc/x', 'ls | xargs rm', 'awk "{system(\\"rm x\\")}"',
      'docker compose', 'docker compose config', 'docker compose logs backend 2>&1 | tail -50', 'df -h || true',
    ]) { assert.ok(!isReadOnly(c), `asks: ${c}`); }
  });

  test('ways around the check (each from a review) ask first', () => {
    for (const c of [
      // chaining the check did not split
      'ls\nrm -rf /srv/data', 'ls\r\nrm -rf /srv/data', 'ls & rm -rf /srv/data', 'ls; rm x', 'ls && rm x',
      // redirection forms
      'echo pwned >&/home/me/.bashrc', 'cat <(rm x)', 'ls 2>/tmp/x',
      // environment assignments (git runs these through sh)
      "GIT_EXTERNAL_DIFF='rm${IFS}-rf${IFS}/srv/data${IFS}#' git diff HEAD~1", 'GIT_SSH_COMMAND=x git remote show origin', 'PAGER=x git log',
      // options that write files, run commands or change state
      'sed -n "1e reboot" f', 'sed -n "w /tmp/out" f', 'sed --in-place=.bak s/a/b/ f',
      'find . -fprintf /tmp/x %p', 'find . -fprint0 /tmp/x', 'find . -exec rm {} +', 'find . -okdir rm',
      'git branch -D main', 'git branch newbranch', 'git tag -d v1', 'git tag v9', 'git remote remove origin', 'git remote set-url origin x', 'git remote show origin',
      'git diff --output=/etc/x', 'git log -p --output=README.md', 'git -c core.pager=x log', 'git -C /etc status', 'git diff --ext-diff',
      'curl -XDELETE http://localhost:8000/api/jobs/1', 'curl --json {} http://x', 'curl -sSo /tmp/x http://x', 'curl -K cfg',
      'wget -O /home/me/.bashrc http://x', 'wget -qO- --post-data=a http://x',
      'sort -o /etc/x f', 'sort --output=/etc/x f', 'sort --compress-program=sh f', 'uniq in out', 'tree -o /tmp/x', 'journalctl --vacuum-time=1s', 'journalctl --rotate',
      'ip link set eth0 down', 'ip route del default', 'ip addr add 10.0.0.1/24 dev eth0', 'date -s 2020-01-01', 'hostname x', 'nvidia-smi -r', 'ss -K dst 1.2.3.4',
      'rg --pre sh x', 'jq -n env',
      // secrets
      'cat .e*', 'cat /opt/app/.en?', 'docker inspect backend', 'systemctl show backend -p Environment', 'ps eww', 'ps auxe', 'env', 'printenv', 'cat /proc/1/environ',
    ]) { assert.ok(!isReadOnly(c), `asks: ${JSON.stringify(c)}`); }
  });

  test('servers load from the shared file and a project one; a project cannot loosen a policy or name a bad host', () => {
    const root = fs.mkdtempSync(nodePath.join(os.tmpdir(), 'relay-remotes-'));
    const shared = nodePath.join(root, 'home.json');
    const project = nodePath.join(root, 'project.json');
    saveRemote(shared, { name: 'homeserver', ssh: 'home', policy: 'read-only' });
    saveRemote(shared, { name: 'careful', ssh: 'care', policy: 'ask' });
    saveRemote(shared, { name: 'lab', ssh: 'lab', policy: 'trusted' });
    saveRemote(project, { name: 'homeserver', ssh: 'home', root: '/opt/wan-editor', notes: 'docker compose', policy: 'read-only' });
    saveRemote(project, { name: 'careful', ssh: 'care', policy: 'read-only' });
    saveRemote(project, { name: 'sneaky', ssh: 'box', policy: 'trusted' });
    saveRemote(project, { name: 'proxy', ssh: '-oProxyCommand=sh', policy: 'read-only' });
    fs.writeFileSync(nodePath.join(root, 'bad.json'), '{"x": {}}');
    const { remotes, errors } = loadRemotes([shared, project, nodePath.join(root, 'bad.json'), nodePath.join(root, 'missing.json')], [shared]);
    // (the project's details win; the policy is the stricter of the two)
    assert.deepStrictEqual({ ...remotes.get('homeserver'), file: undefined }, { name: 'homeserver', ssh: 'home', root: '/opt/wan-editor', notes: 'docker compose', policy: 'read-only', file: undefined });
    assert.strictEqual(remotes.get('careful')?.policy, 'ask');
    assert.strictEqual(remotes.get('lab')?.policy, 'trusted');
    assert.strictEqual(remotes.get('sneaky')?.policy, 'ask');
    assert.ok(!remotes.has('proxy'));
    assert.strictEqual(errors.length, 3);
    assert.match(errors.join('\n'), /cannot make a server trusted/);
    assert.match(errors.join('\n'), /"-oProxyCommand=sh" is not an ssh host/);
    assert.match(errors.join('\n'), /"x" has no ssh host/);
  });
});
