// geometry.js — DXF parsing, path chaining, tool-radius offset, small vector helpers.
// All coordinates leaving this module are in millimetres, work coordinates, Y up.

export const dist = (a, b) => Math.hypot(a.x - b.x, a.y - b.y);
export const manhattan = (a, b) => Math.abs(a.x - b.x) + Math.abs(a.y - b.y);

// ---------------------------------------------------------------- DXF parse
// Returns { primitives, insunits, warnings }. Primitives are in drawing units.
export function parseDXF(text) {
  const lines = text.split(/\r?\n/);
  const pairs = [];
  for (let i = 0; i + 1 < lines.length; i += 2) {
    const code = parseInt(lines[i].trim(), 10);
    if (Number.isNaN(code)) { i -= 1; continue; } // resync on stray line
    pairs.push([code, lines[i + 1].trim()]);
  }

  let insunits = 0;
  for (let i = 0; i < pairs.length - 1; i++) {
    if (pairs[i][0] === 9 && pairs[i][1] === '$INSUNITS' && pairs[i + 1][0] === 70) {
      insunits = parseInt(pairs[i + 1][1], 10) || 0;
    }
  }

  let start = -1, end = pairs.length;
  for (let i = 0; i < pairs.length - 1; i++) {
    if (pairs[i][0] === 0 && pairs[i][1] === 'SECTION' && pairs[i + 1][0] === 2 && pairs[i + 1][1] === 'ENTITIES') {
      start = i + 2; break;
    }
  }
  if (start < 0) throw new Error('No ENTITIES section found. Is this an ASCII DXF? (binary DXF is not supported)');
  for (let i = start; i < pairs.length; i++) if (pairs[i][0] === 0 && pairs[i][1] === 'ENDSEC') { end = i; break; }

  const ents = [];
  let cur = null;
  for (let i = start; i < end; i++) {
    const [c, v] = pairs[i];
    if (c === 0) { cur = { type: v, codes: [] }; ents.push(cur); }
    else if (cur) cur.codes.push([c, v]);
  }

  const prims = [];
  const warnings = [];
  const skipped = {};
  const num = (e, code, def = 0) => { const p = e.codes.find(([c]) => c === code); return p ? parseFloat(p[1]) : def; };
  const flipped = (e) => num(e, 230, 1) < 0; // OCS extrusion (0,0,-1): mirror X

  for (let i = 0; i < ents.length; i++) {
    const e = ents[i];
    const fx = flipped(e) ? -1 : 1;
    switch (e.type) {
      case 'LINE':
        prims.push({ kind: 'line', a: { x: num(e, 10), y: num(e, 20) }, b: { x: num(e, 11), y: num(e, 21) } });
        break;
      case 'CIRCLE':
        prims.push({ kind: 'circle', c: { x: fx * num(e, 10), y: num(e, 20) }, r: num(e, 40) });
        break;
      case 'ARC': {
        let a0 = num(e, 50), a1 = num(e, 51);
        if (fx < 0) { [a0, a1] = [180 - a1, 180 - a0]; }
        prims.push({ kind: 'arc', c: { x: fx * num(e, 10), y: num(e, 20) }, r: num(e, 40), a0, a1 });
        break;
      }
      case 'POINT':
        prims.push({ kind: 'point', p: { x: num(e, 10), y: num(e, 20) } });
        break;
      case 'LWPOLYLINE': {
        const closed = (num(e, 70) & 1) === 1;
        const verts = [];
        for (const [c, v] of e.codes) {
          if (c === 10) verts.push({ x: fx * parseFloat(v), y: 0, b: 0 });
          else if (c === 20 && verts.length) verts[verts.length - 1].y = parseFloat(v);
          else if (c === 42 && verts.length) verts[verts.length - 1].b = fx * parseFloat(v);
        }
        if (verts.length) prims.push({ kind: 'poly', verts, closed });
        break;
      }
      case 'POLYLINE': {
        const closed = (num(e, 70) & 1) === 1;
        const verts = [];
        let j = i + 1;
        for (; j < ents.length && ents[j].type !== 'SEQEND'; j++) {
          if (ents[j].type === 'VERTEX') verts.push({ x: fx * num(ents[j], 10), y: num(ents[j], 20), b: fx * num(ents[j], 42) });
        }
        i = j;
        if (verts.length) prims.push({ kind: 'poly', verts, closed });
        break;
      }
      case 'ELLIPSE': {
        const c = { x: num(e, 10), y: num(e, 20) };
        const m = { x: num(e, 11), y: num(e, 21) };
        prims.push({ kind: 'ellipse', c, m, ratio: num(e, 40, 1), t0: num(e, 41, 0), t1: num(e, 42, Math.PI * 2) });
        break;
      }
      case 'SPLINE': {
        const fit = [], ctrl = [];
        for (const [c, v] of e.codes) {
          if (c === 11) fit.push({ x: parseFloat(v), y: 0 });
          else if (c === 21 && fit.length) fit[fit.length - 1].y = parseFloat(v);
          else if (c === 10) ctrl.push({ x: parseFloat(v), y: 0 });
          else if (c === 20 && ctrl.length) ctrl[ctrl.length - 1].y = parseFloat(v);
        }
        const pts = fit.length >= 2 ? fit : ctrl;
        if (pts.length >= 2) {
          prims.push({ kind: 'poly', verts: pts.map(p => ({ ...p, b: 0 })), closed: (num(e, 70) & 1) === 1 });
          if (!warnings.includes('spline')) warnings.push('spline');
        }
        break;
      }
      default:
        skipped[e.type] = (skipped[e.type] || 0) + 1;
    }
  }
  const msgs = [];
  if (warnings.includes('spline')) msgs.push('SPLINEs were approximated by their fit/control points. Export splines as polylines for accuracy.');
  for (const [t, n] of Object.entries(skipped)) {
    if (['SEQEND', 'VERTEX', 'ATTRIB'].includes(t)) continue;
    msgs.push(`Skipped ${n} ${t} entit${n === 1 ? 'y' : 'ies'}${t === 'INSERT' ? ' (explode blocks before exporting)' : ''}.`);
  }
  return { primitives: prims, insunits, warnings: msgs };
}

export function unitScale(insunits) {
  return { 1: 25.4, 2: 304.8, 4: 1, 5: 10, 6: 1000 }[insunits] ?? null;
}

// ---------------------------------------------------- primitives → polylines
function arcPoints(c, r, a0, sweep, tol) {
  // number of segments so the chord error stays under tol (mm)
  const step = r > tol ? 2 * Math.acos(Math.max(-1, 1 - tol / r)) : Math.PI / 4;
  const n = Math.max(2, Math.min(720, Math.ceil(Math.abs(sweep) / step)));
  const pts = [];
  for (let k = 0; k <= n; k++) {
    const a = a0 + (sweep * k) / n;
    pts.push({ x: c.x + r * Math.cos(a), y: c.y + r * Math.sin(a) });
  }
  return pts;
}

function bulgePoints(p1, p2, b, tol) {
  const th = 4 * Math.atan(b);
  const dx = p2.x - p1.x, dy = p2.y - p1.y;
  const chord = Math.hypot(dx, dy);
  if (chord < 1e-12) return [p1];
  const r = chord / (2 * Math.sin(th / 2));
  const h = r * Math.cos(th / 2);
  const c = { x: (p1.x + p2.x) / 2 - (h * dy) / chord, y: (p1.y + p2.y) / 2 + (h * dx) / chord };
  const a0 = Math.atan2(p1.y - c.y, p1.x - c.x);
  const pts = arcPoints(c, Math.abs(r), a0, th, tol);
  pts.pop(); // p2 is added by the caller
  return pts;
}

// Returns { paths: [{pts, closed}], points: [{x,y}] } in mm.
export function primitivesToPaths(prims, scale, tol = 0.01) {
  const S = (p) => ({ x: p.x * scale, y: p.y * scale });
  const paths = [], points = [];
  for (const p of prims) {
    switch (p.kind) {
      case 'line': paths.push({ pts: [S(p.a), S(p.b)], closed: false }); break;
      case 'point': points.push(S(p.p)); break;
      case 'circle': {
        const pts = arcPoints(S(p.c), p.r * scale, 0, Math.PI * 2, tol);
        pts.pop();
        paths.push({ pts, closed: true });
        break;
      }
      case 'arc': {
        let sweep = p.a1 - p.a0;
        while (sweep <= 0) sweep += 360;
        paths.push({ pts: arcPoints(S(p.c), p.r * scale, (p.a0 * Math.PI) / 180, (sweep * Math.PI) / 180, tol), closed: false });
        break;
      }
      case 'ellipse': {
        let sweep = p.t1 - p.t0;
        while (sweep <= 0) sweep += Math.PI * 2;
        const n = Math.max(24, Math.min(720, Math.ceil((Math.hypot(p.m.x, p.m.y) * scale * sweep) / 0.5)));
        const pts = [];
        for (let k = 0; k <= n; k++) {
          const t = p.t0 + (sweep * k) / n;
          pts.push(S({
            x: p.c.x + Math.cos(t) * p.m.x - Math.sin(t) * p.ratio * p.m.y,
            y: p.c.y + Math.cos(t) * p.m.y + Math.sin(t) * p.ratio * p.m.x,
          }));
        }
        const full = Math.abs(sweep - Math.PI * 2) < 1e-6;
        if (full) pts.pop();
        paths.push({ pts, closed: full });
        break;
      }
      case 'poly': {
        const v = p.verts.map(q => ({ ...S(q), b: q.b }));
        const pts = [];
        const count = p.closed ? v.length : v.length - 1;
        for (let k = 0; k < count; k++) {
          const a = v[k], b = v[(k + 1) % v.length];
          if (a.b) pts.push(...bulgePoints(a, b, a.b, tol));
          else pts.push({ x: a.x, y: a.y });
        }
        if (!p.closed) pts.push({ x: v[v.length - 1].x, y: v[v.length - 1].y });
        paths.push({ pts: dedupe(pts, p.closed), closed: p.closed });
        break;
      }
    }
  }
  return { paths: chainPaths(paths), points };
}

function dedupe(pts, closed, eps = 1e-6) {
  const out = [];
  for (const p of pts) if (!out.length || dist(out[out.length - 1], p) > eps) out.push(p);
  if (closed && out.length > 1 && dist(out[0], out[out.length - 1]) <= eps) out.pop();
  return out;
}

// Join open paths whose ends touch (within tol) into longer paths; close loops.
export function chainPaths(paths, tol = 0.02) {
  const closed = paths.filter(p => p.closed && p.pts.length > 2);
  let open = paths.filter(p => !p.closed && p.pts.length >= 2).map(p => p.pts.slice());
  const done = [];
  while (open.length) {
    let chain = open.pop();
    let grew = true;
    while (grew) {
      grew = false;
      for (let i = 0; i < open.length; i++) {
        const o = open[i];
        const head = chain[0], tail = chain[chain.length - 1];
        if (dist(tail, o[0]) < tol) chain = chain.concat(o.slice(1));
        else if (dist(tail, o[o.length - 1]) < tol) chain = chain.concat(o.slice().reverse().slice(1));
        else if (dist(head, o[o.length - 1]) < tol) chain = o.slice(0, -1).concat(chain);
        else if (dist(head, o[0]) < tol) chain = o.slice().reverse().slice(0, -1).concat(chain);
        else continue;
        open.splice(i, 1); grew = true; break;
      }
    }
    if (chain.length > 3 && dist(chain[0], chain[chain.length - 1]) < tol) {
      chain.pop();
      done.push({ pts: chain, closed: true });
    } else done.push({ pts: chain, closed: false });
  }
  return closed.concat(done);
}

// ---------------------------------------------------------- polygon helpers
export function signedArea(pts) {
  let a = 0;
  for (let i = 0; i < pts.length; i++) {
    const p = pts[i], q = pts[(i + 1) % pts.length];
    a += p.x * q.y - q.x * p.y;
  }
  return a / 2;
}

export function pointInPolygon(pt, pts) {
  let inside = false;
  for (let i = 0, j = pts.length - 1; i < pts.length; j = i++) {
    const a = pts[i], b = pts[j];
    if ((a.y > pt.y) !== (b.y > pt.y) && pt.x < ((b.x - a.x) * (pt.y - a.y)) / (b.y - a.y) + a.x) inside = !inside;
  }
  return inside;
}

export function bounds(pointsLists) {
  let minX = Infinity, minY = Infinity, maxX = -Infinity, maxY = -Infinity;
  for (const pts of pointsLists) for (const p of pts) {
    if (p.x < minX) minX = p.x; if (p.y < minY) minY = p.y;
    if (p.x > maxX) maxX = p.x; if (p.y > maxY) maxY = p.y;
  }
  return { minX, minY, maxX, maxY };
}

// Offset a closed polygon by d (mm). d > 0 grows it, d < 0 shrinks it.
// Returns null if the offset collapses (tool too big for the feature).
export function offsetClosed(pts, d) {
  if (Math.abs(d) < 1e-9) return pts.slice();
  const P = dedupe(pts, true);
  const n = P.length;
  if (n < 3) return null;
  const area = signedArea(P);
  const s = area > 0 ? 1 : -1; // CCW: outward normal is to the right of travel
  const lines = [];
  for (let i = 0; i < n; i++) {
    const a = P[i], b = P[(i + 1) % n];
    const len = Math.hypot(b.x - a.x, b.y - a.y);
    const nx = (s * (b.y - a.y)) / len, ny = (s * -(b.x - a.x)) / len;
    lines.push({ a: { x: a.x + nx * d, y: a.y + ny * d }, b: { x: b.x + nx * d, y: b.y + ny * d } });
  }
  const out = [];
  for (let i = 0; i < n; i++) {
    const L1 = lines[(i - 1 + n) % n], L2 = lines[i];
    const r = L1.b.x - L1.a.x, t = L1.b.y - L1.a.y;
    const u = L2.b.x - L2.a.x, v = L2.b.y - L2.a.y;
    const den = r * v - t * u;
    if (Math.abs(den) < 1e-9 * Math.hypot(r, t) * Math.hypot(u, v)) { out.push(L2.a); continue; }
    const k = ((L2.a.x - L1.a.x) * v - (L2.a.y - L1.a.y) * u) / den;
    const X = { x: L1.a.x + k * r, y: L1.a.y + k * t };
    if (dist(X, P[i]) > 2 * Math.abs(d)) { out.push(L1.b, L2.a); } // bevel very sharp corners
    else out.push(X);
  }
  const a2 = signedArea(out);
  if (Math.sign(a2) !== Math.sign(area)) return null;
  if (d < 0 && Math.abs(a2) >= Math.abs(area)) return null;
  // reject collapsed inward offsets: every offset vertex must stay inside the original
  if (d < 0 && out.some(p => !pointInPolygon(p, P))) return null;
  // …and stay a full tool radius from every wall (catches inverted/flipped offsets)
  if (d < 0 && out.some(p => distToPolygon(p, P) < Math.abs(d) * 0.98)) return null;
  return out;
}

function distToSegment(p, a, b) {
  const dx = b.x - a.x, dy = b.y - a.y, L = dx * dx + dy * dy;
  const t = L ? Math.max(0, Math.min(1, ((p.x - a.x) * dx + (p.y - a.y) * dy) / L)) : 0;
  return Math.hypot(p.x - a.x - t * dx, p.y - a.y - t * dy);
}
export function distToPolygon(p, P) {
  let m = Infinity;
  for (let i = 0; i < P.length; i++) m = Math.min(m, distToSegment(p, P[i], P[(i + 1) % P.length]));
  return m;
}

// Rotate a drawing by a multiple of 90° (CCW positive), keeping the lower-left
// corner of its bounding box where it was — so a zero set on that corner still holds.
export function rotateGeometry(geom, deg) {
  const d = (((deg % 360) + 360) % 360);
  if (!d) return geom;
  const q = d / 90;
  let rot;
  if (Number.isInteger(q)) rot = (p) => (q === 1 ? { x: -p.y, y: p.x } : q === 2 ? { x: -p.x, y: -p.y } : { x: p.y, y: -p.x }); // exact
  else {
    const c = Math.cos((d * Math.PI) / 180), s = Math.sin((d * Math.PI) / 180);
    rot = (p) => ({ x: p.x * c - p.y * s, y: p.x * s + p.y * c });
  }
  const b0 = bounds([...geom.paths.map((p) => p.pts), geom.points]);
  const paths = geom.paths.map((p) => ({ ...p, pts: p.pts.map(rot) }));
  const points = geom.points.map(rot);
  const b1 = bounds([...paths.map((p) => p.pts), points]);
  const dx = b0.minX - b1.minX, dy = b0.minY - b1.minY;
  const mv = (p) => ({ x: p.x + dx, y: p.y + dy });
  return { paths: paths.map((p) => ({ ...p, pts: p.pts.map(mv) })), points: points.map(mv) };
}

// Move the drawing so a chosen corner (or the center) of its bounding box is 0,0.
// anchor: 'file' (as drawn) | 'bl' | 'br' | 'tl' | 'tr' | 'c'
export function anchorGeometry(geom, anchor) {
  if (!anchor || anchor === 'file') return geom;
  const b = bounds([...geom.paths.map((p) => p.pts), geom.points]);
  if (!Number.isFinite(b.minX)) return geom;
  const ox = anchor === 'c' ? (b.minX + b.maxX) / 2 : anchor[1] === 'l' ? b.minX : b.maxX;
  const oy = anchor === 'c' ? (b.minY + b.maxY) / 2 : anchor[0] === 'b' ? b.minY : b.maxY;
  const mv = (p) => ({ x: p.x - ox, y: p.y - oy });
  return { paths: geom.paths.map((p) => ({ ...p, pts: p.pts.map(mv) })), points: geom.points.map(mv) };
}
