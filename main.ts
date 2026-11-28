// png-squeeze: lossless PNG re-compressor for 1280x720 RGBA screenshots.
// Written fresh in this session from the PNG (RFC 2083) and DEFLATE (RFC 1951) specs.
// Pipeline per image: decode the stored input PNG -> analyse (palette / grey /
// alpha-key reduction) -> screen colour forms and per-row filter choices with zlib
// -> re-encode the winner with our own optimal-parsing DEFLATE (lazy first pass for
// Huffman costs, then a forward dynamic-programming parse with a length-limited
// Huffman code, per 64 KiB block). All work budgets are fixed counts, never the
// wall clock, so two runs write byte-identical output.
import { readFileSync, writeFileSync, mkdirSync, readdirSync } from 'node:fs';
import { join } from 'node:path';
import { inflateSync, deflateSync, constants } from 'node:zlib';

const IN_DIR = process.env.MAKEFUN_INPUT_DIR ?? '/input';
const OUT_DIR = process.env.MAKEFUN_OUTPUT_DIR ?? '/output';

// ---------- checksums ----------
const CRC_TABLE = (() => {
  const t = new Int32Array(256);
  for (let n = 0; n < 256; n++) {
    let c = n;
    for (let k = 0; k < 8; k++) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
    t[n] = c;
  }
  return t;
})();
function crc32(buf, start = 0, end = buf.length) {
  let c = -1;
  for (let i = start; i < end; i++) c = CRC_TABLE[(c ^ buf[i]) & 0xff] ^ (c >>> 8);
  return (c ^ -1) >>> 0;
}
function adler32(buf) {
  let a = 1, b = 0;
  for (let i = 0; i < buf.length;) {
    const end = Math.min(buf.length, i + 5552);
    for (; i < end; i++) { a += buf[i]; b += a; }
    a %= 65521; b %= 65521;
  }
  return ((b << 16) | a) >>> 0;
}

// ---------- PNG decode (input is colour type 6, stored zlib, unfiltered rows) ----------
function decodeInputPng(bytes) {
  const sig = [137, 80, 78, 71, 13, 10, 26, 10];
  for (let i = 0; i < 8; i++) if (bytes[i] !== sig[i]) throw new Error('bad PNG signature');
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  let at = 8, width = 0, height = 0, ct = -1;
  const idat = [];
  while (at < bytes.length) {
    const len = view.getUint32(at);
    const type = String.fromCharCode(bytes[at + 4], bytes[at + 5], bytes[at + 6], bytes[at + 7]);
    const data = bytes.subarray(at + 8, at + 8 + len);
    if (type === 'IHDR') {
      width = view.getUint32(at + 8); height = view.getUint32(at + 12); ct = data[9];
      if (data[8] !== 8 || ct !== 6) throw new Error('unexpected input format');
    } else if (type === 'IDAT') idat.push(data);
    else if (type === 'IEND') break;
    at += 12 + len;
  }
  const raw = inflateSync(Buffer.concat(idat));
  const stride = width * 4;
  const rgba = new Uint8Array(width * height * 4);
  for (let y = 0; y < height; y++) {
    const ft = raw[y * (stride + 1)];
    const src = y * (stride + 1) + 1;
    const o = y * stride;
    if (ft === 0) rgba.set(raw.subarray(src, src + stride), o);
    else if (ft === 1) {
      for (let i = 0; i < stride; i++) rgba[o + i] = raw[src + i] + (i >= 4 ? rgba[o + i - 4] : 0);
    } else if (ft === 2) {
      for (let i = 0; i < stride; i++) rgba[o + i] = raw[src + i] + (y > 0 ? rgba[o - stride + i] : 0);
    } else if (ft === 3) {
      for (let i = 0; i < stride; i++) {
        const a = i >= 4 ? rgba[o + i - 4] : 0, b = y > 0 ? rgba[o - stride + i] : 0;
        rgba[o + i] = raw[src + i] + ((a + b) >> 1);
      }
    } else if (ft === 4) {
      for (let i = 0; i < stride; i++) {
        const a = i >= 4 ? rgba[o + i - 4] : 0, b = y > 0 ? rgba[o - stride + i] : 0;
        const c = y > 0 && i >= 4 ? rgba[o - stride + i - 4] : 0;
        rgba[o + i] = raw[src + i] + paeth(a, b, c);
      }
    } else throw new Error('bad filter byte in input');
  }
  return { width, height, rgba };
}
function paeth(a, b, c) {
  const p = a + b - c;
  const pa = Math.abs(p - a), pb = Math.abs(p - b), pc = Math.abs(p - c);
  if (pa <= pb && pa <= pc) return a;
  return pb <= pc ? b : c;
}

// ---------- PNG write (only IHDR, PLTE, tRNS, IDAT, IEND) ----------
function pngOf(chunks, width, height, ct) {
  const ihdr = new Uint8Array(13);
  const v = new DataView(ihdr.buffer);
  v.setUint32(0, width); v.setUint32(4, height);
  ihdr[8] = 8; ihdr[9] = ct;
  const all = [['IHDR', ihdr], ...chunks, ['IEND', new Uint8Array(0)]];
  let size = 8;
  for (const [, d] of all) size += 12 + d.length;
  const out = new Uint8Array(size);
  const ov = new DataView(out.buffer);
  out.set([137, 80, 78, 71, 13, 10, 26, 10], 0);
  let at = 8;
  for (const [type, data] of all) {
    ov.setUint32(at, data.length);
    for (let i = 0; i < 4; i++) out[at + 4 + i] = type.charCodeAt(i);
    out.set(data, at + 8);
    ov.setUint32(at + 8 + data.length, crc32(out, at + 4, at + 8 + data.length));
    at += 12 + data.length;
  }
  return out;
}

// ---------- PNG filters ----------
function filterRow(type, cur, prev, bpp, out) {
  const n = cur.length;
  if (type === 0) { out.set(cur); return; }
  if (type === 1) {
    for (let i = 0; i < n; i++) out[i] = cur[i] - (i >= bpp ? cur[i - bpp] : 0);
  } else if (type === 2) {
    for (let i = 0; i < n; i++) out[i] = cur[i] - (prev === null ? 0 : prev[i]);
  } else if (type === 3) {
    for (let i = 0; i < n; i++) {
      out[i] = cur[i] - (((i >= bpp ? cur[i - bpp] : 0) + (prev === null ? 0 : prev[i])) >> 1);
    }
  } else {
    for (let i = 0; i < n; i++) {
      const a = i >= bpp ? cur[i - bpp] : 0;
      const b = prev === null ? 0 : prev[i];
      const c = prev !== null && i >= bpp ? prev[i - bpp] : 0;
      out[i] = cur[i] - paeth(a, b, c);
    }
  }
}
function signedSum(row) {
  let s = 0;
  for (let i = 0; i < row.length; i++) { const v = row[i]; s += v < 128 ? v : 256 - v; }
  return s;
}
const PAIRS_SEEN = new Uint32Array(65536);
let pairsStamp = 0;
function pairsOf(row) {
  const stamp = ++pairsStamp;
  let n = 0;
  for (let i = 1; i < row.length; i++) {
    const pair = (row[i - 1] << 8) | row[i];
    if (PAIRS_SEEN[pair] !== stamp) { PAIRS_SEEN[pair] = stamp; n++; }
  }
  return n;
}

// ---------- image analysis and colour forms ----------
// Returns { opaque, grey, colours|null } where colours is [{word, rgba:[r,g,b,a], count}]
// when the image has at most 256 distinct RGBA values.
function analyse(rgba) {
  const n = rgba.length >>> 2;
  const u32 = rgba.byteOffset % 4 === 0
    ? new Uint32Array(rgba.buffer, rgba.byteOffset, n)
    : new Uint32Array(rgba.slice().buffer, 0, n);
  let opaque = true, grey = true, many = false;
  const counts = new Map();
  for (let i = 0, d = 0; i < n; i++, d += 4) {
    if (rgba[d + 3] !== 255) opaque = false;
    if (rgba[d] !== rgba[d + 1] || rgba[d] !== rgba[d + 2]) grey = false;
    if (!many) {
      const c = u32[i];
      const k = counts.get(c);
      if (k === undefined) {
        if (counts.size === 256) many = true;
        else counts.set(c, 1);
      } else counts.set(c, k + 1);
    }
  }
  let colours = null;
  if (!many) {
    colours = [...counts.keys()].map((c) => {
      const b = new Uint8Array(Uint32Array.of(c).buffer);
      return { word: c, rgba: [b[0], b[1], b[2], b[3]], count: counts.get(c) };
    });
  }
  return { opaque, grey, colours };
}

// The one fully-transparent RGB(A) value usable as a tRNS key: every non-opaque
// pixel is exactly that value at alpha 0, and no opaque pixel shares the value.
function transparentKey(rgba, grey) {
  let key = -1;
  for (let d = 0; d < rgba.length; d += 4) {
    const a = rgba[d + 3];
    if (a === 255) continue;
    if (a !== 0) return null;
    const v = grey ? rgba[d] : (rgba[d] << 16) | (rgba[d + 1] << 8) | rgba[d + 2];
    if (key === -1) key = v;
    else if (key !== v) return null;
  }
  if (key === -1) return null;
  for (let d = 0; d < rgba.length; d += 4) {
    if (rgba[d + 3] !== 255) continue;
    const v = grey ? rgba[d] : (rgba[d] << 16) | (rgba[d + 1] << 8) | rgba[d + 2];
    if (v === key) return null;
  }
  return key;
}

function samplesOf(rgba, ct) {
  const n = rgba.length >>> 2;
  if (ct === 6) return rgba;
  const ch = ct === 0 ? 1 : ct === 4 ? 2 : 3;
  const out = new Uint8Array(n * ch);
  for (let i = 0, d = 0, s = 0; i < n; i++, d += 4, s += ch) {
    if (ct === 0) out[s] = rgba[d];
    else if (ct === 4) { out[s] = rgba[d]; out[s + 1] = rgba[d + 3]; }
    else { out[s] = rgba[d]; out[s + 1] = rgba[d + 1]; out[s + 2] = rgba[d + 2]; }
  }
  return out;
}

// Palette form: transparent entries first (by alpha), then by count or luminance.
function paletteForm(rgba, colours, order) {
  const lum = (c) => 299 * c.rgba[0] + 587 * c.rgba[1] + 114 * c.rgba[2];
  const entries = [...colours].sort((x, y) => {
    const ta = x.rgba[3] === 255 ? 1 : 0, tb = y.rgba[3] === 255 ? 1 : 0;
    if (ta !== tb) return ta - tb;
    if (ta === 0 && x.rgba[3] !== y.rgba[3]) return x.rgba[3] - y.rgba[3];
    if (order === 'luminance') return lum(x) - lum(y) || x.word - y.word;
    return y.count - x.count || x.word - y.word;
  });
  const index = new Map(entries.map((c, i) => [c.word, i]));
  const plte = new Uint8Array(entries.length * 3);
  let transparent = 0;
  entries.forEach((c, i) => {
    plte[i * 3] = c.rgba[0]; plte[i * 3 + 1] = c.rgba[1]; plte[i * 3 + 2] = c.rgba[2];
    if (c.rgba[3] !== 255) transparent = i + 1;
  });
  const trns = transparent === 0 ? null
    : Uint8Array.from(entries.slice(0, transparent), (c) => c.rgba[3]);
  const n = rgba.length >>> 2;
  const u32 = rgba.byteOffset % 4 === 0
    ? new Uint32Array(rgba.buffer, rgba.byteOffset, n)
    : new Uint32Array(rgba.slice().buffer, 0, n);
  const indices = new Uint8Array(n);
  for (let i = 0; i < n; i++) indices[i] = index.get(u32[i]);
  return { colourType: 3, bpp: 1, samples: indices, plte, trns };
}

function formsOf(rgba) {
  const { opaque, grey, colours } = analyse(rgba);
  const forms = [];
  if (colours !== null) {
    forms.push(paletteForm(rgba, colours, 'count'));
    forms.push(paletteForm(rgba, colours, 'luminance'));
    if (!grey) return forms;
  }
  const key = opaque ? null : transparentKey(rgba, grey);
  let ct, trns = null;
  if (grey) {
    ct = opaque || key !== null ? 0 : 4;
    if (key !== null) trns = Uint8Array.of(0, key);
  } else {
    ct = opaque || key !== null ? 2 : 6;
    if (key !== null) trns = Uint8Array.of(0, key >>> 16, 0, (key >>> 8) & 0xff, 0, key & 0xff);
  }
  const bpp = { 0: 1, 2: 3, 4: 2, 6: 4 }[ct];
  forms.push({ colourType: ct, bpp, samples: samplesOf(rgba, ct), plte: null, trns });
  return forms;
}

// ---------- per-row filter choice ----------
// choice: fixed filter 0..4, 'minsum', 'pairs', or 'brute' (each row's five filters
// trial-compressed by zlib level 4 after the 32 KiB written before it; lowest wins).
function filtered(samples, width, height, bpp, choice) {
  const stride = width * bpp;
  const raw = new Uint8Array(height * (stride + 1));
  const trial = Array.from({ length: 5 }, () => new Uint8Array(stride));
  const trialBuf = Array.from({ length: 5 }, (_, t) => {
    const r = new Uint8Array(stride + 1); r[0] = t; return r;
  });
  for (let y = 0; y < height; y++) {
    const cur = samples.subarray(y * stride, (y + 1) * stride);
    const prev = y === 0 ? null : samples.subarray((y - 1) * stride, y * stride);
    const at = y * (stride + 1);
    if (typeof choice === 'number') {
      raw[at] = choice;
      filterRow(choice, cur, prev, bpp, raw.subarray(at + 1, at + 1 + stride));
      continue;
    }
    let type = 0, best = Infinity;
    const before = raw.subarray(Math.max(0, at - 32768), at);
    for (let t = 0; t < 5; t++) {
      filterRow(t, cur, prev, bpp, trial[t]);
      let cost;
      if (choice === 'minsum') cost = signedSum(trial[t]);
      else if (choice === 'pairs') cost = pairsOf(trial[t]);
      else {
        trialBuf[t].set(trial[t], 1);
        cost = deflateSync(trialBuf[t], before.length === 0
          ? { level: 4, memLevel: 9 }
          : { level: 4, memLevel: 9, dictionary: before }).length;
      }
      if (cost < best) { best = cost; type = t; }
    }
    raw[at] = type;
    raw.set(trial[type], at + 1);
  }
  return raw;
}

const chunkBytes = (form) =>
  (form.plte === null ? 0 : 12 + form.plte.length) + (form.trns === null ? 0 : 12 + form.trns.length);

// Screen every form / filter choice: rank all of them by zlib level 1, then
// re-check the top three at level 6 and keep the smallest winner. (Level 1
// alone misranks a few choices; level 6 on everything costs ~6 s a set.)
function screen(rgba, width, height) {
  const scored = [];
  for (const form of formsOf(rgba)) {
    const choices = form.colourType === 3
      ? [0, 'minsum', 'brute']
      : [0, 1, 2, 4, 'minsum', 'pairs', 'brute'];
    for (const choice of choices) {
      const data = filtered(form.samples, width, height, form.bpp, choice);
      const zlib = deflateSync(data, { level: 1, memLevel: 8 });
      scored.push({ form, data, bytes: zlib.length + chunkBytes(form) });
    }
  }
  scored.sort((a, b) => a.bytes - b.bytes);
  let best = null;
  for (const cand of scored.slice(0, 3)) {
    const zlib = deflateSync(cand.data, { level: 6, memLevel: 8 });
    const bytes = zlib.length + chunkBytes(cand.form);
    if (best === null || bytes < best.bytes) best = { form: cand.form, data: cand.data, bytes };
  }
  return best;
}

// ---------- DEFLATE (RFC 1951): optimal-parsing encoder ----------
// Length codes: base lengths and extra bits, per RFC 1951 section 3.2.5.
const LEN_BASE = [3, 4, 5, 6, 7, 8, 9, 10, 11, 13, 15, 17, 19, 23, 27, 31, 35, 43, 51, 59, 67, 83, 99, 115, 131, 163, 195, 227, 258];
const LEN_EXTRA = [0, 0, 0, 0, 0, 0, 0, 0, 1, 1, 1, 1, 2, 2, 2, 2, 3, 3, 3, 3, 4, 4, 4, 4, 5, 5, 5, 5, 0];
const DIST_BASE = [1, 2, 3, 4, 5, 7, 9, 13, 17, 25, 33, 49, 65, 97, 129, 193, 257, 385, 513, 769, 1025, 1537, 2049, 3073, 4097, 6145, 8193, 12289, 16385, 24577];
const DIST_EXTRA = [0, 0, 0, 0, 1, 1, 2, 2, 3, 3, 4, 4, 5, 5, 6, 6, 7, 7, 8, 8, 9, 9, 10, 10, 11, 11, 12, 12, 13, 13];
const LEN_SYM = new Int16Array(259);
const LEN_SYM_EXTRA = new Int16Array(259);
for (let s = 0; s < 29; s++) {
  for (let l = LEN_BASE[s]; l < (s === 28 ? 259 : LEN_BASE[s + 1]); l++) {
    LEN_SYM[l] = 257 + s; LEN_SYM_EXTRA[l] = LEN_EXTRA[s];
  }
}
const DIST_SYM = new Int16Array(32769);
for (let s = 0; s < 30; s++) {
  for (let d = DIST_BASE[s]; d < (s === 29 ? 32769 : DIST_BASE[s + 1]); d++) DIST_SYM[d] = s;
}
// Candidate match lengths the DP tries for a match of length L: every length-code
// boundary up to L, plus L itself (cost only changes at boundaries).
const LEN_SETS = [];
for (let L = 3; L <= 258; L++) {
  const set = [];
  for (const b of [3, 4, 5, 6, 7, 8, 9, 10, 11, 13, 15, 17, 19, 23, 27, 31, 35, 43, 51, 59, 67, 83, 99, 115, 131, 163, 195, 227, 258]) {
    if (b <= L) set.push(b);
  }
  if (set[set.length - 1] !== L) set.push(L);
  LEN_SETS[L] = set;
}

// Length-limited Huffman code lengths from frequencies (zlib gen_bitlen method:
// build a Huffman tree, clamp lengths over maxLen counting overflow, fix the
// counts, then reassign lengths by decreasing frequency). Returns Int32Array of
// lengths, or null if the counts cannot form a complete code (caller falls back).
function huffmanLengths(freq, maxLen) {
  const n = freq.length;
  const f = Array.from(freq);
  // A valid Huffman code needs at least two symbols; give an unused one freq 1.
  let used = 0, firstUnused = -1;
  for (let i = 0; i < n; i++) {
    if (f[i] > 0) used++;
    else if (firstUnused < 0) firstUnused = i;
  }
  if (used === 0) return null;
  if (used === 1 && firstUnused >= 0) f[firstUnused] = 1;
  // Heap Huffman tree (nodes 0..n-1 leaves, n..2n-2 internal).
  const m = 2 * n;
  const weight = new Float64Array(m);
  const depth = new Int32Array(m);
  const parent = new Int32Array(m).fill(-1);
  for (let i = 0; i < n; i++) weight[i] = f[i];
  const heap = [];
  const heapLess = (a, b) => weight[a] < weight[b] || (weight[a] === weight[b] && depth[a] <= depth[b]);
  const heapPush = (x) => {
    heap.push(x);
    let i = heap.length - 1;
    while (i > 0) {
      const p = (i - 1) >> 1;
      if (heapLess(heap[i], heap[p])) { const t = heap[i]; heap[i] = heap[p]; heap[p] = t; i = p; }
      else break;
    }
  };
  const heapPop = () => {
    const top = heap[0], last = heap.pop();
    if (heap.length > 0) {
      heap[0] = last;
      let i = 0;
      for (;;) {
        const l = 2 * i + 1, r = l + 1;
        let s = i;
        if (l < heap.length && heapLess(heap[l], heap[s])) s = l;
        if (r < heap.length && heapLess(heap[r], heap[s])) s = r;
        if (s === i) break;
        const t = heap[i]; heap[i] = heap[s]; heap[s] = t; i = s;
      }
    }
    return top;
  };
  for (let i = 0; i < n; i++) if (f[i] > 0) heapPush(i);
  let next = n;
  const maxCode = n - 1;
  while (heap.length > 1) {
    const a = heapPop(), b = heapPop();
    weight[next] = weight[a] + weight[b];
    depth[next] = Math.max(depth[a], depth[b]) + 1;
    parent[a] = next; parent[b] = next;
    heapPush(next);
    next++;
    if (next > maxCode + n) break;
  }
  const blCount = new Int32Array(maxLen + 2);
  let overflow = 0;
  const lens = new Int32Array(n);
  for (let i = 0; i < n; i++) {
    if (f[i] === 0) continue;
    let d = 0, x = i;
    while (parent[x] >= 0) { d++; x = parent[x]; }
    if (d === 0) d = 1;
    lens[i] = d;
    if (d > maxLen) { overflow++; blCount[maxLen]++; }
    else blCount[d]++;
  }
  if (overflow > 0) {
    do {
      let bits = maxLen - 1;
      while (blCount[bits] === 0) bits--;
      blCount[bits]--;
      blCount[bits + 1] += 2;
      blCount[maxLen]--;
      overflow -= 2;
    } while (overflow > 0);
    // Reassign lengths by decreasing frequency.
    const order = [];
    for (let i = 0; i < n; i++) if (f[i] > 0) order.push(i);
    order.sort((a, b) => f[b] - f[a] || a - b);
    let k = 0;
    for (let bits = 1; bits <= maxLen; bits++) {
      for (let j = 0; j < blCount[bits]; j++) lens[order[k++]] = bits;
    }
    if (k !== order.length) return null;
  }
  // Kraft check: a complete prefix code sums to exactly 2^maxLen in this scale.
  let kraft = 0;
  for (let i = 0; i < n; i++) if (lens[i] > 0) kraft += 1 << (maxLen - lens[i]);
  if (kraft !== 1 << maxLen) return null;
  return lens;
}

// Canonical codes from lengths: returns { codes, revCodes } (revCodes are the
// bit-reversed codes, ready for LSB-first bit output).
function canonicalCodes(lens) {
  const maxLen = Math.max(0, ...lens);
  const blCount = new Int32Array(maxLen + 1);
  for (const l of lens) if (l > 0) blCount[l]++;
  const nextCode = new Int32Array(maxLen + 2);
  let code = 0;
  for (let b = 1; b <= maxLen; b++) { code = (code + blCount[b - 1]) << 1; nextCode[b] = code; }
  const codes = new Int32Array(lens.length);
  const rev = new Int32Array(lens.length);
  for (let i = 0; i < lens.length; i++) {
    const l = lens[i];
    if (l === 0) continue;
    codes[i] = nextCode[l]++;
    let r = 0;
    for (let b = 0; b < l; b++) r = (r << 1) | ((codes[i] >> b) & 1);
    rev[i] = r;
  }
  return { codes, rev };
}

// Bit writer: LSB-first accumulation, bytes appended to `out`.
class BitWriter {
  constructor() { this.out = []; this.buf = 0; this.cnt = 0; }
  bits(v, n) {
    this.buf |= (v & ((1 << n) - 1)) << this.cnt;
    this.cnt += n;
    if (this.cnt >= 16) {
      this.out.push(this.buf & 255, (this.buf >> 8) & 255);
      this.buf >>>= 16; this.cnt -= 16;
    }
  }
  code(revCode, len) { this.bits(revCode, len); }
  align() {
    while (this.cnt > 0) {
      this.out.push(this.buf & 255);
      this.buf >>>= 8; this.cnt -= 8;
    }
  }
  bitLength() { return this.out.length * 8 + this.cnt; }
  bytes() {
    this.align();
    return Uint8Array.from(this.out);
  }
}

// Fixed Huffman tables (RFC 1951 section 3.2.6).
const FIXED_LIT_LEN = new Int32Array(288);
for (let i = 0; i < 288; i++) FIXED_LIT_LEN[i] = i < 144 ? 8 : i < 256 ? 9 : i < 280 ? 7 : 8;
const FIXED_DIST_LEN = new Int32Array(30).fill(5);
const FIXED_LIT = canonicalCodes(FIXED_LIT_LEN);
const FIXED_DIST = canonicalCodes(FIXED_DIST_LEN);

// Match length by direct compare, with a word fast path when the two positions
// share alignment mod 4 (w32 is a Uint32 view of the block's buffer). `from`
// bytes are already known to match, so extension starts there.
function extLenFrom(data, w32, a, b, from, maxLen) {
  const n = data.length;
  const max = Math.min(maxLen, n - a);
  let len = from;
  while (len < max && (a + len) % 4 !== 0) {
    if (data[a + len] !== data[b + len]) return len;
    len++;
  }
  if (((a - b) & 3) === 0) {
    while (len + 4 <= max) {
      if (w32[(a + len) >> 2] !== w32[(b + len) >> 2]) break;
      len += 4;
    }
  }
  while (len < max) {
    if (data[a + len] !== data[b + len]) return len;
    len++;
  }
  return len;
}
function extLen(data, w32, a, b, maxLen) {
  return extLenFrom(data, w32, a, b, 0, maxLen);
}

const HASH_BITS = 15, HASH_SIZE = 1 << HASH_BITS, HASH_MASK = HASH_SIZE - 1;
function hash3(data, i) {
  // Fibonacci hash: take the HIGH bits of the 32-bit product, so all three
  // bytes affect the result (the low bits of a product ignore the high bytes).
  const x = (data[i] << 16) ^ (data[i + 1] << 8) ^ data[i + 2];
  return (Math.imul(x, 2654435761) >>> 17) & HASH_MASK;
}

// Lazy parse (first pass) over the window [start, end) of `data`; positions
// before `start` are history: match sources only, never parse starts. Returns
// events as parallel arrays { sym, dist, len, dvals } where sym < 256 is a
// literal, otherwise a length symbol (257..285) with dist = distance symbol,
// len = match length and dvals = raw distance. Also returns literal/length and
// distance frequencies (incl. end-of-block).
function lazyParse(data, w32, start, end) {
  const head = new Int32Array(HASH_SIZE).fill(-1);
  const prev = new Int32Array(end).fill(-1);
  const freqLit = new Int32Array(288);
  const freqDist = new Int32Array(30);
  const syms = [], dists = [], lens = [], dvals = [];
  const findMatch = (i, maxDepth) => {
    if (i + 3 > end) return [0, 0];
    const h = hash3(data, i);
    let bestLen = 0, bestDist = 0, depth = 0;
    for (let p = head[h]; p >= 0 && depth < maxDepth; p = prev[p], depth++) {
      const d = i - p;
      if (d > 32768) break;
      if (data[p + 2] !== data[i + 2]) continue;
      const l = extLen(data, w32, i, p, 258);
      if (l >= 3 && l > bestLen) { bestLen = l; bestDist = d; if (l >= 32) break; }
    }
    return [bestLen, bestDist];
  };
  const insert = (i) => {
    if (i + 3 > end) return;
    const h = hash3(data, i);
    prev[i] = head[h]; head[h] = i;
  };
  for (let p = 0; p < start; p++) insert(p);
  let i = start;
  while (i < end) {
    const [ml, md] = findMatch(i, 8);
    if (ml >= 3) {
      const [nl] = findMatch(i + 1, 8);
      if (nl > ml) {
        freqLit[data[i]]++;
        syms.push(data[i]); dists.push(-1); lens.push(0); dvals.push(0);
        insert(i); i++;
        continue;
      }
      const s = LEN_SYM[ml];
      freqLit[s]++; freqDist[DIST_SYM[md]]++;
      syms.push(s); dists.push(DIST_SYM[md]); lens.push(ml); dvals.push(md);
      for (let k = 0; k < ml; k++) insert(i + k);
      i += ml;
    } else {
      freqLit[data[i]]++;
      syms.push(data[i]); dists.push(-1); lens.push(0); dvals.push(0);
      insert(i); i++;
    }
  }
  freqLit[256]++;
  return { syms, dists, lens, dvals, freqLit, freqDist };
}

// Forward dynamic-programming optimal parse using code lengths from the lazy
// pass as the cost model. Returns new event arrays + frequencies.
function dpParse(data, w32, start, end, litLens, distLens) {
  const n = end;
  const litCost = new Float64Array(286);
  for (let i = 0; i < 286; i++) litCost[i] = litLens[i] > 0 ? litLens[i] : 99;
  const lenCost = new Float64Array(259);
  for (let l = 3; l <= 258; l++) lenCost[l] = litCost[LEN_SYM[l]] + LEN_SYM_EXTRA[l];
  const distCost = new Float64Array(32769);
  for (let d = 1; d <= 32768; d++) {
    const s = DIST_SYM[d];
    distCost[d] = (distLens[s] > 0 ? distLens[s] : 99) + DIST_EXTRA[s];
  }
  const cost = new Float64Array(end + 1).fill(Infinity);
  cost[start] = 0;
  const prevPos = new Int32Array(end + 1);
  const chLen = new Int16Array(end + 1);
  const chDist = new Int32Array(end + 1);
  const head = new Int32Array(HASH_SIZE).fill(-1);
  const prev = new Int32Array(end).fill(-1);
  const cacheLen = new Int16Array(end);
  const cacheDist = new Int32Array(end);
  const cacheCap = new Uint8Array(end); // 1 when the cached length hit the 258 cap
  for (let p = 0; p < start; p++) {
    if (p + 3 > end) break;
    const h = hash3(data, p);
    prev[p] = head[h]; head[h] = p;
  }
  for (let i = start; i < end; i++) {
    const c = cost[i];
    if (c === Infinity) { /* still insert below for chain completeness */ }
    else {
      const lc = c + litCost[data[i]];
      if (lc < cost[i + 1]) { cost[i + 1] = lc; prevPos[i + 1] = i; chLen[i + 1] = 0; }
    }
    if (i + 3 <= end && c !== Infinity) {
      let cands;
      if (cacheLen[i] >= 64) {
        // A long cached match is trusted (re-extended if it hit the 258 cap
        // at its source); a short one is not, and the chain walk below runs.
        let ml = cacheLen[i];
        const md = cacheDist[i];
        if (cacheCap[i]) ml = extLenFrom(data, w32, i, i - md, ml, 258);
        cands = ml >= 3 ? [[ml, md]] : [];
      } else {
        const h = hash3(data, i);
        let bestLen = 0, bestDist = 0, bestShortLen = 0, bestShortDist = 0, depth = 0;
        for (let p = head[h]; p >= 0 && depth < DP_MAX_DEPTH; p = prev[p], depth++) {
          const d = i - p;
          if (d > 32768) break;
          if (data[p + 2] !== data[i + 2]) continue;
          const l = extLen(data, w32, i, p, 258);
          if (l >= 3) {
            if (l > bestLen) { bestLen = l; bestDist = d; }
            if (d <= 1024 && l > bestShortLen) { bestShortLen = l; bestShortDist = d; }
            if (l >= 258) break;
          }
        }
        cands = [];
        if (bestLen >= 3) cands.push([bestLen, bestDist]);
        if (bestShortLen >= 3 && bestShortDist !== bestDist) cands.push([bestShortLen, bestShortDist]);
        if (cacheLen[i] > 0 && !cands.some((cc) => cc[1] === cacheDist[i])) {
          cands.push([cacheLen[i], cacheDist[i]]);
        }
        if (bestLen >= 4) {
          const fill = Math.min(bestLen - 3, 32, end - 1 - i);
          for (let k = 1; k <= fill; k++) {
            if (cacheLen[i + k] === 0) {
              cacheLen[i + k] = bestLen - k;
              cacheDist[i + k] = bestDist;
              cacheCap[i + k] = bestLen === 258 ? 1 : 0;
            }
          }
        }
      }
      for (const [ml, md] of cands) {
        const dc = distCost[md];
        const set = LEN_SETS[ml];
        for (let s = 0; s < set.length; s++) {
          const L = set[s];
          const nc = c + lenCost[L] + dc;
          if (nc < cost[i + L]) { cost[i + L] = nc; prevPos[i + L] = i; chLen[i + L] = L; chDist[i + L] = md; }
        }
      }
    }
    if (i + 3 <= end) {
      const h = hash3(data, i);
      prev[i] = head[h]; head[h] = i;
    }
  }
  // Backtrack.
  const syms = [], dists = [], lens = [], dvals = [];
  const freqLit = new Int32Array(288);
  const freqDist = new Int32Array(30);
  let pos = end;
  const rev = [];
  while (pos > start) {
    rev.push(pos);
    pos = prevPos[pos];
  }
  rev.reverse();
  let from = start;
  for (const to of rev) {
    const L = chLen[to];
    if (L === 0) {
      freqLit[data[from]]++;
      syms.push(data[from]); dists.push(-1); lens.push(0); dvals.push(0);
    } else {
      const s = LEN_SYM[L];
      freqLit[s]++; freqDist[DIST_SYM[chDist[to]]]++;
      syms.push(s); dists.push(DIST_SYM[chDist[to]]); lens.push(L); dvals.push(chDist[to]);
    }
    from = to;
  }
  freqLit[256]++;
  return { syms, dists, lens, dvals, freqLit, freqDist };
}

// ---------- block encoding ----------
// RLE-encode the lit+dist code lengths into code-length symbols (0-18) with
// extra-bit values; returns { syms, extras }.
function rleLengths(lens) {
  const syms = [], extras = [];
  let i = 0;
  while (i < lens.length) {
    const v = lens[i];
    if (v === 0) {
      let run = 0;
      while (i + run < lens.length && lens[i + run] === 0) run++;
      i += run;
      while (run >= 11) { const take = Math.min(run, 138); syms.push(18); extras.push(take - 11); run -= take; }
      if (run >= 3) { syms.push(17); extras.push(run - 3); run = 0; }
      while (run > 0) { syms.push(0); extras.push(0); run--; }
    } else {
      syms.push(v); extras.push(0);
      i++;
      let run = 0;
      while (i + run < lens.length && lens[i + run] === v) run++;
      while (run >= 3) {
        const take = Math.min(run, 6);
        syms.push(16); extras.push(take - 3); run -= take; i += take;
      }
      // leftover repeats of v (< 3) fall through as literal length symbols.
      for (let k = 0; k < run; k++) { syms.push(v); extras.push(0); }
      i += run;
    }
  }
  return { syms, extras };
}

const CL_ORDER = [16, 17, 18, 0, 8, 7, 9, 6, 10, 5, 11, 4, 12, 3, 13, 2, 14, 1, 15];
const CL_EXTRA = [0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 2, 3, 7];

// Encode one 64 KiB (or smaller) block of filtered data into the bit writer.
// Chooses the smallest of dynamic Huffman, fixed Huffman, and stored.
// Dynamic-block header for literal/length lengths L and distance lengths D:
// returns { hlit, hdist, hclen, rle, clLens, headerBits }.
function dynHeader(L, D) {
  let lastLit = 256;
  for (let i = 287; i > 256; i--) if (L[i] > 0) { lastLit = i; break; }
  let lastDist = 0;
  for (let i = 29; i >= 0; i--) if (D[i] > 0) { lastDist = i; break; }
  const hlit = lastLit + 1, hdist = lastDist + 1;
  const allLens = new Int32Array(hlit + hdist);
  allLens.set(L.subarray(0, hlit), 0);
  allLens.set(D.subarray(0, hdist), hlit);
  const rle = rleLengths(allLens);
  const clFreq = new Int32Array(19);
  for (const s of rle.syms) clFreq[s]++;
  let clLens = huffmanLengths(clFreq, 7);
  if (clLens === null) {
    clLens = new Int32Array(19);
    for (const s of rle.syms) clLens[s] = 1;
    if (clLens[0] === 0) clLens[0] = 1;
  }
  let hclen = 4;
  for (let i = 18; i >= 4; i--) {
    if (clLens[CL_ORDER[i]] > 0) { hclen = i + 1; break; }
  }
  let headerBits = 3 + 5 + 5 + 4 + hclen * 3;
  for (let i = 0; i < rle.syms.length; i++) headerBits += clLens[rle.syms[i]] + CL_EXTRA[rle.syms[i]];
  return { hlit, hdist, hclen, rle, clLens, headerBits };
}

function dataBitsOf(events, L, D) {
  let bits = 0;
  for (let i = 0; i < events.syms.length; i++) {
    const s = events.syms[i];
    bits += L[s];
    if (events.dists[i] >= 0) {
      bits += D[events.dists[i]] + DIST_EXTRA[events.dists[i]] + LEN_SYM_EXTRA[events.lens[i]];
    }
  }
  return bits + L[256];
}

// Encode one block of filtered data into the bit writer. Chooses the smallest
// of dynamic Huffman, fixed Huffman, and stored. The match window spans the
// previous 32 KiB, so matches can reach across the block boundary; only
// [from, to) is parsed and emitted.
function encodeBlock(w, raw, from, to, isFinal) {
  const n = to - from;
  const winStart = Math.max(0, from - 32768);
  const win = raw.subarray(winStart, to);
  const w32 = new Uint32Array(win.buffer, win.byteOffset, win.byteLength >>> 2);
  const start = from - winStart, end = to - winStart;
  const data = raw.subarray(from, to);
  const lazy = lazyParse(win, w32, start, end);
  let litLens = huffmanLengths(lazy.freqLit, 15);
  let distLens = huffmanLengths(lazy.freqDist, 15);
  let events = lazy;
  if (litLens !== null && distLens !== null) {
    // Optimal-parsing iterations (zopfli-style): each re-parses with Huffman
    // costs from the previous parse's frequencies; the cheapest total wins.
    // Three iterations: gains flatten after that, and the budget is fixed.
    let bestTotal = Infinity;
    for (let it = 0; it < DP_ITERATIONS; it++) {
      const dp = dpParse(win, w32, start, end, litLens, distLens);
      const l = huffmanLengths(dp.freqLit, 15);
      const d = huffmanLengths(dp.freqDist, 15);
      if (l === null || d === null) break;
      const total = dynHeader(l, d).headerBits + dataBitsOf(dp, l, d);
      if (total < bestTotal) {
        bestTotal = total; events = dp; litLens = l; distLens = d;
      }
    }
  }
  // If Huffman construction failed anywhere, fall back to fixed Huffman.
  const useFixed = litLens === null || distLens === null;
  const L = useFixed ? FIXED_LIT_LEN : litLens;
  const D = useFixed ? FIXED_DIST_LEN : distLens;
  const litCodes = useFixed ? FIXED_LIT : canonicalCodes(L);
  const distCodes = useFixed ? FIXED_DIST : canonicalCodes(D);

  const dataBits = dataBitsOf(events, L, D);
  let fixedDataBits = 0;
  for (let i = 0; i < events.syms.length; i++) {
    const s = events.syms[i];
    fixedDataBits += FIXED_LIT_LEN[s];
    if (events.dists[i] >= 0) {
      fixedDataBits += 5 + DIST_EXTRA[events.dists[i]] + LEN_SYM_EXTRA[events.lens[i]];
    }
  }
  fixedDataBits += FIXED_LIT_LEN[256];

  let dynTotal = Infinity;
  let dyn = null;
  if (!useFixed) {
    dyn = dynHeader(L, D);
    dynTotal = dyn.headerBits + dataBits;
  }
  const fixedBits = 3 + fixedDataBits;

  // Stored total bits from the writer's current position.
  const curBits = w.bitLength();
  const storedBits = 3 + ((8 - ((curBits + 3) % 8)) % 8) + 32 + n * 8;

  if (storedBits <= dynTotal && storedBits <= fixedBits) {
    w.bits(isFinal ? 1 : 0, 1);
    w.bits(0, 2);
    w.align();
    w.out.push(n & 255, (n >> 8) & 255, (~n) & 255, ((~n) >> 8) & 255);
    for (let i = 0; i < n; i++) w.out.push(data[i]);
    return;
  }
  if (!useFixed && dynTotal <= fixedBits) {
    const { hlit, hdist, hclen, rle, clLens } = dyn;
    w.bits(isFinal ? 1 : 0, 1);
    w.bits(2, 2);
    w.bits(hlit - 257, 5);
    w.bits(hdist - 1, 5);
    w.bits(hclen - 4, 4);
    for (let i = 0; i < hclen; i++) w.bits(clLens[CL_ORDER[i]], 3);
    const clCodes = canonicalCodes(clLens);
    for (let i = 0; i < rle.syms.length; i++) {
      const s = rle.syms[i];
      w.code(clCodes.rev[s], clLens[s]);
      if (CL_EXTRA[s] > 0) w.bits(rle.extras[i], CL_EXTRA[s]);
    }
    writeEvents(w, events, litCodes, distCodes, L, D);
    return;
  }
  // Fixed Huffman write.
  w.bits(isFinal ? 1 : 0, 1);
  w.bits(1, 2);
  writeEvents(w, events, litCodes, distCodes, L, D);
}

function writeEvents(w, events, litCodes, distCodes, L, D) {
  // Distance values are recovered from the parse: lens[] holds the match length
  // and dists[] the distance symbol; the raw distance is stored in events.dvals.
  for (let i = 0; i < events.syms.length; i++) {
    const s = events.syms[i];
    w.code(litCodes.rev[s], L[s]);
    if (events.dists[i] >= 0) {
      const len = events.lens[i];
      w.bits(len - LEN_BASE[s - 257], LEN_SYM_EXTRA[len]);
      w.code(distCodes.rev[events.dists[i]], D[events.dists[i]]);
      w.bits(events.dvals[i] - DIST_BASE[events.dists[i]], DIST_EXTRA[events.dists[i]]);
    }
  }
  w.code(litCodes.rev[256], L[256]);
}

// Full zlib stream of the filtered data: 0x78 0x9C header, deflate blocks, Adler-32.
// DP effort for this image, set by myDeflate from the data size: big images
// (over 1.5 MB of filtered data) get 2 parsing iterations at chain depth 32,
// small ones 3 iterations at depth 64. Fixed per image, never the clock.
let DP_ITERATIONS = 3;
let DP_MAX_DEPTH = 64;

function myDeflate(raw) {
  if (raw.length > 1500000) { DP_ITERATIONS = 2; DP_MAX_DEPTH = 32; }
  else { DP_ITERATIONS = 3; DP_MAX_DEPTH = 64; }
  const w = new BitWriter();
  const BLOCK = 131072;
  const blocks = Math.max(1, Math.ceil(raw.length / BLOCK));
  for (let b = 0; b < blocks; b++) {
    const from = b * BLOCK;
    const to = Math.min(raw.length, from + BLOCK);
    encodeBlock(w, raw, from, to, b === blocks - 1);
  }
  const body = w.bytes();
  const out = new Uint8Array(2 + body.length + 4);
  out[0] = 0x78; out[1] = 0x9c;
  out.set(body, 2);
  new DataView(out.buffer).setUint32(2 + body.length, adler32(raw));
  return out;
}

// ---------- main ----------
function compressImage(rgba, width, height) {
  const { form, data } = screen(rgba, width, height);
  const idat = myDeflate(data);
  const chunks = [];
  if (form.plte !== null) chunks.push(['PLTE', form.plte]);
  if (form.trns !== null) chunks.push(['tRNS', form.trns]);
  chunks.push(['IDAT', idat]);
  return pngOf(chunks, width, height, form.colourType);
}

const ids = readdirSync(IN_DIR).sort().filter((id) => {
  try { readFileSync(join(IN_DIR, id, 'image.png')); return true; } catch { return false; }
});
for (const id of ids) {
  const bytes = readFileSync(join(IN_DIR, id, 'image.png'));
  const { width, height, rgba } = decodeInputPng(bytes);
  const png = compressImage(rgba, width, height);
  mkdirSync(join(OUT_DIR, id), { recursive: true });
  writeFileSync(join(OUT_DIR, id, 'image.png'), png);
}
