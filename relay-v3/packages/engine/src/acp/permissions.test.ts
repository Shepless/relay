import { expect, test } from 'vitest';
import { refusalOf } from './permissions';

const ran = (command: string): string | null => refusalOf({ toolCallId: 't', kind: 'execute', title: command, rawInput: { command } });
const allowedOf = (commands: readonly string[]) => commands.filter((command) => ran(command) === null);

test('git grep reads, but never writes a file nor opens matches in a program of its choosing', () => {
  const reads = ['git grep TODO', 'git grep -n "sliceStatusOf" -- packages', 'git -C /wt/1 --no-pager grep -il relay', 'git grep -e foo --count'];
  const writes = ['git grep --output=x TODO', 'git grep --output x TODO', 'git grep -O TODO', 'git grep -Ovim TODO', 'git grep -nO TODO',
    'git grep --open-files-in-pager=vim TODO', 'git grep --open-files-in-pager TODO', 'git grep --op=sh TODO', 'git grep --open=vim TODO',
    'git commit -m x', 'git push', 'git grep TODO > out.txt'];
  expect(allowedOf(reads)).toEqual(reads);
  expect(allowedOf(writes)).toEqual([]);
});

test('ss lists sockets, but never kills one, writes a diagnostics file or reads a filter file', () => {
  const reads = ['ss -tlnp', 'ss -tulnp', 'ss -an', 'ss -s', 'ss --tcp --listening --numeric --processes', 'ss -A tcp', 'ss -f inet -tn',
    'ss -tn state established "( dport = :7432 )"', 'ss -tlnp | grep 7432'];
  const writes = ['ss -K', 'ss -tK dst 10.0.0.1', 'ss state established -K', 'ss --kill', 'ss --kil', 'ss -D dump.bin', 'ss --diag=dump.bin',
    'ss -F filter', 'ss --filter=filter', 'ss -E', 'ss --events', 'ss -N other -tn', 'ss --net=other -tn'];
  expect(allowedOf(reads)).toEqual(reads);
  expect(allowedOf(writes)).toEqual([]);
});

test('sqlite3 runs SELECTs, .tables/.schema and reporting PRAGMAs, but never a PRAGMA that sets nor any other statement', () => {
  const reads = [
    'sqlite3 db "PRAGMA quick_check"', 'sqlite3 db "PRAGMA integrity_check"', 'sqlite3 db "PRAGMA foreign_key_check"', 'sqlite3 db "PRAGMA main.integrity_check(10)"',
    'sqlite3 db "PRAGMA table_info(slices)"', 'sqlite3 db "pragma index_list(\'slices\')"', 'sqlite3 db "PRAGMA database_list"', 'sqlite3 db "PRAGMA journal_mode"',
    'sqlite3 db "PRAGMA user_version"', 'sqlite3 db "PRAGMA schema_version"', 'sqlite3 db "PRAGMA page_count; PRAGMA page_size; PRAGMA freelist_count"',
    'sqlite3 -readonly db "SELECT count(*) FROM slices; PRAGMA quick_check;"', 'sqlite3 db .tables', 'sqlite3 db ".schema slices"',
  ];
  const writes = [
    'sqlite3 db "PRAGMA journal_mode = DELETE"', 'sqlite3 db "PRAGMA journal_mode=WAL"', 'sqlite3 db "PRAGMA journal_mode(WAL)"', 'sqlite3 db "PRAGMA user_version = 9"',
    'sqlite3 db "PRAGMA user_version(9)"', 'sqlite3 db "PRAGMA schema_version = 1"', 'sqlite3 db "PRAGMA page_size(1024)"', 'sqlite3 db "PRAGMA writable_schema = ON"',
    'sqlite3 db "PRAGMA writable_schema"', 'sqlite3 db "PRAGMA wal_checkpoint(TRUNCATE)"', 'sqlite3 db "PRAGMA incremental_vacuum"', 'sqlite3 db "PRAGMA optimize"',
    'sqlite3 db "PRAGMA quick_check = 1"', 'sqlite3 db "PRAGMA quick_check; DELETE FROM slices"', 'sqlite3 db "PRAGMA quick_check; PRAGMA foreign_keys = OFF"',
    'sqlite3 db "VACUUM"', 'sqlite3 db "PRAGMA"', 'sqlite3 db ";"', 'sqlite3 -cmd ".shell id" db "PRAGMA quick_check"',
  ];
  expect(allowedOf(reads)).toEqual(reads);
  expect(allowedOf(writes)).toEqual([]);
});
