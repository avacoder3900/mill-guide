// Smoke test: load js/app.js in a fake DOM so load-order/startup errors fail `npm test`.
const els = {};
const el = () => new Proxy({ style: {}, classList: { toggle() {}, add() {}, remove() {} }, dataset: {}, children: [], addEventListener() {}, getBoundingClientRect: () => ({ width: 800, height: 600, left: 0, top: 0 }), getContext: () => new Proxy({}, { get: () => () => {} }), setPointerCapture() {}, insertAdjacentHTML() {}, click() {} },
  { get(t, k) { return k in t ? t[k] : (k === 'value' ? '0' : k === 'checked' ? false : undefined); }, set(t, k, v) { t[k] = v; return true; } });
globalThis.document = { getElementById: (id) => (els[id] ||= el()), querySelectorAll: () => [], addEventListener() {}, body: el(), documentElement: el(), activeElement: null, createElement: el };
globalThis.window = { addEventListener() {}, devicePixelRatio: 1 };
globalThis.localStorage = { s: { 'mill-guide': JSON.stringify({ cal: { invert: { y: false } } }) }, getItem(k) { return this.s[k] ?? null; }, setItem(k, v) { this.s[k] = v; } };
globalThis.ResizeObserver = class { observe() {} };
globalThis.requestAnimationFrame = () => {};
Object.defineProperty(globalThis, 'navigator', { value: { userAgent: 'test' }, configurable: true });
globalThis.location = { protocol: 'https:' };
await import('../js/app.js');
const saved = JSON.parse(localStorage.getItem('mill-guide'));
if (saved.v !== 2 || saved.cal.invert.y !== true) throw new Error('settings migration failed: ' + JSON.stringify(saved.cal.invert));
if (typeof els['btn-sim'].onclick !== 'function' || typeof els['flip-y'].onclick !== 'function') throw new Error('buttons not wired');
console.log('ok app.js boots, buttons wired, old Y setting migrated to flipped');
process.exit(0); // app.js starts timers; don't wait for them
