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
      'git log --oneline -5', 'git --no-pager log -3', 'git status', 'git branch -a', 'git tag -l', 'git remote', 'cat package.json', 'uptime',
      'ps aux | grep node', 'ps -Af', 'top -bn1 | head -20', 'ip -br a', 'ip route', 'find . -name app.log -type f', 'nvidia-smi --query-gpu=name,memory.used --format=csv',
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

  test('everyday server checks still run without asking', () => {
    for (const c of [
      'docker ps', 'docker ps -a', 'docker compose ls', 'docker compose ps', 'docker logs --tail 100 argus', 'systemctl status nginx', 'systemctl --no-pager status nginx -l',
      'journalctl -u nginx -n 50 --no-pager', 'df -h', 'free -h', 'uptime', 'uname -a', 'ls -la /opt', 'cat /var/log/syslog', 'head -n 20 README.md', 'head -20 README.md',
      'tail -n 50 app.log', 'git status', 'git log -n 10 --oneline', 'git diff', 'git diff --stat', 'git diff HEAD~1', 'git diff A..B', 'git diff path/to/file', 'zpool status', 'zfs list', 'grep -n error /var/log/nginx/error.log',
      'ps -Ao pid,comm', 'ps axww', 'cat /proc/meminfo', 'du -sh /opt', 'journalctl -b -1 -n 20',
    ]) { assert.ok(isReadOnly(c), `read-only: ${c}`); }
  });

  test('the bypasses from the second security review ask first', () => {
    for (const c of [
      'git diff -U --output=docker-compose.yml', 'git diff -U foo', 'git diff --no-index /dev/null /opt/app', 'git remote -v',
      'journalctl -n --rotate', 'journalctl -n --vacuum-time=1s', 'journalctl --lines --vacuum-time=1s', 'journalctl -u nginx -I --rotate', 'journalctl -n abc',
      'tree -Lo 1 /tmp/x', 'tree -L1o /tmp/x', 'tree -Io x /tmp/x', 'tree -L -o /tmp/x',
      'ps -auxe', 'ps -xe', 'ps -e -x', 'ps -egax', 'ps e', 'ps auxe', 'ps -ef', 'ps -eo pid,comm', 'ps aux e', 'ps -ef -o pid,args', 'ps -efo args', 'ps -e -u -1234', 'ps -A -u -1234',
      'git diff /home/user /mnt', 'diff -N /srv/app /mnt', 'rg -N . /etc/ssl/private', 'rg -n foo src', 'cat .env_local', 'cat .env-prod',
      'cat //proc/1/cmdline', 'cat /proc//1/cmdline', 'cat /proc/./self/maps', 'cat ../proc/1/cmdline', 'cat /proc/self/../1/cmdline',
      'cat prod.env', 'cat stack.env', 'cat .envrc', 'cat ~/.config/gh/hosts.yml', 'cat auth.json', 'grep -rn DB_ .', 'grep -R x .', 'rg --hidden --no-ignore x .', 'rg -uu x .',
      'diff -rN . /tmp/empty', 'cat\u00a0/etc/hosts', 'cat \'a\'\u00a0b',
    ]) { assert.ok(!isReadOnly(c), `asks: ${JSON.stringify(c)}`); }
    for (const c of [
      'git diff -U5', 'git remote', 'journalctl -u nginx -n 50 --no-pager', 'journalctl --lines=all', 'tree -L 2 /opt', 'tree -a -I node_modules', 'ps aux', 'ps -Af', 'ps aux 1234',
      'ps -Ao pid,comm', 'ps -u root', 'cat /proc/meminfo', 'cat /proc/loadavg', 'grep -n foo README.md',
    ]) { assert.ok(isReadOnly(c), `read-only: ${c}`); }
  });

  test('the bypasses from issue #2 ask first', () => {
    for (const c of [
      // adjacent quoted segments
      'git diff --out"put=/tmp/x"', "rg '--pre''=sh' x", '\'cat\'"" /etc/hosts', "'--ou''tput=/tmp/x'", 'git diff --output""=/tmp/x', "rg --pre'=''sh' x", 'cat "a"b',
      'cat a\u0000b', 'cat a\tb',
      // GNU long-option abbreviations
      'sort --ou=/tmp/x f', 'sort --comp=sh f', 'journalctl --rot', 'git log --out=/tmp/x', 'git diff --out=/tmp/x', 'rg --pr=sh x', 'tree -o /tmp/x', 'journalctl --vac=1s',
      // environment disclosure
      'ps auxe', 'ps e', 'ps axwwwe', 'ps -ef e', 'docker top c auxe', 'docker top c', 'docker compose top', 'cat /proc/1/environ', 'cat /proc/self/environ', 'cat /proc/1/cmdline',
      // network tools
      'dig example.com', 'ping -c 1 1.1.1.1', 'nslookup example.com',
      // writes through read tools
      'file -C -m /tmp/magic', 'file --compile x', 'file --magic-file=/tmp/m x', 'tree -o /tmp/out', 'sort -o /tmp/out', 'sort -T /tmp f',
      // credential and history paths
      'cat ~/.ssh/id_rsa', 'cat ~/.ssh/config', 'cat /opt/argus/.env', 'cat .env.production', 'tail ~/.zsh_history', 'head ~/.aws/credentials', 'rg secret /opt/argus/.env',
      'cat ../../.aws/config', 'cat ~/.kube/config', 'cat ~/.docker/config.json', 'cat ~/.npmrc', 'cat ~/.git-credentials', 'cat ~/.bash_history', 'cat /etc/ssl/server.key',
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
