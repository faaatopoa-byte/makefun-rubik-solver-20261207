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

// Edge permutation after a move sequence, ping-ponging between two
// preallocated arrays. Leaf recording needs only the edge permutation
// (the corner code already travels with the search), so it replays
// edges alone instead of the whole cubie state.
const EDGE_A = new Int32Array(12);
const EDGE_B = new Int32Array(12);
function edgePermAfter(ep, moves) {
  let src = ep, dst = EDGE_A, alt = EDGE_B;
  for (let i = 0; i < moves.length; i++) {
    const mb = moves[i] * 12;
    for (let to = 0; to < 12; to++) dst[to] = src[MEP[mb + to]];
    const done = dst;
    dst = alt; alt = done; src = done;
  }
  if (moves.length === 0) {
    for (let i = 0; i < 12; i++) EDGE_A[i] = ep[i];
    return EDGE_A;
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

const PHASE2_MOVES = Int32Array.from([0, 1, 2, 9, 10, 11, 4, 7, 13, 16]);
const MOVE_FACE = new Int32Array(18);
for (let m = 0; m < 18; m++) MOVE_FACE[m] = (m / 3) | 0;
const P2_FACE = new Int32Array(10);
for (let pm = 0; pm < 10; pm++) P2_FACE[pm] = MOVE_FACE[PHASE2_MOVES[pm]];
// Phase-2 moves allowed after a given previous face (index prevFace + 1),
// under the same no-repeat and opposite-face-order rules as phase 1.
const P2_ALLOWED = [];
for (let pf = -1; pf < 6; pf++) {
  const list = [];
  for (let pm = 0; pm < 10; pm++) {
    const face = P2_FACE[pm];
    if (face === pf) continue;
    if (pf >= 0 && face % 3 === pf % 3 && face < pf) continue;
    list.push(pm);
  }
  P2_ALLOWED.push(Int32Array.from(list));
}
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

// Fast permutation ranking helpers. POPCNT counts set bits in a byte; SEL
// maps (available-mask, k) to the k-th set bit, so decoding a Lehmer
// code needs no scan. The 8-permutation encode/decode below are unrolled
// because the move-table builds call them over a million times.
const POPCNT = new Uint8Array(256);
for (let i = 1; i < 256; i++) POPCNT[i] = POPCNT[i >> 1] + (i & 1);
const SEL = new Uint8Array(256 * 8);
for (let mask = 0; mask < 256; mask++) {
  let k = 0;
  for (let v = 0; v < 8; v++) {
    if (mask & (1 << v)) SEL[mask * 8 + k++] = v;
  }
}
function perm8(a, off) {
  let v = a[off];
  let code = v;
  let used = 1 << v;
  v = a[off + 1]; code = code * 7 + v - POPCNT[used & ((1 << v) - 1)]; used |= 1 << v;
  v = a[off + 2]; code = code * 6 + v - POPCNT[used & ((1 << v) - 1)]; used |= 1 << v;
  v = a[off + 3]; code = code * 5 + v - POPCNT[used & ((1 << v) - 1)]; used |= 1 << v;
  v = a[off + 4]; code = code * 4 + v - POPCNT[used & ((1 << v) - 1)]; used |= 1 << v;
  v = a[off + 5]; code = code * 3 + v - POPCNT[used & ((1 << v) - 1)]; used |= 1 << v;
  v = a[off + 6]; code = code * 2 + v - POPCNT[used & ((1 << v) - 1)];
  return code;
}
function permDecode8(code, out) {
  let avail = 255;
  let idx = (code / 5040) | 0; code -= idx * 5040;
  let v = SEL[avail * 8 + idx]; out[0] = v; avail &= ~(1 << v);
  idx = (code / 720) | 0; code -= idx * 720;
  v = SEL[avail * 8 + idx]; out[1] = v; avail &= ~(1 << v);
  idx = (code / 120) | 0; code -= idx * 120;
  v = SEL[avail * 8 + idx]; out[2] = v; avail &= ~(1 << v);
  idx = (code / 24) | 0; code -= idx * 24;
  v = SEL[avail * 8 + idx]; out[3] = v; avail &= ~(1 << v);
  idx = (code / 6) | 0; code -= idx * 6;
  v = SEL[avail * 8 + idx]; out[4] = v; avail &= ~(1 << v);
  idx = (code / 2) | 0; code -= idx * 2;
  v = SEL[avail * 8 + idx]; out[5] = v; avail &= ~(1 << v);
  v = SEL[avail * 8 + code]; out[6] = v; avail &= ~(1 << v);
  out[7] = SEL[avail * 8];
}
function perm4(a, off) {
  let v = a[off];
  let code = v;
  let used = 1 << v;
  v = a[off + 1]; code = code * 3 + v - POPCNT[used & ((1 << v) - 1)]; used |= 1 << v;
  v = a[off + 2]; code = code * 2 + v - POPCNT[used & ((1 << v) - 1)];
  return code;
}
function permDecode4(code, out) {
  let avail = 15;
  let idx = (code / 6) | 0; code -= idx * 6;
  let v = SEL[avail * 8 + idx]; out[0] = v; avail &= ~(1 << v);
  idx = (code / 2) | 0; code -= idx * 2;
  v = SEL[avail * 8 + idx]; out[1] = v; avail &= ~(1 << v);
  v = SEL[avail * 8 + code]; out[2] = v; avail &= ~(1 << v);
  out[3] = SEL[avail * 8];
}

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
// Phase-2 coordinates straight from cubie arrays, no sliced copies:
// corner perm of cp[0..7], UD-edge perm of ep[0..7], slice perm of
// ep[8..11] shifted down by 8. Only meaningful inside G1.
function cornerPermOf(cp) {
  return perm8(cp, 0);
}
function udEdgePermOf(ep) {
  return perm8(ep, 0);
}
const slicePermScratch = new Int32Array(4);
function slicePermOf(ep) {
  slicePermScratch[0] = ep[8] - 8;
  slicePermScratch[1] = ep[9] - 8;
  slicePermScratch[2] = ep[10] - 8;
  slicePermScratch[3] = ep[11] - 8;
  return perm4(slicePermScratch, 0);
}

// Coordinate move tables, generated once at startup. Tables are
// allocated at power-of-two sizes (the builds fill the used prefix)
// so hot loops can mask indices instead of paying a bounds check per
// load; every masked index is below the used size by construction.
const twistMove = new Uint16Array(65536);
const flipMove = new Uint16Array(65536);
const sliceMove = new Uint16Array(16384);
const cornerMove = new Uint16Array(524288);
const udEdgeMove = new Uint16Array(524288);
const slicePermMove = new Uint16Array(256);
// Corner-permutation transitions under all 18 moves: used to build the
// pattern database and, during phase-1 search, to track the corner
// permutation as a single code instead of an array. The phase-2 corner
// table is read straight out of it.
const cornerMove18 = new Uint16Array(1048576);
// Pre-multiplied move tables: the breadth-first searches and the phase-1
// search index the pruning tables by (coordinate * stride + other), so
// these hold move targets already multiplied by the stride and the hot
// loops add instead of multiplying.
const twistMove495 = new Int32Array(65536);
const flipMove495 = new Int32Array(65536);
const twistMove2048 = new Int32Array(65536);
// Flat cubie move tables (move * width + position) for the builds.
const MCP = new Int32Array(18 * 8);
const MCO = new Int32Array(18 * 8);
const MEP = new Int32Array(18 * 12);
const MEO = new Int32Array(18 * 12);
for (let m = 0; m < 18; m++) {
  for (let to = 0; to < 8; to++) { MCP[m * 8 + to] = MOVE_CP[m][to]; MCO[m * 8 + to] = MOVE_CO[m][to]; }
  for (let to = 0; to < 12; to++) { MEP[m * 12 + to] = MOVE_EP[m][to]; MEO[m * 12 + to] = MOVE_EO[m][to]; }
}
const CHOOSEF = new Int32Array(13 * 13);
for (let n = 0; n <= 12; n++) for (let k = 0; k <= 12; k++) CHOOSEF[n * 13 + k] = CHOOSE[n][k] || 0;

function buildMoveTables() {
  const co = new Int32Array(8), co2 = new Int32Array(8);
  for (let t = 0; t < 2187; t++) {
    let tt = t, sum = 0;
    for (let i = 6; i >= 0; i--) { co[i] = tt % 3; sum += co[i]; tt = (tt / 3) | 0; }
    co[7] = (3 - (sum % 3)) % 3;
    for (let m = 0; m < 18; m++) {
      const mb = m * 8;
      for (let to = 0; to < 8; to++) {
        const v = co[MCP[mb + to]] + MCO[mb + to];
        co2[to] = v >= 3 ? v - 3 : v;
      }
      twistMove[t * 18 + m] =
        (((((co2[0] * 3 + co2[1]) * 3 + co2[2]) * 3 + co2[3]) * 3 + co2[4]) * 3 + co2[5]) * 3 + co2[6];
    }
  }
  const eo = new Int32Array(12), eo2 = new Int32Array(12);
  for (let f = 0; f < 2048; f++) {
    let ff = f, sum = 0;
    for (let i = 10; i >= 0; i--) { eo[i] = ff & 1; sum += eo[i]; ff >>= 1; }
    eo[11] = sum & 1;
    for (let m = 0; m < 18; m++) {
      const mb = m * 12;
      for (let to = 0; to < 12; to++) eo2[to] = (eo[MEP[mb + to]] + MEO[mb + to]) & 1;
      flipMove[f * 18 + m] =
        (((((((((eo2[0] * 2 + eo2[1]) * 2 + eo2[2]) * 2 + eo2[3]) * 2 + eo2[4]) * 2 + eo2[5]) * 2 +
          eo2[6]) * 2 + eo2[7]) * 2 + eo2[8]) * 2 + eo2[9]) * 2 + eo2[10];
    }
  }
  const ep = new Int32Array(12), ep2 = new Int32Array(12);
  for (let s = 0; s < 495; s++) {
    let rem = s, posMask = 0;
    for (let k = 4; k >= 1; k--) {
      let p = k - 1;
      while (CHOOSEF[(p + 1) * 13 + k] <= rem) p++;
      posMask |= 1 << p;
      rem -= CHOOSEF[p * 13 + k];
    }
    let si = 8, ui = 0;
    for (let p = 0; p < 12; p++) ep[p] = (posMask >> p) & 1 ? si++ : ui++;
    for (let m = 0; m < 18; m++) {
      const mb = m * 12;
      for (let to = 0; to < 12; to++) ep2[to] = ep[MEP[mb + to]];
      let sv = 0, kk = 0;
      for (let p = 0; p < 12; p++) {
        if (ep2[p] >= 8) { kk++; sv += CHOOSEF[p * 13 + kk]; }
      }
      sliceMove[s * 18 + m] = sv;
    }
  }
  const cp = new Int32Array(8), cp2 = new Int32Array(8);
  for (let c = 0; c < 40320; c++) {
    permDecode8(c, cp);
    const cb = c * 18;
    for (let m = 0; m < 18; m++) {
      const mb = m * 8;
      for (let to = 0; to < 8; to++) cp2[to] = cp[MCP[mb + to]];
      cornerMove18[cb + m] = perm8(cp2, 0);
    }
    for (let pm = 0; pm < 10; pm++) cornerMove[c * 10 + pm] = cornerMove18[cb + PHASE2_MOVES[pm]];
  }
  // Phase-2 moves keep UD edges in UD positions and slice edges in slice
  // positions, so their edge tables are small permutations of 8 and 4.
  const UDM = new Int32Array(10 * 8);
  const SLM = new Int32Array(10 * 4);
  for (let pm = 0; pm < 10; pm++) {
    const mb = PHASE2_MOVES[pm] * 12;
    for (let to = 0; to < 8; to++) UDM[pm * 8 + to] = MEP[mb + to];
    for (let to = 0; to < 4; to++) SLM[pm * 4 + to] = MEP[mb + 8 + to] - 8;
  }
  const ud = new Int32Array(8), ud2 = new Int32Array(8);
  for (let e = 0; e < 40320; e++) {
    permDecode8(e, ud);
    for (let pm = 0; pm < 10; pm++) {
      const mb = pm * 8;
      for (let to = 0; to < 8; to++) ud2[to] = ud[UDM[mb + to]];
      udEdgeMove[e * 10 + pm] = perm8(ud2, 0);
    }
  }
  const sp = new Int32Array(4), sp2 = new Int32Array(4);
  for (let s = 0; s < 24; s++) {
    permDecode4(s, sp);
    for (let pm = 0; pm < 10; pm++) {
      const mb = pm * 4;
      for (let to = 0; to < 4; to++) sp2[to] = sp[SLM[mb + to]];
      slicePermMove[s * 10 + pm] = perm4(sp2, 0);
    }
  }
  for (let i = 0; i < 2187 * 18; i++) {
    twistMove495[i] = twistMove[i] * 495;
    twistMove2048[i] = twistMove[i] * 2048;
  }
  for (let i = 0; i < 2048 * 18; i++) flipMove495[i] = flipMove[i] * 495;
}

// Pruning tables by breadth-first search from the solved coordinate.
// Phase 1 gets twist+slice, flip+slice, and twist+flip; the maximum of
// the three is the phase-1 lower bound (the third table ignores the
// slice, so neither of the first two dominates it: fixing both
// orientations at once can take longer than fixing either one together
// with the slice, and measured trees shrink by a third with it).
// Phase 2 gets corner+slice and edge+slice as usual.
let pruneTwistSlice, pruneFlipSlice, pruneTwistFlip, pruneCornerSlice, pruneEdgeSlice;
// The twist+flip search stops expanding at this depth and records
// TF_CAP + 1 for everything farther out, which stays a valid lower
// bound. States deeper than the cap are rare in the search tree
// (their other two bounds are already near the limit there), and
// measured traversals are node-for-node identical with and without
// the cap, while startup drops by about a quarter second.
const TF_CAP = 8;
function buildPruneTables() {
  const sm = sliceMove;
  {
    const size = 2187 * 495;
    const dist = new Uint8Array(2097152).fill(255);
    const queue = new Int32Array(size);
    let head = 0, tail = 0;
    dist[SLICE_SOLVED] = 0;
    queue[tail++] = SLICE_SOLVED;
    const tm = twistMove495;
    while (head < tail) {
      const idx = queue[head++];
      const d = dist[idx] + 1;
      const t = (idx / 495) | 0;
      const t18 = t * 18, s18 = (idx - t * 495) * 18;
      for (let m = 0; m < 18; m++) {
        const nidx = (tm[(t18 + m) & 65535] + sm[(s18 + m) & 16383]) & 2097151;
        if (dist[nidx] === 255) { dist[nidx] = d; queue[tail++] = nidx; }
      }
    }
    pruneTwistSlice = dist;
  }
  {
    const size = 2048 * 495;
    const dist = new Uint8Array(2097152).fill(255);
    const queue = new Int32Array(size);
    let head = 0, tail = 0;
    dist[SLICE_SOLVED] = 0;
    queue[tail++] = SLICE_SOLVED;
    const fm = flipMove495;
    while (head < tail) {
      const idx = queue[head++];
      const d = dist[idx] + 1;
      const f = (idx / 495) | 0;
      const f18 = f * 18, s18 = (idx - f * 495) * 18;
      for (let m = 0; m < 18; m++) {
        const nidx = (fm[(f18 + m) & 65535] + sm[(s18 + m) & 16383]) & 2097151;
        if (dist[nidx] === 255) { dist[nidx] = d; queue[tail++] = nidx; }
      }
    }
    pruneFlipSlice = dist;
  }
  {
    const size = 2187 * 2048;
    const dist = new Uint8Array(8388608).fill(255);
    const queue = new Int32Array(size);
    let head = 0, tail = 0;
    dist[0] = 0;
    queue[tail++] = 0;
    const tm = twistMove2048, fm = flipMove;
    while (head < tail) {
      const idx = queue[head++];
      const d0 = dist[idx];
      if (d0 >= TF_CAP) continue;
      const d = d0 + 1;
      const t = idx >> 11;
      const t18 = t * 18, f18 = (idx & 2047) * 18;
      for (let m = 0; m < 18; m++) {
        const nidx = (tm[(t18 + m) & 65535] + fm[(f18 + m) & 65535]) & 8388607;
        if (dist[nidx] === 255) { dist[nidx] = d; queue[tail++] = nidx; }
      }
    }
    if (TF_CAP < 99) {
      const fill = TF_CAP + 1;
      for (let i = 0; i < size; i++) if (dist[i] === 255) dist[i] = fill;
    }
    pruneTwistFlip = dist;
  }
  {
    const size = 40320 * 24;
    const dist = new Uint8Array(1048576).fill(255);
    const queue = new Int32Array(size);
    let head = 0, tail = 0;
    dist[0] = 0;
    queue[tail++] = 0;
    const cm = cornerMove, spm = slicePermMove;
    while (head < tail) {
      const idx = queue[head++];
      const d = dist[idx] + 1;
      const c = (idx / 24) | 0;
      const c10 = c * 10, s10 = (idx - c * 24) * 10;
      for (let pm = 0; pm < 10; pm++) {
        const nidx = (cm[(c10 + pm) & 524287] * 24 + spm[(s10 + pm) & 255]) & 1048575;
        if (dist[nidx] === 255) { dist[nidx] = d; queue[tail++] = nidx; }
      }
    }
    pruneCornerSlice = dist;
  }
  {
    const size = 40320 * 24;
    const dist = new Uint8Array(1048576).fill(255);
    const queue = new Int32Array(size);
    let head = 0, tail = 0;
    dist[0] = 0;
    queue[tail++] = 0;
    const em = udEdgeMove, spm = slicePermMove;
    while (head < tail) {
      const idx = queue[head++];
      const d = dist[idx] + 1;
      const e = (idx / 24) | 0;
      const e10 = e * 10, s10 = (idx - e * 24) * 10;
      for (let pm = 0; pm < 10; pm++) {
        const nidx = (em[(e10 + pm) & 524287] * 24 + spm[(s10 + pm) & 255]) & 1048575;
        if (dist[nidx] === 255) { dist[nidx] = d; queue[tail++] = nidx; }
      }
    }
    pruneEdgeSlice = dist;
  }
}

function lbPhase1(twist, flip, slice) {
  let lb = pruneTwistSlice[(twist * 495 + slice) & 2097151];
  const a = pruneFlipSlice[(flip * 495 + slice) & 2097151];
  if (a > lb) lb = a;
  const b = pruneTwistFlip[(twist * 2048 + flip) & 8388607];
  if (b > lb) lb = b;
  return lb;
}
function lbPhase2(corner, udEdge, slicePerm) {
  const a = pruneCornerSlice[(corner * 24 + slicePerm) & 1048575];
  const b = pruneEdgeSlice[(udEdge * 24 + slicePerm) & 1048575];
  return a > b ? a : b;
}

// A pattern database for a lower bound on the *total* remaining length
// (phase 1 + phase 2), used to prune phase-1 enumeration: a branch whose
// depth plus this bound already exceeds the best total cannot lead to an
// improving leaf, however short its phase 2 might be. The table is a
// quotient of the (corner permutation, slice) projection: slice states
// are grouped by their slice-only distance, and a quotient edge exists
// whenever some slice in the bucket moves to the target bucket, so
// quotient distances never exceed true (corner, slice) distances and
// stay valid lower bounds. Measured against the full (corner, slice)
// database, the quotient prunes the same branches in practice (the
// total-bound prune only fires deep in the tree, where the two bounds
// agree) while its startup search is two orders of magnitude smaller
// and its reads stay cache-resident.
let HMAX = 0;
let sliceDistOnly, bucketDist, bucketCount = 0;
function buildPdbTables() {
  // Slice distance alone (to slice edges in the slice), then the
  // quotient search over (corner, slice-distance bucket).
  const sdist = new Uint8Array(512).fill(255);
  {
    const queue = new Int32Array(495);
    let head = 0, tail = 0;
    sdist[SLICE_SOLVED] = 0;
    queue[tail++] = SLICE_SOLVED;
    while (head < tail) {
      const s = queue[head++];
      const d = sdist[s] + 1;
      const s18 = s * 18;
      for (let m = 0; m < 18; m++) {
        const ns = sliceMove[(s18 + m) & 16383];
        if (sdist[ns] === 255) {
          sdist[ns] = d;
          queue[tail++] = ns;
          if (d + 1 > bucketCount) bucketCount = d + 1;
        }
      }
    }
  }
  sliceDistOnly = sdist;
  const NB = bucketCount;
  const trans = new Int32Array(NB * 18);
  for (let s = 0; s < 495; s++) {
    const b = sdist[s];
    const s18 = s * 18;
    for (let m = 0; m < 18; m++) trans[b * 18 + m] |= 1 << sdist[sliceMove[(s18 + m) & 16383]];
  }
  // Bucket states are stored at stride 8 (bucket < 8) in a
  // power-of-two table so search reads can mask the index.
  const dist = new Uint8Array(524288).fill(255);
  const queue = new Int32Array(40320 * 8);
  let head = 0, tail = 0;
  dist[0] = 0;
  queue[tail++] = 0;
  while (head < tail) {
    const idx = queue[head++];
    const d = dist[idx] + 1;
    const c = idx >> 3;
    const b = idx & 7;
    const c18 = c * 18, b18 = b * 18;
    for (let m = 0; m < 18; m++) {
      const c2 = cornerMove18[(c18 + m) & 1048575] * 8;
      let mask = trans[b18 + m];
      while (mask) {
        const b2 = 31 - Math.clz32(mask & -mask);
        mask &= mask - 1;
        const nidx = (c2 + b2) & 524287;
        if (dist[nidx] === 255) {
          dist[nidx] = d;
          queue[tail++] = nidx;
          if (d > HMAX) HMAX = d;
        }
      }
    }
  }
  bucketDist = dist;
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
  cacheMoves: new Map(), // phase-2 state -> optimal move array
  cacheLB: new Map(),    // phase-2 state -> proven lower bound
  best: 0,          // best total length so far (original cube)
  bestMoves: null,  // best solution for the original cube
  original: null,
};

// Phase-2 transposition table: open addressing over typed arrays, keyed
// by (corner * 40320 + udEdge, slicePerm). A generation stamp marks the
// entries of the current leaf search, so starting a search needs no
// clearing pass. The stored value is the largest remaining depth
// already proven insufficient for the state, plus one; zero (with a
// stale generation) means no entry.
const TT_SIZE = 1 << 21;
const TT_MASK = TT_SIZE - 1;
const ttKeyA = new Int32Array(TT_SIZE);
const ttKeyB = new Uint8Array(TT_SIZE);
const ttVal = new Uint8Array(TT_SIZE);
const ttGen = new Int32Array(TT_SIZE);
let ttCurGen = 0;
let ttCount = 0;
function ttGet(ka, kb) {
  let h = (Math.imul(ka, 2654435761) ^ (kb * 40503)) & TT_MASK;
  while (ttGen[h] === ttCurGen) {
    if (ttKeyA[h] === ka && ttKeyB[h] === kb) return ttVal[h] - 1;
    h = (h + 1) & TT_MASK;
  }
  return -1;
}
function ttSet(ka, kb, remaining) {
  if (ttCount > TT_SIZE * 0.75) return;
  let h = (Math.imul(ka, 2654435761) ^ (kb * 40503)) & TT_MASK;
  while (ttGen[h] === ttCurGen) {
    if (ttKeyA[h] === ka && ttKeyB[h] === kb) {
      if (remaining + 1 > ttVal[h]) ttVal[h] = remaining + 1;
      return;
    }
    h = (h + 1) & TT_MASK;
  }
  ttGen[h] = ttCurGen;
  ttKeyA[h] = ka;
  ttKeyB[h] = kb;
  ttVal[h] = remaining + 1;
  ttCount++;
}

// Per-depth candidate buffers and stack frames for the iterative
// phase-2 search (at most 10 phase-2 moves per node). One frame per
// depth is enough: the search is a single depth-first path.
const D2_MAXDEPTH = 24;
// Packed phase-2 child buffers: p1 = corner | udEdge<<16,
// p2 = slicePerm | pm<<5 | lb<<9.
const d2p1 = [], d2p2 = [], d2sort = [];
for (let d = 0; d < D2_MAXDEPTH; d++) {
  d2p1.push(new Int32Array(10)); d2p2.push(new Int32Array(10));
  d2sort.push(new Int32Array(10));
}
const f2n = new Int32Array(D2_MAXDEPTH);
const f2next = new Int32Array(D2_MAXDEPTH);
const f2keyA = new Int32Array(D2_MAXDEPTH);
const f2keyB = new Int32Array(D2_MAXDEPTH);
const f2rem = new Int32Array(D2_MAXDEPTH);
const d2path = new Int32Array(D2_MAXDEPTH);
const sortCnt = new Int32Array(32);
const sortPos = new Int32Array(32);

// Depth-limited phase-2 search. Returns the move array on success, or
// null. A transposition table remembers, per phase-2 state, the largest
// remaining depth already proven insufficient; reaching the same state
// with no more remaining depth than that cannot succeed and is cut.
// The table entry is written only when a node's candidates are
// exhausted without an abort, exactly as a recursive search would.
// Candidates are counting-sorted by their lower bound: generation
// order is move order, so the stable scatter keeps the (bound, move)
// order a comparison sort would produce.
function dfs2(corner, udEdge, slicePerm, lb, bound) {
  const cM = cornerMove, eM = udEdgeMove, sPM = slicePermMove;
  const pCS = pruneCornerSlice, pES = pruneEdgeSlice;
  let depth = -1;
  let pendDepth = 0;
  let pC = corner, pE = udEdge, pS = slicePerm, pLb = lb, pPrevFace = -1;
  let hasPend = true;
  while (hasPend || depth >= 0) {
    if (hasPend) {
      hasPend = false;
      const d = pendDepth;
      S.nodes++;
      if (S.nodes > S.budget) { S.aborted = true; return null; }
      if (S.nodes - S.leafStart > LEAF_BUDGET) { S.leafAborted = true; return null; }
      let expand = false;
      if (d + pLb <= bound) {
        if (pLb === 0) {
          const moves = new Array(d);
          for (let i = 0; i < d; i++) moves[i] = d2path[i];
          return moves;
        }
        if (d < bound) {
          const ka = pC * 40320 + pE;
          const remaining = bound - d;
          if (ttGet(ka, pS) < remaining) {
            const p1B = d2p1[d], p2B = d2p2[d];
            let n = 0;
            const c10 = pC * 10, e10 = pE * 10, s10 = pS * 10;
            const limit = bound - d - 1;
            const allowed = P2_ALLOWED[pPrevFace + 1];
            sortCnt.fill(0);
            let maxLb = 0;
            for (let ai = 0; ai < allowed.length; ai++) {
              const pm = allowed[ai];
              const nc = cM[(c10 + pm) & 524287];
              const ne = eM[(e10 + pm) & 524287];
              const ns = sPM[(s10 + pm) & 255];
              let nlb = pCS[(nc * 24 + ns) & 1048575];
              const b = pES[(ne * 24 + ns) & 1048575];
              if (b > nlb) nlb = b;
              if (nlb > limit) continue;
              p1B[n] = nc | (ne << 16);
              p2B[n] = ns | (pm << 5) | (nlb << 9);
              sortCnt[nlb]++;
              if (nlb > maxLb) maxLb = nlb;
              n++;
            }
            let acc = 0;
            for (let v = 0; v <= maxLb; v++) { sortPos[v] = acc; acc += sortCnt[v]; }
            const sortB = d2sort[d];
            for (let s = 0; s < n; s++) sortB[sortPos[(p2B[s] >>> 9) & 31]++] = s;
            f2n[d] = n;
            f2next[d] = 0;
            f2keyA[d] = ka;
            f2keyB[d] = pS;
            f2rem[d] = remaining;
            expand = true;
          }
        }
      }
      depth = expand ? d : d - 1;
    }
    while (depth >= 0 && f2next[depth] >= f2n[depth]) {
      ttSet(f2keyA[depth], f2keyB[depth], f2rem[depth]);
      depth--;
    }
    if (depth < 0) break;
    const k = d2sort[depth][f2next[depth]++];
    const q1 = d2p1[depth][k], q2 = d2p2[depth][k];
    const pmv = (q2 >>> 5) & 15;
    d2path[depth] = PHASE2_MOVES[pmv];
    pendDepth = depth + 1;
    pC = q1 & 65535; pE = (q1 >>> 16) & 65535; pS = q2 & 31; pLb = (q2 >>> 9) & 31;
    pPrevFace = P2_FACE[pmv];
    hasPend = true;
  }
  return null;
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
  const cachedMoves = S.cacheMoves.get(key);
  if (cachedMoves) return cachedMoves;
  let startBound = lbPhase2(corner, udEdge, slicePerm);
  const cachedLB = S.cacheLB.get(key);
  if (cachedLB !== undefined && cachedLB > startBound) startBound = cachedLB;
  if (startBound > limit) return null;
  S.leafStart = S.nodes;
  ttCurGen++;
  ttCount = 0;
  for (let bound = startBound; bound <= limit; bound++) {
    S.leafAborted = false;
    const moves = dfs2(corner, udEdge, slicePerm, startBound, bound);
    if (moves) {
      S.cacheMoves.set(key, moves);
      return moves;
    }
    if (S.aborted || S.leafAborted) {
      S.cacheLB.set(key, bound);
      return null;
    }
    S.cacheLB.set(key, bound + 1);
  }
  return null;
}

// Per-depth candidate buffers and stack frames for the iterative
// phase-1 search (at most 18 moves per node). The corner permutation
// travels as a single code through the search, and leaf coordinates
// are computed by replaying the phase-1 sequence at the leaf, where
// leaves are rare next to nodes (about one leaf per seventy nodes in
// measured runs, so replaying at the leaf beats tracking the cubie
// state at every node).
const D1_MAXDEPTH = 24;
// Packed child buffers: p1 = twist | flip<<12 | slice<<23,
// p2 = corner | move<<16 | lb<<21 | h<<25.
const d1p1 = [], d1p2 = [], d1sort = [];
for (let d = 0; d < D1_MAXDEPTH; d++) {
  d1p1.push(new Int32Array(18)); d1p2.push(new Int32Array(18));
  d1sort.push(new Int32Array(18));
}
const f1n = new Int32Array(D1_MAXDEPTH);
const f1next = new Int32Array(D1_MAXDEPTH);
const f1start = new Int32Array(D1_MAXDEPTH);
const f1resume = new Int32Array(D1_MAXDEPTH);
const d1stack = new Int32Array(D1_MAXDEPTH);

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
function dfs1(twist, flip, slice, lb, cornerCode, bound, onLeaf, resumePath, storedBestPlus) {
  const tM = twistMove, fM = flipMove, sM = sliceMove;
  const pTS = pruneTwistSlice, pFS = pruneFlipSlice, pTF = pruneTwistFlip;
  const t495 = twistMove495, f495 = flipMove495, t2048 = twistMove2048;
  const cM18 = cornerMove18;
  const resumeLen = resumePath !== null ? resumePath.length : 0;
  let depth = -1;
  let pendDepth = 0;
  let pTwist = twist, pFlip = flip, pSlice = slice, pLb = lb, pCorner = cornerCode;
  let pPrevFace = -1, pResume = resumePath !== null ? 1 : 0;
  let hasPend = true;
  while (hasPend || depth >= 0) {
    if (hasPend) {
      hasPend = false;
      const d = pendDepth;
      S.nodes++;
      if (S.nodes > S.budget) { S.aborted = true; S.pathDepth = d; return; }
      let expand = false;
      if (d + pLb <= bound) {
        if (pLb === 0) {
          onLeaf(d1stack, d, pCorner);
          if (S.aborted) { S.pathDepth = d; return; }
          // A phase-1 sequence may pass through G1 and leave it again:
          // the excursion can reach a G1 state whose phase 2 is shorter
          // than any first-entry leaf offers. Expand only moves that
          // leave G1; moves that stay in G1 would duplicate the leaf
          // just recorded plus a phase-2 prefix, which phase-2 search
          // already explores.
          if (d < bound) expand = true;
        } else if (d < bound) {
          expand = true;
        }
      }
      if (expand) {
        const p1B = d1p1[d], p2B = d1p2[d];
        let n = 0;
        const t18 = pTwist * 18, f18 = pFlip * 18, s18 = pSlice * 18, c18 = pCorner * 18;
        const inG1Now = pLb === 0;
        const onResumePath = pResume !== 0 && d < resumeLen;
        const bestPlus = onResumePath ? storedBestPlus : S.best + S.prunePlus;
        const usePdb = d + 1 + HMAX > bestPlus;
        const limit = bound - d - 1;
        const allowed = ALLOWED_MOVES[pPrevFace + 1];

        sortCnt.fill(0);
        let maxH = 0;
        // Bound checks run cheapest first and coordinates load only
        // when a check needs them: two thirds of candidate moves die
        // at the twist+slice check, which needs three loads.
        for (let ai = 0; ai < allowed.length; ai++) {
          const m = allowed[ai];
          const ns = sM[(s18 + m) & 16383];
          let nlb = pTS[(t495[(t18 + m) & 65535] + ns) & 2097151];
          if (nlb > limit) continue;
          const fb = pFS[(f495[(f18 + m) & 65535] + ns) & 2097151];
          if (fb > nlb) nlb = fb;
          if (nlb > limit) continue;
          const nf = fM[(f18 + m) & 65535];
          const tf = pTF[(t2048[(t18 + m) & 65535] + nf) & 8388607];
          if (tf > nlb) nlb = tf;
          if (nlb > limit) continue;
          const nt = tM[(t18 + m) & 65535];
          if (inG1Now && nt === 0 && nf === 0 && ns === SLICE_SOLVED) continue;
          const childCorner = cM18[(c18 + m) & 1048575];
          let h = nlb;
          if (usePdb) {
            const hc = bucketDist[(childCorner * 8 + sliceDistOnly[ns & 511]) & 524287];
            if (hc > h) h = hc;
            if (d + 1 + h > bestPlus) continue;
          }
          p1B[n] = nt | (nf << 12) | (ns << 23);
          p2B[n] = childCorner | (m << 16) | (nlb << 21) | (h << 25);
          sortCnt[h]++;
          if (h > maxH) maxH = h;
          n++;
        }
        let acc = 0;
        for (let v = 0; v <= maxH; v++) { sortPos[v] = acc; acc += sortCnt[v]; }
        const sortB = d1sort[d];
        for (let s = 0; s < n; s++) sortB[sortPos[(p2B[s] >>> 25) & 15]++] = s;
        const startIdx = onResumePath ? resumePath[d] : 0;
        f1n[d] = n;
        f1start[d] = startIdx;
        f1next[d] = startIdx;
        f1resume[d] = onResumePath ? 1 : 0;
        depth = d;
      } else {
        depth = d - 1;
      }
    }
    while (depth >= 0 && f1next[depth] >= f1n[depth]) depth--;
    if (depth < 0) break;
    const i = f1next[depth]++;
    const k = d1sort[depth][i];
    S.pathIdx[depth] = i;
    const p1 = d1p1[depth][k], p2 = d1p2[depth][k];
    const mv = (p2 >>> 16) & 31;
    d1stack[depth] = mv;
    pendDepth = depth + 1;
    pTwist = p1 & 4095; pFlip = (p1 >>> 12) & 2047; pSlice = (p1 >>> 23) & 511;
    pLb = (p2 >>> 21) & 15; pCorner = p2 & 65535; pPrevFace = (mv / 3) | 0;
    pResume = f1resume[depth] !== 0 && i === f1start[depth] ? 1 : 0;
    hasPend = true;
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
    dfs1(twist, flip, slice, lb1, cornerCode0, d1, (stack, depth, corner) => {
      if (result || depth !== d1) return;
      const moves = new Array(depth);
      for (let i = 0; i < depth; i++) moves[i] = stack[i];
      const epAfter = edgePermAfter(cube.ep, moves);
      const udEdge = udEdgePermOf(epAfter);
      const slicePerm = slicePermOf(epAfter);
      if (d1 + lbPhase2(corner, udEdge, slicePerm) > maxTotal) return;
      const phase2Moves = searchPhase2(corner, udEdge, slicePerm, maxTotal - d1);
      if (phase2Moves) {
        result = reduceMoves(moves.concat(phase2Moves));
        S.aborted = true; // unwind the traversal; the result is kept
      }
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
  { allowance: 2000000, prunePlus: 1, rounds: [['rot', 12, 500000, true]] },
  { allowance: 1000000, prunePlus: 1, rounds: [['rot', 12, 500000, true]] },
  { allowance: 11000000, prunePlus: 1, rounds: [['rot', 13, 11000000, false]] },
  { allowance: 11000000, prunePlus: 1, rounds: [['rot', 13, 11000000, false]] },
  { allowance: 10000000, prunePlus: 1, rounds: [['rot', 15, 8000000, false]] },
  { allowance: 8000000, prunePlus: 1, rounds: [['rot', 17, 6000000, false]] },
];
const TOTAL_POOL = 40000000; // improvement-search nodes shared by the whole set

function createSearch(cube) {
  const state = {
    cube,
    best: 31,
    bestMoves: null,
    cacheMoves: new Map(),
    cacheLB: new Map(),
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
    const epAfter = edgePermAfter(ori.cube.ep, moves);
    const udEdge = udEdgePermOf(epAfter);
    const slicePerm = slicePermOf(epAfter);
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
      lb1Of[oi], cornerPermOf(ori.cube.cp), bound, recordLeaf(ori, oi, leaves),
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
  S.cacheMoves = state.cacheMoves;
  S.cacheLB = state.cacheLB;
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
  S.cacheMoves = state.cacheMoves;
  S.cacheLB = state.cacheLB;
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
  // The bound-12 chunk stages spread stage-major, least-spent cube
  // first, so every cube's bound-12 traversals make progress. Then
  // the remaining pool deep-dives: the highest best total goes
  // first, and a cube already deep in its stages stays ahead of one
  // that has not started them, so its bound-13 traversal reaches the
  // deep improving leaves instead of every cube stopping at the
  // same shallow prefix. A stage whose traversals are exhausted
  // spends nothing and simply advances, so the loops never stall.
  for (let k = 1; k <= 1 && pool > 0; k++) {
    const pending = searches
      .map((s, i) => ({ s, i }))
      .filter(({ s }) => s.state && s.state.stage === k && s.state.best > 14)
      .sort((a, b) => (a.s.state.nodes - b.s.state.nodes) || (b.s.state.best - a.s.state.best) || (a.i - b.i));
    for (const { s } of pending) {
      if (pool <= 0) break;
      pool -= runStage(s.state, pool);
    }
  }
  for (;;) {
    const pending = searches
      .map((s, i) => ({ s, i }))
      .filter(({ s }) => s.state && s.state.stage < STAGES.length && s.state.best > 14)
      .sort((a, b) => (b.s.state.best - a.s.state.best) || (b.s.state.stage - a.s.state.stage) || (a.i - b.i));
    if (pending.length === 0 || pool <= 0) break;
    pool -= runStage(pending[0].s.state, pool);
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
