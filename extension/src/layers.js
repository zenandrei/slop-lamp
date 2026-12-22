// Overlay layers that scroll with the page.
//
// Moving marks from a scroll handler always trails the page: the browser scrolls on its compositor
// thread and JavaScript only hears about it afterwards. So marks sit in layers whose movement is a
// scroll-linked animation (ScrollTimeline). The browser moves them in the same frame as the content,
// even while the page's main thread is busy. There is one layer per scrolling element, nested the way
// the page nests them, and nothing is added to the page's own DOM.

const FAR = 1e6; // px; the timeline range is in pixels, so it stays right when the page grows

const scrolls = (cs, a) => ({
  x: /auto|scroll/.test(cs.overflowX) && a.scrollWidth > a.clientWidth + 1,
  y: /auto|scroll/.test(cs.overflowY) && a.scrollHeight > a.clientHeight + 1,
});

// Transforms and friends make an ancestor the containing block, even for fixed elements.
const holdsFixed = (cs) => cs.transform !== 'none' || cs.translate !== 'none' || cs.scale !== 'none' || cs.rotate !== 'none' || cs.perspective !== 'none'
  || cs.filter !== 'none' || /transform|perspective|filter/.test(cs.willChange) || /paint|layout|strict|content/.test(cs.contain);

/**
 * How an element is attached to the page:
 *   scrollers: elements that scroll it, innermost first (the window is document.scrollingElement)
 *   crops:     other ancestors that crop it, such as carousels
 * An absolutely positioned element only answers to ancestors from its containing block up,
 * a fixed one only to those from a transformed ancestor up.
 */
export function attachment(el) {
  const scrollers = [], crops = [];
  const viewport = document.scrollingElement;
  let pos = getComputedStyle(el).position;
  for (let a = el.parentElement || el.getRootNode().host; a && a !== document.documentElement; a = a.parentElement || a.getRootNode().host) {
    // <body> scrolls the window, unless <html> has its own overflow
    if (a === document.body && getComputedStyle(document.documentElement).overflowY === 'visible') break;
    const cs = getComputedStyle(a);
    const holds = holdsFixed(cs), contains = holds || cs.position !== 'static';
    if ((pos === 'fixed' && !holds) || (pos === 'absolute' && !contains)) continue;
    const s = scrolls(cs, a);
    if (s.x || s.y) scrollers.push(a);
    else if (cs.overflowX !== 'visible' || cs.overflowY !== 'visible') crops.push({ a, x: cs.overflowX !== 'visible', y: cs.overflowY !== 'visible' });
    if (contains) pos = cs.position;
  }
  if (pos !== 'fixed' && viewport) scrollers.push(viewport);
  return { scrollers, crops };
}

export function createLayers(root) {
  const layers = new Map(); // scroller -> { clipped, free }

  function make(scroller, parent, clip) {
    const isViewport = scroller === document.scrollingElement;
    const port = document.createElement('div'), x = document.createElement('div'), y = document.createElement('div');
    port.className = `port${clip && !isViewport ? ' clip' : ''}`;
    x.className = y.className = 'moves';
    port.append(x); x.append(y);
    (parent?.y || root).append(port);
    const rtl = getComputedStyle(scroller).direction === 'rtl';
    const link = (node, axis, to) => node.animate({ transform: ['translate(0px, 0px)', to] },
      { timeline: new ScrollTimeline({ source: scroller, axis }), rangeStart: '0px', rangeEnd: `${FAR}px`, fill: 'both' });
    link(y, 'y', `translate(0px, ${-FAR}px)`);
    link(x, 'x', `translate(${rtl ? FAR : -FAR}px, 0px)`);
    return { scroller, parent, port, y, isViewport, key: '' };
  }

  // Viewport coordinates -> coordinates inside a layer. They don't change while the page scrolls.
  function toLayer(layer, left, top) {
    if (!layer) return [left, top];
    const s = layer.scroller;
    if (layer.isViewport) return [left + s.scrollLeft, top + s.scrollTop];
    const b = s.getBoundingClientRect();
    return [left - b.left - s.clientLeft + s.scrollLeft, top - b.top - s.clientTop + s.scrollTop];
  }

  /** The layer for a chain of scrollers (innermost first). `clip` false: for the card, which may stick out. */
  function layerFor(scrollers, clip = true) {
    let layer = null;
    const kind = clip ? 'clipped' : 'free';
    for (let i = scrollers.length - 1; i >= 0; i--) {
      const entry = layers.get(scrollers[i]) || {};
      if (!entry[kind] || entry[kind].parent !== layer) {
        entry[kind]?.port.remove();
        entry[kind] = make(scrollers[i], layer, clip);
        layers.set(scrollers[i], entry);
      }
      layer = entry[kind];
    }
    return layer;
  }

  /** Put a node into a layer at a viewport position. */
  function put(node, layer, left, top) {
    const into = layer?.y || root;
    if (node.parentNode !== into) into.append(node);
    const [x, y] = toLayer(layer, left, top);
    const t = `translate(${x}px, ${y}px)`;
    if (node.style.transform !== t) node.style.transform = t;
  }

  /** Line the layers up with their scrollers again: they resize, move, and come and go. */
  function refresh() {
    for (const [scroller, entry] of layers) {
      if (!scroller.isConnected) {
        entry.clipped?.port.remove(); entry.free?.port.remove();
        layers.delete(scroller);
        continue;
      }
      for (const l of [entry.clipped, entry.free]) {
        if (!l || l.isViewport) continue;
        const b = scroller.getBoundingClientRect();
        const [x, y] = toLayer(l.parent, b.left + scroller.clientLeft, b.top + scroller.clientTop);
        const key = `${x},${y},${scroller.clientWidth},${scroller.clientHeight}`;
        if (key === l.key) continue;
        l.key = key;
        Object.assign(l.port.style, { left: `${x}px`, top: `${y}px`, width: `${scroller.clientWidth}px`, height: `${scroller.clientHeight}px` });
      }
    }
  }

  return { layerFor, put, refresh };
}
