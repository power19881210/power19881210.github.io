// 在背景用 PDFium 畫頁面，不佔用操作畫面。只讀需要的段落，大檔不必整份讀進記憶體。
import { init } from "./pdfium.js";
const BLOCK = 1 << 20,
  BUILT_IN = /^(Helvetica|Arial|Times|Courier|Symbol|ZapfDingbats)/i,
  docs = new Map(),
  stop = new Set(),
  line = [];
let w,
  m,
  busy = false,
  since = 0;
const ready = init({}).then((x) => {
    w = x;
    m = x.pdfium;
    w.PDFiumExt_Init();
  }),
  reader = new FileReaderSync(),
  malloc = (n) => m.wasmExports.malloc(n),
  free = (p) => m.wasmExports.free(p),
  tick = () =>
    new Promise((ok) => {
      const c = new MessageChannel();
      c.port1.onmessage = () => (c.port1.close(), ok());
      c.port2.postMessage(0);
    });
// 一次讀 1 MB，最近用過的留著
function block(d, n) {
  let b = d.blocks.get(n);
  if (b) d.blocks.delete(n);
  else {
    const a = n * BLOCK,
      z = Math.min(d.size, a + BLOCK);
    if (d.file) b = new Uint8Array(reader.readAsArrayBuffer(d.file.slice(a, z)));
    else {
      const q = new XMLHttpRequest();
      q.open("GET", d.url + "?a=" + a + "&b=" + z, false);
      q.responseType = "arraybuffer";
      q.send();
      if (q.status !== 200) throw Error("part");
      b = new Uint8Array(q.response);
    }
    if (b.length !== z - a) throw Error("short");
  }
  d.blocks.set(n, b);
  if (d.blocks.size > 24) d.blocks.delete(d.blocks.keys().next().value);
  return b;
}
function openDoc(d) {
  if (d.ptr !== undefined) return d.ptr;
  d.cb = m.addFunction((_, pos, buf, size) => {
    try {
      pos >>>= 0;
      for (let done = 0; done < size; ) {
        const at = pos + done,
          b = block(d, Math.floor(at / BLOCK)),
          off = at % BLOCK,
          n = Math.min(size - done, b.length - off);
        if (n <= 0) throw Error("end");
        m.HEAPU8.set(b.subarray(off, off + n), buf + done);
        done += n;
      }
      return 1;
    } catch {
      d.bad = true;
      return 0;
    }
  }, "iiiii");
  d.access = malloc(12);
  m.setValue(d.access, d.size, "i32");
  m.setValue(d.access + 4, d.cb, "i32");
  m.setValue(d.access + 8, 0, "i32");
  return (d.ptr = w.FPDF_LoadCustomDocument(d.access, ""));
}
function closeDoc(id) {
  const d = docs.get(id);
  if (!d) return;
  docs.delete(id);
  if (d.ptr) w.FPDF_CloseDocument(d.ptr);
  if (d.cb) m.removeFunction(d.cb);
  if (d.access) free(d.access);
}
// 沒有內嵌字型或有表單欄位的頁面，交回原本的引擎，字才不會缺
function suits(page) {
  for (let i = w.FPDFPage_GetAnnotCount(page) - 1; i >= 0; i--) {
    const a = w.FPDFPage_GetAnnot(page, i);
    if (!a) continue;
    const kind = w.FPDFAnnot_GetSubtype(a);
    w.FPDFPage_CloseAnnot(a);
    if (kind === 20) return false;
  }
  const seen = new Set(),
    walk = (count, get, level) => {
      for (let i = 0; i < count; i++) {
        const o = get(i),
          type = w.FPDFPageObj_GetType(o);
        if (type === 1) {
          const f = w.FPDFTextObj_GetFont(o);
          if (seen.has(f)) continue;
          seen.add(f);
          if (w.FPDFFont_GetIsEmbedded(f) === 1) continue;
          const buf = malloc(200);
          w.FPDFFont_GetBaseFontName(f, buf, 200);
          const name = m.UTF8ToString(buf, 199);
          free(buf);
          if (!BUILT_IN.test(name)) return false;
        } else if (type === 5 && level < 6 && !walk(w.FPDFFormObj_CountObjects(o), (k) => w.FPDFFormObj_GetObject(o, k), level + 1)) return false;
      }
      return true;
    };
  return walk(w.FPDFPage_CountObjects(page), (i) => w.FPDFPage_GetObject(page, i), 0);
}
async function draw(j) {
  await ready;
  const d = docs.get(j.doc);
  if (!d) return { no: "doc" };
  d.bad = false;
  const ptr = openDoc(d);
  if (!ptr) return { no: d.bad ? "read" : "doc" };
  const page = w.FPDF_LoadPage(ptr, j.page - 1);
  if (!page) return { no: d.bad ? "read" : "page" };
  let bmp = 0,
    pause = 0,
    begun = false;
  try {
    d.fit ??= new Map();
    if (!d.fit.has(j.page)) d.fit.set(j.page, suits(page));
    if (!d.fit.get(j.page)) return { no: "page" };
    bmp = w.FPDFBitmap_CreateEx(j.w, j.h, 4, 0, 0);
    if (!bmp) return { no: "memory" };
    w.FPDFBitmap_FillRect(bmp, 0, 0, j.w, j.h, 0xffffffff);
    pause = malloc(12);
    m.setValue(pause, 1, "i32");
    m.setValue(pause + 4, pauseFn, "i32");
    m.setValue(pause + 8, 0, "i32");
    since = performance.now();
    // 1 註解、0x10 紅藍對調成網頁的順序
    let state = w.FPDF_RenderPageBitmap_Start(bmp, page, -j.x, -j.y, j.W, j.H, j.turn, 0x11, pause);
    begun = true;
    while (state === 1) {
      await tick();
      if (stop.has(j.job)) return { off: true };
      since = performance.now();
      state = w.FPDF_RenderPage_Continue(page, pause);
    }
    if (state !== 2) return { no: "page" };
    if (d.bad) return { no: "read" };
    const from = w.FPDFBitmap_GetBuffer(bmp),
      data = new ImageData(new Uint8ClampedArray(m.HEAPU8.slice(from, from + j.w * j.h * 4).buffer), j.w, j.h);
    if (!j.pack) return { pic: await createImageBitmap(data) };
    const c = new OffscreenCanvas(j.w, j.h);
    c.getContext("2d").putImageData(data, 0, 0);
    return { blob: await c.convertToBlob({ type: "image/jpeg", quality: 0.85 }) };
  } finally {
    if (begun) w.FPDF_RenderPage_Close(page);
    if (bmp) w.FPDFBitmap_Destroy(bmp);
    if (pause) free(pause);
    w.FPDF_ClosePage(page);
  }
}
let pauseFn = 0;
ready.then(
  () => {
    pauseFn = m.addFunction(() => (performance.now() - since > 25 ? 1 : 0), "ii");
    postMessage({ ready: true });
  },
  () => postMessage({ dead: true }),
);
async function run() {
  if (busy) return;
  busy = true;
  await ready;
  while (line.length) {
    const j = line.shift();
    if (j.close) {
      closeDoc(j.close);
      continue;
    }
    let r;
    try {
      r = stop.has(j.job) ? { off: true } : await draw(j);
    } catch (e) {
      r = { no: "error", why: String(e) };
      // 引擎本身出錯就不再使用
      if (e instanceof WebAssembly.RuntimeError) r.dead = true;
    }
    stop.delete(j.job);
    postMessage({ job: j.job, ...r }, r.pic ? [r.pic] : []);
  }
  busy = false;
}
onmessage = ({ data: j }) => {
  if (j.open) docs.set(j.open, { file: j.file, url: j.url, size: j.size, blocks: new Map() });
  else if (j.swap) {
    const d = docs.get(j.swap);
    if (d) d.file = j.file;
  } else if (j.stop) stop.add(j.stop);
  else {
    line.push(j);
    run();
  }
};
