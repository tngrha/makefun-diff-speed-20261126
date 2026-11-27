// A faster drop-in for makefun-diff 1.0.0 (make.fun's own line diff), written from the
// competition's spec (competition.yaml / the vendor header): the same lines, the same
// Myers greedy search with make.fun's deletion-preferred tie-break, and the same patch
// format, so the answer is byte-identical to makefun-diff 1.0.0 on every case.
//
// What makes it faster than the reference:
//  - lines are hashed to integer ids once per case (a Map<string, number>), so the
//    search compares small ints instead of re-comparing line strings;
//  - the search keeps its furthest points in one flat Int32Array (row d at [d*d,
//    (d+1)*(d+1))) instead of allocating a linked path object per step, and the edit
//    script is rebuilt by walking that table backwards, which reproduces the reference
//    path exactly (same candidates, same tie-break, same first-reaching path);
//  - the patch is built from the id arrays and the raw split parts, with no per-line
//    string built before it is emitted.
//
// The search below mirrors the reference step for step: for d = 0, 1, 2, ... and each
// diagonal k = x - y from -d to d in steps of 2, the furthest point on k is one old
// line past the (d-1)-point on k - 1 (a deletion) or one new line past the (d-1)-point
// on k + 1 (an insertion), whichever lies further into the old text, the deletion when
// both reach the same point; a move past either text's end is no candidate; from that
// point the path follows every run of lines equal in both as far as it goes; the first
// path to reach both ends is the script.

/** The kept lines a hunk shows before and after each change run. */
const CONTEXT = 3;

/** Run kinds. */
const KEEP = 0;
const DELETE = 1;
const INSERT = 2;

/**
 * The edit runs of a[aOff .. aOff+aLen) into b[bOff .. bOff+bLen), as a flat array
 * [kind, count, kind, count, ...] in order. This is the reference's editRuns, with
 * the same search and the same tie-break, but on integer line ids and with the path
 * rebuilt from the furthest-point table instead of from linked path objects.
 *
 * The id arrays carry one padding slot past their end holding a sentinel id that no
 * real line has (a different one for each text), so a snake's equality test alone
 * stops it at either text's end and needs no bounds checks.
 */
function diffRuns(a, aOff, aLen, b, bOff, bLen) {
  // The furthest points: row d lives at V[d*d .. (d+1)*(d+1)), slot k at V[d*d + k + d],
  // holding the old lines consumed (x) after the snake, or -1 for no path.
  let capD = 4096;
  let V = new Int32Array((capD + 1) * (capD + 1));

  const kStar = aLen - bLen;

  // d = 0: the path from the first lines, following the equal run as far as it goes.
  let x = 0;
  while (a[aOff + x] === b[bOff + x]) x++;
  V[0] = x;
  let dFinal = -1;
  if (x >= aLen && x >= bLen) dFinal = 0;

  for (let d = 1; dFinal < 0 && d <= aLen + bLen; d++) {
    if (d > capD) {
      let nCap = capD;
      while (nCap < d) nCap *= 2;
      const nV = new Int32Array((nCap + 1) * (nCap + 1));
      nV.set(V.subarray(0, (capD + 1) * (capD + 1)));
      V = nV;
      capD = nCap;
    }
    const v = V;
    const base = d * d;
    const prevBase = (d - 1) * (d - 1);
    // v index of the (d-1)-point on diagonal k + 1, for k = -d; it rises by 2 per k.
    let idxAdd = prevBase;
    // v index of the point on diagonal k in this row, for k = -d; it rises by 2 per k.
    let wIdx = base;
    for (let k = -d; k <= d; k += 2) {
      const xDel = k > -d ? v[idxAdd - 2] : -1;
      const xAdd = k < d ? v[idxAdd] : -1;
      const canRemove = xDel >= 0 && xDel < aLen;
      const canAdd = xAdd >= 0 && xAdd - k <= bLen;
      if (!canRemove && !canAdd) {
        v[wIdx] = -1;
      } else {
        // The candidate further into the old text; the deletion when both reach one point.
        const xPre = canRemove && (!canAdd || xDel >= xAdd - 1) ? xDel + 1 : xAdd;
        let xx = xPre;
        const bO = bOff - k;
        while (a[aOff + xx] === b[bO + xx]) xx++;
        v[wIdx] = xx;
        if (xx >= aLen && xx - k >= bLen) {
          dFinal = d;
          break;
        }
      }
      idxAdd += 2;
      wIdx += 2;
    }
  }
  if (dFinal < 0) throw new Error('makefun-diff: the search ended without reaching both ends');

  // Walk the table backwards from (dFinal, kStar), rebuilding the reference's path:
  // each step is one deletion or insertion, then the run of equal lines it was
  // followed by. Collected in reverse, then reversed with equal kinds merged.
  const v = V;
  const rev = [];
  let d = dFinal;
  let k = kStar;
  let xx = v[d * d + k + d];
  while (d > 0) {
    const prevBase = (d - 1) * (d - 1);
    const xDel = k > -d ? v[prevBase + k + d - 2] : -1;
    const xAdd = k < d ? v[prevBase + k + d] : -1;
    const canRemove = xDel >= 0 && xDel < aLen;
    const canAdd = xAdd >= 0 && xAdd - k <= bLen;
    if (!canRemove && !canAdd) throw new Error('makefun-diff: the backtrack lost its path');
    const del = canRemove && (!canAdd || xDel >= xAdd - 1);
    const xPre = del ? xDel + 1 : xAdd;
    const snake = xx - xPre;
    if (snake > 0) rev.push(KEEP, snake);
    rev.push(del ? DELETE : INSERT, 1);
    xx = del ? xDel : xAdd;
    k = del ? k - 1 : k + 1;
    d--;
  }
  if (xx > 0) rev.push(KEEP, xx);
  const runs = [];
  for (let i = rev.length - 2; i >= 0; i -= 2) {
    const kind = rev[i];
    const count = rev[i + 1];
    if (runs.length > 0 && runs[runs.length - 2] === kind) runs[runs.length - 1] += count;
    else runs.push(kind, count);
  }
  return runs;
}

/** A line as the patch writes it: its op, the line, a newline, and "%" on a line of its own when it had none. */
function written(op, parts, i, last) {
  return i < last ? op + parts[i] + '\n' : op + parts[i] + '\n%\n';
}

/** makefun-diff 1.0.0's answer for one case's input. */
export function run(input) {
  if (input === null || typeof input !== 'object' || typeof input.old !== 'string' || typeof input.new !== 'string') {
    throw new TypeError('makefun-diff: the input is { old, new }, two strings');
  }
  const aParts = input.old.split('\n');
  const bParts = input.new.split('\n');
  const aLast = aParts.length - 1;
  const bLast = bParts.length - 1;
  const aN = aLast + (aParts[aLast] !== '' ? 1 : 0);
  const bN = bLast + (bParts[bLast] !== '' ? 1 : 0);

  // Line ids: equal lines share an id. A last line with no "\n" gets a negative id,
  // so it never equals a line that has one. Each array carries one padding slot past
  // its end holding a sentinel id no real line has (a different one per text), which
  // is what lets a snake stop at either text's end on the equality test alone.
  const SENT_A = 0x3fffffff;
  const SENT_B = 0x3ffffffe;
  const map = new Map();
  const bare = new Map();
  let nextId = 0;
  let nextBare = 0;
  const a = new Int32Array(aN + 1);
  a[aN] = SENT_A;
  for (let i = 0; i < aN; i++) {
    const s = aParts[i];
    if (i < aLast) {
      let id = map.get(s);
      if (id === undefined) {
        id = nextId++;
        map.set(s, id);
      }
      a[i] = id;
    } else {
      let id = bare.get(s);
      if (id === undefined) {
        id = nextBare++;
        bare.set(s, id);
      }
      a[i] = -1 - id;
    }
  }
  const b = new Int32Array(bN + 1);
  b[bN] = SENT_B;
  for (let i = 0; i < bN; i++) {
    const s = bParts[i];
    if (i < bLast) {
      let id = map.get(s);
      if (id === undefined) {
        id = nextId++;
        map.set(s, id);
      }
      b[i] = id;
    } else {
      let id = bare.get(s);
      if (id === undefined) {
        id = nextBare++;
        bare.set(s, id);
      }
      b[i] = -1 - id;
    }
  }

  // The common prefix, then the common suffix of what is left.
  let prefix = 0;
  const minN = aN < bN ? aN : bN;
  while (prefix < minN && a[prefix] === b[prefix]) prefix++;
  let suffix = 0;
  while (suffix < aN - prefix && suffix < bN - prefix && a[aN - 1 - suffix] === b[bN - 1 - suffix]) suffix++;
  const aLen = aN - prefix - suffix;
  const bLen = bN - prefix - suffix;

  // Plant the sentinels at the ends of the trimmed windows, so a snake's equality
  // test alone stops it there (the windows end inside the arrays when a suffix
  // was trimmed, so the padding slots alone would not stop it).
  a[prefix + aLen] = SENT_A;
  b[prefix + bLen] = SENT_B;

  // The runs: the kept prefix, the middle's edit script, the kept suffix.
  const runs = [];
  if (prefix > 0) runs.push(KEEP, prefix);
  const mid = diffRuns(a, prefix, aLen, b, prefix, bLen);
  for (let i = 0; i < mid.length; i++) runs.push(mid[i]);
  if (suffix > 0) runs.push(KEEP, suffix);

  // The change runs: each a stretch of deletions and insertions between two kept lines, at old line o and new line p.
  const changes = [];
  let o = 0;
  let p = 0;
  let deleted = 0;
  let inserted = 0;
  for (let i = 0; i < runs.length; i += 2) {
    const kind = runs[i];
    const count = runs[i + 1];
    if (kind === KEEP) {
      o += count;
      p += count;
      continue;
    }
    let c = changes[changes.length - 1];
    if (c === undefined || c.o + c.dels !== o || c.p + c.ins !== p) {
      c = { o, p, dels: 0, ins: 0 };
      changes.push(c);
    }
    if (kind === DELETE) {
      c.dels += count;
      o += count;
      deleted += count;
    } else {
      c.ins += count;
      p += count;
      inserted += count;
    }
  }

  // The hunks: change runs at most 2 * CONTEXT kept lines apart share one.
  const hunks = [];
  for (const c of changes) {
    const h = hunks[hunks.length - 1];
    const prev = h !== undefined ? h[h.length - 1] : undefined;
    if (prev !== undefined && c.o - (prev.o + prev.dels) <= 2 * CONTEXT) h.push(c);
    else hunks.push([c]);
  }
  const out = [`makefun-diff/1 old=${aN} new=${bN} hunks=${hunks.length} deleted=${deleted} inserted=${inserted}\n`];
  for (const h of hunks) {
    const first = h[0];
    const last = h[h.length - 1];
    const oldStart = Math.max(0, first.o - CONTEXT);
    const newStart = first.p - (first.o - oldStart);
    const after = Math.min(CONTEXT, aN - (last.o + last.dels));
    const oldEnd = last.o + last.dels + after;
    const newEnd = last.p + last.ins + after;
    out.push(`@ ${oldStart + 1} ${oldEnd - oldStart} ${newStart + 1} ${newEnd - newStart}\n`);
    let at = oldStart;
    for (const c of h) {
      for (; at < c.o; at++) out.push(written('=', aParts, at, aLast));
      for (let i = 0; i < c.dels; i++) out.push(written('-', aParts, c.o + i, aLast));
      for (let i = 0; i < c.ins; i++) out.push(written('+', bParts, c.p + i, bLast));
      at = c.o + c.dels;
    }
    for (; at < oldEnd; at++) out.push(written('=', aParts, at, aLast));
  }
  return out.join('');
}
