import { expect, test } from 'vitest';
import { companionImageSchema, companionImagesSchema, matchesWatchPath, MAX_COMPANION_IMAGES, validateCompanionImages, type CompanionImage } from './companions';

const updater: CompanionImage = { id: 'updater', label: 'Updater', image: 'acme/updater', tagMode: 'release', publishPolicy: 'always' };
const signer: CompanionImage = { id: 'signer', label: 'Signer', image: 'acme/native-signer', tagMode: 'fixed', fixedTag: '46.2.3', publishPolicy: 'if_missing' };
const problemOf = (companions: readonly CompanionImage[], primary?: string): string | null => {
  const checked = validateCompanionImages(companions, primary);
  return checked.ok ? null : checked.reason;
};

test('a valid list is kept normalized: image and label trimmed, verify command trimmed', () => {
  const checked = validateCompanionImages([{ ...updater, label: ' Updater ', image: '/acme/updater/', platforms: ['linux/amd64'], verifyCommand: ' ./verify.sh {{image}} ' }, signer], 'acme/app');
  expect(checked).toEqual({
    ok: true,
    companions: [{ ...updater, platforms: ['linux/amd64'], verifyCommand: './verify.sh {{image}}' }, signer],
  });
});

test.each<[string, Partial<CompanionImage>, string]>([
  ['the reserved id', { id: 'primary' }, 'primary image'],
  ['an upper-case id', { id: 'Updater' }, 'id must be'],
  ['an empty label after trimming', { label: '  ' }, 'label'],
  ['a label with a control character', { label: 'a\nb' }, 'label'],
  ['an image with a tag', { image: 'acme/updater:1' }, 'repository path'],
  ['an over-long image', { image: 'a'.repeat(201) }, 'longer than 200'],
  ['a Dockerfile that climbs out', { dockerfile: '../Dockerfile' }, 'inside the repository'],
  ['an absolute context', { context: '/etc' }, 'inside the repository'],
  ['a Windows drive context', { context: 'C:\\x' }, 'inside the repository'],
  ['a context with a NUL', { context: 'a\0b' }, 'inside the repository'],
  ['a stage with a flag prefix', { target: '--x' }, 'build stage'],
  ['two platforms', { platforms: ['linux/amd64', 'linux/arm64'] }, 'exactly 1 entry'],
  ['an empty platform list', { platforms: [] }, 'exactly 1 entry'],
  ['a platform that is not os/arch', { platforms: ['amd64'] }, 'OS/architecture'],
  ['a release tag mode with a fixed tag', { fixedTag: '1' }, 'fixedTag belongs'],
  ['a fixed tag mode without a tag', { tagMode: 'fixed' }, 'needs a fixedTag'],
  ['a fixed tag with an illegal character', { tagMode: 'fixed', fixedTag: 'a b' }, 'needs a fixedTag'],
  ['a fixed tag mode with alsoLatest', { tagMode: 'fixed', fixedTag: '1', alsoLatest: true }, 'alsoLatest belongs'],
  ['on_change without watch paths', { publishPolicy: 'on_change' }, 'needs watchPaths'],
  ['on_change with an empty list', { publishPolicy: 'on_change', watchPaths: [] }, 'needs watchPaths'],
  ['an empty watch list on another policy', { watchPaths: [] }, 'watchPaths takes'],
  ['33 watch paths', { watchPaths: Array.from({ length: 33 }, (_, index) => `p${index}`) }, 'watchPaths takes'],
  ['a rooted watch path', { watchPaths: ['/src'] }, 'watch path'],
  ['a watch path that climbs out', { watchPaths: ['a/../b'] }, 'watch path'],
  ['a backslash watch path that climbs out', { watchPaths: ['a\\..\\b'] }, 'watch path'],
  ['a verify command over 1024 characters', { verifyCommand: 'x'.repeat(1025) }, 'verifyCommand'],
  ['a verify command with a newline', { verifyCommand: 'a\nb' }, 'verifyCommand'],
])('refuses %s', (_, change, why) => {
  expect(problemOf([{ ...updater, ...change }])).toContain(why);
});

test('refuses a list over the cap and a repeated id', () => {
  const many = Array.from({ length: MAX_COMPANION_IMAGES + 1 }, (_, index) => ({ ...updater, id: `c${index}`, image: `acme/c${index}` }));
  expect(problemOf(many)).toContain(`at most ${MAX_COMPANION_IMAGES}`);
  expect(problemOf(many.slice(0, MAX_COMPANION_IMAGES))).toBeNull();
  expect(problemOf([updater, { ...updater, image: 'acme/other' }])).toContain('used twice');
});

test('refuses two images that would push the same tag of one repository', () => {
  expect(problemOf([{ ...updater, image: 'acme/app' }], 'acme/app')).toContain('primary image');
  expect(problemOf([updater, { ...updater, id: 'again' }])).toContain('both push acme/updater:<version>');
  expect(problemOf([{ ...signer, image: 'acme/app', fixedTag: 'latest' }], 'acme/app')).toContain('which a release image also pushes');
  expect(problemOf([{ ...updater, alsoLatest: true }, { ...signer, id: 'late', image: 'acme/updater', fixedTag: 'latest' }])).toContain('which a release image also pushes');
  expect(problemOf([signer, { ...signer, id: 'twin' }])).toContain('both push acme/native-signer:46.2.3');
  // A version-shaped fixed tag on a release image's repository is one a release could push.
  expect(problemOf([{ ...signer, image: 'acme/app' }], 'acme/app')).toContain('acme/app:46.2.3, a version tag the primary image');
  expect(problemOf([{ ...updater, alsoLatest: false }, { ...signer, image: 'acme/updater', fixedTag: 'v1.2.3' }])).toContain('a version tag updater');
});

test('allows what does not collide: a fixed tag beside a release image, :latest beside a release image that skips it', () => {
  expect(problemOf([{ ...signer, image: 'acme/app', fixedTag: 'stable' }], 'acme/app')).toBeNull();
  expect(problemOf([{ ...updater, alsoLatest: false }, { ...signer, id: 'late', image: 'acme/updater', fixedTag: 'latest' }])).toBeNull();
  expect(problemOf([updater], 'acme/app')).toBeNull();
});

test('the wire schema holds a companion to the strict shape and the same rules', () => {
  expect(companionImageSchema.safeParse({ ...updater, secret: 'x' }).ok).toBe(false);
  expect(companionImagesSchema.safeParse([updater, signer]).ok).toBe(true);
  expect(companionImagesSchema.safeParse([{ ...updater, id: 'primary' }]).ok).toBe(false);
});

test('matchesWatchPath takes files, folders and globs over git\'s --no-renames paths', () => {
  expect(matchesWatchPath('updater/src/main.ts', ['updater/**'])).toBe(true);
  expect(matchesWatchPath('updater/src/main.ts', ['updater/'])).toBe(true);
  expect(matchesWatchPath('updater/src/main.ts', ['updater'])).toBe(true);
  expect(matchesWatchPath('updater2/main.ts', ['updater'])).toBe(false);
  expect(matchesWatchPath('Dockerfile.updater', ['Dockerfile.updater'])).toBe(true);
  expect(matchesWatchPath('package.json', ['*.ts'])).toBe(false);
  expect(matchesWatchPath('index.ts', ['*.ts'])).toBe(true);
  expect(matchesWatchPath('src/index.ts', ['*.ts'])).toBe(false);
  expect(matchesWatchPath('src/deep/index.ts', ['src/**/*.ts'])).toBe(true);
  expect(matchesWatchPath('src/index.ts', ['src/**/*.ts'])).toBe(true);
  expect(matchesWatchPath('a1.md', ['a?.md'])).toBe(true);
  expect(matchesWatchPath('a/b.md', ['a?b.md'])).toBe(false);
  expect(matchesWatchPath('a+b.md', ['a+b.md'])).toBe(true);
  expect(matchesWatchPath('./updater/x', ['updater/'])).toBe(true);
  expect(matchesWatchPath('x', [])).toBe(false);
  expect(matchesWatchPath('a/b/c.md', ['**/c.md'])).toBe(true);
  expect(matchesWatchPath('c.md', ['**/c.md'])).toBe(true);
  expect(matchesWatchPath('a/b/d.md', ['**/c.md'])).toBe(false);
  expect(matchesWatchPath('a/x/y/b.ts', ['a/**/b.*'])).toBe(true);
});

test('matchesWatchPath reads "." and "./" as the whole repository', () => {
  for (const root of ['.', './']) {
    expect(matchesWatchPath('src/app.ts', [root])).toBe(true);
    expect(matchesWatchPath('README.md', [root])).toBe(true);
    expect(matchesWatchPath('', [root])).toBe(false);
  }
});

test('matchesWatchPath stays linear on crafted patterns that backtrack catastrophically in a regular expression', () => {
  const start = performance.now();
  expect(matchesWatchPath(`${'a'.repeat(200)}b`, [`${'*a'.repeat(120)}c`])).toBe(false);
  expect(matchesWatchPath(`${'a/'.repeat(120)}b`, [`${'**/a/'.repeat(40)}c`])).toBe(false);
  expect(matchesWatchPath('a'.repeat(5000), ['*?'.repeat(128)])).toBe(true);
  expect(performance.now() - start).toBeLessThan(500);
});
