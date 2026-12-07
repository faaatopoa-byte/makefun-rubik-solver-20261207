// Rubik's Cube solver for make.fun rubiks-cube-solver-01-run-20261206.
//
// A two-phase (Kociemba) solver written from scratch for this entry: cubie
// model, coordinate move tables and pruning tables are all generated at
// startup, phase 1 drives the cube into the G1 subgroup, phase 2 solves it
// optimally inside G1, and an improvement search keeps enumerating phase-1
// solutions while a fixed node budget lasts, keeping the shortest total
// found. The search runs for the cube and its inverse under three whole-cube
// rotations (three choices of the up-down axis). A pattern database over
// corner permutation and slice bounds the total remaining length and prunes
// branches that cannot beat the current best. The ten cubes share one node
// pool, spent in stages of increasing phase-1 length on the cubes whose
// best solution is still longest. Budgets count search nodes, never time,
// so two runs on the same input produce byte-identical output.
//
// Input:  $MAKEFUN_INPUT_DIR/<id>/cube.txt   (54 facelet letters, U R F D L B)
// Output: $MAKEFUN_OUTPUT_DIR/<id>/solution.txt (moves separated by spaces)

import { mkdirSync, readdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';

// ---------------------------------------------------------------------------
// Cube model. Corners: URF UFL ULB UBR DFR DLF DBL DRB (0..7).
// Edges: UR UF UL UB DR DF DL DB FR FL BL BR (0..11).
// A move is face*3+power, face in U R F D L B (0..5), power 0 = quarter
// clockwise, 1 = half, 2 = counter-clockwise. The face-turn tables below are
// the cube geometry of the task format: entry [to] says which cubie moves
// into position `to`, and how its orientation changes.

const FACES = 'URFDLB';
const TURN_CP = [
  [3, 0, 1, 2, 4, 5, 6, 7],
  [4, 1, 2, 0, 7, 5, 6, 3],
  [1, 5, 2, 3, 0, 4, 6, 7],
  [0, 1, 2, 3, 5, 6, 7, 4],
  [0, 2, 6, 3, 4, 1, 5, 7],
  [0, 1, 3, 7, 4, 5, 2, 6],
];
const TURN_CO = [
  [0, 0, 0, 0, 0, 0, 0, 0],
  [2, 0, 0, 1, 1, 0, 0, 2],
  [1, 2, 0, 0, 2, 1, 0, 0],
  [0, 0, 0, 0, 0, 0, 0, 0],
  [0, 1, 2, 0, 0, 2, 1, 0],
  [0, 0, 1, 2, 0, 0, 2, 1],
];
const TURN_EP = [
  [3, 0, 1, 2, 4, 5, 6, 7, 8, 9, 10, 11],
  [8, 1, 2, 3, 11, 5, 6, 7, 4, 9, 10, 0],
  [0, 9, 2, 3, 4, 8, 6, 7, 1, 5, 10, 11],
  [0, 1, 2, 3, 5, 6, 7, 4, 8, 9, 10, 11],
  [0, 1, 10, 3, 4, 5, 9, 7, 8, 2, 6, 11],
  [0, 1, 2, 11, 4, 5, 6, 10, 8, 9, 3, 7],
];
const TURN_EO = [
  [0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0],
  [0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0],
  [0, 1, 0, 0, 0, 1, 0, 0, 1, 1, 0, 0],
  [0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0],
  [0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0],
  [0, 0, 0, 1, 0, 0, 0, 1, 0, 0, 1, 1],
];

function identityCube() {
  return {
    cp: [0, 1, 2, 3, 4, 5, 6, 7],
    co: [0, 0, 0, 0, 0, 0, 0, 0],
    ep: [0, 1, 2, 3, 4, 5, 6, 7, 8, 9, 10, 11],
    eo: [0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0],
  };
}

// The 18 moves as cubie permutations, built by repeating the face turns.
const MOVE_CP = [], MOVE_CO = [], MOVE_EP = [], MOVE_EO = [];
for (let f = 0; f < 6; f++) {
  const c = identityCube();
  for (let p = 0; p < 3; p++) {
    const cp = new Array(8), co = new Array(8), ep = new Array(12), eo = new Array(12);
    for (let to = 0; to < 8; to++) {
      const from = TURN_CP[f][to];
      cp[to] = c.cp[from];
      co[to] = (c.co[from] + TURN_CO[f][to]) % 3;
    }
    for (let to = 0; to < 12; to++) {
      const from = TURN_EP[f][to];
      ep[to] = c.ep[from];
      eo[to] = (c.eo[from] + TURN_EO[f][to]) % 2;
    }
    c.cp = cp; c.co = co; c.ep = ep; c.eo = eo;
    MOVE_CP.push(c.cp.slice()); MOVE_CO.push(c.co.slice());
    MOVE_EP.push(c.ep.slice()); MOVE_EO.push(c.eo.slice());
  }
}

// Allocation-free move application between two cubie states held as four
// plain arrays each: dst := src * move m. The hot paths (leaf recording,
// replay checks) ping-pong between two preallocated states instead of
// allocating fresh arrays per move.
function applyMoveInto(scp, sco, sep, seo, m, dcp, dco, dep, deo) {
  const mcp = MOVE_CP[m], mco = MOVE_CO[m], mep = MOVE_EP[m], meo = MOVE_EO[m];
  for (let to = 0; to < 8; to++) {
    const from = mcp[to];
    dcp[to] = scp[from];
    dco[to] = (sco[from] + mco[to]) % 3;
  }
  for (let to = 0; to < 12; to++) {
    const from = mep[to];
    dep[to] = sep[from];
    deo[to] = (seo[from] + meo[to]) % 2;
  }
}

const SCRATCH_A = identityCube();
const SCRATCH_B = identityCube();

// Apply `moves` to `cube`, leaving the result in SCRATCH_A (or SCRATCH_B
// when the move count is odd); returns whichever scratch state holds it.
function applySequence(cube, moves) {
  let src = cube, dst = SCRATCH_A, alt = SCRATCH_B;
  for (let i = 0; i < moves.length; i++) {
    applyMoveInto(src.cp, src.co, src.ep, src.eo, moves[i], dst.cp, dst.co, dst.ep, dst.eo);
    const done = dst;
    dst = alt; alt = done; src = done;
  }
  if (moves.length === 0) {
    for (let i = 0; i < 8; i++) { SCRATCH_A.cp[i] = cube.cp[i]; SCRATCH_A.co[i] = cube.co[i]; }
    for (let i = 0; i < 12; i++) { SCRATCH_A.ep[i] = cube.ep[i]; SCRATCH_A.eo[i] = cube.eo[i]; }
    return SCRATCH_A;
  }
  return src;
}

function isSolvedArrays(cp, co, ep, eo) {
  for (let i = 0; i < 8; i++) if (cp[i] !== i || co[i] !== 0) return false;
  for (let i = 0; i < 12; i++) if (ep[i] !== i || eo[i] !== 0) return false;
  return true;
}

function isSolved(c) {
  return isSolvedArrays(c.cp, c.co, c.ep, c.eo);
}

function solvesCube(cube, moves) {
  const r = applySequence(cube, moves);
  return isSolvedArrays(r.cp, r.co, r.ep, r.eo);
}

function inverseCube(c) {
  const inv = identityCube();
  for (let i = 0; i < 8; i++) inv.cp[c.cp[i]] = i;
  for (let to = 0; to < 8; to++) inv.co[to] = (3 - c.co[inv.cp[to]]) % 3;
  for (let i = 0; i < 12; i++) inv.ep[c.ep[i]] = i;
  for (let to = 0; to < 12; to++) inv.eo[to] = c.eo[inv.ep[to]];
  return inv;
}

function invertSequence(moves) {
  const out = [];
  for (let i = moves.length - 1; i >= 0; i--) {
    const m = moves[i];
    out.push(((m / 3) | 0) * 3 + (2 - (m % 3)));
  }
  return out;
}

// ---------------------------------------------------------------------------
// Facelet parsing. Facelet index = face*9 + (n-1), faces U R F D L B, each
// face read row by row from outside. Corner/edge facelet triples and pairs
// follow that net; the first listed facelet of each cubie is its U/D (or
// reference) sticker.

const fl = (face, n) => face * 9 + n - 1;
const CORNER_FL = [
  [fl(0, 9), fl(1, 1), fl(2, 3)], [fl(0, 7), fl(2, 1), fl(4, 3)],
  [fl(0, 1), fl(4, 1), fl(5, 3)], [fl(0, 3), fl(5, 1), fl(1, 3)],
  [fl(3, 3), fl(2, 9), fl(1, 7)], [fl(3, 1), fl(4, 9), fl(2, 7)],
  [fl(3, 7), fl(5, 9), fl(4, 7)], [fl(3, 9), fl(1, 9), fl(5, 7)],
];
const EDGE_FL = [
  [fl(0, 6), fl(1, 2)], [fl(0, 8), fl(2, 2)], [fl(0, 4), fl(4, 2)], [fl(0, 2), fl(5, 2)],
  [fl(3, 6), fl(1, 8)], [fl(3, 2), fl(2, 8)], [fl(3, 4), fl(4, 8)], [fl(3, 8), fl(5, 8)],
  [fl(2, 6), fl(1, 4)], [fl(2, 4), fl(4, 6)], [fl(5, 6), fl(4, 4)], [fl(5, 4), fl(1, 6)],
];
const CORNER_COL = ['URF', 'UFL', 'ULB', 'UBR', 'DFR', 'DLF', 'DBL', 'DRB'];
const EDGE_COL = ['UR', 'UF', 'UL', 'UB', 'DR', 'DF', 'DL', 'DB', 'FR', 'FL', 'BL', 'BR'];

function toFacelets(c) {
  const out = new Array(54);
  for (let f = 0; f < 6; f++) out[f * 9 + 4] = FACES[f];
  for (let i = 0; i < 8; i++)
    for (let n = 0; n < 3; n++) out[CORNER_FL[i][(n + c.co[i]) % 3]] = CORNER_COL[c.cp[i]][n];
  for (let i = 0; i < 12; i++)
    for (let n = 0; n < 2; n++) out[EDGE_FL[i][(n + c.eo[i]) % 2]] = EDGE_COL[c.ep[i]][n];
  return out.join('');
}

function parseFacelets(s) {
  if (!/^[URFDLB]{54}$/.test(s)) return null;
  for (let f = 0; f < 6; f++) if (s[f * 9 + 4] !== FACES[f]) return null;
  const c = identityCube();
  const seenC = new Set(), seenE = new Set();
  for (let i = 0; i < 8; i++) {
    let ori = 0;
    while (ori < 3 && s[CORNER_FL[i][ori]] !== 'U' && s[CORNER_FL[i][ori]] !== 'D') ori++;
    if (ori === 3) return null;
    const key = s[CORNER_FL[i][ori]] + s[CORNER_FL[i][(ori + 1) % 3]] + s[CORNER_FL[i][(ori + 2) % 3]];
    const j = CORNER_COL.indexOf(key);
    if (j < 0 || seenC.has(j)) return null;
    seenC.add(j);
    c.cp[i] = j;
    c.co[i] = ori;
  }
  for (let i = 0; i < 12; i++) {
    const a = s[EDGE_FL[i][0]], b = s[EDGE_FL[i][1]];
    let j = EDGE_COL.indexOf(a + b), o = 0;
    if (j < 0) { j = EDGE_COL.indexOf(b + a); o = 1; }
    if (j < 0 || seenE.has(j)) return null;
    seenE.add(j);
    c.ep[i] = j;
    c.eo[i] = o;
  }
  if (toFacelets(c) !== s) return null;
  return c;
}

// ---------------------------------------------------------------------------
// Move-sequence reducer: merge neighbouring turns of one face, and merge
// two turns of one face separated by a turn of the opposite face (opposite
// faces commute). Repeat until nothing changes. Merging at the seam between
// phase 1 and phase 2 can save at most two moves: the last phase-1 move
// merges with the first phase-2 move (one saved, or two when they cancel
// and the pair around them then merges too is already counted inside each
// phase, since both phases are internally reduced). The search therefore
// treats d1 + lb2 - 2 as the lowest total a leaf can reach.

const faceOf = (m) => (m / 3) | 0;
const axisOf = (f) => f % 3; // U/D, R/L, F/B
const powerVal = (m) => (m % 3 === 0 ? 1 : m % 3 === 1 ? 2 : 3);
const moveFromVal = (f, v) => f * 3 + (v === 1 ? 0 : v === 2 ? 1 : 2);

function reduceMoves(moves) {
  let a = moves.slice();
  let changed = true;
  while (changed) {
    changed = false;
    const stack = [];
    for (const m of a) {
      if (stack.length > 0 && faceOf(stack[stack.length - 1]) === faceOf(m)) {
        const prev = stack.pop();
        const sum = (powerVal(prev) + powerVal(m)) % 4;
        if (sum !== 0) stack.push(moveFromVal(faceOf(m), sum));
        changed = true;
      } else {
        stack.push(m);
      }
    }
    a = stack;
    for (let i = 0; i + 2 < a.length; i++) {
      const fa = faceOf(a[i]), fb = faceOf(a[i + 1]);
      if (faceOf(a[i + 2]) === fa && fb !== fa && axisOf(fb) === axisOf(fa)) {
        const sum = (powerVal(a[i]) + powerVal(a[i + 2])) % 4;
        const merged = sum === 0 ? [] : [moveFromVal(fa, sum)];
        a = a.slice(0, i).concat(merged, [a[i + 1]], a.slice(i + 3));
        changed = true;
        break;
      }
    }
  }
  return a;
}

// ---------------------------------------------------------------------------
// Coordinates.
//
// Phase 1 (goal: subgroup G1, all orientations zero and the four slice
// edges FR FL BL BR in slice positions):
//   twist  corner orientation, 3^7 = 2187
//   flip   edge orientation, 2^11 = 2048
//   slice  which 4 of 12 edge positions hold slice edges, C(12,4) = 495
// Phase 2 (inside G1):
//   corner perm  8! = 40320, UD-edge perm 8! = 40320, slice perm 4! = 24
// Phase-2 moves: U U2 U' D D2 D' R2 F2 L2 B2.

const PHASE2_MOVES = [0, 1, 2, 9, 10, 11, 4, 7, 13, 16];
const MOVE_FACE = [];
for (let m = 0; m < 18; m++) MOVE_FACE.push((m / 3) | 0);
// Moves allowed after a given previous face (index prevFace + 1): never
// the same face twice, and opposite faces only in one order, since
// opposite faces commute and the other order reaches the same states.
const ALLOWED_MOVES = [];
for (let pf = -1; pf < 6; pf++) {
  const list = [];
  for (let m = 0; m < 18; m++) {
    const face = MOVE_FACE[m];
    if (face === pf) continue;
    if (pf >= 0 && face % 3 === pf % 3 && face < pf) continue;
    list.push(m);
  }
  ALLOWED_MOVES.push(Int32Array.from(list));
}

const CHOOSE = [];
for (let n = 0; n <= 12; n++) {
  CHOOSE.push(new Array(13).fill(0));
  CHOOSE[n][0] = 1;
  for (let k = 1; k <= n; k++) CHOOSE[n][k] = (CHOOSE[n - 1][k - 1] || 0) + (CHOOSE[n - 1][k] || 0);
}
const FACT = [1, 1, 2, 6, 24, 120, 720, 5040, 40320];

function twistOf(co) {
  let t = 0;
  for (let i = 0; i < 7; i++) t = t * 3 + co[i];
  return t;
}
function twistDecode(t, co) {
  let sum = 0;
  for (let i = 6; i >= 0; i--) { co[i] = t % 3; sum += co[i]; t = (t / 3) | 0; }
  co[7] = (3 - (sum % 3)) % 3;
}
function flipOf(eo) {
  let f = 0;
  for (let i = 0; i < 11; i++) f = f * 2 + eo[i];
  return f;
}
function flipDecode(f, eo) {
  let sum = 0;
  for (let i = 10; i >= 0; i--) { eo[i] = f % 2; sum += eo[i]; f = (f / 2) | 0; }
  eo[11] = sum % 2;
}
function sliceOf(ep) {
  let s = 0, k = 0;
  for (let p = 0; p < 12; p++) {
    if (ep[p] >= 8) { k++; s += CHOOSE[p][k]; }
  }
  return s;
}
const SLICE_SOLVED = 494; // positions 8,9,10,11: 8 + 36 + 120 + 330
function sliceDecode(s, ep) {
  const pos = [0, 0, 0, 0];
  let rem = s;
  for (let k = 4; k >= 1; k--) {
    let p = k - 1;
    while (CHOOSE[p + 1][k] <= rem) p++;
    pos[k - 1] = p;
    rem -= CHOOSE[p][k];
  }
  let si = 8, ui = 0;
  for (let p = 0; p < 12; p++) {
    if (pos.includes(p)) ep[p] = si++;
    else ep[p] = ui++;
  }
}
// Permutation ranking by Lehmer code, with a used-value bitmask instead
// of list splicing (these run hundreds of thousands of times while the
// move tables are built, and once per phase-1 leaf afterwards).
function permOf(a) {
  const n = a.length;
  let code = 0, used = 0;
  for (let i = 0; i < n; i++) {
    const v = a[i];
    let cnt = v, bits = used & ((1 << v) - 1);
    while (bits) { bits &= bits - 1; cnt--; }
    code = code * (n - i) + cnt;
    used |= 1 << v;
  }
  return code;
}
function permDecode(code, n, out) {
  let used = 0;
  for (let i = 0; i < n; i++) {
    const f = FACT[n - 1 - i];
    let idx = (code / f) | 0;
    code -= idx * f;
    let v = -1;
    for (let k = 0; k < n; k++) {
      if (used & (1 << k)) continue;
      if (idx === 0) { v = k; break; }
      idx--;
    }
    out[i] = v;
    used |= 1 << v;
  }
}
// Phase-2 coordinates straight from cubie arrays, no sliced copies:
// corner perm of cp[0..7], UD-edge perm of ep[0..7], slice perm of
// ep[8..11] shifted down by 8. Only meaningful inside G1.
function cornerPermOf(cp) {
  let code = 0, used = 0;
  for (let i = 0; i < 8; i++) {
    const v = cp[i];
    let cnt = v, bits = used & ((1 << v) - 1);
    while (bits) { bits &= bits - 1; cnt--; }
    code = code * (8 - i) + cnt;
    used |= 1 << v;
  }
  return code;
}
function udEdgePermOf(ep) {
  let code = 0, used = 0;
  for (let i = 0; i < 8; i++) {
    const v = ep[i];
    let cnt = v, bits = used & ((1 << v) - 1);
    while (bits) { bits &= bits - 1; cnt--; }
    code = code * (8 - i) + cnt;
    used |= 1 << v;
  }
  return code;
}
function slicePermOf(ep) {
  let code = 0, used = 0;
  for (let i = 0; i < 4; i++) {
    const v = ep[8 + i] - 8;
    let cnt = v, bits = used & ((1 << v) - 1);
    while (bits) { bits &= bits - 1; cnt--; }
    code = code * (4 - i) + cnt;
    used |= 1 << v;
  }
  return code;
}

// Coordinate move tables, generated once at startup.
const twistMove = new Uint16Array(2187 * 18);
const flipMove = new Uint16Array(2048 * 18);
const sliceMove = new Uint16Array(495 * 18);
const cornerMove = new Uint16Array(40320 * 10);
const udEdgeMove = new Uint16Array(40320 * 10);
const slicePermMove = new Uint16Array(24 * 10);

function buildMoveTables() {
  const co = new Array(8), co2 = new Array(8);
  for (let t = 0; t < 2187; t++) {
    twistDecode(t, co);
    for (let m = 0; m < 18; m++) {
      for (let to = 0; to < 8; to++) co2[to] = (co[MOVE_CP[m][to]] + MOVE_CO[m][to]) % 3;
      twistMove[t * 18 + m] = twistOf(co2);
    }
  }
  const eo = new Array(12), eo2 = new Array(12);
  for (let f = 0; f < 2048; f++) {
    flipDecode(f, eo);
    for (let m = 0; m < 18; m++) {
      for (let to = 0; to < 12; to++) eo2[to] = (eo[MOVE_EP[m][to]] + MOVE_EO[m][to]) % 2;
      flipMove[f * 18 + m] = flipOf(eo2);
    }
  }
  const ep = new Array(12), ep2 = new Array(12);
  for (let s = 0; s < 495; s++) {
    sliceDecode(s, ep);
    for (let m = 0; m < 18; m++) {
      for (let to = 0; to < 12; to++) ep2[to] = ep[MOVE_EP[m][to]];
      sliceMove[s * 18 + m] = sliceOf(ep2);
    }
  }
  const cp = new Array(8), cp2 = new Array(8);
  for (let c = 0; c < 40320; c++) {
    permDecode(c, 8, cp);
    for (let pm = 0; pm < 10; pm++) {
      const m = PHASE2_MOVES[pm];
      for (let to = 0; to < 8; to++) cp2[to] = cp[MOVE_CP[m][to]];
      cornerMove[c * 10 + pm] = permOf(cp2);
    }
  }
  const ud = new Array(8);
  for (let e = 0; e < 40320; e++) {
    permDecode(e, 8, ud);
    for (let i = 0; i < 8; i++) ep[i] = ud[i];
    for (let i = 8; i < 12; i++) ep[i] = i;
    for (let pm = 0; pm < 10; pm++) {
      const m = PHASE2_MOVES[pm];
      for (let to = 0; to < 12; to++) ep2[to] = ep[MOVE_EP[m][to]];
      udEdgeMove[e * 10 + pm] = permOf(ep2.slice(0, 8));
    }
  }
  const sp = new Array(4);
  for (let s = 0; s < 24; s++) {
    permDecode(s, 4, sp);
    for (let i = 0; i < 8; i++) ep[i] = i;
    for (let i = 0; i < 4; i++) ep[8 + i] = 8 + sp[i];
    for (let pm = 0; pm < 10; pm++) {
      const m = PHASE2_MOVES[pm];
      for (let to = 0; to < 12; to++) ep2[to] = ep[MOVE_EP[m][to]];
      slicePermMove[s * 10 + pm] = permOf(ep2.slice(8).map((v) => v - 8));
    }
  }
}

// Pruning tables by breadth-first search from the solved coordinate.
// Phase 1 gets twist+slice, flip+slice, and twist+flip; the maximum of
// the three is the phase-1 lower bound (the third table ignores the
// slice, so neither of the first two dominates it: fixing both
// orientations at once can take longer than fixing either one together
// with the slice, and measured trees shrink by a third with it).
// Phase 2 gets corner+slice and edge+slice as usual.
let pruneTwistSlice, pruneFlipSlice, pruneTwistFlip, pruneCornerSlice, pruneEdgeSlice;
function buildPruneTables() {
  {
    const size = 2187 * 495;
    const dist = new Uint8Array(size).fill(255);
    const queue = new Int32Array(size);
    let head = 0, tail = 0;
    dist[SLICE_SOLVED] = 0;
    queue[tail++] = SLICE_SOLVED;
    while (head < tail) {
      const idx = queue[head++];
      const d = dist[idx] + 1;
      const t18 = ((idx / 495) | 0) * 18, s18 = (idx % 495) * 18;
      for (let m = 0; m < 18; m++) {
        const nidx = twistMove[t18 + m] * 495 + sliceMove[s18 + m];
        if (dist[nidx] === 255) { dist[nidx] = d; queue[tail++] = nidx; }
      }
    }
    pruneTwistSlice = dist;
  }
  {
    const size = 2048 * 495;
    const dist = new Uint8Array(size).fill(255);
    const queue = new Int32Array(size);
    let head = 0, tail = 0;
    dist[SLICE_SOLVED] = 0;
    queue[tail++] = SLICE_SOLVED;
    while (head < tail) {
      const idx = queue[head++];
      const d = dist[idx] + 1;
      const f18 = ((idx / 495) | 0) * 18, s18 = (idx % 495) * 18;
      for (let m = 0; m < 18; m++) {
        const nidx = flipMove[f18 + m] * 495 + sliceMove[s18 + m];
        if (dist[nidx] === 255) { dist[nidx] = d; queue[tail++] = nidx; }
      }
    }
    pruneFlipSlice = dist;
  }
  {
    const size = 2187 * 2048;
    const dist = new Uint8Array(size).fill(255);
    const queue = new Int32Array(size);
    let head = 0, tail = 0;
    dist[0] = 0;
    queue[tail++] = 0;
    while (head < tail) {
      const idx = queue[head++];
      const d = dist[idx] + 1;
      const t18 = ((idx / 2048) | 0) * 18, f18 = (idx % 2048) * 18;
      for (let m = 0; m < 18; m++) {
        const nidx = twistMove[t18 + m] * 2048 + flipMove[f18 + m];
        if (dist[nidx] === 255) { dist[nidx] = d; queue[tail++] = nidx; }
      }
    }
    pruneTwistFlip = dist;
  }
  {
    const size = 40320 * 24;
    const dist = new Uint8Array(size).fill(255);
    const queue = new Int32Array(size);
    let head = 0, tail = 0;
    dist[0] = 0;
    queue[tail++] = 0;
    while (head < tail) {
      const idx = queue[head++];
      const d = dist[idx] + 1;
      const c10 = ((idx / 24) | 0) * 10, s10 = (idx % 24) * 10;
      for (let pm = 0; pm < 10; pm++) {
        const nidx = cornerMove[c10 + pm] * 24 + slicePermMove[s10 + pm];
        if (dist[nidx] === 255) { dist[nidx] = d; queue[tail++] = nidx; }
      }
    }
    pruneCornerSlice = dist;
  }
  {
    const size = 40320 * 24;
    const dist = new Uint8Array(size).fill(255);
    const queue = new Int32Array(size);
    let head = 0, tail = 0;
    dist[0] = 0;
    queue[tail++] = 0;
    while (head < tail) {
      const idx = queue[head++];
      const d = dist[idx] + 1;
      const e10 = ((idx / 24) | 0) * 10, s10 = (idx % 24) * 10;
      for (let pm = 0; pm < 10; pm++) {
        const nidx = udEdgeMove[e10 + pm] * 24 + slicePermMove[s10 + pm];
        if (dist[nidx] === 255) { dist[nidx] = d; queue[tail++] = nidx; }
      }
    }
    pruneEdgeSlice = dist;
  }
}

function lbPhase1(twist, flip, slice) {
  let lb = pruneTwistSlice[twist * 495 + slice];
  const a = pruneFlipSlice[flip * 495 + slice];
  if (a > lb) lb = a;
  const b = pruneTwistFlip[twist * 2048 + flip];
  if (b > lb) lb = b;
  return lb;
}
function lbPhase2(corner, udEdge, slicePerm) {
  const a = pruneCornerSlice[corner * 24 + slicePerm];
  const b = pruneEdgeSlice[udEdge * 24 + slicePerm];
  return a > b ? a : b;
}

// A pattern database for a lower bound on the *total* remaining length
// (phase 1 + phase 2), used to prune phase-1 enumeration: a branch whose
// depth plus this bound already exceeds the best total cannot lead to an
// improving leaf, however short its phase 2 might be. The table is the
// exact distance of the (corner permutation, slice) projection of the
// cube, so its value is a valid lower bound on the moves still needed.
let cornerSliceDist, HMAX = 0;
// Corner-permutation transitions under all 18 moves: used to build the
// pattern database and, during phase-1 search, to track the corner
// permutation as a single code instead of an array.
const cornerMove18 = new Uint16Array(40320 * 18);
function buildPdbTables() {
  {
    const cp = new Array(8), cp2 = new Array(8);
    for (let c = 0; c < 40320; c++) {
      permDecode(c, 8, cp);
      for (let m = 0; m < 18; m++) {
        for (let to = 0; to < 8; to++) cp2[to] = cp[MOVE_CP[m][to]];
        cornerMove18[c * 18 + m] = permOf(cp2);
      }
    }
  }
  {
    // (corner perm, slice) jointly: the exact distance to a state with
    // corners solved and slice edges in the slice, which every finished
    // solution satisfies. The queue carries the two coordinates side by
    // side so the inner loop needs no division.
    const size = 40320 * 495;
    const dist = new Uint8Array(size).fill(255);
    const queueC = new Int32Array(size);
    const queueS = new Int32Array(size);
    let head = 0, tail = 0;
    dist[SLICE_SOLVED] = 0;
    queueC[tail] = 0;
    queueS[tail] = SLICE_SOLVED;
    tail++;
    const cm = cornerMove18, sm = sliceMove;
    const cm495 = new Int32Array(40320 * 18);
    for (let i = 0; i < cm495.length; i++) cm495[i] = cm[i] * 495;
    while (head < tail) {
      const c = queueC[head], s = queueS[head];
      head++;
      const d = dist[c * 495 + s] + 1;
      const c18 = c * 18, s18 = s * 18;
      for (let m = 0; m < 18; m++) {
        const ns = sm[s18 + m];
        const nidx = cm495[c18 + m] + ns;
        if (dist[nidx] === 255) {
          dist[nidx] = d;
          queueC[tail] = cm[c18 + m];
          queueS[tail] = ns;
          tail++;
          if (d > HMAX) HMAX = d;
        }
      }
    }
    cornerSliceDist = dist;
  }
}

// ---------------------------------------------------------------------------
// Search. All budgets are node counts. `S` holds the per-cube search state.
// The DFS routines keep their candidate lists in preallocated per-depth
// buffers and insertion-sort the handful of candidates in place, so the
// hot loops allocate nothing per node. Children are tried in order of the
// lower bound they lead to (ties by move index), which makes a budget
// abort cut the least promising branches instead of an arbitrary suffix
// of the move list.

const LEAF_BUDGET = 600000;      // nodes one phase-2 solve may spend
const MAX_PHASE1 = 11;           // phase-1 lengths collected in the main round
const USE_MIRROR = false;        // mirror orientations measured no gain; kept off

const S = {
  nodes: 0,
  budget: 0,
  globalBudget: 0,
  prunePlus: 1,
  pathIdx: new Int32Array(24),
  pathDepth: 0,
  aborted: false,
  leafStart: 0,
  leafAborted: false,
  cache: new Map(), // phase-2 state -> {moves, len} or {provenLB}
  tt: new Map(),    // phase-2 transposition table for the current leaf search
  best: 0,          // best total length so far (original cube)
  bestMoves: null,  // best solution for the original cube
  original: null,
};

// Per-depth candidate buffers for dfs2 (at most 10 phase-2 moves).
const D2_MAXDEPTH = 24;
const d2pm = [], d2c = [], d2e = [], d2s = [], d2lb = [], d2face = [];
for (let d = 0; d < D2_MAXDEPTH; d++) {
  d2pm.push(new Int32Array(10)); d2c.push(new Int32Array(10));
  d2e.push(new Int32Array(10)); d2s.push(new Int32Array(10));
  d2lb.push(new Int32Array(10)); d2face.push(new Int32Array(10));
}

// Depth-limited phase-2 DFS. Returns true when a solution is on `stack`.
// A transposition table remembers, per phase-2 state, the largest
// remaining depth already proven insufficient; reaching the same state
// with no more remaining depth than that cannot succeed and is cut.
function dfs2(corner, udEdge, slicePerm, lb, depth, bound, prevFace, stack) {
  S.nodes++;
  if (S.nodes > S.budget) { S.aborted = true; return false; }
  if (S.nodes - S.leafStart > LEAF_BUDGET) { S.leafAborted = true; return false; }
  if (depth + lb > bound) return false;
  if (lb === 0) return true;
  if (depth === bound) return false;
  const ttKey = (corner * 40320 + udEdge) * 24 + slicePerm;
  const remaining = bound - depth;
  const seenRemaining = S.tt.get(ttKey);
  if (seenRemaining !== undefined && seenRemaining >= remaining) return false;
  const pmB = d2pm[depth], cB = d2c[depth], eB = d2e[depth], sB = d2s[depth], lbB = d2lb[depth], fB = d2face[depth];
  let n = 0;
  const c10 = corner * 10, e10 = udEdge * 10, s10 = slicePerm * 10;
  const prevAxis = prevFace % 3;
  for (let pm = 0; pm < 10; pm++) {
    const m = PHASE2_MOVES[pm];
    const face = MOVE_FACE[m];
    if (face === prevFace) continue;
    if (prevFace >= 0 && face % 3 === prevAxis && face < prevFace) continue;
    const nc = cornerMove[c10 + pm];
    const ne = udEdgeMove[e10 + pm];
    const ns = slicePermMove[s10 + pm];
    const a = pruneCornerSlice[nc * 24 + ns];
    const b = pruneEdgeSlice[ne * 24 + ns];
    const nlb = a > b ? a : b;
    if (depth + 1 + nlb > bound) continue;
    pmB[n] = pm; cB[n] = nc; eB[n] = ne; sB[n] = ns; lbB[n] = nlb; fB[n] = face;
    n++;
  }
  // Insertion sort by (nlb, pm); n <= 10.
  for (let i = 1; i < n; i++) {
    const vpm = pmB[i], vc = cB[i], ve = eB[i], vs = sB[i], vlb = lbB[i], vf = fB[i];
    let j = i - 1;
    while (j >= 0 && (lbB[j] > vlb || (lbB[j] === vlb && pmB[j] > vpm))) {
      pmB[j + 1] = pmB[j]; cB[j + 1] = cB[j]; eB[j + 1] = eB[j];
      sB[j + 1] = sB[j]; lbB[j + 1] = lbB[j]; fB[j + 1] = fB[j];
      j--;
    }
    pmB[j + 1] = vpm; cB[j + 1] = vc; eB[j + 1] = ve; sB[j + 1] = vs; lbB[j + 1] = vlb; fB[j + 1] = vf;
  }
  for (let i = 0; i < n; i++) {
    stack.push(PHASE2_MOVES[pmB[i]]);
    if (dfs2(cB[i], eB[i], sB[i], lbB[i], depth + 1, bound, fB[i], stack)) return true;
    stack.pop();
    if (S.aborted || S.leafAborted) return false;
  }
  S.tt.set(ttKey, remaining);
  return false;
}

// Optimal phase-2 solution of length <= limit, or null, by iterative
// deepening from the pruning bound. Searching bound by bound keeps the
// explored tree close to the size of the smallest bound that admits a
// solution; a single search at `limit` would wander a far larger tree
// when the optimal length is well below the limit. Optimal solutions and
// proven lower bounds are cached per phase-2 state. A search cut short
// by the leaf budget at bound b has only proven that no solution shorter
// than b exists, so the cache records provenLB = b and never more.
function searchPhase2(corner, udEdge, slicePerm, limit) {
  const key = (corner * 40320 + udEdge) * 24 + slicePerm;
  const cached = S.cache.get(key);
  if (cached && cached.moves) return cached.moves;
  let startBound = lbPhase2(corner, udEdge, slicePerm);
  if (cached && cached.provenLB > startBound) startBound = cached.provenLB;
  if (startBound > limit) return null;
  S.leafStart = S.nodes;
  S.tt = new Map();
  for (let bound = startBound; bound <= limit; bound++) {
    S.leafAborted = false;
    const stack = [];
    if (dfs2(corner, udEdge, slicePerm, startBound, 0, bound, -1, stack)) {
      const moves = stack.slice();
      S.cache.set(key, { moves, len: moves.length });
      return moves;
    }
    if (S.aborted || S.leafAborted) {
      S.cache.set(key, { provenLB: bound });
      return null;
    }
    S.cache.set(key, { provenLB: bound + 1 });
  }
  return null;
}

// Per-depth candidate buffers for dfs1 (at most 18 moves). The corner
// permutation travels as a single code through the recursion, and leaf
// coordinates are computed by replaying the phase-1 sequence at the
// leaf, where leaves are rare next to nodes.
const D1_MAXDEPTH = 24;
const d1m = [], d1t = [], d1f = [], d1s = [], d1lb = [], d1h = [], d1face = [], d1idx = [], d1cc = [];
for (let d = 0; d < D1_MAXDEPTH; d++) {
  d1m.push(new Int32Array(18)); d1t.push(new Int32Array(18));
  d1f.push(new Int32Array(18)); d1s.push(new Int32Array(18));
  d1lb.push(new Int32Array(18)); d1h.push(new Int32Array(18));
  d1face.push(new Int32Array(18)); d1idx.push(new Int32Array(18));
  d1cc.push(new Int32Array(18));
}

// Enumerate phase-1 solutions of at most `bound` moves. Two prunes cut
// the tree: the phase-1 bound (depth + phase-1 lower bound <= bound) and
// the total bound (depth + total lower bound <= best + prunePlus, where
// the total bound is the maximum of the phase-1 bound and the
// corner-slice pattern database). With prunePlus 1 a branch is cut only
// when no leaf under it can beat the current best even with the maximum
// seam saving: the leaves that need the full saving are rare but real,
// and measured searches lose whole moves without them. Children are
// sorted by their total bound, most promising first, so a
// budget abort cuts the least promising branches.
//
// A traversal can be resumed after a budget abort: S.pathIdx records the
// sorted-candidate index chosen at each depth, and on abort the caller
// saves the path to the abort point as the traversal's resumePath. A
// resumed call re-descends along that path, regenerating candidate
// lists with the traversal's stored bestPlus so the indices still line
// up, skips the children already explored, and continues from the abort
// point. Nodes past the frontier use the current bestPlus.
function dfs1(twist, flip, slice, lb, cornerCode, depth, bound, prevFace, stack, onLeaf, resumePath, storedBestPlus) {
  S.nodes++;
  if (S.nodes > S.budget) { S.aborted = true; S.pathDepth = depth; return; }
  if (depth + lb > bound) return;
  if (lb === 0) {
    onLeaf(stack, depth, cornerCode);
    if (S.aborted) { S.pathDepth = depth; return; }
    if (depth === bound) return;
    // A phase-1 sequence may pass through G1 and leave it again: the
    // excursion can reach a G1 state whose phase 2 is shorter than any
    // first-entry leaf offers. Expand only moves that leave G1; moves
    // that stay in G1 would duplicate the leaf just recorded plus a
    // phase-2 prefix, which phase-2 search already explores.
  }
  if (depth === bound) return;
  const mB = d1m[depth], tB = d1t[depth], fB = d1f[depth], sB = d1s[depth];
  const lbB = d1lb[depth], hB = d1h[depth], faceB = d1face[depth], idxB = d1idx[depth], ccB = d1cc[depth];
  let n = 0;
  const t18 = twist * 18, f18 = flip * 18, s18 = slice * 18, c18 = cornerCode * 18;
  const inG1Now = lb === 0;
  const onResumePath = resumePath !== null && depth < resumePath.length;
  const bestPlus = onResumePath ? storedBestPlus : S.best + S.prunePlus;
  const usePdb = depth + 1 + HMAX > bestPlus;
  const allowed = ALLOWED_MOVES[prevFace + 1];
  for (let ai = 0; ai < allowed.length; ai++) {
    const m = allowed[ai];
    const face = MOVE_FACE[m];
    const nt = twistMove[t18 + m], nf = flipMove[f18 + m], ns = sliceMove[s18 + m];
    if (inG1Now && nt === 0 && nf === 0 && ns === SLICE_SOLVED) continue;
    let nlb = pruneTwistSlice[nt * 495 + ns];
    const fb = pruneFlipSlice[nf * 495 + ns];
    if (fb > nlb) nlb = fb;
    const tf = pruneTwistFlip[nt * 2048 + nf];
    if (tf > nlb) nlb = tf;
    if (depth + 1 + nlb > bound) continue;
    const childCorner = cornerMove18[c18 + m];
    let h = nlb;
    if (usePdb) {
      const hc = cornerSliceDist[childCorner * 495 + ns];
      if (hc > h) h = hc;
      if (depth + 1 + h > bestPlus) continue;
    }
    mB[n] = m; tB[n] = nt; fB[n] = nf; sB[n] = ns; lbB[n] = nlb; hB[n] = h; faceB[n] = face; ccB[n] = childCorner;
    idxB[n] = n;
    n++;
  }
  // Insertion sort of candidate indices by (h, m); n <= 18.
  for (let i = 1; i < n; i++) {
    const vi = idxB[i];
    let j = i - 1;
    while (j >= 0 && (hB[idxB[j]] > hB[vi] || (hB[idxB[j]] === hB[vi] && mB[idxB[j]] > mB[vi]))) {
      idxB[j + 1] = idxB[j];
      j--;
    }
    idxB[j + 1] = vi;
  }
  const startIdx = onResumePath ? resumePath[depth] : 0;
  for (let i = startIdx; i < n; i++) {
    const k = idxB[i];
    S.pathIdx[depth] = i;
    stack[depth] = mB[k];
    dfs1(tB[k], fB[k], sB[k], lbB[k], ccB[k], depth + 1, bound, faceB[k], stack, onLeaf,
      onResumePath && i === startIdx ? resumePath : null, storedBestPlus);
    if (S.aborted) return;
  }
}

// First two-phase solution with total <= maxTotal, or null. This is the
// safety net behind improvement search. It runs with S.best set above
// maxTotal so the total-bound prune in dfs1 cannot cut the branches it
// needs (the prune only removes branches that cannot beat S.best).
function firstSolution(cube, maxTotal) {
  const twist = twistOf(cube.co), flip = flipOf(cube.eo), slice = sliceOf(cube.ep);
  const lb1 = lbPhase1(twist, flip, slice);
  const cornerCode0 = cornerPermOf(cube.cp);
  const savedBest = S.best;
  const savedPrunePlus = S.prunePlus;
  S.best = maxTotal + 2;
  S.prunePlus = 1;
  let result = null;
  for (let d1 = lb1; d1 <= 12 && d1 <= maxTotal && !result; d1++) {
    dfs1(twist, flip, slice, lb1, cornerCode0, 0, d1, -1, new Int32Array(24), (stack, depth, corner) => {
      if (result || depth !== d1) return;
      const moves = new Array(depth);
      for (let i = 0; i < depth; i++) moves[i] = stack[i];
      const after = applySequence(cube, moves);
      const udEdge = udEdgePermOf(after.ep);
      const slicePerm = slicePermOf(after.ep);
      if (d1 + lbPhase2(corner, udEdge, slicePerm) > maxTotal) return;
      const phase2Moves = searchPhase2(corner, udEdge, slicePerm, maxTotal - d1);
      if (phase2Moves) result = reduceMoves(moves.concat(phase2Moves));
    }, null, 0);
    if (S.aborted) break;
  }
  S.best = savedBest;
  S.prunePlus = savedPrunePlus;
  return result;
}

// ---------------------------------------------------------------------------
// Whole-cube transforms. Conjugating the cube by a rotation that moves the
// U/D axis to another axis gives a genuinely different two-phase
// decomposition (phase 1 then aims at a different subgroup), so the solver
// searches three axes, each for the cube and its inverse: six orientations.
// A mirror reflection (composed with the same three rotations) gives six
// more: the mirrored cube is a different search problem for the same
// two-phase machinery, and its solutions map back by renaming faces and
// reversing quarter turns. A solution found in a transformed frame maps
// back by renaming its faces with the inverse transform (and flipping
// quarter-turn powers for a reflection); every mapped candidate is
// replayed on the original cube before it is accepted, so a wrong mapping
// could never slip through.

const DIRV = [[0, 1, 0], [1, 0, 0], [0, 0, 1], [0, -1, 0], [-1, 0, 0], [0, 0, -1]];
const FACELET_POS = [];
const FACELET_NORM = [];
for (let f = 0; f < 6; f++) {
  for (let r = 0; r < 3; r++) {
    for (let c = 0; c < 3; c++) {
      let p;
      if (f === 0) p = [c - 1, 1, r - 1];
      else if (f === 3) p = [c - 1, -1, 1 - r];
      else if (f === 2) p = [c - 1, 1 - r, 1];
      else if (f === 5) p = [1 - c, 1 - r, -1];
      else if (f === 4) p = [-1, 1 - r, c - 1];
      else p = [1, 1 - r, 1 - c];
      FACELET_POS.push(p);
      FACELET_NORM.push(DIRV[f]);
    }
  }
}
const FACELET_LOOKUP = new Map();
for (let i = 0; i < 54; i++) {
  FACELET_LOOKUP.set(FACELET_POS[i].join(',') + '|' + FACELET_NORM[i].join(','), i);
}

function backFaceOf(fn) {
  const backFace = [];
  for (let f2 = 0; f2 < 6; f2++) {
    for (let f = 0; f < 6; f++) {
      const d = fn(DIRV[f]);
      if (d[0] === DIRV[f2][0] && d[1] === DIRV[f2][1] && d[2] === DIRV[f2][2]) backFace[f2] = f;
    }
  }
  return backFace;
}

const ROTATIONS = [
  { fn: (v) => v, backFace: null, mirror: false },
  { fn: (v) => [v[0], v[2], -v[1]], backFace: null, mirror: false },
  { fn: (v) => [-v[1], v[0], v[2]], backFace: null, mirror: false },
];
for (const rot of ROTATIONS) {
  if (rot !== ROTATIONS[0]) rot.backFace = backFaceOf(rot.fn);
}
// Reflections: rotate after mirroring x -> -x. The mirror flag tells
// mapBack to reverse quarter turns (a reflection turns clockwise into
// counter-clockwise); half turns stay half turns.
const REFLECTIONS = ROTATIONS.map((rot) => {
  const fn = (v) => rot.fn([-v[0], v[1], v[2]]);
  return { fn, backFace: backFaceOf(fn), mirror: true };
});

function conjugateFacelets(s, fn) {
  const raw = new Array(54);
  for (let i = 0; i < 54; i++) {
    const p = fn(FACELET_POS[i]);
    const n = fn(FACELET_NORM[i]);
    raw[FACELET_LOOKUP.get(p.join(',') + '|' + n.join(','))] = s[i];
  }
  const relabel = {};
  for (let f = 0; f < 6; f++) {
    const d = fn(DIRV[f]);
    for (let f2 = 0; f2 < 6; f2++) {
      if (d[0] === DIRV[f2][0] && d[1] === DIRV[f2][1] && d[2] === DIRV[f2][2]) relabel[FACES[f]] = FACES[f2];
    }
  }
  return raw.map((ch) => relabel[ch]).join('');
}

function mapBack(moves, ori) {
  let ms = ori.isInverse ? invertSequence(moves) : moves.slice();
  if (ori.backFace) {
    ms = ms.map((m) => ori.backFace[faceOf(m)] * 3 + (ori.mirror ? 2 - (m % 3) : m % 3));
  }
  return reduceMoves(ms);
}

// Record a candidate solution (in the orientation being searched) when it
// beats the current best for the original cube. Every candidate is replayed
// on the original cube before it is accepted.
function considerCandidate(orientationMoves, ori) {
  const reduced = reduceMoves(orientationMoves);
  if (reduced.length >= S.best) return;
  const originalMoves = mapBack(reduced, ori);
  if (originalMoves.length >= S.best) return;
  if (!solvesCube(S.original, originalMoves)) return;
  S.best = originalMoves.length;
  S.bestMoves = originalMoves;
}

// One cube's improvement search, split into stages so the caller can
// share one node pool across the set: every cube first runs the cheap
// stages, then the remaining pool goes to the cubes whose best total is
// still highest, where another stage has the most room to help. A stage
// is a list of rounds; each round collects phase-1 leaves for one
// orientation up to a length bound and processes them. Later stages use
// longer bounds; the tighter best and the total-bound prune make the
// repeated shallow part of a traversal cheap, and leaves already
// processed are filtered out by their bound or answered from the
// phase-2 cache.
const STAGES = [
  { allowance: 2000000, prunePlus: 1, rounds: [['rot', MAX_PHASE1, 700000, true]] },
  { allowance: 4000000, prunePlus: 1, rounds: [['rot', 13, 650000, true]] },
  { allowance: 10000000, prunePlus: 1, rounds: [['rot', 13, 8000000, false]] },
  { allowance: 18000000, prunePlus: 1, rounds: [['rot', 13, 14000000, false]] },
  { allowance: 10000000, prunePlus: 1, rounds: [['rot', 15, 8000000, false]] },
  { allowance: 8000000, prunePlus: 1, rounds: [['rot', 17, 6000000, false]] },
];
const TOTAL_POOL = 32000000; // improvement-search nodes shared by the whole set

function createSearch(cube) {
  const state = {
    cube,
    best: 31,
    bestMoves: null,
    cache: new Map(),
    nodes: 0,
    stage: 0,
    orientations: null,
    lb1Of: null,
    rotIndices: null,
    mirrorIndices: null,
    recordLeaf: null,
    processLeaves: null,
    runRound: null,
    traversals: new Map(),
  };
  if (isSolved(cube)) {
    state.best = 0;
    state.bestMoves = [];
    state.stage = STAGES.length;
    return state;
  }

  // Orientations: three rotation axes, each with the cube and its inverse,
  // then the same six under a mirror reflection. The first entry is the
  // cube itself.
  const orientations = [];
  const facelets = toFacelets(cube);
  for (const rot of ROTATIONS) {
    const conj = parseFacelets(conjugateFacelets(facelets, rot.fn));
    if (!conj) continue;
    orientations.push({ cube: conj, isInverse: false, backFace: rot.backFace, mirror: false });
    orientations.push({ cube: inverseCube(conj), isInverse: true, backFace: rot.backFace, mirror: false });
  }
  const rotCount = orientations.length;
  if (USE_MIRROR) {
    for (const ref of REFLECTIONS) {
      const conj = parseFacelets(conjugateFacelets(facelets, ref.fn));
      if (!conj) continue;
      orientations.push({ cube: conj, isInverse: false, backFace: ref.backFace, mirror: true });
      orientations.push({ cube: inverseCube(conj), isInverse: true, backFace: ref.backFace, mirror: true });
    }
  }
  if (orientations.length === 0) orientations.push({ cube, isInverse: false, backFace: null, mirror: false });

  // Improvement search. Collect phase-1 leaves for an orientation, sort
  // them by the lower bound on their total length (phase-1 length plus
  // the phase-2 pruning bound), then solve phase 2 optimally for the
  // most promising leaves first. As the best total drops, leaves whose
  // bound can no longer beat it are skipped without a phase-2 search.
  // Leaves are also dropped at collection time once their bound cannot
  // beat the current best even with the maximum two-move seam saving,
  // which keeps the leaf lists small in the later rounds.
  const lb1Of = orientations.map((o) =>
    lbPhase1(twistOf(o.cube.co), flipOf(o.cube.eo), sliceOf(o.cube.ep)));

  // A leaf whose bound already beats the best is solved at once, so the
  // best drops during the traversal and the total-bound prune tightens
  // for the branches still to come. Marginal leaves (bound equal to the
  // best, or one above it in prunePlus-1 stages) are deferred and
  // processed in bound order after the traversal.
  const recordLeaf = (ori, oriIndex, out) => (stack, depth, corner) => {
    const moves = new Array(depth);
    for (let i = 0; i < depth; i++) moves[i] = stack[i];
    const after = applySequence(ori.cube, moves);
    const udEdge = udEdgePermOf(after.ep);
    const slicePerm = slicePermOf(after.ep);
    const lb2 = lbPhase2(corner, udEdge, slicePerm);
    const d1 = depth;
    const totalLB = d1 + lb2;
    if (totalLB > S.best + S.prunePlus) return;
    if (totalLB <= S.best - 1) {
      const limit = Math.min(18, S.best - d1 + 1);
      if (limit >= lb2) {
        const phase2Moves = searchPhase2(corner, udEdge, slicePerm, limit);
        if (phase2Moves) considerCandidate(moves.concat(phase2Moves), ori);
      }
      return;
    }
    out.push({
      d1, lb2, totalLB, moves,
      corner, udEdge, slicePerm, ori, oriIndex,
    });
  };

  const processLeaves = (leaves) => {
    leaves.sort((a, b) => {
      if (a.totalLB !== b.totalLB) return a.totalLB - b.totalLB;
      if (a.d1 !== b.d1) return a.d1 - b.d1;
      if (a.oriIndex !== b.oriIndex) return a.oriIndex - b.oriIndex;
      for (let i = 0; i < a.moves.length; i++) {
        if (a.moves[i] !== b.moves[i]) return a.moves[i] - b.moves[i];
      }
      return 0;
    });
    const seen = new Set();
    for (const leaf of leaves) {
      if (S.aborted) return;
      // Leaves are sorted by total bound; past the prune threshold no
      // leaf can beat the best (prunePlus is the seam-saving allowance).
      if (leaf.totalLB > S.best + S.prunePlus) break;
      // The same phase-2 state reached with the same last phase-1 move
      // gives the same candidates; keep only the first (shortest d1).
      const lastMove = leaf.moves.length > 0 ? leaf.moves[leaf.moves.length - 1] : -1;
      const dedupeKey = ((leaf.corner * 40320 + leaf.udEdge) * 24 + leaf.slicePerm) * 19 + (lastMove + 1);
      if (seen.has(dedupeKey)) continue;
      seen.add(dedupeKey);
      const limit = Math.min(18, S.best - leaf.d1 + 1);
      if (limit < leaf.lb2) continue;
      const phase2Moves = searchPhase2(leaf.corner, leaf.udEdge, leaf.slicePerm, limit);
      if (phase2Moves) considerCandidate(leaf.moves.concat(phase2Moves), leaf.ori);
    }
  };

  // One collect-and-process round for one orientation: collect under a
  // sub-budget (so collection can never starve the phase-2 searches that
  // use the leaves), then process with the remaining budget.
  const runRound = (oi, bound, capNodes) => {
    if (S.nodes >= S.globalBudget) return;
    if (bound < lb1Of[oi]) return;
    const ori = orientations[oi];
    const key = oi * 100 + bound;
    let traversal = state.traversals.get(key);
    if (!traversal) {
      traversal = { bestPlus: S.best + S.prunePlus, resumePath: null, exhausted: false };
      state.traversals.set(key, traversal);
    }
    if (traversal.exhausted) return;
    const leaves = [];
    // The traversal and its immediate leaf searches share the round cap;
    // deferred leaves are then processed against the stage budget. An
    // aborted traversal keeps its resume path for the next round.
    S.budget = Math.min(S.globalBudget, S.nodes + capNodes);
    S.aborted = false;
    S.pathDepth = 0;
    dfs1(
      twistOf(ori.cube.co), flipOf(ori.cube.eo), sliceOf(ori.cube.ep),
      lb1Of[oi], cornerPermOf(ori.cube.cp), 0, bound, -1, new Int32Array(24), recordLeaf(ori, oi, leaves),
      traversal.resumePath, traversal.bestPlus,
    );
    if (S.aborted) {
      traversal.resumePath = Array.from(S.pathIdx.slice(0, S.pathDepth));
    } else {
      traversal.exhausted = true;
      traversal.resumePath = null;
    }
    S.budget = S.globalBudget;
    S.aborted = false;
    processLeaves(leaves);
  };

  const rotIndices = [];
  for (let i = 0; i < rotCount; i++) rotIndices.push(i);
  const mirrorIndices = [];
  for (let i = rotCount; i < orientations.length; i++) mirrorIndices.push(i);

  state.orientations = orientations;
  state.lb1Of = lb1Of;
  state.rotIndices = rotIndices;
  state.mirrorIndices = mirrorIndices;
  state.recordLeaf = recordLeaf;
  state.processLeaves = processLeaves;
  state.runRound = runRound;
  return state;
}

// Run one stage of a cube's search, spending at most the stage's
// allowance and at most `poolAvailable` nodes. Returns the nodes used.
function runStage(state, poolAvailable) {
  if (state.stage >= STAGES.length || state.best <= 14 || poolAvailable <= 0) return 0;
  const stage = STAGES[state.stage];
  const allowance = Math.min(stage.allowance, poolAvailable);
  S.nodes = state.nodes;
  S.best = state.best;
  S.bestMoves = state.bestMoves;
  S.cache = state.cache;
  S.original = state.cube;
  S.aborted = false;
  S.prunePlus = stage.prunePlus;
  S.globalBudget = S.nodes + allowance;
  const startNodes = S.nodes;
  const byLb1 = (indices) => indices.slice().sort((a, b) => state.lb1Of[a] - state.lb1Of[b] || a - b);
  for (const [group, bound, cap, cycle] of stage.rounds) {
    const indices = byLb1(group === 'rot' ? state.rotIndices : state.mirrorIndices);
    if (cycle) {
      // Cycle the orientations in small passes so every traversal makes
      // progress before any one of them eats the stage allowance; the
      // resumable traversals make the passes lossless.
      for (;;) {
        let progressed = false;
        for (const oi of indices) {
          if (S.nodes >= S.globalBudget || S.best <= 14) break;
          const before = S.nodes;
          state.runRound(oi, bound, cap);
          if (S.nodes > before) progressed = true;
        }
        if (!progressed || S.nodes >= S.globalBudget || S.best <= 14) break;
      }
    } else {
      // Deep stages run one orientation at a time: improving leaves sit
      // deep in a single orientation's traversal, and finishing that
      // traversal reaches them sooner than spreading the same nodes
      // across all six.
      for (const oi of indices) {
        if (S.nodes >= S.globalBudget || S.best <= 14) break;
        state.runRound(oi, bound, cap);
      }
    }
    if (S.nodes >= S.globalBudget || S.best <= 14) break;
  }
  state.nodes = S.nodes;
  state.best = S.best;
  state.bestMoves = S.bestMoves;
  state.stage++;
  return S.nodes - startNodes;
}

// Safety net: if improvement search somehow left no solution, or none
// at most 22 moves, fall back to a plain first-solution search (<= 22
// if one exists at that length, then <= 26, then <= 30, which
// two-phase always reaches). No cube may go unanswered.
function finishSearch(state) {
  S.nodes = state.nodes;
  S.best = state.best;
  S.bestMoves = state.bestMoves;
  S.cache = state.cache;
  S.original = state.cube;
  if (!S.bestMoves || S.best > 22) {
    for (const maxTotal of [22, 26, 30]) {
      if (S.bestMoves && maxTotal >= S.best) break;
      S.budget = S.nodes + 3000000;
      S.aborted = false;
      const sol = firstSolution(state.cube, maxTotal);
      if (sol && solvesCube(state.cube, sol) && sol.length < S.best) {
        S.best = sol.length;
        S.bestMoves = sol;
        break;
      }
    }
  }
  state.nodes = S.nodes;
  state.best = S.best;
  state.bestMoves = S.bestMoves;
  return S.bestMoves && solvesCube(state.cube, S.bestMoves) ? S.bestMoves : null;
}

// ---------------------------------------------------------------------------

function main() {
  buildMoveTables();
  buildPruneTables();
  buildPdbTables();
  const inputDir = process.env.MAKEFUN_INPUT_DIR ?? '/input';
  const outputDir = process.env.MAKEFUN_OUTPUT_DIR ?? '/output';
  const ids = readdirSync(inputDir, { withFileTypes: true })
    .filter((e) => e.isDirectory())
    .map((e) => e.name)
    .sort();
  const searches = [];
  for (const id of ids) {
    const text = readFileSync(join(inputDir, id, 'cube.txt'), 'utf8');
    const cube = parseFacelets(text.replace(/\s+/g, ''));
    searches.push({ id, state: cube ? createSearch(cube) : null });
  }
  // Share one node pool across the set: the cheap stages run for every
  // cube first, then each sweep gives the next stage to the cubes whose
  // best total is still highest. All accounting is in search nodes, so
  // the allocation is the same on every run.
  let pool = TOTAL_POOL;
  for (const { state } of searches) {
    if (!state || pool <= 0) continue;
    pool -= runStage(state, pool);
  }
  // Two allocation phases. First the shallow stages spread across the
  // hardest cubes, where improving leaves are cheap. Then the remaining
  // pool deep-dives: the highest best total goes first, and a cube
  // already deep in its stages stays ahead of one that has not started
  // them, so its traversals reach the deep leaves instead of every cube
  // stopping at the same shallow prefix.
  const DEEP_RESERVE = 14000000;
  for (;;) {
    const pending = searches
      .map((s, i) => ({ s, i }))
      .filter(({ s }) => s.state && s.state.stage >= 1 && s.state.stage <= 2 && s.state.best > 14)
      .sort((a, b) => (a.s.state.stage - b.s.state.stage) || (b.s.state.best - a.s.state.best) || (a.i - b.i));
    if (pending.length === 0 || pool <= DEEP_RESERVE) break;
    const used = runStage(pending[0].s.state, pool - DEEP_RESERVE);
    pool -= used;
    if (used <= 0) break;
  }
  for (;;) {
    const pending = searches
      .map((s, i) => ({ s, i }))
      .filter(({ s }) => s.state && s.state.stage < STAGES.length && s.state.best > 14)
      .sort((a, b) => (b.s.state.best - a.s.state.best) || (b.s.state.stage - a.s.state.stage) || (a.i - b.i));
    if (pending.length === 0 || pool <= 0) break;
    const used = runStage(pending[0].s.state, pool);
    pool -= used;
    if (used <= 0) break;
  }
  for (const { id, state } of searches) {
    let moves = [];
    if (state) {
      const sol = finishSearch(state);
      if (sol) moves = sol;
    }
    const names = moves.map((m) => FACES[faceOf(m)] + ['', '2', "'"][m % 3]);
    mkdirSync(join(outputDir, id), { recursive: true });
    writeFileSync(join(outputDir, id, 'solution.txt'), names.join(' ') + '\n');
  }
}

main();
