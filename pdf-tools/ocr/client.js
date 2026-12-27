// OCR 共用介面：PdfOcr.read(canvas 或圖片, 進度) → { text, lines }
(() => {
  let worker = null,
    serial = 0;
  const jobs = new Map();
  function open() {
    if (worker) return worker;
    worker = new Worker(new URL("ocr/worker.js", document.baseURI), {
      type: "module",
    });
    worker.onmessage = ({ data }) => {
      if (data.load) {
        for (const j of jobs.values())
          j.say?.("載入辨識模型 " + data.load + " / " + data.total + "，第一次約 27 MB");
        return;
      }
      const j = jobs.get(data.id);
      if (!j) return;
      if (data.at) return j.say?.("辨識第 " + data.at + " / " + data.of + " 行");
      jobs.delete(data.id);
      if (data.error) j.no(Error(data.error));
      else j.ok(data.done);
    };
    worker.onerror = (e) => {
      const list = [...jobs.values()];
      jobs.clear();
      worker?.terminate();
      worker = null;
      for (const j of list)
        j.no(Error("無法啟動文字辨識，請更新瀏覽器後再試。" + (e.message || "")));
    };
    return worker;
  }
  window.PdfOcr = {
    async read(source, say) {
      const image = await createImageBitmap(source),
        id = ++serial;
      return new Promise((ok, no) => {
        jobs.set(id, { ok, no, say });
        open().postMessage({ id, image }, [image]);
      });
    },
    // 結束並釋放記憶體
    close() {
      worker?.terminate();
      worker = null;
      for (const j of jobs.values()) j.no(Error("已取消"));
      jobs.clear();
    },
  };
})();
