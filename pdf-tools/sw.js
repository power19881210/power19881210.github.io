const id = "pdf-helper-2.1.0",
  files = [
    "./",
    "./index.html",
    "./app.webmanifest",
    "./icon192.png",
    "./icon512.png",
    "./studio.js",
    "./tools.js?v=52",
    "./word.js?v=52",
    "./ocr/client.js",
    "./ocr/worker.js",
    "./pdf.min.mjs",
    "./pdf.worker.min.mjs",
    "./html2canvas.min.js",
    "./jszip.min.js",
    "./docx-preview.min.js",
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
          let r = await fetch(e.request);
          if (r.ok) return r;
        } catch {}
      }
      return hit || fetch(e.request);
    })(),
  );
};
