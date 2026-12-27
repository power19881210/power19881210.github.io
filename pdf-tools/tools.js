(() => {
  const el = (id) => document.getElementById(id),
    source = el("source"),
    start = el("start"),
    status = el("status"),
    words = el("words"),
    images = el("images"),
    render = el("render"),
    tabs = [...document.querySelectorAll("nav button")],
    urls = [];
  const HALT = Symbol("halt");
  let stop = null,
    halted = null;
  const until = (p) => Promise.race([p, halted]);
  let tool = 0,
    base = "",
    busyOcr = false;
  const url = (b) => {
    let u = URL.createObjectURL(b);
    urls.push(u);
    return u;
  };
  function reset() {
    urls.splice(0).forEach((u) => URL.revokeObjectURL(u));
    images.replaceChildren();
    el("export").hidden = el("ready").hidden = true;
    words.value = status.textContent = "";
    start.disabled = !source.files.length;
  }
  const look = el("look"),
    HINTS = {
      layout:
        "保留表格、直排、圖片、字級與對齊，每頁對應一頁。圖形會變成圖片。掃描檔會認出表格框線，但不保留照片和底色。沒有框線的表格和複雜版面，請開啟後核對。",
      image: "每頁變成一張圖片放進 Word，外觀不變，但文字不能修改或搜尋。",
      plain: "只取出段落文字，可在下方校對後再下載。不保留表格與圖片。",
    };
  function show() {
    const word = tool === 2,
      way = word ? look.value : "plain";
    el("lookBox").hidden = !word;
    el("strategy").hidden = way === "image";
    el("hint").textContent = word
      ? HINTS[way]
      : "繁體中文與英文。若同頁混有文字與掃描圖，請選每頁都用 OCR。公式、手寫字與表格需人工核對。";
  }
  look.onchange = () => {
    reset();
    show();
  };
  tabs.forEach(
    (b, i) =>
      (b.onclick = () => {
        if (tool === i) return;
        tool = i;
        tabs.forEach((t, k) => t.setAttribute("aria-pressed", k === i));
        el("compress").hidden = !!i;
        el("intro").hidden = el("convert").hidden = !i;
        source.value = "";
        reset();
        source.accept = i === 3 ? ".docx" : ".pdf,.jpg,.jpeg,.png,.webp";
        el("intro").firstElementChild.textContent = [
          "",
          "OCR 文字辨識",
          "PDF／圖片轉 Word",
          "Word 轉圖片",
        ][i];
        el("intro").lastElementChild.textContent =
          i === 3
            ? "選擇 .docx，可下載圖片版 PDF。預覽後下載 PNG。字型及自動分頁可能與 Word 不同，長頁可在原檔插入分頁符號。"
            : i === 2
              ? "支援 PDF、JPG、PNG、WebP。"
              : "支援 PDF、JPG、PNG、WebP。輸出可編輯的段落文字，不保留原始圖表與排版。";
        el("options").hidden = i === 3;
        el("strategy").value = i === 1 ? "ocr" : "auto";
        show();
        start.textContent = ["", "開始辨識", "轉換成 Word", "產生 PNG 圖片"][i];
      }),
  );
  el("halt").onclick = () => {
    status.textContent = "正在取消…";
    stop?.();
  };
  source.onchange = reset;
  el("strategy").onchange = reset;
  function link(parent, blob, name, title) {
    let a = document.createElement("a");
    a.href = url(blob);
    a.download = name;
    a.textContent = title;
    parent.append(a);
    return a;
  }
  const pages = () => words.value.split(/\n---\n/);
  async function wordBlob() {
    const z = new JSZip(),
      add = (name, data) => z.file(name, data, { createFolders: false }),
      esc = (s) =>
        s
          .replace(/[\x00-\x08\x0b-\x1f]/g, "")
          .replaceAll("&", "&amp;")
          .replaceAll("<", "&lt;")
          .replaceAll(">", "&gt;");
    add(
      "[Content_Types].xml",
      '<Types xmlns="http://schemas.openxmlformats.org/package/2006/content-types"><Default Extension="rels" ContentType="application/vnd.openxmlformats-package.relationships+xml"/><Override PartName="/word/document.xml" ContentType="application/vnd.openxmlformats-officedocument.wordprocessingml.document.main+xml"/></Types>',
    );
    add(
      "_rels/.rels",
      '<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships"><Relationship Id="rId1" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/officeDocument" Target="word/document.xml"/></Relationships>',
    );
    const body = pages()
      .map((p) =>
        p
          .split("\n")
          .map(
            (s) =>
              '<w:p><w:pPr><w:spacing w:after="0"/></w:pPr><w:r><w:t xml:space="preserve">' +
              esc(s) +
              "</w:t></w:r></w:p>",
          )
          .join(""),
      )
      .join('<w:p><w:r><w:br w:type="page"/></w:r></w:p>');
    add(
      "word/document.xml",
      '<w:document xmlns:w="http://schemas.openxmlformats.org/wordprocessingml/2006/main"><w:body>' +
        body +
        '<w:sectPr><w:pgSz w:w="11906" w:h="16838"/></w:sectPr></w:body></w:document>',
    );
    return z.generateAsync({
      type: "blob",
      mimeType:
        "application/vnd.openxmlformats-officedocument.wordprocessingml.document",
    });
  }
  function save(blob, ext) {
    let a = document.createElement("a");
    a.href = url(blob);
    a.download = base + ext;
    a.click();
  }
  el("word").href = "#";
  el("word").onclick = async (e) => {
    e.preventDefault();
    save(await wordBlob(), ".docx");
  };
  el("txt").onclick = () =>
    save(new Blob(["\ufeff", words.value], { type: "text/plain" }), ".txt");
  async function read(image, label) {
    busyOcr = true;
    status.textContent = label;
    const r = await until(
      PdfOcr.read(image, (t) => (status.textContent = label + " · " + t)),
    );
    return r.text.trim();
  }
  async function pdfText(file) {
    const pdf = await import("./pdf.min.mjs");
    pdf.GlobalWorkerOptions.workerSrc = "./pdf.worker.min.mjs";
    const doc = await pdf.getDocument({
        data: await file.arrayBuffer(),
        isEvalSupported: false,
        useSystemFonts: true,
        cMapUrl: new URL("cmaps/", document.baseURI).href,
        cMapPacked: true,
      }).promise,
      rows = [],
      how = el("strategy").value;
    try {
      for (let i = 1; i <= doc.numPages; i++) {
        const page = await until(doc.getPage(i)),
          label = "第 " + i + " / " + doc.numPages + " 頁";
        status.textContent = label;
        let text = "";
        if (how !== "ocr") {
          const items = (await page.getTextContent()).items;
          text = items
            .map((t) => (t.str || "") + (t.hasEOL ? "\n" : ""))
            .join("")
            .trim();
        }
        if (
          how === "ocr" ||
          (how === "auto" &&
            (!text || text.includes("�") || /^\d{1,4}$/.test(text)))
        ) {
          const box = page.getViewport({ scale: 1 }),
            viewport = page.getViewport({
              scale: Math.min(3, 2500 / Math.max(box.width, box.height)),
            }),
            c = document.createElement("canvas");
          c.width = Math.ceil(viewport.width);
          c.height = Math.ceil(viewport.height);
          await until(
            page.render({ canvasContext: c.getContext("2d"), viewport })
              .promise,
          );
          text = await read(c, label);
          c.width = 0;
        }
        rows.push(text);
        page.cleanup();
      }
    } finally {
      await doc.destroy();
    }
    return rows;
  }
  async function pictures(f) {
    await docx.renderAsync(await f.arrayBuffer(), render, render, {
      inWrapper: true,
      ignoreLastRenderedPageBreak: false,
      useBase64URL: true,
      renderAltChunks: false,
    });
    await document.fonts.ready;
    await Promise.all(
      [...render.querySelectorAll("img")].map((i) =>
        i.decode().catch(() => {}),
      ),
    );
    const list = [...render.querySelectorAll("section.docx")],
      zip = new JSZip(),
      pdf = await PDFLib.PDFDocument.create();
    if (!list.length) throw Error("empty");
    for (let [i, node] of list.entries()) {
      status.textContent = "正在產生圖片 " + (i + 1) + " / " + list.length;
      let h = node.scrollHeight,
        w = node.scrollWidth,
        scale = Math.min(2, 14000 / h, Math.sqrt(14000000 / (w * h)));
      await until(new Promise((r) => setTimeout(r)));
      const c = await html2canvas(node, {
        backgroundColor: "#fff",
        scale,
        width: w,
        height: h,
        logging: false,
        onclone: (_, n) => {
          n.style.boxShadow = "none";
          n.style.overflow = "visible";
        },
      });
      const image = await pdf.embedPng(c.toDataURL()),
        ww = w * 0.75,
        hh = h * 0.75;
      pdf.addPage([ww, hh]).drawImage(image, { width: ww, height: hh });
      const blob = await new Promise((r) => c.toBlob(r, "image/png"));
      c.width = 0;
      if (!blob) throw Error("size");
      let name = base + "-" + String(i + 1).padStart(3, "0") + ".png";
      zip.file(name, blob);
      let img = new Image();
      img.alt = "第 " + (i + 1) + " 張";
      img.src = url(blob);
      images.append(img);
      link(images, blob, name, "下載第 " + (i + 1) + " 張 PNG");
    }
    images.prepend(
      link(
        images,
        new Blob([await pdf.save()], { type: "application/pdf" }),
        base + ".pdf",
        "下載 PDF（圖片版）",
      ),
    );
    if (list.length > 1)
      images.prepend(
        link(
          images,
          await zip.generateAsync({ type: "blob" }),
          base + ".zip",
          "全部下載 ZIP",
        ),
      );
    status.textContent =
      "共產生 " + list.length + " 張圖片，請核對分頁與字型。";
  }
  start.onclick = async () => {
    let f = source.files[0];
    if (!f) return;
    reset();
    base = f.name.replace(/\.[^.]+$/, "");
    const controls = [source, start, look, el("strategy"), ...tabs];
    controls.forEach((c) => (c.disabled = true));
    status.textContent = "正在讀取…";
    halted = new Promise((_, no) => (stop = () => no(HALT)));
    halted.catch(() => {});
    el("halt").hidden = false;
    try {
      if (tool === 3) return await pictures(f);
      if (tool === 2 && look.value !== "plain") {
        const r = await PdfWord.make(f, {
            look: look.value,
            how: el("strategy").value,
            say: (t) => (status.textContent = "正在轉換" + t),
            until,
            read: (image, label) => {
              busyOcr = true;
              return until(
                PdfOcr.read(image, (t) => (status.textContent = label + " · " + t)),
              );
            },
          }),
          a = el("docx");
        a.href = url(r.blob);
        a.download = base + ".docx";
        el("ready").hidden = false;
        status.textContent =
          "已轉換 " +
          r.pages +
          " 頁" +
          (r.tables ? "，其中有 " + r.tables + " 個表格" : "") +
          (r.ocr ? "，" + r.ocr + " 頁用 OCR 辨識，請核對文字" : "") +
          "。";
        return;
      }
      const rows = /\.pdf$/i.test(f.name)
        ? await pdfText(f)
        : [await read(f, "圖片辨識")];
      words.value = rows.join("\n---\n");
      el("export").hidden = !rows.some(Boolean);
      status.textContent = el("export").hidden
        ? "未取得文字，請改用清晰圖片或每頁 OCR。"
        : "已處理 " + rows.length + " 頁，請校對後下載。";
    } catch (e) {
      if (e === HALT) {
        reset();
        status.textContent = "已取消，原檔沒有變更。";
        return;
      }
      console.error(e);
      status.textContent =
        e.name === "PasswordException"
          ? "請先解鎖 PDF。"
          : "轉換失敗，請確認檔案格式及網路連線，或拆成較小的檔案。";
    } finally {
      stop = null;
      el("halt").hidden = true;
      controls.forEach((c) => (c.disabled = false));
      render.replaceChildren();
      if (busyOcr) {
        PdfOcr.close();
        busyOcr = false;
      }
    }
  };
})();
