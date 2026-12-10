// The `relay-visual-qa` program: audits and screenshots one project .html file or loopback URL in headless Chromium
// and prints the result as JSON. Exit 0: captured with no issues; 1: captured with issues; 2: refused or failed.
import { parseArgs } from 'node:util';
import { runVisualQa } from './runner';
import type { TintAttr, ViewportName } from './types';

const USAGE = 'usage: relay-visual-qa [options] <file.html | http://127.0.0.1:port/path>\n'
  + '  --root <dir>         folder the .html file must be inside (default: current folder)\n'
  + '  --out <dir>          where PNGs are written (default: ./qa)\n'
  + '  --title <name>       names the PNGs (default: the file name or URL)\n'
  + '  --viewport <name>    desktop | mobile, repeatable (default: both)\n'
  + '  --tint <value>       a tint to cycle through, repeatable\n'
  + '  --tint-attr <attr>   data-tint | data-theme (default: data-tint)\n'
  + '  --full-page          capture the whole page, not just the viewport\n'
  + '  --wait-for <css>     wait for this selector before auditing\n'
  + '  --timeout <ms>       give up after this long (default: 90000)\n';

function parse() {
  try {
    return parseArgs({
      allowPositionals: true,
      options: {
        root: { type: 'string', default: '.' },
        out: { type: 'string', default: 'qa' },
        title: { type: 'string' },
        viewport: { type: 'string', multiple: true },
        tint: { type: 'string', multiple: true },
        'tint-attr': { type: 'string' },
        'full-page': { type: 'boolean', default: false },
        'wait-for': { type: 'string' },
        timeout: { type: 'string' },
      },
    });
  } catch (error) {
    process.stderr.write(`relay-visual-qa: ${error instanceof Error ? error.message : String(error)}\n`);
    return null;
  }
}

const parsed = parse();
const target = parsed?.positionals.length === 1 ? parsed.positionals[0] : undefined;
if (!parsed || target === undefined) {
  process.stderr.write(USAGE);
  process.exitCode = 2;
} else {
  const { values } = parsed;
  // the runner validates every value; the casts only hand it the strings as given
  const result = await runVisualQa({
    target,
    root: values.root,
    outDir: values.out,
    fullPage: values['full-page'],
    ...(values.title === undefined ? {} : { title: values.title }),
    ...(values.viewport === undefined ? {} : { viewports: values.viewport as ViewportName[] }),
    ...(values.tint === undefined ? {} : { tints: values.tint }),
    ...(values['tint-attr'] === undefined ? {} : { tintAttr: values['tint-attr'] as TintAttr }),
    ...(values['wait-for'] === undefined ? {} : { waitForSelector: values['wait-for'] }),
    ...(values.timeout === undefined ? {} : { timeoutMs: Number(values.timeout) || 0 }),
  });
  process.stdout.write(`${JSON.stringify(result, null, 2)}\n`);
  process.exitCode = !result.ok ? 2 : result.issues.length > 0 ? 1 : 0;
}
