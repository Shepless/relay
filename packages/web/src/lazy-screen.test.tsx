// @vitest-environment jsdom
import { act, Component, Suspense, useEffect, type ReactNode } from 'react';
import { createRoot } from 'react-dom/client';
import { expect, test, vi } from 'vitest';
import { lazyScreen } from './lazy-screen';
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

test('a screen mounted before its chunk arrives suspends once and is never remounted', async () => {
  const mounted = vi.fn();
  const unmounted = vi.fn();
  function Page({ name }: { readonly name: string }) {
    useEffect(() => (mounted(), unmounted), []);
    return <p>Hello {name}</p>;
  }
  let arrive: (page: typeof Page) => void = () => undefined;
  const Screen = lazyScreen(() => new Promise<typeof Page>((resolve) => (arrive = resolve)));
  const view = mount(<Screen name="owner" />);
  expect(view.host.textContent).toBe('Loading');
  await act(async () => arrive(Page));
  await act(() => Screen.preload());
  act(() => view.root.render(<Suspense fallback="again"><Screen name="again" /></Suspense>));
  expect(view.host.textContent).toBe('Hello again');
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
