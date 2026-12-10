import { readFileSync } from 'node:fs';
import assert from 'node:assert/strict';
import { parseDXF, unitScale, primitivesToPaths, offsetClosed, signedArea, chainPaths } from '../js/geometry.js';
import { planJob, toGcode, DEFAULT_CUT } from '../js/planner.js';
import { guide } from '../js/guidance.js';
import { DroParser } from '../js/sources.js';

let n = 0; const t = (name, fn) => { fn(); n++; console.log('ok', name); };

const dxf = readFileSync(new URL('../samples/test-part.dxf', import.meta.url), 'utf8');
const parsed = parseDXF(dxf);
const geom = primitivesToPaths(parsed.primitives, unitScale(parsed.insunits));

t('units = mm', () => assert.equal(unitScale(parsed.insunits), 1));
t('4 LINEs chain into one closed pocket', () => {
  const closed = geom.paths.filter(p => p.closed);
  assert.equal(closed.length, 3); // plate, hole, pocket
  assert.equal(geom.paths.filter(p => !p.closed).length, 1); // engraved arc
  assert.equal(geom.points.length, 3);
});
t('bulge corner is a real arc', () => {
  const plate = geom.paths.reduce((a, b) => (Math.abs(signedArea(b.pts)) > Math.abs(signedArea(a.pts)) ? b : a));
  const exact = 80 * 50 - (8 * 8 - Math.PI * 64 / 4);
  assert.ok(Math.abs(Math.abs(signedArea(plate.pts)) - exact) < 0.5, signedArea(plate.pts));
});
t('offset square grows/shrinks by r', () => {
  const sq = [{ x: 0, y: 0 }, { x: 10, y: 0 }, { x: 10, y: 10 }, { x: 0, y: 10 }];
  assert.ok(Math.abs(Math.abs(signedArea(offsetClosed(sq, 1))) - 144) < 1e-6);
  assert.ok(Math.abs(Math.abs(signedArea(offsetClosed(sq, -1))) - 64) < 1e-6);
  assert.equal(offsetClosed(sq, -6), null); // tool too big
});
t('chain reversed segments', () => {
  const r = chainPaths([{ pts: [{ x: 0, y: 0 }, { x: 1, y: 0 }], closed: false }, { pts: [{ x: 1, y: 1 }, { x: 1, y: 0 }], closed: false }]);
  assert.equal(r.length, 1); assert.equal(r[0].pts.length, 3);
});

const cut = { ...DEFAULT_CUT, toolDia: 6, totalDepth: 1, depthPerPass: 0.5 };
const plan = planJob(geom, { x: 0, y: 0 }, cut);
t('plan: outer plate is cut last', () => {
  const last = plan.features[plan.ordering.order.at(-1)];
  assert.equal(last.side, 'outside'); assert.ok(last.area > 3000);
});
t('plan: hole inside, plate outside, conventional direction', () => {
  const hole = plan.features.find(f => f.side === 'inside' && Math.abs(f.area - Math.PI * 64) < 1);
  assert.ok(hole);
  assert.ok(signedArea(hole.pts) < 0, 'inside conventional = CW');
  const plate = plan.features.find(f => f.side === 'outside');
  assert.ok(signedArea(plate.pts) > 0, 'outside conventional = CCW');
  // hole toolpath radius = 8 - 3 = 5
  const r = Math.hypot(hole.pts[0].x - 25, hole.pts[0].y - 25);
  assert.ok(Math.abs(r - 5) < 0.05, r);
});
t('plan: manual rapids move one axis at a time', () => {
  for (const s of plan.steps.filter(s => s.type === 'rapid')) {
    assert.ok(Math.abs(s.to.x - s.from.x) < 1e-6 || Math.abs(s.to.y - s.from.y) < 1e-6);
  }
});
t('plan: 2 passes per contour, ends at safe Z', () => {
  assert.equal(plan.steps.filter(s => s.type === 'plunge').length, 2 * (plan.features.filter(f => f.kind !== 'drill').length));
  assert.equal(plan.steps.at(-1).to.z, cut.safeZ);
  assert.ok(plan.stats.travel <= plan.stats.greedyTravel + 1e-9);
});
t('gcode has one line per step + header/footer', () => {
  assert.equal(toGcode(plan.steps, cut).length, plan.steps.length + 5);
});

const G = { tolerance: 0.05, pathTolerance: 0.15, microStep: 0.5, frame: 'tool' };
t('guide: rapid says RIGHT then AWAY', () => {
  const g = guide({ type: 'rapid', from: { x: 0, y: 0 }, to: { x: 10, y: 3 } }, { x: 0, y: 0, z: 3 }, G);
  assert.match(g.headline, /RIGHT 10\.00/); assert.match(g.detail, /AWAY 3\.00/);
});
t('guide: table frame flips the words', () => {
  const g = guide({ type: 'rapid', from: { x: 0, y: 0 }, to: { x: 10, y: 0 } }, { x: 0, y: 0 }, { ...G, frame: 'table' });
  assert.match(g.headline, /TABLE LEFT/);
});
t('guide: diagonal cut staircases one axis at a time', () => {
  const g = guide({ type: 'cut', from: { x: 0, y: 0 }, to: { x: 10, y: 10 } }, { x: 0, y: 0, z: -1 }, G);
  assert.equal(g.moves.length, 1); assert.ok(g.moves[0].amount <= 0.5);
});
t('guide: arrival + no-Z confirm', () => {
  assert.ok(guide({ type: 'cut', from: { x: 0, y: 0 }, to: { x: 5, y: 0 } }, { x: 5.03, y: 0 }, G).arrived);
  assert.ok(guide({ type: 'plunge', to: { x: 0, y: 0, z: -1 } }, { x: 0, y: 0, z: null }, G).needsConfirm);
});

t('DRO parser: TouchDRO counts and mm text', () => {
  const p = new DroParser(() => ({ x: 200, y: 200, z: 100, invert: { y: true } }));
  const got = [];
  p.feed('x2000;y-40', (q) => got.push(q)); p.feed('0;z50;', (q) => got.push(q));
  assert.deepEqual(got[0], { x: 10 }); assert.deepEqual(got[1], { y: 2, z: 0.5 });
  p.feed('X:1.5 Y:-2.25 Z:0\n', (q) => got.push(q));
  assert.deepEqual(got[2], { x: 1.5, y: 2.25, z: 0 }); // invert applies to mm text too
});
console.log(`\n${n} tests passed · plan: ${plan.stats.features} features, ${plan.stats.steps} steps, travel ${plan.stats.travel.toFixed(1)} mm (greedy ${plan.stats.greedyTravel.toFixed(1)})`);
import { rotateGeometry } from '../js/geometry.js';
{
  const g = { paths: [{ pts: [{ x: 0, y: 0 }, { x: 80, y: 0 }, { x: 80, y: 50 }, { x: 0, y: 50 }], closed: true }], points: [{ x: 70, y: 5 }] };
  const r = rotateGeometry(g, 90);
  const xs = r.paths[0].pts.map(p => p.x), ys = r.paths[0].pts.map(p => p.y);
  assert.deepEqual([Math.min(...xs), Math.max(...xs), Math.min(...ys), Math.max(...ys)], [0, 50, 0, 80]);
  // CCW: a point near the bottom-right ends up near the top-right
  assert.deepEqual(r.points[0], { x: 45, y: 70 });
  assert.deepEqual(rotateGeometry(rotateGeometry(g, 90), -90).points[0], { x: 70, y: 5 });
  console.log('ok rotate 90 CCW keeps lower-left corner');
}
{
  const g = { paths: [{ pts: [{ x: 0, y: 0 }, { x: 10, y: 0 }, { x: 10, y: 10 }, { x: 0, y: 10 }], closed: true }], points: [] };
  const r = rotateGeometry(g, 45);
  const xs = r.paths[0].pts.map(p => p.x);
  assert.ok(Math.abs(Math.max(...xs) - Math.min(...xs) - 10 * Math.SQRT2) < 1e-9);
  assert.ok(Math.abs(Math.min(...xs)) < 1e-9);
  console.log('ok rotate any angle (45°)');
}
import { anchorGeometry } from '../js/geometry.js';
{
  const g = { paths: [{ pts: [{ x: 10, y: 20 }, { x: 90, y: 20 }, { x: 90, y: 70 }, { x: 10, y: 70 }], closed: true }], points: [{ x: 15, y: 25 }] };
  assert.deepEqual(anchorGeometry(g, 'bl').points[0], { x: 5, y: 5 });
  assert.deepEqual(anchorGeometry(g, 'tr').points[0], { x: -75, y: -45 });
  assert.deepEqual(anchorGeometry(g, 'c').points[0], { x: -35, y: -20 });
  assert.equal(anchorGeometry(g, 'file'), g);
  console.log('ok zero-at-corner anchors');
}
