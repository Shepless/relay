import * as assert from 'node:assert/strict';
import { changesFiles, decide, modeFor, readsOnly, relayTool } from './access';
import { dialectFor } from '../acp/dialects';

suite('What an agent may do', () => {
  test('one rule decides every permission request: read only is refused what changes files, auto is allowed, asks goes to the user', () => {
    const asked = (toolKind: string | undefined, title = 'Something') => ({ toolKind, title });
    // Read only: by the kind the tool gives...
    assert.deepEqual(['edit', 'delete', 'move', 'read', 'search', 'execute', 'fetch', 'think', 'other', 'switch_mode'].map((kind) => decide('read', asked(kind))), ['refuse', 'refuse', 'refuse', 'allow', 'allow', 'refuse', 'allow', 'allow', 'allow', 'allow']);
    // (a shell command is allowed only when it plainly only reads: "Something" is no such command)
    assert.deepEqual([decide('read', asked('execute', 'git diff')), decide('read', { toolKind: 'execute', title: 'Run a command', command: 'ls -la' }), decide('read', { toolKind: 'execute', title: 'ls', command: 'rm -rf x' })], ['allow', 'allow', 'refuse']);
    // ... and by the title when it gives none
    assert.deepEqual(['Edit a.txt', 'Write src/a.ts', 'Create a file', 'Delete it', 'Rename a.ts', 'git diff', 'report_done', 'Read a.ts'].map((title) => decide('read', asked(undefined, title))), ['refuse', 'refuse', 'refuse', 'refuse', 'refuse', 'allow', 'allow', 'allow']);
    // (a kind, when given, is believed over the title)
    assert.equal(changesFiles(asked('read', 'Edit a.txt')), false);
    assert.deepEqual(['edit', 'execute', undefined].map((kind) => decide('auto', asked(kind))), ['allow', 'allow', 'allow']);
    assert.deepEqual(['edit', 'read', undefined].map((kind) => decide('ask', asked(kind))), ['ask', 'ask', 'ask']);
  });

  test('one of Relay\'s own tools is known however the AI tool names it, and allowed at every level; nothing else passes as one', () => {
    const shapes = ['relay: roadmap_status', 'mcp__relay__roadmap_status', 'Run mcp_relay_roadmap_status', 'relay.roadmap_status', 'relay/roadmap_status', 'roadmap_status (relay MCP Server)', 'Relay: roadmap_status'];
    assert.deepEqual(shapes.map((title) => relayTool({ title, toolKind: 'other' })), shapes.map(() => 'roadmap_status'));
    for (const access of ['read', 'auto', 'ask'] as const) {
      assert.deepEqual(shapes.map((title) => decide(access, { title, toolKind: 'other' })), shapes.map(() => 'allow'), access);
      assert.equal(decide(access, { title: 'relay: slice_save' }), 'allow', `${access}: with no kind said`);
    }
    // (the tool's own name, where the AI tool gives it beside a title that says something else)
    assert.equal(relayTool({ title: 'Roadmap Status', toolName: 'mcp__relay__roadmap_status' }), 'roadmap_status');
    assert.equal(decide('ask', { title: 'Roadmap Status', toolName: 'mcp__relay__roadmap_status' }), 'allow');
    // Another server's tool, a name Relay's server does not have, a command or an edit titled like one: the level decides
    assert.deepEqual(
      [
        { title: 'argus: roadmap_status', toolKind: 'other' },
        { title: 'mcp__github__create_issue', toolKind: 'other' },
        { title: 'relay: rm_everything', toolKind: 'other' },
        { title: 'relay: roadmap_status', toolKind: 'execute' },
        { title: 'relay: slice_save', toolKind: 'edit' },
        { title: 'Run relay_status.sh' },
      ].map((asked) => [relayTool(asked), decide('ask', asked)]),
      [1, 2, 3, 4, 5, 6].map(() => [undefined, 'ask']),
    );
    assert.equal(decide('read', { title: 'relay: slice_save', toolKind: 'edit' }), 'refuse');
  });

  test('each AI tool\'s mode follows from the level, by that tool\'s table; never a planning mode', () => {
    const claude = ['default', 'acceptEdits', 'plan', 'auto', 'bypassPermissions'];
    const antigravity = ['default', 'accept-edits', 'auto', 'plan'];
    const codex = ['read-only', 'workspace-write', 'agent', 'agent-full-access'];
    const pick = (kind: string, offered: string[]) => (['read', 'auto', 'ask'] as const).map((access) => modeFor(access, dialectFor(kind), offered));
    assert.deepEqual(pick('claude', claude), ['default', 'auto', 'default']);
    // (Antigravity asks before it acts in "default" when its own setting says to; in "plan" it would first ask to write its plan)
    assert.deepEqual(pick('antigravity', antigravity), ['default', 'auto', 'default']);
    assert.deepEqual(pick('codex', codex), ['read-only', 'agent', 'read-only']);
    // A tool Relay has no table for: its own read-only mode if it has one, else the mode that asks
    assert.deepEqual(pick('generic', ['Plan', 'Default', 'Auto', 'Read-Only']), ['Read-Only', 'Auto', 'Default']);
    assert.deepEqual(pick('generic', ['plan', 'default']), ['default', undefined, 'default']);
    // A tool that offers none of them is left as it is
    assert.deepEqual(pick('generic', ['plan', 'yolo']), [undefined, undefined, undefined]);
    assert.deepEqual(pick('claude', []), [undefined, undefined, undefined]);
  });

  test('Claude Code has its own editing tools switched off for a read-only agent, since it cannot be relied on to ask', () => {
    const off = (options: { nativeSubagents: boolean; readOnly?: boolean }) => (dialectFor('claude').sessionMeta?.(options) as { claudeCode: { options?: { disallowedTools: string[] } } }).claudeCode.options?.disallowedTools;
    // (the connector and scheduling tools also switched off for it are proved in claude.test.ts)
    assert.deepEqual(off({ nativeSubagents: true, readOnly: true })?.slice(0, 4), ['Edit', 'Write', 'MultiEdit', 'NotebookEdit']);
    assert.deepEqual(off({ nativeSubagents: false, readOnly: true })?.slice(0, 6), ['Task', 'Agent', 'Edit', 'Write', 'MultiEdit', 'NotebookEdit']);
    assert.deepEqual([off({ nativeSubagents: true }), off({ nativeSubagents: false })], [undefined, ['Task', 'Agent']]);
  });

  test('a shell command is taken to only read when every command in it plainly only reads; anything else, or anything that cannot be read, writes', () => {
    const reads = [
      'ls -la',
      'ls -ld ~/WAN/a ~/WAN/b 2>&1; ls -la ~/WAN/*keys* 2>&1 | head -n 20; git log -n 6 --oneline',
      'find ~/WAN/generations -maxdepth 2 \\( -name "*anatomy-keys*" -o -name "*.kendoll.*" \\) 2>&1 | sort',
      'sed -n 1,80p a.ts',
      'grep -rn "a|b>c" src',
      'git status && git diff --stat',
      'git branch -a',
      'sqlite3 -readonly data/app.db "SELECT id FROM characters"',
      'M=/a/b; cat $M/x.md 2>/dev/null | head -150',
      'echo done >&2',
      'docker ps',
      'docker compose logs backend',
      // (the shell's own words around commands that only read: Lead's, refused on 2026-11-30)
      'for f in .relay/milestones/shot-keyframe-studio/*.md; do echo "== $f"; head -n 45 "$f"; done',
      'if [ -f a.txt ]; then cat a.txt; else ls; fi',
      'for f in a b\ndo\n  wc -l "$f"\ndone',
      // Compound reads (Lead on Antigravity, wan-editor, 2026-11-30 23:22: refused, and its turn ended on the refusal)
      'for f in .relay/milestones/shot-keyframe-studio/*.md; do echo "=== $f ==="; head -n 45 "$f"; done',
      'for f in a.md b.md; do wc -l "$f" && sed -n 1,20p "$f" | grep -n Outcome; done',
      'while read line; do echo "$line"; done < list.txt',
      'if [ -f a.md ]; then cat a.md; else echo none; fi',
      'ls *.md | while read f; do tail -n 5 "$f"; done',
      // (an input redirect's file, quoted, with what the shell reads in it)
      'cat < "a;b c.txt" | head -n 3',
      'while read l; do echo "$l"; done <\'my list.txt\'',
      'cat <&3',
    ];
    const writes = [
      'echo probe > made.txt',
      'ls >> out.txt',
      'mv "$GEN/raw_hunyuan_backups" "$GEN/raw_3d_backups"',
      'find "$GEN" -maxdepth 2 -name "*anatomy-keys*" -print -delete',
      'find . -name x -exec rm {} \\;',
      'sed -i s/a/b/ a.ts',
      'sed s/a/b/w out.txt a.ts',
      'sort -o a.txt a.txt',
      'cat $(echo a.txt)',
      'cat `ls`',
      'git commit -m x',
      'git branch -D old',
      'git checkout main',
      'sqlite3 data/app.db "DELETE FROM characters"',
      'echo a | tee a.txt',
      '/opt/homebrew/bin/blender -b -P polish.py',
      'python3 script.py',
      'set -euo pipefail\nGEN="$HOME/WAN/generations"\nmv a b',
      'rm -rf build',
      'xargs rm < list.txt',
      'echo "unclosed',
      '',
      // (a loop or a condition is checked command by command: one that writes inside it writes)
      'for f in *.md; do rm "$f"; done',
      'for f in *.md; do cat "$f" > all.txt; done',
      'for f in $(ls); do cat "$f"; done',
      'while true; do python3 x.py; done',
      'if true; then mv a b; fi',
      'for f in a; do cat "$f"; done > out.txt',
      'done rm',
      'for',
      // (a loop or a test is only as safe as what it runs)
      'for f in *.md; do rm "$f"; done',
      'for f in *.md; do sed -i s/a/b/ "$f"; done',
      'for f in $(ls); do cat "$f"; done',
      'while read f; do mv "$f" old/; done < list.txt',
      'if true; then echo x > a.txt; fi',
      'for f in *.md; do head "$f"; done > all.txt',
      'cat <> a.txt',
      // (an input redirect's file is read as the shell reads it: a quote in it never hides a command after it; the
      // first ran `rm -rf y` in bash while it was taken for two reads)
      'cat < "a;echo x" ; rm -rf y; echo \'"\' \\\'',
      'cat < \'a;echo x\' ; rm -rf y; echo "\'" \\"',
      'cat <> "a b.txt"',
      'cat < ; rm -rf y',
      'cat <| rm -rf y',
      'cat <',
      // git global config/hook/path overrides and diff/log/show output flags
      'git -c core.fsmonitor=sh status',
      'git -cuser.name=x status',
      'git --config-env=core.pager=PAGER log',
      'git --exec-path=/tmp/evil status',
      'git --git-dir=/tmp/evil status',
      'git -C /repo -c core.pager=sh diff',
      'git diff --output=/tmp/pwn',
      'git diff --output /tmp/pwn',
      'git log -o /tmp/pwn',
      'git show --output=/tmp/pwn',
      // sqlite3 dot-commands and -cmd/-init flags
      'sqlite3 -readonly data/app.db ".shell rm -rf /"',
      'sqlite3 -readonly data/app.db ".system id"',
      'sqlite3 -readonly data/app.db ".output /tmp/pwn"',
      'sqlite3 -readonly data/app.db "SELECT 1;\n.once /tmp/pwn"',
      'sqlite3 -readonly -cmd ".shell id" data/app.db "SELECT 1"',
      'sqlite3 -readonly -init /tmp/evil.sql data/app.db "SELECT 1"',
      'sqlite3 -readonly .shell id',
    ];
    assert.equal(readsOnly('sqlite3 -readonly ./app.db "SELECT 1"'), true);
    assert.equal(readsOnly('sqlite3 -readonly .relay/store.sqlite "SELECT 1"'), true);
    assert.deepEqual(reads.filter((line) => !readsOnly(line)), []);
    assert.deepEqual(writes.filter((line) => readsOnly(line)), []);
  });
});
