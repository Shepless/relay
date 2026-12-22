// @vitest-environment jsdom
import { act, Component, startTransition, Suspense, useEffect, type ReactNode } from 'react';
import { createRoot } from 'react-dom/client';
import { expect, test, vi } from 'vitest';
import { lazyScreen } from './lazy-screen';
import { installPreloadErrorGuard } from './preload-error';
(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

function mount(node: ReactNode) {
  const host = document.createElement('div');
  const root = createRoot(host);
  const fallback = vi.fn(() => <p>Loading</p>);
  const Fallback = fallback;
  act(() => root.render(<Suspense fallback={<Fallback />}>{node}</Suspense>));
  return { host, root, fallback };
}

test('a preloaded screen renders on first mount without ever showing the fallback', async () => {
  const Screen = lazyScreen(async () => ({ name }: { readonly name: string }) => <p>Hello {name}</p>);
  await Screen.preload();
  const view = mount(<Screen name="owner" />);
  expect(view.host.textContent).toBe('Hello owner');
  expect(view.fallback).not.toHaveBeenCalled();
  act(() => view.root.unmount());
});

test('a screen mounted before its chunk arrives suspends once and shows the page', async () => {
  let arrive: (page: () => ReactNode) => void = () => undefined;
  const Screen = lazyScreen(() => new Promise<() => ReactNode>((resolve) => (arrive = resolve)));
  const view = mount(<Screen />);
  expect(view.host.textContent).toBe('Loading');
  await act(async () => arrive(() => <p>Hello</p>));
  expect(view.host.textContent).toBe('Hello');
  expect(view.fallback).toHaveBeenCalledTimes(1);
  act(() => view.root.unmount());
});

test('a screen that mounted through its pending chunk is not remounted once the chunk is loaded', async () => {
  const mounted = vi.fn();
  const unmounted = vi.fn();
  function Page({ name }: { readonly name: string }) {
    useEffect(() => (mounted(), unmounted), []);
    return <p>Hello {name}</p>;
  }
  const Screen = lazyScreen(async () => Page);
  const view = mount(null);
  const show = (name: string) => startTransition(() => view.root.render(<Suspense><Screen name={name} /></Suspense>));
  // In a transition React pauses at the missing chunk and, if it comes at once, resumes below `Screen`, which commits what
  // it chose before the chunk arrived. `act` renders without that pause, so this test goes without it.
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', false);
  show('owner');
  await vi.waitFor(() => expect(view.host.textContent).toBe('Hello owner'));
  show('again');
  await vi.waitFor(() => expect(view.host.textContent).toBe('Hello again'));
  vi.unstubAllGlobals();
  act(() => undefined); // Flushes effects.
  expect(mounted).toHaveBeenCalledTimes(1);
  expect(unmounted).not.toHaveBeenCalled();
  act(() => view.root.unmount());
});

class Boundary extends Component<{ readonly children: ReactNode }, { readonly message: string | null }> {
  override state = { message: null as string | null };
  static getDerivedStateFromError(error: Error) {
    return { message: error.message };
  }
  override render() {
    return this.state.message ?? this.props.children;
  }
}

test('a rejected chunk rejects the preload, is fetched again on mount, and reaches the error boundary', async () => {
  const load = vi.fn(() => Promise.reject(new Error('chunk gone')));
  const Screen = lazyScreen<object>(load);
  await expect(Screen.preload()).rejects.toThrow('chunk gone');
  const logged = vi.spyOn(console, 'error').mockImplementation(() => undefined);
  const view = mount(<Boundary><Screen /></Boundary>);
  await act(async () => undefined);
  expect(view.host.textContent).toBe('chunk gone');
  expect(load).toHaveBeenCalledTimes(2);
  act(() => view.root.unmount());
  logged.mockRestore();
});

/** An import that fails when told to, reported as Vite's `__vitePreload` does: the event first, then the rejection unless prevented. */
function failingImport() {
  let fail: () => void = () => undefined;
  const load = () =>
    new Promise<never>((_, reject) => (fail = () => reject(new Error('chunk gone')))).catch((error: unknown) => {
      const event = Object.assign(new Event('vite:preloadError', { cancelable: true }), { payload: error });
      window.dispatchEvent(event);
      if (!event.defaultPrevented) throw error;
      return undefined as never;
    });
  return { load, fail: () => fail() };
}

test('a failed preload never reloads the page, while a failed chunk that something waits for still does', async () => {
  const reload = vi.fn();
  const storage = { getItem: () => null, setItem: () => undefined };
  const dispose = installPreloadErrorGuard({ storage, reload });
  const logged = vi.spyOn(console, 'error').mockImplementation(() => undefined);
  // Awaited after the failed import has rejected, so the guard's own next-task check is already queued ahead of it.
  const settle = () => act(() => new Promise((resolve) => setTimeout(resolve, 0)));

  const chunk = failingImport();
  const Screen = lazyScreen<object>(chunk.load);
  const unmounted = expect(Screen.preload()).rejects.toThrow('chunk gone');
  chunk.fail();
  await unmounted;
  await settle();
  expect(reload).not.toHaveBeenCalled();

  // Mounted while its preload is in flight, and another preload too.
  const other = failingImport();
  const claimed = expect(Screen.preload()).rejects.toThrow('chunk gone');
  const unclaimed = expect(lazyScreen<object>(other.load).preload()).rejects.toThrow('chunk gone');
  const view = mount(<Boundary><Screen /></Boundary>);
  chunk.fail();
  await act(() => claimed);
  await settle();
  expect(reload).toHaveBeenCalledTimes(1);

  // An import that is no screen's fails during that other preload.
  const terminal = failingImport();
  const opened = expect(terminal.load()).rejects.toThrow('chunk gone');
  terminal.fail();
  await opened;
  await settle();
  expect(reload).toHaveBeenCalledTimes(2);

  other.fail();
  await unclaimed;
  await settle();
  expect(reload).toHaveBeenCalledTimes(2);

  act(() => view.root.unmount());
  logged.mockRestore();
  dispose();
});
