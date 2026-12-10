// guidance.js — turn "where the tool is" + "current step" into a plain instruction.

const WORDS = {
  tool: { 'X+': 'RIGHT', 'X-': 'LEFT', 'Y+': 'AWAY', 'Y-': 'TOWARD YOU', 'Z+': 'UP', 'Z-': 'DOWN' },
  // the table moves the opposite way to the tool's motion relative to the part
  table: { 'X+': 'TABLE LEFT', 'X-': 'TABLE RIGHT', 'Y+': 'TABLE TOWARD YOU', 'Y-': 'TABLE AWAY', 'Z+': 'UP', 'Z-': 'DOWN' },
};
const ARROWS = { 'X+': '→', 'X-': '←', 'Y+': '↑', 'Y-': '↓', 'Z+': '⤒', 'Z-': '⤓' };

export function axisMove(axis, delta, frame) {
  const key = axis + (delta >= 0 ? '+' : '-');
  return { axis, key, amount: Math.abs(delta), word: WORDS[frame][key], arrow: ARROWS[frame === 'table' && axis !== 'Z' ? flip(key) : key] };
}
const flip = (k) => k.slice(0, 1) + (k.endsWith('+') ? '-' : '+');

// pos: {x,y,z|null} work coords. Returns {moves[], arrived, needsConfirm, crossTrack, headline, detail}
export function guide(step, pos, opt) {
  const tol = opt.tolerance;        // mm, "close enough"
  const stepLen = opt.microStep;    // mm, staircase size for diagonals/arcs
  const frame = opt.frame;          // 'tool' | 'table'
  if (!step) return { moves: [], arrived: false, headline: 'Load a DXF and plan the job', detail: '' };
  if (!pos) return { moves: [], arrived: false, headline: 'No position yet', detail: 'Connect the DRO or the simulator.' };

  if (step.type === 'plunge' || step.type === 'retract' || step.type === 'drill') {
    const tz = step.to.z;
    const verb = step.type === 'retract' ? 'Raise to' : step.type === 'drill' ? 'Drill down to' : 'Lower to';
    const passTxt = step.passes ? ` (pass ${step.pass}/${step.passes})` : '';
    if (pos.z == null || Number.isNaN(pos.z)) {
      return { moves: [], arrived: false, needsConfirm: true, headline: `${verb} Z ${tz.toFixed(2)} mm${passTxt}`, detail: 'No Z reading — press SPACE when done.' };
    }
    const dz = tz - pos.z;
    const arrived = step.type === 'retract' ? pos.z >= tz - tol : Math.abs(dz) <= tol;
    return {
      moves: arrived ? [] : [axisMove('Z', dz, frame)], arrived,
      headline: arrived ? 'Z on target' : `${verb} Z ${tz.toFixed(2)} mm${passTxt}`,
      detail: arrived ? '' : `${Math.abs(dz).toFixed(2)} mm to go`,
    };
  }

  // XY move (rapid or cut)
  const to = step.to;
  const dx = to.x - pos.x, dy = to.y - pos.y;
  const remaining = Math.hypot(dx, dy);
  const from = step.from || pos;
  let crossTrack = 0, along = 1;
  const sx = to.x - from.x, sy = to.y - from.y, segLen = Math.hypot(sx, sy);
  if (segLen > 1e-9) {
    crossTrack = ((pos.x - from.x) * sy - (pos.y - from.y) * sx) / segLen; // + = right of path
    along = ((pos.x - from.x) * sx + (pos.y - from.y) * sy) / (segLen * segLen);
  }
  const isCut = step.type === 'cut';
  if (remaining <= tol) return { moves: [], arrived: true, crossTrack, headline: 'On target', detail: '' };
  // on a cut, passing the end of the segment while staying on the line also counts
  if (isCut && along >= 1 && Math.abs(crossTrack) <= opt.pathTolerance) {
    return { moves: [], arrived: true, crossTrack, headline: 'On target', detail: '' };
  }

  const axisAligned = Math.abs(sx) < tol || Math.abs(sy) < tol || segLen < 1e-9;
  let moves;
  if (!isCut || axisAligned || Math.abs(crossTrack) > 4 * stepLen) {
    // straight shot (rapids, axis-aligned cuts, or recovering when far off the line)
    moves = [];
    if (Math.abs(dx) > tol) moves.push(axisMove('X', dx, frame));
    if (Math.abs(dy) > tol) moves.push(axisMove('Y', dy, frame));
    moves.sort((a, b) => b.amount - a.amount);
  } else {
    // diagonal/curve on a manual mill: staircase toward a point a little way along the line
    const t = Math.min(1, Math.max(0, along) + stepLen / segLen);
    const aim = { x: from.x + sx * t, y: from.y + sy * t };
    const ax = aim.x - pos.x, ay = aim.y - pos.y;
    const axis = Math.abs(ax) >= Math.abs(ay) ? 'X' : 'Y';
    moves = [axisMove(axis, axis === 'X' ? ax : ay, frame)];
  }

  const kind = isCut ? 'CUT' : 'MOVE';
  const m = moves[0];
  const headline = m ? `${kind} ${m.word} ${m.amount.toFixed(2)} mm` : 'On target';
  let detail = moves.length > 1 ? `then ${moves[1].word} ${moves[1].amount.toFixed(2)} mm` : '';
  if (isCut && !axisAligned) detail = `curve/diagonal — small steps, stay on the line · ${remaining.toFixed(2)} mm to segment end`;
  return { moves, arrived: false, crossTrack, headline, detail, isCut, offLine: isCut && Math.abs(crossTrack) > tol * 2 };
}
