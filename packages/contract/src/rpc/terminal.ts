import { number, object, optional, refine, string } from '../schema';
import { done, procedure } from './common';

const dimension = number({ integer: true, min: 1, max: 1000 });
const size = object({ cols: optional(dimension), rows: optional(dimension) });
const data = refine(string(1), value => value.length <= 65_536 ? null : 'Terminal input exceeds 64 Ki characters');

export const TERMINAL_PROCEDURES = {
  'terminal.open': procedure(size, done),
  'terminal.input': procedure(object({ data }), done),
  'terminal.resize': procedure(object({ cols: dimension, rows: dimension }), done),
  'terminal.restart': procedure(size, done),
  'terminal.close': procedure(object({}), done),
};
