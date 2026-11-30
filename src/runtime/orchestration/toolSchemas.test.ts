import * as assert from 'node:assert';
import { z } from 'zod';
import { TOOLS } from './tools';

/**
 * Every tool's arguments, as the AI tools are given them, are accepted by each AI tool Relay runs on. Gemini (on
 * Antigravity) refuses the whole request, every tool with it, when one argument's list of allowed words has an empty
 * one: v2.1.4's topic_save had `min_effort: ''`, and Lead on gemini-4-neon could not answer at all.
 */
suite('The tools as the AI tools are given them', () => {
  test('no list of allowed words has an empty one, and none is empty itself', () => {
    const found: string[] = [];
    const walk = (node: unknown, where: string) => {
      if (Array.isArray(node)) {
        node.forEach((item, index) => walk(item, `${where}[${index}]`));
        return;
      }
      if (!node || typeof node !== 'object') {
        return;
      }
      const record = node as Record<string, unknown>;
      if (Array.isArray(record.enum)) {
        if (!record.enum.length) {
          found.push(`${where}: an empty list`);
        }
        record.enum.forEach((value) => (value === '' ? found.push(`${where}: an empty word`) : undefined));
      }
      if (record.const === '') {
        found.push(`${where}: an empty word`);
      }
      for (const [key, value] of Object.entries(record)) {
        walk(value, `${where}.${key}`);
      }
    };
    for (const tool of TOOLS) {
      walk(z.toJSONSchema(tool.input), tool.name);
    }
    assert.deepEqual(found, []);
  });
});
