// The JavaScript the runner evaluates inside the page. Each check reports only what is unambiguously broken, so a
// clean page yields zero findings: overflow inside a scroll/clip container, intentionally clipped (overflow hidden)
// collapsibles, out-of-flow children, lazy images not yet loaded and overlays that scroll into view are all skipped.
// Plain JavaScript strings (no nested template literals) because the engine compiles without DOM types.

/** Findings kept per kind, so a broken page cannot flood the report. */
const FINDINGS_PER_KIND = 20;

/** Runs first so entrance fade-ins and transitions paint (and are audited) at their end state, never mid-fade. */
const FINISH_ANIMATIONS = 'try { document.getAnimations().forEach((animation) => {'
  + ' try { if (animation.effect.getComputedTiming().iterations !== Infinity) animation.finish(); } catch (e) {}'
  + ' }); } catch (e) {}';

/** Finishes finite animations, then resolves after two painted frames (1 s fallback if rAF stalls). */
export const FRAMES_SCRIPT = 'new Promise((resolve) => {'
  + ' setTimeout(() => resolve(true), 1000);'
  + ' ' + FINISH_ANIMATIONS
  + ' requestAnimationFrame(() => requestAnimationFrame(() => resolve(true)));'
  + ' })';

/** Resolves once the document has loaded, its fonts are ready, finite animations are finished and two frames have painted. */
export const SETTLE_SCRIPT = 'new Promise((resolve) => {'
  + ' const ready = () => document.fonts.ready.then(() => ' + FRAMES_SCRIPT + ').then(resolve, resolve);'
  + " if (document.readyState === 'complete') ready(); else addEventListener('load', ready, { once: true });"
  + ' })';

/** Sets `attr` to `value` on `<html>`, then waits for the restyle to paint. */
export function tintScript(attr: string, value: string): string {
  return '(() => { document.documentElement.setAttribute(' + JSON.stringify(attr) + ', ' + JSON.stringify(value) + ');'
    + ' return ' + FRAMES_SCRIPT + '; })()';
}

/** Resolves true once `selector` matches, false after `timeoutMs`. */
export function waitForScript(selector: string, timeoutMs: number): string {
  return 'new Promise((resolve) => {'
    + ' const started = performance.now();'
    + ' const tick = () => {'
    + '  if (document.querySelector(' + JSON.stringify(selector) + ')) return resolve(true);'
    + '  if (performance.now() - started > ' + String(timeoutMs) + ') return resolve(false);'
    + '  setTimeout(tick, 50);'
    + ' };'
    + ' tick();'
    + ' })';
}

/** One walk of the rendered tree, returning `AuditFinding[]`. */
export const AUDIT_SCRIPT = `(() => {
  const LIMIT = ${FINDINGS_PER_KIND};
  const root = document.documentElement;
  const vw = root.clientWidth;
  const vh = window.innerHeight;
  const findings = [];
  const counts = {};
  const CLIPS = /^(auto|scroll|hidden|clip)$/;
  const BOXES = /^(block|flex|grid|flow-root|inline-block|inline-flex|inline-grid|list-item)$/;
  const OVERLAY_ROLES = /^(dialog|alertdialog|menu|listbox|tooltip)$/;
  const px = (n) => Math.round(n) + 'px';

  const path = (el) => {
    const parts = [];
    for (let node = el; node && node !== root && parts.length < 4; node = node.parentElement) {
      if (node.id) { parts.unshift(node.localName + '#' + CSS.escape(node.id)); break; }
      const classes = Array.from(node.classList).slice(0, 2).map((c) => '.' + CSS.escape(c)).join('');
      parts.unshift(node.localName + classes);
    }
    return parts.join(' > ');
  };
  const add = (kind, el, detail) => {
    counts[kind] = (counts[kind] || 0) + 1;
    if (counts[kind] <= LIMIT) findings.push({ kind: kind, selector: el ? path(el) : '', detail: detail });
  };
  const inFlow = (style) => /^(static|relative|sticky)$/.test(style.position) && style.float === 'none';

  const checkZeroHeight = (el, style, rect) => {
    if (rect.height !== 0 || rect.width === 0 || style.overflowY !== 'visible' || !BOXES.test(style.display)) return;
    const spills = Array.from(el.children).some((child) => {
      const childStyle = getComputedStyle(child);
      return inFlow(childStyle) && childStyle.visibility !== 'hidden' && child.getBoundingClientRect().height > 0;
    });
    if (spills) add('zero_height_container', el, 'has 0px height but its visible content spills out of it');
  };

  const checkOverlay = (el, style, rect) => {
    const overlay = OVERLAY_ROLES.test(el.getAttribute('role') || '') || (el.localName === 'dialog' && el.open)
      || el.hasAttribute('data-radix-popper-content-wrapper');
    if (!overlay || rect.width === 0 || rect.height === 0) return;
    const fixed = style.position === 'fixed';
    if (!fixed && style.position !== 'absolute') return;
    const outX = rect.left < -1 || rect.right > vw + 1;
    // an absolute overlay scrolls with the page, so only the viewport's width clips it
    const outY = fixed && (rect.top < -1 || rect.bottom > vh + 1);
    if (outX || outY) {
      add('clipped_overlay', el, 'overlay box (' + px(rect.left) + ', ' + px(rect.top) + ', ' + px(rect.width) + ' x '
        + px(rect.height) + ') is cut off by the ' + vw + 'x' + vh + ' viewport');
    }
  };

  // the declarations that apply to el; the CSSOM already drops the 100vh half of a same-block "100vh; 100dvh" fallback
  const declaredStyles = (el) => {
    const found = [el.style];
    // the CSSOM writes the implied "&" out, so every nested selector has one; an escaped or quoted "&" is literal text
    const resolve = (selector, parent) => parent === '' ? selector
      : selector.replace(/\\\\.|"(?:\\\\.|[^"])*"|&/g, (token) => token === '&' ? ':is(' + parent + ')' : token);
    const visit = (rules, matched, parent) => {
      for (const rule of rules) {
        if (rule.media && !matchMedia(rule.media.mediaText).matches) continue;
        if (rule instanceof CSSSupportsRule && !CSS.supports(rule.conditionText)) continue;
        if (rule.styleSheet) { visitSheet(rule.styleSheet); continue; }
        let applies = matched;
        let selector = parent;
        if (rule.selectorText !== undefined) {
          selector = resolve(rule.selectorText, parent);
          try { applies = el.matches(selector); } catch (e) { applies = false; }
        }
        // a rule without a selector here is a declaration block nested in a style rule, e.g. under @media
        if (applies && rule.style) found.push(rule.style);
        if (rule.cssRules) visit(rule.cssRules, applies, selector);
      }
    };
    const visitSheet = (sheet) => {
      if (sheet.disabled || (sheet.media.mediaText && !matchMedia(sheet.media.mediaText).matches)) return;
      // a cross-origin sheet throws on cssRules
      try { visit(sheet.cssRules, false, ''); } catch (e) {}
    };
    for (const sheet of [...document.styleSheets, ...document.adoptedStyleSheets]) visitSheet(sheet);
    return found;
  };

  const checkFixedHeight = (el, style, rect) => {
    if (vw > 500 || style.position !== 'fixed' || rect.width === 0 || rect.height < vh - 2) return;
    // the winning value: vh computes to px, while auto and percentages (which follow the visible viewport) stay as written
    const computed = el.computedStyleMap();
    const fills = (name) => computed.get(name).unit === 'px' && computed.get(name).value >= vh - 2;
    if (!fills('height') && !fills('min-height')) return;
    const styles = declaredStyles(el);
    const values = (name) => styles.map((s) => s.getPropertyValue(name).trim()).filter(Boolean);
    const dynamic = (name) => values(name).some((value) => /[0-9](dvh|svh)/.test(value));
    const rigid = (name) => fills(name) && !dynamic(name)
      && values(name).some((value) => /^[0-9.]+vh$/.test(value) && parseFloat(value) >= 100);
    // min-height beats height, max-height and insets, so none of them makes a rigid min-height safe
    if (!rigid('min-height') && (!rigid('height') || dynamic('max-height'))) return;
    add('fixed_vh_overlay', el, 'fixed overlay uses 100vh, which can clip behind mobile browser bars; prefer 100dvh or inset: 0');
  };

  const checkImage = (el) => {
    const src = el.getAttribute('src');
    if (el.localName !== 'img' || !src || !el.complete || el.naturalWidth !== 0) return;
    add('broken_image', el, 'image failed to load: ' + src.slice(0, 200));
  };

  const overflowing = root.scrollWidth > vw + 1;
  const walk = (el, clipX, parentSticksOut) => {
    const style = getComputedStyle(el);
    if (style.display === 'none') return;
    const rect = el.getBoundingClientRect();
    const shown = style.visibility !== 'hidden';
    let sticksOut = false;
    if (overflowing && !clipX && shown && style.position !== 'fixed' && rect.width > 0) {
      sticksOut = rect.right > vw + 1;
      // name only the outermost element that sticks out; its descendants move with it
      if (sticksOut && !parentSticksOut) {
        add('horizontal_overflow', el, 'extends ' + px(rect.right - vw) + ' past the ' + vw + 'px viewport');
      }
    }
    if (shown) {
      checkZeroHeight(el, style, rect);
      checkOverlay(el, style, rect);
      checkFixedHeight(el, style, rect);
      checkImage(el);
    }
    if (el.localName === 'svg') return;
    const childClip = clipX || CLIPS.test(style.overflowX);
    for (const child of el.children) walk(child, childClip, sticksOut);
  };
  if (document.body) walk(document.body, false, false);
  if (overflowing && !counts.horizontal_overflow) {
    add('horizontal_overflow', null, 'page scrolls sideways: ' + root.scrollWidth + 'px of content in a ' + vw + 'px viewport');
  }
  return findings;
})()`;
