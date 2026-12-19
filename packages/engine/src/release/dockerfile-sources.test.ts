import { expect, test } from 'vitest';
import { dockerfileSources } from './dockerfile-sources';

test('COPY and ADD collect local operands once, relative to the context', () => {
  expect(dockerfileSources([
    'copy --link --chown=app:app ./src/ \\',
    '  # build metadata',
    '  /VERSION /app/',
    'ADD --chmod=644 ["../logo file.png", "VERSION", "/assets/"]',
    'COPY . /work',
  ].join('\n'))).toEqual(['src/', 'VERSION', 'logo file.png', '.']);
});

test('quoted shifts in RUN arguments leave the following COPY visible', () => {
  expect(dockerfileSources([
    "RUN python -c 'print(1 << 3)'",
    'RUN python -c "print(2 << 4)"',
    'COPY readiness.py /app/',
  ].join('\n'))).toEqual(['readiness.py']);
});

test('stage files, remote sources and inline file bodies do not come from the context', () => {
  expect(dockerfileSources([
    'COPY --link --from=builder /bin/app /app',
    'ADD https://example.org/file /tmp/',
    "COPY <<'EOF' /Dockerfile",
    'COPY ignored /tmp/',
    'EOF',
    'ADD local.tar /data/',
  ].join('\n'))).toEqual(['local.tar']);
});
