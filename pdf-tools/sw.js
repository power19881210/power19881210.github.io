const id = "pdf-helper-3.2.0",
  files = [
    "./",
    "./index.html",
    "./app.webmanifest",
    "./icon192.png",
    "./icon512.png",
    "./studio.js",
    "./tools.js?v=31",
    "./pdf.min.mjs",
    "./pdf.worker.min.mjs",
    "./html2canvas.min.js",
    "./jszip.min.js",
    "./docx-preview.min.js",
    "./tesseract.min.js",
    "./worker.min.js",
    "./tesseract-core-lstm.wasm.js",
    "./eng.traineddata",
    "./chi_tra.traineddata",
    "./xlsx.mini.min.js",
    "./pptxgen.min.js",
  ];
self.oninstall = (e) =>
  e.waitUntil(
    caches
      .open(id)
      .then((c) => c.addAll(files))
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
  e.respondWith(
    (async () => {
      const c = await caches.open(id),
        key = e.request.mode === "navigate" ? "./" : e.request,
        hit = await c.match(key);
      if (e.request.mode === "navigate" || u.pathname.endsWith("/studio.js")) {
        try {
          let r = await fetch(e.request);
          if (r.ok) return r;
        } catch {}
      }
      return hit || fetch(e.request);
    })(),
  );
};
