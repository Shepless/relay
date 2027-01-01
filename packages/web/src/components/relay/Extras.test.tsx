// @vitest-environment jsdom
import { act } from 'react';
import { afterEach, expect, test } from 'vitest';
import { pageRoot, unmountPages } from '../../transport/fake-wire';
import { Banner } from './Extras';

afterEach(unmountPages);

test('Banner wraps long error and warning messages instead of clipping with truncate', () => {
  const longMessage = 'Connection refused while reaching the remote registry after three automatic retries on this host.';
  act(() => {
    pageRoot().render(
      <Banner icon="circle-alert" tone="destructive">
        <span role="alert" className="text-destructive">{longMessage}</span>
      </Banner>,
    );
  });
  const banner = document.querySelector<HTMLElement>('[data-tone="destructive"]')!;
  expect(banner.className).toContain('bg-destructive/10');
  const message = banner.querySelector('span.flex-1')!;
  expect(message.className).not.toContain('truncate');
  expect(message.className).toContain('whitespace-normal');
  expect(message.className).toContain('wrap-anywhere');
  expect(message.textContent).toBe(longMessage);
});

test('Banner wraps default-tone alert text without clipping', () => {
  act(() => {
    pageRoot().render(
      <Banner icon="circle-alert">
        <span role="alert">Long failure line that must remain readable across multiple lines.</span>
      </Banner>,
    );
  });
  const message = document.querySelector('span.flex-1')!;
  expect(message.className).not.toContain('truncate');
  expect(message.className).toContain('wrap-anywhere');
});
