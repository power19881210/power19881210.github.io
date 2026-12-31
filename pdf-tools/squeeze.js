// PDF 壓縮：重壓圖片（含透明圖片）、合併重複內容、移除用不到的資料
// squeezePdf(位元組, { level: 0 保留細節 | 1 平衡 | 2 強力, step, quit }) → { data, pages, images, done }
(() => {
  "use strict";
  const { PDFDocument, PDFName, PDFRawStream, PDFNumber, PDFArray, PDFDict, PDFRef, PDFStream, decodePDFRawStream } = PDFLib,
    N = (s) => PDFName.of(s),
    SIDE = [3200, 2000, 1280], // 圖片長邊像素上限
    PPI = [300, 150, 100], // 依圖片在頁面上的實際大小換算
    QUALITY = [0.9, 0.62, 0.42],
    get = (d, k) => d.lookup(N(k)),
    str = (d, k) => String(get(d, k)),
    rest = () => new Promise((r) => setTimeout(r));

  // ----- 讀出圖片像素 -----
  function filters(d) {
    const f = get(d, "Filter");
    if (!f) return [];
    return f instanceof PDFArray ? f.asArray().map((x, i) => String(f.lookup(i))) : [String(f)];
  }
  const HUGE = matchMedia("(pointer:coarse)").matches ? 40e6 : 150e6;
  const isImage = (o) => o instanceof PDFRawStream && str(o.dict, "Subtype") === "/Image";
  // 解開 DCTDecode 以外的包裝；無法處理時傳回 null
  function unwrap(o) {
    const d = o.dict,
      list = filters(d),
      jpeg = list.at(-1) === "/DCTDecode",
      outer = jpeg ? list.slice(0, -1) : list;
    if (outer.some((f) => !["/FlateDecode", "/LZWDecode", "/ASCII85Decode", "/ASCIIHexDecode", "/RunLengthDecode"].includes(f))) return null;
    let parm = get(d, "DecodeParms");
    if (parm instanceof PDFArray) {
      const all = parm.asArray().map((x, i) => parm.lookup(i)).filter((x) => x instanceof PDFDict && x.keys().length);
      if (all.length > 1 || (all.length && list.length > 1)) return null;
      parm = all[0];
    }
    if (!(parm instanceof PDFDict) || !parm.keys().length) parm = null;
    if (jpeg && parm) return null;
    let bytes = o.contents;
    if (outer.length) {
      const c = d.clone();
      c.delete(N("DecodeParms"));
      c.set(N("Filter"), d.context.obj(outer.map((f) => f.slice(1))));
      bytes = decodePDFRawStream(PDFRawStream.of(c, bytes)).decode();
    }
    if (parm && !(bytes = unpredict(bytes, parm))) return null;
    return { bytes, jpeg };
  }
  // 還原 PNG 預測
  function unpredict(a, parm) {
    const num = (k, v) => (parm.has(N(k)) ? +str(parm, k) : v),
      kind = num("Predictor", 1);
    if (kind === 1) return a;
    if (kind < 10) return null;
    const colors = num("Colors", 1),
      bits = num("BitsPerComponent", 8),
      line = Math.ceil((colors * bits * num("Columns", 1)) / 8),
      bpp = Math.max(1, (colors * bits) >> 3),
      rows = Math.floor(a.length / (line + 1)),
      out = new Uint8Array(rows * line);
    for (let y = 0; y < rows; y++) {
      const t = a[y * (line + 1)],
        from = y * (line + 1) + 1,
        to = y * line;
      for (let x = 0; x < line; x++) {
        const l = x >= bpp ? out[to + x - bpp] : 0,
          u = y ? out[to + x - line] : 0,
          c = y && x >= bpp ? out[to + x - line - bpp] : 0;
        let p = 0;
        if (t === 1) p = l;
        else if (t === 2) p = u;
        else if (t === 3) p = (l + u) >> 1;
        else if (t === 4) {
          const q = l + u - c,
            pl = Math.abs(q - l),
            pu = Math.abs(q - u),
            pc = Math.abs(q - c);
          p = pl <= pu && pl <= pc ? l : pu <= pc ? u : c;
        }
        out[to + x] = a[from + x] + p;
      }
    }
    return out;
  }
  // 色彩成分數：只處理 RGB 與灰階
  function parts(d) {
    const cs = get(d, "ColorSpace");
    if (cs instanceof PDFArray) {
      const kind = String(cs.lookup(0));
      if (kind === "/ICCBased") {
        const n = +String(cs.lookup(1)?.dict?.get(N("N")));
        return n === 3 || n === 1 ? n : 0;
      }
      return kind === "/CalRGB" ? 3 : kind === "/CalGray" ? 1 : 0;
    }
    return { "/DeviceRGB": 3, "/DeviceGray": 1, "/RGB": 3, "/G": 1 }[String(cs)] || 0;
  }
  const canvas = (w, h) => Object.assign(document.createElement("canvas"), { width: w, height: h });
  // 回傳原尺寸 RGBA
  async function pixels(o) {
    const d = o.dict,
      w = +str(d, "Width"),
      h = +str(d, "Height"),
      n = parts(d);
    if (!w || !h || !n || w * h > 40e6 || Math.max(w, h) > 16000 || d.has(N("Decode"))) return null;
    const bits = +str(d, "BitsPerComponent");
    if (bits !== 8 && !(n === 1 && [1, 2, 4].includes(bits))) return null;
    const u = unwrap(o);
    if (!u) return null;
    const c = canvas(w, h),
      g = c.getContext("2d", { willReadFrequently: true });
    if (u.jpeg) {
      const b = await createImageBitmap(new Blob([u.bytes], { type: "image/jpeg" }), { imageOrientation: "none", colorSpaceConversion: "none" });
      if (b.width !== w || b.height !== h) return b.close(), null;
      g.drawImage(b, 0, 0);
      b.close();
      return { c, g, w, h, n };
    }
    let a = u.bytes;
    if (bits < 8) {
      // 1、2、4 位元灰階展開成 8 位元
      const line = Math.ceil((w * bits) / 8),
        top = (1 << bits) - 1,
        b = new Uint8Array(w * h);
      if (a.length < line * h) return null;
      for (let y = 0; y < h; y++)
        for (let x = 0; x < w; x++) b[y * w + x] = (((a[y * line + ((x * bits) >> 3)] >> (8 - bits - ((x * bits) & 7))) & top) * 255) / top;
      a = b;
    }
    if (a.length < w * h * n) return null;
    const im = g.createImageData(w, h),
      p = im.data;
    for (let i = 0, j = 0; i < p.length; i += 4) {
      p[i] = a[j++];
      p[i + 1] = n === 3 ? a[j++] : p[i];
      p[i + 2] = n === 3 ? a[j++] : p[i];
      p[i + 3] = 255;
    }
    g.putImageData(im, 0, 0);
    return { c, g, w, h, n };
  }
  function resize(c, w, h) {
    if (c.width === w && c.height === h) return c;
    let from = c;
    // 縮小超過一半時分段處理，細線比較不會斷
    while (from.width > w * 2 && from.height > h * 2) {
      const t = canvas(Math.ceil(from.width / 2), Math.ceil(from.height / 2));
      t.getContext("2d").drawImage(from, 0, 0, t.width, t.height);
      from = t;
    }
    const t = canvas(w, h),
      g = t.getContext("2d", { willReadFrequently: true });
    g.imageSmoothingQuality = "high";
    g.drawImage(from, 0, 0, w, h);
    return t;
  }

  // ----- CMYK 與灰階：交給背景編碼，色彩種類不變 -----
  const crew = [],
    CREW = Math.max(1, Math.min(4, (navigator.hardwareConcurrency || 2) - 1)),
    waits = new Map();
  let coderN = 0;
  function hire() {
    const one = { w: new Worker("jpeg.worker.js", { type: "module" }), jobs: new Set(), dead: false };
    one.w.onmessage = ({ data }) => {
      if (data.why) console.warn("保留原圖", data.why);
      finish(one, data.id, data.out ? (data.plain ? data : data.out) : null);
    };
    one.w.onerror = (e) => {
      e.preventDefault?.();
      one.dead = true;
      for (const id of [...one.jobs]) finish(one, id, null);
    };
    crew.push(one);
    return one;
  }
  function finish(one, id, out) {
    one.jobs.delete(id);
    waits.get(id)?.(out);
    waits.delete(id);
  }
  function encodeRaw(job, move = []) {
    const free = crew.find((o) => !o.jobs.size),
      one = free || (crew.length < CREW ? hire() : [...crew].sort((a, b) => a.jobs.size - b.jobs.size)[0]);
    if (one.dead) return Promise.resolve(null);
    return new Promise((ok) => {
      const id = ++coderN;
      waits.set(id, ok);
      one.jobs.add(id);
      one.w.postMessage({ id, ...job }, move);
    });
  }
  function dismiss() {
    for (const o of crew.splice(0)) {
      o.w.terminate();
      for (const id of [...o.jobs]) finish(o, id, null);
    }
  }
  const isCmyk = (d) => {
    const cs = get(d, "ColorSpace");
    if (cs instanceof PDFArray) return String(cs.lookup(0)) === "/ICCBased" && +String(cs.lookup(1)?.dict?.get(N("N"))) === 4;
    return ["/DeviceCMYK", "/CMYK"].includes(String(cs));
  };
  // 印刷用圖片：不轉 RGB，和旁邊的文字、線條顏色才會一致
  async function shrinkCmyk(ctx, ref, o, level, w, h, tw, th) {
    const d = o.dict;
    if (+str(d, "BitsPerComponent") !== 8 || w * h > HUGE) return 0;
    const u = unwrap(o);
    if (!u) return 0;
    const out = await encodeRaw({ bytes: u.bytes, jpeg: u.jpeg, w, h, n: 4, tw, th, quality: QUALITY[level] * 100 });
    if (!out || out.length >= o.contents.length * 0.97) return 0;
    const nd = d.clone();
    nd.delete(N("DecodeParms"));
    nd.set(N("Width"), PDFNumber.of(tw));
    nd.set(N("Height"), PDFNumber.of(th));
    ctx.assign(ref, dct(ctx, nd, out));
    return 1;
  }
  // 小張 JPEG 的檔頭佔比很高，外面再包一層壓縮
  function dct(ctx, d, bytes) {
    const z = bytes.length < 40000 ? ctx.flateStream(bytes).contents : bytes,
      wrap = z.length < bytes.length * 0.97;
    d.set(N("Filter"), wrap ? ctx.obj(["FlateDecode", "DCTDecode"]) : N("DCTDecode"));
    d.set(N("Length"), PDFNumber.of(wrap ? z.length : bytes.length));
    return PDFRawStream.of(d, wrap ? z : bytes);
  }
  // 印刷圖片的透明遮罩，常常和圖片本身一樣大
  async function shrinkMask(ctx, ref, o, level, k) {
    const d = o.dict,
      w = +str(d, "Width"),
      h = +str(d, "Height");
    if (!w || !h || w * h > HUGE || +str(d, "BitsPerComponent") !== 8 || parts(d) !== 1) return 0;
    const u = unwrap(o);
    if (!u) return 0;
    const tw = Math.max(1, Math.round(w * k)),
      th = Math.max(1, Math.round(h * k)),
      got = await encodeRaw({ bytes: u.bytes, jpeg: u.jpeg, w, h, n: 1, tw, th, quality: Math.max(60, QUALITY[level] * 100), raw: true });
    if (!got) return 0;
    const nd = d.clone();
    nd.delete(N("DecodeParms"));
    nd.set(N("Width"), PDFNumber.of(tw));
    nd.set(N("Height"), PDFNumber.of(th));
    const flat = maskStream(ctx, got.plain, tw, th, level),
      jpeg = dct(ctx, nd, got.out);
    // 原本就是無失真的遮罩維持無失真，邊緣才乾淨；JPEG 遮罩挑小的
    let best = flat;
    if (u.jpeg && jpeg.contents.length < flat.contents.length) best = jpeg;
    if (best.contents.length >= o.contents.length * 0.97) return 0;
    if (best === flat) for (const key of ["Matte", "Decode"]) if (d.has(N(key))) flat.dict.set(N(key), d.get(N(key)));
    ctx.assign(ref, best);
    return 1;
  }
  // 排版軟體留下的隱藏資料：不影響畫面與列印
  function strip(ctx, catalog) {
    const clean = (o, deep) => {
      if (o instanceof PDFStream) o = o.dict;
      if (o instanceof PDFDict) {
        if (o !== catalog)
          for (const k of ["Metadata", "PieceInfo", "Thumb"])
            // 只刪指向資料流的項目，避免誤刪剛好同名的字型或圖片
            if (o.has(N(k)) && (k === "PieceInfo" || (o.get(N(k)) instanceof PDFRef && isStream(o.lookup(N(k)), k)))) o.delete(N(k));
        if (deep < 12) for (const [, v] of o.entries()) if (v instanceof PDFDict || v instanceof PDFArray) clean(v, deep + 1);
      } else if (o instanceof PDFArray && deep < 12) for (const v of o.asArray()) if (v instanceof PDFDict || v instanceof PDFArray) clean(v, deep + 1);
    };
    const isStream = (o, k) => o instanceof PDFStream && (k === "Thumb" || !["/Image", "/Form"].includes(str(o.dict, "Subtype")));
    for (const [, o] of ctx.enumerateIndirectObjects()) clean(o, 0);
  }

  // ----- 合併同一個字型的不同子集（多份檔案合併後，每份各存一次）-----
  // 條件很嚴：字形數、寬度等資料表完全相同，而且共同的字形逐位元組一致，否則不動
  function readFont(b) {
    const v = new DataView(b.buffer, b.byteOffset, b.byteLength),
      tag = v.getUint32(0);
    if (tag !== 0x00010000 && tag !== 0x74727565) return null;
    const tables = new Map();
    for (let i = 0, n = v.getUint16(4); i < n; i++) {
      const at = 12 + i * 16,
        off = v.getUint32(at + 8),
        len = v.getUint32(at + 12);
      if (off + len > b.length) return null;
      tables.set(String.fromCharCode(...b.subarray(at, at + 4)), b.subarray(off, off + len));
    }
    if (["head", "maxp", "loca", "glyf", "hmtx", "hhea"].some((k) => !tables.has(k))) return null;
    const view = (k) => ((k = tables.get(k)), new DataView(k.buffer, k.byteOffset, k.byteLength)),
      long = view("head").getInt16(50) === 1,
      num = view("maxp").getUint16(4),
      loca = view("loca"),
      glyf = tables.get("glyf"),
      glyphs = new Map();
    if (loca.byteLength < (num + 1) * (long ? 4 : 2)) return null;
    const pos = (i) => (long ? loca.getUint32(i * 4) : loca.getUint16(i * 2) * 2);
    for (let i = 0; i < num; i++) {
      const a = pos(i),
        z = pos(i + 1);
      if (z < a || z > glyf.length) return null;
      if (z > a) glyphs.set(i, glyf.subarray(a, z));
    }
    const head = tables.get("head").slice();
    head.fill(0, 8, 12);
    head.fill(0, 20, 36);
    head.fill(0, 50, 52);
    let key = num + "";
    for (const k of [...tables.keys()].sort()) if (!["glyf", "loca", "name", "OS/2", "DSIG"].includes(k)) key += "|" + k + hash(k === "head" ? head : tables.get(k));
    return { tag, tables, glyphs, num, key };
  }
  function writeFont({ tag, tables, num }, glyphs) {
    const pad = (n) => (n + 3) & ~3,
      loca = new DataView(new ArrayBuffer((num + 1) * 4));
    let size = 0;
    for (const g of glyphs.values()) size += pad(g.length);
    const glyf = new Uint8Array(size);
    let at = 0;
    for (let i = 0; i < num; i++) {
      loca.setUint32(i * 4, at);
      const g = glyphs.get(i);
      if (g) glyf.set(g, at), (at += pad(g.length));
    }
    loca.setUint32(num * 4, at);
    const head = tables.get("head").slice(),
      hv = new DataView(head.buffer);
    hv.setUint32(8, 0);
    hv.setInt16(50, 1);
    const all = new Map(tables);
    all.delete("DSIG");
    all.set("glyf", glyf).set("loca", new Uint8Array(loca.buffer)).set("head", head);
    const names = [...all.keys()].sort(),
      n = names.length,
      top = Math.floor(Math.log2(n)),
      out = new Uint8Array(12 + n * 16 + names.reduce((s, k) => s + pad(all.get(k).length), 0)),
      v = new DataView(out.buffer),
      sum = (a, z) => {
        let s = 0;
        for (let i = a; i < z; i += 4) s = (s + v.getUint32(i)) >>> 0;
        return s;
      };
    v.setUint32(0, tag);
    v.setUint16(4, n);
    v.setUint16(6, 16 << top);
    v.setUint16(8, top);
    v.setUint16(10, n * 16 - (16 << top));
    let off = 12 + n * 16,
      headAt = 0;
    names.forEach((k, i) => {
      const b = all.get(k),
        d = 12 + i * 16;
      out.set(b, off);
      for (let c = 0; c < 4; c++) out[d + c] = k.charCodeAt(c);
      v.setUint32(d + 4, sum(off, off + pad(b.length)));
      v.setUint32(d + 8, off);
      v.setUint32(d + 12, b.length);
      if (k === "head") headAt = off;
      off += pad(b.length);
    });
    v.setUint32(headAt + 8, (0xb1b0afba - sum(0, out.length)) >>> 0);
    return out;
  }
  async function joinFonts(ctx) {
    const sets = new Map(),
      seen = new Map();
    for (const [, d] of ctx.enumerateIndirectObjects()) {
      if (!(d instanceof PDFDict) || !d.has(N("FontFile2"))) continue;
      const ref = d.get(N("FontFile2")),
        o = d.lookup(N("FontFile2"));
      if (!(ref instanceof PDFRef) || !(o instanceof PDFRawStream)) continue;
      if (seen.has(ref.tag)) {
        seen.get(ref.tag)?.users.push(d);
        continue;
      }
      seen.set(ref.tag, null);
      let font = null;
      try {
        font = readFont(decodePDFRawStream(o).decode());
      } catch {}
      if (!font) continue;
      const key = str(d, "FontName").replace(/^\/[A-Z]{6}\+/, "/") + font.key,
        one = { ref, o, font, users: [d] };
      seen.set(ref.tag, one);
      if (!sets.has(key)) sets.set(key, []);
      sets.get(key).push(one);
      if (seen.size % 20 === 0) await rest();
    }
    for (const list of sets.values()) {
      if (list.length < 2) continue;
      const glyphs = new Map(),
        used = [];
      for (const one of list) {
        let ok = true;
        for (const [i, g] of one.font.glyphs) if (glyphs.has(i) && !same(glyphs.get(i), g)) ok = false;
        if (!ok) continue;
        for (const [i, g] of one.font.glyphs) glyphs.set(i, g);
        used.push(one);
      }
      if (used.length < 2) continue;
      const bytes = writeFont(used[0].font, glyphs),
        s = ctx.flateStream(bytes, { Length1: bytes.length });
      if (s.contents.length >= used.reduce((n, x) => n + x.o.contents.length, 0)) continue;
      const ref = ctx.register(s);
      for (const one of used)
        for (const d of one.users) {
          d.set(N("FontFile2"), ref);
          d.delete(N("CIDSet"));
        }
      await rest();
    }
  }
  // 平面插圖、螢幕截圖：256 色以內用色盤，完全不失真
  function flatStream(ctx, c, n, cs) {
    const { width: w, height: h } = c,
      p = new Uint32Array(c.getContext("2d", { willReadFrequently: true }).getImageData(0, 0, w, h).data.buffer),
      seen = new Map(),
      base = { Type: "XObject", Subtype: "Image", Width: w, Height: h };
    for (const v of p) {
      if (seen.has(v)) continue;
      if (seen.size === 256) return null;
      seen.set(v, seen.size);
    }
    const bits = seen.size <= 2 ? 1 : seen.size <= 4 ? 2 : seen.size <= 16 ? 4 : 8,
      line = Math.ceil((w * bits) / 8),
      raw = new Uint8Array(line * h),
      pal = new Uint8Array(seen.size * n);
    for (const [v, i] of seen) for (let k = 0; k < n; k++) pal[i * n + k] = (v >> (k * 8)) & 255;
    for (let y = 0; y < h; y++) for (let x = 0; x < w; x++) raw[y * line + ((x * bits) >> 3)] |= seen.get(p[y * w + x]) << (8 - bits - ((x * bits) & 7));
    const s = ctx.flateStream(raw, { ...base, BitsPerComponent: bits });
    s.dict.set(N("ColorSpace"), ctx.obj([N("Indexed"), cs, PDFNumber.of(seen.size - 1), PDFLib.PDFHexString.of([...pal].map((v) => v.toString(16).padStart(2, "0")).join(""))]));
    return s;
  }

  // ----- 透明遮罩：用無失真格式，一定是灰階 -----
  function maskStream(ctx, a, w, h, level) {
    let soft = 0;
    for (let i = 0; i < a.length; i++) {
      a[i] = a[i] < 8 ? 0 : a[i] > 247 ? 255 : a[i];
      if (a[i] && a[i] < 255) soft++;
    }
    const few = level && soft < a.length * 0.12,
      line = few ? (w + 1) >> 1 : w,
      raw = new Uint8Array(line * h);
    if (few) for (let y = 0; y < h; y++) for (let x = 0; x < w; x++) raw[y * line + (x >> 1)] |= Math.round(a[y * w + x] / 17) << (x & 1 ? 0 : 4);
    // 柔邊較多的遮罩保留 64 階，避免看出色階
    else for (let i = 0; i < a.length; i++) raw[i] = level ? Math.round((Math.round((a[i] / 255) * 63) / 63) * 255) : a[i];
    const up = new Uint8Array((line + 1) * h);
    for (let y = 0; y < h; y++) {
      up[y * (line + 1)] = 2;
      for (let x = 0; x < line; x++) up[y * (line + 1) + 1 + x] = raw[y * line + x] - (y ? raw[(y - 1) * line + x] : 0);
    }
    const base = { Type: "XObject", Subtype: "Image", Width: w, Height: h, ColorSpace: "DeviceGray", BitsPerComponent: few ? 4 : 8 },
      one = ctx.flateStream(raw, base),
      two = ctx.flateStream(up, { ...base, DecodeParms: { Predictor: 15, Colors: 1, BitsPerComponent: few ? 4 : 8, Columns: w } });
    return one.contents.length <= two.contents.length ? one : two;
  }
  // 完全透明的地方填入附近的顏色，JPEG 會小很多，邊緣也不會有雜色
  function fillClear(c, alpha) {
    const { width: w, height: h } = c,
      g = c.getContext("2d", { willReadFrequently: true }),
      im = g.getImageData(0, 0, w, h),
      p = im.data;
    for (let i = 0; i < alpha.length; i++) p[i * 4 + 3] = alpha[i];
    const cut = canvas(w, h);
    cut.getContext("2d").putImageData(im, 0, 0);
    const under = canvas(w, h),
      u = under.getContext("2d", { willReadFrequently: true });
    u.imageSmoothingQuality = "high";
    for (const k of [128, 32, 8, 3]) {
      const t = resize(cut, Math.max(1, Math.round(w / k)), Math.max(1, Math.round(h / k))),
        tg = t.getContext("2d"),
        ti = tg.getImageData(0, 0, t.width, t.height);
      for (let i = 3; i < ti.data.length; i += 4) if (ti.data[i] > 8) ti.data[i] = 255;
      tg.putImageData(ti, 0, 0);
      u.drawImage(t, 0, 0, w, h);
    }
    const f = u.getImageData(0, 0, w, h).data;
    for (let i = 0; i < alpha.length; i++) {
      if (alpha[i] < 8) for (let k = 0; k < 3; k++) p[i * 4 + k] = f[i * 4 + 3] ? f[i * 4 + k] : 255;
      p[i * 4 + 3] = 255;
    }
    g.putImageData(im, 0, 0);
  }

  // ----- 圖片在頁面上實際多大 -----
  function* tokens(s) {
    const re = /[\x00\t\n\f\r ]+|%[^\r\n]*|\/[^\x00\t\n\f\r ()<>[\]{}\/%]*|<<|>>|<[^>]*>|[[\]{}]|\(|[^\x00\t\n\f\r ()<>[\]{}\/%]+|[)>]/g;
    let m;
    while ((m = re.exec(s))) {
      const t = m[0];
      if (t === "(") {
        let deep = 1,
          i = re.lastIndex;
        for (; i < s.length && deep; i++) {
          const c = s[i];
          if (c === "\\") i++;
          else if (c === "(") deep++;
          else if (c === ")") deep--;
        }
        re.lastIndex = i;
        yield "()";
      } else if (t === "ID") {
        // 內嵌圖片：跳到 EI
        const e = /[\x00\t\n\f\r ]EI(?=[\x00\t\n\f\r ]|$)/g;
        e.lastIndex = re.lastIndex;
        const x = e.exec(s);
        re.lastIndex = x ? e.lastIndex : s.length;
        yield "EI";
      } else if (!/^[\x00\t\n\f\r %]/.test(t)) yield t;
    }
  }
  const mul = (a, b) => [
    a[0] * b[0] + a[1] * b[2],
    a[0] * b[1] + a[1] * b[3],
    a[2] * b[0] + a[3] * b[2],
    a[2] * b[1] + a[3] * b[3],
    a[4] * b[0] + a[5] * b[2] + b[4],
    a[4] * b[1] + a[5] * b[3] + b[5],
  ];
  const latin = new TextDecoder("latin1");
  function sizes(doc) {
    const big = new Map();
    let left = 6000;
    const text = (o) => (o instanceof PDFRawStream ? latin.decode(decodePDFRawStream(o).decode()) : o instanceof PDFStream ? latin.decode(o.getUnencodedContents?.() ?? o.getContents()) : "");
    const run = (s, res, m, deep) => {
      const xo = res && get(res, "XObject"),
        stack = [];
      let args = [];
      for (const t of tokens(s)) {
        if (t === "q") stack.push(m);
        else if (t === "Q") m = stack.pop() || m;
        else if (t === "cm") {
          const v = args.slice(-6).map(Number);
          if (v.length === 6 && v.every(Number.isFinite)) m = mul(v, m);
        } else if (t === "Do" && xo instanceof PDFDict) {
          const name = N(String(args.at(-1)).slice(1)),
            ref = xo.get(name),
            o = xo.lookup(name);
          if (isImage(o) && ref instanceof PDFRef) {
            const w = Math.hypot(m[0], m[1]),
              h = Math.hypot(m[2], m[3]),
              was = big.get(ref.tag) || [0, 0];
            big.set(ref.tag, [Math.max(w, was[0]), Math.max(h, was[1])]);
          } else if (o instanceof PDFStream && str(o.dict, "Subtype") === "/Form" && deep < 8 && left-- > 0) {
            const a = get(o.dict, "Matrix"),
              v = a instanceof PDFArray && a.size() === 6 ? a.asArray().map((x, i) => +String(a.lookup(i))) : null;
            run(text(o), get(o.dict, "Resources") || res, v ? mul(v, m) : m, deep + 1);
          }
        } else if (/^[+-.\d/]/.test(t)) {
          args.push(t);
          continue;
        }
        args = [];
      }
    };
    for (const page of doc.getPages()) {
      const c = page.node.Contents(),
        list = c instanceof PDFArray ? c.asArray().map((x, i) => c.lookup(i)) : c ? [c] : [],
        unit = +String(page.node.lookup(N("UserUnit"))) || 1;
      run(list.map(text).join("\n"), page.node.Resources(), [unit, 0, 0, unit, 0, 0], 0);
    }
    if (left <= 0) return new Map();
    return big;
  }

  // ----- 合併重複、清掉沒用到的物件 -----
  function each(o, fn) {
    if (o instanceof PDFStream) o = o.dict;
    if (o instanceof PDFDict)
      for (const [k, v] of o.entries()) {
        const r = fn(v);
        if (r) o.set(k, r);
      }
    else if (o instanceof PDFArray)
      for (let i = 0; i < o.size(); i++) {
        const r = fn(o.get(i));
        if (r) o.set(i, r);
      }
  }
  const walk = (o, fn) =>
    each(o, (v) => {
      if (v instanceof PDFRef) return fn(v);
      if (v instanceof PDFDict || v instanceof PDFArray) walk(v, fn);
    });
  function hash(a) {
    let x = 0x811c9dc5,
      y = 0x1000193;
    for (let i = 0; i < a.length; i++) {
      x = Math.imul(x ^ a[i], 0x01000193);
      y = Math.imul(y ^ a[i], 0x5bd1e995) + i;
    }
    return a.length + "." + (x >>> 0) + "." + (y >>> 0);
  }
  const same = (a, b) => a.length === b.length && a.every((v, i) => v === b[i]);
  function merge(ctx) {
    const sums = new Map();
    for (let turn = 0; turn < 4; turn++) {
      const first = new Map(),
        swap = new Map();
      for (const [ref, o] of ctx.enumerateIndirectObjects()) {
        if (!(o instanceof PDFRawStream)) continue;
        const d = o.dict;
        // 只合併內容固定的資料：圖片、色彩描述、字型檔
        if (!isImage(o) && !(d.has(N("N")) && !d.has(N("Type"))) && !d.has(N("Length1"))) continue;
        if (!sums.has(o)) sums.set(o, hash(o.contents));
        const key = sums.get(o) + String(d),
          was = first.get(key);
        if (!was) first.set(key, [ref, o]);
        else if (same(was[1].contents, o.contents)) swap.set(ref.tag, was[0]);
      }
      if (!swap.size) return;
      for (const [ref, o] of ctx.enumerateIndirectObjects()) if (!swap.has(ref.tag)) walk(o, (r) => swap.get(r.tag));
      for (const tag of swap.keys()) ctx.delete(PDFRef.of(...tag.split(" ").slice(0, 2).map(Number)));
    }
  }
  function sweep(ctx) {
    const live = new Set(),
      todo = [];
    const mark = (r) => {
      if (live.has(r.tag)) return;
      live.add(r.tag);
      todo.push(r);
    };
    for (const v of Object.values(ctx.trailerInfo)) {
      if (v instanceof PDFRef) mark(v);
      else if (v instanceof PDFDict || v instanceof PDFArray) walk(v, mark);
    }
    while (todo.length) {
      const o = ctx.lookup(todo.pop());
      if (o) walk(o, mark);
    }
    if (live.size < 3) return;
    for (const [ref] of ctx.enumerateIndirectObjects()) if (!live.has(ref.tag)) ctx.delete(ref);
  }

  // ----- 一張圖片 -----
  function scale(ref, w, h, level, shown) {
    let k = Math.min(1, SIDE[level] / Math.max(w, h));
    const at = shown.get(ref.tag);
    if (at && at[0] > 0 && at[1] > 0) k = Math.min(k, Math.max((at[0] / 72) * PPI[level] / w, (at[1] / 72) * PPI[level] / h));
    return k > 0.88 ? 1 : k;
  }
  async function shrink(doc, ref, o, level, shown, masks) {
    const ctx = doc.context,
      d = o.dict,
      w = +str(d, "Width"),
      h = +str(d, "Height"),
      cmyk = isCmyk(d),
      mref = d.get(N("SMask")),
      mask = mref ? d.lookup(N("SMask")) : null;
    if (["ImageMask", "F", "SMaskInData"].some((k) => d.has(N(k))) || get(d, "Mask") instanceof PDFArray) return 0;
    if (mref && (!(mref instanceof PDFRef) || !isImage(mask) || (!cmyk && mask.dict.has(N("Matte"))))) return 0;
    // 舊版壓縮會把遮罩誤存成彩色 JPEG，順便修好
    const broken = mask && parts(mask.dict) === 3,
      weight = o.contents.length + (mask ? mask.contents.length : 0);
    if (weight < 2048 && !broken) return 0;
    const k = scale(ref, w, h, level, shown);
    const tw = Math.max(1, Math.round(w * k)),
      th = Math.max(1, Math.round(h * k));
    if (cmyk) return shrinkCmyk(ctx, ref, o, level, w, h, tw, th);
    const lossless = !filters(d).includes("/DCTDecode"),
      src = await pixels(o);
    if (!src) return 0;
    let made = null,
      out = src.c;
    if (mask) {
      const m = await pixels(mask);
      if (!m) return 0;
      const full = m.g.getImageData(0, 0, m.w, m.h).data;
      if (m.w === w && m.h === h) {
        // 帶著透明度一起縮小，邊緣顏色才不會混到背景
        const im = src.g.getImageData(0, 0, w, h);
        for (let i = 0; i < full.length; i += 4) im.data[i + 3] = full[i];
        if (k < 1) src.g.putImageData(im, 0, 0);
      }
      const mw = Math.max(1, Math.round(m.w * k)),
        mh = Math.max(1, Math.round(m.h * k)),
        small = resize(m.c, mw, mh).getContext("2d", { willReadFrequently: true }).getImageData(0, 0, mw, mh).data,
        a = new Uint8Array(mw * mh);
      for (let i = 0; i < a.length; i++) a[i] = small[i * 4];
      out = resize(src.c, tw, th);
      if (mw === tw && mh === th) fillClear(out, a.slice());
      else {
        const g = out.getContext("2d");
        g.globalCompositeOperation = "destination-over";
        g.fillStyle = "#fff";
        g.fillRect(0, 0, tw, th);
      }
      const was = masks.get(mref.tag);
      made = was && was.w >= mw ? was.s : maskStream(ctx, a, mw, mh, level);
      if (made.contents.length >= mask.contents.length && k === 1 && !broken) made = mask;
      if (!was || was.w < mw) masks.set(mref.tag, { w: mw, s: made });
      m.c.width = 0;
    } else out = resize(src.c, tw, th);
    // 原本就是無失真的平面圖：先試色盤；JPEG 要小一半以上才採用，避免文字邊緣出現雜點
    const flat = lossless && o.contents.length < w * h * 0.2,
      pal = flat && !mask ? flatStream(ctx, out, src.n === 1 ? 1 : 3, d.get(N("ColorSpace"))) : null;
    let bytes = null;
    if (src.n === 1) {
      const p = out.getContext("2d", { willReadFrequently: true }).getImageData(0, 0, tw, th).data,
        a = new Uint8Array(tw * th);
      for (let i = 0; i < a.length; i++) a[i] = p[i * 4];
      bytes = await encodeRaw({ bytes: a, jpeg: false, w: tw, h: th, n: 1, tw, th, quality: QUALITY[level] * 100 }, [a.buffer]);
    }
    const gray = !!bytes;
    if (!bytes) {
      const blob = await new Promise((r) => out.toBlob(r, "image/jpeg", QUALITY[level]));
      if (!blob || blob.type !== "image/jpeg") return 0;
      bytes = new Uint8Array(await blob.arrayBuffer());
    }
    src.c.width = out.width = 0;
    if (pal && pal.contents.length < o.contents.length * 0.97 && pal.contents.length < bytes.length * 2) {
      ctx.assign(ref, pal);
      return 1;
    }
    const better = bytes.length < o.contents.length * (flat && !mask ? 0.5 : 0.97);
    if (better) {
      const nd = d.clone();
      nd.delete(N("DecodeParms"));
      nd.set(N("Width"), PDFNumber.of(tw));
      nd.set(N("Height"), PDFNumber.of(th));
      nd.set(N("Length"), PDFNumber.of(bytes.length));
      nd.set(N("Filter"), N("DCTDecode"));
      // 畫布輸出一律是 RGB；原本的色彩描述能用就保留
      if (gray) nd.set(N("BitsPerComponent"), PDFNumber.of(8));
      else if (src.n !== 3) nd.set(N("ColorSpace"), N("DeviceRGB"));
      ctx.assign(ref, dct(ctx, nd, bytes));
    }
    if (mask && made !== mask && (broken || made.contents.length < mask.contents.length)) ctx.assign(mref, made);
    return better || broken ? 1 : 0;
  }

  window.squeezePdf = async (bytes, { level = 1, step = () => {}, quit = () => false } = {}) => {
    const doc = await PDFDocument.load(bytes, { updateMetadata: false }),
      ctx = doc.context,
      stop = () => {
        if (quit()) throw Error("quit");
      };
    strip(ctx, doc.catalog);
    try {
      await joinFonts(ctx);
    } catch (e) {
      console.warn("字型維持原樣", e);
    }
    merge(ctx);
    sweep(ctx);
    await rest();
    stop();
    let shown = new Map();
    try {
      shown = sizes(doc);
    } catch (e) {
      console.warn("無法計算圖片大小，改用像素上限", e);
    }
    const all = ctx.enumerateIndirectObjects().filter(([, o]) => isImage(o)),
      helper = new Set();
    for (const [, o] of all)
      for (const k of ["SMask", "Mask"]) {
        const r = o.dict.get(N(k));
        if (r instanceof PDFRef) helper.add(r.tag);
      }
    // 頁面效果用的遮罩（ExtGState）不是圖片物件，不受影響
    const list = all.filter(([r]) => !helper.has(r.tag)),
      masks = new Map(),
      cut = new Map(); // CMYK 圖的遮罩 → 縮放比例；同一張遮罩給多張圖用時取最大的
    for (const [ref, o] of list) {
      const m = o.dict.get(N("SMask"));
      if (!(m instanceof PDFRef) || !isCmyk(o.dict) || !isImage(ctx.lookup(m))) continue;
      // 遮罩可能比圖片大得多，用它自己的尺寸換算
      const md = ctx.lookup(m).dict,
        k = md.has(N("Matte"))
          ? scale(ref, +str(o.dict, "Width"), +str(o.dict, "Height"), level, shown)
          : scale(ref, +str(md, "Width"), +str(md, "Height"), level, shown);
      cut.set(m.tag, [m, Math.max(k, cut.get(m.tag)?.[1] || 0)]);
    }
    const total = list.length + cut.size;
    let done = 0,
      seen = 0;
    const going = new Set(),
      one = async (ref, o) => {
        try {
          done += await shrink(doc, ref, o, level, shown, masks);
        } catch (e) {
          console.warn("略過一張圖片", e);
        }
        step(++seen, total);
      };
    try {
      const share = async (job) => {
        going.add(job);
        job.then(() => going.delete(job));
        if (going.size >= CREW) await Promise.race(going);
      };
      for (const [m, k] of cut.values()) {
        const o = ctx.lookup(m),
          job = shrinkMask(ctx, m, o, level, k)
            .catch((e) => console.warn("略過一張遮罩", e))
            .then(() => step(++seen, total));
        if (+str(o.dict, "Width") * +str(o.dict, "Height") < 25e6) await share(job);
        else await job;
        stop();
      }
      for (const [i, [ref, o]] of list.entries()) {
        // CMYK 圖在背景處理，可以幾張同時進行；其他照順序
        const job = one(ref, o);
        // 超大圖很吃記憶體，一次只做一張
        if (isCmyk(o.dict) && +str(o.dict, "Width") * +str(o.dict, "Height") < 25e6) await share(job);
        else await job;
        if (i % 3 === 0) await rest();
        stop();
      }
      while (going.size) {
        await Promise.race(going);
        stop();
      }
    } finally {
      dismiss();
    }
    step(total, total);
    await rest();
    stop();
    merge(ctx);
    sweep(ctx);
    const data = await doc.save({ addDefaultPage: false });
    stop();
    return { data, pages: doc.getPageCount(), images: list.length, done };
  };
})();
