// The standalone-tab half of the Dev Bridge script: the draggable Shadow-DOM Relay orb, the toolbar and note sheet it opens, the
// `Element` | `Box` pickers and the live-tab capture. It is not a script of its own: `BRIDGE_SCRIPT` splices it into its IIFE, where it shares the
// bridge's scope (`tag`, `realFetch`, `recent`, `selectorOf`, `setPicker`, `capture`, `drawPins`, `encode`, ...), and the bridge's
// element picker calls back into `ownUi` and `draftPin`. Plain ES5, as it runs in whatever browser shows the preview.
export const ANNOTATOR_SCRIPT = `
  // Standalone tab: a Shadow-DOM orb (marked, so a live capture leaves it out) to pin notes on elements or free boxes and send
  // the lot to Lead Chat through the proxy that served this script, same-origin. The orb stays put; beside it shows the toolbar
  // or the note sheet (a bottom sheet on a narrow screen), and a status toast.
  var CATEGORIES = ['layout', 'bug', 'performance', 'copy'];
  var MAX_PINS = 20;
  var ANNOTATE_PATH = '/__relay_dev_bridge/annotate';
  var POS_KEY = '__relayDevBridgePos';
  var ORB_SIZE = 44;
  var EDGE = 8;
  var HOME_EDGE = 16;
  var BINDING_NAME = '__relayCdpAnnotate';
  var NONCE_HEADER = 'x-relay-capture-nonce';
  var MAX_VIEWPORT = 16384;
  var LIVE_FRAME_WAIT_MS = 1500;
  var TAP_SIZE = 44;
  var MIN_DRAG = 6;
  // what the page may put in the browser's top layer, or shows as a dialog or drawer
  var PAGE_LAYERS = 'dialog[open],[popover],[role="dialog"],[aria-modal="true"]';
  var STYLE = [
    '*{box-sizing:border-box}',
    'button{font:500 13px/1 system-ui,sans-serif;color:#ececf1;background:transparent;border:0;border-radius:9999px;margin:0;padding:0 12px;min-height:32px;cursor:pointer;white-space:nowrap}',
    'button:focus-visible,textarea:focus-visible{outline:2px solid #9b85d0;outline-offset:2px}',
    '.orb{position:relative;display:flex;align-items:center;justify-content:center;width:44px;height:44px;min-height:44px;padding:0;background:rgba(25,25,30,.88);border:1px solid rgba(255,255,255,.12);box-shadow:0 6px 20px rgba(0,0,0,.35);-webkit-backdrop-filter:blur(12px);backdrop-filter:blur(12px);cursor:grab;touch-action:none;user-select:none;-webkit-user-select:none}',
    '.orb:active{cursor:grabbing}',
    '.orb svg{width:26px;height:26px;pointer-events:none}',
    '.count{position:absolute;right:-4px;top:-4px;min-width:20px;height:20px;padding:0 5px;border-radius:9999px;background:#9b85d0;color:#19191e;box-shadow:0 0 0 2px #19191e;font:700 12px/20px system-ui,sans-serif;text-align:center;pointer-events:none}',
    '.count:empty{display:none}',
    '.dock{position:fixed;display:flex;flex-direction:column;align-items:flex-start;gap:6px;width:max-content;max-width:calc(100vw - 16px)}',
    '.card,.toast{font:13px/1.4 system-ui,sans-serif;color:#ececf1;background:#1a191e;border:1px solid rgba(255,255,255,.1);box-shadow:0 8px 28px rgba(0,0,0,.4)}',
    '.bar{display:flex;flex-wrap:wrap;align-items:center;gap:4px;padding:4px;border-radius:9999px;max-width:100%}',
    '.seg{display:flex;padding:2px;background:#101014;border-radius:9999px}',
    '.seg>button,.chip,.ghost{color:#aeafb6}',
    'button[aria-pressed=true]{background:#39393f;color:#ececf1}',
    '.primary{background:#9b85d0;color:#19191e;font-weight:600}',
    '.icon{width:32px;padding:0;font-size:18px;color:#aeafb6}',
    '.toast{padding:6px 12px;border-radius:9999px;max-width:100%}',
    '.sheet{width:320px;max-width:100%;max-height:calc(50vh - 8px);overflow:auto;padding:12px;border-radius:14px}',
    '.sheet>*+*{margin-top:10px}',
    '.grab{display:none;width:36px;height:4px;margin:0 auto;border-radius:9999px;background:rgba(255,255,255,.18)}',
    '.sheet>.grab+*{margin-top:0}',
    '.row{display:flex;flex-wrap:wrap;gap:6px;align-items:center}',
    '.end{justify-content:flex-end}',
    '.chip{min-height:28px;padding:0 10px;font-size:12px;border:1px solid rgba(255,255,255,.1)}',
    'textarea{display:block;width:100%;height:88px;margin-left:0;margin-right:0;margin-bottom:0;padding:10px;resize:none;cursor:text;font:14px/1.4 system-ui,sans-serif;color:#ececf1;background:#101014;border:1px solid rgba(255,255,255,.1);border-radius:10px}',
    '.outline{position:fixed;pointer-events:none;border:2px solid #9b85d0;background:rgba(155,133,208,.12);border-radius:2px}',
    '.outline.draft{border-style:dashed}',
    '.badge{position:absolute;left:-2px;top:-2px;min-width:22px;height:22px;padding:0 4px;border-radius:0 0 8px 0;background:#9b85d0;color:#191919;font:700 13px/22px sans-serif;text-align:center}',
    '@media (pointer:coarse){.bar button,.sheet button{min-height:44px}.icon{width:44px}textarea{font-size:16px}}',
    '@media (max-width:599px){.bar button,.sheet button{min-height:44px}.icon{width:44px}textarea{font-size:16px}.sheet{position:fixed;left:0;right:0;bottom:0;width:auto;max-height:85vh;border-width:1px 0 0;border-radius:14px 14px 0 0;padding:8px 16px calc(14px + env(safe-area-inset-bottom,0px))}.grab{display:block}.sheet>.grab+*{margin-top:10px}.sheet .end>button{flex:1}}'
  ].join('');
  // the Relay ring mark of the web app's logo: one tapered arc and its dot per brand colour, turned a third of a turn apart
  var SVG_NS = 'http://www.w3.org/2000/svg';
  var ARC = 'M 67.3 11.2 A 40.5 40.5 0 0 1 88.2 55.4 A 2.6 2.6 0 0 1 83.1 54.6 A 31.5 31.5 0 0 0 62.0 23.1 A 6.5 6.5 0 0 1 67.3 11.2 Z';
  var ARMS = [['#9b7bff', 240, 50, 14], ['#f59e1b', 0, 81.2, 68], ['#2cb5f6', 120, 18.8, 68]];
  var src = (tag && tag.getAttribute('src')) || '';
  var endpoint = (/^\\/[^?#]*$/.test(src) ? src.replace(/\\/__relay_dev_bridge\\.js$/, '') : '') + ANNOTATE_PATH;
  var ui = null;
  var overlay = null;
  var rubber = null;
  var drag = null;
  var picking = false;
  var annotating = false;
  var busy = false;
  var notice = '';
  var pins = [];
  var draft = null;
  var draftNote = null;
  var mode = 'element';
  var parked = null;
  var orbDrag = null;
  var dragged = false;
  var liveOffered = false;
  var liveTab = false;
  var promoting = false;
  var buried = false;

  // Inside Relay's own Preview Browser the host adds this binding over CDP: it takes the picture itself, no prompt needed.
  function isAttached() { return typeof window[BINDING_NAME] === 'function'; }
  // getRandomValues, not randomUUID: the latter is missing on an insecure http:// origin
  function randomNonce() {
    var bytes = window.crypto.getRandomValues(new Uint8Array(16));
    var out = '';
    for (var i = 0; i < bytes.length; i++) out += (bytes[i] < 16 ? '0' : '') + bytes[i].toString(16);
    return out;
  }
  function viewportSize(value) { return Math.min(MAX_VIEWPORT, Math.max(1, Math.round(value))); }
  function ownUi(node) { return ui !== null && (node === ui.host || node === overlay); }
  function make(name, cls, text) {
    var node = document.createElement(name);
    if (cls) node.className = cls;
    if (text) node.textContent = text;
    return node;
  }
  function control(label, onClick, cls) {
    var node = make('button', cls, label);
    node.setAttribute('type', 'button');
    node.addEventListener('click', onClick);
    return node;
  }
  function toggle(label, on, onClick, cls) {
    var node = control(label, onClick, cls);
    node.setAttribute('aria-pressed', on ? 'true' : 'false');
    return node;
  }
  function empty(node) { while (node.firstChild) node.removeChild(node.firstChild); }
  function rectOf(element) {
    var r = element.getBoundingClientRect();
    return { x: Math.max(0, Math.round(r.left)), y: Math.max(0, Math.round(r.top)), width: Math.round(r.width), height: Math.round(r.height) };
  }
  // a box is kept in page coordinates, so it stays on what it marks while the page scrolls under it
  function boxRect(box) {
    return { x: Math.max(0, Math.round(box.x - window.scrollX)), y: Math.max(0, Math.round(box.y - window.scrollY)), width: box.width, height: box.height };
  }
  function rectOfTarget(target) { return target.element ? rectOf(target.element) : boxRect(target.box); }
  function pinPayload() {
    return pins.map(function (pin, index) {
      var payload = { n: index + 1, mode: pin.target.element ? 'element' : 'box', category: pin.category, note: pin.note, selector: pin.selector, rect: rectOfTarget(pin.target) };
      if (pin.text !== null) payload.text = pin.text;
      return payload;
    });
  }
  function say(text) {
    notice = text;
    render();
  }

  function screenSize() {
    var root = document.documentElement;
    return { width: root.clientWidth || window.innerWidth, height: root.clientHeight || window.innerHeight };
  }
  function within(value, size, limit) { return Math.round(Math.max(EDGE, Math.min(value, limit - size - EDGE))); }
  // where the orb shows: where it was parked, else bottom right, held inside the viewport as it is now
  function orbPos() {
    var screen = screenSize();
    var at = parked || { x: screen.width - ORB_SIZE - HOME_EDGE, y: screen.height - ORB_SIZE - HOME_EDGE };
    return { x: within(at.x, ORB_SIZE, screen.width), y: within(at.y, ORB_SIZE, screen.height) };
  }
  function readPos() {
    try {
      var at = JSON.parse(sessionStorage.getItem(POS_KEY));
      return at && isFinite(at.x) && isFinite(at.y) ? { x: Number(at.x), y: Number(at.y) } : null;
    } catch (e) { return null; }
  }
  // CSS holds what JS cannot read: the safe-area insets of a notched screen
  function safe(at, size, near, far, gap) {
    var inset = function (edge) { return 'env(safe-area-inset-' + edge + ',0px)'; };
    return 'max(calc(' + gap + 'px + ' + inset(near) + '),min(' + at + 'px,calc(100% - ' + (size + gap) + 'px - ' + inset(far) + ')))';
  }
  // the orb goes to its spot, and the panel opens from it toward the middle of the viewport, so it never leaves the screen
  function place() {
    var screen = screenSize();
    var at = orbPos();
    ui.host.style.left = safe(at.x, ORB_SIZE, 'left', 'right', 0);
    ui.host.style.top = safe(at.y, ORB_SIZE, 'top', 'bottom', 0);
    var width = ui.panel.offsetWidth || 0;
    var rightHalf = at.x + ORB_SIZE / 2 > screen.width / 2;
    var bottomHalf = at.y + ORB_SIZE / 2 > screen.height / 2;
    ui.panel.style.left = safe(within(rightHalf ? at.x + ORB_SIZE - width : at.x, width, screen.width), width, 'left', 'right', EDGE);
    ui.panel.style.top = bottomHalf ? 'auto' : (at.y + ORB_SIZE + EDGE) + 'px';
    ui.panel.style.bottom = bottomHalf ? (screen.height - at.y + EDGE) + 'px' : 'auto';
    ui.panel.style.flexDirection = bottomHalf ? 'column-reverse' : 'column';
    ui.panel.style.alignItems = rightHalf ? 'flex-end' : 'flex-start';
  }
  function onOrbDown(event) {
    dragged = false;
    if (event.pointerType === 'mouse' && event.button !== 0) return;
    orbDrag = { x: event.clientX, y: event.clientY, from: orbPos(), moved: false };
    try { ui.orb.setPointerCapture(event.pointerId); } catch (e) { /* no capture: a fast drag may slip off the orb */ }
  }
  function onOrbMove(event) {
    if (!orbDrag) return;
    var dx = event.clientX - orbDrag.x;
    var dy = event.clientY - orbDrag.y;
    if (!orbDrag.moved && Math.abs(dx) < MIN_DRAG && Math.abs(dy) < MIN_DRAG) return;
    orbDrag.moved = true;
    parked = { x: orbDrag.from.x + dx, y: orbDrag.from.y + dy };
    parked = orbPos();
    place();
  }
  function onOrbUp() {
    if (!orbDrag) return;
    dragged = orbDrag.moved;
    orbDrag = null;
    if (buried) promote();
    if (!dragged) return;
    try { sessionStorage.setItem(POS_KEY, JSON.stringify(parked)); } catch (e) { /* storage off: parked for this page only */ }
  }
  function onOrbClick(event) {
    // the click that ends a drag is not a press; a keyboard's click (detail 0) always is
    var wasDrag = dragged && event.detail !== 0;
    dragged = false;
    if (wasDrag || busy) return;
    if (annotating) collapse();
    else start();
  }

  function svgNode(name, attrs) {
    var node = document.createElementNS(SVG_NS, name);
    Object.keys(attrs).forEach(function (key) { node.setAttribute(key, String(attrs[key])); });
    return node;
  }
  function logo() {
    var svg = svgNode('svg', { viewBox: '0 0 100 100', 'aria-hidden': 'true' });
    ARMS.forEach(function (arm) {
      var group = svgNode('g', { fill: arm[0] });
      group.appendChild(svgNode('path', { d: ARC, transform: 'rotate(' + arm[1] + ' 50 50)' }));
      group.appendChild(svgNode('circle', { cx: arm[2], cy: arm[3], r: 4.8 }));
      svg.appendChild(group);
    });
    return svg;
  }
  function orbButton() {
    var orb = control('', onOrbClick, 'orb');
    orb.setAttribute('aria-label', 'Relay Annotate');
    orb.setAttribute('title', 'Relay Annotate');
    orb.addEventListener('pointerdown', onOrbDown);
    orb.addEventListener('pointermove', onOrbMove);
    orb.addEventListener('pointerup', onOrbUp);
    orb.addEventListener('pointercancel', onOrbUp);
    orb.appendChild(logo());
    orb.appendChild(make('span', 'count'));
    return orb;
  }

  function barView() {
    var bar = make('div', 'card bar');
    var modes = make('div', 'seg');
    modes.appendChild(toggle('Element', mode === 'element', function () { setMode('element'); }));
    modes.appendChild(toggle('Box', mode === 'box', function () { setMode('box'); }));
    bar.appendChild(modes);
    if (liveOffered) {
      var live = toggle('Live tab', liveTab, function () { liveTab = !liveTab; render(); }, 'ghost');
      live.setAttribute('title', 'Live tab capture');
      bar.appendChild(live);
    }
    if (pins.length) bar.appendChild(control('Send ' + pins.length, sendAnnotation, 'primary'));
    if (pins.length) {
      var clear = control('Clear', cancel, 'ghost');
      clear.setAttribute('title', 'Discard all pins');
      bar.appendChild(clear);
    }
    var close = control('×', collapse, 'icon');
    close.setAttribute('aria-label', 'Pause');
    close.setAttribute('title', pins.length ? 'Pause (pins are kept)' : 'Pause');
    bar.appendChild(close);
    return bar;
  }
  function draftView() {
    var card = make('div', 'card sheet');
    var categories = make('div', 'row');
    var chips = CATEGORIES.map(function (name) {
      var chip = toggle(name, name === draft.category, function () {
        draft.category = name;
        chips.forEach(function (other) { other.setAttribute('aria-pressed', other === chip ? 'true' : 'false'); });
      }, 'chip');
      categories.appendChild(chip);
      return chip;
    });
    // 16px on a narrow screen: below it iOS zooms the page when the field is focused
    draftNote = make('textarea');
    draftNote.setAttribute('placeholder', 'What should change here?');
    draftNote.setAttribute('aria-label', 'Note');
    draftNote.addEventListener('keydown', function (event) {
      if (event.key !== 'Enter' || !(event.metaKey || event.ctrlKey)) return;
      event.preventDefault();
      addPin(draftNote.value);
    });
    var row = make('div', 'row end');
    row.appendChild(control('Discard', closeDraft, 'ghost'));
    row.appendChild(control('Add pin', function () { addPin(draftNote.value); }, 'primary'));
    [make('div', 'grab'), categories, draftNote, row].forEach(function (part) { card.appendChild(part); });
    return card;
  }
  function render() {
    empty(ui.panel);
    if (draft) ui.panel.appendChild(draftView());
    else if (annotating && !busy) ui.panel.appendChild(barView());
    if (notice && !draft) {
      var toast = make('div', 'toast', notice);
      toast.setAttribute('role', 'status');
      ui.panel.appendChild(toast);
    }
    ui.orb.setAttribute('aria-expanded', annotating ? 'true' : 'false');
    var label = 'Relay Annotate' + (pins.length ? ', ' + pins.length + (pins.length === 1 ? ' saved pin' : ' saved pins') : '');
    ui.orb.setAttribute('aria-label', label);
    ui.orb.setAttribute('title', label);
    ui.count.textContent = pins.length ? String(pins.length) : '';
    place();
    if (draft) draftNote.focus();
  }
  function outline(r, label, isDraft) {
    var node = make('div', isDraft ? 'outline draft' : 'outline');
    node.style.cssText = 'left:' + r.x + 'px;top:' + r.y + 'px;width:' + r.width + 'px;height:' + r.height + 'px';
    if (label) node.appendChild(make('div', 'badge', label));
    return node;
  }
  function renderMarkers() {
    empty(ui.markers);
    if (!annotating) return;
    pins.forEach(function (pin, index) { ui.markers.appendChild(outline(rectOfTarget(pin.target), String(index + 1), false)); });
    if (draft) ui.markers.appendChild(outline(rectOfTarget(draft.target), '', true));
  }

  // The full-viewport overlay of Box mode sits above canvases and nested iframes, which would swallow a click or a drag.
  function clampBox(box) {
    var width = Math.min(box.width, window.innerWidth);
    var height = Math.min(box.height, window.innerHeight);
    return { x: Math.round(Math.max(0, Math.min(box.x, window.innerWidth - width))), y: Math.round(Math.max(0, Math.min(box.y, window.innerHeight - height))), width: Math.round(width), height: Math.round(height) };
  }
  function dragBox(from) {
    return clampBox({ x: Math.min(from.x0, from.x1), y: Math.min(from.y0, from.y1), width: Math.max(MIN_DRAG, Math.abs(from.x1 - from.x0)), height: Math.max(MIN_DRAG, Math.abs(from.y1 - from.y0)) });
  }
  function drawRubber() {
    var box = dragBox(drag);
    rubber.style.display = 'block';
    rubber.style.left = box.x + 'px';
    rubber.style.top = box.y + 'px';
    rubber.style.width = box.width + 'px';
    rubber.style.height = box.height + 'px';
  }
  function onDown(event) {
    if (event.pointerType === 'mouse' && event.button !== 0) return;
    event.preventDefault();
    drag = { x0: event.clientX, y0: event.clientY, x1: event.clientX, y1: event.clientY };
    try { overlay.setPointerCapture(event.pointerId); } catch (e) { /* no capture: moves outside the overlay are missed */ }
  }
  function onMove(event) {
    if (!drag) return;
    drag.x1 = event.clientX;
    drag.y1 = event.clientY;
    drawRubber();
  }
  function onUp(event) {
    if (!drag) return;
    var from = drag;
    onCancel();
    from.x1 = event.clientX;
    from.y1 = event.clientY;
    var moved = Math.abs(from.x1 - from.x0) >= MIN_DRAG || Math.abs(from.y1 - from.y0) >= MIN_DRAG;
    var box = moved ? dragBox(from) : clampBox({ x: from.x1 - TAP_SIZE / 2, y: from.y1 - TAP_SIZE / 2, width: TAP_SIZE, height: TAP_SIZE });
    draftPin({ box: { x: box.x + window.scrollX, y: box.y + window.scrollY, width: box.width, height: box.height } });
  }
  function onCancel() {
    drag = null;
    rubber.style.display = 'none';
    if (buried) promote();
  }

  // The top layer is above every z-index, and what entered it last is on top: so ours leave and re-enter it to pass the page's own.
  // A browser without it, or one that refuses, keeps them fixed at the highest z-indexes.
  function topLayer(node, on) {
    try { if (on) node.showPopover(); else node.hidePopover(); } catch (e) { /* refused, or already so */ }
  }
  function promote() {
    if (!ui.popover || promoting) return;
    // leaving the top layer drops the pointer capture: a drag in progress is let finish first
    buried = !!(orbDrag || drag);
    if (buried) return;
    promoting = true;
    // leaving it also blurs a focused note, which gets its focus back
    var focused = ui.root.activeElement;
    var layers = overlay && overlay.style.display === 'block' ? [overlay, ui.host] : [ui.host];
    layers.forEach(function (node) { topLayer(node, false); topLayer(node, true); });
    if (focused) focused.focus({ preventScroll: true });
    promoting = false;
  }
  function bringsLayer(node) {
    return node.nodeType === 1 && !ownUi(node) && (node.matches(PAGE_LAYERS) || node.querySelector(PAGE_LAYERS) !== null);
  }
  function watchLayers() {
    // a popover's toggle does not bubble, so it is caught on the way down
    document.addEventListener('toggle', function (event) {
      if (event.newState === 'open' && !ownUi(event.target)) promote();
    }, true);
    if (typeof window.MutationObserver !== 'function') return;
    new window.MutationObserver(function (records) {
      var opened = records.some(function (record) {
        if (record.type === 'attributes') return record.target.matches('dialog[open]');
        return Array.prototype.some.call(record.addedNodes, bringsLayer);
      });
      if (opened) promote();
    }).observe(document.documentElement, { subtree: true, childList: true, attributes: true, attributeFilter: ['open'] });
  }
  function setOverlay(on) {
    if (!overlay && on) {
      overlay = make('div');
      overlay.setAttribute('data-relay-bridge-ui', '');
      if (ui.popover) overlay.setAttribute('popover', 'manual');
      // the size, margin, border and padding undo the browser's popover defaults
      overlay.style.cssText = 'position:fixed;left:0;top:0;right:0;bottom:0;width:auto;height:auto;margin:0;border:0;padding:0;z-index:2147483646;background:transparent;cursor:crosshair;touch-action:none;user-select:none;-webkit-user-select:none';
      rubber = make('div');
      rubber.style.cssText = 'position:absolute;display:none;pointer-events:none;border:2px solid #9b85d0;background:rgba(155,133,208,.18);border-radius:2px';
      overlay.appendChild(rubber);
      overlay.addEventListener('pointerdown', onDown);
      overlay.addEventListener('pointermove', onMove);
      overlay.addEventListener('pointerup', onUp);
      overlay.addEventListener('pointercancel', onCancel);
      document.documentElement.appendChild(overlay);
    }
    if (!overlay) return;
    var was = overlay.style.display === 'block';
    overlay.style.display = on ? 'block' : 'none';
    if (!ui.popover || was === on) return;
    // the orb and its panel go back above the overlay that just entered
    if (on) promote();
    else topLayer(overlay, false);
  }
  // What takes the owner's clicks: nothing while a note is drafted or sent, else the page's elements or the overlay.
  function applyTarget() {
    var active = annotating && !draft && !busy;
    var wantPicker = active && mode === 'element';
    if (wantPicker !== picking) { picking = wantPicker; setPicker(wantPicker); }
    setOverlay(active && mode === 'box');
  }
  function setMode(next) {
    mode = next;
    applyTarget();
    render();
  }

  function start() {
    annotating = true;
    notice = '';
    var media = document.documentElement.querySelector('canvas,iframe') !== null;
    mode = media ? 'box' : 'element';
    liveOffered = !isAttached() && media && canLiveCapture() && hasUnrenderableMedia();
    // a page this cannot draw has no other faithful picture, so the browser's own is the default
    liveTab = liveOffered;
    applyTarget();
    document.addEventListener('keydown', onKey, true);
    window.addEventListener('scroll', renderMarkers, true);
    renderMarkers();
    render();
  }
  // closes the toolbar and keeps the pins for when the orb opens it again
  function collapse() {
    annotating = false;
    draft = null;
    draftNote = null;
    notice = '';
    applyTarget();
    document.removeEventListener('keydown', onKey, true);
    window.removeEventListener('scroll', renderMarkers, true);
    renderMarkers();
    render();
  }
  function cancel() {
    pins = [];
    collapse();
  }
  function onKey(event) {
    if (event.key !== 'Escape' || busy) return;
    if (draft) closeDraft();
    else collapse();
  }

  function closeDraft() {
    draft = null;
    draftNote = null;
    applyTarget();
    renderMarkers();
    render();
  }
  function draftPin(target) {
    if (busy) return;
    if (pins.length >= MAX_PINS) return say('At most ' + MAX_PINS + ' pins: send these first.');
    draft = { target: target, category: CATEGORIES[0] };
    applyTarget();
    renderMarkers();
    render();
  }
  function addPin(note) {
    var target = draft.target;
    var element = target.element || null;
    pins.push({ target: target, category: draft.category, note: clip(note), selector: element ? selectorOf(element) : null, text: element ? clip((element.textContent || '').trim()) : null });
    notice = '';
    closeDraft();
  }

  function finish(text, sent) {
    busy = false;
    ui.panel.style.visibility = '';
    ui.orb.style.visibility = '';
    if (sent) cancel();
    else applyTarget();
    say(text);
    if (sent) setTimeout(function () { if (notice === text) say(''); }, 4000);
  }
  function sentText(response, data) {
    if (!response.ok) return 'Not sent: ' + clip(data.error || 'HTTP ' + response.status);
    return data.screenshotPath === null ? 'Sent to Lead Chat (no screenshot).' : 'Sent to Lead Chat.';
  }
  function post(body, nonce) {
    if (typeof realFetch !== 'function') return finish('Not sent: this browser cannot send it.', false);
    var headers = { 'content-type': 'application/json', 'x-relay-bridge': '1' };
    if (nonce) headers[NONCE_HEADER] = nonce;
    realFetch.call(window, endpoint, { method: 'POST', credentials: 'same-origin', headers: headers, body: JSON.stringify(body) }).then(
      function (response) {
        return response.json().then(function (data) { return data; }, function () { return {}; }).then(function (data) {
          finish(sentText(response, data), response.ok);
        });
      },
      function (error) { finish('Not sent: ' + clip(describe(error)), false); }
    );
  }

  // Live tab capture: the browser's own picture of this tab (canvas, WebGL and nested iframes as they are), which the owner
  // allows in a prompt of the browser's. Only a secure context has it; touch emulation in a desktop browser's Device Mode keeps it.
  function canLiveCapture() {
    if (typeof window.isSecureContext !== 'undefined' && !window.isSecureContext) return false;
    return typeof navigator !== 'undefined' && !!navigator.mediaDevices && typeof navigator.mediaDevices.getDisplayMedia === 'function';
  }
  // a stream's video reports 0×0 until its first frame is decoded; one that never does within the bound is no picture at all
  function whenDecoded(video, ready) {
    var settled = false;
    function decoded() { return typeof video.videoWidth !== 'number' || (video.videoWidth > 0 && video.videoHeight > 0); }
    function settle(ok) {
      if (settled) return;
      settled = true;
      ready(ok);
    }
    function poll() {
      if (settled) return;
      if (decoded()) return settle(true);
      requestAnimationFrame(poll);
    }
    setTimeout(function () { settle(decoded()); }, LIVE_FRAME_WAIT_MS);
    if (typeof video.addEventListener === 'function') video.addEventListener('loadeddata', poll);
    poll();
  }
  function frameOf(video, callouts) {
    try {
      var canvas = document.createElement('canvas');
      canvas.width = window.innerWidth;
      canvas.height = window.innerHeight;
      var ctx = canvas.getContext('2d');
      ctx.drawImage(video, 0, 0, canvas.width, canvas.height);
      drawPins(ctx, callouts);
      return encode(canvas);
    } catch (e) { return null; }
  }
  function liveCapture(callouts, done) {
    var stream = null;
    var ended = false;
    function end(url) {
      if (ended) return;
      ended = true;
      if (stream) stream.getTracks().forEach(function (track) { track.stop(); });
      ui.host.style.visibility = '';
      done(url);
    }
    // the bridge's own orb is part of what the browser sees, so it steps aside for two frames
    navigator.mediaDevices.getDisplayMedia({ video: true, preferCurrentTab: true }).then(function (media) {
      stream = media;
      var video = document.createElement('video');
      video.muted = true;
      video.srcObject = media;
      ui.host.style.visibility = 'hidden';
      return video.play().then(function () {
        whenDecoded(video, function (ok) {
          if (!ok) return end(null);
          requestAnimationFrame(function () { requestAnimationFrame(function () { end(frameOf(video, callouts)); }); });
        });
      });
    }).then(undefined, function () { end(null); });
  }
  function annotationBody(payload) {
    return {
      kind: 'web', route: route(), viewport: { width: viewportSize(window.innerWidth), height: viewportSize(window.innerHeight) },
      scrollY: Math.max(0, Math.round(window.scrollY)), pins: payload, consoleErrors: recent.console.slice(), networkErrors: recent.network.slice()
    };
  }
  // Inside Relay's Preview Browser the host captures the tab itself on this request, so only the orb and panel step aside: the markers
  // are the callouts, and the compositor draws them where they are. The nonce ties the request to this tab's binding call.
  function sendAttached(payload) {
    renderMarkers();
    var nonce = randomNonce();
    window[BINDING_NAME](nonce);
    ui.panel.style.visibility = 'hidden';
    ui.orb.style.visibility = 'hidden';
    post(annotationBody(payload), nonce);
  }
  function sendAnnotation() {
    if (busy || pins.length === 0) return;
    busy = true;
    applyTarget();
    say('Sending…');
    var payload = pinPayload();
    if (isAttached()) return sendAttached(payload);
    // the callouts are drawn on the capture; a page that cannot be captured is sent with its callouts and no screenshot
    (liveTab && liveOffered ? liveCapture : capture)(payload, function (dataUrl) {
      var body = annotationBody(payload);
      if (dataUrl) body.screenshotDataUrl = dataUrl;
      post(body);
    });
  }

  function mountPill() {
    var host = document.createElement('div');
    host.setAttribute('data-relay-bridge-ui', '');
    var root = host.attachShadow({ mode: 'closed' });
    var style = make('style');
    style.textContent = STYLE;
    var orb = orbButton();
    ui = { host: host, root: root, popover: typeof host.showPopover === 'function', orb: orb, count: orb.lastChild, markers: make('div'), panel: make('div', 'dock') };
    if (ui.popover) host.setAttribute('popover', 'manual');
    parked = readPos();
    host.style.cssText = 'all:initial;display:block;position:fixed;inset:auto;margin:0;border:0;padding:0;background:transparent;overflow:visible;z-index:2147483647';
    ['keydown', 'keyup', 'keypress'].forEach(function (type) { root.addEventListener(type, function (event) { event.stopPropagation(); }); });
    [style, ui.orb, ui.markers, ui.panel].forEach(function (part) { root.appendChild(part); });
    document.documentElement.appendChild(host);
    if (ui.popover) {
      topLayer(host, true);
      watchLayers();
    }
    window.addEventListener('resize', function () { place(); renderMarkers(); });
    render();
  }
`;
