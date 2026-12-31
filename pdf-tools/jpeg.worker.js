// 背景壓縮 CMYK 與灰階圖片：色彩保持原本的 CMYK 或灰階，不轉成 RGB，顏色才不會跑掉
import { JpegImage, setVerbosityLevel, VerbosityLevel } from "./pdf.image_decoders.min.mjs";
setVerbosityLevel?.(VerbosityLevel.ERRORS);

// JPEG 標準附錄 K 的量化表
const LUMA = [16, 11, 10, 16, 24, 40, 51, 61, 12, 12, 14, 19, 26, 58, 60, 55, 14, 13, 16, 24, 40, 57, 69, 56, 14, 17, 22, 29, 51, 87, 80, 62, 18, 22, 37, 56, 68, 109, 103, 77, 24, 35, 55, 64, 81, 104, 113, 92, 49, 64, 78, 87, 103, 121, 120, 101, 72, 92, 95, 98, 112, 100, 103, 99],
  CHROMA = [17, 18, 24, 47, 99, 99, 99, 99, 18, 21, 26, 66, 99, 99, 99, 99, 24, 26, 56, 99, 99, 99, 99, 99, 47, 66, 99, 99, 99, 99, 99, 99, ...Array(32).fill(99)],
  ZIG = [0, 1, 8, 16, 9, 2, 3, 10, 17, 24, 32, 25, 18, 11, 4, 5, 12, 19, 26, 33, 40, 48, 41, 34, 27, 20, 13, 6, 7, 14, 21, 28, 35, 42, 49, 56, 57, 50, 43, 36, 29, 22, 15, 23, 30, 37, 44, 51, 58, 59, 52, 45, 38, 31, 39, 46, 53, 60, 61, 54, 47, 55, 62, 63],
  COS = Array.from({ length: 64 }, (_, i) => Math.cos((((i & 7) * 2 + 1) * (i >> 3) * Math.PI) / 16) * (i >> 3 ? 0.5 : Math.SQRT1_2 / 2));
const quant = (t, q) => {
  const s = q < 50 ? 5000 / q : 200 - 2 * q;
  return t.map((v) => Math.min(255, Math.max(1, Math.floor((v * s + 50) / 100))));
};
// 面積平均縮小
function shrink(a, w, h, n, tw, th) {
  if (w === tw && h === th) return a;
  const mid = new Float32Array(tw * h * n),
    out = new Uint8ClampedArray(tw * th * n);
  // 每個輸出點用到哪些來源點、各佔多少，先算好再逐列處理
  const at = [],
    part = [];
  for (let x = 0; x < tw; x++) {
    const from = (x * w) / tw,
      to = ((x + 1) * w) / tw;
    for (let i = Math.floor(from); i < Math.min(w, Math.ceil(to)); i++) {
      at.push(i * n, x * n);
      part.push((Math.min(i + 1, to) - Math.max(i, from)) / (to - from));
    }
  }
  const pos = Int32Array.from(at),
    share = Float32Array.from(part);
  for (let y = 0; y < h; y++) {
    const s = y * w * n,
      t = y * tw * n;
    for (let j = 0; j < share.length; j++) {
      const k = share[j],
        i = s + pos[j * 2],
        o = t + pos[j * 2 + 1];
      for (let c = 0; c < n; c++) mid[o + c] += a[i + c] * k;
    }
  }
  const row = new Float32Array(tw * n);
  for (let y = 0; y < th; y++) {
    const from = (y * h) / th,
      to = ((y + 1) * h) / th;
    row.fill(0);
    for (let i = Math.floor(from); i < Math.min(h, Math.ceil(to)); i++) {
      const k = (Math.min(i + 1, to) - Math.max(i, from)) / (to - from);
      for (let j = 0; j < row.length; j++) row[j] += mid[i * tw * n + j] * k;
    }
    out.set(row, y * tw * n);
  }
  return out;
}
// 依實際出現次數做最省的霍夫曼表（附錄 K.2），碼長最多 16
function table(freq) {
  const f = [...freq, 1],
    size = Array(257).fill(0),
    next = Array(257).fill(-1);
  for (;;) {
    let a = -1,
      b = -1;
    for (let i = 0; i < 257; i++) if (f[i] && (a < 0 || f[i] <= f[a])) a = i;
    for (let i = 0; i < 257; i++) if (f[i] && i !== a && (b < 0 || f[i] <= f[b])) b = i;
    if (b < 0) break;
    f[a] += f[b];
    f[b] = 0;
    for (size[a]++; next[a] >= 0; size[a]++) a = next[a];
    next[a] = b;
    for (size[b]++; next[b] >= 0; size[b]++) b = next[b];
  }
  const bits = Array(258).fill(0);
  for (const s of size) if (s) bits[s]++;
  for (let i = 257; i > 16; i--)
    while (bits[i] > 0) {
      let j = i - 2;
      while (!bits[j]) j--;
      bits[i] -= 2;
      bits[i - 1]++;
      bits[j + 1] += 2;
      bits[j]--;
    }
  let last = 16;
  while (!bits[last]) last--;
  bits[last]--;
  const vals = [];
  for (let s = 1; s < 258; s++) for (let i = 0; i < 256; i++) if (size[i] === s) vals.push(i);
  const code = new Uint16Array(256),
    len = new Uint8Array(256);
  let c = 0,
    k = 0;
  for (let l = 1; l <= 16; l++, c <<= 1)
    for (let i = 0; i < bits[l]; i++, k++, c++) {
      code[vals[k]] = c;
      len[vals[k]] = l;
    }
  return { bits: bits.slice(1, 17), vals, code, len };
}
const size = (v) => 32 - Math.clz32(v < 0 ? -v : v);
// a：交錯的 1 或 4 色樣本。4 色用 YCCK，色度減半
function encode(a, w, h, n, quality) {
  const half = n === 4 && quality < 85,
    box = half ? 16 : 8,
    mw = Math.ceil(w / box),
    mh = Math.ceil(h / box),
    q = [quant(LUMA, quality), quant(CHROMA, quality)],
    planes = [];
  const plane = (get, color) => {
    const v = half && !color ? 2 : 1,
      pw = mw * 8 * v,
      ph = mh * 8 * v,
      p = new Float32Array(pw * ph);
    for (let y = 0; y < ph; y++)
      for (let x = 0; x < pw; x++) {
        if (half && color) {
          const x0 = Math.min(w - 1, x * 2),
            x1 = Math.min(w - 1, x * 2 + 1),
            y0 = Math.min(h - 1, y * 2) * w,
            y1 = Math.min(h - 1, y * 2 + 1) * w;
          p[y * pw + x] = (get((y0 + x0) * n) + get((y0 + x1) * n) + get((y1 + x0) * n) + get((y1 + x1) * n)) / 4;
        } else p[y * pw + x] = get((Math.min(h - 1, y) * w + Math.min(w - 1, x)) * n);
      }
    planes.push({ p, pw, ph, v, color, q: q[color] });
  };
  if (n === 1) plane((i) => a[i] - 128, 0);
  else {
    const R = (i) => 255 - a[i];
    plane((i) => 0.299 * R(i) + 0.587 * R(i + 1) + 0.114 * R(i + 2) - 128, 0);
    plane((i) => -0.168736 * R(i) - 0.331264 * R(i + 1) + 0.5 * R(i + 2), 1);
    plane((i) => 0.5 * R(i) - 0.418688 * R(i + 1) - 0.081312 * R(i + 2), 1);
    plane((i) => a[i + 3] - 128, 0);
  }
  // 轉成頻率並量化
  const tmp = new Float32Array(64);
  for (const o of planes) {
    const bw = o.pw / 8,
      bh = o.ph / 8;
    o.bw = bw;
    o.z = new Int16Array(bw * bh * 64);
    for (let by = 0; by < bh; by++)
      for (let bx = 0; bx < bw; bx++) {
        const at = by * 8 * o.pw + bx * 8,
          to = (by * bw + bx) * 64;
        for (let y = 0; y < 8; y++)
          for (let u = 0; u < 8; u++) {
            let s = 0;
            for (let x = 0; x < 8; x++) s += o.p[at + y * o.pw + x] * COS[u * 8 + x];
            tmp[y * 8 + u] = s;
          }
        for (let i = 0; i < 64; i++) {
          const z = ZIG[i],
            u = z & 7,
            v = z >> 3;
          let s = 0;
          for (let y = 0; y < 8; y++) s += tmp[y * 8 + u] * COS[v * 8 + y];
          o.z[to + i] = Math.round(s / o.q[z]);
        }
      }
    o.p = null;
  }
  const run = (emit) => {
    const last = planes.map(() => 0);
    for (let my = 0; my < mh; my++)
      for (let mx = 0; mx < mw; mx++)
        planes.forEach((o, k) => {
          for (let v = 0; v < o.v; v++)
            for (let u = 0; u < o.v; u++) {
              const z = o.z,
                at = ((my * o.v + v) * o.bw + mx * o.v + u) * 64,
                d = z[at] - last[k];
              last[k] = z[at];
              emit(o.color * 2, size(d), d, size(d));
              let zero = 0;
              for (let i = 1; i < 64; i++) {
                const c = z[at + i];
                if (!c) {
                  zero++;
                  continue;
                }
                for (; zero > 15; zero -= 16) emit(o.color * 2 + 1, 0xf0, 0, 0);
                emit(o.color * 2 + 1, (zero << 4) | size(c), c, size(c));
                zero = 0;
              }
              if (zero) emit(o.color * 2 + 1, 0, 0, 0);
            }
        });
  };
  const count = Array.from({ length: 4 }, () => new Array(256).fill(0));
  run((t, s) => count[t][s]++);
  const kinds = n === 1 ? 1 : 2,
    tabs = count.slice(0, kinds * 2).map(table);
  let out = new Uint8Array(Math.max(4096, (w * h * n) >> 2)),
    len = 0,
    acc = 0,
    left = 0;
  const byte = (b) => {
    if (len === out.length) {
      const t = new Uint8Array(len * 2);
      t.set(out);
      out = t;
    }
    out[len++] = b;
  };
  const put = (...b) => b.forEach(byte),
    seg = (m, b) => put(0xff, m, (b.length + 2) >> 8, (b.length + 2) & 255, ...b);
  put(0xff, 0xd8);
  if (n === 4) seg(0xee, [65, 100, 111, 98, 101, 0, 100, 0, 0, 0, 0, 2]);
  for (let i = 0; i < kinds; i++) seg(0xdb, [i, ...ZIG.map((z) => q[i][z])]);
  seg(0xc0, [8, h >> 8, h & 255, w >> 8, w & 255, n, ...planes.flatMap((o, i) => [i + 1, o.v * 17, o.color])]);
  tabs.forEach((t, i) => seg(0xc4, [((i & 1) << 4) | (i >> 1), ...t.bits, ...t.vals]));
  seg(0xda, [n, ...planes.flatMap((o, i) => [i + 1, o.color * 17]), 0, 63, 0]);
  const bits = (v, l) => {
    acc = (acc << l) | v;
    left += l;
    while (left >= 8) {
      const b = (acc >> (left - 8)) & 255;
      byte(b);
      if (b === 255) byte(0);
      left -= 8;
    }
    acc &= (1 << left) - 1;
  };
  run((t, s, v, l) => {
    bits(tabs[t].code[s], tabs[t].len[s]);
    if (l) bits(v < 0 ? v + (1 << l) - 1 : v, l);
  });
  if (left) bits((1 << (8 - left)) - 1, 8 - left);
  put(0xff, 0xd9);
  return out.slice(0, len);
}
onmessage = ({ data: { id, bytes, jpeg, w, h, n, tw, th, quality, raw } }) => {
  try {
    let a = bytes;
    if (jpeg) {
      const j = new JpegImage();
      j.parse(bytes);
      if (j.width !== w || j.height !== h || j.numComponents !== n) throw Error("size");
      // 超大圖不整張展開，先取目標的三倍大小再平均，省記憶體
      if (w * h > 12e6) {
        w = Math.min(w, tw * 3);
        h = Math.min(h, th * 3);
      }
      a = j.getData({ width: w, height: h, isSourcePDF: true });
    }
    if (a.length < w * h * n) throw Error("short");
    const small = shrink(a, w, h, n, tw, th),
      out = encode(small, tw, th, n, quality);
    // 遮罩另外要原始數值，用來比較無失真格式會不會更小
    const plain = raw ? Uint8Array.from(small) : null;
    postMessage({ id, out, plain }, plain ? [out.buffer, plain.buffer] : [out.buffer]);
  } catch (e) {
    postMessage({ id, why: String(e) });
  }
};
