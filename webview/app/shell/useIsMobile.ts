import { useEffect, useState } from 'react';

const MOBILE_BREAKPOINT = 900;

export function useIsMobile(override?: boolean): boolean {
  const [narrow, setNarrow] = useState(() => (typeof window !== 'undefined' ? window.innerWidth < MOBILE_BREAKPOINT : false));
  useEffect(() => {
    if (override !== undefined || typeof window === 'undefined') {
      return;
    }
    let frame = 0;
    const onResize = () => {
      frame ||= requestAnimationFrame(() => {
        frame = 0;
        setNarrow(window.innerWidth < MOBILE_BREAKPOINT);
      });
    };
    window.addEventListener('resize', onResize);
    return () => {
      cancelAnimationFrame(frame);
      window.removeEventListener('resize', onResize);
    };
  }, [override]);
  return override ?? narrow;
}
