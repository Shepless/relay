import { expect, test } from 'vitest';
import { ADAPTER_CAPABILITIES, legacyRecipeToConfig, STACK_ICON_KEYS } from './index';
import { PREVIEW_ADAPTER_KINDS, PREVIEW_SURFACES, previewConfig } from './preview-config';

test('every adapter kind has a surface and capabilities, and the stack icons are 39 distinct keys', () => {
  expect(Object.keys(ADAPTER_CAPABILITIES).sort()).toEqual([...PREVIEW_ADAPTER_KINDS].sort());
  expect(Object.values(ADAPTER_CAPABILITIES).every(({ surface }) => PREVIEW_SURFACES.includes(surface))).toBe(true);
  expect([STACK_ICON_KEYS.length, new Set(STACK_ICON_KEYS).size]).toEqual([39, 39]);
});

test('a legacy run recipe becomes a Compose config for a Compose command or file, else one web-process service', () => {
  const web = (command: string) => ({ kind: 'web-process', services: [{ name: 'web', command, port: 'auto', entry: true }], devBridge: false });
  const compose = (composeFile: string) => ({ kind: 'web-compose', composeFile, devBridge: false });
  expect([
    legacyRecipeToConfig('  npm run dev '), legacyRecipeToConfig('docker compose up'), legacyRecipeToConfig('docker-compose -f deploy/stack.yml up -d'),
    legacyRecipeToConfig('compose.yaml'), legacyRecipeToConfig('node server.js'),
  ]).toEqual([web('npm run dev'), compose('docker-compose.yml'), compose('deploy/stack.yml'), compose('compose.yaml'), web('node server.js')]);
  for (const recipe of ['npm run dev', 'docker compose up', 'compose.yaml']) expect(previewConfig.safeParse(legacyRecipeToConfig(recipe)).ok).toBe(true);
});
