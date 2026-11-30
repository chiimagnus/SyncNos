import type { DOMWindow } from 'jsdom';

// JSDOM has no layout engine; model document scroll coordinates for collector tests.
export function installCollectorWindowScroll(window: DOMWindow): void {
  let left = window.scrollX;
  let top = window.scrollY;
  Object.defineProperties(window, {
    scrollX: { configurable: true, get: () => left },
    pageXOffset: { configurable: true, get: () => left },
    scrollY: { configurable: true, get: () => top },
    pageYOffset: { configurable: true, get: () => top },
  });
  window.scrollTo = (x: number | ScrollToOptions = {}, y?: number) => {
    const nextLeft = typeof x === 'number' ? x : (x.left ?? left);
    const nextTop = typeof x === 'number' ? (y ?? top) : (x.top ?? top);
    if (nextLeft === left && nextTop === top) return;
    left = nextLeft;
    top = nextTop;
    window.dispatchEvent(new window.Event('scroll'));
  };
}
