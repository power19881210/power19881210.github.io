// OCR 工作執行緒：PP-OCRv6 small（Apache-2.0）＋ ONNX Runtime Web（MIT），全部在本機執行
import * as ort from "./ort.wasm.min.mjs";
const here = new URL(".", import.meta.url).href;
let ready = null;
const load = async (name, type = "arrayBuffer") => {
  // 下載中斷時重試；加上參數可避開已損壞的快取
  for (let i = 0; i < 3; i++) {
    try {
      const r = await fetch(here + name + (i ? "?retry=" + i : ""));
      if (r.ok) return await r[type]();
    } catch {}
    await new Promise((ok) => setTimeout(ok, 800 * (i + 1)));
  }
  throw Error("無法下載辨識模型，請確認網路後再試一次。");
};
function start() {
  return (ready ??= (async () => {
    let done = 0;
    const note = (p) =>
      p.then((x) => {
        postMessage({ load: ++done, total: 5 });
        return x;
      });
    const [wasm, det, rec, dict, st] = await Promise.all([
      note(load("ort-wasm-simd-threaded.wasm")),
      note(load("det.onnx")),
      note(load("rec.onnx")),
      note(load("dict.txt", "text")),
      note(load("st.txt", "text")),
    ]);
    ort.env.wasm.wasmPaths = here;
    ort.env.wasm.wasmBinary = wasm;
    ort.env.wasm.numThreads = 1;
    const opt = { executionProviders: ["wasm"], graphOptimizationLevel: "all" },
      map = new Map();
    for (let i = 0; i < st.length; i += 2) map.set(st[i], st[i + 1]);
    return {
      det: await ort.InferenceSession.create(det, opt),
      rec: await ort.InferenceSession.create(rec, opt),
      dict: ["", ...dict.split("\n").slice(0, 18708), " "],
      map,
      trad: new Set(map.values()),
    };
  })().catch((e) => {
    ready = null;
    throw e;
  }));
}
const canvas = (w, h) =>
  new OffscreenCanvas(Math.max(1, Math.round(w)), Math.max(1, Math.round(h)));
const ctx = (c) => c.getContext("2d", { willReadFrequently: true });

// 陰影、泛黃或偏暗的頁面：以模糊背景校正亮度
function flatten(src) {
  const w = src.width,
    h = src.height,
    s = 24,
    small = canvas(w / s, h / s),
    g = ctx(small);
  g.imageSmoothingQuality = "high";
  g.drawImage(src, 0, 0, small.width, small.height);
  const a = g.getImageData(0, 0, small.width, small.height),
    W = small.width,
    H = small.height,
    y = new Float32Array(W * H);
  for (let i = 0; i < y.length; i++)
    y[i] = Math.max(a.data[i * 4], a.data[i * 4 + 1], a.data[i * 4 + 2]);
  // 取鄰近最亮值當成紙張底色
  const back = new Float32Array(W * H);
  let low = 255,
    high = 0;
  for (let v = 0; v < H; v++)
    for (let u = 0; u < W; u++) {
      let m = 0;
      for (let q = Math.max(0, v - 2); q <= Math.min(H - 1, v + 2); q++)
        for (let p = Math.max(0, u - 2); p <= Math.min(W - 1, u + 2); p++)
          m = Math.max(m, y[q * W + p]);
      back[v * W + u] = m;
      low = Math.min(low, m);
      high = Math.max(high, m);
    }
  if (low > 225 || high < 60) return src;
  const out = canvas(w, h),
    o = ctx(out);
  o.drawImage(src, 0, 0);
  const d = o.getImageData(0, 0, w, h),
    p = d.data;
  for (let v = 0; v < h; v++) {
    const fy = Math.min(H - 1, Math.max(0, v / s - 0.5)),
      y0 = fy | 0,
      y1 = Math.min(H - 1, y0 + 1),
      ty = fy - y0;
    for (let u = 0; u < w; u++) {
      const fx = Math.min(W - 1, Math.max(0, u / s - 0.5)),
        x0 = fx | 0,
        x1 = Math.min(W - 1, x0 + 1),
        tx = fx - x0,
        b =
          (back[y0 * W + x0] * (1 - tx) + back[y0 * W + x1] * tx) * (1 - ty) +
          (back[y1 * W + x0] * (1 - tx) + back[y1 * W + x1] * tx) * ty,
        // 深色底（黑板、色塊）不放大，避免雜訊變成文字
        k = 245 / Math.max(b, 95),
        i = (v * w + u) * 4;
      p[i] *= k;
      p[i + 1] *= k;
      p[i + 2] *= k;
    }
  }
  o.putImageData(d, 0, 0);
  return out;
}
function tensor(c) {
  const { width: w, height: h } = c,
    p = ctx(c).getImageData(0, 0, w, h).data,
    n = w * h,
    x = new Float32Array(n * 3);
  for (let i = 0; i < n; i++) {
    x[i] = p[i * 4 + 2] / 127.5 - 1;
    x[i + n] = p[i * 4 + 1] / 127.5 - 1;
    x[i + n * 2] = p[i * 4] / 127.5 - 1;
  }
  return new ort.Tensor("float32", x, [1, 3, h, w]);
}
// 最小外接矩形：凸包後逐邊旋轉
function minRect(pts) {
  pts.sort((a, b) => a[0] - b[0] || a[1] - b[1]);
  const half = (list) => {
      const o = [];
      for (const q of list) {
        while (
          o.length > 1 &&
          (o.at(-1)[0] - o.at(-2)[0]) * (q[1] - o.at(-2)[1]) -
            (o.at(-1)[1] - o.at(-2)[1]) * (q[0] - o.at(-2)[0]) <=
            0
        )
          o.pop();
        o.push(q);
      }
      o.pop();
      return o;
    },
    hull = [...half(pts), ...half(pts.slice().reverse())];
  let best = null;
  for (let i = 0; i < hull.length; i++) {
    const a = hull[i],
      b = hull[(i + 1) % hull.length],
      t = Math.atan2(b[1] - a[1], b[0] - a[0]),
      c = Math.cos(t),
      s = Math.sin(t);
    let l = Infinity,
      r = -l,
      u = l,
      d = -l;
    for (const [x, y] of hull) {
      const p = x * c + y * s,
        q = y * c - x * s;
      l = Math.min(l, p);
      r = Math.max(r, p);
      u = Math.min(u, q);
      d = Math.max(d, q);
    }
    const area = (r - l) * (d - u);
    if (!best || area < best.area)
      best = {
        area,
        t,
        w: r - l,
        h: d - u,
        x: ((l + r) / 2) * c - ((u + d) / 2) * s,
        y: ((l + r) / 2) * s + ((u + d) / 2) * c,
      };
  }
  if (!best) return null;
  // 角度正規化到 -45～45 度
  while (best.t > Math.PI / 4) {
    best.t -= Math.PI / 2;
    [best.w, best.h] = [best.h, best.w];
  }
  while (best.t < -Math.PI / 4) {
    best.t += Math.PI / 2;
    [best.w, best.h] = [best.h, best.w];
  }
  return best;
}
async function detect(m, src, side) {
  const a = Math.min(src.width, src.height),
    b = Math.max(src.width, src.height);
  let k = Math.min(1, side / b);
  if (a * k < 736) k = Math.min(736 / a, 2000 / b);
  const w = Math.max(32, Math.round((src.width * k) / 32) * 32),
    h = Math.max(32, Math.round((src.height * k) / 32) * 32),
    c = canvas(w, h),
    g = ctx(c);
  g.imageSmoothingQuality = "high";
  g.drawImage(src, 0, 0, w, h);
  const out = Object.values(await m.det.run({ x: tensor(c) }))[0].data,
    on = new Uint8Array(w * h);
  for (let y = 0; y < h; y++)
    for (let x = 0; x < w; x++)
      if (out[y * w + x] > 0.3) {
        // 2 × 2 膨脹，補起斷開的筆畫
        on[y * w + x] = 1;
        if (x + 1 < w) on[y * w + x + 1] = 1;
        if (y + 1 < h) on[(y + 1) * w + x] = 1;
        if (x + 1 < w && y + 1 < h) on[(y + 1) * w + x + 1] = 1;
      }
  const boxes = [],
    stack = new Int32Array(w * h);
  for (let i = 0; i < on.length && boxes.length < 2000; i++) {
    if (on[i] !== 1) continue;
    let n = 1,
      sum = 0,
      count = 0;
    const edge = [];
    stack[0] = i;
    on[i] = 2;
    while (n) {
      const q = stack[--n],
        x = q % w,
        y = (q / w) | 0;
      sum += out[q];
      count++;
      let rim = !x || !y || x === w - 1 || y === h - 1;
      for (const [r, ok] of [
        [q - 1, x > 0],
        [q + 1, x < w - 1],
        [q - w, y > 0],
        [q + w, y < h - 1],
      ]) {
        if (!ok) continue;
        if (!on[r]) rim = true;
        else if (on[r] === 1) {
          on[r] = 2;
          stack[n++] = r;
        }
      }
      if (rim) edge.push([x, y]);
    }
    if (count < 12 || sum / count < 0.5) continue;
    const box = minRect(edge);
    if (!box || Math.min(box.w, box.h) < 3) continue;
    const grow = (box.w * box.h * 1.6) / (2 * (box.w + box.h));
    box.w += grow * 2;
    box.h += grow * 2;
    boxes.push({
      x: ((box.x + 0.5) * src.width) / w,
      y: ((box.y + 0.5) * src.height) / h,
      w: (box.w * src.width) / w,
      h: (box.h * src.height) / h,
      t: box.t,
    });
  }
  return boxes;
}
// 把一行文字轉正並縮成高 48 像素；turn 為額外旋轉
function crop(src, b, turn = 0) {
  const side = turn % 180 !== 0,
    w = side ? b.h : b.w,
    h = side ? b.w : b.h,
    k = 48 / h,
    c = canvas(Math.min(3200, Math.max(16, w * k)), 48),
    g = ctx(c);
  g.fillStyle = "#fff";
  g.fillRect(0, 0, c.width, c.height);
  g.imageSmoothingQuality = "high";
  // 縮小倍率大時先分段縮小，保留細筆畫
  g.scale(c.width / w, k);
  g.translate(w / 2, h / 2);
  g.rotate((turn * Math.PI) / 180 - b.t);
  g.drawImage(src, -b.x, -b.y);
  return c;
}
// 直排中文：依字與字的間隙切開，重新排成橫列
function column(src, b) {
  const c = canvas(48, (48 * b.h) / b.w),
    g = ctx(c);
  g.fillStyle = "#fff";
  g.fillRect(0, 0, 48, c.height);
  g.imageSmoothingQuality = "high";
  g.scale(48 / b.w, c.height / b.h);
  g.translate(b.w / 2, b.h / 2);
  g.rotate(-b.t);
  g.drawImage(src, -b.x, -b.y);
  const H = c.height,
    p = ctx(c).getImageData(0, 0, 48, H).data,
    ink = new Float32Array(H);
  let lo = 255,
    hi = 0;
  for (let i = 0; i < p.length; i += 4) {
    lo = Math.min(lo, p[i + 1]);
    hi = Math.max(hi, p[i + 1]);
  }
  const cut = (lo + hi) / 2;
  for (let y = 0; y < H; y++)
    for (let x = 3; x < 45; x++) if (p[(y * 48 + x) * 4 + 1] < cut) ink[y]++;
  const runs = [];
  for (let y = 0, a = -1; y <= H; y++)
    if (y < H && ink[y]) {
      if (a < 0) a = y;
    } else if (a >= 0) {
      runs.push([a, y]);
      a = -1;
    }
  const cells = [];
  for (const r of runs) {
    const q = cells.at(-1);
    if (q && r[1] - q[0] <= 44) q[1] = r[1];
    else cells.push([...r]);
  }
  if (!cells.length) return null;
  const o = canvas(cells.length * 46 + 12, 48),
    q = ctx(o);
  q.fillStyle = "#fff";
  q.fillRect(0, 0, o.width, 48);
  cells.forEach(([a, b2], i) => {
    const h = b2 - a,
      m = Math.max(0, (46 - h) / 2);
    q.drawImage(c, 2, a, 44, h, 6 + i * 46, 1 + m, 44, Math.min(46, h));
  });
  return o;
}
async function recognize(m, c) {
  const r = Object.values(await m.rec.run({ x: tensor(c) }))[0],
    [, T, C] = r.dims,
    d = r.data;
  let text = "",
    last = 0,
    sum = 0,
    n = 0;
  for (let t = 0; t < T; t++) {
    let k = 0,
      v = -Infinity;
    for (let i = t * C, e = i + C, j = 0; i < e; i++, j++)
      if (d[i] > v) {
        v = d[i];
        k = j;
      }
    if (k && k !== last) {
      text += m.dict[k] ?? "";
      sum += v;
      n++;
    }
    last = k;
  }
  return { text: text.trim(), score: n ? sum / n : 0 };
}
const spun = (src, deg) => {
  const side = deg % 180 !== 0,
    c = canvas(side ? src.height : src.width, side ? src.width : src.height),
    g = ctx(c);
  g.translate(c.width / 2, c.height / 2);
  g.rotate((deg * Math.PI) / 180);
  g.drawImage(src, -src.width / 2, -src.height / 2);
  return c;
};
const middle = (a) => [...a].sort((x, y) => x - y)[a.length >> 1] || 0;
// 閱讀順序：先判斷左右兩欄，再由上往下、由左往右
function arrange(lines, width) {
  const rows = (list) => {
    const out = [];
    for (const l of [...list].sort((a, b) => a.cy - b.cy)) {
      const r = out.findLast(
        (o) => Math.abs(o.cy - l.cy) < Math.min(o.h, l.size) * 0.5,
      );
      if (r) {
        r.items.push(l);
        r.cy = (r.cy * (r.items.length - 1) + l.cy) / r.items.length;
      } else out.push({ cy: l.cy, h: l.size, items: [l] });
    }
    return out
      .sort((a, b) => a.cy - b.cy)
      .map((r) => r.items.sort((a, b) => a.box[0] - b.box[0]));
  };
  let gutter = 0;
  for (let k = 0.36; k <= 0.64 && !gutter; k += 0.02) {
    const x = width * k,
      cross = lines.filter((l) => l.box[0] < x - 4 && l.box[2] > x + 4),
      L = lines.filter((l) => l.box[2] <= x + 4),
      R = lines.filter((l) => l.box[0] >= x - 4),
      wide = (a) => middle(a.map((l) => l.box[2] - l.box[0]));
    if (
      L.length > 3 &&
      R.length > 3 &&
      cross.length <= lines.length * 0.15 &&
      wide(L) > width * 0.24 &&
      wide(R) > width * 0.24
    )
      gutter = x;
  }
  if (!gutter) return rows(lines);
  const cross = lines
      .filter((l) => l.box[0] < gutter - 4 && l.box[2] > gutter + 4)
      .sort((a, b) => a.cy - b.cy),
    out = [];
  let from = -Infinity;
  for (const c of [...cross, null]) {
    const to = c ? c.cy : Infinity,
      part = lines.filter((l) => !cross.includes(l) && l.cy > from && l.cy <= to);
    out.push(
      ...rows(part.filter((l) => l.box[2] <= gutter + 4)),
      ...rows(part.filter((l) => l.box[0] >= gutter - 4)),
    );
    if (c) out.push([c]);
    from = to;
  }
  return out;
}
const HAN = "\\u3400-\\u9fff\\uf900-\\ufaff";
function tidy(m, lines) {
  const all = lines.map((l) => l.text).join("");
  let simple = 0,
    trad = 0;
  for (const c of all) {
    if (m.map.has(c)) simple++;
    else if (m.trad.has(c)) trad++;
  }
  for (const l of lines) {
    let t = l.text;
    // 整頁以繁體為主時，把偶爾誤判的簡體字換回繁體
    if (trad >= simple) t = [...t].map((c) => m.map.get(c) || c).join("");
    t = t
      .replace(new RegExp("([" + HAN + "]) +(?=[" + HAN + "])", "g"), "$1")
      .replace(
        new RegExp("([" + HAN + "）」』])([,;:?!])(?=[" + HAN + "「『（]|$)", "g"),
        (_, a, b) => a + { ",": "，", ";": "；", ":": "：", "?": "？", "!": "！" }[b],
      )
      .replace(new RegExp("([" + HAN + "])\\.$"), "$1。");
    l.text = t;
  }
}
async function read(bitmap, id) {
  const m = await start();
  let src = canvas(bitmap.width, bitmap.height);
  const g = ctx(src);
  g.fillStyle = "#fff";
  g.fillRect(0, 0, src.width, src.height);
  g.drawImage(bitmap, 0, 0);
  bitmap.close?.();
  src = flatten(src);
  let turn = 0,
    boxes = await detect(m, src, 1600);
  const sample = async (page, list, spin) => {
    const pick = [...list].sort((a, b) => b.w * b.h - a.w * a.h).slice(0, 4);
    let s = 0;
    for (const b of pick) s += (await recognize(m, crop(page, b, spin))).score;
    return pick.length ? s / pick.length : 0;
  };
  const tall = boxes.filter((b) => b.h > b.w * 2);
  // 整頁橫躺或上下顛倒時自動轉正
  if (tall.length > boxes.length * 0.6) {
    let col = 0,
      n = 0;
    for (const b of [...tall].sort((x, y) => y.h * y.w - x.h * x.w).slice(0, 4)) {
      const c = column(src, b);
      if (c) col += (await recognize(m, c)).score;
      n++;
    }
    col /= n || 1;
    const right = await sample(src, tall, 90),
      left = await sample(src, tall, 270);
    if (Math.max(right, left) > col + 0.02) turn = right > left ? 90 : 270;
  } else if (boxes.length > 1) {
    const up = await sample(src, boxes, 0);
    if (up < 0.82 && (await sample(src, boxes, 180)) > up + 0.08) turn = 180;
  }
  const W0 = src.width,
    H0 = src.height;
  if (turn) {
    src = spun(src, turn);
    boxes = await detect(m, src, 1600);
  }
  let lines = [];
  for (const [i, b] of boxes.entries()) {
    postMessage({ id, at: i + 1, of: boxes.length });
    if (stopped.has(id)) return null;
    let r,
      upright = false;
    if (b.h > b.w * 1.8) {
      const c = column(src, b);
      r = c ? await recognize(m, c) : { text: "", score: 0 };
      upright = true;
      if (r.score < 0.85)
        for (const d of [90, 270]) {
          const q = await recognize(m, crop(src, b, d));
          if (q.score > r.score + 0.05) [r, upright] = [q, false];
        }
    } else {
      r = await recognize(m, crop(src, b));
      // 灰色或太小的字：放大對比再試一次
      if (r.score < 0.72) {
        const c = crop(src, b),
          q = canvas(c.width, 48),
          g2 = ctx(q);
        g2.filter = "contrast(1.8)";
        g2.drawImage(c, 0, 0);
        const r2 = await recognize(m, q);
        if (r2.score > r.score) r = r2;
      }
    }
    if (!r.text || r.score < 0.5) continue;
    const c = Math.abs(Math.cos(b.t)),
      s = Math.abs(Math.sin(b.t)),
      w = (b.w * c + b.h * s) / 2,
      h = (b.w * s + b.h * c) / 2;
    lines.push({
      ...r,
      upright,
      cy: b.y,
      size: Math.min(b.w, b.h),
      tilt: b.t,
      mid: [b.x, b.y, b.w, b.h],
      box: [b.x - w, b.y - h, b.x + w, b.y + h],
    });
  }
  // 整頁歪斜：以中位數角度修正行的上下順序
  const tilt = middle(lines.filter((l) => !l.upright).map((l) => l.tilt));
  for (const l of lines) l.cy = l.mid[1] * Math.cos(tilt) - l.mid[0] * Math.sin(tilt);
  tidy(m, lines);
  const vertical = lines.filter((l) => l.upright).length > lines.length * 0.6,
    order = vertical
      ? // 直排由右至左，每行一段
        [...lines]
          .sort((a, b) =>
            Math.abs(a.mid[0] - b.mid[0]) > a.size * 0.6
              ? b.mid[0] - a.mid[0]
              : a.mid[1] - b.mid[1],
          )
          .map((l) => [l])
      : arrange(lines, src.width),
    text = order
      .map((r) =>
        r.reduce(
          (t, l, i) =>
            t +
            (i
              ? l.box[0] - r[i - 1].box[2] > l.size * 2
                ? "　"
                : " "
              : "") +
            l.text,
          "",
        ),
      )
      .join("\n");
  // 換回原圖座標，供可搜尋 PDF 使用
  const back = ([x, y, u, v]) =>
    turn === 90
      ? [y, H0 - u, v, H0 - x]
      : turn === 270
        ? [W0 - v, x, W0 - y, u]
        : turn === 180
          ? [W0 - u, H0 - v, W0 - x, H0 - y]
          : [x, y, u, v];
  return {
    text,
    turn,
    lines: order
      .flat()
      .map((l) => ({
        text: l.text,
        score: l.score,
        upright: l.upright,
        tilt: l.tilt,
        box: back(l.box),
      })),
  };
}
const stopped = new Set();
let queue = Promise.resolve();
onmessage = ({ data }) => {
  if (data.stop) return stopped.add(data.stop);
  queue = queue.then(async () => {
    try {
      postMessage({ id: data.id, done: await read(data.image, data.id) });
    } catch (e) {
      postMessage({ id: data.id, error: e.message || String(e) });
    }
  });
};
