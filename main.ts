// png-squeeze: lossless PNG recompressor for make.fun's "Squeeze screenshots
// into the smallest PNG" bounty (png-squeeze-01-run-20261127).
//
// One run reads /input/<id>/image.png (1280x720 RGBA screenshots) and writes
// /output/<id>/image.png, losslessly, as small as it can. Strategy, per image:
//   1. Decode the PNG to RGBA (general decoder: colour types 0,2,3,4,6,
//      bit depth 8, all five filters, multi-chunk IDAT).
//   2. In one pass, count distinct colours (stopping at 257) and note whether
//      the image is grey (R=G=B everywhere) and whether every alpha is 255.
//   3. Pick the smallest faithful colour representation:
//        <=256 distinct colours -> palette (type 3) + tRNS when any alpha < 255
//        grey                    -> grey (type 0) or grey+alpha (type 4)
//        opaque                  -> RGB (type 2)
//        otherwise               -> RGBA (type 6)
//   4. Filter every row: try each of the five PNG filters fixed across the
//      whole image plus a per-row adaptive choice (minimum sum of absolute
//      values of the signed filtered bytes), rank the six candidates with a
//      fast zlib level 6 pass, and keep the winner.
//   5. Deflate the winner with zlib level 9 under a few settings and keep
//      the smallest complete PNG. The candidate set and the tie-break order
//      are fixed, so two runs write identical bytes.
// No network, no clock, no environment reads beyond MAKEFUN_INPUT_DIR /
// MAKEFUN_OUTPUT_DIR (the kit's local-run overrides, defaulting to /input
// and /output). Node built-ins only, nothing installed.

import { mkdirSync, readdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { deflateSync, inflateSync, constants as zlibConstants } from 'node:zlib';

// ---------------------------------------------------------------- CRC32
const CRC_TABLE: Uint32Array = (() => {
  const table = new Uint32Array(256);
  for (let n = 0; n < 256; n++) {
    let c = n;
    for (let k = 0; k < 8; k++) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
    table[n] = c >>> 0;
  }
  return table;
})();

function crc32(buf: Uint8Array): number {
  let c = 0xffffffff;
  for (let i = 0; i < buf.length; i++) c = CRC_TABLE[(c ^ buf[i]) & 0xff] ^ (c >>> 8);
  return (c ^ 0xffffffff) >>> 0;
}

function chunk(type: string, data: Uint8Array): Uint8Array {
  const out = new Uint8Array(12 + data.length);
  const view = new DataView(out.buffer);
  view.setUint32(0, data.length);
  for (let i = 0; i < 4; i++) out[4 + i] = type.charCodeAt(i);
  out.set(data, 8);
  const crcInput = new Uint8Array(4 + data.length);
  crcInput.set(out.subarray(4, 8 + data.length));
  view.setUint32(8 + data.length, crc32(crcInput));
  return out;
}

function concat(parts: Uint8Array[]): Uint8Array {
  let total = 0;
  for (const p of parts) total += p.length;
  const out = new Uint8Array(total);
  let off = 0;
  for (const p of parts) {
    out.set(p, off);
    off += p.length;
  }
  return out;
}

// ---------------------------------------------------------------- PNG decode
const PNG_SIGNATURE = [137, 80, 78, 71, 13, 10, 26, 10];

interface DecodedImage {
  width: number;
  height: number;
  rgba: Uint8Array; // width * height * 4
}

function paeth(a: number, b: number, c: number): number {
  const p = a + b - c;
  const pa = Math.abs(p - a);
  const pb = Math.abs(p - b);
  const pc = Math.abs(p - c);
  if (pa <= pb && pa <= pc) return a;
  if (pb <= pc) return b;
  return c;
}

// Bytes per pixel used by the PNG filters for a colour type at bit depth 8.
function filterBpp(colorType: number): number {
  if (colorType === 0) return 1;
  if (colorType === 2) return 3;
  if (colorType === 3) return 1;
  if (colorType === 4) return 2;
  return 4; // type 6
}

function channelsOf(colorType: number): number {
  if (colorType === 0) return 1;
  if (colorType === 2) return 3;
  if (colorType === 3) return 1;
  if (colorType === 4) return 2;
  return 4;
}

function decodePng(bytes: Uint8Array): DecodedImage {
  for (let i = 0; i < 8; i++) {
    if (bytes[i] !== PNG_SIGNATURE[i]) throw new Error('not a PNG');
  }
  let off = 8;
  let width = 0;
  let height = 0;
  let bitDepth = 0;
  let colorType = 0;
  let interlace = 0;
  let palette: Uint8Array | null = null;
  let trns: Uint8Array | null = null;
  const idatParts: Uint8Array[] = [];
  while (off + 8 <= bytes.length) {
    const view = new DataView(bytes.buffer, bytes.byteOffset + off, 8);
    const len = view.getUint32(0);
    const type = String.fromCharCode(
      bytes[off + 4],
      bytes[off + 5],
      bytes[off + 6],
      bytes[off + 7],
    );
    const data = bytes.subarray(off + 8, off + 8 + len);
    if (type === 'IHDR') {
      const v = new DataView(data.buffer, data.byteOffset, data.length);
      width = v.getUint32(0);
      height = v.getUint32(4);
      bitDepth = data[8];
      colorType = data[9];
      interlace = data[12];
    } else if (type === 'PLTE') {
      palette = data;
    } else if (type === 'tRNS') {
      trns = data;
    } else if (type === 'IDAT') {
      idatParts.push(data);
    } else if (type === 'IEND') {
      break;
    }
    off += 12 + len;
  }
  if (bitDepth !== 8) throw new Error('unsupported bit depth ' + bitDepth);
  if (interlace !== 0) throw new Error('interlaced PNG unsupported');
  if (colorType !== 0 && colorType !== 2 && colorType !== 3 && colorType !== 4 && colorType !== 6) {
    throw new Error('unsupported colour type ' + colorType);
  }
  const ch = channelsOf(colorType);
  const bpp = filterBpp(colorType);
  const stride = width * ch;
  const raw = inflateSync(concat(idatParts));
  if (raw.length !== height * (stride + 1)) throw new Error('unexpected inflated size');
  const rgba = new Uint8Array(width * height * 4);
  let prev = new Uint8Array(stride);
  for (let y = 0; y < height; y++) {
    const filter = raw[y * (stride + 1)];
    const row = raw.subarray(y * (stride + 1) + 1, (y + 1) * (stride + 1));
    const cur = new Uint8Array(stride);
    for (let x = 0; x < stride; x++) {
      const a = x >= bpp ? cur[x - bpp] : 0;
      const b = prev[x];
      const c = x >= bpp ? prev[x - bpp] : 0;
      let v = row[x];
      if (filter === 1) v = (v + a) & 0xff;
      else if (filter === 2) v = (v + b) & 0xff;
      else if (filter === 3) v = (v + ((a + b) >> 1)) & 0xff;
      else if (filter === 4) v = (v + paeth(a, b, c)) & 0xff;
      else if (filter !== 0) throw new Error('unknown filter ' + filter);
      cur[x] = v;
    }
    prev = cur;
    const outBase = y * width * 4;
    if (colorType === 6) {
      rgba.set(cur, outBase);
    } else if (colorType === 2) {
      for (let x = 0; x < width; x++) {
        rgba[outBase + x * 4] = cur[x * 3];
        rgba[outBase + x * 4 + 1] = cur[x * 3 + 1];
        rgba[outBase + x * 4 + 2] = cur[x * 3 + 2];
        rgba[outBase + x * 4 + 3] = 255;
      }
    } else if (colorType === 0) {
      for (let x = 0; x < width; x++) {
        const g = cur[x];
        rgba[outBase + x * 4] = g;
        rgba[outBase + x * 4 + 1] = g;
        rgba[outBase + x * 4 + 2] = g;
        rgba[outBase + x * 4 + 3] = 255;
      }
    } else if (colorType === 4) {
      for (let x = 0; x < width; x++) {
        const g = cur[x * 2];
        rgba[outBase + x * 4] = g;
        rgba[outBase + x * 4 + 1] = g;
        rgba[outBase + x * 4 + 2] = g;
        rgba[outBase + x * 4 + 3] = cur[x * 2 + 1];
      }
    } else {
      // Palette: expand through PLTE, alpha through tRNS (missing entry = 255).
      if (palette === null) throw new Error('palette PNG without PLTE');
      for (let x = 0; x < width; x++) {
        const idx = cur[x];
        rgba[outBase + x * 4] = palette[idx * 3];
        rgba[outBase + x * 4 + 1] = palette[idx * 3 + 1];
        rgba[outBase + x * 4 + 2] = palette[idx * 3 + 2];
        rgba[outBase + x * 4 + 3] = trns !== null && idx < trns.length ? trns[idx] : 255;
      }
    }
  }
  return { width, height, rgba };
}

// ---------------------------------------------------------------- Analysis
interface Analysis {
  distinct: number; // distinct RGBA colours, capped at 257
  isGrey: boolean;
  allOpaque: boolean;
  palette: Map<number, number> | null; // RGBA key -> index, when distinct <= 256
}

function analyze(img: DecodedImage): Analysis {
  const { rgba } = img;
  const n = rgba.length / 4;
  const map = new Map<number, number>();
  let isGrey = true;
  let allOpaque = true;
  for (let i = 0; i < n; i++) {
    const r = rgba[i * 4];
    const g = rgba[i * 4 + 1];
    const b = rgba[i * 4 + 2];
    const a = rgba[i * 4 + 3];
    if (r !== g || g !== b) isGrey = false;
    if (a !== 255) allOpaque = false;
    if (map.size <= 256) {
      const key = ((r * 256 + g) * 256 + b) * 256 + a;
      if (!map.has(key)) map.set(key, map.size);
    }
  }
  return {
    distinct: map.size,
    isGrey,
    allOpaque,
    palette: map.size <= 256 ? map : null,
  };
}

// ---------------------------------------------------------------- Filtering
function filterRow(
  out: Uint8Array,
  raw: Uint8Array,
  prev: Uint8Array,
  bpp: number,
  filter: number,
): void {
  const len = raw.length;
  if (filter === 0) {
    out.set(raw);
    return;
  }
  for (let x = 0; x < len; x++) {
    const a = x >= bpp ? raw[x - bpp] : 0;
    const b = prev[x];
    const c = x >= bpp ? prev[x - bpp] : 0;
    let pred = 0;
    if (filter === 1) pred = a;
    else if (filter === 2) pred = b;
    else if (filter === 3) pred = (a + b) >> 1;
    else pred = paeth(a, b, c);
    out[x] = (raw[x] - pred) & 0xff;
  }
}

function sumAbs(buf: Uint8Array): number {
  let s = 0;
  for (let i = 0; i < buf.length; i++) {
    const v = buf[i];
    s += v < 128 ? v : 256 - v;
  }
  return s;
}

// Filter the whole plane. mode -1 = per-row best by sum-of-absolute-values;
// mode 0..4 = that one filter on every row.
function filterPlane(
  plane: Uint8Array,
  width: number,
  height: number,
  bpp: number,
  mode: number,
): Uint8Array {
  const stride = width * bpp;
  const out = new Uint8Array(height * (stride + 1));
  const scratch: Uint8Array[] = [];
  for (let f = 0; f < 5; f++) scratch.push(new Uint8Array(stride));
  const prev = new Uint8Array(stride);
  for (let y = 0; y < height; y++) {
    const raw = plane.subarray(y * stride, (y + 1) * stride);
    const oBase = y * (stride + 1);
    if (mode >= 0) {
      out[oBase] = mode;
      filterRow(scratch[mode], raw, prev, bpp, mode);
      out.set(scratch[mode], oBase + 1);
    } else {
      let best = 0;
      let bestScore = Infinity;
      for (let f = 0; f < 5; f++) {
        filterRow(scratch[f], raw, prev, bpp, f);
        const s = sumAbs(scratch[f]);
        if (s < bestScore) {
          bestScore = s;
          best = f;
        }
      }
      out[oBase] = best;
      out.set(scratch[best], oBase + 1);
    }
    prev.set(raw);
  }
  return out;
}

// ---------------------------------------------------------------- Encode
interface PlaneSpec {
  colorType: number;
  bpp: number;
  plane: Uint8Array; // height * width * bpp, unfiltered
  paletteRgb: Uint8Array | null;
  trns: Uint8Array | null;
}

function buildPlane(img: DecodedImage, an: Analysis): PlaneSpec {
  const { width, height, rgba } = img;
  const n = width * height;
  // Grey first: a grey image's values are smooth, so its rows filter well;
  // palette indices of the same image are arbitrary and filter badly.
  if (an.isGrey) {
    if (an.allOpaque) {
      const plane = new Uint8Array(n);
      for (let i = 0; i < n; i++) plane[i] = rgba[i * 4];
      return { colorType: 0, bpp: 1, plane, paletteRgb: null, trns: null };
    }
    const plane = new Uint8Array(n * 2);
    for (let i = 0; i < n; i++) {
      plane[i * 2] = rgba[i * 4];
      plane[i * 2 + 1] = rgba[i * 4 + 3];
    }
    return { colorType: 4, bpp: 2, plane, paletteRgb: null, trns: null };
  }
  if (an.palette !== null) {
    const plane = new Uint8Array(n);
    const paletteRgb = new Uint8Array(an.palette.size * 3);
    const alphas: number[] = new Array(an.palette.size).fill(255);
    for (const [key, idx] of an.palette) {
      const a = key & 0xff;
      const b = (key >>> 8) & 0xff;
      const g = (key >>> 16) & 0xff;
      const r = (key >>> 24) & 0xff;
      paletteRgb[idx * 3] = r;
      paletteRgb[idx * 3 + 1] = g;
      paletteRgb[idx * 3 + 2] = b;
      alphas[idx] = a;
    }
    for (let i = 0; i < n; i++) {
      const key =
        ((rgba[i * 4] * 256 + rgba[i * 4 + 1]) * 256 + rgba[i * 4 + 2]) * 256 +
        rgba[i * 4 + 3];
      plane[i] = an.palette.get(key) as number;
    }
    let trns: Uint8Array | null = null;
    if (!an.allOpaque) {
      // tRNS may stop at the last entry whose alpha is not 255.
      let last = 0;
      for (let i = 0; i < alphas.length; i++) if (alphas[i] !== 255) last = i;
      trns = new Uint8Array(alphas.slice(0, last + 1));
    }
    return { colorType: 3, bpp: 1, plane, paletteRgb, trns };
  }
  if (an.allOpaque) {
    const plane = new Uint8Array(n * 3);
    for (let i = 0; i < n; i++) {
      plane[i * 3] = rgba[i * 4];
      plane[i * 3 + 1] = rgba[i * 4 + 1];
      plane[i * 3 + 2] = rgba[i * 4 + 2];
    }
    return { colorType: 2, bpp: 3, plane, paletteRgb: null, trns: null };
  }
  return { colorType: 6, bpp: 4, plane: rgba, paletteRgb: null, trns: null };
}

// One image -> smallest PNG we can make. Filter candidates: each of the five
// fixed filters, plus per-row adaptive by minimum sum-of-absolute-values.
// Candidates are ranked by a fast zlib level 6 pass (level 6 and level 9
// rank these candidates the same way in practice, and level 6 costs a
// fraction of the time); the best two go on to the level 9 stage, since two
// candidates can sit within a few hundred bytes of each other at level 6
// and swap places at level 9. The winner is then deflated at level 9 under
// three settings and the smallest complete PNG wins. The candidate set, the
// ranking and the tie-break order are all fixed, so two runs write
// identical bytes.
function squeeze(img: DecodedImage): Uint8Array {
  const an = analyze(img);
  const spec = buildPlane(img, an);
  const modes: number[] = [0, 1, 2, 3, 4, -1]; // -1 = adaptive
  const ranked: Array<{ filtered: Uint8Array; size: number }> = [];
  for (const mode of modes) {
    const filtered =
      mode === -1
        ? filterPlane(spec.plane, img.width, img.height, spec.bpp, -1)
        : filterPlane(spec.plane, img.width, img.height, spec.bpp, mode);
    const size = deflateSync(filtered, { level: 6, memLevel: 9 }).length;
    ranked.push({ filtered, size });
  }
  // Stable sort by size: equal sizes keep the fixed candidate order above.
  ranked.sort((a, b) => a.size - b.size);
  const zlibVariants: Array<{ level: number; memLevel: number; strategy?: number }> = [
    { level: 9, memLevel: 9 },
    { level: 9, memLevel: 9, strategy: zlibConstants.Z_FILTERED },
    { level: 9, memLevel: 8 },
  ];
  let best: Uint8Array | null = null;
  for (const cand of ranked.slice(0, 2)) {
    for (const opts of zlibVariants) {
      const png = encodePngWith(img, spec, cand.filtered, opts);
      if (best === null || png.length < best.length) best = png;
    }
  }
  return best as Uint8Array;
}

function encodePngWith(
  img: DecodedImage,
  spec: PlaneSpec,
  filtered: Uint8Array,
  opts: { level: number; memLevel: number; strategy?: number },
): Uint8Array {
  const ihdr = new Uint8Array(13);
  const v = new DataView(ihdr.buffer);
  v.setUint32(0, img.width);
  v.setUint32(4, img.height);
  ihdr[8] = 8;
  ihdr[9] = spec.colorType;
  ihdr[10] = 0;
  ihdr[11] = 0;
  ihdr[12] = 0;
  const parts: Uint8Array[] = [
    new Uint8Array([137, 80, 78, 71, 13, 10, 26, 10]),
    chunk('IHDR', ihdr),
  ];
  if (spec.paletteRgb !== null) parts.push(chunk('PLTE', spec.paletteRgb));
  if (spec.trns !== null) parts.push(chunk('tRNS', spec.trns));
  parts.push(chunk('IDAT', deflateSync(filtered, opts)));
  parts.push(chunk('IEND', new Uint8Array(0)));
  return concat(parts);
}

// ---------------------------------------------------------------- Main
const INPUT_DIR = process.env.MAKEFUN_INPUT_DIR ?? '/input';
const OUTPUT_DIR = process.env.MAKEFUN_OUTPUT_DIR ?? '/output';

for (const id of readdirSync(INPUT_DIR).sort()) {
  const img = decodePng(new Uint8Array(readFileSync(join(INPUT_DIR, id, 'image.png'))));
  const out = squeeze(img);
  mkdirSync(join(OUTPUT_DIR, id), { recursive: true });
  writeFileSync(join(OUTPUT_DIR, id, 'image.png'), out);
}
