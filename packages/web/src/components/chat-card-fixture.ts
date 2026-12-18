import { vi } from 'vitest';
import type { ChatActions } from './ChatFeed';

export function chatCardActions(): ChatActions {
  // jsdom lays nothing out: a scroller shows 600 px, and a scroll moves it where it was asked to and says so
  vi.spyOn(HTMLElement.prototype, 'clientHeight', 'get').mockReturnValue(600);
  vi.spyOn(HTMLElement.prototype, 'offsetHeight', 'get').mockReturnValue(100);
  vi.spyOn(HTMLElement.prototype, 'scrollHeight', 'get').mockImplementation(function (this: HTMLElement) {
    return Number.parseFloat((this.firstElementChild as HTMLElement | null)?.style.height ?? '') || 0;
  });
  HTMLElement.prototype.scrollTo = function (this: HTMLElement, options?: ScrollToOptions | number) {
    this.scrollTop = typeof options === 'object' ? (options.top ?? 0) : 0;
    queueMicrotask(() => this.dispatchEvent(new Event('scroll')));
  };
  return {
    answer: () => Promise.resolve(),
    loadSlicePlan: () => Promise.resolve(''),
    release: () => Promise.resolve(),
    move: () => Promise.resolve(),
    upload: () => Promise.resolve(''),
    fileUrl: (path) => `/api/file/p-a/${path}`,
    filesExist: () => Promise.resolve([]),
    loadItemBlob: () => Promise.resolve(''),
  };
}
