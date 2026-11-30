// Rubik's Cube solver for make.fun rubiks-cube-solver-01.
// Original implementation written for this bounty: a Kociemba two-phase
// solver (phase 1: orient corners/edges + place UD-slice edges; phase 2:
// solve inside the <U,D,R2,L2,F2,B2> subgroup), with cubie coordinates,
// move tables and pruning tables built from scratch at startup, and an
// IDA* search in each phase. Deterministic: the search is budgeted by a
// node count, never by the wall clock; no randomness anywhere.
//
// Usage: node main.ts  (reads $MAKEFUN_INPUT_DIR or /input, writes
// $MAKEFUN_OUTPUT_DIR or /output, one solution.txt per instance id).
import { mkdirSync, readdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';

// ---------------------------------------------------------------- cube model
const FACES = 'URFDLB';
const OPP = [3, 4, 5, 0, 1, 2]; // opposite face of U,R,F,D,L,B

// The six quarter turns, as cubie permutations / orientation deltas.
// (Transcribed from the kit's generator/subject/cube.mjs move definitions:
//  cp/co for the 8 corners, ep/eo for the 12 edges, faces U R F D L B.)
const BASIC = [
  { cp: [3, 0, 1, 2, 4, 5, 6, 7], co: [0, 0, 0, 0, 0, 0, 0, 0], ep: [3, 0, 1, 2, 4, 5, 6, 7, 8, 9, 10, 11], eo: [0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0] },
  { cp: [4, 1, 2, 0, 7, 5, 6, 3], co: [2, 0, 0, 1, 1, 0, 0, 2], ep: [8, 1, 2, 3, 11, 5, 6, 7, 4, 9, 10, 0], eo: [0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0] },
  { cp: [1, 5, 2, 3, 0, 4, 6, 7], co: [1, 2, 0, 0, 2, 1, 0, 0], ep: [0, 9, 2, 3, 4, 8, 6, 7, 1, 5, 10, 11], eo: [0, 1, 0, 0, 0, 1, 0, 0, 1, 1, 0, 0] },
  { cp: [0, 1, 2, 3, 5, 6, 7, 4], co: [0, 0, 0, 0, 0, 0, 0, 0], ep: [0, 1, 2, 3, 5, 6, 7, 4, 8, 9, 10, 11], eo: [0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0] },
  { cp: [0, 2, 6, 3, 4, 1, 5, 7], co: [0, 1, 2, 0, 0, 2, 1, 0], ep: [0, 1, 10, 3, 4, 5, 9, 7, 8, 2, 6, 11], eo: [0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0] },
  { cp: [0, 1, 3, 7, 4, 5, 2, 6], co: [0, 0, 1, 2, 0, 0, 2, 1], ep: [0, 1, 2, 11, 4, 5, 6, 10, 8, 9, 3, 7], eo: [0, 0, 0, 1, 0, 0, 0, 1, 0, 0, 1, 1] },
];

// A move is face*3+power (power 0 = quarter, 1 = half, 2 = counter-quarter).
// MOVE[m] is the cubie transform of move m, built by composing quarter turns.
function composeMove(a, b) {
  // returns a*b : apply a, then b (same convention as cube.mjs's turn)
  const cp = new Array(8); const co = new Array(8);
  const ep = new Array(12); const eo = new Array(12);
  for (let t = 0; t < 8; t++) { const f = b.cp[t]; cp[t] = a.cp[f]; co[t] = (a.co[f] + b.co[t]) % 3; }
  for (let t = 0; t < 12; t++) { const f = b.ep[t]; ep[t] = a.ep[f]; eo[t] = (a.eo[f] + b.eo[t]) % 2; }
  return { cp, co, ep, eo };
}
const IDENT = { cp: [0, 1, 2, 3, 4, 5, 6, 7], co: [0, 0, 0, 0, 0, 0, 0, 0], ep: [0, 1, 2, 3, 4, 5, 6, 7, 8, 9, 10, 11], eo: [0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0] };
const MOVE = [];
for (let f = 0; f < 6; f++) {
  let cur = IDENT;
  for (let p = 0; p < 3; p++) { cur = composeMove(cur, BASIC[f]); MOVE.push(cur); }
}
const moveName = (m) => FACES[(m / 3) | 0] + ['', '2', "'"][m % 3];

// Facelet layout (Kociemba order U,R,F,D,L,B), from the kit's cube.mjs.
const fidx = (face, n) => 9 * FACES.indexOf(face) + n - 1;
const CORNER_FACELET = [
  [fidx('U', 9), fidx('R', 1), fidx('F', 3)], [fidx('U', 7), fidx('F', 1), fidx('L', 3)],
  [fidx('U', 1), fidx('L', 1), fidx('B', 3)], [fidx('U', 3), fidx('B', 1), fidx('R', 3)],
  [fidx('D', 3), fidx('F', 9), fidx('R', 7)], [fidx('D', 1), fidx('L', 9), fidx('F', 7)],
  [fidx('D', 7), fidx('B', 9), fidx('L', 7)], [fidx('D', 9), fidx('R', 9), fidx('B', 7)],
];
const EDGE_FACELET = [
  [fidx('U', 6), fidx('R', 2)], [fidx('U', 8), fidx('F', 2)], [fidx('U', 4), fidx('L', 2)], [fidx('U', 2), fidx('B', 2)],
  [fidx('D', 6), fidx('R', 8)], [fidx('D', 2), fidx('F', 8)], [fidx('D', 4), fidx('L', 8)], [fidx('D', 8), fidx('B', 8)],
  [fidx('F', 6), fidx('R', 4)], [fidx('F', 4), fidx('L', 6)], [fidx('B', 6), fidx('L', 4)], [fidx('B', 4), fidx('R', 6)],
];
const CORNER_COLOR = ['URF', 'UFL', 'ULB', 'UBR', 'DFR', 'DLF', 'DBL', 'DRB'];
const EDGE_COLOR = ['UR', 'UF', 'UL', 'UB', 'DR', 'DF', 'DL', 'DB', 'FR', 'FL', 'BL', 'BR'];

function fromFacelets(s) {
  if (typeof s !== 'string' || !/^[URFDLB]{54}$/.test(s)) return null;
  for (let i = 0; i < 6; i++) if (s[9 * i + 4] !== FACES[i]) return null;
  const cp = new Array(8); const co = new Array(8);
  const ep = new Array(12); const eo = new Array(12);
  const seenC = new Set(); const seenE = new Set();
  for (let i = 0; i < 8; i++) {
    let ori = 0;
    while (ori < 3 && s[CORNER_FACELET[i][ori]] !== 'U' && s[CORNER_FACELET[i][ori]] !== 'D') ori++;
    if (ori === 3) return null;
    const col1 = s[CORNER_FACELET[i][(ori + 1) % 3]];
    const col2 = s[CORNER_FACELET[i][(ori + 2) % 3]];
    const j = CORNER_COLOR.findIndex((cc) => cc[0] === s[CORNER_FACELET[i][ori]] && cc[1] === col1 && cc[2] === col2);
    if (j < 0 || seenC.has(j)) return null;
    seenC.add(j); cp[i] = j; co[i] = ori;
  }
  for (let i = 0; i < 12; i++) {
    const a = s[EDGE_FACELET[i][0]]; const b = s[EDGE_FACELET[i][1]];
    let j = EDGE_COLOR.findIndex((ec) => ec[0] === a && ec[1] === b);
    let o = 0;
    if (j < 0) { j = EDGE_COLOR.findIndex((ec) => ec[0] === b && ec[1] === a); o = 1; }
    if (j < 0 || seenE.has(j)) return null;
    seenE.add(j); ep[i] = j; eo[i] = o;
  }
  return { cp, co, ep, eo };
}
function applyMoves(cube, moves) {
  const cp = cube.cp.slice(); const co = cube.co.slice();
  const ep = cube.ep.slice(); const eo = cube.eo.slice();
  // Scratch arrays: the per-move intermediates reuse these instead of
  // allocating four fresh arrays per move.
  const ncp = new Array(8); const nco = new Array(8);
  const nep = new Array(12); const neo = new Array(12);
  for (const m of moves) {
    const M = MOVE[m];
    for (let t = 0; t < 8; t++) { const fr = M.cp[t]; ncp[t] = cp[fr]; nco[t] = (co[fr] + M.co[t]) % 3; }
    for (let t = 0; t < 12; t++) { const fr = M.ep[t]; nep[t] = ep[fr]; neo[t] = (eo[fr] + M.eo[t]) % 2; }
    for (let t = 0; t < 8; t++) { cp[t] = ncp[t]; co[t] = nco[t]; }
    for (let t = 0; t < 12; t++) { ep[t] = nep[t]; eo[t] = neo[t]; }
  }
  return { cp, co, ep, eo };
}
function isSolved(c) {
  for (let i = 0; i < 8; i++) if (c.cp[i] !== i || c.co[i] !== 0) return false;
  for (let i = 0; i < 12; i++) if (c.ep[i] !== i || c.eo[i] !== 0) return false;
  return true;
}

// ---------------------------------------------------------------- combinatorics
const FACT = [1, 1, 2, 6, 24, 120, 720, 5040, 40320];
const BINOM = [];
for (let n = 0; n <= 12; n++) {
  BINOM.push(new Array(13).fill(0));
  BINOM[n][0] = 1;
  for (let k = 1; k <= n; k++) BINOM[n][k] = BINOM[n - 1][k - 1] + BINOM[n - 1][k];
}
const Cnk = (n, k) => (k < 0 || k > n || n < 0 ? 0 : BINOM[n][k]);

// Corner orientation: 3^7 = 2187. co[7] is forced by the sum being 0 mod 3.
function twistOfCo(co) { let t = 0; for (let i = 6; i >= 0; i--) t = t * 3 + co[i]; return t; }
function twistToCo(t) {
  const co = new Array(8); let s = 0;
  for (let i = 0; i < 7; i++) { co[i] = t % 3; s += co[i]; t = (t / 3) | 0; }
  co[7] = (3 - (s % 3)) % 3;
  return co;
}
// Edge orientation: 2^11 = 2048. eo[11] is forced by even parity.
function flipOfEo(eo) { let f = 0; for (let i = 10; i >= 0; i--) f = f * 2 + eo[i]; return f; }
function flipToEo(f) {
  const eo = new Array(12); let s = 0;
  for (let i = 0; i < 11; i++) { eo[i] = f % 2; s += eo[i]; f = (f / 2) | 0; }
  eo[11] = s % 2;
  return eo;
}
// UD-slice edges (values 8..11): positions (choose 4 of 12 = 495) + permutation (24).
// Uses scratch arrays: sliceOfEp runs ~200k times while building tables.
const _slPos = new Array(4);
const _slVal = new Array(4);
function slicePosOfEp(ep) {
  let comb = 0; let k = 0;
  for (let i = 0; i < 12; i++) if (ep[i] >= 8) { comb += Cnk(i, k + 1); k++; }
  return comb;
}
function sliceOfEp(ep) {
  let n = 0;
  for (let i = 0; i < 12; i++) if (ep[i] >= 8) { _slPos[n] = i; _slVal[n] = ep[i] - 8; n++; }
  let comb = 0;
  for (let k = 0; k < 4; k++) comb += Cnk(_slPos[k], k + 1);
  let perm = 0;
  for (let k = 0; k < 4; k++) {
    let c = 0; for (let j = k + 1; j < 4; j++) if (_slVal[j] < _slVal[k]) c++;
    perm += c * FACT[3 - k];
  }
  return comb * 24 + perm;
}
function sliceToEp(coord) {
  const comb = (coord / 24) | 0; let perm = coord % 24;
  const pos = new Array(4); let rem = comb;
  for (let k = 3; k >= 0; k--) {
    let p = k;
    while (Cnk(p + 1, k + 1) <= rem) p++;
    pos[k] = p; rem -= Cnk(p, k + 1);
  }
  const avail = [0, 1, 2, 3]; const val = new Array(4);
  for (let k = 0; k < 4; k++) {
    const f = FACT[3 - k]; const d = (perm / f) | 0; perm %= f;
    val[k] = avail.splice(d, 1)[0];
  }
  const ep = new Array(12); let u = 0;
  for (let i = 0; i < 12; i++) ep[i] = -1;
  for (let k = 0; k < 4; k++) ep[pos[k]] = val[k] + 8;
  for (let i = 0; i < 12; i++) if (ep[i] < 0) ep[i] = u++;
  return ep;
}
// Corner permutation: 8! = 40320 (Lehmer code).
function permOf(arr) {
  let p = 0;
  for (let i = 0; i < arr.length; i++) {
    let c = 0; for (let j = i + 1; j < arr.length; j++) if (arr[j] < arr[i]) c++;
    p += c * FACT[arr.length - 1 - i];
  }
  return p;
}
function permToArr(p, n) {
  const avail = []; for (let i = 0; i < n; i++) avail.push(i);
  const out = new Array(n);
  for (let i = 0; i < n; i++) {
    const f = FACT[n - 1 - i]; const d = (p / f) | 0; p %= f;
    out[i] = avail.splice(d, 1)[0];
  }
  return out;
}

// ---------------------------------------------------------------- move tables
// twistMove/flipMove/sliceMove/slicePosMove: [coord * 18 + move]
// cpMove2/epMove2/spMove2: phase-2 moves only, [coord * 10 + moveIndex]
const P2_MOVES = [0, 1, 2, 9, 10, 11, 4, 13, 7, 16]; // U U2 U' D D2 D' R2 L2 F2 B2
let twistMove, flipMove, sliceMove, slicePosMove, cpMove2, epMove2, spMove2;
let sliceDist, flipSlicePos, twistSlicePos, twistFlip, cpSlice, epSlice;

function buildMoveTables() {
  // Scratch arrays reused across the ~1.1M table entries.
  const nc8 = new Array(8);
  const ne12 = new Array(12);
  twistMove = new Int32Array(2187 * 18);
  for (let t = 0; t < 2187; t++) {
    const co = twistToCo(t);
    for (let m = 0; m < 18; m++) {
      const M = MOVE[m];
      for (let i = 0; i < 8; i++) nc8[i] = (co[M.cp[i]] + M.co[i]) % 3;
      twistMove[t * 18 + m] = twistOfCo(nc8);
    }
  }
  flipMove = new Int32Array(2048 * 18);
  for (let f = 0; f < 2048; f++) {
    const eo = flipToEo(f);
    for (let m = 0; m < 18; m++) {
      const M = MOVE[m];
      for (let i = 0; i < 12; i++) ne12[i] = (eo[M.ep[i]] + M.eo[i]) % 2;
      flipMove[f * 18 + m] = flipOfEo(ne12);
    }
  }
  sliceMove = new Int32Array(11880 * 18);
  slicePosMove = new Int32Array(495 * 18);
  for (let s = 0; s < 11880; s++) {
    const ep = sliceToEp(s);
    for (let m = 0; m < 18; m++) {
      const M = MOVE[m];
      for (let i = 0; i < 12; i++) ne12[i] = ep[M.ep[i]];
      sliceMove[s * 18 + m] = sliceOfEp(ne12);
    }
  }
  for (let s = 0; s < 495; s++) {
    // representative: slice edges at the ranked positions, in order 8,9,10,11
    const pos = new Array(4); let rem = s;
    for (let k = 3; k >= 0; k--) {
      let p = k;
      while (Cnk(p + 1, k + 1) <= rem) p++;
      pos[k] = p; rem -= Cnk(p, k + 1);
    }
    const ep = new Array(12); let u = 0;
    for (let i = 0; i < 12; i++) ep[i] = -1;
    for (let k = 0; k < 4; k++) ep[pos[k]] = 8 + k;
    for (let i = 0; i < 12; i++) if (ep[i] < 0) ep[i] = u++;
    for (let m = 0; m < 18; m++) {
      const M = MOVE[m];
      for (let i = 0; i < 12; i++) ne12[i] = ep[M.ep[i]];
      slicePosMove[s * 18 + m] = slicePosOfEp(ne12);
    }
  }
  cpMove2 = new Int32Array(40320 * 10);
  for (let p = 0; p < 40320; p++) {
    const cp = permToArr(p, 8);
    for (let mi = 0; mi < 10; mi++) {
      const M = MOVE[P2_MOVES[mi]];
      for (let i = 0; i < 8; i++) nc8[i] = cp[M.cp[i]];
      cpMove2[p * 10 + mi] = permOf(nc8);
    }
  }
  epMove2 = new Int32Array(40320 * 10);
  for (let p = 0; p < 40320; p++) {
    const ud = permToArr(p, 8);
    const ep = ud.concat([8, 9, 10, 11]);
    for (let mi = 0; mi < 10; mi++) {
      const M = MOVE[P2_MOVES[mi]];
      for (let i = 0; i < 12; i++) ne12[i] = ep[M.ep[i]];
      epMove2[p * 10 + mi] = permOf(ne12.slice(0, 8));
    }
  }
  spMove2 = new Int32Array(24 * 10);
  for (let p = 0; p < 24; p++) {
    const sp = permToArr(p, 4);
    const ep = [0, 1, 2, 3, 4, 5, 6, 7].concat(sp.map((v) => v + 8));
    for (let mi = 0; mi < 10; mi++) {
      const M = MOVE[P2_MOVES[mi]];
      for (let i = 0; i < 12; i++) ne12[i] = ep[M.ep[i]];
      spMove2[p * 10 + mi] = permOf(ne12.slice(8).map((v) => v - 8));
    }
  }
}

// Breadth-first distances from the given start coordinate.
function bfs(n, table, nMoves, start) {
  const dist = new Int8Array(n).fill(-1);
  const q = new Int32Array(n);
  dist[start] = 0; q[0] = start;
  let head = 0; let tail = 1;
  while (head < tail) {
    const cur = q[head++]; const d = dist[cur] + 1;
    const base = cur * nMoves;
    for (let m = 0; m < nMoves; m++) {
      const nxt = table[base + m];
      if (dist[nxt] < 0) { dist[nxt] = d; q[tail++] = nxt; }
    }
  }
  return dist;
}
function bfsCombined(nA, nB, tableA, tableB, nMoves, start) {
  const n = nA * nB;
  const dist = new Int8Array(n).fill(-1);
  const q = new Int32Array(n);
  dist[start] = 0; q[0] = start;
  let head = 0; let tail = 1;
  while (head < tail) {
    const cur = q[head++]; const d = dist[cur] + 1;
    const a = (cur / nB) | 0; const b = cur % nB;
    const ba = a * nMoves; const bb = b * nMoves;
    for (let m = 0; m < nMoves; m++) {
      const nxt = tableA[ba + m] * nB + tableB[bb + m];
      if (dist[nxt] < 0) { dist[nxt] = d; q[tail++] = nxt; }
    }
  }
  return dist;
}
function buildPruningTables() {
  // Solved coordinates: twist 0, flip 0, corner/edge perms 0, slice perm 0,
  // but the solved UD-slice coordinate is 11856 (slice edges at positions
  // 8..11, in order) and the solved slice-position coordinate is 494.
  const solvedSlice = sliceOfEp([0, 1, 2, 3, 4, 5, 6, 7, 8, 9, 10, 11]);
  const solvedSlicePos = slicePosOfEp([0, 1, 2, 3, 4, 5, 6, 7, 8, 9, 10, 11]);
  sliceDist = bfs(11880, sliceMove, 18, solvedSlice);
  flipSlicePos = bfsCombined(2048, 495, flipMove, slicePosMove, 18, solvedSlicePos);
  twistSlicePos = bfsCombined(2187, 495, twistMove, slicePosMove, 18, solvedSlicePos);
  twistFlip = bfsCombined(2187, 2048, twistMove, flipMove, 18, 0);
  cpSlice = bfsCombined(40320, 24, cpMove2, spMove2, 10, 0);
  epSlice = bfsCombined(40320, 24, epMove2, spMove2, 10, 0);
}

// ---------------------------------------------------------------- search
// Global deterministic work budget (node expansions), shared by all cubes.
const TOTAL_NODES = 55000000;
const RESERVE_PER_CUBE = 300000;
let nodeCount = 0;
let nodeLimit = TOTAL_NODES;

const h1 = (tw, fl, sl, slp) => Math.max(flipSlicePos[fl * 495 + slp], twistSlicePos[tw * 495 + slp], twistFlip[tw * 2048 + fl], sliceDist[sl]);
const h2 = (cp, ep, sp) => Math.max(cpSlice[cp * 24 + sp], epSlice[ep * 24 + sp]);

const P1_PATH = new Int8Array(20);
// Face order used by the phase-1 DFS. The default order enumerates
// solutions in lexicographic order, which clusters them (same prefixes);
// a second pass with the reversed order samples a different region of
// the solution space, where a short phase 2 is often hiding.
let FACE_ORDER = [0, 1, 2, 3, 4, 5];
function dfsP1(tw, fl, sl, slp, depth, maxDepth, prevFace, out, cap) {
  if (out.length >= cap || nodeCount >= nodeLimit) return;
  const h = h1(tw, fl, sl, slp);
  if (h === 0) {
    if (depth === maxDepth) out.push(Array.from(P1_PATH.slice(0, depth)));
    return;
  }
  if (depth >= maxDepth || depth + h > maxDepth) return;
  for (let fi = 0; fi < 6; fi++) {
    const face = FACE_ORDER[fi];
    if (face === prevFace) continue;
    if (prevFace >= 0 && face === OPP[prevFace] && face < prevFace) continue;
    for (let pow = 0; pow < 3; pow++) {
      const m = face * 3 + pow;
      P1_PATH[depth] = m;
      nodeCount++;
      dfsP1(twistMove[tw * 18 + m], flipMove[fl * 18 + m], sliceMove[sl * 18 + m], slicePosMove[slp * 18 + m], depth + 1, maxDepth, face, out, cap);
      if (out.length >= cap || nodeCount >= nodeLimit) return;
    }
  }
}

const P2_PATH = new Int8Array(20);
let p2Found = null;
function dfsP2(cp, ep, sp, depth, maxDepth, prevFace) {
  if (p2Found !== null || nodeCount >= nodeLimit) return;
  const h = h2(cp, ep, sp);
  if (h === 0) {
    if (depth === maxDepth) p2Found = Array.from(P2_PATH.slice(0, depth));
    return;
  }
  if (depth >= maxDepth || depth + h > maxDepth) return;
  for (let mi = 0; mi < 10; mi++) {
    const m = P2_MOVES[mi];
    const face = (m / 3) | 0;
    if (face === prevFace) continue;
    if (prevFace >= 0 && face === OPP[prevFace] && face < prevFace) continue;
    P2_PATH[depth] = m;
    nodeCount++;
    dfsP2(cpMove2[cp * 10 + mi], epMove2[ep * 10 + mi], spMove2[sp * 10 + mi], depth + 1, maxDepth, face);
    if (p2Found !== null || nodeCount >= nodeLimit) return;
  }
}
function findPhase2(cp, ep, sp, limit) {
  const start = h2(cp, ep, sp);
  for (let d = start; d <= limit; d++) {
    p2Found = null;
    dfsP2(cp, ep, sp, 0, d, -1);
    if (p2Found !== null) return p2Found;
    if (nodeCount >= nodeLimit) return null;
  }
  return null;
}

function solveCube(cube) {
  const tw0 = twistOfCo(cube.co);
  const fl0 = flipOfEo(cube.eo);
  const sl0 = sliceOfEp(cube.ep);
  const slp0 = slicePosOfEp(cube.ep);
  const h10 = h1(tw0, fl0, sl0, slp0);
  let best = null;
  let bestLen = Infinity;

  // Enumerate up to `cap` phase-1 solutions at depth p1d, rank them by the
  // phase-2 heuristic, and run phase 2 on them. Pass 1 tests every
  // candidate at a cheap phase-2 limit (a short phase 2 is what makes a
  // short total, and failed short searches cost very little); pass 2 runs
  // the full limit on the most promising few. `enumFrac` caps the share of
  // the remaining node budget the enumeration may take, so the testing
  // always gets its share (an enumeration that eats the whole budget and
  // leaves its solutions untested is pure waste).
  const tryDepth = (p1d, cap, topT, enumFrac) => {
    const sols = [];
    // At depth 12, enumerate in two face orders for diversity (see
    // FACE_ORDER): the short phase-2 finishes are rare and clustered.
    const orders = p1d === 12 && enumFrac > 0
      ? [[0, 1, 2, 3, 4, 5], [5, 4, 3, 2, 1, 0], [2, 5, 0, 3, 1, 4]]
      : [[0, 1, 2, 3, 4, 5]];
    const perOrderCap = Math.ceil(cap / orders.length);
    if (enumFrac > 0) {
      const savedLimit = nodeLimit;
      nodeLimit = Math.min(nodeLimit, nodeCount + Math.floor((nodeLimit - nodeCount) * enumFrac));
      for (const order of orders) {
        FACE_ORDER = order;
        const part = [];
        dfsP1(tw0, fl0, sl0, slp0, 0, p1d, -1, part, perOrderCap);
        for (const s of part) sols.push(s);
        if (nodeCount >= nodeLimit) break;
      }
      FACE_ORDER = [0, 1, 2, 3, 4, 5];
      nodeLimit = savedLimit;
    } else {
      dfsP1(tw0, fl0, sl0, slp0, 0, p1d, -1, sols, cap);
    }
    const scored = [];
    const seen = new Set();
    for (const s of sols) {
      const key = s.join(',');
      if (seen.has(key)) continue;
      seen.add(key);
      if (nodeCount >= nodeLimit) break;
      const c2 = applyMoves(cube, s);
      const cp = permOf(c2.cp);
      const ep = permOf(c2.ep.slice(0, 8));
      const sp = permOf(c2.ep.slice(8).map((v) => v - 8));
      scored.push({ s, cp, ep, sp, h2v: h2(cp, ep, sp) });
    }
    scored.sort((a, b) => a.h2v - b.h2v);
    const runP2 = (cand, limit) => {
      if (limit < cand.h2v) return;
      if (bestLen !== Infinity && p1d + cand.h2v >= bestLen) return;
      const p2 = findPhase2(cand.cp, cand.ep, cand.sp, limit);
      if (p2 !== null) {
        const total = cand.s.concat(p2);
        if (total.length < bestLen) { best = total; bestLen = total.length; }
      }
    };
    const cheapLimit = Math.min(bestLen === Infinity ? 10 : bestLen - 1 - p1d, 10);
    for (const cand of scored) {
      if (nodeCount >= nodeLimit) break;
      runP2(cand, cheapLimit);
    }
    for (const cand of scored.slice(0, topT)) {
      if (nodeCount >= nodeLimit) break;
      const limit = bestLen === Infinity ? 16 : bestLen - 1 - p1d;
      runP2(cand, limit);
    }
    console.error(`  ${curId} p1d=${p1d} cap=${cap} sols=${sols.length} best=${bestLen} nodes=${nodeCount}`);
  };

  // Stage A: secure a solution fast (a few phase-1 solutions per depth,
  // shallowest depth first, generous phase-2 limit).
  for (let p1d = h10; p1d <= 13; p1d++) {
    if (nodeCount >= nodeLimit) break;
    tryDepth(p1d, 4, 4, 0);
    if (best !== null) break;
  }
  // Stage B: improve. Deep phase-1 finishes usually admit the shortest
  // phase 2, so try the most promising depths first, with many candidates.
  // Hard cubes (still >= 23) get a much larger depth-12 enumeration: a
  // short phase 2 is rare, and finding it is mostly a numbers game.
  if (best !== null) {
    const cap12 = bestLen >= 23 ? 300 : 150;
    const depths = [[12, cap12, 0.85], [11, 64, 0.6], [13, 32, 0.6], [10, 32, 0.6]];
    for (const [p1d, cap, enumFrac] of depths) {
      if (nodeCount >= nodeLimit) break;
      if (p1d < h10 || p1d >= bestLen) continue;
      // Depths 13 and 10 almost never improve a cube that is already at
      // 21 or better; skip them there to save nodes for harder cubes.
      if ((p1d === 13 || p1d === 10) && bestLen <= 21) continue;
      // Phase-2 searches with a large limit are pricey; try fewer of them.
      const limit = bestLen - 1 - p1d;
      tryDepth(p1d, cap, limit >= 12 ? 4 : 10, enumFrac);
      if (bestLen <= 20) break;
    }
  }
  if (best === null) {
    // Last resort (should not happen): deeper phase 1, still node-budgeted.
    for (let p1d = 14; p1d <= 15 && best === null; p1d++) tryDepth(p1d, 1, 1, 0);
  }
  return best;
}

// Cheap, verified shortening: merge adjacent same-face turns, then try
// deleting single moves. Only keeps a change if the cube still solves.
function shorten(moves, cube) {
  let cur = moves.slice();
  let changed = true;
  while (changed) {
    changed = false;
    for (let i = 0; i + 1 < cur.length; i++) {
      const f0 = (cur[i] / 3) | 0; const f1 = (cur[i + 1] / 3) | 0;
      if (f0 !== f1) continue;
      const units = ((cur[i] % 3) + 1 + ((cur[i + 1] % 3) + 1)) % 4;
      if (units === 0) cur.splice(i, 2);
      else cur.splice(i, 2, f0 * 3 + (units === 1 ? 0 : units === 2 ? 1 : 2));
      changed = true;
      break;
    }
  }
  for (let i = 0; i < cur.length; i++) {
    const trial = cur.slice(0, i).concat(cur.slice(i + 1));
    if (isSolved(applyMoves(cube, trial))) { cur = trial; i--; }
  }
  return cur;
}

// ---------------------------------------------------------------- main
const I = process.env.MAKEFUN_INPUT_DIR ?? '/input';
const O = process.env.MAKEFUN_OUTPUT_DIR ?? '/output';
let curId = '';

buildMoveTables();
buildPruningTables();
console.error(`tables built, nodes so far ${nodeCount}`);

const ids = readdirSync(I).sort();
for (let idx = 0; idx < ids.length; idx++) {
  const id = ids[idx];
  const facelets = readFileSync(join(I, id, 'cube.txt'), 'utf8').trim();
  const cube = fromFacelets(facelets);
  let moves = [];
  if (cube !== null) {
    curId = id;
    const cubesLeft = ids.length - idx;
    const remaining = TOTAL_NODES - nodeCount;
    const reserve = (cubesLeft - 1) * RESERVE_PER_CUBE;
    // Equal share of what is left (unused budget rolls over to later cubes),
    // but never starve this cube's stage A below the reserve.
    let myBudget = Math.floor(remaining / cubesLeft);
    myBudget = Math.min(myBudget, remaining - reserve);
    myBudget = Math.max(myBudget, Math.min(remaining - reserve, RESERVE_PER_CUBE));
    nodeLimit = nodeCount + Math.max(myBudget, 1);
    const before = nodeCount;
    const sol = solveCube(cube);
    if (sol !== null) {
      moves = shorten(sol, cube);
      if (!isSolved(applyMoves(cube, moves))) {
        console.error(`${id}: SHORTEN FAILED, using unshortened`);
        moves = sol;
      }
    }
    console.error(`${id}: len=${moves.length} nodes=${nodeCount - before} totalNodes=${nodeCount}`);
  } else {
    console.error(`${id}: invalid cube, writing empty solution`);
  }
  mkdirSync(join(O, id), { recursive: true });
  writeFileSync(join(O, id, 'solution.txt'), moves.map(moveName).join(' ') + '\n');
}
console.error(`done, total nodes ${nodeCount}`);
