const id = "pdf-helper-3.10",
  files = [
    "./",
    "./index.html",
    "./app.webmanifest",
    "./icon192.png",
    "./icon512.png",
    "./studio.js",
    "./tools.js?v=53",
    "./word.js?v=54",
    "./squeeze.js?v=3",
    "./jpeg.worker.js",
    "./pdf.image_decoders.min.mjs",
    "./qrcode.js",
    "./bpmf/data.txt",
    "./qpdf/worker.js",
    "./qpdf/qpdf.js",
    "./qpdf/qpdf.wasm",
    "./ocr/client.js",
    "./ocr/worker.js",
    "./pdf.min.mjs",
    "./pdf.worker.min.mjs",
    "./pdfium/worker.js",
    "./pdfium/pdfium.js",
    "./pdfium/pdfium.wasm",
    "./html2canvas.min.js",
    "./jszip.min.js",
    "./docx-preview.min.js",
    "./xlsx.mini.min.js",
    "./pptxgen.min.js",
  ].concat(
    // 沒有內嵌中文字型的 PDF 需要的字碼表
    `90ms-RKSJ-H 90ms-RKSJ-V 90msp-RKSJ-H 90msp-RKSJ-V Adobe-CNS1-0 Adobe-CNS1-1 Adobe-CNS1-2 Adobe-CNS1-3
    Adobe-CNS1-4 Adobe-CNS1-5 Adobe-CNS1-6 Adobe-CNS1-UCS2 Adobe-GB1-UCS2 Adobe-Japan1-UCS2 B5-H B5-V
    B5pc-H B5pc-V CNS-EUC-H CNS-EUC-V CNS1-H CNS1-V CNS2-H CNS2-V
    ETHK-B5-H ETHK-B5-V ETen-B5-H ETen-B5-V ETenms-B5-H ETenms-B5-V GB-EUC-H GB-EUC-V
    GBK-EUC-H GBK-EUC-V GBK2K-H GBK2K-V GBKp-EUC-H GBKp-EUC-V GBpc-EUC-H GBpc-EUC-V
    H HKscs-B5-H HKscs-B5-V UniCNS-UCS2-H UniCNS-UCS2-V UniCNS-UTF16-H UniCNS-UTF16-V UniCNS-UTF32-H
    UniCNS-UTF32-V UniCNS-UTF8-H UniCNS-UTF8-V UniGB-UCS2-H UniGB-UCS2-V UniGB-UTF16-H UniGB-UTF16-V UniGB-UTF32-H
    UniGB-UTF32-V UniGB-UTF8-H UniGB-UTF8-V UniJIS-UCS2-H UniJIS-UCS2-HW-H UniJIS-UCS2-HW-V UniJIS-UCS2-V UniJIS-UTF16-H
    UniJIS-UTF16-V V`
      .split(/\s+/)
      .map((n) => "./cmaps/" + n + ".bcmap"),
  );
self.oninstall = (e) =>
  e.waitUntil(
    caches
      .open(id)
      // 略過瀏覽器暫存，避免把舊檔存進新版
      .then((c) =>
        c.addAll(files.map((f) => new Request(f, { cache: "no-cache" }))),
      )
      .then(() => self.skipWaiting()),
  );
self.onactivate = (e) =>
  e.waitUntil(
    caches
      .keys()
      .then((keys) =>
        Promise.all(
          keys
            .filter((k) => /^(yuhung-pdf|pdf-helper)-/.test(k) && k !== id)
            .map((k) => caches.delete(k)),
        ),
      )
      .then(() => clients.claim()),
  );
self.onfetch = (e) => {
  let u = new URL(e.request.url);
  if (e.request.method !== "GET" || !u.href.startsWith(self.registration.scope))
    return;
  // 辨識模型較大，第一次用到才下載，之後留在這台裝置
  if (/\/ocr\/(?!client|worker)/.test(u.pathname)) {
    e.respondWith(
      caches.open("ocr-v6-small").then(async (c) => {
        const old = await c.match(e.request);
        if (old) return old;
        const r = await fetch(e.request);
        // 空間不足存不下時，仍要讓這次辨識能用
        if (r.ok) e.waitUntil(c.put(e.request, r.clone()).catch(() => {}));
        return r;
      }),
    );
    return;
  }
  e.respondWith(
    (async () => {
      const c = await caches.open(id),
        key = e.request.mode === "navigate" ? "./" : e.request,
        hit = await c.match(key);
      if (e.request.mode === "navigate" || u.pathname.endsWith("/studio.js")) {
        try {
          // 網站允許暫存十分鐘，這裡每次都確認有沒有新版
          let r = await fetch(u.href, { cache: "no-cache" });
          if (r.ok) return r;
        } catch {}
      }
      return hit || fetch(e.request);
    })(),
  );
};
