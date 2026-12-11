import { createContext, useContext, useMemo, useState, type ReactNode } from 'react';
import { Sheet } from '../components/relay/Templates';

interface SlideOverContent {
  readonly title: string;
  readonly description: string;
  readonly body: ReactNode;
}

interface SlideOverControl {
  open(content: SlideOverContent): void;
  close(): void;
}

const SlideOverContext = createContext<SlideOverControl | null>(null);

/** The one contextual slide-over: any page opens it with what it should show; there is no permanent right panel. */
export function SlideOverProvider({ children }: { readonly children: ReactNode }) {
  const [content, setContent] = useState<SlideOverContent | null>(null);
  const control = useMemo<SlideOverControl>(() => ({ open: setContent, close: () => setContent(null) }), []);
  return (
    <SlideOverContext.Provider value={control}>
      {children}
      <Sheet open={content !== null} onOpenChange={(open) => !open && setContent(null)} kind="inspector" title={content?.title} breadcrumb={content?.description}>
        <div className="px-4 pb-4 md:px-6">{content?.body}</div>
      </Sheet>
    </SlideOverContext.Provider>
  );
}

export function useSlideOver(): SlideOverControl {
  const control = useContext(SlideOverContext);
  if (control === null) throw new Error('useSlideOver needs a SlideOverProvider above it');
  return control;
}
