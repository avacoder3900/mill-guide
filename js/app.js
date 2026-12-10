// app.js — UI wiring: sources → work coordinates → guidance; DXF → plan → canvas.
import { parseDXF, unitScale, primitivesToPaths, bounds, rotateGeometry, anchorGeometry } from './geometry.js';
import { planJob, toGcode, DEFAULT_CUT } from './planner.js';
import { guide } from './guidance.js';
import { SimulatorSource, SerialDroSource, BleDroSource, GrblController } from './sources.js';

const $ = (id) => document.getElementById(id);

// ------------------------------------------------------------ settings
const DEFAULTS = {
  ...DEFAULT_CUT,
  tolerance: 0.05, pathTolerance: 0.15, microStep: 0.5, frame: 'tool', units: 'auto', rotation: 0, anchor: 'file',
  // LMS scales: 0.0002" resolution = 5000 counts/inch ≈ 196.85 counts/mm. Verify with the calibrate tool.
  cal: { x: 196.85, y: 196.85, z: 196.85, invert: { x: false, y: true, z: false } }, // 4190: Y scale counts backwards
};
const SETTINGS_VERSION = 2;
const S = loadSettings();
function loadSettings() {
  try {
    const s = JSON.parse(localStorage.getItem('mill-guide') || '{}');
    const out = { ...DEFAULTS, ...s, cal: { ...DEFAULTS.cal, ...(s.cal || {}), invert: { ...DEFAULTS.cal.invert, ...(s.cal?.invert || {}) } } };
    // v2: on the 4190 the Y scale reads backwards relative to the DXF (tool moving
    // toward the column must move the dot "up"/away on the drawing). Older saved
    // settings had Y un-flipped — reset it once; Flip Y can still change it after.
    if ((s.v || 1) < SETTINGS_VERSION) out.cal.invert.y = true;
    out.v = SETTINGS_VERSION;
    return out;
  } catch { return { ...structuredClone(DEFAULTS), v: SETTINGS_VERSION }; }
}
const save = () => localStorage.setItem('mill-guide', JSON.stringify(S));
save();

const NUM_FIELDS = ['toolDia', 'totalDepth', 'depthPerPass', 'safeZ', 'feed', 'plungeFeed', 'tolerance', 'pathTolerance', 'microStep'];
const SEL_FIELDS = ['compensation', 'direction', 'mode', 'frame', 'units'];
const PLAN_FIELDS = new Set(['toolDia', 'totalDepth', 'depthPerPass', 'safeZ', 'compensation', 'direction', 'mode', 'units']);
for (const k of NUM_FIELDS) { $(k).value = S[k]; $(k).addEventListener('change', () => { S[k] = parseFloat($(k).value); save(); if (PLAN_FIELDS.has(k)) replan(); update(); }); }
for (const k of SEL_FIELDS) { $(k).value = S[k]; $(k).addEventListener('change', () => { S[k] = $(k).value; save(); if (k === 'units') loadGeometry(); else if (PLAN_FIELDS.has(k)) replan(); update(); }); }
for (const a of ['x', 'y', 'z']) {
  $('cal-' + a).value = S.cal[a];
  $('cal-' + a).addEventListener('change', () => { S.cal[a] = parseFloat($('cal-' + a).value) || 1; save(); });
  $('inv-' + a).checked = S.cal.invert[a];
  $('inv-' + a).addEventListener('change', () => setInvert(a, $('inv-' + a).checked));
}

// ------------------------------------------------------------ state
const st = {
  src: null,           // primary position source (DRO / BLE / simulator)
  grbl: null,          // motion controller (optional)
  mpos: null,          // primary machine position
  gpos: null,          // GRBL machine position
  zero: { x: 0, y: 0, z: 0 },
  gzero: null,         // GRBL machine coords of work zero
  dxfText: null, dxfName: '', geom: null,
  plan: null, step: 0, trail: [],
  running: false, stopReq: false,
};
const status = (t) => { $('status').textContent = t; };

function workPos() {
  if (st.mpos) return { x: st.mpos.x - st.zero.x, y: st.mpos.y - st.zero.y, z: st.mpos.z == null ? null : st.mpos.z - st.zero.z };
  if (st.gpos && st.gzero) return { x: st.gpos.x - st.gzero.x, y: st.gpos.y - st.gzero.y, z: st.gpos.z - st.gzero.z };
  if (st.gpos) return { ...st.gpos };
  return null;
}

// ------------------------------------------------------------ sources
const getCal = () => S.cal;
function attach(src) {
  src.onStatus = status;
  src.onRaw = (t) => { const r = $('raw'); r.textContent = (r.textContent + t).slice(-3000); r.scrollTop = r.scrollHeight; };
  src.onPos = (p) => {
    st.mpos = { x: p.x ?? st.mpos?.x ?? 0, y: p.y ?? st.mpos?.y ?? 0, z: p.z ?? st.mpos?.z ?? null };
    onPosition();
  };
}
async function useSource(src) {
  if (st.src) await st.src.disconnect();
  st.src = null; st.mpos = null;
  attach(src);
  try {
    await src.connect();
    st.src = src;
    $('dro-src').textContent = src.name;
    $('btn-disc').disabled = false;
  } catch (e) {
    if (e.name !== 'NotFoundError') status('Connect failed: ' + e.message); // NotFoundError = picker cancelled
  }
  update();
}
$('btn-dro').onclick = () => useSource(new SerialDroSource(getCal));
$('btn-ble').onclick = () => useSource(new BleDroSource(getCal));
$('btn-sim').onclick = () => useSource(new SimulatorSource());
$('btn-disc').onclick = async () => { await st.src?.disconnect(); st.src = null; st.mpos = null; $('dro-src').textContent = 'no source'; $('btn-disc').disabled = true; status('Disconnected'); update(); };

// calibration helper
let calMark = null;
$('cal-mark').onclick = () => { calMark = { ...(st.src?.parser?.lastCounts || {}) }; status('Calibration start marked — move one axis a known distance, then Apply'); };
$('cal-apply').onclick = () => {
  const a = $('cal-axis').value, d = parseFloat($('cal-dist').value);
  const now = st.src?.parser?.lastCounts?.[a];
  if (!calMark || calMark[a] == null || now == null || !d) { status('Calibration needs raw counts from the DRO (TouchDRO format) and a mark'); return; }
  S.cal[a] = Math.abs((now - calMark[a]) / d); $('cal-' + a).value = S.cal[a].toFixed(3); save();
  status(`${a.toUpperCase()} = ${S.cal[a].toFixed(3)} counts/mm`);
};

// Flip an axis's DRO direction. The zero point stays on the same physical spot:
// machine coords change sign, so the stored zero does too.
function setInvert(a, on) {
  if (S.cal.invert[a] === on) return;
  S.cal.invert[a] = on; save();
  st.zero[a] = -st.zero[a];
  if (st.mpos && st.mpos[a] != null) st.mpos[a] = -st.mpos[a];
  st.trail = [];
  paintFlips();
  status(`${a.toUpperCase()} direction ${on ? 'flipped' : 'back to normal'}`);
  onPosition();
}
function paintFlips() {
  for (const a of ['x', 'y', 'z']) {
    $('inv-' + a).checked = S.cal.invert[a];
    const b = $('flip-' + a);
    b.style.background = S.cal.invert[a] ? 'var(--accent)' : ''; b.style.color = S.cal.invert[a] ? '#111' : '';
  }
}
for (const a of ['x', 'y', 'z']) $('flip-' + a).onclick = () => setInvert(a, !S.cal.invert[a]);
paintFlips();

// ------------------------------------------------------------ work zero
function setZero(axes, shift = {}) {
  if (!st.mpos && !st.gpos) { status('No position yet — connect a source first'); return; }
  for (const a of axes) {
    if (st.mpos && st.mpos[a] != null) st.zero[a] = st.mpos[a] + (shift[a] || 0);
    if (st.gpos) { st.gzero = st.gzero || { ...st.gpos }; st.gzero[a] = st.gpos[a] + (shift[a] || 0); }
  }
  st.trail = [];
  status(`Zeroed ${axes.join('').toUpperCase()}`);
  replan();
  update();
}
$('zero-xy').onclick = () => setZero(['x', 'y']);
$('zero-x').onclick = () => setZero(['x']);
$('zero-y').onclick = () => setZero(['y']);
$('zero-z').onclick = () => setZero(['z']);
$('zero-edge').onclick = () => {
  const side = $('edge-side').value, r = parseFloat($('edge-dia').value) / 2;
  if (side === '0') return setZero(['x', 'y']);
  const axis = side[0], sign = side[1] === '-' ? 1 : -1; // finder left of edge → edge is +r away
  setZero([axis], { [axis]: sign * r });
};

// ------------------------------------------------------------ DXF
$('btn-open').onclick = () => $('file').click();
$('file').onchange = async () => { const f = $('file').files[0]; if (f) openDxf(await f.text(), f.name); };
$('btn-sample').onclick = async () => { const r = await fetch('samples/test-part.dxf'); openDxf(await r.text(), 'test-part.dxf'); };
const main = $('main');
main.addEventListener('dragover', (e) => { e.preventDefault(); main.classList.add('dragging'); });
main.addEventListener('dragleave', () => main.classList.remove('dragging'));
main.addEventListener('drop', async (e) => {
  e.preventDefault(); main.classList.remove('dragging');
  const f = e.dataTransfer.files[0]; if (f) openDxf(await f.text(), f.name);
});

function openDxf(text, name) {
  st.dxfText = text; st.dxfName = name;
  try { localStorage.setItem('mill-guide-dxf', JSON.stringify({ text, name })); } catch { /* too big to keep — fine */ }
  loadGeometry();
  fit();
}
function loadGeometry() {
  if (!st.dxfText) return;
  const warn = $('dxf-warn'); warn.innerHTML = '';
  try {
    const parsed = parseDXF(st.dxfText);
    let scale = S.units === 'mm' ? 1 : S.units === 'in' ? 25.4 : unitScale(parsed.insunits);
    const msgs = [...parsed.warnings];
    if (scale == null) { scale = 1; msgs.unshift('File has no units set — assuming mm. Change “Units” if it is in inches.'); }
    st.geom = anchorGeometry(rotateGeometry(primitivesToPaths(parsed.primitives, scale), S.rotation), S.anchor);
    const b = bounds([...st.geom.paths.map(p => p.pts), st.geom.points]);
    $('dxf-info').textContent = `${st.dxfName}: ${st.geom.paths.length} contours, ${st.geom.points.length} points · ${(b.maxX - b.minX).toFixed(2)} × ${(b.maxY - b.minY).toFixed(2)} mm · origin at (${b.minX.toFixed(1)}, ${b.minY.toFixed(1)}) → (${b.maxX.toFixed(1)}, ${b.maxY.toFixed(1)})`;
    for (const m of msgs) warn.insertAdjacentHTML('beforeend', `<div class="warn">⚠ ${m}</div>`);
    replan();
  } catch (e) {
    st.geom = null; st.plan = null;
    warn.innerHTML = `<div class="warn">✖ ${e.message}</div>`;
  }
  update();
}

// rotation (stays set for the next drawing too — shown next to the buttons)
const paintRot = () => { $('rot-val').textContent = `${S.rotation}°`; if (document.activeElement !== $('rot-deg')) $('rot-deg').value = S.rotation; };
function rotate(by) {
  S.rotation = (((S.rotation + by) % 360) + 360) % 360; save(); paintRot();
  if (st.dxfText) { loadGeometry(); fit(); }
}
$('rot-ccw').onclick = () => rotate(90);
$('rot-cw').onclick = () => rotate(-90);

// part zero at a corner / center of the drawing (two selects kept in step)
function setAnchor(v) {
  S.anchor = v; save();
  $('anchor').value = v; $('vanchor').value = v;
  if (st.dxfText) { loadGeometry(); fit(); }
  const names = { file: 'the drawing origin', bl: 'the bottom-left corner', br: 'the bottom-right corner', tl: 'the top-left corner', tr: 'the top-right corner', c: 'the center' };
  status(`0,0 is now ${names[v]} of the part — put the tool there and press Zero X Y`);
}
$('anchor').value = S.anchor; $('vanchor').value = S.anchor;
$('anchor').onchange = () => setAnchor($('anchor').value);
$('vanchor').onchange = () => setAnchor($('vanchor').value);
$('vrot-ccw').onclick = () => rotate(90);
$('vrot-cw').onclick = () => rotate(-90);
$('rot-deg').addEventListener('change', () => { const v = parseFloat($('rot-deg').value); if (Number.isFinite(v)) rotate(v - S.rotation); });
paintRot();

// ------------------------------------------------------------ planning
$('btn-plan').onclick = () => { replan(); update(); };
function replan() {
  if (!st.geom) return;
  const start = workPos() || { x: 0, y: 0 };
  st.plan = planJob(st.geom, { x: start.x, y: start.y }, S);
  st.step = 0;
  const s = st.plan.stats;
  const saved = s.greedyTravel > 0 ? ` (2-opt saved ${(s.greedyTravel - s.travel).toFixed(1)} mm)` : '';
  $('plan-info').innerHTML = `${s.features} features · ${s.steps} steps<br>Cutting ${s.cutLen.toFixed(1)} mm · positioning ${s.travel.toFixed(1)} mm ${S.mode === 'manual' ? '(handwheel X+Y)' : ''}${saved}` +
    st.plan.warnings.map(w => `<div class="warn">⚠ ${w}</div>`).join('');
  renderStepList();
}

function stepText(s, i) {
  const f = (n) => n.toFixed(2).padStart(8);
  if (s.type === 'cut' || s.type === 'rapid') return `${String(i + 1).padStart(4)} ${s.type === 'cut' ? 'CUT  ' : 'MOVE '} X${f(s.to.x)} Y${f(s.to.y)}`;
  return `${String(i + 1).padStart(4)} ${s.type.toUpperCase().padEnd(5)} Z${f(s.to.z)}`;
}
function renderStepList() {
  const el = $('steplist');
  if (!st.plan) { el.innerHTML = ''; return; }
  el.innerHTML = st.plan.steps.map((s, i) => `<div data-i="${i}">${stepText(s, i)}</div>`).join('');
  lastHi = -1;
  highlightStep();
}
el_on($('steplist'), 'click', (e) => { const i = e.target.dataset?.i; if (i != null) { st.step = +i; update(); } });
function el_on(el, ev, fn) { el.addEventListener(ev, fn); }
let lastHi = -1;
function highlightStep() {
  const el = $('steplist');
  const kids = el.children;
  if (!kids.length) return;
  // only touch rows that changed state (lists can be thousands of rows)
  const lo = Math.min(lastHi < 0 ? 0 : lastHi, st.step), hi = Math.max(lastHi, st.step);
  for (let i = Math.max(0, lo - 1); i <= Math.min(kids.length - 1, hi + 1); i++) {
    kids[i].className = i === st.step ? 'cur' : i < st.step ? 'done' : '';
  }
  if (lastHi < 0) for (let i = 0; i < kids.length; i++) kids[i].className = i === st.step ? 'cur' : i < st.step ? 'done' : '';
  lastHi = st.step;
  const cur = kids[st.step];
  if (cur) { const top = cur.offsetTop - el.clientHeight / 2; if (Math.abs(el.scrollTop - top) > el.clientHeight / 3) el.scrollTop = top; }
}

// ------------------------------------------------------------ guidance loop
let lastG = null;
function onPosition() {
  const p = workPos();
  if (p) {
    const t = st.trail[st.trail.length - 1];
    if (!t || Math.hypot(t.x - p.x, t.y - p.y) > 0.05) { st.trail.push({ x: p.x, y: p.y, cutting: p.z != null && p.z < 0 }); if (st.trail.length > 20000) st.trail.shift(); }
  }
  if (!st.running && $('auto-adv').checked && st.plan) {
    for (let n = 0; n < 5000 && st.step < st.plan.steps.length; n++) {
      const g = guide(st.plan.steps[st.step], p, S);
      if (!g.arrived || g.needsConfirm) break;
      st.step++;
    }
  }
  update();
}

function update() {
  const p = workPos();
  const fmt = (v) => (v == null ? '—' : (v >= 0 ? ' ' : '') + v.toFixed(3));
  $('dro-x').textContent = fmt(p?.x); $('dro-y').textContent = fmt(p?.y); $('dro-z').textContent = fmt(p?.z);
  if (st.mpos && st.gpos && st.gzero) {
    const gx = st.gpos.x - st.gzero.x, gy = st.gpos.y - st.gzero.y;
    const d = Math.hypot(p.x - gx, p.y - gy);
    $('dro-delta').innerHTML = `DRO vs GRBL: <span style="color:${d > 0.1 ? 'var(--bad)' : 'var(--ok)'}">${d.toFixed(3)} mm</span>${d > 0.1 ? ' — lost steps?' : ''}`;
  } else $('dro-delta').textContent = '';

  const steps = st.plan?.steps || [];
  const step = steps[st.step];
  const done = st.plan && st.step >= steps.length;
  const g = done ? { headline: '✔ Job complete', detail: 'Raise the tool and turn off the spindle.', moves: [], arrived: true } : guide(step, p, S);
  lastG = g;
  $('guide').classList.toggle('arrived', !!g.arrived);
  $('arrow').textContent = g.arrived ? '✔' : g.needsConfirm ? '⏎' : (g.moves?.[0]?.arrow || '·');
  $('headline').textContent = g.headline;
  $('detail').textContent = g.detail || (step ? step.label : '');
  $('offline').textContent = g.offLine ? `Off the line by ${Math.abs(g.crossTrack).toFixed(2)} mm (${g.crossTrack > 0 ? 'right' : 'left'} of path)` : '';
  $('progress').textContent = st.plan ? `Step ${Math.min(st.step + 1, steps.length)} / ${steps.length}` : '';
  highlightStep();
  const g2 = !!st.grbl?.connected;
  $('btn-run').disabled = !(g2 && st.plan && !st.running);
  for (const id of ['btn-hold', 'btn-resume', 'btn-stop']) $(id).disabled = !g2;
  dirty = true;
}

$('btn-next').onclick = () => { if (st.plan && st.step < st.plan.steps.length) st.step++; update(); };
$('btn-prev').onclick = () => { if (st.step > 0) st.step--; update(); };

// ------------------------------------------------------------ GRBL / automation
$('btn-grbl').onclick = async () => {
  if (st.grbl?.connected) { await st.grbl.disconnect(); st.grbl = null; st.gpos = null; $('btn-grbl').textContent = 'Connect GRBL'; update(); return; }
  const g = new GrblController();
  g.onStatus = (t) => { $('grbl-info').textContent = t; };
  g.onRaw = () => {};
  g.onPos = (p) => { st.gpos = p; $('grbl-info').textContent = `GRBL ${g.state} · MPos ${p.x.toFixed(3)}, ${p.y.toFixed(3)}, ${p.z.toFixed(3)}`; if (!st.src) onPosition(); else update(); };
  try { await g.connect(); st.grbl = g; $('btn-grbl').textContent = 'Disconnect GRBL'; if (!st.src) $('dro-src').textContent = 'GRBL'; }
  catch (e) { if (e.name !== 'NotFoundError') $('grbl-info').textContent = 'GRBL connect failed: ' + e.message; }
  update();
};
$('btn-gcode').onclick = () => {
  if (!st.plan) return status('Plan the job first');
  const blob = new Blob([toGcode(st.plan.steps, S).join('\n') + '\n'], { type: 'text/plain' });
  const a = document.createElement('a'); a.href = URL.createObjectURL(blob);
  a.download = (st.dxfName || 'job').replace(/\.dxf$/i, '') + '.nc'; a.click(); URL.revokeObjectURL(a.href);
};
$('btn-run').onclick = async () => {
  if (!$('run-ok').checked) return status('Tick the safety checkbox before running');
  if (!st.gzero) return status('Zero X, Y and Z with GRBL connected first, so the machine knows where the part is');
  const lines = toGcode(st.plan.steps, S);
  st.running = true; st.stopReq = false; st.step = 0; update();
  try {
    const z = st.gzero;
    await st.grbl.sendLine(`G10 L2 P1 X${z.x.toFixed(3)} Y${z.y.toFixed(3)} Z${z.z.toFixed(3)}`);
    await st.grbl.sendLine('G54');
    await st.grbl.run(lines, (i) => { st.step = Math.max(0, i - 3); update(); }, () => st.stopReq);
    status('Program sent — machine finishing last moves');
  } catch (e) { status('Run stopped: ' + e.message); }
  st.running = false; update();
};
$('btn-hold').onclick = () => st.grbl?.hold();
$('btn-resume').onclick = () => st.grbl?.resume();
$('btn-stop').onclick = () => { st.stopReq = true; st.grbl?.reset(); status('STOP sent (GRBL soft reset). Re-home / check position before continuing.'); };

// ------------------------------------------------------------ keyboard
window.addEventListener('keydown', (e) => {
  if (['INPUT', 'SELECT', 'TEXTAREA'].includes(e.target.tagName) && e.target.type !== 'checkbox') return;
  if (e.key === 'Escape') { if (st.grbl?.connected) { st.grbl.hold(); status('Feed hold'); } return; }
  if (e.key === ' ' || e.key === 'Enter') { e.preventDefault(); $('btn-next').click(); return; }
  if (e.key === 'Backspace') { e.preventDefault(); $('btn-prev').click(); return; }
  if (e.key === 'f' || e.key === 'F') { fit(); return; }
  const step = e.shiftKey ? 0.1 : e.ctrlKey ? 10 : 1;
  const jog = { ArrowLeft: [-step, 0, 0], ArrowRight: [step, 0, 0], ArrowUp: [0, step, 0], ArrowDown: [0, -step, 0], PageUp: [0, 0, 0.25], PageDown: [0, 0, -0.25] }[e.key];
  if (!jog) return;
  e.preventDefault();
  if (st.src instanceof SimulatorSource) st.src.jog(...jog);
  else if (st.grbl?.connected && !st.running) st.grbl.jog(...jog, 600).catch((err) => status(err.message));
});

// ------------------------------------------------------------ canvas
const cv = $('cv'), ctx = cv.getContext('2d');
const view = { s: 4, ox: 200, oy: 400 };
let dirty = true;
const W2S = (p) => ({ x: p.x * view.s + view.ox, y: -p.y * view.s + view.oy });

function resize() {
  const r = main.getBoundingClientRect(), dpr = window.devicePixelRatio || 1;
  cv.width = r.width * dpr; cv.height = r.height * dpr; ctx.setTransform(dpr, 0, 0, dpr, 0, 0); dirty = true;
}
new ResizeObserver(resize).observe(main);

function fit() {
  const lists = [];
  if (st.geom) lists.push(...st.geom.paths.map(p => p.pts), st.geom.points);
  if (st.plan) lists.push(...st.plan.features.map(f => f.pts));
  const p = workPos(); if (p) lists.push([p]);
  lists.push([{ x: 0, y: 0 }]);
  const b = bounds(lists);
  const r = main.getBoundingClientRect();
  const w = Math.max(10, b.maxX - b.minX), h = Math.max(10, b.maxY - b.minY);
  view.s = Math.min((r.width - 120) / w, (r.height - 120) / h);
  view.ox = r.width / 2 - ((b.minX + b.maxX) / 2) * view.s;
  view.oy = r.height / 2 + ((b.minY + b.maxY) / 2) * view.s;
  dirty = true;
}
$('btn-fit').onclick = fit;
$('btn-clear-trail').onclick = () => { st.trail = []; dirty = true; };

// pan with one finger/mouse, pinch-zoom with two, double-tap to fit
const ptrs = new Map();
let pinch = null, lastTap = 0;
function zoomAt(mx, my, k) { view.ox = mx - (mx - view.ox) * k; view.oy = my - (my - view.oy) * k; view.s *= k; dirty = true; }
cv.addEventListener('pointerdown', (e) => {
  cv.setPointerCapture(e.pointerId);
  ptrs.set(e.pointerId, { x: e.clientX, y: e.clientY });
  cv.style.cursor = 'grabbing';
  if (ptrs.size === 1) {
    const now = performance.now();
    if (e.pointerType !== 'mouse' && now - lastTap < 300) fit();
    lastTap = now;
  }
  pinch = null;
});
cv.addEventListener('pointermove', (e) => {
  const prev = ptrs.get(e.pointerId);
  if (!prev) return;
  const cur = { x: e.clientX, y: e.clientY };
  ptrs.set(e.pointerId, cur);
  if (ptrs.size === 1) {
    view.ox += cur.x - prev.x; view.oy += cur.y - prev.y;
  } else if (ptrs.size === 2) {
    const [a, b] = [...ptrs.values()];
    const r = cv.getBoundingClientRect();
    const mid = { x: (a.x + b.x) / 2 - r.left, y: (a.y + b.y) / 2 - r.top };
    const d = Math.hypot(a.x - b.x, a.y - b.y);
    if (pinch) { view.ox += mid.x - pinch.mid.x; view.oy += mid.y - pinch.mid.y; zoomAt(mid.x, mid.y, d / pinch.d); }
    pinch = { mid, d };
  }
  $('follow').checked = false; dirty = true;
});
const endPtr = (e) => { ptrs.delete(e.pointerId); pinch = null; if (!ptrs.size) cv.style.cursor = 'grab'; };
cv.addEventListener('pointerup', endPtr);
cv.addEventListener('pointercancel', endPtr);
cv.addEventListener('wheel', (e) => {
  e.preventDefault();
  const r = cv.getBoundingClientRect(), mx = e.clientX - r.left, my = e.clientY - r.top;
  const k = Math.exp(-e.deltaY * 0.0015);
  zoomAt(mx, my, k);
}, { passive: false });

function drawPolyline(pts, closed) {
  if (!pts.length) return;
  ctx.beginPath();
  let q = W2S(pts[0]); ctx.moveTo(q.x, q.y);
  for (let i = 1; i < pts.length; i++) { q = W2S(pts[i]); ctx.lineTo(q.x, q.y); }
  if (closed) ctx.closePath();
  ctx.stroke();
}

function draw() {
  requestAnimationFrame(draw);
  const p = workPos();
  if ($('follow').checked && p) {
    const r = main.getBoundingClientRect(), sp = W2S(p);
    if (Math.abs(sp.x - r.width / 2) > 2 || Math.abs(sp.y - r.height / 2) > 2) { view.ox += r.width / 2 - sp.x; view.oy += r.height / 2 - sp.y; dirty = true; }
  }
  if (!dirty) return;
  dirty = false;
  const r = main.getBoundingClientRect();
  ctx.clearRect(0, 0, r.width, r.height);

  // grid
  const minor = [0.1, 0.5, 1, 5, 10, 50, 100, 500].find(g => g * view.s >= 12) || 1000;
  const major = minor * 10;
  const x0 = Math.floor(-view.ox / view.s / minor) * minor, x1 = (r.width - view.ox) / view.s;
  const y0 = Math.floor((view.oy - r.height) / view.s / minor) * minor, y1 = view.oy / view.s;
  ctx.lineWidth = 1;
  for (let x = x0; x <= x1; x += minor) { const sx = x * view.s + view.ox; ctx.strokeStyle = Math.abs(x / major - Math.round(x / major)) < 1e-6 ? '#232a33' : '#181d23'; ctx.beginPath(); ctx.moveTo(sx, 0); ctx.lineTo(sx, r.height); ctx.stroke(); }
  for (let y = y0; y <= y1; y += minor) { const sy = -y * view.s + view.oy; ctx.strokeStyle = Math.abs(y / major - Math.round(y / major)) < 1e-6 ? '#232a33' : '#181d23'; ctx.beginPath(); ctx.moveTo(0, sy); ctx.lineTo(r.width, sy); ctx.stroke(); }
  // origin
  const o = W2S({ x: 0, y: 0 });
  ctx.strokeStyle = '#a33'; ctx.beginPath(); ctx.moveTo(o.x, o.y); ctx.lineTo(o.x + 40, o.y); ctx.stroke();
  ctx.strokeStyle = '#3a3'; ctx.beginPath(); ctx.moveTo(o.x, o.y); ctx.lineTo(o.x, o.y - 40); ctx.stroke();
  ctx.fillStyle = '#8b949e'; ctx.font = '11px system-ui'; ctx.fillText(`0,0  · grid ${minor} mm`, o.x + 4, o.y + 14);

  // drawing
  if (st.geom) {
    ctx.strokeStyle = '#6e7681'; ctx.lineWidth = 1.5;
    for (const path of st.geom.paths) drawPolyline(path.pts, path.closed);
    for (const pt of st.geom.points) { const q = W2S(pt); ctx.beginPath(); ctx.arc(q.x, q.y, 4, 0, Math.PI * 2); ctx.stroke(); }
  }

  // plan
  if (st.plan) {
    const steps = st.plan.steps;
    let prev = { x: steps[0]?.from?.x ?? 0, y: steps[0]?.from?.y ?? 0 };
    for (let i = 0; i < steps.length; i++) {
      const s = steps[i];
      if (s.type === 'cut' || s.type === 'rapid') {
        const a = W2S(s.from || prev), b = W2S(s.to);
        ctx.setLineDash(s.type === 'rapid' ? [5, 5] : []);
        ctx.lineWidth = i === st.step ? 4 : s.type === 'cut' ? 2 : 1;
        ctx.strokeStyle = i === st.step ? '#ffd75e' : i < st.step ? '#2e5d3a' : s.type === 'cut' ? '#4ea1ff' : '#55606c';
        ctx.beginPath(); ctx.moveTo(a.x, a.y); ctx.lineTo(b.x, b.y); ctx.stroke();
      } else if (s.type === 'drill') {
        const q = W2S(s.to); ctx.setLineDash([]); ctx.lineWidth = 2;
        ctx.strokeStyle = i < st.step ? '#2e5d3a' : i === st.step ? '#ffd75e' : '#4ea1ff';
        ctx.beginPath(); ctx.arc(q.x, q.y, (S.toolDia / 2) * view.s, 0, Math.PI * 2); ctx.stroke();
      }
      prev = s.to;
    }
    ctx.setLineDash([]);
    const cur = steps[st.step];
    if (cur) { const q = W2S(cur.to); ctx.strokeStyle = '#ffd75e'; ctx.lineWidth = 2; ctx.beginPath(); ctx.arc(q.x, q.y, 9, 0, Math.PI * 2); ctx.stroke(); }
  }

  // trail
  if (st.trail.length > 1) {
    ctx.lineWidth = 1.5;
    for (let i = 1; i < st.trail.length; i++) {
      const a = W2S(st.trail[i - 1]), b = W2S(st.trail[i]);
      ctx.strokeStyle = st.trail[i].cutting ? '#ff7b39' : 'rgba(255,123,57,.35)';
      ctx.beginPath(); ctx.moveTo(a.x, a.y); ctx.lineTo(b.x, b.y); ctx.stroke();
    }
  }

  // tool
  if (p) {
    const q = W2S(p);
    const rad = Math.max(3, (S.toolDia / 2) * view.s);
    ctx.lineWidth = 2; ctx.strokeStyle = '#f85149';
    ctx.fillStyle = p.z != null && p.z < 0 ? 'rgba(248,81,73,.35)' : 'rgba(248,81,73,.08)';
    ctx.beginPath(); ctx.arc(q.x, q.y, rad, 0, Math.PI * 2); ctx.fill(); ctx.stroke();
    ctx.beginPath(); ctx.moveTo(q.x - rad - 6, q.y); ctx.lineTo(q.x + rad + 6, q.y); ctx.moveTo(q.x, q.y - rad - 6); ctx.lineTo(q.x, q.y + rad + 6); ctx.stroke();
  }
}
requestAnimationFrame(draw);

// ------------------------------------------------------------ tablet: menu, jog pad, screen, offline
const menu = (open) => document.body.classList.toggle('menu-open', open);
$('btn-menu').onclick = () => menu(!document.body.classList.contains('menu-open'));
$('scrim').onclick = () => menu(false);
for (const id of ['btn-plan', 'btn-sample']) $(id).addEventListener('click', () => setTimeout(() => { menu(false); fit(); }, 50));
$('file').addEventListener('change', () => setTimeout(() => menu(false), 50));

function jog(dx, dy, dz) {
  if (st.src instanceof SimulatorSource) st.src.jog(dx, dy, dz);
  else if (st.grbl?.connected && !st.running) st.grbl.jog(dx, dy, dz, 600).catch((err) => status(err.message));
}
document.querySelectorAll('#jog [data-j]').forEach((b) => {
  b.addEventListener('click', () => {
    const k = parseFloat($('jog-step').value), j = b.dataset.j, sgn = j[1] === '+' ? 1 : -1;
    const kz = Math.min(k, 1);
    jog(j[0] === 'x' ? sgn * k : 0, j[0] === 'y' ? sgn * k : 0, j[0] === 'z' ? sgn * kz : 0);
  });
});
setInterval(() => $('jog').classList.toggle('show', st.src instanceof SimulatorSource || (!!st.grbl?.connected && !st.running)), 500);

$('btn-full').onclick = () => (document.fullscreenElement ? document.exitFullscreen() : document.documentElement.requestFullscreen()).catch(() => {});

// keep the tablet screen awake while you are cranking handwheels
let wake = null, wantWake = false;
async function setWake(on) {
  wantWake = on;
  try {
    if (on && 'wakeLock' in navigator) { wake = await navigator.wakeLock.request('screen'); wake.addEventListener('release', () => { wake = null; paintWake(); }); }
    else if (!on) { await wake?.release(); wake = null; }
  } catch { wake = null; }
  paintWake();
}
const paintWake = () => { $('btn-wake').style.color = wake ? 'var(--accent)' : ''; $('btn-wake').title = wake ? 'Screen stays on (tap to allow sleep)' : 'Keep screen on'; };
$('btn-wake').onclick = () => setWake(!wake);
document.addEventListener('visibilitychange', () => { if (document.visibilityState === 'visible' && wantWake && !wake) setWake(true); });
for (const id of ['btn-dro', 'btn-ble', 'btn-sim']) $(id).addEventListener('click', () => { if (!wake) setWake(true); });

// reopen the last drawing
try {
  const last = JSON.parse(localStorage.getItem('mill-guide-dxf') || 'null');
  if (last?.text) { openDxf(last.text, last.name); setTimeout(fit, 50); }
} catch { /* ignore */ }

if ('serviceWorker' in navigator && location.protocol !== 'file:') {
  const hadController = !!navigator.serviceWorker.controller;
  navigator.serviceWorker.register('sw.js').then((reg) => reg.update()).catch(() => {});
  // a newer version took over: offer a reload (never automatic — it would lose the work zero mid-job)
  navigator.serviceWorker.addEventListener('controllerchange', () => {
    if (!hadController) return;
    $('btn-update').style.display = 'inline-block';
    status('A new version of Mill Guide is ready — tap ⟳ Update when you are not mid-cut (you will need to re-zero).');
  });
}
$('btn-update').onclick = () => location.reload();
update();
