// planner.js — turn DXF geometry into an ordered, efficient sequence of steps.
//
// Efficiency model:
//   manual mill → cost = |dx| + |dy| (you crank one handwheel at a time)
//   CNC         → cost = straight-line distance
// Ordering: inner features are cut before the contour that contains them
// (so the part never comes loose early), then greedy nearest-next with the
// best entry point per feature, then 2-opt improvement.

import { dist, manhattan, signedArea, pointInPolygon, offsetClosed } from './geometry.js';

export const DEFAULT_CUT = {
  toolDia: 6.35,          // mm
  compensation: 'auto',   // auto | on | outside | inside
  direction: 'conventional', // conventional | climb  (spindle CW)
  totalDepth: 1.0,        // mm below Z0 (top of stock)
  depthPerPass: 0.5,      // mm
  safeZ: 3.0,             // mm above Z0
  mode: 'manual',         // manual | cnc
  feed: 150,              // mm/min (CNC / G-code)
  plungeFeed: 60,         // mm/min
};

// --------------------------------------------------------- build features
export function buildFeatures(geom, cut) {
  const r = cut.toolDia / 2;
  const features = [];
  const warnings = [];
  const closed = geom.paths.filter(p => p.closed).map(p => ({ pts: p.pts, area: Math.abs(signedArea(p.pts)) }));

  // nesting depth of each closed contour
  for (const c of closed) {
    c.containers = closed.filter(o => o !== c && o.area > c.area && pointInPolygon(c.pts[0], o.pts));
  }
  for (const c of closed) {
    let side = cut.compensation;
    if (side === 'auto') side = c.containers.length % 2 === 0 ? 'outside' : 'inside';
    let pts = c.pts;
    if (side === 'outside') pts = offsetClosed(c.pts, +r);
    else if (side === 'inside') pts = offsetClosed(c.pts, -r);
    if (!pts) {
      warnings.push(`A ${side} contour is too small for a ${cut.toolDia} mm tool and was skipped.`);
      continue;
    }
    // orient for conventional/climb milling (spindle CW seen from above):
    //   conventional: outside contours CCW, inside contours CW
    const wantCCW = (side === 'inside') === (cut.direction === 'climb');
    if (side !== 'on' && (signedArea(pts) > 0) !== wantCCW) pts = pts.slice().reverse();
    features.push({ kind: 'closed', pts, source: c.pts, side, area: c.area });
  }
  for (const p of geom.paths.filter(p => !p.closed)) features.push({ kind: 'open', pts: p.pts, source: p.pts, side: 'on' });
  for (const p of geom.points) features.push({ kind: 'drill', pts: [p], source: [p], side: 'on' });

  // "must be cut before" constraints: anything inside a closed contour goes first
  features.forEach((f, i) => { f.id = i; f.inner = []; });
  for (const outer of features.filter(f => f.kind === 'closed')) {
    for (const f of features) {
      if (f === outer) continue;
      if (f.kind === 'closed' && f.area >= outer.area) continue;
      if (pointInPolygon(f.source[0], outer.source)) outer.inner.push(f.id);
    }
  }
  return { features, warnings };
}

// ---------------------------------------------------------- entry choice
function bestEntry(f, from, cost) {
  if (f.kind === 'drill') return { k: 0, rev: false, start: f.pts[0], end: f.pts[0], c: cost(from, f.pts[0]) };
  if (f.kind === 'open') {
    const a = f.pts[0], b = f.pts[f.pts.length - 1];
    const ca = cost(from, a), cb = cost(from, b);
    return ca <= cb ? { k: 0, rev: false, start: a, end: b, c: ca } : { k: 0, rev: true, start: b, end: a, c: cb };
  }
  // closed: any vertex can be the start; it ends where it started
  let best = null;
  f.pts.forEach((p, k) => { const c = cost(from, p); if (!best || c < best.c) best = { k, rev: false, start: p, end: p, c }; });
  return best;
}

function tourCost(order, features, start, cost) {
  let pos = start, total = 0;
  const entries = [];
  for (const id of order) {
    const e = bestEntry(features[id], pos, cost);
    total += e.c; entries.push(e); pos = e.end;
  }
  return { total, entries };
}

function respectsConstraints(order, features) {
  const seen = new Set();
  for (const id of order) {
    if (features[id].inner.some(j => !seen.has(j))) return false;
    seen.add(id);
  }
  return true;
}

export function orderFeatures(features, start, cut) {
  const cost = cut.mode === 'cnc' ? dist : manhattan;
  const remaining = new Set(features.map(f => f.id));
  const done = new Set();
  const order = [];
  let pos = start;
  while (remaining.size) {
    let best = null;
    for (const id of remaining) {
      const f = features[id];
      if (f.inner.some(j => !done.has(j))) continue;
      const e = bestEntry(f, pos, cost);
      if (!best || e.c < best.e.c) best = { id, e };
    }
    if (!best) { best = { id: [...remaining][0] }; best.e = bestEntry(features[best.id], pos, cost); } // cycle guard
    order.push(best.id); remaining.delete(best.id); done.add(best.id); pos = best.e.end;
  }

  // 2-opt improvement (bounded so the UI never stalls)
  let cur = tourCost(order, features, start, cost).total;
  const greedy = cur;
  const t0 = performance.now();
  let improved = true;
  while (improved && performance.now() - t0 < 400 && order.length > 2) {
    improved = false;
    for (let i = 0; i < order.length - 1; i++) {
      for (let j = i + 1; j < order.length; j++) {
        const cand = order.slice(0, i).concat(order.slice(i, j + 1).reverse(), order.slice(j + 1));
        if (!respectsConstraints(cand, features)) continue;
        const c = tourCost(cand, features, start, cost).total;
        if (c < cur - 1e-6) { order.splice(0, order.length, ...cand); cur = c; improved = true; }
      }
      if (performance.now() - t0 > 400) break;
    }
  }
  return { order, travel: cur, greedyTravel: greedy };
}

// ------------------------------------------------------------- steps
// Each step: { type, to:{x,y,z}, from?, featureId, pass, label }
//   type: retract | rapid | plunge | cut | drill
export function buildSteps(features, ordering, start, cut) {
  const cost = cut.mode === 'cnc' ? dist : manhattan;
  const steps = [];
  let pos = { ...start, z: cut.safeZ };
  const passes = Math.max(1, Math.ceil(cut.totalDepth / Math.max(0.01, cut.depthPerPass)));
  const push = (s) => { steps.push(s); pos = { ...s.to }; };

  for (const id of ordering.order) {
    const f = features[id];
    const e = bestEntry(f, pos, cost);
    let pts = f.pts.slice();
    if (f.kind === 'open' && e.rev) pts.reverse();
    if (f.kind === 'closed') pts = pts.slice(e.k).concat(pts.slice(0, e.k), [pts[e.k]]);

    if (pos.z < cut.safeZ - 1e-6) push({ type: 'retract', to: { ...pos, z: cut.safeZ }, featureId: id, label: 'Raise to safe Z' });
    const target = pts[0];
    if (dist(pos, target) > 1e-6) {
      if (cut.mode === 'manual' && Math.abs(target.x - pos.x) > 1e-6 && Math.abs(target.y - pos.y) > 1e-6) {
        // dog-leg: one handwheel at a time, longest move first
        const xFirst = Math.abs(target.x - pos.x) >= Math.abs(target.y - pos.y);
        const mid = xFirst ? { x: target.x, y: pos.y, z: pos.z } : { x: pos.x, y: target.y, z: pos.z };
        push({ type: 'rapid', from: { ...pos }, to: mid, featureId: id, label: 'Position' });
      }
      push({ type: 'rapid', from: { ...pos }, to: { x: target.x, y: target.y, z: pos.z }, featureId: id, label: 'Position' });
    }

    if (f.kind === 'drill') {
      push({ type: 'drill', to: { ...pos, z: -cut.totalDepth }, featureId: id, label: 'Drill / plunge' });
      push({ type: 'retract', to: { ...pos, z: cut.safeZ }, featureId: id, label: 'Raise to safe Z' });
      continue;
    }
    for (let p = 0; p < passes; p++) {
      const z = -Math.min(cut.totalDepth, cut.depthPerPass * (p + 1));
      push({ type: 'plunge', to: { ...pos, z }, featureId: id, pass: p + 1, passes, label: `Plunge — pass ${p + 1}/${passes}` });
      for (let k = 1; k < pts.length; k++) {
        push({ type: 'cut', from: { ...pos }, to: { x: pts[k].x, y: pts[k].y, z }, featureId: id, pass: p + 1, passes, label: 'Cut' });
      }
      if (f.kind === 'open') pts = pts.slice().reverse(); // zig-zag: next pass starts where we are
    }
    push({ type: 'retract', to: { ...pos, z: cut.safeZ }, featureId: id, label: 'Raise to safe Z' });
  }
  return steps;
}

export function planJob(geom, start, cut) {
  const { features, warnings } = buildFeatures(geom, cut);
  const ordering = orderFeatures(features, start, cut);
  const steps = buildSteps(features, ordering, start, cut);
  let cutLen = 0;
  for (const s of steps) if (s.type === 'cut') cutLen += dist(s.from, s.to);
  return { features, ordering, steps, warnings, stats: { features: features.length, steps: steps.length, travel: ordering.travel, greedyTravel: ordering.greedyTravel, cutLen } };
}

// ------------------------------------------------------------- G-code
export function toGcode(steps, cut) {
  const f = (n) => (Math.round(n * 1000) / 1000).toFixed(3);
  const out = ['(mill-guide program — work coordinates, mm)', 'G21 G90 G17', `G0 Z${f(cut.safeZ)}`];
  for (const s of steps) {
    switch (s.type) {
      case 'retract': out.push(`G0 Z${f(s.to.z)}`); break;
      case 'rapid': out.push(`G0 X${f(s.to.x)} Y${f(s.to.y)}`); break;
      case 'plunge': case 'drill': out.push(`G1 Z${f(s.to.z)} F${cut.plungeFeed}`); break;
      case 'cut': out.push(`G1 X${f(s.to.x)} Y${f(s.to.y)} F${cut.feed}`); break;
    }
  }
  out.push(`G0 Z${f(cut.safeZ)}`, 'M2');
  return out;
}
