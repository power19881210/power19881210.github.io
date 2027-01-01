(() => {
  const E = (id) => document.getElementById(id),
    desk = E("desk"),
    main = document.querySelector("main"),
    stage = E("stage"),
    ink = E("ink"),
    foot = E("foot"),
    color = E("shade"),
    weight = E("weight"),
    num = E("num"),
    sheet = E("sheet"),
    file = E("openFile");
  let doc,
    source,
    pages = [],
    pos = 0,
    zoom = "width",
    mode = "read",
    history = [],
    future = [],
    pending = null,
    serial = 0,
    dirty = false,
    locked = false,
    version = 0,
    toc = [],
    clips = [], // 附件
    uidN = 0,
    extra = new Set(), // 多選時，sel 以外的物件
    multi = false,
    guides = [],
    plot = null, // 多點測量進行中的圖形
    typing = null, // 正在頁面上輸入的文字
    content = false, // 編輯內容模式，屬於 select 的延伸
    unit = { f: 0.1, name: "cm" }; // f：紙上 1 毫米代表多少單位
  try {
    const u = JSON.parse(sessionStorage.getItem("pdf-unit"));
    if (u?.f > 0 && u.name) unit = { f: +u.f, name: String(u.name).slice(0, 6) };
  } catch {}
  const cur = () => pages[pos],
    say = (s) => {
      foot.removeAttribute("title");
      foot.textContent = s;
      if (typeof s !== "string" || !s.endsWith("使用方向鍵翻頁或滑動檢視。")) return;
      const line = document.createElement("span");
      line.style.cssText = "min-width:0;max-width:100%;overflow:hidden;text-overflow:ellipsis;white-space:nowrap";
      line.textContent = foot.title = s;
      foot.replaceChildren(line);
      fitReadingHint();
    },
    buttons = [...desk.querySelectorAll("[data-tool]")];
  function fitReadingHint() {
    const line = foot.firstElementChild;
    if (!line || !foot.title || !foot.clientWidth) return;
    line.textContent = foot.title;
    if (line.scrollWidth > line.clientWidth)
      line.textContent = foot.title.replace("使用方向鍵翻頁或滑動檢視。", "方向鍵翻頁或滑動");
    if (line.scrollWidth > line.clientWidth)
      line.textContent = foot.title.includes("%") ? foot.title.split("%")[0].replaceAll("　", " ") + "%" : "方向鍵翻頁";
  }
  new ResizeObserver(fitReadingHint).observe(foot);
  // 進度視窗：耗時工作共用。begin() 開始，step() 回報並讓畫面更新，按取消會丟出 STOP。
  const jobBox = E("job3"),
    STOP = Symbol("stop");
  let job = null,
    lastRest = 0;
  function begin(title = "處理中") {
    if (job) return () => {};
    const t = (job = { off: false });
    t.stopped = new Promise((_, no) => {
      t.stop = () => {
        if (t.committing) return;
        t.off = true;
        E("jobStop").disabled = true;
        E("jobText").textContent = "正在取消…";
        no(STOP);
      };
    });
    t.stopped.catch(() => {});
    E("jobTitle").textContent = title;
    E("jobText").textContent = "準備中…";
    E("jobStop").disabled = false;
    E("jobBar").removeAttribute("value");
    const timer = setTimeout(() => job === t && jobBox.showModal(), 450);
    return () => {
      clearTimeout(timer);
      if (job !== t) return;
      job = null;
      if (jobBox.open) jobBox.close();
    };
  }
  E("jobStop").onclick = () => job?.stop();
  jobBox.oncancel = (e) => {
    e.preventDefault();
    job?.stop();
  };
  const until = (p) => (job ? Promise.race([p, job.stopped]) : p);
  const rest = () =>
    new Promise((ok) => {
      const c = new MessageChannel();
      c.port1.onmessage = () => {
        c.port1.close();
        ok();
      };
      c.port2.postMessage(0);
    });
  function progress(n, total, text) {
    if (!job || job.off) return;
    E("jobText").textContent = text;
    if (total) {
      E("jobBar").max = total;
      E("jobBar").value = n;
    } else E("jobBar").removeAttribute("value");
  }
  async function step(n, total, text) {
    if (job?.off) throw STOP;
    progress(n, total, text);
    if (job) say(text);
    if (performance.now() - lastRest > 50) {
      await rest();
      lastRest = performance.now();
    }
    if (job?.off) throw STOP;
  }
  function toggle(on) {
    desk.hidden = !on;
    main.hidden = on;
    document.body.style.overflow = on ? "hidden" : "";
    if (on && doc) show();
  }
  // 開著文件時，壓縮與轉檔直接用目前的內容，不必重新選檔
  E("other").onclick = async () => {
    let f;
    if (doc && !locked) {
      endType();
      await work(async () => {
        f = new File([await make(pages)], base() + ".pdf", { type: "application/pdf" });
      }, "帶入目前的文件");
      if (!f) return;
    }
    toggle(false);
    if (!f) return;
    const put = new DataTransfer();
    put.items.add(f);
    document.querySelectorAll("nav button")[0].click();
    // 壓縮與轉檔各有一個選檔欄位，兩邊都帶入
    for (const id of ["file", "source"]) {
      const box = document.getElementById(id);
      box.files = put.files;
      box.dispatchEvent(new Event("change"));
    }
  };
  E("backEdit").onclick = () => toggle(true);
  toggle(true);
  E("openBtn").onclick = E("startEdit").onclick = () => file.click();
  // 手機檔案選擇器會把舊版專案檔變成灰色，因此不限制類型
  if (/Android|iPhone|iPad/.test(navigator.userAgent)) file.accept = "";
  file.onchange = async () => {
    let fs = [...file.files];
    file.value = "";
    for (let f of fs) if ((await open(f)) === false) break;
    after4();
  };
  desk.ondrop = async (e) => {
    e.preventDefault();
    e.stopPropagation();
    const fs = [...e.dataTransfer.files],
      // 拖進來的檔案也記住位置，之後能直接存回去
      from = hostK
        ? []
        : [...e.dataTransfer.items]
            .filter((x) => x.kind === "file")
            .map((x) => x.getAsFileSystemHandle?.().catch(() => null));
    // 圖片拖到頁面上就加入該頁
    if (doc && !locked && fs.length && fs.every(isPicture)) {
      const r = ink.getBoundingClientRect(),
        on3 =
          e.clientX >= r.left &&
          e.clientX <= r.right &&
          e.clientY >= r.top &&
          e.clientY <= r.bottom;
      return dropImages(fs, on3 ? point(e) : null);
    }
    for (let [i, f] of fs.entries()) {
      const h = await from[i];
      if (h?.kind === "file") f = await heldK(h, f);
      if ((await open(f)) === false) break;
    }
  };
  desk.ondragover = (e) => {
    e.preventDefault();
    e.stopPropagation();
  };
  async function open(f) {
    if (!f || locked) return;
    locked = true;
    desk.inert = true;
    say("讀取中…");
    const end = begin("開啟文件");
    let got;
    try {
      await step(0, 0, "讀取 " + f.name);
      const packed = await isProject(f);
      got = packed ? await readProject(f) : await loadPdf(f, true);
      serial++;
      hold();
      active = docs.length;
      ({ doc, source, pages, pos, extras, bank, toc, clips } = got);
      tocAt = clipAt = -1;
      got = null;
      history = [];
      future = [];
      dirty = false;
      zoom = "page";
      hold();
      docs[active].disk = f.disk3;
      resetUI();
      drawTabs();
      E("viewbar").hidden = E("workspace").hidden = false;
      rail.hidden = innerWidth < 800;
      E("titleFile").textContent = source.name;
      E("introEdit").hidden = true;
      stage.hidden = E("editTools").hidden = E("saveEdit").disabled = E("keep3").disabled = false;
      E("saveProj").disabled = false;
      tool("read");
      end();
      await show();
      // 這兩件事要讀整份檔案，等畫面出來再做
      setTimeout(() => {
        copySoon(f);
        if (!packed) setTimeout(() => keepRecent(f), 1500);
      }, 400);
    } catch (e) {
      if (e === STOP) {
        say("已取消開啟。");
        return false;
      }
      if (e.name === "PasswordException")
        setTimeout(() => askPassword(f, open), 60);
      else console.error(e);
      say(
        e.name === "PasswordException"
          ? "這份檔案有密碼，請輸入密碼。"
          : e.notice || "無法讀取，請確認是有效的 PDF 或重新整理網頁。",
      );
    } finally {
      end();
      locked = false;
      desk.inert = false;
    }
  }
  // 由磁碟開啟的檔案，顯示後才在背景複製一份到記憶體；原檔之後被改寫也不受影響
  const copies = new WeakMap(),
    copying = new Set(),
    solid = (f) => copies.get(f) || f;
  function copyLater(f) {
    if (copies.has(f) || !(f.disk3?.handle || late.has(f))) return;
    const job9 = (late.has(f)
      ? whole(f)
      : f.arrayBuffer().then((b) => copied(f, new File([b], f.name, { type: f.type, lastModified: f.lastModified })))
    )
      .catch((e) => console.warn(e))
      .finally(() => copying.delete(job9));
    copying.add(job9);
  }
  // 很大的檔案不先複製，存檔或編輯需要時才做，免得佔滿記憶體
  function copySoon(f) {
    if (f.size < 15e7) copyLater(f);
  }
  function copied(f, x) {
    copies.set(f, x);
    swapEng(f, x);
    return x;
  }
  // 安裝版：檔案還在磁碟上，要哪一段先讀哪一段，整份在背景慢慢拿。
  // 看起來像一般 File；真的需要整份時用 whole()
  const late = new WeakMap();
  function lateFile(name, size, url, full) {
    const f = new File([], name, { type: "application/pdf" });
    // PDF.js 會同時讀取很多分散的頁面索引，合併跨 WebView 的小請求。
    let pending = [], alarm, batchOK = size >= 64 * 1024 * 1024;
    async function single(a, b) {
      const r = await fetch(url + "?a=" + a + "&b=" + b);
      if (!r.ok) throw Error("part");
      const x = await r.arrayBuffer();
      if (x.byteLength !== b - a) throw Error("short");
      return x;
    }
    async function drain() {
      clearTimeout(alarm);
      const list = pending;
      pending = [];
      if (list.length > 1 && batchOK) {
        try {
          const r = await fetch(url + "?ranges=" + list.map(q => q.a + "-" + q.b).join(","));
          if (!r.ok) throw Error("batch");
          const data = await r.arrayBuffer();
          if (data.byteLength !== list.reduce((n,q) => n + q.b - q.a, 0)) throw Error("short");
          let pos = 0;
          for (const q of list) {
            const end = pos + q.b - q.a;
            q.resolve(data.slice(pos, end));
            pos = end;
          }
          return;
        } catch { batchOK = false; }
      }
      for (const q of list) single(q.a, q.b).then(q.resolve, q.reject);
    }
    function part(a, b) {
      if (!batchOK || b - a !== 65536) return single(a, b);
      return new Promise((resolve, reject) => {
        pending.push({a,b,resolve,reject});
        if (pending.length === 1) alarm = setTimeout(drain, 0);
        if (pending.length === 32) drain();
      });
    }
    Object.defineProperties(f, {
      size: { value: size },
      slice: {
        value: (a = 0, b = size) => ({
          arrayBuffer: () => (copies.has(f) ? copies.get(f).slice(a, b).arrayBuffer() : part(a, Math.min(b, size))),
        }),
      },
      arrayBuffer: { value: async () => (await whole(f)).arrayBuffer() },
      partUrl: { value: url },
    });
    late.set(f, { full });
    return f;
  }
  async function whole(f) {
    if (copies.has(f) || !late.has(f)) return solid(f);
    const l = late.get(f);
    l.got ??= l.full().then(
      (x) => copied(f, x),
      (e) => {
        l.got = null;
        throw e;
      },
    );
    return l.got;
  }
  // 首次選檔時通常還在看首頁，先載入本機解析器。
  if (window.chrome?.webview) setTimeout(() => { if (!doc && !locked) import("./pdf.min.mjs").catch(() => {}); }, 100);
  async function pdfDoc(f, opening = null) {
    const lib = await import("./pdf.min.mjs");
    lib.GlobalWorkerOptions.workerSrc = "./pdf.worker.min.mjs";
    // 大檔不整份讀完才顯示，需要哪一段才讀哪一段
    let from = {};
    if (f.size > 4e6) {
      const pipe = new lib.PDFDataRangeTransport(f.size, null);
      // PDF.js 可能把連續區段合成一個大請求，桌面橋接每次最多 64 MiB。
      const block = 8 * 1024 * 1024;
      let stopped = false;
      pipe.abort = () => { stopped = true; };
      pipe.requestDataRange = async (a, b) => {
        try {
          let bytes = b - a > block ? new Uint8Array(b - a) : null;
          for (let at = a; at < b; at += block) {
            if (stopped || opening?.owner?.off) return;
            const end = Math.min(b, at + block);
            const chunk = new Uint8Array(await solid(f).slice(at, end).arrayBuffer());
            if (stopped) return;
            if (chunk.length !== end - at) throw Error("short read");
            if (bytes) bytes.set(chunk, at - a);
            else bytes = chunk;
            if (opening?.active && job && job === opening.owner) {
              opening.bytes += chunk.length;
              if (performance.now() - (opening.last || 0) > 80) {
                opening.last = performance.now();
                progress(0, 0, opening.label + "　已讀取 " + (opening.bytes / 1048576).toFixed(1) + " MiB");
              }
            }
          }
          if (!stopped) pipe.onDataRange(a, bytes);
        } catch (e) {
          if (stopped) return;
          const error = notice("讀取失敗，請確認原檔仍可存取後重新開啟。");
          console.warn(e);
          if (opening?.active) opening.reject(error);
          else say(error.notice);
        }
      };
      from = { range: pipe, rangeChunkSize: 1 << 16, disableAutoFetch: true, disableStream: true };
    } else from.data = await until(solid(f).arrayBuffer());
    const task = lib.getDocument({
      ...from,
      isEvalSupported: false,
      fontExtraProperties: true, // 保留字型資料，編輯原有文字時要用
      useSystemFonts: true,
      cMapUrl: new URL("cmaps/", document.baseURI).href,
      cMapPacked: true,
    });
    try {
      return joinEng(await until(opening ? Promise.race([task.promise, opening.failed]) : task.promise), f);
    } catch (e) {
      task.destroy();
      if (e?.name === "PasswordException")
        throw Object.assign(Error("「" + f.name + "」有密碼，請先單獨開啟並另存，再加進來。"), {
          name: e.name,
        });
      throw e;
    }
  }
  async function loadPdf(f, editable) {
    const state = { owner: job, active: true, bytes: 0, label: "讀取文件結構" };
    state.failed = new Promise((_, reject) => { state.reject = reject; });
    let d;
    try {
      if (f.size > 4e6) await step(0, 0, state.label + "（" + Math.round(f.size / 1e6) + " MB）…");
      d = await pdfDoc(f, state);
      return await until(Promise.race([finishLoad(f, editable, d, state), state.failed]));
    } catch (e) {
      if (d) d.destroy().catch(() => {});
      throw e;
    } finally {
      state.active = false;
      state.owner = null;
    }
  }
  async function finishLoad(f, editable, d, state) {
    let box;
    if (editable)
      try {
        state.label = "檢查附件與可編輯資料";
        await step(0, 0, state.label + "…");
        box = (await until(d.getAttachments())) || {};
        const data = Object.values(box || {}).find((x) => x.filename === DATA);
        if (data) {
          const got = await readProject(new Blob([data.content]));
          d.destroy();
          return got;
        }
      } catch (e) {
        if (e === STOP) throw e;
        console.warn(e); // 編輯資料無法使用時，當作一般 PDF 開啟
      }
    state.label = "讀取書籤（共 " + d.numPages + " 頁）";
    await step(0, 0, state.label + "…");
    const list = Array.from({ length: d.numPages }, (_, i) => ({
      i: i + 1,
      r: 0,
      marks: [],
      uid: ++uidN,
    }));
    return {
      doc: d,
      source: f,
      pages: list,
      toc: await readToc(d, list),
      clips: await readClips(d, box),
      pos: 0,
      extras: [],
      bank: [],
    };
  }

  // 可編輯版 PDF：一般 PDF 加上附件 DATA（ZIP，內含 project.json、用到的原始 PDF、插入圖片與題庫圖片）。
  // 舊版 .pdfproj／.yhpdf 是同一份 ZIP，仍可開啟。
  const DATA = "pdf-helper-edit.zip";
  const PROJECT = 1,
    notice = (s) => Object.assign(Error(s), { notice: s });
  async function isProject(f) {
    const b = new Uint8Array(await f.slice(0, 4).arrayBuffer());
    return b[0] === 80 && b[1] === 75 && b[2] === 3 && b[3] === 4;
  }
  const pngOf = async (im) => {
    if (im.blob) return im.blob;
    let c = im;
    if (!(im instanceof HTMLCanvasElement)) {
      c = mk(im.naturalWidth || im.width, im.naturalHeight || im.height);
      c.getContext("2d").drawImage(im, 0, 0);
    }
    const b = await new Promise((r) => c.toBlob(r));
    if (!b) throw Error("PNG");
    return b;
  };
  async function writeProject(asBytes = false) {
    const zip = new JSZip(),
      quiz = bank.slice(),
      files = [],
      images = [],
      index = (list, x) =>
        list.includes(x) ? list.indexOf(x) : list.push(x) - 1;
    const data = {
      app: "pdf-helper",
      version: PROJECT,
      name: source.name,
      pos,
      pages: pages.map((p) => ({
        f: index(files, p.file || source),
        i: p.i,
        r: p.r,
        crop: p.crop || null,
        stock: p.stock || null,
        marks: p.marks.map((m) =>
          m.im
            ? { ...m, im: index(images, m.im) }
            : m.type === "link" && m.to
              ? { ...m, to: pages.findIndex((q) => q.uid === m.to) }
              : m,
        ),
      })),
      files: files.map((f) => f.name),
      images: images.length,
      clips: clips.map((c) => ({ name: c.name, type: c.type, note: c.note })),
      bank: quiz.length,
      toc: toc
        .map((b) => ({ t: b.t, l: b.l, n: pages.findIndex((p) => p.uid === b.u) }))
        .filter((b) => b.n >= 0),
    };
    const total = files.length + images.length + quiz.length;
    let n = 0;
    for (const [i, f] of files.entries()) {
      await step(n++, total, "加入原始文件 " + f.name);
      zip.file("source/" + i + ".pdf", await until(whole(f)));
    }
    for (const [dir, list] of [
      ["image/", images],
      ["bank/", quiz],
    ])
      for (const [i, im] of list.entries()) {
        await step(n++, total, "加入圖片 " + (n - files.length));
        zip.file(dir + i, await pngOf(im));
      }
    clips.forEach((c, i) => zip.file("clip/" + i, c.data));
    for (const name of new Set(pages.flatMap((p) => p.marks.flatMap((m) => (m.cells ? m.st.map((s) => s.f) : [])))))
      if (faceTab.has(name)) zip.file("font/" + name, faceTab.get(name).data);
    zip.file("project.json", JSON.stringify(data));
    return until(
      zip.generateAsync(
        { type: asBytes ? "uint8array" : "blob", mimeType: "application/x-pdfproj" },
        (m) =>
          progress(m.percent, 100, "打包編輯資料 " + Math.round(m.percent) + "%"),
      ),
    );
  }
  async function readProject(f) {
    let zip, data;
    try {
      zip = await until(JSZip.loadAsync(f));
      data = JSON.parse(await zip.file("project.json").async("string"));
    } catch (e) {
      if (e === STOP) throw e;
      throw notice("無法讀取這個檔案，請確認是 PDF 或檔案沒有損壞。");
    }
    if (!["pdf-helper", "yuhung-pdf"].includes(data?.app))
      throw notice("無法讀取這個檔案，請確認是 PDF 或檔案沒有損壞。");
    if (!(data.version <= PROJECT))
      throw notice("這個檔案來自較新的版本，請先更新程式再開啟。");
    const files = [],
      loaded = [],
      images = [],
      quiz = [],
      total = data.files.length + data.images + data.bank;
    let n = 0;
    try {
      const part = async (path) => {
        const x = zip.file(path);
        if (!x) throw notice("檔案內容不完整，無法開啟。");
        return until(x.async("blob"));
      };
      for (const [i, name] of data.files.entries()) {
        await step(n++, total, "讀取 " + name);
        const file = new File([await part("source/" + i + ".pdf")], name, {
          type: "application/pdf",
        });
        files.push(file);
        loaded.push(await pdfDoc(file));
      }
      for (let i = 0; i < data.images; i++) {
        await step(n++, total, "讀取圖片 " + (i + 1));
        images.push(await img(await part("image/" + i)));
      }
      for (let i = 0; i < data.bank; i++) {
        await step(n++, total, "讀取題目 " + (i + 1));
        const im = await img(await part("bank/" + i)),
          c = mk(im.width, im.height);
        c.getContext("2d").drawImage(im, 0, 0);
        quiz.push(c);
      }
      for (const x of zip.file(/^font\//)) await ownFace(await until(x.async("uint8array"))).catch(() => {});
      const nums = (a, k) =>
        Array.isArray(a) && a.length === k && a.every(Number.isFinite);
      const list = data.pages.map((p) => {
        if (!loaded[p.f] || !(p.i >= 1 && p.i <= loaded[p.f].numPages))
          throw notice("檔案內容不完整，無法開啟。");
        const page = {
          uid: ++uidN,
          i: p.i,
          r: [0, 90, 180, 270].includes(p.r) ? p.r : 0,
          marks: p.marks
            .filter((m) => !("im" in m) || images[m.im])
            .map((m) => ("im" in m ? { ...m, im: images[m.im] } : m)),
        };
        if (nums(p.crop, 4)) page.crop = p.crop;
        if (p.stock && nums([p.stock.w, p.stock.h, p.stock.r], 3))
          page.stock = p.stock;
        if (p.f) {
          page.doc = loaded[p.f];
          page.file = files[p.f];
        }
        return page;
      });
      if (!list.length) throw notice("檔案內容不完整，無法開啟。");
      for (const p of list)
        p.marks = p.marks
          .filter((m) => m.type !== "link" || !("to" in m) || list[m.to])
          .map((m) => (m.type === "link" && "to" in m ? { ...m, to: list[m.to].uid } : m));
      quiz.saved = quiz.slice();
      const marks3 = Array.isArray(data.toc)
        ? data.toc
            .filter((b) => list[b.n])
            .map((b) => ({
              t: String(b.t).slice(0, 300),
              l: Math.max(0, b.l | 0),
              u: list[b.n].uid,
            }))
        : await readToc(loaded[0], list.filter((p) => !p.file));
      const clips3 = [];
      for (const [i, c] of (Array.isArray(data.clips) ? data.clips : []).entries())
        clips3.push({
          name: String(c.name || "附件"),
          type: String(c.type || "application/octet-stream"),
          note: String(c.note || ""),
          data: new Uint8Array(await (await part("clip/" + i)).arrayBuffer()),
        });
      return {
        toc: marks3,
        clips: Array.isArray(data.clips) ? clips3 : await readClips(loaded[0]),
        doc: loaded[0],
        source: new File([files[0]], String(data.name || files[0].name), {
          type: "application/pdf",
        }),
        pages: list,
        pos: Math.min(list.length - 1, Math.max(0, data.pos | 0)),
        extras: loaded.slice(1),
        bank: quiz,
      };
    } catch (e) {
      loaded.forEach((d) => d.destroy());
      throw e;
    }
  }
  const unsavedBank = (b) =>
    b.length &&
    !(b.saved?.length === b.length && b.every((c, i) => c === b.saved[i]));
  // 一般 PDF 加上編輯資料，下次開啟可繼續改
  async function editable() {
    // 複製頁面並釋放來源快取後才產生 ZIP，不再轉成 Blob 再讀回。
    const kept = bank.slice();
    return { kept, bytes: await make(pages, true) };
  }

  // 大型專案含完整原稿。直接嵌入 ZIP 位元組，避免在主執行緒再次壓縮。
  async function attachProjectZip(d, data) {
    if (data.byteLength < 8 * 1024 * 1024)
      return d.attach(data, DATA, { mimeType: "application/zip" });
    await d.flush(); // 先讓一般附件建立名稱樹
    const { PDFName, PDFString, PDFHexString } = PDFLib, ctx = d.context;
    function entry(parent, key, initial) {
      const name = PDFName.of(key);
      if (!parent.has(name)) parent.set(name, ctx.obj(initial));
      return parent.lookup(name);
    }
    const stream = ctx.register(ctx.stream(data, {
      Type: "EmbeddedFile", Subtype: "application/zip", Params: { Size: data.byteLength },
    }));
    const label = PDFHexString.fromText(DATA);
    const spec = ctx.register(ctx.obj({
      Type: "Filespec", F: PDFString.of(DATA), UF: label, EF: { F: stream },
    }));
    const names = entry(entry(entry(d.catalog, "Names", {}), "EmbeddedFiles", {}), "Names", []);
    names.push(label);
    names.push(spec);
    entry(d.catalog, "AF", []).push(spec);
  }
  function saveProject() {
    endType();
    if (!doc || locked) return;
    const go = () =>
      work(async () => {
        const { kept, bytes } = await editable();
        download(bytes, base() + "_可編輯.pdf");
        bank.saved = kept;
        dirty = false;
        drawTabs();
        say("已存成可編輯的 PDF，下次開啟就能繼續修改。");
      }, "儲存可編輯版");
    let seen;
    try {
      seen = localStorage.getItem("pdf-editable");
    } catch {}
    if (seen) return go();
    popup(
      "存可編輯版",
      "<p>存成一般的 PDF，任何軟體都能打開。用本工具再開啟時，註記、裁剪、頁序和題庫都能繼續修改。</p><p><b>檔案內含完整的原始 PDF</b>，被裁掉或遮住的內容也在裡面，檔案也會比較大。要交給別人，請改用「另存 PDF」。</p><small>復原紀錄不會保存。這段說明只出現一次。</small>",
      () => {
        try {
          localStorage.setItem("pdf-editable", "1");
        } catch {}
        setTimeout(go);
      },
      "儲存",
    );
  }
  E("saveProj").onclick = E("project3").onclick = saveProject;

  function controls() {
    drawTabs();
    num.value = pos + 1;
    num.max = pages.length;
    E("total").textContent = "/ " + pages.length;
    E("prevEdit").disabled = hop(-1) < 0;
    E("nextEdit").disabled = hop(1) >= pages.length;
    E("cut").disabled = pages.length === 1;
    E("shortcut31").hidden = false;
    E("prev31").disabled = E("undoEdit").disabled = !history.length;
    E("next31").disabled = E("redoEdit").disabled = !future.length;
    if (rail.children.length) thumbs();
    penSync();
  }
  function snapshot() {
    return { pages: pages.slice(), pos, toc, clips };
  }
  function change(next) {
    if (picked.size) cancelPicked();
    history.push(snapshot());
    future = [];
    dirty = true;
    version++;
    pages[pos] = next;
  }
  function restore(from, to) {
    endType();
    if (!from.length || lifting) return;
    cancelPicked();
    to.push(snapshot());
    ({ pages, pos, toc, clips } = from.pop());
    drawClips();
    dirty = true;
    version++;
    show();
  }
  E("undoEdit").onclick = () => restore(history, future);
  E("redoEdit").onclick = () => restore(future, history);
  function add(m) {
    change({ ...cur(), marks: [...cur().marks, m] });
    paint();
    controls();
    say("已加入註記，記得儲存。");
  }
  function draw(c, marks, w, h, curDraw, offset) {
    const g = c.getContext("2d");
    g.clearRect(0, 0, c.width, c.height);
    g.save();
    g.scale(c.width / w, c.height / h);
    if (offset) {
      g.translate(-offset.dx, -offset.dy);
      w = offset.fullW;
      h = offset.fullH;
    }
    for (const m of marks) {
      g.save();
      const angle = (curDraw - m.r + 360) % 360;
      if (angle === 90) g.translate(w, 0);
      if (angle === 180) g.translate(w, h);
      if (angle === 270) g.translate(0, h);
      g.rotate((angle * Math.PI) / 180);
      if (m.hidden && offset) {
        g.restore();
        continue;
      }
      transformMark(g, m);
      g.globalAlpha = (m.type === "light" ? 0.34 : 1) * (m.opacity ?? 1);
      g.fillStyle = g.strokeStyle = m.color;
      if (special(g, m)) {
        g.restore();
        continue;
      }
      if (m.type === "text") {
        g.font = font(m);
        g.textBaseline = "top";
        if (rich(m)) richDraw(g, m);
        else if (!m.ghost) plainText(g, m);
      } else {
        g.lineWidth = m.size;
        g.lineJoin = g.lineCap = "round";
        g.beginPath();
        let [x, y] = m.points[0];
        g.moveTo(x, y);
        lineStyle(g, m);
        if (!m.line3) g.lineTo(x + 0.01, y);
        if (["line", "arrow"].includes(m.type)) {
          const [u, v] = m.points.at(-1),
            a = Math.atan2(v - y, u - x),
            len = Math.min(Math.hypot(v - y, u - x) * 0.55, 8 + 3 * m.size);
          g.lineTo(u, v);
          if (m.type === "arrow" && m.line3) {
            g.stroke();
            g.setLineDash([]);
            g.beginPath();
          }
          if (m.type === "arrow")
            for (const ang of [a - 0.45, a + 0.45]) {
              g.moveTo(u, v);
              g.lineTo(u - len * Math.cos(ang), v - len * Math.sin(ang));
            }
        } else for (const p of m.points) g.lineTo(...p);
        g.stroke();
      }
      g.restore();
    }
    g.restore();
  }
  function paint() {
    let p = cur();
    if (p.w)
      draw(
        ink,
        [
          // 填表模式由輸入框顯示內容，避免重疊
          ...(mode === "form"
            ? p.marks.filter((m) => !m.field)
            : typing
              ? p.marks.map((m, i) =>
                  i === typing.i && !rich(m) ? { ...m, ghost: true } : m,
                )
              : trimC?.kind === "image"
                ? p.marks.map((m, i) => (i === trimC.i ? trimC.mark : m))
                : p.marks),
          ...(pending ? [pending] : []),
        ],
        p.w,
        p.h,
        p.r,
        p,
      );
    outline();
    drawC();
    paint5();
  }
  let notice3 = ""; // 頁面載入後要顯示的訊息
  // 每頁最多畫多少像素：4K 螢幕滿寬看 A4 約需 1700 萬，上限太低會被放大而模糊
  const sharpMax = () =>
    matchMedia("(pointer:coarse)").matches || innerWidth < 800
      ? 9e6
      : (navigator.deviceMemory || 8) >= 8
        ? 36e6
        : 20e6;
  const sharp = (w, h, d) =>
    Math.min(d, Math.sqrt(sharpMax() / (w * h)), 8000 / Math.max(w, h));
  let shownRatio = devicePixelRatio;
  // 檢視方式：one 單頁、two 兩頁並排、all 連續捲動。排版在 partJ
  let see = "one",
    leavePage = () => {},
    layPages = async () => null,
    hop = (d) => pos + d;
  async function show(quiet) {
    if (!doc || desk.hidden) return;
    quiet = quiet === true;
    if (!quiet) endType();
    leavePage();
    let seq = ++serial,
      p = cur();
    haltDraw(p);
    if (trimC && trimC.p !== p) dropC(false);
    pending = plot = null;
    plotBar();
    layerSeq++;
    textLayer.replaceChildren();
    formLayer.replaceChildren();
    pickBar.hidden = true;
    clearSelection();
    drawToc();
    controls();
    thumbs();
    if (!quiet) {
      blocks = hoverBlock = null;
      blockSeq++;
      ink.style.pointerEvents = "none";
      E("paper").style.visibility = "hidden";
      say("載入第 " + (pos + 1) + " 頁…");
    }
    try {
      const pg = await (p.doc || doc).getPage(p.i);
      if (seq !== serial) return;
      const view = pg.getViewport({
        scale: 1,
        rotation: (pg.rotate + p.r) % 360,
      });
      p.view = view;
      p.fullW = view.width;
      p.fullH = view.height;
      p.dx = p.dy = 0;
      p.w = view.width;
      p.h = view.height;
      if (p.crop && trimC?.kind !== "page") {
        const [x, y, u, v] = view.convertToViewportRectangle(p.crop);
        p.dx = Math.min(x, u);
        p.dy = Math.min(y, v);
        p.w = Math.abs(x - u);
        p.h = Math.abs(y - v);
      }
      const spot = await layPages(p, seq);
      if (seq !== serial) return;
      const room = desk.classList.contains("projection") ? 0 : 36;
      let s = (stage.clientWidth - room) / p.w;
      if (zoom === "page") s = Math.min(s, (stage.clientHeight - room) / p.h);
      else if (typeof zoom === "number") s = zoom;
      if (spot) s = spot.s;
      s = Math.max(0.04, s);
      ink.dataset.scale = s;
      E("pct").firstChild.textContent = Math.round(s * 100) + "%";
      E("pct").selectedIndex = 0;
      const physical = orientedSize(p);
      E("status3").textContent = physical
        ? physical.map(round31).join(" × ") + " mm（輸出）"
        : Math.round((p.w * 25.4) / 72) +
          " × " +
          Math.round((p.h * 25.4) / 72) +
          " mm";
      shownRatio = devicePixelRatio;
      const density = sharp(p.w, p.h, s * Math.max(1, devicePixelRatio)),
        put = (c) => {
          const w = Math.ceil(p.w * density),
            h = Math.ceil(p.h * density);
          if (sheet.width !== w || ink.width !== w || sheet.height !== h || ink.height !== h) {
            sheet.width = ink.width = w;
            sheet.height = ink.height = h;
          }
          sheet.style.width = p.w * s + "px";
          sheet.style.height = p.h * s + "px";
          const g = sheet.getContext("2d");
          g.clearRect(0, 0, w, h);
          g.drawImage(c, 0, 0, w, h);
          paint();
        },
        ready = spot?.base;
      // 其他頁已經畫好了，直接拿來用，馬上就能編輯
      if (ready) {
        put(ready);
        E("paper").style.visibility = "visible";
      }
      if (!ready || Math.abs(ready.width - p.w * density) > 2) {
        const c = await drawPage(p, pg, view, density, seq, quiet || !!ready, put);
        if (seq !== serial || !c) return;
        put(c);
        c.width = c.height = 0; // 大畫布立即釋放
      } else pageTask = null;
      delete E("paper").dataset.rough;
      if (see === "one" && !quiet && E("paper").style.visibility === "hidden") stage.scrollTo(0, 0);
      E("paper").style.visibility = "visible";
      ink.style.pointerEvents = ["pick", "form"].includes(mode) ? "none" : "auto";
      say(
        "第 " +
          (pos + 1) +
          " 頁　·　" +
          Math.round(s * 100) +
          "%　·　" +
          (notice3 || hint()),
      );
      notice3 = "";
      overlays();
      afterDraw(p, pg, s, density);
      if (content && !typing) await loadBlocks();
    } catch (e) {
      if (seq !== serial) return;
      console.warn(e);
      say("無法顯示此頁，請切換頁面或重新開啟。");
      busyPage = false;
      pumpThumbs();
    }
  }

  // ----- 大檔順暢顯示 -----
  // 眼前這一頁最優先：換頁就放棄還沒畫完的舊頁，縮圖排隊一張一張畫，空閒時先備好下一頁
  let busyPage = false,
    pageTask = null,
    nextPage = null, // { p, key, task, done }
    nextT = 0,
    lastPg = null,
    thumbTask = null,
    thumbRun = false;
  const wantThumb = new Set(),
    keyOf = (p, d) => [p.uid, p.i, p.r, p.crop, d.toFixed(4)].join("|");
  // 「編輯內容」會用到的頁面，圖片不能釋放
  const kept = new WeakSet(),
    keepPg = (pg) => (kept.add(pg), pg),
    freePg = (pg) => pg && !locked && !kept.has(pg) && pg.cleanup();
  function haltDraw(p) {
    busyPage = true;
    pageTask?.cancel();
    pageTask = null;
    clearTimeout(nextT);
    // 背景引擎畫縮圖不會搶到眼前這一頁，不用停
    if (!thumbTask?.eng || crew.length < 2) thumbTask?.cancel();
    if (nextPage && nextPage.p !== p) dropNext();
  }
  function dropNext() {
    const n = nextPage;
    nextPage = null;
    n?.task.cancel();
    n?.done.then((c) => c && (c.width = c.height = 0));
  }
  function renderPage(p, pg, view, density, dx, dy, w, h, level = 0) {
    const c = document.createElement("canvas");
    c.width = Math.ceil(w * density);
    c.height = Math.ceil(h * density);
    return { c, task: renderTo(c, p, { pg, v: view, dx, dy }, density, level) };
  }
  async function drawPage(p, pg, view, density, seq, quiet, put) {
    if (!quiet && (await showStock(p, seq, put))) quiet = "shown";
    if (seq !== serial) return null;
    const ready = nextPage;
    if (ready) {
      if (ready.p === p && ready.key === keyOf(p, density) && trimC?.kind !== "page") {
        nextPage = null;
        pageTask = ready.task;
        const slow = quiet ? 0 : setTimeout(() => seq === serial && rough(p, put), 90),
          c = await ready.done;
        clearTimeout(slow);
        if (seq !== serial) return null;
        if (c) return c;
      } else dropNext();
    }
    const { c, task } = renderPage(p, pg, view, density, p.dx, p.dy, p.w, p.h);
    pageTask = task;
    // 畫得久的頁面先放縮圖，沒有縮圖就邊畫邊顯示
    let timer = 0;
    const peek = () => {
      if (seq !== serial) return;
      if (rough(p, put)) return;
      put(c);
      reveal();
      timer = setTimeout(peek, 500);
    };
    if (!quiet) timer = setTimeout(peek, 90);
    try {
      await task.promise;
    } finally {
      clearTimeout(timer);
      if (pageTask === task) pageTask = null;
      if (seq !== serial) c.width = c.height = 0;
    }
    return c;
  }
  // ----- 背景引擎（PDFium）-----
  // 幾個背景執行緒一起畫：0 眼前這頁、1 下一頁、2 縮圖、3 先備好其他頁。
  // 不適合的頁面（字型沒內嵌、有表單欄位）自動改用 pdf.js
  const crew = [], // { w, job }
    queue9 = [],
    engDocs = new Map(), // id → 檔案資料
    engOf = new WeakMap(); // pdf.js 文件 → id
  let engOff = !window.OffscreenCanvas || !window.Worker,
    engN = 0;
  const gone = () => Object.assign(Error("cancelled"), { name: "RenderingCancelledException" });
  function hire() {
    if (engOff || crew.length) return;
    const cores = navigator.hardwareConcurrency || 2,
      n = finger() ? 1 : cores >= 8 ? 3 : cores >= 4 ? 2 : 1;
    try {
      for (let i = 0; i < n; i++) {
        const one = { w: new Worker("pdfium/worker.js", { type: "module" }), job: null };
        one.w.onmessage = ({ data }) => heardEng(one, data);
        one.w.onerror = (e) => {
          e.preventDefault?.();
          fire("onerror");
        };
        for (const [id, d] of engDocs) one.w.postMessage({ open: id, ...d.info });
        crew.push(one);
      }
    } catch (e) {
      fire(e);
    }
  }
  // 引擎不能用時，全部改回 pdf.js
  function fire(why) {
    if (engOff) return;
    console.warn("背景引擎停用", why);
    engOff = true;
    const left = [...queue9, ...crew.map((o) => o.job).filter(Boolean)];
    queue9.length = 0;
    for (const o of crew) o.w.terminate();
    crew.length = 0;
    for (const j of left) j.done({ no: "off" });
  }
  function joinEng(d, f) {
    // 小檔本來就快，維持原本的引擎
    if (engOff || f.size < 3e6) return d;
    const id = ++engN,
      x = solid(f),
      info = x === f && f.partUrl ? { url: f.partUrl, size: f.size } : { file: x, size: f.size };
    engDocs.set(id, { info, f, bad: new Set() });
    engOf.set(d, id);
    // 大檔先沿用已載入的 PDF.js，首屏完成後才啟動背景引擎。
    if (crew.length) {
      for (const o of crew) o.w.postMessage({ open: id, ...info });
    } else if (f.size < 64 * 1024 * 1024) hire();
    const end = d.destroy.bind(d);
    d.destroy = () => {
      engDocs.delete(id);
      for (const o of crew) o.w.postMessage({ close: id });
      for (const k of [...stock.keys()]) if (k.startsWith(id + "|")) dropStock(k);
      return end();
    };
    return d;
  }
  function swapEng(f, x) {
    for (const [id, d] of engDocs)
      if (d.f === f) {
        d.info = { file: x, size: x.size };
        for (const o of crew) o.w.postMessage({ swap: id, file: x });
      }
  }
  function heardEng(one, m) {
    if (m.dead) return fire("dead");
    if (m.ready) return;
    const j = one.job;
    if (!j || j.job !== m.job) return;
    one.job = null;
    if (m.off && j.again && !j.off) {
      j.again = false;
      queue9.push(j);
    } else j.done(m);
    feedEng();
  }
  function feedEng() {
    queue9.sort((a, b) => a.level - b.level || a.job - b.job);
    for (const [i, o] of crew.entries()) {
      if (o.job) continue;
      // 第一個執行緒專門留給眼前與下一頁；先備頁只用最後一個
      const at = queue9.findIndex((j) => crew.length < 2 || (i ? j.level < 3 || i === crew.length - 1 : j.level < 2));
      if (at < 0) continue;
      const [j] = queue9.splice(at, 1);
      o.job = j;
      o.w.postMessage({ ...j.want, job: j.job });
    }
    // 眼前這頁沒有空位時，請最不急的先讓開
    if (queue9[0]?.level === 0) {
      const slow = crew.filter((o) => o.job?.level > 0 && !o.job.again).sort((a, b) => b.job.level - a.job.level)[0];
      if (slow && !crew.some((o) => o.job?.again)) {
        slow.job.again = true;
        slow.w.postMessage({ stop: slow.job.job });
      }
    }
  }
  // 交給背景畫，回傳 { promise, cancel }；promise 得到 { pic } 或 { blob }，不適合時是 null
  function askEng(p, v, x, y, w, h, scale, level, pack) {
    const id = engOf.get(p.doc || doc),
      d = engDocs.get(id);
    if (engOff || !d || d.bad.has("all") || d.bad.has(p.i) || !crew.length) return null;
    const j = {
      job: ++engN,
      level,
      want: { doc: id, page: p.i, x, y, w, h, W: Math.round(v.width * scale), H: Math.round(v.height * scale), turn: (p.r / 90) & 3, pack },
    };
    const promise = new Promise((ok, no) => {
      j.done = (m) => {
        if (m.off || j.off) {
          m.pic?.close();
          return no(gone());
        }
        if (m.no) {
          if (m.no === "page") d.bad.add(p.i);
          else if (m.no === "doc") d.bad.add("all");
          return ok(null);
        }
        ok(m);
      };
    });
    promise.catch(() => {});
    queue9.push(j);
    feedEng();
    return {
      promise,
      cancel() {
        j.off = true;
        const at = queue9.indexOf(j);
        if (at >= 0) {
          queue9.splice(at, 1);
          j.done({ off: true });
        } else crew.find((o) => o.job === j)?.w.postMessage({ stop: j.job });
      },
    };
  }
  // 畫到畫布 c。先用背景引擎，不行再用 pdf.js
  function renderTo(c, p, s, d, level) {
    let now = askEng(p, s.v, Math.round(s.dx * d), Math.round(s.dy * d), c.width, c.height, d, level),
      off = false;
    const task = { eng: !!now, cancel: () => ((off = true), now?.cancel()) };
    task.promise = (async () => {
      const got = now && (await now.promise);
      if (off) {
        got?.pic.close();
        throw gone();
      }
      if (got) {
        c.getContext("2d").drawImage(got.pic, 0, 0);
        got.pic.close();
        return;
      }
      task.eng = false;
      now = s.pg.render({
        canvasContext: c.getContext("2d"),
        viewport: s.v,
        transform: [d, 0, 0, d, -s.dx * d, -s.dy * d],
      });
      await now.promise;
    })();
    task.promise.catch(() => {});
    return task;
  }
  // 先備好的頁面：壓成 JPEG 留在記憶體，翻到時立刻能看，再換成最清楚的
  const stock = new Map();
  let stockSize = 0,
    filling = false;
  const STOCK = 4e8,
    stockKey = (p) => [engOf.get(p.doc || doc), p.i, p.r, p.crop].join("|");
  function dropStock(k) {
    stockSize -= stock.get(k)?.size || 0;
    stock.delete(k);
  }
  async function showStock(p, seq, put) {
    const b = stock.get(stockKey(p));
    if (!b || trimC?.kind === "page") return false;
    try {
      const pic = await createImageBitmap(b);
      if (seq === serial) {
        put(pic);
        reveal();
      }
      pic.close();
      return true;
    } catch {
      return false;
    }
  }
  async function fillStock() {
    if (filling || finger() || engOff || !doc) return;
    filling = true;
    try {
      for (;;) {
        // 從目前這頁往外找還沒備好的
        let p = null;
        const mid = reader.hidden ? pos : rd.at;
        const radius = source?.size >= 64 * 1024 * 1024 ? 4 : pages.length;
        for (let n = 0; n < Math.min(radius, pages.length) && !p; n++)
          for (const q of [pages[mid + n], pages[mid - n]]) {
            const d = q && engDocs.get(engOf.get(q.doc || doc));
            if (d && !d.bad.has("all") && !d.bad.has(q.i) && !stock.has(stockKey(q))) {
              p = q;
              break;
            }
          }
        if (!p || desk.hidden || locked || stockSize > STOCK) return;
        const s = await rdSize(p),
          k = Math.min(1, 1900 / Math.max(stage.clientWidth, stage.clientHeight) / devicePixelRatio) * devicePixelRatio,
          d = k * Math.min(stage.clientWidth / s.w, stage.clientHeight / s.h),
          key = stockKey(p),
          t = askEng(p, s.v, Math.round(s.dx * d), Math.round(s.dy * d), Math.max(1, Math.round(s.w * d)), Math.max(1, Math.round(s.h * d)), d, 3, true);
        if (!t) return;
        const m = await t.promise;
        if (m?.blob && engDocs.has(+key.split("|")[0])) {
          stock.set(key, m.blob);
          stockSize += m.blob.size;
        }
      }
    } catch (e) {
      console.warn(e);
    } finally {
      filling = false;
    }
  }
  function reveal() {
    if (see === "one" && E("paper").style.visibility === "hidden") stage.scrollTo(0, 0);
    E("paper").dataset.rough = 1;
    E("paper").style.visibility = "visible";
  }
  function rough(p, put) {
    const head = [p.i, p.r, p.crop].join("|") + "|",
      all = thumbBase.get(p.doc || doc);
    for (const [k, c] of all || [])
      if (k.startsWith(head)) {
        put(c);
        reveal();
        return true;
      }
    return false;
  }
  function afterDraw(p, pg, s, density) {
    busyPage = false;
    if (!crew.length && engDocs.size) setTimeout(() => {
      if (engDocs.size && !busyPage) hire();
    }, 100);
    // 看過的頁面釋放解開的圖片，避免大檔越翻越慢
    if (lastPg !== pg) freePg(lastPg);
    lastPg = pg;
    clearTimeout(nextT);
    nextT = setTimeout(async () => {
      const q = pages[pos + 1],
        seq = serial;
      try {
        // 觸控裝置記憶體較少，不預先畫
        if (q && see === "one" && !locked && !finger() && !nextPage && trimC?.kind !== "page" && !content) {
          const g = await (q.doc || doc).getPage(q.i);
          if (seq !== serial) return;
          const view = g.getViewport({ scale: 1, rotation: (g.rotate + q.r) % 360 }),
            [x, y, u, v] = q.crop ? view.convertToViewportRectangle(q.crop) : [0, 0, view.width, view.height],
            w = Math.abs(u - x),
            h = Math.abs(v - y),
            room = desk.classList.contains("projection") ? 0 : 36;
          let k = (stage.clientWidth - room) / w;
          if (zoom === "page") k = Math.min(k, (stage.clientHeight - room) / h);
          else if (typeof zoom === "number") k = zoom;
          k = Math.max(0.04, k);
          const d = sharp(w, h, k * Math.max(1, devicePixelRatio)),
            { c, task } = renderPage(q, g, view, d, Math.min(x, u), Math.min(y, v), w, h, 1),
            mine = { p: q, key: keyOf(q, d), task };
          mine.done = task.promise.then(
            () => c,
            () => {
              c.width = c.height = 0;
              return null;
            },
          );
          nextPage = mine;
          await mine.done;
        }
      } catch (e) {
        console.warn(e);
      }
      if (seq === serial) {
        pumpThumbs();
        fillStock();
      }
    }, 60);
  }
  // 縮圖：只畫看得到的，離畫面中央近的先畫
  async function pumpThumbs() {
    if (thumbRun || (busyPage && (crew.length < 2 || source?.size >= 64 * 1024 * 1024)) || !observer || !wantThumb.size) return;
    const r = rail.getBoundingClientRect(),
      mid = r.top + r.height / 2;
    let best = null,
      far = Infinity;
    for (const b of wantThumb) {
      if (!b.isConnected) {
        wantThumb.delete(b);
        continue;
      }
      const q = b.getBoundingClientRect(),
        n = Math.abs(q.top + q.height / 2 - mid);
      if (n < far) [best, far] = [b, n];
    }
    if (!best) return;
    const p = pages[+best.dataset.page];
    thumbRun = true;
    let again = false;
    try {
      if (p) await thumbDraw(best, p, sideSeq);
    } catch (e) {
      again = e?.name === "RenderingCancelledException";
    }
    thumbRun = false;
    if (!again && pages[+best.dataset.page] === p) {
      wantThumb.delete(best);
      observer.unobserve(best);
    }
    pumpThumbs();
  }
  function hint() {
    if (isTextLight() && doc) {
      seekSegs();
      return { hl: "沿著文字拖曳，會整齊貼著字上色。", ul: "沿著文字拖曳，會在字下方畫線。", st: "沿著文字拖曳，會畫刪除線。" }[textKind()] + "切回閱讀可捲動。";
    }
    if (doc && cur()?.view) seekLinks(cur());
    if (mode === "tick" && doc) seekBoxes();
    if (content)
      return "點文字直接修改；要移動就拖曳外框。按 Esc 或「關閉」結束編輯。";
    return (
      messages[mode] ||
      {
        line: "按住拖曳繪製直線。",
        arrow: "拖曳到箭頭要指向的位置。",
        crop: "拖曳黑色把手，或直接框選要保留的範圍，按 Enter 完成、Esc 取消。裁剪不能用來永久塗銷資料。",
        read: "使用方向鍵翻頁或滑動檢視。",
        pick: "拖曳選取文字，可複製、畫螢光、底線或刪除線。",
        form: "點欄位直接輸入。",
        box: "點一下要放文字方塊的位置。",
        note: "點一下要貼便利貼的位置。",
        mdist: "按住拖曳量長度，按 Shift 可保持水平或垂直。",
        mang: "依序點：一邊上的點、角的頂點、另一邊上的點。",
        mperi: "依序點選路徑，按「完成」或 Enter 結束。",
        marea: "依序點選各頂點，點回起點或按「完成」結束。",
        text: "點一下要加字的位置。",
        pen: "按住拖曳書寫，切回閱讀可捲動。",
        light: "拖曳畫重點，切回閱讀可捲動。",
      }[mode]
    );
  }
  // 浮動工具列與寬螢幕版面在後面設定
  let paint5 = () => {}, // 右側面板跟著目前的文字與模式更新（partM）
    side5 = () => {},
    back5 = false, // 從編輯面板加文字，打完回到編輯內容
    penSync = () => {},
    penShow = () => {},
    penAsk = () => {},
    penStyle = () => ({}),
    layout3 = () => {};
  const settings = {
    line: ["#1955cc", [1, 2, 3, 5, 8], 3],
    arrow: ["#c82d34", [1, 2, 3, 5, 8], 3],
    pen: ["#c82d34", [1, 2, 3, 5, 8], 3],
    text: ["#162a48", [10, 12, 16, 20, 24, 32, 48], 16],
    light: ["#ffdc00", [8, 12, 18, 24, 36], 18],
    box: ["#162a48", [10, 12, 14, 16, 20, 24, 32], 14],
    note: ["#3b3413", [10, 12, 14, 16, 20], 12],
    mdist: ["#1955cc", [1, 1.5, 2, 3], 1.5],
    mang: ["#7b2cbf", [1, 1.5, 2, 3], 1.5],
    mperi: ["#e8590c", [1, 1.5, 2, 3], 1.5],
    marea: ["#2b8a3e", [1, 1.5, 2, 3], 1.5],
  };
  function tool(t) {
    endType();
    back5 = false;
    // 選著圖片時按「裁剪」，裁的是那張圖片
    if (t === "crop" && !trimC && !extra.size && cur()?.marks[sel]?.im && !cur().marks[sel].locked)
      return trimImage();
    if (trimC && t !== "crop") {
      const old = trimC;
      closeC();
      if (old.kind === "page" && (old.p.crop || old.zoom) && cur() === old.p) show();
    }
    const from = mode,
      was = content;
    if (t === "edit") {
      content = true;
      t = "select";
    } else if (t !== "select") content = false;
    if (plot) plotEnd(false);
    multi = false;
    if (mode !== t) {
      clearSelection();
      if (cur()?.w) paint();
    }
    E("lens").hidden = true;
    E("lens").style.pointerEvents = "none";
    E("lens").onclick = null;
    if (settings[mode]) {
      settings[mode][0] = color.value;
      settings[mode][2] = +weight.value;
    }
    mode = t;
    desk.classList.toggle("rest9", t === "read");
    side5();
    if (t !== "select") props.hidden = true;
    buttons.forEach((b) =>
      b.setAttribute(
        "aria-pressed",
        b.dataset.tool === (content ? "edit" : t),
      ),
    );
    for (const [id, list] of [
      ["shapeBtn", SHAPES],
      ["shapeBtn2", SHAPES],
      ["measureBtn", RULERS],
      ["measureBtn2", RULERS],
    ])
      E(id).setAttribute("aria-pressed", list.some((x) => x[0] === t));
    color.hidden = weight.hidden = E("dots").hidden = !settings[t];
    E("sealBtn").setAttribute("aria-pressed", t === "seal");
    const over = ["pick", "form"].includes(t);
    ink.style.pointerEvents = over ? "none" : "auto";
    ink.style.touchAction = t === "read" ? "auto" : "none";
    ink.style.cursor =
      t === "read" || t === "select"
        ? "default"
        : t === "text"
          ? "text"
          : "crosshair";
    if (settings[t]) {
      let [v, opts, a] = settings[t];
      color.value = v;
      weight.replaceChildren(
        ...opts.map(
          (n) =>
            new Option(
              n +
                (["text", "box", "note", "phrase"].includes(t)
                  ? " 字級"
                  : SPOTS.includes(t)
                    ? " 大小"
                    : " 粗細"),
              n,
            ),
        ),
      );
      weight.value = a;
      markDots();
    }
    if (from !== t && t === "select" && doc) clearSelection();
    penSync();
    say(hint());
    // 手形和選取之間切換，文字層照用
    const keep3t = [from, t].every((k) => ["read", "select"].includes(k)) && was === content;
    if (!keep3t && (from !== t || was !== content) && [from, t].some((k) => ["pick", "form", "read", "select"].includes(k))) {
      overlays();
      if (doc && cur()?.w) paint();
    }
    // 面板展開後頁面放不下，就重新配合寬度
    if (
      doc &&
      cur()?.w &&
      typeof zoom !== "number" &&
      E("paper").offsetWidth > stage.clientWidth
    )
      show(true);
    if (t === "crop" && !trimC) trimPage();
    syncLight();
    E("tickBtn").setAttribute("aria-pressed", t === "tick");
    E("phraseBtn").setAttribute("aria-pressed", t === "phrase");
    if (t === "tick" && doc) seekBoxes();
    if (was !== content && doc && cur()?.w) {
      if (content) loadBlocks();
      else {
        blocks = hoverBlock = null;
        paint();
      }
    }
  }
  buttons.forEach(
    (b) =>
      (b.onclick = () => {
        // 從「編輯內容」回到單純選取
        if (b.dataset.tool === "select" && content) tool("read");
        // 編輯中再按一次就是關閉
        else if (b.dataset.tool === "edit" && content) return tool("read");
        tool(b.dataset.tool);
      }),
  );
  function constrain(e, m) {
    let q = point(e),
      [x, y] = m.points[0];
    if (
      e.shiftKey &&
      FILLS.includes(m.type)
    ) {
      let d = Math.max(Math.abs(q[0] - x), Math.abs(q[1] - y));
      q = [x + (q[0] < x ? -d : d), y + (q[1] < y ? -d : d)];
    }
    if (
      e.shiftKey &&
      ["line", "arrow", "dash", "both", "mdist"].includes(m.type)
    ) {
      const d = Math.hypot(q[0] - x, q[1] - y),
        a = (Math.round(Math.atan2(q[1] - y, q[0] - x) / (Math.PI / 4)) * Math.PI) / 4;
      q = [x + d * Math.cos(a), y + d * Math.sin(a)];
    }
    return q;
  }
  function point(e) {
    let r = ink.getBoundingClientRect();
    let p = cur();
    return [
      Math.min(p.w, Math.max(0, ((e.clientX - r.left) * p.w) / r.width)) + p.dx,
      Math.min(p.h, Math.max(0, ((e.clientY - r.top) * p.h) / r.height)) + p.dy,
    ];
  }
  ink.onpointerdown = (e) => {
    if (!e.isPrimary || mode === "read" || e.button !== 0) return;
    let [x, y] = point(e),
      m = {
        x,
        y,
        r: cur().r,
        color: color.value,
        type: mode,
        size: +weight.value,
        ...penStyle(mode),
      };
    if (downH(e, x, y) || specialDown(e, x, y, m)) return;
    if (mode === "mdist") m.unit = { ...unit };
    if (mode === "tick") return putTick(x, y, m);
    if (mode === "phrase") return putPhrase(x, y, m);
    if (SPOTS.includes(mode)) return placeSpot(m, x, y);
    if (["text", "box", "note"].includes(mode)) {
      e.preventDefault();
      const i = hit(x, y);
      if (i >= 0 && cur().marks[i].text !== undefined) typeOn(i);
      else newText(m);
      return;
    }
    ink.setPointerCapture(e.pointerId);
    pending = { ...m, points: [[x, y]] };
    paint();
  };
  ink.onpointermove = (e) => {
    if (moveH(e) || specialMove(e)) return;
    if (pending && e.isPrimary) {
      pending.points.push(constrain(e, pending));
      paint();
    }
  };
  ink.onpointerup = (e) => {
    if (upH() || finishMove()) return;
    if (pending && e.isPrimary) {
      let m = pending;
      m.points.push(constrain(e, m));
      pending = null;
      if (finishBox(m)) return;
      add(m);
    }
  };
  ink.onpointercancel = () => {
    if (upH(false)) return;
    pending = null;
    finishMove();
    paint();
  };
  function go(i) {
    if (Number.isInteger(i) && i >= 0 && i < pages.length) {
      pos = i;
      show();
    } else controls();
  }
  E("prevEdit").onclick = () => go(hop(-1));
  E("nextEdit").onclick = () => go(hop(1));
  num.onchange = () => go(+num.value - 1);
  E("fitEdit").onclick = () => {
    zoom = "width";
    show();
  };
  E("whole").onclick = () => {
    zoom = "page";
    show();
  };
  for (const [id, f] of [
    ["minus", 0.8],
    ["plus", 1.25],
  ])
    E(id).onclick = () => {
      zoom = Math.min(6, Math.max(0.05, ink.dataset.scale * f));
      show();
    };
  E("cut").onclick = () => {
    if (pages.length < 2) return;
    change(cur());
    pages.splice(pos, 1);
    go(Math.min(pos, pages.length - 1));
  };
  window.addEventListener("keydown", (e) => {
    if (
      !doc ||
      desk.hidden ||
      document.querySelector("dialog[open]") ||
      locked ||
      /INPUT|TEXTAREA|SELECT/.test(e.target.tagName)
    )
      return;
    const step3 = e.shiftKey ? 10 : 1,
      way = {
        ArrowLeft: [-step3, 0],
        ArrowRight: [step3, 0],
        ArrowUp: [0, -step3],
        ArrowDown: [0, step3],
      }[e.key];
    if (plot && ["Enter", "Backspace"].includes(e.key)) {
      e.preventDefault();
      E(e.key === "Enter" ? "plotDone" : "plotBack").click();
    } else if (way && sel >= 0 && mode === "select") {
      e.preventDefault();
      nudge(...way);
    } else if (
      mode === "pick" &&
      (e.ctrlKey || e.metaKey) &&
      e.key.toLowerCase() === "a"
    ) {
      e.preventDefault();
      getSelection().selectAllChildren(textLayer);
    } else if (["Delete", "Backspace"].includes(e.key) && sel >= 0)
      removeSelected();
    else if ((e.ctrlKey || e.metaKey) && e.key.toLowerCase() === "z") {
      e.preventDefault();
      E(e.shiftKey ? "redoEdit" : "undoEdit").click();
    } else if (["ArrowLeft", "PageUp"].includes(e.key)) go(hop(-1));
    else if (["ArrowRight", "PageDown"].includes(e.key)) go(hop(1));
    else if (
      e.key === " " &&
      desk.classList.contains("projection") &&
      e.target.tagName !== "BUTTON"
    ) {
      e.preventDefault();
      turn9(e.shiftKey ? -1 : 1);
    }
  });
  let timer;
  window.addEventListener("resize", () => {
    clearTimeout(timer);
    timer = setTimeout(() => {
      // 換到不同縮放比例的螢幕時也要重畫
      if ((typeof zoom !== "number" || shownRatio !== devicePixelRatio) && !typing)
        show();
    }, 180);
  });
  window.addEventListener("beforeunload", (e) => {
    if (dirty || docs.some((t, i) => i !== active && t.dirty)) {
      e.preventDefault();
      e.returnValue = "";
    }
  });
  async function make(keep, includeProject = false) {
    const links = new Map(); // 頁序 → 要加上的連結
    let pdf = await PDFLib.PDFDocument.create(),
      cache = new Map();
    for (let j = 0; j < keep.length; ) {
      const f = keep[j].file || source,
        indices = [],
        seen = new Set();
      while (
        j < keep.length &&
        (keep[j].file || source) === f &&
        !seen.has(keep[j].i)
      ) {
        seen.add(keep[j].i);
        indices.push(keep[j++].i - 1);
      }
      await step(j - indices.length, keep.length, "讀取原始文件（" + Math.ceil(f.size / 1048576) + " MiB）…");
      if (!cache.has(f))
        cache.set(
          f,
          await until(PDFLib.PDFDocument.load(await solid(f).arrayBuffer())).catch((e) => {
            if (/encrypted/i.test(e?.message))
              throw notice("這份檔案設有權限密碼，不能修改或另存。請按「☰ → 檔案 → 輸入檔案密碼」解開。");
            throw e;
          }),
        );
      await step(j - indices.length, keep.length, "複製第 " + (j - indices.length + 1) + "–" + j + " 頁，共 " + keep.length + " 頁");
      for (const copy of await pdf.copyPages(cache.get(f), indices))
        pdf.addPage(copy);
    }
    for (let [j, p] of keep.entries()) {
      await step(j, keep.length, "製作第 " + (j + 1) + " / " + keep.length + " 頁");
      let pg = pdf.getPage(j),
        rot = (pg.getRotation().angle + p.r + 360) % 360;
      pg.setRotation(PDFLib.degrees(rot));

      let { x, y, width: w, height: h } = pg.getCropBox(),
        b = rot % 180 !== 0;
      if (p.crop) {
        let [l, t, u, v] = p.crop;
        pg.setCropBox(l, t, u - l, v - t);
      }
      const links3 = p.marks.some((m) => m.type === "link") && linkOut(p, x, y, w, h, rot, b ? h : w, b ? w : h);
      if (links3?.length) links.set(j, links3);
      if (!p.marks.some((m) => m.type !== "link")) continue;
      dropWidgets(cache.get(p.file || source).getPage(p.i - 1), pg, p);
      let W = b ? h : w,
        H = b ? w : h,
        k = Math.min(3, Math.sqrt(8500000 / (W * H)), 8000 / Math.max(W, H));
      let c = document.createElement("canvas");
      c.width = Math.ceil(W * k);
      c.height = Math.ceil(H * k);
      draw(
        c,
        p.marks.filter((m) => !m.hidden),
        W,
        H,
        p.r,
      );
      let png = await pdf.embedPng(
        await (await new Promise((r) => c.toBlob(r))).arrayBuffer(),
      );
      pg.drawImage(png, {
        x: x + ([90, 180].includes(rot) ? w : 0),
        y: y + ([180, 270].includes(rot) ? h : 0),
        width: W,
        height: H,
        rotate: PDFLib.degrees(rot),
      });
      c.width = 0;
    }
    cache.clear();
    return resizeOutput(pdf, keep, links, includeProject);
  }
  const dialog = E("ranges"),
    range = E("rangeVal");
  let split = false,
    pictures = false;
  function ask(parts, pics = false) {
    pictures = pics;
    E("dpiLabel").hidden = !pics;
    split = parts;
    E("warn").textContent = "";
    E("openPart").hidden = parts || pics;
    E("rangeTitle").textContent = parts ? "拆分成多份 PDF" : "擷取指定頁面";
    E("rangeHelp").textContent = parts
      ? "每幾頁一份？輸入 1 會逐頁拆分，全部打包成 ZIP。"
      : "輸入目前的頁碼，例如 1-3,5。新檔會包含你的註記與裁剪。";
    range.value = parts ? "1" : String(pos + 1);
    E("getPart").textContent = parts ? "下載 ZIP" : "下載 PDF";
    if (pics) {
      E("rangeTitle").textContent = "PDF 轉 PNG 圖片";
      E("rangeHelp").textContent =
        "單頁下載 PNG，多頁打包 ZIP。可填 1-3,5。超大頁面會限制解析度。";
      range.value = pages.length > 1 ? "1-" + pages.length : "1";
      E("getPart").textContent = "下載圖片";
    }
    dialog.showModal();
    range.select();
  }
  function selected() {
    let all = [];
    for (let part of range.value.replace(/，/g, ",").split(",")) {
      const m = part.trim().match(/^(\d+)\s*(?:-\s*(\d+))?$/);
      if (!m) return;
      const a = +m[1],
        b = +(m[2] || a);
      if (!a || b < a || b > pages.length) return;
      for (let i = a; i <= b; i++)
        if (!all.includes(pages[i - 1])) all.push(pages[i - 1]);
    }
    return all;
  }
  async function save(action) {
    endType();
    if (locked) return;
    let group = +range.value,
      keep = action === "all" ? pages : selected(),
      zipMode = action !== "all" && split;
    if (
      zipMode
        ? !Number.isInteger(group) || group < 1 || group > pages.length
        : !keep?.length
    ) {
      E("warn").textContent =
        "請輸入 1 到 " + pages.length + " 之間的有效頁數或頁碼。";
      return;
    }
    dialog.close();
    let win = action === "open" ? window.open("about:blank", "_blank") : null;
    if (win) win.opener = null;
    locked = true;
    desk.inert = true;
    say("正在製作檔案…");
    const end = begin("製作檔案");
    try {
      let base = source.name.replace(/\.pdf$/i, ""),
        blob,
        name;
      if (pictures && action !== "all") {
        const zip = new JSZip(),
          lib = await import("./pdf.min.mjs"),
          temp = await lib.getDocument({
            data: await make(keep),
            isEvalSupported: false,
            useSystemFonts: true,
            cMapUrl: new URL("cmaps/", document.baseURI).href,
            cMapPacked: true,
          }).promise;
        try {
          for (let i = 1; i <= keep.length; i++) {
            await step(
              i - 1,
              keep.length,
              "轉換圖片 " + i + " / " + keep.length,
            );
            const pg = await temp.getPage(i),
              v = pg.getViewport({ scale: 1 }),
              viewport = pg.getViewport({
                scale: Math.min(
                  +E("dpi").value,
                  8000 / Math.max(v.width, v.height),
                  Math.sqrt(12000000 / (v.width * v.height)),
                ),
              });
            let c = document.createElement("canvas");
            c.width = Math.ceil(viewport.width);
            c.height = Math.ceil(viewport.height);
            await pg.render({ canvasContext: c.getContext("2d"), viewport })
              .promise;
            blob = await new Promise((r) =>
              c.toBlob(r, jpg ? "image/jpeg" : "image/png", 0.94),
            );
            if (!blob) throw Error("PNG");
            name =
              base +
              "_" +
              String(pages.indexOf(keep[i - 1]) + 1).padStart(3, "0") +
              (jpg ? ".jpg" : ".png");
            if (keep.length > 1) zip.file(name, blob);
            c.width = 0;
            pg.cleanup();
          }
        } finally {
          await temp.destroy();
        }
        if (keep.length > 1) {
          blob = await zip.generateAsync({ type: "blob" });
          name = base + "_圖片.zip";
        }
      } else if (zipMode) {
        let zip = new JSZip(),
          original = await PDFLib.PDFDocument.load(await make(pages));
        for (let i = 0; i < pages.length; i += group) {
          let out = await PDFLib.PDFDocument.create(),
            count = Math.min(group, pages.length - i);
          for (const pg of await out.copyPages(
            original,
            Array.from({ length: count }, (_, k) => i + k),
          ))
            out.addPage(pg);
          zip.file(
            base +
              "_" +
              String(i + 1).padStart(3, "0") +
              "-" +
              (i + count) +
              ".pdf",
            await out.save(),
          );
          await step(
            i + count,
            pages.length,
            "拆分中 " + (i + count) + " / " + pages.length,
          );
        }
        blob = await zip.generateAsync({ type: "blob" });
        name = base + "_拆分.zip";
      } else {
        blob = new Blob([await make(keep)], { type: "application/pdf" });
        name = base + (action === "all" ? "_編輯" : "_擷取") + ".pdf";
      }
      const a = document.createElement("a");
      a.href = URL.createObjectURL(blob);
      a.download = name;
      if (win && !win.closed) {
        const channel = crypto.randomUUID(),
          bc = new BroadcastChannel(channel);
        bc.onmessage = (e) => {
          if (e.data === "ready")
            bc.postMessage(new File([blob], name, { type: "application/pdf" }));
          if (e.data === "ok") {
            bc.close();
            say("擷取完成，已在新分頁開啟。");
          }
        };
        win.location.replace(location.pathname + "#edit-" + channel);
        say("已擷取，正在開啟新分頁…");
        setTimeout(() => bc.close(), 90000);
      } else {
        a.click();
        say(
          (action === "open" ? "瀏覽器未開啟分頁，已改為下載。" : "已產生 ") +
            name,
        );
      }
      setTimeout(() => URL.revokeObjectURL(a.href), 300000);
      if (action === "all") dirty = false;
    } catch (e) {
      win?.close();
      if (e === STOP) say("已取消，文件沒有變更。");
      else {
        say(e?.notice || "無法產生檔案，請檢查文件或可用記憶體。");
        console.error(e);
      }
    } finally {
      end();
      desk.inert = false;
      locked = false;
    }
  }
  const on = (id, fn) => (E(id).onclick = fn),
    rail = E("rail"),
    props = E("props"),
    panel = E("panel3"),
    body = E("promptBody"),
    box = E("float3"),
    PDF = PDFLib.PDFDocument;
  let jpg = false,
    sel = -1,
    moving = null,
    sideSeq = 0,
    slide = 0,
    bank = [],
    extras = [],
    clockId,
    areaMode = "",
    stampImage = null;
  let thumbT = 105; // 縮圖寬度
  let editD = false; // 縮圖的「編輯頁面」模式
  const LETTERS = [
      ["H", "read", "手形"],
      ["V", "select", "選取"],
      ["E", "edit", "編輯內容"],
      ["T", "text", "文字"],
      ["P", "pen", "畫筆"],
      ["L", "light", "螢光筆"],
      ["U", "under", "下底線"],
      ["X", "erase", "整筆擦"],
      ["C", "crop", "裁剪"],
      ["K", "tick", "打勾"],
      ["M", "mask", "答案遮罩"],
      ["N", "notes3", "註記清單"],
      ["B", "pages", "編輯頁面"],
    ],
    KEYSD = Object.fromEntries(LETTERS.map(([k, id]) => [id, k]));
  const finger = () => matchMedia("(pointer:coarse)").matches,
    narrow = () => innerWidth < 800,
    base = () => source.name.replace(/\.pdf$/i, ""),
    mk = (w, h) => {
      let c = document.createElement("canvas");
      c.width = Math.max(1, Math.round(w));
      c.height = Math.max(1, Math.round(h));
      // 縮圖等小圖放在一般記憶體；放在顯示卡上，顯示卡重設時會變空白
      if (c.width * c.height < 4e5) c.getContext("2d", { willReadFrequently: true });
      return c;
    };
  const messages = {
    rub: "拖曳擦除部分畫筆或螢光筆筆跡。",
    select: "點選物件後可拖曳，拉圓點可縮放或旋轉。",
    erase: "點一下要移除的整筆註記。",
    snip: "框出一道題目，加入本次工作階段題庫。",
    mask: "框選遮住答案。匯出時保留目前可見的遮罩。",
    black: "黑框只是蓋住。要真的移除，請按「匯出與列印 → 永久塗黑」。",
    laser: "按住移動雷射點。",
    fade: "筆跡約兩秒後消失。",
    spot: "拖曳移動聚光燈。",
    magnify: "拖曳移動放大鏡。",
  };
  function cleanup() {
    extras.forEach((d) => d.destroy());
    extras = [];
    rail.replaceChildren();
    bank = [];
    sideSeq++;
    slide = 0;
    clearInterval(clockId);
    E("clock").textContent = "";
    clearSelection();
  }
  function popup(title, html, ok, label = "確定") {
    E("caption3").textContent = title;
    panel.classList.toggle("wide3", /pickSide|tileView|two3/.test(html));
    body.innerHTML = html;
    E("warn3").textContent = "";
    const yes = E("accept3");
    yes.hidden = !ok;
    yes.textContent = label;
    yes.disabled = false;
    yes.onclick = async () => {
      if (yes.disabled) return;
      yes.disabled = true;
      const end = begin(title);
      try {
        if ((await ok()) !== false) panel.close();
      } catch (e) {
        E("warn3").textContent = e === STOP ? "已取消。" : e.message;
      } finally {
        end();
        yes.disabled = false;
      }
    };
    if (!panel.open) panel.showModal();
  }
  on("close3", () => panel.close());
  function askFiles(accept, fn, multi = false) {
    let input = E("aux3");
    input.value = "";
    input.accept = accept;
    input.multiple = multi;
    input.onchange = () => {
      if (input.files.length) work(() => fn([...input.files]));
    };
    input.click();
  }
  async function work(fn, title) {
    if (locked) return;
    locked = true;
    desk.inert = true;
    say("處理中…");
    const end = begin(title);
    try {
      await fn();
    } catch (e) {
      if (e === STOP) say("已取消，文件沒有變更。");
      else {
        console.error(e);
        say(e?.notice || "操作失敗，請確認檔案格式與裝置記憶體。");
      }
    } finally {
      end();
      desk.inert = false;
      locked = false;
    }
  }
  function download(data, name, type = "application/pdf") {
    let a = document.createElement("a");
    a.href = URL.createObjectURL(
      data instanceof Blob ? data : new Blob([data], { type }),
    );
    a.download = name;
    a.click();
    setTimeout(() => URL.revokeObjectURL(a.href), 120000);
    say("已產生 " + name);
  }
  function pickTab(id) {
    E(id).scrollLeft = 0;
    document.querySelectorAll("[data-panel]").forEach((b) => {
      E(b.dataset.panel).hidden = b.dataset.panel !== id;
      b.classList.toggle("active", b.dataset.panel === id);
    });
    if (doc) {
      tool("read");
      show();
    }
  }
  document
    .querySelectorAll("[data-panel]")
    .forEach(
      (b) =>
        (b.onclick = () => {
          const folded = desk.classList.contains("fold");
          if (b.classList.contains("active")) return fold(!folded);
          if (folded) fold(false);
          pickTab(b.dataset.panel);
        }),
    );
  // 收合工具列，讓文件區更大
  function fold(on, quiet) {
    desk.classList.toggle("fold", on);
    const b = E("fold3");
    b.setAttribute("aria-expanded", !on);
    b.title = on ? "展開工具列" : "收合工具列";
    b.setAttribute("aria-label", b.title);
    if (quiet) return;
    try {
      localStorage.setItem("pdf-fold", on ? "1" : "");
    } catch {}
    if (doc) show();
  }
  on("fold3", () => fold(!desk.classList.contains("fold")));
  try {
    fold(!!localStorage.getItem("pdf-fold"), true);
  } catch {}
  // 寬螢幕把文件分頁放進頂端列，省下一整列
  const wideTop = matchMedia("(min-width:1000px)"),
    placeDocs = () =>
      E("editTools").after(E("docs"));
  wideTop.onchange = () => {
    if (doc) show();
  };
  placeDocs();
  pickTab("art");
  on("newTab", () => window.open("./", "_blank", "noopener"));
  on("quickConvert", () => E("other").click());
  on("railBtn", () => {
    rail.hidden = !rail.hidden;
    if (!rail.hidden) tocBox.hidden = true;
    show();
  });
  function movePage(i, j) {
    if (i === j || j < 0 || j >= pages.length) return;
    change(cur());
    pages.splice(j, 0, ...pages.splice(i, 1));
    go(j);
  }
  let oldPages = [],
    observer;
  function thumbs() {
    if (rail.hidden || !doc) return;
    const same = oldPages.length === pages.length && rail.children.length;
    if (same) {
      for (const [i, b] of [...rail.children].entries()) {
        const on3 = i === pos;
        if ((b.getAttribute("aria-pressed") === "true") !== on3) {
          b.setAttribute("aria-pressed", on3);
          if (on3) b.scrollIntoView({ block: "nearest" });
        }
        if (pages[i] === oldPages[i]) continue;
        b.classList.toggle("marked", !!pages[i].marks.length);
        observer.unobserve(b);
        observer.observe(b);
      }
      oldPages = pages.slice();
      return;
    }
    oldPages = pages.slice();
    const token = ++sideSeq,
      top = rail.scrollTop;
    rail.replaceChildren();
    wantThumb.clear();
    delete rail.dataset.shape;
    observer?.disconnect();
    observer = new IntersectionObserver(
      (entries) => {
        if (token !== sideSeq) return;
        for (const { isIntersecting, target: btn } of entries)
          if (isIntersecting) wantThumb.add(btn);
          else wantThumb.delete(btn);
        pumpThumbs();
      },
      { root: rail, rootMargin: "150px" },
    );
    pages.forEach((p, i) => {
      const b = document.createElement("div"),
        n = document.createElement("span");
      b.className = "th";
      b.tabIndex = 0;
      b.setAttribute("role", "button");
      b.setAttribute("aria-label", "第 " + (i + 1) + " 頁");
      b.setAttribute("aria-pressed", i === pos);
      b.dataset.page = i;
      n.textContent = i + 1;
      b.append(n);
      b.classList.toggle("marked", !!p.marks.length);
      decorate(b, i);
      thumbButtons(b, i);
      dragThumb(b, i);
      b.onclick = (e) => {
        if (e.ctrlKey || e.metaKey || e.shiftKey) return choosePage(i, e);
        if (narrow() && i === pos && !editD) rail.hidden = true;
        else go(i);
      };
      rail.append(b);
      observer.observe(b);
    });
    rail.scrollTop = top;
    rail.children[pos]?.scrollIntoView({ block: "nearest" });
  }
  function blankSize() {
    return '<select id="size3"><option value="595,842">A4 直式</option><option value="842,595">A4 橫式</option><option value="960,540">16:9 白板</option><option value="729,1032">B4 直式</option><option value="1032,729">B4 橫式</option><option value="842,1191">A3 直式</option><option value="1191,842">A3 橫式</option><option value="774,1114">8K 直式</option><option value="1114,774">8K 橫式</option><option value="558,774">16K 直式</option><option value="774,558">16K 橫式</option></select>';
  }
  async function emptyFile(size, count = 1) {
    let out = await PDF.create();
    for (let i = 0; i < count; i++) out.addPage(size);
    return new File([await out.save()], "空白文件.pdf", {
      type: "application/pdf",
    });
  }
  on("newBlank", () =>
    popup("選擇紙張", blankSize(), async () => {
      await open(await emptyFile(E("size3").value.split(",").map(Number)));
    }),
  );
  async function append(files, at, replace = 0, only = "") {
    const arr = [],
      added = [],
      more = [];
    try {
      for (let [k, f] of files.entries()) {
        await step(k, files.length, "讀取 " + f.name);
        const d = await pdfDoc(f);
        added.push(d);
        const want = only ? pageSet(only, d.numPages) : null;
        if (only && !want?.size)
          throw Error(
            "頁碼不正確，這份 PDF 共 " + d.numPages + " 頁，例如 1, 3, 5-8。",
          );
        const from = arr.length;
        for (let i = 1; i <= d.numPages; i++)
          if (!want || want.has(i - 1))
            arr.push({ doc: d, file: f, i, r: 0, marks: [], uid: ++uidN });
        more.push(...(await readToc(d, arr.slice(from))));
      }
    } catch (e) {
      added.forEach((d) => d.destroy());
      throw e;
    }
    extras.push(...added);
    change(cur());
    if (more.length) {
      let k = toc.findIndex((b) => pageOf(b) >= at);
      if (k < 0) k = toc.length;
      toc = [...toc.slice(0, k), ...more, ...toc.slice(k)];
    }
    pages.splice(at, replace, ...arr);
    go(at);
  }
  // 插入頁面：PDF、圖片或空白頁，可指定位置與頁碼
  on("insert3", () => {
    let kind = "file",
      files = [];
    popup(
      "插入頁面",
      '<div id=insKind class=seg3><button data-v=file aria-pressed=true>PDF 或圖片檔案</button><button data-v=blank aria-pressed=false>空白頁</button></div><div id=insFileBox><input id=insFile type=file multiple hidden><button id=insPick class=primary>選擇檔案</button><p id=insNames>可一次選多個 PDF 或照片，照片會放到 A4。</p><label id=insOnlyBox hidden>只插入這些頁（留空就是全部）<input id=insOnly placeholder="例如 1, 3, 5-8" autocomplete=off></label></div><div id=insBlankBox class=cols3 hidden><label>紙張<select id=insSize><option value=same>和本頁一樣大</option>' +
        blankSize().replace(/<\/?select[^>]*>/g, "") +
        '</select></label><label>頁數<input id=insCount type=number min=1 max=100 value=1></label></div><label>插入位置<select id=insAt><option value=after>本頁之後（第 ' +
        (pos + 1) +
        " 頁後面）</option><option value=before>本頁之前</option><option value=end>整份最後面</option><option value=start>整份最前面</option><option value=page>指定頁之後…</option></select></label><label id=insPageBox hidden>第幾頁之後<input id=insPage type=number min=0 max=" +
        pages.length +
        " value=" +
        (pos + 1) +
        "></label>",
      async () => {
        const where = E("insAt").value,
          n = Math.floor(+E("insPage").value);
        if (where === "page" && !(n >= 0 && n <= pages.length))
          throw Error("請輸入 0 到 " + pages.length + " 的頁碼。");
        const at = {
          after: pos + 1,
          before: pos,
          end: pages.length,
          start: 0,
          page: n,
        }[where];
        if (kind === "blank") {
          const count = Math.max(1, Math.min(100, +E("insCount").value || 1));
          let size = E("insSize").value;
          if (size === "same") {
            const s = await rdSize(cur());
            size = [s.w, s.h];
          } else size = size.split(",").map(Number);
          return append([await emptyFile(size, count)], at);
        }
        if (!files.length) throw Error("請先選擇檔案。");
        const only = files.length === 1 ? E("insOnly").value.trim() : "",
          list = [];
        for (const f of files)
          list.push(isPicture(f) ? await photosPdf([f]) : f);
        await append(list, at, 0, only);
      },
      "插入",
    );
    segment("insKind", (v) => {
      kind = v;
      E("insFileBox").hidden = v !== "file";
      E("insBlankBox").hidden = v !== "blank";
    });
    const input = E("insFile");
    if (!/Android|iPhone|iPad/.test(navigator.userAgent))
      input.accept = ".pdf,image/*";
    E("insPick").onclick = () => input.click();
    input.onchange = () => {
      if (!input.files.length) return;
      files = [...input.files];
      E("warn3").textContent = "";
      E("insNames").textContent =
        "已選 " + files.length + " 個：" + files.map((f) => f.name).join("、");
      E("insPick").textContent = "重新選擇";
      E("insOnlyBox").hidden = files.length !== 1 || isPicture(files[0]);
    };
    E("insAt").onchange = () =>
      (E("insPageBox").hidden = E("insAt").value !== "page");
  });
  const isPicture = (f) =>
    f.type.startsWith("image/") || /\.(jpe?g|png|webp|gif|bmp)$/i.test(f.name);
  on("replace3", () => askFiles(".pdf", (fs) => append(fs, pos, 1)));
  on("copy3", () => {
    change(cur());
    pages.splice(pos + 1, 0, { ...cur() });
    go(pos + 1);
  });
  on("move3", () =>
    popup(
      "移至第幾頁",
      '<input type=number id=target min=1 max="' +
        pages.length +
        '" value="' +
        (pos + 1) +
        '">',
      () => {
        let i = +E("target").value - 1;
        if (!pages[i]) throw Error("請輸入有效頁碼");
        movePage(pos, i);
      },
    ),
  );
  on("find3", () =>
    popup(
      "搜尋文字層",
      '<input id=query placeholder="輸入關鍵字"><p id=hits></p>',
      async () => {
        let q = E("query").value.trim();
        if (!q) return false;
        let hits = E("hits");
        hits.replaceChildren();
        for (let [i, p] of pages.entries()) {
          await step(
            i,
            pages.length,
            "搜尋第 " + (i + 1) + " / " + pages.length + " 頁",
          );
          let t = await (await (p.doc || doc).getPage(p.i)).getTextContent();
          if (
            t.items
              .map((x) => x.str)
              .join("")
              .includes(q) ||
            p.marks.some((m) => m.text?.includes(q))
          ) {
            let b = document.createElement("button");
            b.textContent = "第 " + (i + 1) + " 頁";
            b.onclick = () => {
              panel.close();
              go(i);
            };
            hits.append(b);
          }
        }
        if (!hits.children.length)
          hits.textContent = "未找到，掃描頁請先使用 OCR。";
        return false;
      },
      "搜尋",
    ),
  );
  function cropped(p, x, y, u, v) {
    let a = p.view.convertToPdfPoint(x, y),
      b = p.view.convertToPdfPoint(u, v);
    return {
      ...p,
      crop: [
        Math.min(a[0], b[0]),
        Math.min(a[1], b[1]),
        Math.max(a[0], b[0]),
        Math.max(a[1], b[1]),
      ],
    };
  }
  // 視窗側面板：縮圖多選、頁碼輸入與快選。onView(i) 在點縮圖時預覽該頁
  const sideHtml =
    '<aside id=pickSide><b>套用頁面　<span id=pickCount></span></b><input id=pickText placeholder="例如 1, 3, 5-8" aria-label="輸入頁碼" autocomplete=off><div id=pickQuick><button data-q=one>本頁</button><button data-q=all>全部</button><button data-q=odd>奇數</button><button data-q=even>偶數</button><button data-q=wide>橫式</button><button data-q=tall>直式</button><button data-q=none>清除</button></div><div id=pickList></div></aside>';
  function pageText(set) {
    const a = [...set].sort((x, y) => x - y),
      out = [];
    for (let i = 0; i < a.length; i++) {
      const from = a[i];
      while (a[i + 1] === a[i] + 1) i++;
      out.push(from === a[i] ? from + 1 : from + 1 + "-" + (a[i] + 1));
    }
    return out.join(", ");
  }
  function pageSet(text, max = pages.length) {
    const set = new Set();
    text = text
      .replace(/[０-９]/g, (c) => String.fromCharCode(c.charCodeAt(0) - 65248))
      .replace(/\s*[-－–—~～至到]\s*/g, "-");
    for (const part of text.split(/[,，、;；\s]+/).filter(Boolean)) {
      const m = part.match(/^(\d+)(?:-(\d+))?$/);
      if (!m) return null;
      const a = +m[1],
        b = +(m[2] || m[1]);
      if (a < 1 || b < a || b > max) return null;
      for (let i = a; i <= b; i++) set.add(i - 1);
    }
    return set;
  }
  const firstPick = () =>
    picked.size && !picked.has(pos) ? Math.min(...picked) : pos;
  function sidePick(onView, every) {
    let set = picked.size ? new Set(picked) : new Set(every ? pages.keys() : [pos]),
      view = firstPick(),
      last = view,
      bad = false;
    const list = E("pickList"),
      text = E("pickText"),
      token = {},
      items = pages.map((p, i) => {
        const row = document.createElement("div"),
          box = document.createElement("input"),
          b = document.createElement("button"),
          pic = document.createElement("span"),
          no = document.createElement("i");
        row.className = "pick";
        box.type = "checkbox";
        box.setAttribute("aria-label", "選取第 " + (i + 1) + " 頁");
        b.setAttribute("aria-label", "預覽第 " + (i + 1) + " 頁");
        no.textContent = i + 1;
        b.append(pic, no);
        box.onclick = (e) => {
          const on = box.checked;
          if (e.shiftKey)
            for (let n = Math.min(i, last); n <= Math.max(i, last); n++)
              on ? set.add(n) : set.delete(n);
          else on ? set.add(i) : set.delete(i);
          last = i;
          sync();
        };
        b.onclick = () => {
          if (onView) {
            view = i;
            onView(i);
            sync();
          } else box.click();
        };
        row.append(box, b);
        row.dataset.n = i;
        return { row, box, pic };
      });
    function sync(typing) {
      items.forEach((x, i) => {
        x.box.checked = set.has(i);
        x.row.classList.toggle("on", set.has(i));
        x.row.classList.toggle("view", !!onView && i === view);
      });
      E("pickCount").textContent = "已選 " + set.size + " 頁";
      if (!typing) {
        text.value = pageText(set);
        bad = false;
      }
      text.setAttribute("aria-invalid", bad);
    }
    text.oninput = () => {
      const s = pageSet(text.value);
      bad = !s;
      if (s) set = s;
      sync(true);
    };
    text.onkeydown = (e) => {
      if (e.key === "Enter") e.preventDefault();
    };
    for (const b of E("pickQuick").children)
      b.onclick = async () => {
        const q = b.dataset.q,
          next = new Set();
        for (const [i, p] of pages.entries()) {
          let ok =
            q === "all" ||
            (q === "one" && i === pos) ||
            (q === "odd" && i % 2 === 0) ||
            (q === "even" && i % 2 === 1);
          if (q === "wide" || q === "tall") {
            const s = await rdSize(p);
            ok = q === "wide" ? s.w > s.h : s.w <= s.h;
          }
          if (ok) next.add(i);
        }
        if (E("pickList") !== list) return;
        set = next;
        sync();
      };
    list.replaceChildren(...items.map((x) => x.row));
    const seen = new IntersectionObserver(
      (es) => {
        for (const e of es)
          if (e.isIntersecting) {
            seen.unobserve(e.target);
            const n = +e.target.dataset.n;
            rdSize(pages[n])
              .then((s) => {
                const k = Math.min(76 / s.w, 92 / s.h),
                  pic = items[n].pic;
                pic.style.width = s.w * k + "px";
                pic.style.height = s.h * k + "px";
                return rdDraw(pic, pages[n], s, k, rd.token);
              })
              .catch(() => {});
          }
      },
      { root: list, rootMargin: "200px" },
    );
    items.forEach((x) => seen.observe(x.row));
    sync();
    // 避免手機一打開就跳出鍵盤
    if (document.activeElement === text) text.blur();
    const row = items[view].row;
    list.scrollTop = row.offsetTop - list.offsetTop - 40;
    list.scrollLeft = row.offsetLeft - list.offsetLeft - 40;
    return () => {
      if (bad) throw Error("頁碼格式不正確，請輸入 1 到 " + pages.length + "，例如 1, 3, 5-8。");
      if (!set.size) throw Error("請先選擇要處理的頁面。");
      return new Set(set);
    };
  }
  function rotate(list, deg) {
    const next = pages.map((p, i) =>
      list.has(i) ? { ...p, r: (p.r + deg) % 360 } : p,
    );
    change(cur());
    pages = next;
    show();
  }
  // 一排按鈕擇一，回傳目前值給 onPick
  function segment(id, onPick) {
    const list = [...E(id).children];
    for (const b of list)
      b.onclick = () => {
        list.forEach((x) => x.setAttribute("aria-pressed", x === b));
        onPick(b.dataset.v);
      };
  }
  on("turn3", () => {
    let chosen,
      deg = 90;
    popup(
      "旋轉頁面",
      "<div class=withSide>" +
        sideHtml +
        "<div><div id=turnWrap><div id=turnPage></div></div><small id=turnNo></small><div id=turnBy class=seg3><button data-v=270 aria-pressed=false><b>↺</b>向左轉 90°<small>逆時針</small></button><button data-v=90 aria-pressed=true><b>↻</b>向右轉 90°<small>順時針</small></button><button data-v=180 aria-pressed=false><b>⇅</b>轉 180°<small>上下顛倒</small></button></div></div></div>",
      () => rotate(chosen(), deg),
      "旋轉",
    );
    const page = E("turnPage"),
      spinIt = () =>
        (page.style.transform = "rotate(" + (deg === 270 ? -90 : deg) + "deg)");
    let shown = 0;
    async function preview(n) {
      const turn = ++shown,
        s = await rdSize(pages[n]),
        k = 220 / Math.max(s.w, s.h),
        next = document.createElement("div");
      await rdDraw(next, pages[n], s, k, rd.token);
      if (turn !== shown || E("turnPage") !== page) return;
      page.style.width = s.w * k + "px";
      page.style.height = s.h * k + "px";
      page.replaceChildren(...next.childNodes);
      E("turnNo").textContent = "第 " + (n + 1) + " 頁旋轉後的樣子";
      spinIt();
    }
    segment("turnBy", (v) => {
      deg = +v;
      spinIt();
    });
    chosen = sidePick((n) => preview(n).catch(() => {}));
    preview(firstPick()).catch(() => {});
  });
  // 切成兩頁：左右或上下，可調切線、重疊、順序與紙張
  on("half", async () => {
    if (!cur().view) return;
    let chosen;
    popup(
      "切成兩頁或四頁",
      "<div class=withSide>" +
        sideHtml +
        '<div><div id=halfWrap><div id=halfBox><div id=halfPage></div><div id=halfLine></div><div id=halfLine2></div></div><small id=halfNo></small></div><div class=cols3><label>切割方向<select id=halfDir><option value=x>左右兩頁</option><option value=y>上下兩頁</option><option value=xy>四頁（田字形）</option></select></label><label>切線位置　<output id=halfOut>50%</output><input id=halfAt type=range min=10 max=90 step=0.5 value=50></label><label id=halfBox2 hidden>上下切線　<output id=halfOut2>50%</output><input id=halfAt2 type=range min=10 max=90 step=0.5 value=50></label><label>重疊（毫米）<input id=halfLap type=number min=0 max=30 value=0></label></div><label class=line3><input id=halfSwap type=checkbox> <span id=halfSwapText></span></label><div class=cols3><label>切開後的紙張<select id=halfPaper><option value=fit>依切開後的大小</option><option value=a4>放到 A4（自動選直式或橫式）</option></select></label></div></div></div>',
      async () => {
        const x = E("halfDir").value !== "y",
          four = E("halfDir").value === "xy",
          at = +E("halfAt").value / 100,
          at2 = +E("halfAt2").value / 100,
          lap = Math.max(0, Math.min(30, +E("halfLap").value || 0)) / mm / 2,
          swap = E("halfSwap").checked,
          a4 = E("halfPaper").value === "a4",
          list = chosen(),
          next = [];
        let here = 0;
        for (const [i, p] of pages.entries()) {
          if (i === pos) here = next.length;
          if (!list.has(i)) {
            next.push(p);
            continue;
          }
          await step(i, pages.length, "切割第 " + (i + 1) + " 頁");
          const s = await rdSize(p),
            len = x ? s.w : s.h,
            cut = len * at,
            one = Math.min(len, cut + lap),
            two = Math.max(0, cut - lap),
            part = (a, b) => {
              const w = x ? b - a : s.w,
                h = x ? s.h : b - a;
              return {
                ...cropped(
                  { ...p, view: s.v },
                  s.dx + (x ? a : 0),
                  s.dy + (x ? 0 : a),
                  s.dx + (x ? b : s.w),
                  s.dy + (x ? s.h : b),
                ),
                stock: a4
                  ? w > h
                    ? { w: 297, h: 210, r: p.r }
                    : { w: 210, h: 297, r: p.r }
                  : null,
              };
            },
            pair = [part(0, one), part(two, len)];
          if (four) {
            const mid = s.h * at2,
              cell = (a, b, c, d) => ({
                ...cropped({ ...p, view: s.v }, s.dx + a, s.dy + c, s.dx + b, s.dy + d),
                stock: a4 ? (b - a > d - c ? { w: 297, h: 210, r: p.r } : { w: 210, h: 297, r: p.r }) : null,
              }),
              rows = [
                [0, Math.min(s.h, mid + lap)],
                [Math.max(0, mid - lap), s.h],
              ];
            for (const [c, d] of rows) {
              const two4 = [cell(0, one, c, d), cell(two, len, c, d)];
              next.push(...(swap ? two4.reverse() : two4));
            }
            continue;
          }
          next.push(...(swap ? pair.reverse() : pair));
        }
        change(cur());
        pages = next;
        pos = here;
        show();
      },
      "切割",
    );
    const box = E("halfBox"),
      line = E("halfLine"),
      update = () => {
        const x = E("halfDir").value !== "y",
          four = E("halfDir").value === "xy",
          v = E("halfAt").value + "%",
          v2 = E("halfAt2").value + "%";
        E("halfBox2").hidden = !four;
        E("halfLine2").hidden = !four;
        E("halfLine2").style.cssText = "top:" + v2 + ";left:0;right:0;border-top:2px dashed #d2342b";
        E("halfOut2").textContent = v2;
        line.style.cssText = x
          ? "left:" + v + ";top:0;bottom:0;border-left:2px dashed #d2342b"
          : "top:" + v + ";left:0;right:0;border-top:2px dashed #d2342b";
        E("halfOut").textContent = v;
        E("halfSwapText").textContent = four
          ? "右邊排在前面（直書、由右往左讀）"
          : x
          ? "右半頁排在前面（直書、由右往左讀）"
          : "下半頁排在前面";
      };
    E("halfDir").onchange = () => {
      E("halfAt").value = E("halfAt2").value = 50;
      update();
    };
    E("halfAt").oninput = E("halfAt2").oninput = update;
    box.onpointerdown = box.onpointermove = (e) => {
      if (e.type === "pointerdown") box.setPointerCapture(e.pointerId);
      else if (!box.hasPointerCapture(e.pointerId)) return;
      const r = box.getBoundingClientRect();
      if (E("halfDir").value === "xy") E("halfAt2").value = ((e.clientY - r.top) / r.height) * 100;
      E("halfAt").value =
        E("halfDir").value !== "y"
          ? ((e.clientX - r.left) / r.width) * 100
          : ((e.clientY - r.top) / r.height) * 100;
      update();
    };
    let shown = 0;
    async function preview(n, first) {
      const turn = ++shown,
        s = await rdSize(pages[n]);
      if (turn !== shown || E("halfBox") !== box) return;
      // 直式頁面多半要切上下，橫式跨頁多半要切左右
      if (first) E("halfDir").value = s.w > s.h ? "x" : "y";
      update();
      const k = Math.min(300 / s.w, 230 / s.h);
      box.style.width = s.w * k + "px";
      box.style.height = s.h * k + "px";
      E("halfNo").textContent = "預覽第 " + (n + 1) + " 頁";
      const page = document.createElement("div");
      await rdDraw(page, pages[n], s, k, rd.token);
      if (turn === shown) E("halfPage")?.replaceChildren(...page.childNodes);
    }
    chosen = sidePick((n) => preview(n).catch(() => {}));
    await preview(firstPick(), true).catch(() => {});
  });
  const lab = E("cropLab"),
    frame = E("frameCanvas"),
    mm = 25.4 / 72,
    limit = (x, l, h) => Math.max(l, Math.min(h, x)),
    round31 = (x) => Number(x.toFixed(2));
  let preview31,
    W31,
    H31,
    rect31,
    grabbing,
    labToken = 0,
    processing = false;
  const note31 = (s) => (E("msg31").textContent = s);
  // 紙張代號加上直橫，換成寬高（毫米）
  const sheet31 = (name) => {
    const a = PAPERS[name];
    return a && (E("dir31").value === "l" ? [a[1], a[0]] : [...a]);
  };
  const aspect31 = () => {
    const v = E("ratio31").value,
      a = sheet31(v);
    return a ? a[0] / a[1] : { wide: 16 / 9, 1: 1 }[v] || 0;
  };
  function orientedSize(p) {
    return (
      p.stock &&
      ((p.r - p.stock.r) % 180 === 0
        ? [p.stock.w, p.stock.h]
        : [p.stock.h, p.stock.w])
    );
  }
  function paperSize() {
    const v = E("out31").value;
    return v === "other"
      ? ["paperW", "paperH"].map((id) => limit(+E(id).value, 10, 2000))
      : sheet31(v) || null;
  }
  function constrain31(r, W, H, axis = "w", ratio = aspect31()) {
    let { x, y, w, h } = r;
    w = limit(w, Math.min(1, W), W);
    h = limit(h, Math.min(1, H), H);
    if (ratio) {
      w = Math.min(axis === "h" ? h * ratio : w, W, H * ratio);
      h = w / ratio;
    }
    return { x: limit(x, 0, W - w), y: limit(y, 0, H - h), w, h };
  }
  function cover31(r, W, H, warn = true) {
    const ratio = aspect31();
    if (!ratio) return r;
    let w = Math.max(r.w, r.h * ratio),
      h = w / ratio;
    const over = w > W + 0.01 || h > H + 0.01;
    if (over) {
      w = Math.min(W, H * ratio);
      h = w / ratio;
    }
    const out = constrain31(
      { x: r.x + (r.w - w) / 2, y: r.y + (r.h - h) / 2, w, h },
      W,
      H,
    );
    if (warn && over && cuts31(bounds31(preview31), out))
      note31(
        "這個比例會切到頁面內容。要全部保留，請把「裁剪比例」改成自由調整，只選輸出紙張。",
      );
    return out;
  }
  async function scan31(p) {
    const pg = await (p.doc || doc).getPage(p.i),
      v = pg.getViewport({ scale: 1, rotation: (pg.rotate + p.r) % 360 }),
      k = Math.min(3, 1700 / Math.max(v.width, v.height)),
      c = mk(v.width * k, v.height * k);
    await pg.render({
      canvasContext: c.getContext("2d"),
      viewport: v,
      transform: [k, 0, 0, k, 0, 0],
    }).promise;
    if (p.marks.length) {
      let overlay = mk(c.width, c.height);
      draw(overlay, p.marks, v.width, v.height, p.r);
      c.getContext("2d").drawImage(overlay, 0, 0);
    }
    return { c, v, W: v.width * mm, H: v.height * mm };
  }
  function detect31(scan, auto = false) {
    const { W, H } = scan,
      pad = limit(+E("padding31").value, 0, 100),
      b = bounds31(scan);
    if (!b) {
      if (!auto) note31("本頁沒有偵測到內容，已保留整頁。");
      return { x: 0, y: 0, w: W, h: H };
    }
    const x = Math.max(0, b.x - pad),
      y = Math.max(0, b.y - pad),
      r = {
        x,
        y,
        w: Math.min(W, b.x + b.w + pad) - x,
        h: Math.min(H, b.y + b.h + pad) - y,
      };
    if (auto && aspect31() && (r.h * aspect31() > W || r.w / aspect31() > H))
      return r;
    return cover31(r, W, H, !auto);
  }
  // 頁面內容的實際範圍（毫米），空白頁回傳 null
  function bounds31({ c, W, H }) {
    const threshold = +E("threshold").value * 3,
      w = c.width,
      h = c.height,
      a = c.getContext("2d").getImageData(0, 0, w, h).data;
    let left = w,
      top = h,
      right = -1,
      bottom = -1;
    for (let y = 0; y < h; y++)
      for (let x = 0; x < w; x++) {
        const j = (y * w + x) * 4;
        if (a[j] + a[j + 1] + a[j + 2] >= threshold) continue;
        left = Math.min(left, x);
        right = Math.max(right, x);
        top = Math.min(top, y);
        bottom = Math.max(bottom, y);
      }
    if (right < 0) return null;
    return {
      x: (left * W) / w,
      y: (top * H) / h,
      w: ((right + 1 - left) * W) / w,
      h: ((bottom + 1 - top) * H) / h,
    };
  }
  const cuts31 = (b, r) =>
    !!b &&
    (b.x < r.x - 0.8 ||
      b.y < r.y - 0.8 ||
      b.x + b.w > r.x + r.w + 0.8 ||
      b.y + b.h > r.y + r.h + 0.8);
  function render31() {
    let { x, y, w, h } = rect31;
    for (const [id, n] of Object.entries({
      cw31: w,
      ch31: h,
      ct31: y,
      cb31: H31 - y - h,
      cl31: x,
      cr31: W31 - x - w,
    }))
      E(id).value = round31(Math.max(0, n));
    E("dir31").disabled =
      !PAPERS[E("ratio31").value] && !PAPERS[E("out31").value];
    const g = frame.getContext("2d"),
      a = frame.width / W31,
      b = frame.height / H31;
    g.drawImage(preview31.c, 0, 0, frame.width, frame.height);
    g.fillStyle = "#0919348f";
    g.fillRect(0, 0, frame.width, frame.height);
    const box = [x * a, y * b, w * a, h * b];
    g.drawImage(preview31.c, ...box, ...box);
    g.strokeStyle = "#0b6af4";
    g.lineWidth = 4;
    g.strokeRect(...box);
    g.fillStyle = "#1769e4";
    let sz = Math.max(12, frame.width / 35);
    for (let u of [x, x + w])
      for (let v of [y, y + h])
        g.fillRect(u * a - sz / 2, v * b - sz / 2, sz, sz);
    let [sw, sh] = paperSize() || [w, h],
      out = E("outMini"),
      k = 200 / Math.max(sw, sh);
    out.width = Math.max(1, Math.round(sw * k));
    out.height = Math.max(1, Math.round(sh * k));
    let og = out.getContext("2d"),
      s = Math.min(out.width / w, out.height / h);
    og.fillStyle = "white";
    og.fillRect(0, 0, out.width, out.height);
    og.drawImage(
      preview31.c,
      ...box,
      (out.width - w * s) / 2,
      (out.height - h * s) / 2,
      w * s,
      h * s,
    );
    E("measure31").textContent = round31(sw) + " × " + round31(sh) + " mm";
    E("custom31").hidden = E("out31").value !== "other";
    if (review31) {
      review31.list[review31.k].r = rect31;
      bar31();
    }
  }
  // 逐頁檢查：先算好每一頁的裁剪框，再逐頁確認、微調或略過
  let review31 = null,
    halt31 = false;
  function bar31() {
    const on = !!review31,
      multi = E("scope31").value !== "one";
    E("review31").hidden = !on;
    E("scopeBox31").hidden = on;
    E("check31").hidden = on || !multi;
    E("back31").hidden = !on;
    E("apply31").textContent = on ? "全部套用" : "套用裁剪";
    if (!on) return;
    const { list, k } = review31,
      it = list[k],
      bad = list.filter((x) => !x.skip && cuts31(x.box, x.r));
    E("no31").textContent =
      "第 " + (it.i + 1) + " 頁（" + (k + 1) + " / " + list.length + "）";
    E("prevPage31").disabled = !k;
    E("nextPage31").disabled = k === list.length - 1;
    E("skip31").checked = !!it.skip;
    E("state31").textContent = it.skip
      ? "這頁會保留原樣"
      : cuts31(it.box, it.r)
        ? "⚠ 可能切到內容，請確認"
        : "✓ 內容完整";
    E("state31").className = it.skip
      ? ""
      : cuts31(it.box, it.r)
        ? "bad"
        : "good";
    const row = E("bad31");
    row.replaceChildren();
    if (!bad.length) row.textContent = "所有頁面的內容都在框內。";
    else {
      row.append("需要留意：");
      for (const x of bad) {
        const b = document.createElement("button");
        b.textContent = x.i + 1;
        b.setAttribute("aria-label", "前往第 " + (x.i + 1) + " 頁");
        b.setAttribute("aria-pressed", x === it);
        b.onclick = () => visit31(list.indexOf(x));
        row.append(b);
      }
    }
  }
  function busy31(on) {
    processing = on;
    halt31 = false;
    lab.querySelectorAll("button,input,select").forEach((b) => {
      if (b.id !== "cancelLab") b.disabled = on;
    });
    E("cancelLab").textContent = on ? "停止" : "取消";
    if (!on) {
      E("scope31").options[1].disabled = !picked.size;
      bar31();
    }
  }
  async function plan31(scope, check) {
    const list = [],
      index = pages
        .map((_, i) => i)
        .filter((i) =>
          scope === "one" ? i === pos : scope !== "picked" || picked.has(i),
        );
    for (const [n, i] of index.entries()) {
      if (halt31) throw STOP;
      note31(
        (check ? "檢查" : "計算") +
          "第 " +
          (n + 1) +
          " / " +
          index.length +
          " 頁…",
      );
      await rest();
      const p = pages[i],
        scan =
          i === pos
            ? preview31
            : check || scope === "detect"
              ? await scan31(p)
              : null;
      let r;
      if (scope === "detect") r = detect31(scan, true);
      else if (i === pos) r = rect31;
      else {
        const v = scan?.v || (await view31(p)),
          W = v.width * mm,
          H = v.height * mm;
        r = cover31(
          {
            x: (rect31.x / W31) * W,
            y: (rect31.y / H31) * H,
            w: (rect31.w / W31) * W,
            h: (rect31.h / H31) * H,
          },
          W,
          H,
          false,
        );
      }
      list.push({ i, r, box: check ? bounds31(scan) : null });
      if (scan && i !== pos) scan.c.width = 0;
    }
    return list;
  }
  async function view31(p) {
    const pg = await (p.doc || doc).getPage(p.i);
    return pg.getViewport({ scale: 1, rotation: (p.r + pg.rotate) % 360 });
  }
  function use31(scan, r) {
    preview31 = scan;
    W31 = scan.W;
    H31 = scan.H;
    frame.width = scan.c.width;
    frame.height = scan.c.height;
    rect31 = r;
  }
  async function visit31(k) {
    if (processing || !review31?.list[k]) return;
    const token = labToken,
      it = review31.list[k];
    busy31(true);
    try {
      const scan = it.i === pos ? review31.home.scan : await scan31(pages[it.i]);
      if (token !== labToken) return;
      review31.k = k;
      use31(scan, it.r);
      note31("");
      render31();
    } catch (e) {
      note31("無法顯示這一頁。");
    } finally {
      busy31(false);
    }
  }
  on("check31", async () => {
    if (processing) return;
    const token = labToken,
      home = { scan: preview31, r: rect31 };
    busy31(true);
    let list;
    try {
      list = await plan31(E("scope31").value, true);
    } catch (e) {
      note31(e === STOP ? "已停止檢查。" : "檢查失敗，原文件未變更。");
    }
    busy31(false);
    if (!list?.length || token !== labToken) return;
    review31 = { list, k: 0, home };
    const bad = list.findIndex((x) => cuts31(x.box, x.r));
    await visit31(Math.max(0, bad));
    lab.scrollTop = 0;
  });
  on("back31", () => {
    const { scan, r } = review31.home;
    review31 = null;
    use31(scan, r);
    note31("");
    render31();
    bar31();
  });
  on("prevPage31", () => visit31(review31.k - 1));
  on("nextPage31", () => visit31(review31.k + 1));
  E("skip31").onchange = (e) => {
    review31.list[review31.k].skip = e.target.checked;
    bar31();
  };
  E("scope31").onchange = bar31;
  lab.onkeydown = (e) => {
    if (!review31 || /INPUT|SELECT/.test(e.target.tagName)) return;
    const d = { ArrowLeft: -1, PageUp: -1, ArrowRight: 1, PageDown: 1 }[e.key];
    if (!d) return;
    e.preventDefault();
    e.stopPropagation();
    visit31(review31.k + d);
  };

  function coords31(e) {
    let box = frame.getBoundingClientRect();
    return [
      limit(((e.clientX - box.left) * W31) / box.width, 0, W31),
      limit(((e.clientY - box.top) * H31) / box.height, 0, H31),
    ];
  }
  frame.onpointerdown = (e) => {
    if (!e.isPrimary || processing) return;
    frame.setPointerCapture(e.pointerId);
    const [x, y] = coords31(e),
      r = rect31,
      d = Math.min(
        (16 * W31) / frame.getBoundingClientRect().width,
        Math.min(r.w, r.h) / 3,
      );
    const l = Math.abs(x - r.x) <= d,
      t = Math.abs(y - r.y) <= d;
    if (
      (l || Math.abs(x - r.x - r.w) <= d) &&
      (t || Math.abs(y - r.y - r.h) <= d)
    )
      grabbing = { x: r.x + (l ? r.w : 0), y: r.y + (t ? r.h : 0) };
    else if (x >= r.x && x <= r.x + r.w && y >= r.y && y <= r.y + r.h)
      grabbing = { x, y, r };
    else grabbing = { x, y };
  };
  frame.onpointermove = (e) => {
    if (!grabbing || !e.isPrimary) return;
    let [u, v] = coords31(e),
      { x, y, r } = grabbing;
    if (r)
      rect31 = constrain31({ ...r, x: r.x + u - x, y: r.y + v - y }, W31, H31);
    else {
      let w = Math.max(0.5, Math.abs(u - x)),
        h = Math.max(0.5, Math.abs(v - y)),
        a = aspect31();
      if (a) {
        w = Math.min(
          Math.max(w, h * a),
          u < x ? x : W31 - x,
          (v < y ? y : H31 - y) * a,
        );
        h = w / a;
      }
      if (w < 0.5 || h < 0.5) return;
      rect31 = constrain31(
        { x: u < x ? x - w : x, y: v < y ? y - h : y, w, h },
        W31,
        H31,
      );
    }
    render31();
  };
  frame.onpointercancel = frame.onpointerup = () => (grabbing = null);
  for (const [id, key] of Object.entries({
    cw31: "w",
    ch31: "h",
  }))
    E(id).onchange = (e) => {
      rect31 = constrain31(
        { ...rect31, [key]: +e.target.value },
        W31,
        H31,
        key,
      );
      render31();
    };
  // 四邊各裁掉多少。鎖定比例時，另一個方向跟著調整
  function trim31(key, value) {
    const e = {
        t: rect31.y,
        b: H31 - rect31.y - rect31.h,
        l: rect31.x,
        r: W31 - rect31.x - rect31.w,
      },
      all = E("same31").checked,
      a = aspect31(),
      v = Math.max(0, value || 0);
    if (all) e.t = e.b = e.l = e.r = Math.min(v, (Math.min(W31, H31) - 1) / 2);
    else {
      const [len, other] = key === "t" || key === "b" ? [H31, e[key === "t" ? "b" : "t"]] : [W31, e[key === "l" ? "r" : "l"]];
      e[key] = Math.min(v, Math.max(0, len - other - 1));
    }
    let q = { x: e.l, y: e.t, w: W31 - e.l - e.r, h: H31 - e.t - e.b };
    if (a) {
      const mx = q.x + q.w / 2,
        my = q.y + q.h / 2;
      let w = all ? Math.min(q.w, q.h * a) : key === "l" || key === "r" ? q.w : q.h * a;
      w = Math.min(w, W31, H31 * a);
      const h = w / a;
      q = {
        w,
        h,
        x: !all && key === "l" ? q.x : !all && key === "r" ? q.x + q.w - w : mx - w / 2,
        y: !all && key === "t" ? q.y : !all && key === "b" ? q.y + q.h - h : my - h / 2,
      };
      q.x = limit(q.x, 0, W31 - w);
      q.y = limit(q.y, 0, H31 - h);
    }
    rect31 = q;
    render31();
  }
  for (const k of ["t", "b", "l", "r"])
    E("c" + k + "31").onchange = (e) => {
      note31("");
      trim31(k, +e.target.value);
    };
  E("same31").onchange = () => {
    if (E("same31").checked) trim31("t", +E("ct31").value);
  };
  E("ratio31").onchange = E("dir31").onchange = (e) => {
    note31("");
    const v = E("ratio31").value;
    if (PAPERS[v] && e.target.id === "ratio31") E("out31").value = v;
    if (aspect31()) rect31 = cover31(rect31, W31, H31);
    render31();
  };
  for (const id of ["out31", "paperW", "paperH"])
    E(id).onchange = () => {
      if (id !== "out31") E(id).value = limit(+E(id).value, 10, 2000);
      render31();
    };
  function runDetect() {
    note31("");
    rect31 = detect31(preview31);
    render31();
  }
  on("detect31", runDetect);
  on("reset31", () => {
    E("ratio31").value = "0";
    E("same31").checked = false;
    rect31 = { x: 0, y: 0, w: W31, h: H31 };
    note31("");
    render31();
  });
  on("cancelLab", () => {
    if (processing) halt31 = true;
    else lab.close();
  });
  lab.onclose = () => {
    labToken++;
    review31 = null;
    grabbing = null;
    preview31 = null;
    paint();
  };
  lab.oncancel = (e) => {
    if (!processing) return;
    e.preventDefault();
    halt31 = true;
  };
  async function openLab(action = "manual", manual) {
    if (locked || !doc || !cur().view) return;
    const p = cur(),
      token = ++labToken;
    say("準備裁剪預覽…");
    try {
      const result = await scan31(p);
      if (p !== cur() || token !== labToken) return;
      use31(result);
      E("ratio31").value = "0";
      E("scope31").value =
        action === "batch" ? (picked.size ? "picked" : "all") : "one";
      E("scope31").options[1].disabled = !picked.size;
      let stock = orientedSize(p);
      const kept =
        stock &&
        Object.keys(PAPERS).find(
          (k) =>
            Math.abs(Math.min(...stock) - PAPERS[k][0]) < 0.6 &&
            Math.abs(Math.max(...stock) - PAPERS[k][1]) < 0.6,
        );
      E("dir31").value = (stock ? stock[0] > stock[1] : W31 > H31) ? "l" : "p";
      E("same31").checked = false;
      E("out31").value = stock ? kept || "other" : action === "manual" ? "same" : "A4";
      if (stock) {
        E("paperW").value = stock[0];
        E("paperH").value = stock[1];
      }
      rect31 = manual || {
        x: p.dx * mm,
        y: p.dy * mm,
        w: p.w * mm,
        h: p.h * mm,
      };
      note31("");
      if (action === "trim") rect31 = detect31(result);
      if (
        action === "size" &&
        !stock &&
        Math.abs(W31 / H31 - (W31 > H31 ? 297 / 210 : 210 / 297)) < 0.01
      ) {
        E("ratio31").value = "A4";
        rect31 = cover31(rect31, W31, H31);
      }
      render31();
      bar31();
      lab.showModal();
      lab.scrollTop = 0;
      say("裁剪尺寸以毫米顯示。");
    } catch (e) {
      say("無法建立裁剪預覽，請重新開啟文件。");
    }
  }
  on("trim", () => openLab("trim"));
  on("batch", () => openLab("batch"));
  on("size31", () => openLab("size"));
  on("apply31", async () => {
    if (processing) return;
    const stock = paperSize(),
      result = pages.slice();
    busy31(true);
    try {
      const list = (
        review31?.list || (await plan31(E("scope31").value))
      ).filter((x) => !x.skip);
      if (!list.length) {
        note31("所有頁面都設為不裁剪，沒有變更。");
        return;
      }
      for (const [n, { i, r }] of list.entries()) {
        if (halt31) throw STOP;
        if (n % 10 === 0) {
          note31("套用第 " + (n + 1) + " / " + list.length + " 頁…");
          await rest();
        }
        const p = pages[i];
        result[i] = cropped(
          {
            ...p,
            view: await view31(p),
            stock: stock ? { w: stock[0], h: stock[1], r: p.r } : null,
          },
          r.x / mm,
          r.y / mm,
          (r.x + r.w) / mm,
          (r.y + r.h) / mm,
        );
      }
      change(cur());
      pages = result;
      lab.close();
      tool("read");
      await show();
    } catch (e) {
      note31(
        e === STOP ? "已停止，原文件未變更。" : "裁剪失敗，原文件未變更。",
      );
    } finally {
      busy31(false);
    }
  });
  async function resizeOutput(pdf, keep, links, includeProject) {
    const write = async (d) => {
      await step(0, 0, "整理連結、書籤與附件…");
      if (links?.size) linkWrite(d, keep, links);
      writeToc(d, keep);
      // 整份輸出才帶附件；只取部分頁面時不帶
      if (keep === pages)
        for (const c of clips) await until(d.attach(c.data, c.name, { mimeType: c.type, ...(c.note ? { description: c.note } : {}) }));
      if (includeProject) {
        await until(d.flush());
        const projectData = await writeProject(true);
        await step(0, 0, "加入可編輯資料…");
        await until(attachProjectZip(d, projectData));
      }
      await step(0, 0, "寫入 PDF（" + keep.length + " 頁）…");
      return until(d.save({ objectsPerTick: 400 }));
    };
    if (!keep.some((p) => p.stock)) return write(pdf);
    await pdf.flush();
    const out = await PDFLib.PDFDocument.create();
    for (const [i, p] of keep.entries()) {
      await step(i, keep.length, "調整紙張 " + (i + 1) + " / " + keep.length);
      const page = pdf.getPage(i);
      if (!p.stock) {
        out.addPage((await out.copyPages(pdf, [i]))[0]);
        continue;
      }
      let [w, h] = orientedSize(p).map((a) => a / mm),
        rot = page.getRotation().angle;
      if (rot % 180) [w, h] = [h, w];
      let target = out.addPage([w, h]);
      target.setRotation(PDFLib.degrees(rot));
      if (!page.node.Contents()) continue;
      const { x, y, width, height } = page.getCropBox(),
        k = Math.min(w / width, h / height);
      for (const o of links?.get(i) || [])
        o.rect = o.rect.map((v, n) => (n % 2 ? (v - y) * k + (h - height * k) / 2 : (v - x) * k + (w - width * k) / 2));
      const part = await out.embedPage(
        page,
        { left: x, bottom: y, right: x + width, top: y + height },
        [1, 0, 0, 1, -x, -y],
      );
      target.drawPage(part, {
        x: (w - width * k) / 2,
        y: (h - height * k) / 2,
        width: width * k,
        height: height * k,
      });
    }
    return write(out);
  }
  on("odd", () =>
    work(async () => {
      let z = new JSZip();
      for (let k of [0, 1]) {
        let pp = pages.filter((_, i) => i % 2 === k);
        if (pp.length) z.file(k ? "偶數頁.pdf" : "奇數頁.pdf", await make(pp));
      }
      download(await z.generateAsync({ type: "blob" }), base() + "_奇偶.zip");
    }),
  );
  async function img(f) {
    let im = new Image();
    im.src = URL.createObjectURL(f);
    await im.decode();
    URL.revokeObjectURL(im.src);
    im.blob = f;
    return im;
  }
  async function photosPdf(files, name = files[0].name + ".pdf") {
    let out = await PDF.create();
    for (const [n, f] of files.entries()) {
      await step(n, files.length, "加入照片 " + (n + 1) + " / " + files.length);
      let im = await img(f),
        k = Math.min(1, 3200 / Math.max(im.width, im.height)),
        c = mk(im.width * k, im.height * k),
        g = c.getContext("2d");
      g.fillStyle = "white";
      g.fillRect(0, 0, c.width, c.height);
      g.drawImage(im, 0, 0, c.width, c.height);
      let pic = await out.embedJpg(c.toDataURL("image/jpeg", 0.94)),
        p = out.addPage(c.width > c.height ? [842, 595] : [595, 842]),
        { width, height } = pic.scaleToFit(p.getWidth(), p.getHeight());
      p.drawImage(pic, {
        width,
        height,
        x: (p.getWidth() - width) / 2,
        y: (p.getHeight() - height) / 2,
      });
    }
    return new File([await out.save()], name, { type: "application/pdf" });
  }
  on("imgPdf", () =>
    askFiles(
      "image/*",
      async (files) => {
        const f = await photosPdf(files, "照片合併.pdf");
        locked = false;
        await open(f);
      },
      true,
    ),
  );
  for (const t of [
    "rect",
    "ellipse",
    "triangle",
    "dash",
    "both",
    "poly",
    "fade",
  ]) {
    settings[t] = ["#1955cc", [1, 2, 3, 5, 8], 3];
    messages[t] = "拖曳繪製。按住 Shift 可固定比例。";
  }
  function font(m) {
    if (m.family?.startsWith("own:")) m = { ...m, family: m.family.slice(4) };
    const own = m.family?.[0] === "@" ? '"' + m.family.slice(1).replace(/["\\]/g, "") + '", ' : "";
    return (
      (m.italic ? "italic " : "") +
      (m.bold ? "bold " : "") +
      m.size +
      "px " +
      own +
      // 指定繁體字型，避免標點套用日文或簡體字形
      ({
        serif: '"Times New Roman", PMingLiU, "Songti TC", "Noto Serif CJK TC", serif',
        kai: 'DFKai-SB, BiauKaiTC, BiauKai, "標楷體", "AR PL UKai TW", serif',
        monospace: 'Consolas, "Microsoft JhengHei", "PingFang TC", monospace',
      }[m.family] ||
        'system-ui, "Microsoft JhengHei", "PingFang TC", "Noto Sans TC", "Noto Sans CJK TC", sans-serif')
    );
  }
  function bounds(m) {
    if (m.type === "text") return textBounds(m);
    if (m.im) return [m.x, m.y, m.width, m.height];
    if (SPOTS.includes(m.type)) {
      const k = spotR(m),
        [a, b] = m.points[0];
      return [a - k, b - k, k * 2, k * 2];
    }
    let x = Infinity,
      y = x,
      X = -x,
      Y = -x;
    for (const [u, v] of m.points) {
      x = Math.min(x, u);
      X = Math.max(X, u);
      y = Math.min(y, v);
      Y = Math.max(Y, v);
    }
    return [x, y, X - x, Y - y];
  }
  function matrix(m, p) {
    const a = (p.r - m.r + 360) % 360,
      t = new DOMMatrix();
    if (a === 90) t.translateSelf(p.fullW, 0);
    if (a === 180) t.translateSelf(p.fullW, p.fullH);
    if (a === 270) t.translateSelf(0, p.fullH);
    t.rotateSelf(a);
    transformMark(t, m, true);
    return t;
  }
  // 虛線與點線（1、2），間隔隨粗細調整
  function lineStyle(g, m) {
    if (!m.line3) return;
    g.lineCap = "round";
    g.setLineDash(m.line3 === 1 ? [m.size * 2 + 3, m.size * 2 + 4] : [0.01, m.size * 1.6 + 2.5]);
  }
  function transformMark(g, m, mat = false) {
    const [x, y, w, h] = bounds(m),
      cx = x + w / 2,
      cy = y + h / 2;
    if (mat) {
      g.translateSelf(cx + (m.tx || 0), cy + (m.ty || 0))
        .rotateSelf(m.turn || 0)
        .scaleSelf(m.scale || 1)
        .translateSelf(-cx, -cy);
      return;
    }
    g.translate(cx + (m.tx || 0), cy + (m.ty || 0));
    g.rotate(((m.turn || 0) * Math.PI) / 180);
    g.scale(m.scale || 1, m.scale || 1);
    g.translate(-cx, -cy);
  }
  function special(g, m) {
    if (m.type === "rub") g.strokeStyle = "#ffffff";
    if (m.type === "link") {
      if (!m.hidden) drawLink(g, m);
      return true;
    }
    if (m.type === "tick") {
      if (!m.hidden) drawTick(g, m);
      return true;
    }
    if (m.hidden || drawExtra(g, m) || drawInk(g, m)) return true;
    if (m.im) {
      g.globalAlpha = m.opacity ?? 1;
      g.imageSmoothingEnabled = true;
      g.imageSmoothingQuality = "high"; // 大圖縮小時筆畫才不會斷裂
      if (m.cut) {
        const [l, t, w, h] = m.cut,
          W = m.im.width,
          H = m.im.height;
        g.drawImage(m.im, l * W, t * H, w * W, h * H, m.x, m.y, m.width, m.height);
      } else g.drawImage(m.im, m.x, m.y, m.width, m.height);
      return true;
    }
    if (m.type === "text") {
      if (m.back) {
        g.fillStyle = m.backColor || "white";
        g.fillRect(...m.back);
        if (m.frame) {
          g.strokeStyle = m.frame;
          g.lineWidth = 0.8;
          g.strokeRect(...m.back);
        }
      }
      g.globalAlpha = m.opacity ?? 1;
      drawBox(g, m);
      g.fillStyle = m.color;
      return false;
    }
    if (
      ![
        "rect",
        "ellipse",
        "triangle",
        "dash",
        "both",
        "poly",
        "mask",
        "black",
        "snip",
      ].includes(m.type)
    )
      return false;
    const [a, b] = m.points[0],
      [u, v] = m.points.at(-1),
      x = Math.min(a, u),
      y = Math.min(b, v),
      w = Math.abs(a - u),
      h = Math.abs(b - v);
    g.lineWidth = m.size || 2;
    g.beginPath();
    g.lineJoin = "round";
    lineStyle(g, m);
    if (["black", "mask"].includes(m.type)) {
      g.fillStyle = m.type === "black" ? "black" : "#183c71";
      g.fillRect(x, y, w, h);
      return true;
    }
    if (m.type === "ellipse")
      g.ellipse(x + w / 2, y + h / 2, w / 2, h / 2, 0, 0, Math.PI * 2);
    else if (m.type === "rect" || m.type === "snip") {
      if (m.type === "snip") {
        g.strokeStyle = "#1c64cb";
        g.setLineDash([4, 3]);
      }
      g.rect(x, y, w, h);
    } else if (["triangle", "poly"].includes(m.type)) {
      let n = m.type === "triangle" ? 3 : 6;
      for (let i = 0; i < n; i++) {
        let r = (2 * Math.PI * i) / n;
        g.lineTo(
          x + w / 2 + (Math.sin(r) * w) / 2,
          y + h / 2 - (Math.cos(r) * h) / 2,
        );
      }
      g.closePath();
    } else {
      if (m.type === "dash") g.setLineDash([9, 6]);
      g.moveTo(a, b);
      g.lineTo(u, v);
      if (m.line3) {
        g.stroke();
        g.setLineDash([]);
        g.beginPath();
      }
      if (m.type === "both")
        for (let [i, j, k, l] of [
          [a, b, u, v],
          [u, v, a, b],
        ]) {
          let angle = Math.atan2(j - l, i - k);
          for (let r of [angle + 0.5, angle - 0.5]) {
            g.moveTo(i, j);
            g.lineTo(i - 14 * Math.cos(r), j - 14 * Math.sin(r));
          }
        }
    }
    if (m.fill && FILLS.includes(m.type)) {
      g.save();
      g.fillStyle = m.fill;
      g.fill();
      g.restore();
    }
    g.stroke();
    return true;
  }
  function clearSelection() {
    sel = -1;
    extra.clear();
    guides = [];
    moving = null;
    // 選取模式下面板保持開著，點選物件時頁面才不會左右跳動
    props.hidden = mode !== "select" || innerWidth < 800 || !cur();
    if (!props.hidden) objectList();
    E("lens").hidden = true;
  }
  function objectList() {
    props.innerHTML =
      '<div class=pHead><b>本頁物件</b><button id=closeObj aria-label="關閉">✕</button></div><small>點選頁面上的物件，或從這裡選。</small>' +
      (cur().marks.length ? "" : "<p>這頁還沒有加入任何物件。</p>");
    on("closeObj", () => {
      tool("read");
      props.hidden = true;
    });
    cur().marks.forEach((m, i) => {
      const b = document.createElement("button");
      b.className = "item";
      b.textContent =
        i +
        1 +
        "　" +
        (m.hidden ? "（隱藏）" : "") +
        (m.locked ? "🔒" : "") +
        (m.field ? "欄位　" : "") +
        (m.text?.slice(0, 12) || markName(m));
      b.disabled = !!m.field;
      b.onclick = () => inspect(i);
      props.append(b);
    });
  }
  function outline() {
    const p = cur();
    if (mode !== "select" || trimC) return;
    const g = ink.getContext("2d"),
      px = +ink.dataset.scale || 1;
    if (content && blocks) {
      g.save();
      g.scale(ink.width / p.w, ink.height / p.h);
      g.translate(-p.dx, -p.dy);
      drawBlocks(g);
      g.restore();
    }
    if (!p.marks[sel]) return;
    for (const i of [sel, ...extra]) {
      const m = p.marks[i];
      if (!m) continue;
      g.save();
      g.scale(ink.width / p.w, ink.height / p.h);
      g.translate(-p.dx, -p.dy);
      const t = matrix(m, p);
      g.transform(t.a, t.b, t.c, t.d, t.e, t.f);
      g.strokeStyle = m.locked ? "#8a97a3" : "#1e68df";
      g.lineWidth = 1.5 / (px * (m.scale || 1));
      g.setLineDash([5 / px, 3 / px]);
      const [x, y, w, h] = bounds(m);
      g.strokeRect(x - 4, y - 4, w + 8, h + 8);
      g.restore();
    }
    g.save();
    g.scale(ink.width / p.w, ink.height / p.h);
    g.translate(-p.dx, -p.dy);
    drawHandles(g, p);
    g.restore();
  }
  function removeMark(i) {
    let p = cur();
    change({ ...p, marks: p.marks.filter((_, j) => i !== j) });
    clearSelection();
    paint();
    controls();
  }
  function hit(x, y) {
    const p = cur();
    for (let i = p.marks.length - 1; i >= 0; i--) {
      const m = p.marks[i];
      if (m.hidden || m.field) continue;
      const q = matrix(m, p).inverse().transformPoint({ x, y }),
        [l, t, w, h] = bounds(m),
        pad = 6 / (m.scale || 1);
      if (
        q.x >= l - pad &&
        q.y >= t - pad &&
        q.x <= l + w + pad &&
        q.y <= t + h + pad
      )
        return i;
    }
    return -1;
  }
  function specialDown(e, x, y, m) {
    if (["laser", "spot", "magnify"].includes(mode)) {
      ink.setPointerCapture(e.pointerId);
      lensAt(e);
      return true;
    }
    if (PLOT.includes(mode)) {
      plotDown(x, y, { ...m, unit: { ...unit } });
      return true;
    }
    if (lifting) return true;
    if (mode === "select" || mode === "erase") {
      const typeNow = mode === "select" && content && !multi && !e.shiftKey && e.pointerType !== "touch" ? hit(x, y) : -1;
      if (typeNow >= 0 && inText(cur().marks[typeNow], x, y)) {
        e.preventDefault();
        typeOn(typeNow, snapshot(), "old", null, e);
        dragPick(e);
        return true;
      }
      const held = mode === "select" && grab(x, y);
      if (held) {
        moving = { ...held, x, y, m: cur().marks[sel], before: snapshot() };
        ink.setPointerCapture(e.pointerId);
        return true;
      }
      const i = hit(x, y);
      const b = i < 0 && content && !multi && blockAt(x, y);
      if (b) {
        takeBlock(e, x, y, b);
        return true;
      }
      if (i < 0) {
        if (!multi) clearSelection();
        paint();
        return true;
      }
      if (mode === "erase") {
        if (cur().marks[i].locked) say("這個物件已鎖定。");
        else removeMark(i);
        return true;
      }
      if ((e.shiftKey || multi) && sel >= 0) {
        if (i !== sel) {
          if (!extra.delete(i)) extra.add(i);
        } else if (extra.size) {
          sel = [...extra][0];
          extra.delete(sel);
        }
        inspect(sel, true);
        return true;
      }
      if (i !== sel && !extra.has(i)) inspect(i);
      startMove(x, y);
      ink.setPointerCapture(e.pointerId);
      return true;
    }
    return false;
  }
  // 點是不是落在文字框裡面（不含外框）
  function inText(m, x, y) {
    if (m.text === undefined || m.field || m.locked || m.hidden) return false;
    const q = matrix(m, cur()).inverse().transformPoint({ x, y }),
      [l, t, w, h] = bounds(m);
    return q.x >= l && q.y >= t && q.x <= l + w && q.y <= t + h;
  }
  // 按住原有內容：先取出。文字裡面是打字與選字，外框和圖片才是拖曳
  async function takeBlock(e, x, y, b) {
    let held = true,
      last = [x, y],
      lastE = e;
    const [bx, by, bw, bh] = b.box,
      inside = b.kind === "text" && e.pointerType !== "touch" && x >= bx && y >= by && x <= bx + bw && y <= by + bh,
      up = () => (held = false),
      track = (v) => v.pointerId === e.pointerId && held && ((last = point(v)), (lastE = v));
    e.preventDefault();
    window.addEventListener("pointerup", up);
    window.addEventListener("pointercancel", up);
    window.addEventListener("pointermove", track);
    const before = await lift(b);
    window.removeEventListener("pointerup", up);
    window.removeEventListener("pointercancel", up);
    window.removeEventListener("pointermove", track);
    if (!before) return;
    const i = cur().marks.length - 1,
      far =
        Math.hypot(last[0] - x, last[1] - y) * (+ink.dataset.scale || 1) > 6;
    if (inside) {
      typeOn(i, before, "lift", b, e);
      if (held) dragPick(e);
      if (far) pickTo(lastE);
      return;
    }
    inspect(i);
    if (held || far) {
      startMove(x, y);
      moving.before = before;
      moving.block = b;
      if (far) {
        moving.on = true;
        moveGroup(last[0] - x, last[1] - y);
      }
      if (!held) finishMove();
      else
        try {
          ink.setPointerCapture(e.pointerId);
        } catch {
          finishMove();
        }
      paint();
    } else if (b.kind === "text") typeOn(i, before, "lift", b, { clientX: e.clientX, clientY: e.clientY });
    else record(before);
  }
  const within = ([l, t, w, h], [x, y]) => x >= l && y >= t && x <= l + w && y <= t + h;
  function specialMove(e) {
    if (["laser", "spot", "magnify"].includes(mode)) {
      lensAt(e);
      return true;
    }
    if (plot) {
      pending = { ...plot, points: [...plot.points, point(e)] };
      paint();
      return true;
    }
    if (moving) {
      const [x, y] = point(e),
        dx = x - moving.x,
        dy = y - moving.y;
      if (moving.kind) moveHandle(x, y, e);
      // 手指輕點會有些微位移，超過 3 px 才算拖曳
      else if (
        moving.on ||
        Math.hypot(dx, dy) * (+ink.dataset.scale || 1) > (content ? 6 : 3)
      ) {
        moving.on = true;
        moveGroup(dx, dy, e.altKey);
      }
      paint();
      return true;
    }
    if (content && e.pointerType === "mouse" && !typing) {
      const q = point(e),
        b = hit(...q) >= 0 ? null : blockAt(...q);
      if (b !== hoverBlock) {
        hoverBlock = b;
        paint();
      }
      if (sel < 0)
        ink.style.cursor = b ? (b.kind === "text" && within(b.box, q) ? "text" : "move") : hit(...q) >= 0 ? (inText(cur().marks[hit(...q)], ...q) ? "text" : "move") : "default";
    }
    if (mode === "select" && e.pointerType === "mouse" && sel >= 0) {
      const q = point(e),
        at = hit(...q),
        write = content && (at >= 0 ? inText(cur().marks[at], ...q) : hoverBlock?.kind === "text" && within(hoverBlock.box, q)),
        h = !write && grab(...q);
      ink.style.cursor = write
        ? "text"
        : h
        ? {
            size: "nwse-resize",
            wrap: "ew-resize",
            tall: "ns-resize",
            turn: "grab",
          }[h.kind]
        : at >= 0 || hoverBlock
          ? "move"
          : "default";
    }
    return false;
  }
  function finishMove() {
    if (mode === "laser") {
      E("lens").hidden = true;
      return true;
    }
    if (plot) return true;
    if (!moving) return false;
    guides = [];
    const { on: went, block, before, kind } = moving;
    if (!went && !kind && content && !extra.size && !multi) {
      // 沒有拖動就是點一下：文字直接修改，圖片保持選取
      moving = null;
      if (cur().marks[sel]?.text !== undefined)
        typeOn(sel, before, block ? "lift" : "old", block);
      else if (block) record(before);
      paint();
      return true;
    }
    if (moving.before.pages[pos] !== cur()) {
      history.push(moving.before);
      future = [];
      dirty = true;
      version++;
      controls();
    }
    moving = null;
    paint();
    return true;
  }
  function finishBox(m) {
    if (m.type === "mdist") {
      m.points = [m.points[0], m.points.at(-1)];
      if (span(m.points) < 3) {
        paint();
        say("請按住拖曳，從一端拉到另一端。");
        return true;
      }
    }
    if (m.type === "rub") {
      eraseSome(m);
      return true;
    }
    if (m.type === "fade") {
      const p = cur();
      let c = mk(ink.width, ink.height);
      draw(c, [m], p.w, p.h, p.r, p);
      c.style.cssText =
        "position:absolute;inset:0;width:100%;height:100%;pointer-events:none";
      E("paper").append(c);
      paint();
      setTimeout(() => c.remove(), 1800);
      return true;
    }
    if (m.type === "link") {
      m.points = [m.points[0], m.points.at(-1)];
      const [, , w, h] = linkRect(m);
      paint();
      if (w < 4 || h < 4) say("請按住拖曳，框出一個範圍。");
      else linkDialog(m);
      return true;
    }
    if (m.type !== "snip") return false;
    let [x, y, w, h] = bounds(m),
      p = cur(),
      k = sheet.width / p.w;
    paint();
    if (w < 3 || h < 3) return true;
    let c = mk(w * k, h * k),
      g = c.getContext("2d");
    for (let s of [sheet, ink])
      g.drawImage(
        s,
        (x - p.dx) * k,
        (y - p.dy) * k,
        w * k,
        h * k,
        0,
        0,
        c.width,
        c.height,
      );
    bank.push(c);
    say("已加入第 " + bank.length + " 題，點選「題庫與組卷」查看。");
    return true;
  }
  function putImage(im, at) {
    let p = cur(),
      w = Math.min(p.w * 0.45, (p.h * 0.45 * im.width) / im.height),
      h = (w * im.height) / im.width;
    add({
      type: "image",
      im,
      width: w,
      height: h,
      x: at ? limit(at[0] - w / 2, p.dx, p.dx + p.w - w) : p.dx + p.w * 0.15,
      y: at ? limit(at[1] - h / 2, p.dy, p.dy + p.h - h) : p.dy + p.h * 0.18,
      r: p.r,
    });
    tool("select");
    inspect(cur().marks.length - 1);
  }
  on("insert", () =>
    askFiles("image/*", (fs) => dropImages(fs), true),
  );
  on("sign", () => {
    popup(
      "手寫簽名",
      '<canvas id="signC" width=900 height=320 style="width:100%;background:#f0f5fc;touch-action:none"></canvas><button id=wipe>清除</button><small>加入簽名字樣，不具數位簽章驗證功能。</small>',
      () => putImage(c),
      "加入簽名",
    );
    let c = E("signC"),
      g = c.getContext("2d");
    g.lineWidth = 5;
    g.lineCap = "round";
    g.strokeStyle = "#14243a";
    c.onpointerdown = (e) => {
      c.setPointerCapture(e.pointerId);
      g.beginPath();
      g.moveTo(
        (e.offsetX * 900) / c.clientWidth,
        (e.offsetY * 320) / c.clientHeight,
      );
    };
    c.onpointermove = (e) => {
      if (c.hasPointerCapture(e.pointerId)) {
        g.lineTo(
          (e.offsetX * 900) / c.clientWidth,
          (e.offsetY * 320) / c.clientHeight,
        );
        g.stroke();
      }
    };
    on("wipe", () => g.clearRect(0, 0, 900, 320));
  });
  on("stamp", () =>
    popup(
      "批次浮水印與頁碼",
      '<label>浮水印文字<input id=stampTxt placeholder="可留白"></label><label><input id=pgNo type=checkbox checked> 頁尾加頁碼</label><label>起始頁碼<input id=firstNo type=number value=1></label>',
      async () => {
        let list = [];
        for (let [j, p] of pages.entries()) {
          let pg = await (p.doc || doc).getPage(p.i),
            v = pg.getViewport({ scale: 1, rotation: (pg.rotate + p.r) % 360 }),
            [x, y, u, t] = p.crop
              ? v.convertToViewportRectangle(p.crop)
              : [0, 0, v.width, v.height],
            cx = (x + u) / 2,
            cy = (y + t) / 2,
            marks = p.marks.slice(),
            text = E("stampTxt").value;
          if (text) {
            let size = Math.min(52, (Math.abs(u - x) * 0.65) / text.length);
            marks.push({
              type: "text",
              text,
              size,
              x: cx - (text.length * size) / 2,
              y: cy - size / 2,
              r: p.r,
              turn: -25,
              opacity: 0.23,
              color: "#536780",
            });
          }
          if (E("pgNo").checked)
            marks.push({
              type: "text",
              text: String(+E("firstNo").value + j),
              x: cx - 6,
              y: Math.max(y, t) - 26,
              r: p.r,
              size: 12,
              color: "#172940",
            });
          list.push({ ...p, marks });
        }
        change(cur());
        pages = list;
        show();
      },
    ),
  );
  function lensAt(e) {
    const l = E("lens"),
      x = e.offsetX,
      y = e.offsetY;
    l.hidden = false;
    l.replaceChildren();
    l.style.background =
      mode === "spot"
        ? "radial-gradient(circle at " +
          x +
          "px " +
          y +
          "px, transparent 86px, #081328c9 100px)"
        : mode === "laser"
          ? "radial-gradient(circle at " +
            x +
            "px " +
            y +
            "px, white 1px,#ff2525 5px,transparent 13px)"
          : "none";
    if (mode === "magnify") {
      let c = mk(340, 340),
        g = c.getContext("2d"),
        k = sheet.width / sheet.clientWidth;
      c.style.cssText =
        "position:absolute;border:3px solid white;border-radius:100%;width:170px;height:170px;background:white;left:" +
        (x - 85) +
        "px;top:" +
        (y - 85) +
        "px";
      for (let s of [sheet, ink])
        g.drawImage(
          s,
          (x - 42.5) * k,
          (y - 42.5) * k,
          85 * k,
          85 * k,
          0,
          0,
          340,
          340,
        );
      l.append(c);
    }
  }
  ink.onpointerleave = () => {
    if (["laser", "magnify"].includes(mode)) E("lens").hidden = true;
  };
  on("curtain", () => {
    let l = E("lens");
    if (!l.hidden) {
      l.hidden = true;
      return;
    }
    tool("read");
    l.replaceChildren();
    l.hidden = false;
    l.style.background = "linear-gradient(transparent 25%,#18324a 25%)";
    let n = 25;
    l.style.pointerEvents = "auto";
    l.onclick = () => {
      n += 15;
      l.style.background =
        "linear-gradient(transparent " + n + "%,#18324a " + n + "%)";
      if (n >= 100) {
        l.hidden = true;
        l.style.pointerEvents = "none";
        l.onclick = null;
      }
    };
    say("點一下遮幕，逐步往下揭示。");
  });
  function masks(all) {
    let p = cur(),
      a = p.marks.slice(),
      i = a.findIndex((m) => m.type === "mask" && !m.hidden);
    if (all)
      a = a.map((m) => (m.type === "mask" ? { ...m, hidden: false } : m));
    else if (i >= 0) a[i] = { ...a[i], hidden: true };
    else return say("沒有尚未揭曉的遮罩。");
    change({ ...p, marks: a });
    paint();
    controls();
  }
  on("reveal", () => masks(false));
  on("resetMask", () => masks(true));
  function project(b) {
    desk.classList.toggle("projection", b);
    E("endProject").hidden = !b;
    layout3();
    if (b) {
      // 剛選完檔案時瀏覽器可能不准直接全螢幕，改成點一下再進入
      desk.requestFullscreen?.().catch(() => {
        if (!desk.classList.contains("projection")) return;
        tip9("點一下畫面，進入全螢幕", 6000);
        desk.addEventListener(
          "click",
          (e) => {
            if (!desk.classList.contains("projection") || document.fullscreenElement) return;
            if (!e.target.closest("button")) e.stopPropagation();
            desk.requestFullscreen().catch(() => {});
          },
          { capture: true, once: true },
        );
      });
      zoom = "page";
      // 選取類工具先放下，點畫面才能翻頁
      if (["pick", "select"].includes(mode)) tool("read");
      desk.classList.toggle("rest9", mode === "read");
    } else if (document.fullscreenElement) document.exitFullscreen();
    full9(b);
    if (!b) penShow(false);
    penAsk(b);
    show();
  }
  on("project", () => project(true));
  on("endProject", () => project(false));
  document.addEventListener("fullscreenchange", () => {
    if (!document.fullscreenElement && desk.classList.contains("projection"))
      project(false);
  });
  on("white", () =>
    work(async () => append([await emptyFile([960, 540])], pos + 1)),
  );
  on("timer3", () =>
    popup(
      "倒數計時",
      "<label>秒數<input type=number id=seconds value=60 min=1></label>",
      () => {
        let n = Math.max(1, Math.floor(+E("seconds").value)),
          end = Date.now() + n * 1000;
        clearInterval(clockId);
        function tick() {
          let left = Math.max(0, Math.ceil((end - Date.now()) / 1000));
          E("clock").textContent =
            Math.floor(left / 60) + ":" + String(left % 60).padStart(2, "0");
          if (!left) clearInterval(clockId);
        }
        clockId = setInterval(tick, 300);
        tick();
      },
      "開始",
    ),
  );
  on("random3", () =>
    popup(
      "隨機抽號",
      '<label>班級人數<input type=number min=1 max=999 id=people value=30></label><strong id=winner style="font-size:58px"></strong>',
      () => {
        E("winner").textContent =
          Math.floor(
            Math.random() * Math.max(1, Math.floor(+E("people").value)),
          ) +
          1 +
          " 號";
        return false;
      },
      "抽一位",
    ),
  );
  on("bank", () => {
    if (!bank.length) return say("先用「框選題目」拖曳擷取題目。");
    popup(
      "題庫與組卷",
      blankSize() +
        "<label>欄數<select id=cols><option>1</option><option>2</option></select></label><label>計算留白（毫米）<input id=gap3 type=number value=25 min=0 max=90></label><div id=qlist></div><small>題目為框選當下的畫面。切換文件或關閉網頁前請先匯出。</small>",
      async () => {
        if (!bank.length) return false;
        let out = await PDF.create(),
          size = E("size3").value.split(",").map(Number),
          [W, H] = size,
          cols = +E("cols").value,
          gap = Math.max(0, Math.min(90, +E("gap3").value)) * 2.835,
          cw = (W - 50) / cols,
          y = 28,
          col = 0,
          p = out.addPage(size);
        for (let [i, c] of bank.entries()) {
          let pic = await out.embedPng(c.toDataURL()),
            { width, height } = pic.scaleToFit(cw - 34, H - 60 - gap);
          if (y + height + gap > H - 24) {
            y = 28;
            if (++col >= cols) {
              col = 0;
              p = out.addPage(size);
            }
          }
          p.drawText(i + 1 + ".", {
            x: 24 + col * cw,
            y: H - y - 12,
            size: 12,
          });
          p.drawImage(pic, {
            x: 49 + col * cw,
            y: H - y - height,
            width,
            height,
          });
          y += height + gap + 6;
        }
        download(await out.save(), base() + "_組卷.pdf");
      },
      "下載考卷 PDF",
    );
    function list() {
      E("qlist").replaceChildren();
      bank.forEach((c, i) => {
        let div = document.createElement("div");
        div.className = "q";
        div.innerHTML =
          "<b>第 " +
          (i + 1) +
          ' 題</b> <button>上移</button><button>下載 PNG</button><button>移除</button><br><img alt="題目預覽">';
        div.lastChild.src = c.toDataURL();
        let [up, down, del] = div.querySelectorAll("button");
        up.disabled = !i;
        up.onclick = () => {
          bank.splice(i - 1, 0, ...bank.splice(i, 1));
          list();
        };
        down.onclick = () =>
          c.toBlob((b) => download(b, "題目" + (i + 1) + ".png"));
        del.onclick = () => {
          bank.splice(i, 1);
          list();
        };
        E("qlist").append(div);
      });
    }
    list();
  });
  async function eachCanvas(fn, k = 2, pp = pages) {
    const lib = await import("./pdf.min.mjs"),
      d = await lib.getDocument({
        data: await make(pp),
        isEvalSupported: false,
        useSystemFonts: true,
        cMapUrl: new URL("cmaps/", document.baseURI).href,
        cMapPacked: true,
      }).promise;
    try {
      for (let i = 0; i < d.numPages; i++) {
        await step(
          i,
          d.numPages,
          "處理第 " + (i + 1) + " / " + d.numPages + " 頁",
        );
        const p = await d.getPage(i + 1),
          v = p.getViewport({ scale: 1 }),
          view = p.getViewport({
            scale: Math.min(
              k,
              7600 / Math.max(v.width, v.height),
              Math.sqrt(9000000 / (v.width * v.height)),
            ),
          }),
          c = mk(view.width, view.height);
        await until(
          p.render({ canvasContext: c.getContext("2d"), viewport: view })
            .promise,
        );
        await fn(c, i, v, p);
        p.cleanup();
      }
    } finally {
      await d.destroy();
    }
  }
  on("pair3", () =>
    work(async () => {
      popup("雙頁對照", '<div style="display:flex;gap:5px" id=double3></div>');
      panel.style.width = "96vw";
      panel.onclose = () => {
        panel.style.width = "";
        panel.onclose = null;
      };
      await eachCanvas(
        (c) => {
          c.style.width = "49%";
          c.style.alignSelf = "start";
          E("double3").append(c);
        },
        1.5,
        pages.slice(pos, pos + 2),
      );
    }),
  );
  on("jpg", () => {
    jpg = true;
    ask(false, true);
    E("rangeTitle").textContent = "PDF 轉 JPG";
    E("rangeHelp").textContent = "輸入頁碼範圍，多頁會打包為 ZIP。";
  });
  on("flatten", () => {
    if (
      confirm(
        "將每頁可見內容重新繪為圖片，生成全新 PDF。原文字、連結與表單均不保留。請確認所有敏感內容已完整遮住。",
      )
    )
      work(async () => {
        let o = await PDF.create();
        await eachCanvas(async (c, i, v) => {
          let pic = await o.embedPng(c.toDataURL());
          o.addPage([v.width, v.height]).drawImage(pic, {
            width: v.width,
            height: v.height,
          });
        }, 2.5);
        download(await o.save(), base() + "_點陣.pdf");
      });
  });
  async function loadScript(src) {
    await new Promise((ok, no) => {
      let s = document.createElement("script");
      s.src = src;
      s.onload = ok;
      s.onerror = no;
      document.head.append(s);
    });
  }
  on("ppt", () =>
    work(async () => {
      if (!window.PptxGenJS) await loadScript("pptxgen.min.js");
      let ppt = new PptxGenJS();
      ppt.layout = "LAYOUT_WIDE";
      await eachCanvas((c, i, v) => {
        let k = Math.min(13.333 / v.width, 7.5 / v.height),
          w = v.width * k,
          h = v.height * k;
        ppt.addSlide().addImage({
          data: c.toDataURL("image/jpeg", 0.95),
          x: (13.333 - w) / 2,
          y: (7.5 - h) / 2,
          w,
          h,
        });
      });
      download(await ppt.write({ outputType: "blob" }), base() + ".pptx");
    }),
  );
  async function textExport(excel) {
    let lines = [],
      book;
    if (excel) {
      if (!window.XLSX) await loadScript("xlsx.mini.min.js");
      book = XLSX.utils.book_new();
    }
    for (let [i, p] of pages.entries()) {
      await step(
        i,
        pages.length,
        "擷取第 " + (i + 1) + " / " + pages.length + " 頁",
      );
      let pg = await (p.doc || doc).getPage(p.i),
        items = (await pg.getTextContent()).items,
        rows = [],
        row = [],
        last;
      for (const t of items) {
        if (!t.str) continue;
        let [x, y] = t.transform.slice(4);
        if (
          p.crop &&
          (x < p.crop[0] || x > p.crop[2] || y < p.crop[1] || y > p.crop[3])
        )
          continue;
        if (last && Math.abs(y - last) > 3 && row.length) {
          rows.push(row);
          row = [];
        }
        last = y;
        row.push(t.str);
        if (t.hasEOL) {
          rows.push(row);
          row = [];
        }
      }
      if (row.length) rows.push(row);
      if (excel)
        XLSX.utils.book_append_sheet(
          book,
          XLSX.utils.aoa_to_sheet(rows),
          "Page " + (i + 1),
        );
      else
        lines.push(
          "## 第 " +
            (i + 1) +
            " 頁\n\n" +
            rows.map((r) => r.join(" ")).join("\n"),
        );
    }
    if (excel)
      download(
        XLSX.write(book, { type: "array", bookType: "xlsx" }),
        base() + ".xlsx",
        "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet",
      );
    else
      download(
        lines.join("\n\n"),
        base() + ".md",
        "text/markdown;charset=utf-8",
      );
  }
  for (let id of ["excel", "md"])
    on(id, () => {
      if (
        confirm(
          "只擷取 PDF 原始文字層，包含被註記遮蓋的字，無法還原完整表格。掃描件請先 OCR。要繼續嗎？",
        )
      )
        work(() => textExport(id === "excel"));
    });
  function invisibleFont(pdf) {
    const ctx = pdf.context,
      N = PDFLib.PDFName.of,
      reg = (o) => ctx.register(ctx.obj(o));
    const desc = reg({
      Type: "FontDescriptor",
      FontName: "MSung-Light",
      Flags: 4,
      FontBBox: [0, -200, 1000, 900],
      ItalicAngle: 0,
      Ascent: 880,
      Descent: -120,
      CapHeight: 700,
      StemV: 80,
    });
    const cid = reg({
      Type: "Font",
      Subtype: "CIDFontType0",
      BaseFont: "MSung-Light",
      CIDSystemInfo: {
        Registry: PDFLib.PDFString.of("Adobe"),
        Ordering: PDFLib.PDFString.of("CNS1"),
        Supplement: 4,
      },
      FontDescriptor: desc,
      DW: 1000,
    });
    const map = ctx.register(
      ctx.flateStream(
        "/CIDInit /ProcSet findresource begin\n12 dict begin begincmap\n/CIDSystemInfo << /Registry (Adobe) /Ordering (UCS) /Supplement 0 >> def\n/CMapName /TextMap def /CMapType 2 def\n1 begincodespacerange\n<0000> <ffff>\nendcodespacerange\n1 beginbfrange\n<0000> <ffff> <0000>\nendbfrange\nendcmap CMapName currentdict /CMap defineresource pop end end",
      ),
    );
    return reg({
      Type: "Font",
      Subtype: "Type0",
      BaseFont: "MSung-Light",
      Encoding: "Identity-H",
      DescendantFonts: [cid],
      ToUnicode: map,
    });
  }
  // 逐頁辨識；fn(辨識結果, 畫布, 頁序, 頁面尺寸)
  async function ocrEach(list, fn) {
    try {
      await eachCanvas(
        async (c, i, v) => {
          const page = "第 " + (i + 1) + " / " + list.length + " 頁，";
          await fn(
            await until(
              PdfOcr.read(c, (t) => {
                if (job && !job.off) E("jobText").textContent = page + t;
              }),
            ),
            c,
            i,
            v,
          );
        },
        3,
        list,
      );
    } finally {
      PdfOcr.close();
    }
  }
  async function ocrText(list) {
    const out = [];
    await ocrEach(list, (r) => out.push(r.text));
    return out;
  }
  async function ocrPdf(list) {
    const out = await PDF.create(),
      fontRef = invisibleFont(out);
    let count = 0;
    await ocrEach(list, async (res, c, i, v) => {
      const page = out.addPage([v.width, v.height]),
        k = v.width / c.width;
      page.drawImage(await out.embedJpg(c.toDataURL("image/jpeg", 0.93)), {
        width: v.width,
        height: v.height,
      });
      page.node.setFontDictionary(PDFLib.PDFName.of("OCR"), fontRef);
      let ops = "";
      for (const l of res.lines) {
        const t = l.text.replace(/[\uD800-\uDFFF]/g, "");
        if (!t) continue;
        const [x0, y0, x1, y1] = l.box.map((n) => n * k),
          // 文字行進方向：一般 0、直排或頁面右轉往下、左轉往上、顛倒往左
          turn = l.upright ? (res.turn + 90) % 360 : res.turn,
          turned = res.turn === 90 ? 270 : res.turn === 270 ? 90 : res.turn,
          way = l.upright ? turn : turned,
          long = way % 180 ? y1 - y0 : x1 - x0,
          high = Math.max(1, way % 180 ? x1 - x0 : y1 - y0),
          [a, b, x, y] = {
            0: [1, 0, x0, v.height - y1],
            90: [0, -1, x0, v.height - y0],
            270: [0, 1, x1, v.height - y1],
            180: [-1, 0, x1, v.height - y0],
          }[way],
          hex = t
            .split("")
            .map((ch) => ch.charCodeAt(0).toString(16).padStart(4, "0"))
            .join("");
        ops +=
          "BT /OCR " +
          high.toFixed(2) +
          " Tf 3 Tr " +
          ((100 * long) / t.length / high).toFixed(2) +
          " Tz " +
          [a, b, -b, a, x.toFixed(2), y.toFixed(2)].join(" ") +
          " Tm <" +
          hex +
          "> Tj ET\n";
        count++;
      }
      if (ops)
        page.node.addContentStream(
          out.context.register(out.context.flateStream(ops)),
        );
    });
    if (!count) throw Error("沒有辨識到文字，請換用清晰的掃描檔。");
    download(await out.save(), base() + "_OCR.pdf");
  }
  on("ocr3", () => {
    if (!doc) return;
    let chosen,
      kind = "text";
    popup(
      "OCR 文字辨識",
      "<div class=withSide>" +
        sideHtml +
        "<div><div id=ocrKind class=seg3><button data-v=text aria-pressed=true>取得文字<small>可複製、下載</small></button><button data-v=pdf aria-pressed=false>可搜尋的 PDF<small>外觀不變，可選字</small></button></div><p>辨識繁體中文和英文。歪斜、有陰影、橫放、顛倒、直排和左右兩欄的頁面都會自動處理。手寫字、公式和表格容易出錯，請核對。</p><p>第一次使用會下載約 27 MB 的辨識模型，之後可離線使用。每頁約幾秒到十幾秒，可中途取消。可搜尋的 PDF 只包含所選的頁面。</p></div></div>",
      async function go(sure) {
        const set = chosen(),
          index = [...set].sort((a, b) => a - b),
          list = index.map((i) => pages[i]);
        // 本來就有文字的 PDF 不必 OCR，重新辨識反而容易認錯
        if (sure !== true && (await hasWords(list))) {
          popup(
            "這份文件不用 OCR",
            "<p>裡面本來就有文字，可以直接選取、複製和搜尋。重新辨識反而容易認錯字，表格也會變亂。</p><p>要改成 Word，請按「匯出 Word」。</p><button id=ocrAnyway>仍要用 OCR 辨識</button>",
            () => void setTimeout(() => E("word3").click()),
            "匯出 Word",
          );
          E("ocrAnyway").onclick = () => {
            E("close3").click();
            work(() => go(true), "OCR 文字辨識");
          };
          return false;
        }
        if (kind === "pdf") return ocrPdf(list);
        const text = await ocrText(list);
        if (!text.some(Boolean))
          throw Error("沒有辨識到文字，請換用清晰的掃描檔。");
        popup(
          "辨識結果",
          "<textarea id=ocrOut rows=14 aria-label=辨識結果></textarea><div class=line3><button id=ocrCopy class=primary>複製全部</button><button id=ocrSave>下載文字檔</button><span id=ocrNote role=status></span></div><small>可直接在這裡修改，再複製或下載。</small>",
        );
        E("ocrOut").value =
          list.length > 1
            ? text
                .map((t, n) => "【第 " + (index[n] + 1) + " 頁】\n" + t)
                .join("\n\n")
            : text[0];
        E("ocrCopy").onclick = async () => {
          try {
            await navigator.clipboard.writeText(E("ocrOut").value);
          } catch {
            E("ocrOut").select();
            document.execCommand("copy");
          }
          E("ocrNote").textContent = "已複製";
        };
        E("ocrSave").onclick = () =>
          download("\ufeff" + E("ocrOut").value, base() + "_文字.txt", "text/plain;charset=utf-8");
        return false;
      },
      "開始辨識",
    );
    segment("ocrKind", (v) => (kind = v));
    chosen = sidePick();
  });
  on("ocrBar", () => E("ocr3").click());
  on("diffGo", () =>
    askFiles(".pdf,application/pdf", async (fs) => {
      const f = fs[0];
      setTimeout(async () => {
        await open(f);
        if (doc) E("diff3").click();
      }, 60);
    }),
  );
  on("photoGo", () => E("photo3").click());
  on("quickOcr", () => {
    E("other").click();
    document.querySelectorAll("nav button")[1].click();
  });
  let installer;
  window.addEventListener("beforeinstallprompt", (e) => {
    e.preventDefault();
    installer = e;
  });
  on("install3", () => {
    const phone = /Android|iPhone|iPad/.test(navigator.userAgent);
    popup(
      "安裝 Leafold PDF",
      (phone
        ? "<p><b>手機、平板</b>：在瀏覽器選單選「加到主畫面」，就能像 App 一樣開啟。</p><p><b>Windows 電腦</b>：請用電腦開啟這個網頁下載安裝檔。</p>"
        : '<p><b>Windows 10、11</b>：下載安裝檔後點兩下。不需要系統管理員權限，可離線使用，也能在「設定 → 應用程式」移除。</p><a class=get3 href="PDFHelperSetup.msi?v=3.11" download="LeafoldPDF_安裝程式.msi">下載 Windows 安裝檔</a><p>出現「Windows 已保護您的電腦」時，按「其他資訊」→「仍要執行」。這是因為程式沒有購買數位簽章。</p><p><b>其他電腦、Chromebook</b>：用 Chrome 或 Edge 開啟這個網頁，按網址列右側的安裝圖示。</p>') +
        "<small>瀏覽器安裝的版本第一次請保持連線，看到「離線工具已就緒」後才能離線使用。Windows 安裝版有新版時會通知，下載後再安裝一次即可。</small>",
      installer
        ? async () => {
            await installer.prompt();
            installer = null;
          }
        : null,
      "用瀏覽器安裝",
    );
  });
  if ("serviceWorker" in navigator)
    navigator.serviceWorker
      .register("./sw.js")
      .then(() => navigator.serviceWorker.ready)
      .then(() => {
        if (!doc) say("離線工具已就緒　·　文件只在本機處理");
      })
      .catch(() => {
        if (!doc) say("目前為連線模式。");
      });

  const docs = [],
    picked = new Set(),
    ctx = E("ctx3");
  let active = -1,
    lastPicked = -1,
    outlineList = [],
    editPen = false;
  function hold() {
    if (active < 0) return;
    docs[active] = Object.assign(docs[active] ?? {}, {
      source,
      doc,
      pages,
      pos,
      zoom,
      dirty,
      history,
      future,
      extras,
      bank,
      toc,
      clips,
    });
  }
  function drawTabs() {
    const row = E("docs");
    row.hidden = active < 0;
    row.replaceChildren();
    docs.forEach((t, i) => {
      const wrap = document.createElement("div"),
        b = document.createElement("button"),
        x = document.createElement("button");
      b.textContent =
        ((i === active ? dirty : t.dirty) ? "● " : "") + (t.disk?.name || t.source.name);
      b.title = t.disk?.name || t.source.name;
      b.onclick = () => {
        if (i !== active) switchTab(i);
      };
      wrap.classList.toggle("current", i === active);
      // 新開的文件閃三下；頁籤重畫時從同一個時間點接著閃
      t.born ??= performance.now();
      const age = performance.now() - t.born;
      if (age < 2100) {
        wrap.classList.add("fresh");
        wrap.style.animationDelay = -age + "ms";
      }
      x.textContent = "×";
      x.title = "關閉 " + t.source.name;
      x.onclick = () => closeTab(i);
      wrap.oncontextmenu = (e) =>
        context(e, [
          ["切換至此文件", () => switchTab(i)],
          [
            "另開視窗（原檔）",
            () => {
              let u = URL.createObjectURL(t.source);
              window.open(u, "_blank", "noopener");
              setTimeout(() => URL.revokeObjectURL(u), 120000);
            },
          ],
          ["關閉文件", () => closeTab(i)],
        ]);
      wrap.append(b, x);
      row.append(wrap);
    });
    const plus = document.createElement("button");
    plus.className = "plus3";
    plus.textContent = "＋";
    plus.title = "再開一份 PDF";
    plus.setAttribute("aria-label", plus.title);
    plus.onclick = () => E("openBtn").click();
    row.append(plus);
    row
      .querySelector(".current")
      ?.scrollIntoView({ block: "nearest", inline: "nearest" });
  }
  function switchTab(i, keep = false) {
    if (!keep) hold();
    serial++;
    ({
      source,
      doc,
      pages,
      pos,
      zoom,
      dirty,
      history,
      future,
      extras,
      bank,
      toc,
      clips,
    } = docs[i]);
    tocAt = clipAt = -1;
    active = i;
    E("titleFile").textContent = source.name;
    resetUI();
    tool("read");
    drawTabs();
    show();
  }
  function resetUI() {
    oldPages = [];
    rail.replaceChildren();
    picked.clear();
    syncPicked();
    clearSelection();
    clearInterval(clockId);
    E("clock").textContent = "";
    sideSeq++;
    E("titleFile").classList.add("opened");
  }
  function closeTab(i) {
    hold();
    let t = docs[i];
    if (
      (t.dirty || unsavedBank(t.bank)) &&
      !confirm("還有編輯或題庫沒有儲存。可先按「儲存」保留，下次再繼續。仍要關閉？")
    )
      return;
    let next =
      i === active
        ? Math.min(i, docs.length - 2)
        : active - (i < active ? 1 : 0);
    docs.splice(i, 1);
    forget(t.key);
    t.doc.destroy();
    t.extras.forEach((d) => d.destroy());
    if (docs.length) return switchTab(next, true);
    serial++;
    active = -1;
    doc = null;
    source = null;
    dirty = false;
    pages = [];
    history = [];
    future = [];
    extras = [];
    bank = [];
    toc = [];
    clips = [];
    tocBox.hidden = true;
    clipBox.hidden = true;
    drawRecent();
    resetUI();
    E("titleFile").textContent = "文件工作區";
    E("titleFile").classList.remove("opened");
    E("workspace").hidden =
      E("viewbar").hidden =
      E("editTools").hidden =
      E("docs").hidden =
      E("saveEdit").disabled =
      E("keep3").disabled =
      E("saveProj").disabled =
        true;
    E("shortcut31").hidden = true;
    E("introEdit").hidden = false;
    penShow(false);
    say("文件已關閉。");
  }
  // ----- 多層選單：電腦往旁邊展開，手機改成底部面板逐層進入 -----
  // 項目格式：[名稱, 動作或子選單, 快捷鍵, 停用, 上方分隔線, 圖示, 勾選]
  let menuTimer,
    menuFrom = null;
  const sheetMenu = () => innerWidth < 800;
  function closeMenu(back = false) {
    clearTimeout(menuTimer);
    ctx.hidden = true;
    ctx.replaceChildren();
    E("menu31").setAttribute("aria-expanded", "false");
    if (back) menuFrom?.focus({ preventScroll: true });
    menuFrom = null;
  }
  function cutMenus(depth) {
    clearTimeout(menuTimer);
    for (const m of [...ctx.children].slice(depth + 1)) m.remove();
    for (const b of ctx.children[depth]?.querySelectorAll("[aria-expanded]") ||
      [])
      b.setAttribute("aria-expanded", "false");
  }
  function menuPanel(items, depth, title, back) {
    const box = document.createElement("div");
    box.className = "menu3";
    box.setAttribute("role", "menu");
    box.setAttribute("aria-label", title || "功能選單");
    if (title || back) {
      const h = document.createElement(back ? "button" : "b");
      h.className = "head3";
      h.textContent = (back ? "‹　" : "") + title;
      if (back) {
        h.setAttribute("aria-label", "返回上一層，" + title);
        h.onclick = back;
      }
      box.append(h);
    }
    const pics = items.some((x) => x?.[5]);
    for (const item of items) {
      if (!item) continue;
      const [name, act, key, off, sep, path, checked] = item,
        b = document.createElement("button"),
        label = document.createElement("span"),
        sub = Array.isArray(act);
      b.setAttribute("role", "menuitem");
      if (pics)
        b.insertAdjacentHTML(
          "beforeend",
          path ? icon(path) : "<svg aria-hidden=true></svg>",
        );
      label.textContent = name;
      b.append(label);
      b.disabled = !!off;
      if (sep) b.classList.add("sep");
      if (checked) {
        b.classList.add("now");
        b.setAttribute("aria-current", "true");
      }
      if (key || sub) {
        const k = document.createElement("kbd");
        k.textContent = sub ? "›" : key;
        if (sub) k.className = "more3";
        b.append(k);
      }
      if (sub) {
        b.setAttribute("aria-haspopup", "menu");
        b.setAttribute("aria-expanded", "false");
        const show3 = (focus) => {
          if (sheetMenu()) {
            const old = box.scrollTop;
            ctx.replaceChildren(
              menuPanel(act, depth + 1, name, () => {
                ctx.replaceChildren(box);
                box.scrollTop = old;
                b.focus({ preventScroll: true });
              }),
            );
            return;
          }
          if (b.getAttribute("aria-expanded") !== "true") {
            cutMenus(depth);
            b.setAttribute("aria-expanded", "true");
            const next = menuPanel(act, depth + 1, "");
            next.setAttribute("aria-label", name);
            ctx.append(next);
            const r = b.getBoundingClientRect(),
              p = box.getBoundingClientRect(),
              w = next.offsetWidth;
            next.style.left =
              Math.max(
                4,
                p.right + w - 3 > innerWidth ? p.left - w + 3 : p.right - 3,
              ) + "px";
            next.style.top =
              limit(r.top - 6, 4, Math.max(4, innerHeight - next.offsetHeight - 4)) +
              "px";
          }
          if (focus)
            ctx.children[depth + 1]
              ?.querySelector("button:enabled")
              ?.focus({ preventScroll: true });
        };
        b.open3 = show3;
        b.onclick = () => show3(false);
      } else
        b.onclick = () => {
          closeMenu();
          act();
        };
      // 滑過就展開；稍等一下，斜著移向子選單時才不會被切換
      b.onpointerenter = (e) => {
        if (e.pointerType !== "mouse" || sheetMenu()) return;
        clearTimeout(menuTimer);
        menuTimer = setTimeout(
          () => {
            if (!b.isConnected) return;
            if (sub && !b.disabled) b.open3(false);
            else cutMenus(depth);
          },
          ctx.children[depth + 1] ? 220 : 90,
        );
      };
      box.append(b);
    }
    // 進到子選單後，取消父層尚未執行的切換
    box.onpointerenter = () => clearTimeout(menuTimer);
    return box;
  }
  function context(e, items, title = "") {
    e.preventDefault();
    e.stopPropagation?.();
    closeMenu();
    const box = menuPanel(items, 0, title);
    ctx.hidden = false;
    ctx.append(box);
    if (sheetMenu()) return;
    box.style.left =
      limit(e.clientX, 4, Math.max(4, innerWidth - box.offsetWidth - 4)) + "px";
    box.style.top =
      limit(e.clientY, 4, Math.max(4, innerHeight - box.offsetHeight - 4)) +
      "px";
  }
  document.addEventListener("pointerdown", (e) => {
    if (!ctx.hidden && !ctx.contains(e.target) && !e.target.closest("#menu31"))
      closeMenu();
  });
  window.addEventListener("resize", () => {
    if (!ctx.hidden) closeMenu();
  });
  // 回傳 true 表示已處理
  function menuKey(e) {
    const panels = [...ctx.children],
      b = document.activeElement,
      depth = panels.findIndex((m) => m.contains(b)),
      box = panels[Math.max(0, depth)],
      bs = [...box.querySelectorAll("button:enabled")],
      i = bs.indexOf(b),
      at = (k) => bs[(k + bs.length) % bs.length]?.focus();
    if (e.key === "Escape" || e.key === "ArrowLeft") {
      const back = box.querySelector("button.head3");
      if (back) back.click();
      else if (depth > 0) {
        const from = panels[depth - 1].querySelector("[aria-expanded=true]");
        cutMenus(depth - 1);
        from?.focus({ preventScroll: true });
      } else if (e.key === "Escape") closeMenu(true);
    } else if (e.key === "ArrowRight") b.open3?.(true);
    else if (e.key === "ArrowDown") at(i + 1);
    else if (e.key === "ArrowUp") at(i < 0 ? -1 : i - 1);
    else if (e.key === "Home") at(0);
    else if (e.key === "End") at(-1);
    else if (["Enter", " "].includes(e.key) && b.open3) b.open3(true);
    else if (e.key === "Tab") closeMenu(true);
    else {
      if (!["Enter", " ", "Control", "Meta", "Shift", "Alt"].includes(e.key))
        closeMenu();
      return false;
    }
    return true;
  }

  let clipboard31 = null;
  function copy31(cut = false) {
    if (sel < 0) return;
    clipboard31 = [sel, ...extra]
      .sort((a, b) => a - b)
      .map((i) => ({ ...cur().marks[i], locked: false }));
    // 記住複製當下的系統剪貼簿內容，之後從別處複製的圖文才會優先
    const tag = clipboard31.map((m) => m.text || "").join("\n").trim() || "PDF 物件";
    copyTag = null;
    navigator.clipboard?.writeText(tag).then(
      () => (copyTag = tag),
      () => {},
    );
    if (cut) removeSelected();
    say(cut ? "已剪下註記。" : "已複製註記，可在本工具內貼上。");
  }
  function paste31(at) {
    if (!clipboard31) return;
    const p = cur(),
      [x, y, w, h] = union(clipboard31.map((m) => boxOf(m, p))),
      cx = x + w / 2,
      cy = y + h / 2,
      X = at ? at[0] : limit(cx + 12, p.dx + p.w * 0.1, p.dx + p.w * 0.9),
      Y = at ? at[1] : limit(cy + 12, p.dy + p.h * 0.1, p.dy + p.h * 0.9),
      list = clipboard31.map((m) => shift(m, X - cx, Y - cy, p));
    tool("select");
    const n = p.marks.length;
    change({ ...cur(), marks: [...cur().marks, ...list] });
    extra = new Set(list.map((_, i) => n + i).slice(1));
    inspect(n, true);
    controls();
  }
  function duplicate31() {
    copy31();
    paste31();
  }
  stage.oncontextmenu = menu31;
  function actual31() {
    zoom = 1;
    show();
  }
  on("prev31", () => E("undoEdit").click());
  on("next31", () => E("redoEdit").click());
  on("menu31", () => {
    if (!ctx.hidden) return closeMenu();
    if (locked || !doc) return;
    endType();
    const b = E("menu31").getBoundingClientRect();
    context(
      { clientX: b.left, clientY: b.bottom + 3, preventDefault() {} },
      allMenus(),
    );
    menuFrom = E("menu31");
    menuFrom.setAttribute("aria-expanded", "true");
  });
  on("help31", () =>
    popup(
      "編輯快捷鍵",
      "<p>Ctrl + Z　上一步（復原）<br>Ctrl + Y 或 Ctrl + Shift + Z　下一步（重做）<br>Ctrl + 加號／減號　放大／縮小<br>Ctrl + 0　100%<br>Ctrl + 滑鼠滾輪　縮放文件</p><p>選取註記後，Ctrl + C／X／V 複製、剪下或貼上，Ctrl + D 建立副本，Delete 刪除，方向鍵微調位置（加 Shift 一次移動 10 點）。拖曳時按 Alt 可暫停自動貼齊。註記剪貼簿只在本工具內使用。</p><p>Ctrl + O 開啟、Ctrl + S 儲存、Ctrl + Shift + S 存可編輯版、Ctrl + P 列印、Ctrl + F 搜尋、Ctrl + H 尋找並取代、Ctrl + K 尋找工具。Page Up／Page Down 翻頁。Mac 可用 ⌘ 代替 Ctrl。</p><p><b>單鍵切換工具</b>（沒有在打字時）<br>" +
        LETTERS.map(([k, , n]) => "<kbd>" + k + "</kbd> " + n).join("　") +
        "<br>按 Esc 回到手形。</p>",
    ),
  );
  stage.addEventListener(
    "wheel",
    (e) => {
      if ((!e.ctrlKey && !e.metaKey) || locked || !doc || !e.deltaY) return;
      e.preventDefault();
      E(e.deltaY < 0 ? "plus" : "minus").click();
    },
    { passive: false },
  );
  document.addEventListener(
    "keydown",
    (e) => {
      if (
        desk.hidden ||
        locked ||
        e.isComposing ||
        document.querySelector("dialog[open]")
      )
        return;
      if (!ctx.hidden) {
        if (menuKey(e)) {
          e.preventDefault();
          e.stopImmediatePropagation();
          return;
        }
      }
      if (
        !doc ||
        e.altKey ||
        !(e.ctrlKey || e.metaKey) ||
        e.target.isContentEditable ||
        /INPUT|TEXTAREA|SELECT/.test(e.target.tagName)
      )
        return;
      let key = e.key.toLowerCase();
      if (key === "=" || e.code === "NumpadAdd") key = "+";
      if (e.code === "NumpadSubtract") key = "-";
      const commands = {
        "+": () => E("plus").click(),
        "-": () => E("minus").click(),
        0: actual31,
      };
      if (sel >= 0)
        Object.assign(commands, {
          c: () => copy31(),
          x: () => copy31(true),
          d: duplicate31,
        });
      if (Object.hasOwn(commands, key)) {
        e.preventDefault();
        e.stopImmediatePropagation();
        commands[key]();
      }
    },
    true,
  );

  function syncPicked() {
    E("selected3").hidden = !picked.size;
    E("pickedLabel").textContent = "已選 " + picked.size + " 頁";
    for (let [i, b] of [...rail.children].entries()) {
      b.classList.toggle("chosen", picked.has(i));
      let cb = b.querySelector("input");
      if (cb) cb.checked = picked.has(i);
    }
  }
  function choosePage(i, e) {
    if (e.shiftKey && lastPicked >= 0) {
      for (let j = Math.min(i, lastPicked); j <= Math.max(i, lastPicked); j++)
        picked.add(j);
    } else if (picked.has(i)) picked.delete(i);
    else picked.add(i);
    lastPicked = i;
    syncPicked();
  }
  function decorate(b, i) {
    const cb = document.createElement("input");
    cb.type = "checkbox";
    cb.checked = picked.has(i);
    cb.setAttribute("aria-label", "選取第 " + (i + 1) + " 頁");
    cb.onclick = (e) => {
      e.stopPropagation();
      choosePage(i, e);
    };
    b.append(cb);
    b.classList.toggle("chosen", picked.has(i));
    b.oncontextmenu = (e) => {
      const list = target(i),
        many = list.length,
        put3 = (at) => () => shiftPages(list, at),
        pick = (fn) => () => {
          picked.clear();
          pages.forEach((_, k) => fn(k) && picked.add(k));
          syncPicked();
        },
        at = (id) => () => {
          pos = i;
          E(id).click();
        };
      context(
        e,
        [
          editD
            ? ["完成編輯", () => editPages(false), KEYSD.pages]
            : ["編輯頁面（多選、旋轉、刪除）", () => editPages(true, i), KEYSD.pages],
          ["在前面插入", insertItems(i), "", false, true],
          ["在後面插入", insertItems(i + 1)],
          ["複製", () => copyPages3(list)],
          ["旋轉", turnItems((d) => turnPages(list, d)), "", false, true],
          [
            "移動",
            [
              ["往前一頁", put3(list[0] - 1), "Alt+↑", !list[0]],
              [
                "往後一頁",
                put3(list.at(-1) + 2),
                "Alt+↓",
                list.at(-1) === pages.length - 1,
              ],
              ["移到最前面", put3(0), "", false, true],
              ["移到最後面", put3(pages.length)],
              ["移到指定頁…", at("move3"), "", many > 1, true],
            ],
          ],
          [
            "裁切與分割",
            [
              ["去白邊…", at("trim")],
              ["調整成 A4…", at("size31")],
              ["切成兩頁…", at("half")],
              ["切成四頁…", at("quarter3")],
              ["兩頁拼一頁…", at("join2")],
              ["一張放四份…", at("join4")],
              ["去除底色…", at("whiten3")],
            ],
          ],
          [
            "選取頁面",
            [
              [picked.has(i) ? "取消選取此頁" : "選取此頁", () => choosePage(i, {})],
              ["全部", pick(() => true), "", false, true],
              ["奇數頁", pick((k) => k % 2 === 0)],
              ["偶數頁", pick((k) => k % 2 === 1)],
              ["取消選取", cancelPicked, "", !picked.size],
            ],
            "",
            false,
            true,
          ],
          [
            "擷取成新檔…",
            () => {
              ask(false);
              range.value = list.map((k) => k + 1).join(",");
            },
          ],
          viaBtn("上一步", "undoEdit", "Ctrl+Z", true, ""),
          viaBtn("下一步", "redoEdit", "Ctrl+Y", false, ""),
          [
            many > 1 ? "刪除 " + many + " 頁" : "刪除此頁",
            () => (finger() ? askDrop(list) : dropPages(list)),
            "Delete",
            many >= pages.length,
            true,
          ],
        ],
        many > 1 ? "已選 " + many + " 頁" : "第 " + (i + 1) + " 頁",
      );
    };
  }
  function cancelPicked() {
    picked.clear();
    lastPicked = -1;
    syncPicked();
  }
  on("all3", () => {
    pages.forEach((_, i) => picked.add(i));
    syncPicked();
  });
  on("cancel3", cancelPicked);
  on("half3", () => E("half").click());
  on("joinPicked", () => E("join2").click());
  on("turnPicked", () => E("turn3").click());
  on("delete3", () => {
    if (picked.size >= pages.length) return say("至少需保留一頁。");
    let a = pages.filter((_, i) => !picked.has(i));
    change(cur());
    pages = a;
    cancelPicked();
    go(Math.min(pos, a.length - 1));
  });
  on("take3", () => {
    ask(false);
    range.value = [...picked]
      .sort((a, b) => a - b)
      .map((i) => i + 1)
      .join(",");
  });
  on("layers", () => {
    if (!props.hidden && sel < 0) {
      tool("read");
      props.hidden = true;
      return;
    }
    tool("select");
    clearSelection();
    props.hidden = false;
    objectList();
    paint();
  });
  E("pct").onchange = (e) => {
    zoom = +e.target.value;
    show();
  };
  document.addEventListener("keydown", (e) => {
    if (
      desk.hidden ||
      locked ||
      document.querySelector("dialog[open]") ||
      /INPUT|SELECT|TEXTAREA/.test(e.target.tagName)
    )
      return;
    if (e.key === "Escape") {
      closeMenu();
      tool("read");
      paint();
      return;
    }
    if (e.ctrlKey || e.metaKey) {
      const id = {
        o: "openBtn",
        s: canK ? "keep3" : "saveEdit",
        p: "print3",
        f: "find3",
        h: "swap3",
        y: "redoEdit",
      }[e.key.toLowerCase()];
      if (e.shiftKey && e.key.toLowerCase() === "s") {
        e.preventDefault();
        saveProject();
        return;
      }
      if (id && (doc || id === "openBtn")) {
        e.preventDefault();
        E(id).click();
      }
    }
  });
  const paths = {
    read: "M6 12V7a1.5 1.5 0 0 1 3 0V4a1.5 1.5 0 0 1 3 0v2a1.5 1.5 0 0 1 3 0v2a1.5 1.5 0 0 1 3 0v7a6 6 0 0 1-10 5l-5-6q-1-3 3-2Z",
    select: "M5 3l14 11-7 1-3 6Z",
    text: "M4 7V4h16v3M12 4v16m-4 0h8",
    pen: "M3 21l2-6L17 3l4 4L9 19Zm11-15 4 4",
    light: "M2 21h14M7 15l4 4 10-12-5-4Zm1 1-3 3",
    line: "M4 20 20 4",
    arrow: "M4 20 20 4M10 4h10v10",
    erase: "M3 14l11-11 7 7-11 11H9Zm6-5 7 7M9 21h13",
    crop: "M6 2v16h16M2 6h16v16",
    insert: "M3 4h18v16H3ZM4 17l5-6 5 5 3-4 4 5M14 8h1",
    sign: "M2 18q6-19 9-14T6 18q2 3 8-5l2 4 6-3M3 21h18",
    edit: "M3 6h9M7 6v12M4 18h6M13 18l1-4 6-6 2 2-6 7Z",
    palette: "M6 3h12v18H6zM10 3v18M11 9h7M11 15h7",
    spin: "M20 10a8 8 0 1 0-1 7M20 3v7h-7",
    cut: "M4 6h16M9 6V3h6v3M6 6l1 15h10l1-15M10 10v7M14 10v7",
    project3: "M3 6h7l2 3h9v11H3ZM8 14l3 3 5-5",
    print3: "M6 8V3h12v5M6 17H3V8h18v9h-3M6 14h12v7H6Z",
    merge: "M3 4h7v11H3ZM14 9h7v11h-7ZM7 18v2h4M17 6V4h-4",
    project: "M2 4h20v13H2ZM12 17v4M7 21h10",
    mask: "M3 5h18v14H3ZM6 9h12M6 12h12M6 15h12",
    snip: "M4 3h4m5 0h5m3 3v4m0 4v5m-3 2h-4m-5 0H4M3 7v4m0 4v3",
    blank: "M4 3h16v18H4ZM12 8v8M8 12h8",
    copy3: "M8 7h12v14H8ZM4 17V3h12",
    split: "M12 2v20M3 5h6M3 19h6M3 5v14M15 5h6v14h-6",
    timer3: "M12 6a8 8 0 1 1-0.1 0M12 6V2M9 2h6M12 10v5l3 1",
    black: "M3 7h18v10H3ZM6 10h12M6 14h12",
    spot: "M11 3a8 8 0 1 0 .1 0M16 16l6 6",
    magnify: "M10 3a7 7 0 1 0 .1 0M15 15l6 6M7 10h6M10 7v6",
  };
  Object.assign(paths, {
    pick: "M8 4H5v3M16 4h3v3M8 20H5v-3M16 20h3v-3M8 9h8M12 9v7",
    box: "M3 5h18v14H3ZM8 9h8M12 9v6",
    note: "M4 4h16v11l-5 5H4ZM20 15h-5v5M8 9h8M8 13h4",
    form: "M3 4h18v16H3ZM6 8h5M6 13h12v3H6ZM15 7l1.500 1.500L20 6",
    shapeBtn: "M3 3h9v9H3ZM16 9a6 6 0 1 1-6 7M10 16l0 0",
    measureBtn: "M2 16 16 2l6 6L8 22ZM7 11l3 3m1-7 3 3",
    measureBtn2: "M2 16 16 2l6 6L8 22ZM7 11l3 3m1-7 3 3",
    rub: "M4 16l10-12 6 6-8 10H8ZM2 21h2m3 0h2m4 0h2m4 0h2",
    geometry: "M2 15 15 2l7 7L9 22ZM6 11l4 4m-1-7 2 2m1-5 4 4",
    autoQ:
      "M3 3h4M3 3v4M21 3h-4M21 3v4M3 21h4M3 21v-4M21 21h-4M21 21v-4M7 10h10M7 14h7",
    bank: "M3 6h18v14H3ZM2 6V3h7l3 3M7 11h10M7 15h5",
    reveal: "M2 12Q12-2 22 12Q12 26 2 12ZM12 9a3 3 0 1 1-.1 0",
    resetMask: "M3 3l18 18M3 12q4-6 9-6t9 6q-5 7-10 6t-8-6",
    laser: "M5 19l8-8m-5 10 7-8-4-4-8 8ZM15 3v3m3 0 3-3m-3 6h4",
    fade: "M4 18 17 3l4 4L7 21H3ZM10 18h1m4 0h1m3 0h2",
    curtain: "M2 3h20M4 3v12h16V3M12 15v6M9 19l3 3 3-3",
    white: "M2 3h20v15H2ZM7 21l3-3m7 3-3-3M6 14h4",
    freeze: "M6 4h4v16H6ZM14 4h4v16h-4Z",
    random3: "M3 3h18v18H3ZM7 7h1m8 0h1m-5 5h1m-6 5h1m8 0h1",
    pair3: "M2 5h7l3 2 3-2h7v15h-7l-3 2-3-2H2ZM12 7v15",
    batch: "M3 6h15v15M6 2v16h16M10 2v12h12",
    trim: "M3 9V3h6m6 0h6v6M3 15v6h6m6 0h6v-6M7 7h10v10H7Z",
    half: "M2 5h20v14H2ZM12 2v4m0 3v6m0 3v4",
    gutter3: "M4 3h16v18H4ZM9 3v18M6.500 8h.1M6.500 16h.1",
    toc3: "M4 5h2m3 0h11M4 10h2m3 0h11M4 15h2m3 0h11M4 20h2m3 0h11",
    diff3: "M3 4h7v16H3ZM14 4h7v16h-7M5 8h3M5 12h3m8-4h3m-3 4h3m-3 4h3",
    speak: "M4 9h4l5-5v16l-5-5H4ZM16 8q3 4 0 8M19 5q5 7 0 14",
    qr3: "M4 4h6v6H4ZM14 4h6v6h-6ZM4 14h6v6H4ZM14 14h2v2h-2ZM18 14h2M14 18v2h2M18 18h2v2h-2Z",
    zhuyin: "M3 5h9M7 5v3M4 9h7M5 13h5l-1 6H5M17 4v7M15 13h5M17 13v3q0 3-2 4M18 16h3",
    merge3: "M3 4h11v14H3ZM6 8h5M6 12h5M17 7h4v14H9v-3M14 18v3",
    photo3: "M3 7h4l2-3h6l2 3h4v13H3ZM12 9.500a4 4 0 1 1-.1 0",
    redact: "M4 3h16v18H4ZM7 7h10M7 17h6M7 10h10v4H7Z",
    lock3: "M5 11h14v10H5ZM8 11V7a4 4 0 0 1 8 0v4M12 15v2",
    unlock3: "M5 11h14v10H5ZM8 11V7a4 4 0 0 1 7.500-2M12 15v2",
    join2: "M2 5h20v14H2ZM12 5v14M9 12H5m2-2-2 2 2 2M15 12h4m-2-2 2 2-2 2",
    insert3: "M5 3h9l5 5v13H5ZM14 3v5h5M12 11v7M8.5 14.5h7",
    turn3: "M5 9a8 8 0 0 1 14-1M19 3v5h-5M19 15a8 8 0 0 1-14 1M5 21v-5h5",
    replace3: "M3 7h17l-4-4m4 14H3l4 4",
    move3: "M12 2v20M7 7l5-5 5 5M7 17l5 5 5-5",
    extract: "M4 3h8M4 3v18h16V11M10 14 21 3M14 3h7v7",
    odd: "M2 4h8v16H2ZM14 4h8v16h-8M6 9v6m10-6h4l-4 6h4",
    waterPic: paths.insert,
    stamp: "M3 18h18v3H3ZM5 15q0-4 5-4L8 5q4-5 8 0l-2 6q5 0 5 4Z",
    pngs: paths.insert,
    jpg: "M2 5h20v14H2ZM3 17l8-9 5 6 3-3 3 4",
    word3: "M5 3h10l4 4v14H5ZM8 11l1.6 6L12 12l2.4 5L16 11",
    ppt: paths.project,
    excel: "M3 4h18v16H3ZM3 9h18M3 14h18M9 4v16M15 4v16",
    md: "M2 5h20v14H2ZM5 15V9l3 3 3-3v6m6-6v6m-2-2 2 2 2-2",
    ocr3: "M3 3h4M3 3v4M21 3h-4M21 3v4M3 21h4M3 21v-4M21 21h-4M21 21v-4M7 8h10M12 8v9",
    flatten: "M2 9l10-5 10 5-10 5ZM2 13l10 5 10-5M2 17l10 5 10-5",
    penBox: paths.palette,
  });
  for (const k of [
    "text",
    "pen",
    "shapeBtn",
    "erase",
    "insert",
    "geometry",
    "turn3",
    "half",
    "cut",
    "split",
    "shapeBtn2",
    "wipeInk",
    "rulerBtn",
    "boardBtn",
    "snip",
    "mask",
    "laser",
    "curtain",
    "timer3",
    "ocr3",
    "print3",
    "stamp",
    "pngs",
    "black",
  ]) {
    let b = E(k) || desk.querySelector("[data-tool=" + k + "]");
    if (b) b.classList.add("group3");
  }
  // ===== 4.0：文字排版、物件屬性、選字標示、測量、表單、書籤、最近檔案 =====
  const sketch = mk(1, 1).getContext("2d");
  // 一般文字：對齊、字距與底線
  function plainText(g, m) {
    const lines = textLines(m);
    if ("letterSpacing" in g) g.letterSpacing = (m.gap5 || 0) + "px";
    const wide = lines.map((t) => g.measureText(t).width),
      room = m.wrap || Math.max(...wide);
    lines.forEach((line, i) => {
      const x = m.x + (m.align === "center" ? (room - wide[i]) / 2 : m.align === "right" ? room - wide[i] : 0),
        y = m.y + i * m.size * (m.lead || 1.3);
      g.fillText(line, x, y);
      if (m.under && line.trim()) g.fillRect(x, y + m.size * 0.98, wide[i], Math.max(0.5, m.size * 0.055));
    });
    if ("letterSpacing" in g) g.letterSpacing = "0px";
  }
  // 量字寬時把字距算進去
  function gauge(m) {
    sketch.font = font(m);
    if ("letterSpacing" in sketch) sketch.letterSpacing = (m.gap5 || 0) + "px";
  }
  const ungauge = (v) => {
    if ("letterSpacing" in sketch) sketch.letterSpacing = "0px";
    return v;
  };
  function textLines(m) {
    if (!m.wrap) return m.text.split("\n");
    gauge(m);
    const out = [],
      wide = (t) => sketch.measureText(t).width;
    for (const para of m.text.split("\n")) {
      let line = "";
      // 句讀與後引號不放行首，前引號不放行尾
      for (const t of para.match(
        /[ \t]+|[「『（《〈【〔“‘]*(?:[!-~\u00c0-\u024f]+|[^!-~\u00c0-\u024f\s「『（《〈【〔“‘]|[「『（《〈【〔“‘])[，。、．！？；：」』）》〉】〕”’…‥·～]*|\s/g,
      ) || []) {
        if (line && t.trim() && wide(line + t) > m.wrap + 0.01) {
          out.push(line);
          line = "";
        }
        if (!line && wide(t) > m.wrap && t.trim())
          for (const ch of t) {
            if (line && wide(line + ch) > m.wrap + 0.01) {
              out.push(line);
              line = "";
            }
            line += ch;
          }
        else line += t;
      }
      out.push(line);
    }
    return ungauge(out);
  }
  function textBounds(m) {
    if (rich(m)) return richBounds(m);
    const lines = textLines(m),
      pad = m.box?.pad || 0;
    gauge(m);
    return ungauge([
      m.x - pad,
      m.y - pad,
      (m.wrap || Math.max(...lines.map((t) => sketch.measureText(t).width))) +
        pad * 2,
      Math.max(m.size * (m.lead || 1.3) * lines.length, m.box?.min || 0) +
        pad * 2,
    ]);
  }
  function drawBox(g, m) {
    if (!m.box) return;
    const [x, y, w, h] = textBounds(m);
    g.save();
    g.beginPath();
    if (m.box.note) {
      const f = Math.min(14, w / 4, h / 3);
      g.moveTo(x, y);
      g.lineTo(x + w, y);
      g.lineTo(x + w, y + h - f);
      g.lineTo(x + w - f, y + h);
      g.lineTo(x, y + h);
      g.closePath();
      g.fillStyle = m.box.fill || "#fff2a8";
      g.fill();
      g.beginPath();
      g.moveTo(x + w, y + h - f);
      g.lineTo(x + w - f, y + h - f);
      g.lineTo(x + w - f, y + h);
      g.closePath();
      g.fillStyle = "#0000001f";
      g.fill();
    } else {
      g.roundRect(x, y, w, h, 4);
      if (m.box.fill) {
        g.fillStyle = m.box.fill;
        g.fill();
      }
      if (m.box.stroke) {
        g.strokeStyle = m.box.stroke;
        g.lineWidth = m.box.line || 1.2;
        g.stroke();
      }
    }
    g.restore();
  }

  // ----- 選字標示與測量的繪製，回傳 true 表示已處理 -----
  const LINES = ["hl", "ul", "st"],
    MEASURE = ["mdist", "mperi", "marea", "mang"],
    PLOT = ["mperi", "marea", "mang"],
    FILLS = ["rect", "ellipse", "triangle", "poly", "star", "penta"];
  function drawExtra(g, m) {
    if (LINES.includes(m.type)) {
      const a = m.opacity ?? 1;
      for (const [x, y, w, h] of m.rects) {
        if (m.type === "hl") {
          g.globalAlpha = 0.4 * a;
          g.fillRect(x, y, w, h);
        } else {
          g.globalAlpha = a;
          const t = Math.max(0.8, (m.side ? w : h) * 0.07),
            at = m.type === "ul" ? 0.97 : 0.55;
          if (m.side)
            g.fillRect(x + w * (m.side === 90 ? 1 - at : at) - t / 2, y, t, h);
          else g.fillRect(x, y + h * at - t / 2, w, t);
        }
      }
      return true;
    }
    if (!MEASURE.includes(m.type)) return false;
    const P = m.type === "mdist" ? [m.points[0], m.points.at(-1)] : m.points;
    g.lineWidth = m.size || 1.5;
    g.lineJoin = g.lineCap = "round";
    g.beginPath();
    P.forEach((q) => g.lineTo(...q));
    if (m.type === "marea" && P.length > 2) {
      g.closePath();
      g.save();
      g.globalAlpha = 0.15 * (m.opacity ?? 1);
      g.fill();
      g.restore();
    }
    g.stroke();
    if (m.type === "mdist") {
      const [[a, b], [u, v]] = P,
        d = Math.hypot(u - a, v - b) || 1,
        nx = ((v - b) / d) * 5,
        ny = (-(u - a) / d) * 5;
      g.beginPath();
      for (const [x, y] of P) {
        g.moveTo(x - nx, y - ny);
        g.lineTo(x + nx, y + ny);
      }
      g.stroke();
    } else
      for (const [x, y] of P) {
        g.beginPath();
        g.arc(x, y, (m.size || 1.5) + 0.8, 0, 7);
        g.fill();
      }
    if (m.type === "mang" && P.length > 2) {
      const [c, a, b] = [P[1], P[0], P[2]],
        s = Math.atan2(a[1] - c[1], a[0] - c[0]),
        e = Math.atan2(b[1] - c[1], b[0] - c[0]),
        ccw = ((e - s + Math.PI * 4) % (Math.PI * 2)) > Math.PI;
      g.beginPath();
      g.arc(c[0], c[1], 20, s, e, ccw);
      g.stroke();
    }
    const label = measureLabel(m);
    if (!label) return true;
    let [x, y] = labelAt(m, P);
    g.font = "600 11px system-ui, sans-serif";
    const w = g.measureText(label).width + 10;
    g.save();
    g.fillStyle = "#fff";
    g.strokeStyle = m.color;
    g.lineWidth = 0.8;
    g.beginPath();
    g.roundRect(x - w / 2, y - 8.5, w, 17, 5);
    g.fill();
    g.stroke();
    g.restore();
    g.fillStyle = m.color;
    g.textBaseline = "middle";
    g.textAlign = "center";
    g.fillText(label, x, y + 0.5);
    return true;
  }
  function labelAt(m, P) {
    if (m.type === "mang" && P.length > 2) {
      const [c, a, b] = [P[1], P[0], P[2]],
        n = (q) => {
          const d = Math.hypot(q[0] - c[0], q[1] - c[1]) || 1;
          return [(q[0] - c[0]) / d, (q[1] - c[1]) / d];
        },
        [i, k] = [n(a), n(b)],
        s = [i[0] + k[0], i[1] + k[1]],
        d = Math.hypot(...s);
      return d < 0.05
        ? [c[0] - i[1] * 38, c[1] + i[0] * 38]
        : [c[0] + (s[0] / d) * 40, c[1] + (s[1] / d) * 40];
    }
    if (m.type === "marea" && P.length > 2) {
      const n = P.length;
      return [
        P.reduce((s, q) => s + q[0], 0) / n,
        P.reduce((s, q) => s + q[1], 0) / n,
      ];
    }
    if (m.type === "mdist")
      return [(P[0][0] + P[1][0]) / 2, (P[0][1] + P[1][1]) / 2 - 13];
    const q = P.at(-1);
    return [q[0], q[1] - 14];
  }
  const span = (P) => {
    let d = 0;
    for (let i = 1; i < P.length; i++)
      d += Math.hypot(P[i][0] - P[i - 1][0], P[i][1] - P[i - 1][1]);
    return d;
  };
  function angleOf([a, c, b]) {
    const d = Math.abs(
      Math.atan2(a[1] - c[1], a[0] - c[0]) - Math.atan2(b[1] - c[1], b[0] - c[0]),
    );
    return ((d > Math.PI ? Math.PI * 2 - d : d) * 180) / Math.PI;
  }
  function measureLabel(m) {
    const P = m.type === "mdist" ? [m.points[0], m.points.at(-1)] : m.points,
      u = m.unit || { f: 0.1, name: "cm" },
      k = mm * (m.scale || 1) * u.f,
      say2 = (v) =>
        String(+v.toFixed(v < 10 ? 2 : v < 1000 ? 1 : 0));
    if (m.type === "mang")
      return P.length > 2 ? +angleOf(P).toFixed(1) + "°" : "";
    if (m.type === "marea") {
      if (P.length < 3) return "";
      let s = 0;
      P.forEach(([x, y], i) => {
        const [a, b] = P[(i + 1) % P.length];
        s += x * b - a * y;
      });
      return say2((Math.abs(s) / 2) * k * k) + " " + u.name + "²";
    }
    return P.length > 1 ? say2(span(P) * k) + " " + u.name : "";
  }

  // ----- 選取：多選、控制點、對齊與貼齊 -----
  const unlocked = () => [sel, ...extra].filter((i) => !cur().marks[i]?.locked);
  function boxOf(m, p) {
    const t = matrix(m, p),
      [x, y, w, h] = bounds(m),
      q = [
        [x, y],
        [x + w, y],
        [x, y + h],
        [x + w, y + h],
      ].map(([a, b]) => t.transformPoint({ x: a, y: b })),
      X = q.map((o) => o.x),
      Y = q.map((o) => o.y),
      l = Math.min(...X),
      o = Math.min(...Y);
    return [l, o, Math.max(...X) - l, Math.max(...Y) - o];
  }
  function union(list) {
    const x = Math.min(...list.map((b) => b[0])),
      y = Math.min(...list.map((b) => b[1]));
    return [
      x,
      y,
      Math.max(...list.map((b) => b[0] + b[2])) - x,
      Math.max(...list.map((b) => b[1] + b[3])) - y,
    ];
  }
  function shift(m, dx, dy, p) {
    const a = ((m.r - p.r) * Math.PI) / 180;
    return {
      ...m,
      tx: (m.tx || 0) + dx * Math.cos(a) - dy * Math.sin(a),
      ty: (m.ty || 0) + dx * Math.sin(a) + dy * Math.cos(a),
    };
  }
  function handles() {
    const p = cur(),
      m = p.marks[sel];
    if (!m || m.locked || extra.size || LINES.includes(m.type)) return null;
    const t = matrix(m, p),
      [x, y, w, h] = bounds(m),
      k = (m.scale || 1) * (+ink.dataset.scale || 1),
      at = (a, b) => {
        const q = t.transformPoint({ x: a, y: b });
        return [q.x, q.y];
      },
      out = {
        c: at(x + w / 2, y + h / 2),
        size: at(x + w + 4, y + h + 4),
        turn: at(x + w / 2, y - 4 - 22 / k),
        top: at(x + w / 2, y - 4),
      };
    if (m.wrap || m.im || m.text !== undefined)
      out.wrap = at(x + w + 4, y + h / 2);
    if (m.im) out.tall = at(x + w / 2, y + h + 4);
    return out;
  }
  function grab(x, y) {
    const h = handles();
    if (!h) return null;
    const near = 13 / (+ink.dataset.scale || 1);
    for (const k of ["size", "wrap", "tall", "turn"])
      if (h[k] && Math.hypot(h[k][0] - x, h[k][1] - y) < near)
        return { kind: k, c: h.c };
    return null;
  }
  function drawHandles(g, p) {
    const s = +ink.dataset.scale || 1,
      h = handles();
    for (const [axis, v] of guides) {
      g.strokeStyle = "#e4572e";
      g.lineWidth = 1 / s;
      g.beginPath();
      if (axis === "x") {
        g.moveTo(v, p.dy);
        g.lineTo(v, p.dy + p.h);
      } else {
        g.moveTo(p.dx, v);
        g.lineTo(p.dx + p.w, v);
      }
      g.stroke();
    }
    if (!h) return;
    g.strokeStyle = "#1e68df";
    g.fillStyle = "#fff";
    g.lineWidth = 1.6 / s;
    g.beginPath();
    g.moveTo(...h.top);
    g.lineTo(...h.turn);
    g.stroke();
    for (const k of ["size", "wrap", "tall", "turn"]) {
      if (!h[k]) continue;
      g.beginPath();
      if (k === "wrap") g.rect(h[k][0] - 4 / s, h[k][1] - 7 / s, 8 / s, 14 / s);
      else if (k === "tall")
        g.rect(h[k][0] - 7 / s, h[k][1] - 4 / s, 14 / s, 8 / s);
      else g.arc(...h[k], 6 / s, 0, 7);
      g.fill();
      g.stroke();
    }
  }
  function moveGroup(dx, dy, free) {
    const p = cur(),
      s = +ink.dataset.scale || 1,
      near = 6 / s;
    guides = [];
    if (!free) {
      const [x, y, w, h] = moving.area;
      for (const [axis, from, len, list] of [
        ["x", x, w, moving.xs],
        ["y", y, h, moving.ys],
      ]) {
        const d = axis === "x" ? dx : dy;
        let best = null;
        for (const e of [from, from + len / 2, from + len])
          for (const v of list) {
            const gap = v - (e + d);
            if (Math.abs(gap) < near && (!best || Math.abs(gap) < Math.abs(best[0])))
              best = [gap, v];
          }
        if (best) {
          if (axis === "x") dx += best[0];
          else dy += best[0];
          guides.push([axis, best[1]]);
        }
      }
    }
    const marks = p.marks.slice();
    for (const [i, m] of moving.items) marks[i] = shift(m, dx, dy, p);
    pages[pos] = { ...p, marks };
  }
  function startMove(x, y) {
    const p = cur(),
      set = new Set(unlocked());
    if (!set.size) return;
    const others = p.marks
        .filter((m, i) => !set.has(i) && !m.hidden && !m.field)
        .map((m) => boxOf(m, p)),
      edge = [[p.dx, p.dy, p.w, p.h], ...others];
    moving = {
      x,
      y,
      before: snapshot(),
      items: [...set].map((i) => [i, p.marks[i]]),
      area: union([...set].map((i) => boxOf(p.marks[i], p))),
      xs: edge.flatMap((b) => [b[0], b[0] + b[2] / 2, b[0] + b[2]]),
      ys: edge.flatMap((b) => [b[1], b[1] + b[3] / 2, b[1] + b[3]]),
    };
  }
  function moveHandle(x, y, e) {
    const { kind, c, m } = moving,
      p = cur(),
      marks = p.marks.slice(),
      from = [moving.x - c[0], moving.y - c[1]],
      to = [x - c[0], y - c[1]];
    if (kind === "size") {
      const f = Math.hypot(...to) / (Math.hypot(...from) || 1);
      marks[sel] = { ...m, scale: limit((m.scale || 1) * f, 0.08, 12) };
    } else if (kind === "turn") {
      let a =
        (m.turn || 0) +
        ((Math.atan2(to[1], to[0]) - Math.atan2(from[1], from[0])) * 180) /
          Math.PI;
      if (e.shiftKey) a = Math.round(a / 15) * 15;
      else if (Math.abs(a - Math.round(a / 90) * 90) < 3)
        a = Math.round(a / 90) * 90;
      marks[sel] = { ...m, turn: a };
    } else {
      const a = (-((m.turn || 0) + p.r - m.r) * Math.PI) / 180,
        X = x - moving.x,
        Y = y - moving.y,
        d =
          (kind === "tall"
            ? X * Math.sin(a) + Y * Math.cos(a)
            : X * Math.cos(a) - Y * Math.sin(a)) / (m.scale || 1),
        [, , w] = bounds(m),
        next =
          kind === "tall"
            ? { height: limit(m.height + d, 8, 4000) }
            : m.im
              ? { width: limit(m.width + d, 8, 4000) }
              : { wrap: limit((m.wrap || w) + d, 20, 2000) };
      marks[sel] = pin(m, { ...m, ...next }, p);
    }
    pages[pos] = { ...p, marks };
  }
  // 圖片左右或上下翻面；裁剪範圍跟著翻
  function flip5(side) {
    const m = cur()?.marks[sel];
    if (!m?.im || m.locked) return;
    const c = mk(m.im.width, m.im.height),
      g = c.getContext("2d");
    g.translate(side ? c.width : 0, side ? 0 : c.height);
    g.scale(side ? -1 : 1, side ? 1 : -1);
    g.drawImage(m.im, 0, 0);
    const [l, t, w, h] = m.cut || [];
    updateMark({ im: c, ...(m.cut ? { cut: side ? [1 - l - w, t, w, h] : [l, 1 - t - h, w, h] } : {}) });
  }
  function align(kind) {
    const p = cur(),
      list = unlocked().filter((i) => i >= 0);
    if (!list.length) return;
    const boxes = new Map(list.map((i) => [i, boxOf(p.marks[i], p)])),
      ref = list.length > 1 ? union([...boxes.values()]) : [p.dx, p.dy, p.w, p.h],
      marks = p.marks.slice();
    if (kind === "hgap" || kind === "vgap") {
      if (list.length < 3) return say("平均分布要選三個以上的物件。");
      const a = kind === "hgap" ? 0 : 1,
        order = [...list].sort((i, k) => boxes.get(i)[a] - boxes.get(k)[a]),
        used = order.reduce((s, i) => s + boxes.get(i)[a + 2], 0),
        gap = (ref[a + 2] - used) / (order.length - 1);
      let at = ref[a];
      for (const i of order) {
        const d = at - boxes.get(i)[a];
        marks[i] = shift(marks[i], a ? 0 : d, a ? d : 0, p);
        at += boxes.get(i)[a + 2] + gap;
      }
    } else
      for (const [i, [x, y, w, h]] of boxes) {
        const dx = {
            left: ref[0] - x,
            center: ref[0] + ref[2] / 2 - x - w / 2,
            right: ref[0] + ref[2] - x - w,
          }[kind],
          dy = {
            top: ref[1] - y,
            middle: ref[1] + ref[3] / 2 - y - h / 2,
            bottom: ref[1] + ref[3] - y - h,
          }[kind];
        marks[i] = shift(marks[i], dx || 0, dy || 0, p);
      }
    change({ ...p, marks });
    paint();
    controls();
  }
  function nudge(dx, dy) {
    const p = cur(),
      marks = p.marks.slice();
    for (const i of unlocked()) marks[i] = shift(marks[i], dx, dy, p);
    change({ ...p, marks });
    paint();
    controls();
  }
  // obj 套到目前物件；all 為真時套到所有選取的物件
  function updateMark(obj, all = false) {
    const p = cur(),
      marks = p.marks.slice();
    if (!marks[sel]) return;
    for (const i of all ? [sel, ...extra] : [sel])
      marks[i] = {
        ...marks[i],
        ...(typeof obj === "function" ? obj(marks[i]) : obj),
      };
    change({ ...p, marks });
    paint();
    controls();
  }
  function removeSelected() {
    const list = new Set(unlocked());
    if (!list.size) return say("物件已鎖定，請先解除鎖定。");
    const p = cur();
    change({ ...p, marks: p.marks.filter((_, i) => !list.has(i)) });
    clearSelection();
    paint();
    controls();
  }
  const markName = (m) =>
    m.box?.note
      ? "便利貼"
      : m.box
        ? "文字方塊"
        : ({
            text: "文字",
            image: "圖片",
            pen: "畫筆",
            light: "螢光筆",
            line: "直線",
            arrow: "箭頭",
            dash: "虛線",
            both: "雙向箭頭",
            rect: "矩形",
            ellipse: "橢圓",
            triangle: "三角形",
            poly: "六邊形",
            mask: "答案遮罩",
            black: "塗銷框",
            hl: "文字螢光標示",
            ul: "文字底線",
            st: "文字刪除線",
            mdist: "距離",
            mperi: "周長",
            marea: "面積",
            mang: "角度",
            brush: "毛筆",
            chalk: "粉筆",
            neon: "霓虹筆",
            star: "星形",
            penta: "五邊形",
            num: "編號",
            seal: "印章",
            tick: "勾選記號",
            link: "超連結",
          }[m.type] ?? "物件");
  const icon = (d) =>
      '<svg aria-hidden="true" viewBox="0 0 24 24"><path d="' + d + '"/></svg>',
    tip = (id, name, d) =>
      "<button id=" +
      id +
      ' title="' +
      name +
      '" aria-label="' +
      name +
      '">' +
      icon(d) +
      "</button>";
  const PINS = {
    copy: "M8 7h12v14H8ZM4 17V3h12",
    front: "M4 4h11v11H4ZM9 19h11V9",
    back: "M9 9h11v11H9ZM4 15V4h11",
    lock: "M5 11h14v10H5ZM8 11V8a4 4 0 0 1 8 0v3",
    free: "M5 11h14v10H5ZM8 11V8a4 4 0 0 1 7.5-2",
    hide: "M2 12q10-13 20 0-10 13-20 0ZM12 9.5a2.5 2.5 0 1 1-.1 0",
    del: "M4 6h16M9 6V3h6v3M6 6l1 15h10l1-15",
    left: "M4 3v18M8 6h12v4H8ZM8 14h7v4H8Z",
    center: "M12 3v18M5 6h14v4H5ZM8 14h8v4H8Z",
    right: "M20 3v18M4 6h12v4H4ZM9 14h7v4H9Z",
    top: "M3 4h18M6 8v12h4V8ZM14 8v7h4V8Z",
    middle: "M3 12h18M6 5v14h4V5ZM14 8v8h4V8Z",
    bottom: "M3 20h18M6 4v12h4V4ZM14 9v7h4V9Z",
    hgap: "M4 3v18M20 3v18M9 7h6v10H9Z",
    vgap: "M3 4h18M3 20h18M7 9v6h10V9Z",
  };
  function inspect(i, keep = false) {
    sel = i;
    if (!keep) extra.clear();
    const m = cur().marks[i],
      many = extra.size,
      shape = FILLS.includes(m.type),
      measure = MEASURE.includes(m.type),
      row = (name, html) =>
        "<div class=pRow><span>" + name + "</span>" + html + "</div>";
    props.hidden = false;
    props.innerHTML =
      "<div class=pHead><b>" +
      (many ? "已選 " + (many + 1) + " 個物件" : markName(m)) +
      '</b><button id=closeObj aria-label="結束選取" title="結束選取">✕</button></div><div class=pIcons>' +
      tip("dupObj", "建立副本", PINS.copy) +
      tip("front", "移到最上層", PINS.front) +
      tip("backObj", "移到最下層", PINS.back) +
      tip("lockObj", m.locked ? "解除鎖定" : "鎖定", m.locked ? PINS.lock : PINS.free) +
      tip("hiddenMark", m.hidden ? "顯示" : "隱藏", PINS.hide) +
      tip("delObj", "刪除", PINS.del) +
      "</div>" +
      (m.text !== undefined && !many
        ? '<textarea id=newText rows=4 aria-label="編輯文字"></textarea>' +
          row(
            "字型",
            "<select id=family></select><button id=bold aria-pressed=" +
              !!m.bold +
              " title=粗體><b>B</b></button>",
          )
        : "") +
      (m.im
        ? many
          ? ""
          : row("圖片", "<button id=cutObj>裁剪</button><button id=swapObj>更換圖片</button>")
        : m.type === "link"
          ? many
            ? ""
            : row("連結", "<button id=linkObj>修改連結</button>")
        : row(
            m.text !== undefined ? "文字" : "顏色",
            '<input type=color id=inkColor aria-label="顏色">' +
              (LINES.includes(m.type) || ["mask", "black"].includes(m.type)
                ? ""
                : '<input aria-label="' +
                  (m.text !== undefined ? "字級" : "粗細") +
                  '" id=inkSize type=number min=0.5 max=240 step=0.5>'),
          )) +
      (m.type === "num" && !many
        ? row("編號", "<input id=numNo type=number min=0 max=999>")
        : "") +
      (shape || (m.box && !many)
        ? row(
            "填滿",
            '<input type=color id=fillColor aria-label="填滿顏色"><button id=fillOff aria-pressed=' +
              !(shape ? m.fill : m.box.fill) +
              ">無</button>",
          )
        : "") +
      (m.box && !m.box.note && !many
        ? row(
            "外框",
            '<input type=color id=edgeColor aria-label="外框顏色"><button id=edgeOff aria-pressed=' +
              !m.box.stroke +
              ">無</button>",
          )
        : "") +
      row(
        "透明度",
        '<input id=alphaObj type=range min=10 max=100 step=5 aria-label="不透明度"><output id=alphaNo></output>',
      ) +
      (measure && !many && m.type === "mdist"
        ? '<div class=pBlock><small>用這段校正比例</small><div class=pRow><input id=realLen type=number min=0.001 step=any placeholder="實際長度" aria-label="實際長度"><input id=realUnit value="cm" aria-label="單位" maxlength=6><button id=realSet>套用</button></div></div>'
        : "") +
      (many || LINES.includes(m.type)
        ? ""
        : row(
            "大小",
            '<button id=smaller aria-label="縮小">−</button><button id=bigger aria-label="放大">＋</button>',
          ) +
          row(
            "旋轉",
            '<button id=turnL aria-label="向左轉 15 度">↺</button><button id=rotateObj aria-label="向右轉 15 度">↻</button>',
          )) +
      "<div class=pBlock><small>" +
      (many ? "對齊所選物件" : "對齊頁面") +
      "</small><div class=pIcons>" +
      [
        ["left", "靠左"],
        ["center", "水平置中"],
        ["right", "靠右"],
        ["top", "靠上"],
        ["middle", "垂直置中"],
        ["bottom", "靠下"],
        ...(many > 1
          ? [
              ["hgap", "水平平均分布"],
              ["vgap", "垂直平均分布"],
            ]
          : []),
      ]
        .map(([k, n]) => tip("al-" + k, n, PINS[k]))
        .join("") +
      "</div></div><button id=multiObj aria-pressed=" +
      multi +
      ">" +
      (multi ? "✓ 多選中，點其他物件加入" : "多選（或按 Shift 點選）") +
      "</button>";
    const again = () => inspect(sel, true);
    on("closeObj", () => {
      multi = false;
      clearSelection();
      paint();
    });
    on("dupObj", duplicate31);
    const order = (top) => {
      const p = cur(),
        set = new Set([sel, ...extra]),
        a = p.marks.filter((_, k) => set.has(k)),
        b = p.marks.filter((_, k) => !set.has(k));
      change({ ...p, marks: top ? [...b, ...a] : [...a, ...b] });
      const from = top ? b.length : 0;
      extra = new Set(a.map((_, k) => from + k).slice(1));
      inspect(from, true);
      controls();
    };
    on("front", () => order(true));
    on("backObj", () => order(false));
    on("lockObj", () => {
      updateMark({ locked: !m.locked }, true);
      again();
    });
    on("hiddenMark", () => {
      updateMark({ hidden: !m.hidden }, true);
      again();
    });
    on("delObj", removeSelected);
    on("multiObj", () => {
      multi = !multi;
      again();
    });
    for (const k of ["left", "center", "right", "top", "middle", "bottom", "hgap", "vgap"])
      if (E("al-" + k)) on("al-" + k, () => align(k));
    const a = E("alphaObj");
    a.value = Math.round((m.opacity ?? 1) * 100);
    const showA = () => (E("alphaNo").textContent = a.value + "%");
    showA();
    a.oninput = showA;
    a.onchange = () => updateMark({ opacity: a.value / 100 }, true);
    if (E("inkColor")) {
      E("inkColor").value = m.color;
      E("inkColor").onchange = (e) => updateMark({ color: e.target.value }, true);
    }
    if (E("inkSize")) {
      E("inkSize").value = Math.round(m.size * 10) / 10;
      E("inkSize").onchange = (e) =>
        updateMark({ size: limit(+e.target.value || 1, 0.5, 240) }, true);
    }
    if (E("fillColor")) {
      const put = (v) => {
        updateMark(
          (o) =>
            FILLS.includes(o.type)
              ? { fill: v }
              : o.box
                ? { box: { ...o.box, fill: v } }
                : {},
          true,
        );
        again();
      };
      E("fillColor").value = (shape ? m.fill : m.box.fill) || "#ffffff";
      E("fillColor").onchange = (e) => put(e.target.value);
      on("fillOff", () => put(null));
    }
    if (E("edgeColor")) {
      const put = (v) => {
        updateMark((o) => ({ box: { ...o.box, stroke: v } }));
        again();
      };
      E("edgeColor").value = m.box.stroke || "#1c2b40";
      E("edgeColor").onchange = (e) => put(e.target.value);
      on("edgeOff", () => put(null));
    }
    if (E("numNo")) {
      E("numNo").value = m.no;
      E("numNo").onchange = (e) =>
        updateMark({ no: limit(Math.round(+e.target.value) || 0, 0, 999) });
    }
    if (E("swapObj")) on("swapObj", swapImage);
    if (E("cutObj")) on("cutObj", () => trimImage());
    if (E("linkObj")) on("linkObj", () => linkDialog(null, sel));
    if (E("newText")) {
      E("newText").value = m.text;
      E("newText").oninput = () => {
        // 面板輸入時同步預覽，離開欄位才記入復原
        const p = cur(),
          marks = p.marks.slice();
        marks[sel] = rich(marks[sel]) ? richEdit(marks[sel], E("newText").value) : { ...marks[sel], text: E("newText").value };
        const hold3 = pages[pos];
        pages[pos] = { ...p, marks };
        paint();
        pages[pos] = hold3;
      };
      E("newText").onchange = () => {
        if (E("newText").value.trim()) updateMark((m) => (rich(m) ? richEdit(m, E("newText").value) : { text: E("newText").value }));
        else paint();
      };
      fontMenu(E("family"), () => cur().marks[sel]?.family, (v) => updateMark({ family: v }));
      on("bold", () => {
        updateMark({ bold: !m.bold });
        again();
      });
    }
    if (E("realSet"))
      on("realSet", () => {
        const real = +E("realLen").value,
          name = E("realUnit").value.trim() || "cm",
          size =
            span([m.points[0], m.points.at(-1)]) * mm * (m.scale || 1);
        if (!(real > 0) || !size) return say("請輸入大於 0 的實際長度。");
        setUnit({ f: real / size, name });
        updateMark({ unit: { ...unit } });
        say("比例已校正，之後的測量都會套用。");
      });
    if (E("bigger")) {
      const grow = (f) =>
        updateMark((o) => ({ scale: limit((o.scale || 1) * f, 0.08, 12) }));
      on("bigger", () => grow(1.15));
      on("smaller", () => grow(1 / 1.15));
      on("rotateObj", () => updateMark((o) => ({ turn: (o.turn || 0) + 15 })));
      on("turnL", () => updateMark((o) => ({ turn: (o.turn || 0) - 15 })));
    }
    paint();
  }

  // ----- 測量工具：多點繪製與比例尺 -----
  function setUnit(u) {
    unit = u;
    try {
      sessionStorage.setItem("pdf-unit", JSON.stringify(u));
    } catch {}
  }
  function plotBar() {
    const b = E("plotBar");
    b.hidden = !plot;
    if (!plot) return;
    E("plotDone").hidden = plot.type === "mang";
    E("plotDone").disabled = plot.points.length < (plot.type === "marea" ? 3 : 2);
    E("plotTip").textContent =
      plot.type === "mang"
        ? ["", "點角的頂點", "點另一邊上的一點"][plot.points.length]
        : "依序點選，點完按「完成」";
  }
  function plotDown(x, y, m) {
    if (!plot) plot = { ...m, points: [[x, y]] };
    else {
      const near = 9 / (+ink.dataset.scale || 1),
        [a, b] = plot.points[0];
      if (
        plot.type === "marea" &&
        plot.points.length > 2 &&
        Math.hypot(a - x, b - y) < near
      )
        return plotEnd(true);
      const q = plot.points.at(-1);
      if (Math.hypot(q[0] - x, q[1] - y) > 1) plot.points.push([x, y]);
      if (plot.type === "mang" && plot.points.length === 3) return plotEnd(true);
    }
    pending = { ...plot, points: [...plot.points] };
    paint();
    plotBar();
  }
  function plotEnd(ok) {
    const m = plot;
    plot = pending = null;
    plotBar();
    if (ok && m && m.points.length >= (m.type === "mperi" ? 2 : 3)) add(m);
    else if (cur()?.w) paint();
  }
  on("plotDone", () => plotEnd(true));
  on("plotStop", () => plotEnd(false));
  on("plotBack", () => {
    plot.points.pop();
    if (!plot.points.length) return plotEnd(false);
    pending = { ...plot, points: [...plot.points] };
    paint();
    plotBar();
  });
  ink.addEventListener("dblclick", () => {
    if (plot && plot.type !== "mang") plotEnd(true);
  });
  function scaleDialog() {
    popup(
      "測量比例",
      "<p>紙上的 1 公分，代表實際多長？</p><div class=cols3><label>實際長度<input id=unitVal type=number min=0.001 step=any></label><label>單位<select id=unitName><option>cm</option><option>mm</option><option>m</option><option>km</option></select></label></div><p><small>不知道比例時，可先量一段已知長度，再在右側面板輸入它的實際長度來校正。已裁成其他紙張大小的頁面，會依原始頁面尺寸計算。</small></p>",
      () => {
        const v = +E("unitVal").value;
        if (!(v > 0)) throw Error("請輸入大於 0 的數字。");
        setUnit({ f: v / 10, name: E("unitName").value });
        say("測量比例：紙上 1 cm = " + v + " " + unit.name);
      },
      "套用",
    );
    E("unitVal").value = +(unit.f * 10).toPrecision(6);
    if ([...E("unitName").options].some((o) => o.value === unit.name))
      E("unitName").value = unit.name;
    else E("unitName").add(new Option(unit.name, unit.name, true, true), 0);
  }

  // ----- 選取文字 -----
  const textLayer = E("textLayer"),
    formLayer = E("formLayer"),
    pickBar = E("pickBar");
  let layerSeq = 0,
    textTurn = 0;
  function overlays() {
    const seq = ++layerSeq;
    textLayer.replaceChildren();
    formLayer.replaceChildren();
    pickBar.hidden = true;
    // 有滑鼠時，手形和選取工具也能反白文字
    const live =
      ["read", "select"].includes(mode) && !content && !desk.classList.contains("projection") && matchMedia("(any-pointer:fine)").matches;
    textLayer.hidden = mode !== "pick" && !live;
    textLayer.classList.toggle("live", live);
    textLayer.classList.remove("on", "hold");
    formLayer.hidden = mode !== "form";
    if (!doc || !cur()?.view) return;
    wantText = 0;
    clearTimeout(textT);
    if (mode === "pick") buildText(seq).catch(() => {});
    else if (live) wantText = seq;
    if (mode === "form") buildForm(seq).catch(() => {});
  }
  // 反白用的文字層要量每個字的寬度，課本一頁可能要一秒。
  // 翻頁時不做；滑鼠真的移到頁面上、停止翻頁後才分小段慢慢建立
  let wantText = 0,
    textT = 0;
  E("stage").addEventListener(
    "pointermove",
    (e) => {
      if (!wantText || e.pointerType !== "mouse" || (!e.movementX && !e.movementY)) return;
      const seq = wantText;
      wantText = 0;
      textT = setTimeout(() => seq === layerSeq && buildText(seq).catch(() => {}), 200);
    },
    { passive: true },
  );
  function drip(content, seq) {
    let at = 0,
      size = 4,
      began = 0;
    return new ReadableStream(
      {
        async pull(c) {
          // 依上一段花的時間調整下一段，每段約 6 毫秒
          if (began) size = Math.max(1, Math.min(200, Math.round((size * 6) / Math.max(1, performance.now() - began))));
          if (at) await new Promise((ok) => requestAnimationFrame(() => setTimeout(ok)));
          if (seq !== layerSeq || at >= content.items.length) return c.close();
          began = performance.now();
          c.enqueue({ items: content.items.slice(at, (at += size)), styles: content.styles, lang: content.lang });
        },
      },
      { highWaterMark: 0 },
    );
  }
  async function buildText(seq) {
    const p = cur(),
      s = +ink.dataset.scale,
      lib = await import("./pdf.min.mjs"),
      pg = await (p.doc || doc).getPage(p.i),
      content = await pg.getTextContent();
    if (seq !== layerSeq) return;
    if (!content.items.some((t) => t.str?.trim()))
      return mode === "pick" && say("這頁沒有可選取的文字。掃描檔請先用 OCR 做成可搜尋的 PDF。");
    textTurn = (pg.rotate + p.r) % 360;
    const inner = document.createElement("div");
    inner.className = "textLayer";
    inner.style.setProperty("--scale-factor", s);
    inner.style.left = -p.dx * s + "px";
    inner.style.top = -p.dy * s + "px";
    textLayer.append(inner);
    await new lib.TextLayer({
      textContentSource: drip(content, seq),
      container: inner,
      viewport: pg.getViewport({
        scale: s,
        rotation: (pg.rotate + p.r) % 360,
      }),
    }).render();
  }
  function pickedRects() {
    const s = getSelection();
    if (!s.rangeCount || s.isCollapsed || !textLayer.contains(s.anchorNode))
      return null;
    const p = cur(),
      base = ink.getBoundingClientRect(),
      k = p.w / base.width,
      list = [];
    for (let i = 0; i < s.rangeCount; i++)
      for (const r of s.getRangeAt(i).getClientRects())
        if (r.width > 1 && r.height > 2)
          list.push([
            (r.left - base.left) * k + p.dx,
            (r.top - base.top) * k + p.dy,
            r.width * k,
            r.height * k,
          ]);
    // 同一行的片段合併；橫躺的文字先轉置再比對
    const side = [90, 270].includes(textTurn),
      flip = ([x, y, w, h]) => [y, x, h, w],
      out = [];
    for (const r of side ? list.map(flip) : list) {
      const q = out.find(
        (o) =>
          Math.min(o[1] + o[3], r[1] + r[3]) - Math.max(o[1], r[1]) >
            0.6 * Math.min(o[3], r[3]) &&
          r[0] <= o[0] + o[2] + r[3] &&
          r[0] + r[2] >= o[0] - r[3],
      );
      if (!q) {
        out.push([...r]);
        continue;
      }
      const x = Math.min(q[0], r[0]),
        y = Math.min(q[1], r[1]);
      q[2] = Math.max(q[0] + q[2], r[0] + r[2]) - x;
      q[3] = Math.max(q[1] + q[3], r[1] + r[3]) - y;
      q[0] = x;
      q[1] = y;
    }
    return out.length ? (side ? out.map(flip) : out) : null;
  }
  const pickedText = () =>
    getSelection()
      .toString()
      .replace(/\u0000/g, "")
      .replace(/([一-鿿，。、？！：；（）「」]) +(?=[一-鿿，。、？！：；（）「」])/g, "$1");
  // 目前反白的文字（手形、選取、選文字都算）
  const pickedNow = () => {
    const s = getSelection();
    return !textLayer.hidden && s.rangeCount && !s.isCollapsed && textLayer.contains(s.anchorNode) ? pickedText().trim() : "";
  };
  let pickTimer;
  document.addEventListener("selectionchange", () => {
    if (textLayer.hidden) return;
    clearTimeout(pickTimer);
    pickTimer = setTimeout(() => {
      const s = getSelection();
      if (!s.rangeCount || s.isCollapsed || !textLayer.contains(s.anchorNode))
        return (pickBar.hidden = true);
      pickBar.hidden = false;
      const rs = [...s.getRangeAt(0).getClientRects()].filter((r) => r.width > 1);
      if (!rs.length) return (pickBar.hidden = true);
      const top = Math.min(...rs.map((r) => r.top)),
        bottom = Math.max(...rs.map((r) => r.bottom)),
        area = stage.getBoundingClientRect(),
        w = pickBar.offsetWidth,
        h = pickBar.offsetHeight,
        below = bottom + 10 + h < area.bottom || top - h - 10 < area.top;
      pickBar.style.left =
        limit(rs.at(-1).right - w / 2, area.left + 6, Math.max(area.left + 6, area.right - w - 6)) + "px";
      pickBar.style.top =
        limit(below ? bottom + 10 : top - h - 10, area.top + 4, area.bottom - h - 4) + "px";
    }, 160);
  });
  pickBar.onpointerdown = (e) => e.preventDefault();
  async function copyText(t) {
    try {
      await navigator.clipboard.writeText(t);
    } catch {
      const a = document.createElement("textarea");
      a.value = t;
      desk.append(a);
      a.select();
      document.execCommand("copy");
      a.remove();
    }
  }
  pickBar.onclick = async (e) => {
    const b = e.target.closest("button");
    if (!b) return;
    if (b.dataset.do === "copy") {
      await copyText(pickedText());
      return say("已複製文字。");
    }
    const rects = pickedRects();
    if (!rects) return;
    const x = Math.min(...rects.map((r) => r[0])),
      y = Math.min(...rects.map((r) => r[1])),
      X = Math.max(...rects.map((r) => r[0] + r[2])),
      Y = Math.max(...rects.map((r) => r[1] + r[3]));
    add({
      type: b.dataset.do,
      color: b.dataset.color,
      size: 1,
      r: cur().r,
      side: [90, 270].includes(textTurn) ? textTurn : 0,
      rects,
      points: [
        [x, y],
        [X, Y],
      ],
    });
    getSelection().removeAllRanges();
    pickBar.hidden = true;
    say("已標示文字，可用「選取」調整或刪除。");
  };

  // ----- 填寫 PDF 表單 -----
  const css3 = (c) =>
    c && c.length === 3 ? "rgb(" + [...c].map(Math.round).join(",") + ")" : null;
  function setField(a, box, value, kind) {
    const p = cur(),
      [x, y, w, h] = box,
      marks = p.marks.filter((m) => m.field !== a.id),
      m = {
        type: "text",
        field: a.id,
        value,
        r: p.r,
        x: x + 2,
        y,
        size: 10,
        color: "#111827",
        text: "",
        back: [x, y, w, h],
        backColor: css3(a.backgroundColor) || "#ffffff",
        frame: css3(a.borderColor) || (kind === "check" ? "#444444" : null),
      };
    if (kind === "check") {
      m.text = value ? (a.radioButton ? "●" : "✓") : "";
      m.size = Math.min(w, h) * (a.radioButton ? 0.62 : 0.86);
      sketch.font = font(m);
      m.x = x + (w - sketch.measureText(m.text).width) / 2;
      m.y = y + (h - m.size * 1.12) / 2;
    } else {
      m.text = String(value);
      const auto = a.multiLine ? 11 : limit(h * 0.62, 5, 13);
      m.size = a.defaultAppearanceData?.fontSize || auto;
      if (a.multiLine) {
        m.wrap = Math.max(10, w - 4);
        m.y = y + 2;
      } else {
        sketch.font = font(m);
        const t = sketch.measureText(m.text).width;
        if (t > w - 4) m.size = Math.max(4, (m.size * (w - 4)) / t);
        m.y = y + (h - m.size * 1.15) / 2;
      }
    }
    marks.push(m);
    return marks;
  }
  async function buildForm(seq) {
    const p = cur(),
      s = +ink.dataset.scale,
      pg = await (p.doc || doc).getPage(p.i),
      list = (await pg.getAnnotations({ intent: "display" })).filter(
        (a) =>
          a.subtype === "Widget" &&
          !a.hidden &&
          !a.readOnly &&
          (["Tx", "Ch"].includes(a.fieldType) || a.checkBox || a.radioButton),
      );
    if (seq !== layerSeq) return;
    if (!list.length)
      return say("這頁沒有可填寫的欄位。一般文件請用「文字」直接點空格輸入。");
    const save = (marks) => {
      change({ ...cur(), marks });
      paint();
      controls();
    };
    for (const a of list) {
      const [q, t, u, v] = p.view.convertToViewportRectangle(a.rect),
        box = [Math.min(q, u), Math.min(t, v), Math.abs(u - q), Math.abs(v - t)],
        now = p.marks.find((m) => m.field === a.id),
        check = a.checkBox || a.radioButton,
        el = document.createElement(
          a.fieldType === "Ch" ? "select" : a.multiLine ? "textarea" : "input",
        );
      el.style.left = (box[0] - p.dx) * s + "px";
      el.style.top = (box[1] - p.dy) * s + "px";
      el.style.width = box[2] * s + "px";
      el.style.height = box[3] * s + "px";
      el.setAttribute("aria-label", a.alternativeText || a.fieldName || "欄位");
      el.title = a.alternativeText || a.fieldName || "";
      if (check) {
        el.type = a.checkBox ? "checkbox" : "radio";
        if (a.radioButton) el.name = "f-" + a.fieldName;
        const on = a.checkBox
          ? a.fieldValue === a.exportValue && a.fieldValue !== "Off"
          : a.fieldValue === a.buttonValue;
        el.checked = now ? now.value : on;
        el.dataset.id = a.id;
        el.onchange = () => {
          let marks = setField(a, box, el.checked, "check");
          if (a.radioButton)
            for (const o of list)
              if (o.radioButton && o.fieldName === a.fieldName && o !== a) {
                const [i, k, l, n] = p.view.convertToViewportRectangle(o.rect),
                  b = [Math.min(i, l), Math.min(k, n), Math.abs(l - i), Math.abs(n - k)],
                  hold = cur().marks;
                pages[pos] = { ...cur(), marks };
                marks = setField(o, b, false, "check");
                pages[pos] = { ...cur(), marks: hold };
              }
          save(marks);
        };
      } else {
        const start = Array.isArray(a.fieldValue)
          ? a.fieldValue[0]
          : a.fieldValue;
        if (a.fieldType === "Ch") {
          el.add(new Option("", ""));
          for (const o of a.options || [])
            el.add(new Option(o.displayValue, o.displayValue));
          const hit3 = (a.options || []).find((o) => o.exportValue === start);
          el.value = now ? now.value : hit3?.displayValue || start || "";
        } else {
          el.value = now ? now.value : start || "";
          if (a.maxLen) el.maxLength = a.maxLen;
        }
        el.style.fontSize =
          (a.defaultAppearanceData?.fontSize ||
            (a.multiLine ? 11 : limit(box[3] * 0.62, 5, 13))) *
            s +
          "px";
        el.onchange = () => save(setField(a, box, el.value, "text"));
      }
      formLayer.append(el);
    }
    say("這頁有 " + list.length + " 個欄位，填好後另存 PDF。填寫的內容會固定在頁面上。");
  }
  // 已填寫的欄位要移除原本的表單元件，避免舊外觀蓋住新內容
  function dropWidgets(from, to, p) {
    const ids = new Set(
      p.marks.filter((m) => m.field).map((m) => parseInt(m.field)),
    );
    if (!ids.size) return;
    const a = from.node.Annots(),
      b = to.node.Annots();
    if (!a || !b || a.size() !== b.size()) return;
    for (let i = a.size() - 1; i >= 0; i--)
      if (ids.has(a.get(i)?.objectNumber)) b.remove(i);
  }

  // ----- 書籤：以頁面識別碼 uid 對應，調整頁序後仍正確 -----
  async function readToc(d, list) {
    const out = [];
    async function walk(items, level) {
      for (const it of items || []) {
        if (out.length >= 3000) return;
        let page = null;
        try {
          const dest =
            typeof it.dest === "string" ? await d.getDestination(it.dest) : it.dest;
          if (dest) {
            const n =
              typeof dest[0] === "number" ? dest[0] : await d.getPageIndex(dest[0]);
            page = list.find((p) => p.i === n + 1);
          }
        } catch {}
        if (page) out.push({ t: it.title || "（未命名）", u: page.uid, l: level });
        await walk(it.items, page ? level + 1 : level);
      }
    }
    try {
      await walk(await d.getOutline(), 0);
    } catch {}
    return out;
  }
  function writeToc(d, keep, list = toc) {
    const items = list
      .map((b) => ({ ...b, n: keep.findIndex((p) => p.uid === b.u) }))
      .filter((b) => b.n >= 0);
    if (!items.length) return;
    const { PDFName, PDFNumber, PDFHexString, PDFNull } = PDFLib,
      c = d.context,
      N = (s) => PDFName.of(s),
      root = c.nextRef(),
      refs = items.map(() => c.nextRef()),
      parent = [],
      kids = new Map([[-1, []]]),
      stack = [];
    items.forEach((b, i) => {
      const l = Math.min(b.l, stack.length);
      stack.length = l;
      parent[i] = l ? stack[l - 1] : -1;
      stack.push(i);
      kids.set(i, []);
      kids.get(parent[i]).push(i);
    });
    const total = (i) =>
      kids.get(i).reduce((s, k) => s + 1 + total(k), 0);
    items.forEach((b, i) => {
      const o = c.obj({}),
        sib = kids.get(parent[i]),
        at = sib.indexOf(i),
        own = kids.get(i);
      o.set(N("Title"), PDFHexString.fromText(b.t));
      o.set(N("Parent"), parent[i] < 0 ? root : refs[parent[i]]);
      if (at) o.set(N("Prev"), refs[sib[at - 1]]);
      if (at < sib.length - 1) o.set(N("Next"), refs[sib[at + 1]]);
      if (own.length) {
        o.set(N("First"), refs[own[0]]);
        o.set(N("Last"), refs[own.at(-1)]);
        o.set(N("Count"), PDFNumber.of(total(i)));
      }
      o.set(
        N("Dest"),
        c.obj([d.getPage(b.n).ref, N("XYZ"), PDFNull, PDFNull, PDFNull]),
      );
      c.assign(refs[i], o);
    });
    const top = kids.get(-1),
      r = c.obj({});
    r.set(N("Type"), N("Outlines"));
    r.set(N("First"), refs[top[0]]);
    r.set(N("Last"), refs[top.at(-1)]);
    r.set(N("Count"), PDFNumber.of(items.length));
    c.assign(root, r);
    d.catalog.set(N("Outlines"), root);
  }
  const tocBox = E("toc");
  let tocAt = -1;
  const pageOf = (b) => pages.findIndex((p) => p.uid === b.u);
  function editToc(next, at = tocAt) {
    change(cur());
    toc = next;
    tocAt = at;
    controls();
    drawToc();
  }
  function drawToc() {
    if (tocBox.hidden || !doc) return;
    const list = E("tocList");
    tocAt = Math.min(tocAt, toc.length - 1);
    for (const id of ["tocName", "tocDel", "tocUp", "tocDown", "tocIn", "tocOut"])
      E(id).disabled = tocAt < 0;
    if (!toc.length) {
      list.innerHTML =
        "<p>還沒有書籤。翻到要標記的頁面，按上方的「＋」。</p>";
      return;
    }
    list.replaceChildren(
      ...toc.map((b, i) => {
        const x = document.createElement("button"),
          n = document.createElement("i"),
          at = pageOf(b);
        x.textContent = b.t;
        n.textContent = at < 0 ? "已移除" : at + 1;
        x.append(n);
        x.style.paddingLeft = 10 + b.l * 14 + "px";
        x.setAttribute("aria-pressed", i === tocAt);
        x.onclick = () => {
          tocAt = i;
          drawToc();
          if (at >= 0 && at !== pos) go(at);
          if (at >= 0 && narrow()) tocBox.hidden = true;
        };
        x.ondblclick = renameToc;
        return x;
      }),
    );
    list.querySelector("[aria-pressed=true]")?.scrollIntoView({ block: "nearest" });
  }
  function askToc(title, value, ok) {
    popup(
      title,
      '<label>書籤名稱<input id=tocText maxlength=200 autocomplete=off></label>',
      () => {
        const t = E("tocText").value.trim();
        if (!t) throw Error("請輸入書籤名稱。");
        ok(t);
      },
    );
    E("tocText").value = value;
    E("tocText").select();
    E("tocText").onkeydown = (e) => {
      if (e.key === "Enter" && !e.isComposing) {
        e.preventDefault();
        E("accept3").click();
      }
    };
  }
  function renameToc() {
    if (tocAt < 0) return;
    askToc("書籤改名", toc[tocAt].t, (t) =>
      editToc(toc.map((b, i) => (i === tocAt ? { ...b, t } : b))),
    );
  }
  on("tocAdd", () => {
    askToc("新增書籤（第 " + (pos + 1) + " 頁）", "第 " + (pos + 1) + " 頁", (t) => {
      // 依頁序插入
      // 空白頁沒有識別碼，複製或分割出的頁面會與原頁相同，都要給新的
      if (!cur().uid || pageOf({ u: cur().uid }) !== pos)
        pages[pos] = { ...cur(), uid: ++uidN };
      const u = cur().uid;
      let at = toc.findIndex((b) => pageOf(b) > pos);
      if (at < 0) at = toc.length;
      const next = toc.slice();
      next.splice(at, 0, { t, u, l: at ? toc[at - 1].l : 0 });
      editToc(next, at);
    });
  });
  on("tocName", renameToc);
  on("tocDel", () => editToc(toc.filter((_, i) => i !== tocAt)));
  const moveToc = (d) => {
    const k = tocAt + d;
    if (k < 0 || k >= toc.length) return;
    const next = toc.slice();
    [next[tocAt], next[k]] = [next[k], next[tocAt]];
    editToc(next, k);
  };
  on("tocUp", () => moveToc(-1));
  on("tocDown", () => moveToc(1));
  const levelToc = (d) => {
    const b = toc[tocAt],
      l = limit(b.l + d, 0, tocAt ? Math.min(6, toc[tocAt - 1].l + 1) : 0);
    if (l !== b.l)
      editToc(toc.map((x, i) => (i === tocAt ? { ...x, l } : x)));
  };
  on("tocIn", () => levelToc(1));
  on("tocOut", () => levelToc(-1));
  on("tocClose", () => E("bookmarks").click());
  on("bookmarks", () => {
    if (!doc) return;
    tocBox.hidden = !tocBox.hidden;
    if (!tocBox.hidden) {
      rail.hidden = true;
      if (tocAt < 0) tocAt = toc.findIndex((b) => pageOf(b) === pos);
    }
    drawToc();
    show();
  });

  // ----- 最近的檔案與自動保留（預設關閉，資料只存在這台裝置）-----
  const KEEP = 8,
    BIG = 80 * 1024 * 1024,
    winId = Math.random().toString(36).slice(2);
  let store = null,
    keepOn = false,
    savedAt = new Map();
  try {
    keepOn = localStorage.getItem("pdf-remember") === "1";
  } catch {}
  navigator.locks?.request("pdf-win-" + winId, () => new Promise(() => {}));
  function base3() {
    return (store ??= new Promise((ok, no) => {
      const q = indexedDB.open("pdf-helper", 1);
      q.onupgradeneeded = () => {
        q.result.createObjectStore("recent", { keyPath: "id" });
        q.result.createObjectStore("session", { keyPath: "id" });
      };
      q.onsuccess = () => ok(q.result);
      q.onerror = () => no(q.error);
    }));
  }
  async function db(name, fn, write) {
    const t = (await base3()).transaction(name, write ? "readwrite" : "readonly"),
      q = fn(t.objectStore(name));
    return new Promise((ok, no) => {
      t.oncomplete = () => ok(q?.result);
      t.onerror = t.onabort = () => no(t.error);
    });
  }
  async function keepRecent(f) {
    if (!keepOn || f.size > BIG) return;
    try {
      const body9 = await whole(f),
        all = await db("recent", (s) => s.getAll()),
        old = all.filter((x) => x.name === f.name && x.size === f.size),
        rest = all
          .filter((x) => !old.includes(x))
          .sort((a, b) => b.time - a.time)
          .slice(KEEP - 1);
      await db(
        "recent",
        (s) => {
          for (const x of [...old, ...rest]) s.delete(x.id);
          s.put({
            id: Date.now() + "-" + winId,
            name: f.name,
            size: f.size,
            time: Date.now(),
            blob: new Blob([body9], { type: "application/pdf" }),
          });
        },
        true,
      );
    } catch (e) {
      console.warn(e);
    }
  }
  let saving3 = false;
  async function autosave() {
    if (!keepOn || !doc || !dirty || locked || job || saving3 || pending || moving || typing || lifting)
      return;
    docs[active].key ??= winId + "-" + ++serialKey;
    const key = docs[active].key,
      at = version,
      size = [source, ...pages.map((p) => p.file).filter(Boolean)].reduce(
        (s, f, i, a) => (a.indexOf(f) === i ? s + f.size : s),
        0,
      );
    if (savedAt.get(key) === at || size > BIG) return;
    saving3 = true;
    try {
      const name = source.name,
        was = pages.slice(),
        marks3 = toc,
        clips3 = clips,
        blob = await writeProject();
      // 保存途中若切換檔案或又有修改，這份內容可能前後不一致，留待下次
      if (
        docs[active]?.key === key &&
        toc === marks3 &&
        clips === clips3 &&
        pages.length === was.length &&
        pages.every((p, i) => p === was[i])
      ) {
        await db(
          "session",
          (s) => s.put({ id: key, win: winId, name, time: Date.now(), blob }),
          true,
        );
        savedAt.set(key, at);
      }
    } catch (e) {
      console.warn(e);
    }
    saving3 = false;
  }
  let serialKey = 0;
  setInterval(autosave, 20000);
  document.addEventListener("visibilitychange", () => {
    if (document.hidden) autosave();
  });
  function forget(key) {
    if (!key) return;
    savedAt.delete(key);
    db("session", (s) => s.delete(key), true).catch(() => {});
  }
  const when = (t) => {
    const d = new Date(t),
      n = new Date(),
      hm = d.toLocaleTimeString("zh-TW", { hour: "2-digit", minute: "2-digit" });
    return d.toDateString() === n.toDateString()
      ? "今天 " + hm
      : d.getMonth() + 1 + " 月 " + d.getDate() + " 日 " + hm;
  };
  async function drawRecent() {
    const list = E("recentList");
    E("rememberOn").checked = keepOn;
    list.replaceChildren();
    if (!keepOn) return;
    try {
      const held = new Set(
          ((await navigator.locks?.query())?.held || []).map((l) => l.name),
        ),
        saved = (await db("session", (s) => s.getAll())).filter(
          (x) => !held.has("pdf-win-" + x.win),
        ),
        recent = (await db("recent", (s) => s.getAll())).sort(
          (a, b) => b.time - a.time,
        ),
        row = (x, kind) => {
          const w = document.createElement("div"),
            b = document.createElement("button"),
            t = document.createElement("small"),
            d = document.createElement("button");
          w.className = "recent" + (kind === "session" ? " unsaved" : "");
          b.textContent = x.name;
          t.textContent =
            (kind === "session" ? "上次沒存完的修改　" : "") + when(x.time);
          b.append(t);
          b.onclick = async () => {
            await open(new File([x.blob], x.name, { type: "application/pdf" }));
            if (kind !== "session" || !doc) return;
            dirty = true;
            drawTabs();
            await db("session", (s) => s.delete(x.id), true).catch(() => {});
          };
          d.textContent = "✕";
          d.setAttribute("aria-label", "移除 " + x.name);
          d.onclick = async () => {
            await db(kind, (s) => s.delete(x.id), true);
            drawRecent();
          };
          w.append(b, d);
          return w;
        };
      list.replaceChildren(
        ...saved.map((x) => row(x, "session")),
        ...recent.map((x) => row(x, "recent")),
      );
      if (!list.children.length)
        list.innerHTML = "<p>開過的檔案會出現在這裡。</p>";
    } catch (e) {
      list.innerHTML = "<p>這個瀏覽器不允許儲存，無法使用此功能。</p>";
    }
  }
  E("rememberOn").onchange = async (e) => {
    keepOn = e.target.checked;
    try {
      localStorage.setItem("pdf-remember", keepOn ? "1" : "");
    } catch {}
    if (!keepOn)
      try {
        await db("recent", (s) => s.clear(), true);
        await db("session", (s) => s.clear(), true);
        savedAt.clear();
      } catch {}
    drawRecent();
  };
  drawRecent();

  // ----- 下拉工具盤 -----
  const fly = E("fly3");
  function flyout(btn, items) {
    const b = E(btn);
    b.setAttribute("aria-haspopup", "true");
    b.onclick = () => {
      if (!fly.hidden && fly.dataset.of === btn) return (fly.hidden = true);
      fly.dataset.of = btn;
      fly.replaceChildren(
        ...items.map(([key, name, path, act]) => {
          const x = document.createElement("button");
          x.innerHTML = icon(path) + "<span></span>";
          x.lastChild.textContent = name;
          x.setAttribute("aria-pressed", mode === key);
          x.onclick = () => {
            fly.hidden = true;
            act ? act() : tool(key);
          };
          return x;
        }),
      );
      fly.hidden = false;
      // 從首頁或 Ctrl+K 打開時，原本的按鈕可能沒顯示
      let r = b.getBoundingClientRect();
      if (!r.width) r = { left: innerWidth / 2 - fly.offsetWidth / 2, bottom: 150 };
      fly.style.left = limit(r.left, 6, innerWidth - fly.offsetWidth - 6) + "px";
      fly.style.top = r.bottom + 4 + "px";
      fly.firstChild.focus();
    };
  }
  document.addEventListener("pointerdown", (e) => {
    if (!fly.hidden && !fly.contains(e.target) && !e.target.closest("#" + fly.dataset.of))
      fly.hidden = true;
  });
  fly.onkeydown = (e) => {
    const bs = [...fly.children],
      i = bs.indexOf(document.activeElement),
      d = { ArrowRight: 1, ArrowDown: 1, ArrowLeft: -1, ArrowUp: -1 }[e.key];
    if (e.key === "Escape") {
      fly.hidden = true;
      E(fly.dataset.of).focus();
    } else if (d) bs[(i + d + bs.length) % bs.length].focus();
    else return;
    e.preventDefault();
    e.stopPropagation();
  };
  const SHAPES = [
      ["line", "直線", "M4 20 20 4"],
      ["arrow", "箭頭", "M4 20 20 4M10 4h10v10"],
      ["both", "雙向箭頭", "M4 20 20 4M12 4h8v8M12 20H4v-8"],
      ["dash", "虛線", "M4 20l3-3m3-3 3-3m3-3 4-4"],
      ["rect", "矩形", "M3 5h18v14H3Z"],
      ["ellipse", "橢圓", "M12 5c13 0 13 14 0 14S-1 5 12 5Z"],
      ["triangle", "三角形", "M12 4 21 20H3Z"],
      ["penta", "五邊形", "M12 3l9 7-3.500 11h-11L3 10Z"],
      ["poly", "六邊形", "M12 3l8 4.5v9L12 21l-8-4.5v-9Z"],
      ["star", "星形", "M12 3l2.700 6 6.300.600-4.800 4.300 1.500 6.300-5.700-3.400-5.700 3.400 1.500-6.300L3 9.600 9.300 9Z"],
    ],
    RULERS = [
      ["mdist", "距離", "M3 12h18M3 7v10M21 7v10"],
      ["mang", "角度", "M20 19H4L16 5M11 19a8 8 0 0 0-2-6"],
      ["mperi", "周長", "M4 18 8 6l8 4 4-5M4 18h.1M8 6h.1M16 10h.1M20 5h.1"],
      ["marea", "面積", "M4 8l9-4 7 8-5 8H6Z"],
      ["", "比例尺", "M2 16 16 2l6 6L8 22ZM7 11l3 3m1-7 3 3", scaleDialog],
    ];
  flyout("shapeBtn", SHAPES);
  flyout("measureBtn", RULERS);
  flyout("measureBtn2", RULERS);
  // 顏色快選
  const DOTS = ["#c82d34", "#e8590c", "#ffdc00", "#2b8a3e", "#1955cc", "#7b2cbf", "#162a48"];
  E("dots").append(
    ...DOTS.map((c) => {
      const b = document.createElement("button");
      b.type = "button";
      b.style.setProperty("--dot", c);
      b.dataset.color = c;
      b.setAttribute("aria-label", "顏色 " + c);
      b.onclick = () => {
        color.value = c;
        markDots();
      };
      return b;
    }),
  );
  function markDots() {
    for (const b of E("dots").children)
      b.setAttribute("aria-pressed", b.dataset.color === color.value);
  }
  color.addEventListener("input", markDots);

  // ===== 直接在頁面上打字、編輯原有內容 =====
  // ----- 解析頁面內容，取得原有的文字與圖片 -----
  const mul = (a, b) => [
      a[0] * b[0] + a[2] * b[1],
      a[1] * b[0] + a[3] * b[1],
      a[0] * b[2] + a[2] * b[3],
      a[1] * b[2] + a[3] * b[3],
      a[0] * b[4] + a[2] * b[5] + a[4],
      a[1] * b[4] + a[3] * b[5] + a[5],
    ],
    put = (m, x, y) => [m[0] * x + m[2] * y + m[4], m[1] * x + m[3] * y + m[5]],
    around = (m, [x, y, u, v]) => {
      const q = [put(m, x, y), put(m, u, y), put(m, x, v), put(m, u, v)],
        X = q.map((o) => o[0]),
        Y = q.map((o) => o[1]);
      return [Math.min(...X), Math.min(...Y), Math.max(...X), Math.max(...Y)];
    },
    hexOf = (a) =>
      typeof a[0] === "string"
        ? a[0]
        : "#" +
          [...a]
            .slice(0, 3)
            .map((v) => Math.round(v).toString(16).padStart(2, "0"))
            .join("");
  const scenes = new WeakMap();
  // 回傳 { runs, pics }，座標為 PDF 原始座標；n 是該類內容在頁面中的順序
  function scene(p) {
    const d = p.doc || doc;
    if (!scenes.has(d)) scenes.set(d, new Map());
    const all = scenes.get(d);
    if (!all.has(p.i)) all.set(p.i, readScene(d, p.i));
    return all.get(p.i);
  }
  async function readScene(d, n) {
    const { OPS } = await import("./pdf.min.mjs"),
      pg = keepPg(await d.getPage(n)),
      { fnArray: F, argsArray: A } = await pg.getOperatorList({
        annotationMode: 0,
      }),
      runs = [],
      pics = [],
      rules = [],
      stack = [];
    let s = {
        m: [1, 0, 0, 1, 0, 0],
        clip: null,
        color: "#000000",
        cs: 0,
        ws: 0,
        hs: 1,
        lead: 0,
        rise: 0,
        mode: 0,
        font: "",
        fs: 0,
      },
      tm = [1, 0, 0, 1, 0, 0],
      line = [0, 0],
      at = [0, 0],
      path = null,
      nRun = 0,
      nPic = 0,
      fresh = [];
    // 取出水平線段，用來判斷表格的分隔
    const flats = ([ops, v], m) => {
      const list = [],
        seg = (x, y, u, w) => {
          const [a, b] = put(m, x, y),
            [c, d] = put(m, u, w);
          if (rules.length < 20000 && Math.hypot(c - a, d - b) > 6)
            list.push([a, b, c, d]);
        };
      let i = 0,
        x = 0,
        y = 0;
      for (const o of ops || [])
        if (o === OPS.moveTo) [x, y] = [v[i++], v[i++]];
        else if (o === OPS.lineTo) {
          seg(x, y, v[i], v[i + 1]);
          [x, y] = [v[i++], v[i++]];
        } else if (o === OPS.rectangle) {
          const [a, b, w, h] = [v[i++], v[i++], v[i++], v[i++]];
          seg(a, b, a + w, b);
          seg(a, b + h, a + w, b + h);
          seg(a, b, a, b + h);
          seg(a + w, b, a + w, b + h);
        } else if (o === OPS.curveTo) i += 6;
        else if (o === OPS.curveTo2 || o === OPS.curveTo3) i += 4;
      return list;
    };
    const moved = (x, y) => {
        line = [line[0] + x, line[1] + y];
        at = line.slice();
      },
      font = (a) => {
        s.font = a[0];
        s.fs = a[1];
      };
    for (let k = 0; k < F.length; k++) {
      const a = A[k];
      switch (F[k]) {
        case OPS.save:
          stack.push({ ...s });
          break;
        case OPS.restore:
        case OPS.paintFormXObjectEnd:
          s = stack.pop() || s;
          break;
        case OPS.transform:
          s.m = mul(s.m, a);
          break;
        case OPS.paintFormXObjectBegin:
          stack.push({ ...s });
          if (a[0]) s.m = mul(s.m, a[0]);
          break;
        case OPS.constructPath:
          path = a[2] && around(s.m, a[2]);
          fresh = flats(a, s.m);
          rules.push(...fresh);
          break;
        case OPS.clip:
        case OPS.eoClip:
          // 裁切用的路徑不是畫出來的線
          rules.length -= fresh.length;
          fresh = [];
          if (path?.every(Number.isFinite))
            s.clip = s.clip
              ? [
                  Math.max(path[0], s.clip[0]),
                  Math.max(path[1], s.clip[1]),
                  Math.min(path[2], s.clip[2]),
                  Math.min(path[3], s.clip[3]),
                ]
              : path;
          break;
        case OPS.setFillRGBColor:
          s.color = hexOf(a);
          break;
        case OPS.setCharSpacing:
          s.cs = a[0];
          break;
        case OPS.setWordSpacing:
          s.ws = a[0];
          break;
        case OPS.setHScale:
          s.hs = a[0] / 100;
          break;
        case OPS.setLeading:
          s.lead = -a[0];
          break;
        case OPS.setTextRise:
          s.rise = a[0];
          break;
        case OPS.setTextRenderingMode:
          s.mode = a[0];
          break;
        case OPS.setFont:
          font(a);
          break;
        case OPS.setGState:
          for (const [key, v] of a[0]) if (key === "Font") font(v);
          break;
        case OPS.beginText:
          tm = [1, 0, 0, 1, 0, 0];
          line = [0, 0];
          at = [0, 0];
          break;
        case OPS.setTextMatrix:
          tm = a.length === 1 ? [...a[0]] : [...a];
          line = [0, 0];
          at = [0, 0];
          break;
        case OPS.moveText:
          moved(a[0], a[1]);
          break;
        case OPS.setLeadingMoveText:
          s.lead = a[1];
          moved(a[0], a[1]);
          break;
        case OPS.nextLine:
          moved(0, s.lead);
          break;
        case OPS.showText: {
          let w = 0,
            text = "";
          const q = [];
          for (const g of a[0]) {
            if (typeof g === "number") {
              w -= (g * s.fs) / 1000;
              if (g < -220 && /[!-~]$/.test(text)) text += " ";
            } else if (g) {
              const wide = (g.width * s.fs) / 1000;
              q.push({ t: g.unicode ?? "", c: g.fontChar || g.unicode || "", a: w, z: w + wide, w: g.width / 1000 });
              w += wide + s.cs + (g.isSpace ? s.ws : 0);
              text += g.unicode ?? "";
            }
          }
          const m = mul(s.m, tm),
            [x, y] = put(m, at[0], at[1] + s.rise),
            [u, v] = put(m, at[0] + w * s.hs, at[1] + s.rise);
          runs.push({
            n: nRun++,
            text,
            x,
            y,
            u,
            v,
            // 字高方向的向量
            up: [m[2] * s.fs, m[3] * s.fs],
            font: s.font,
            color: s.color,
            seen: s.mode !== 3 && s.mode !== 7,
            back: s.fs ? (-w / s.fs) * 1000 : 0,
            fs: s.fs,
            q: q.map((o) => ({ ...o, a: w ? o.a / w : 0, z: w ? o.z / w : 0 })),
          });
          at = [at[0] + w * s.hs, at[1]];
          break;
        }
        case OPS.paintImageXObject:
          pics.push({ n: nPic++, id: a[0], m: s.m, clip: s.clip });
          break;
        case OPS.paintInlineImageXObject:
          pics.push({ n: nPic++, raw: a[0], m: s.m, clip: s.clip });
          break;
        case OPS.paintImageMaskXObject:
        case OPS.paintSolidColorImageMask:
          nPic++;
          break;
      }
    }
    const faces = {};
    for (const id of new Set(runs.map((r) => r.font)))
      try {
        const f = pg.commonObjs.get(id),
          name = f.name || "";
        faces[id] = {
          vertical: !!f.vertical,
          bz: /\bF-BZ\b/.test(name),
          bold: !!(f.bold || f.black) || /bold|heavy|black/i.test(name),
          family: sameFont(name)
            ? "@" + sameFont(name)
            : /kai|楷/i.test(name)
            ? "kai"
            : f.isMonospace || /mono|courier|consol/i.test(name)
              ? "monospace"
              : /ming|song|serif|times|明|宋|georgia|cambria/i.test(name) &&
                  !/sans/i.test(name)
                ? "serif"
                : f.isSerifFont && !/hei|黑|gothic|sans|arial|calibri/i.test(name)
                  ? "serif"
                  : "sans-serif",
        };
      } catch {}
    for (const r of runs)
      if (faces[r.font]?.bz) {
        for (const q of r.q) q.t = bzChar(q.t);
        r.text = [...r.text].map(bzChar).join("");
      }
    return { runs, pics, rules, nRun, nPic, faces, pg };
  }
  // 依目前的頁面方向，把零散的字組成行與段落
  async function findBlocks(p) {
    const s = await scene(p),
      V = p.view.transform,
      size0 = Math.hypot(V[0], V[1]),
      out = [],
      lines = [];
    for (const r of s.runs) {
      const f = s.faces[r.font];
      if (!r.seen || f?.vertical || !r.text) continue;
      const [x, y] = put(V, r.x, r.y),
        [u, v] = put(V, r.u, r.v),
        up = put([V[0], V[1], V[2], V[3], 0, 0], ...r.up),
        size = Math.hypot(...up);
      // 只處理相對畫面為橫排、正向的文字
      if (size < 2 || up[1] > 0 || Math.abs(up[0]) > size * 0.35) continue;
      if (Math.abs(v - y) > size * 0.1 || u < x - 0.01) continue;
      let best = null;
      for (let i = lines.length - 1; i >= 0 && i > lines.length - 40; i--) {
        const l = lines[i];
        if (
          Math.abs(l.y - y) < size * 0.25 &&
          Math.abs(l.size - size) < size * 0.3 &&
          x > l.u - size * 0.6 &&
          x < l.u + size * 1.1
        ) {
          best = l;
          break;
        }
      }
      if (best) {
        if (
          x - best.u > size * 0.18 &&
          /[!-~]$/.test(best.text) &&
          /^[!-~]/.test(r.text)
        )
          (best.text += " "), best.at.push(best.runs.length);
        best.text += r.text;
        for (let i = 0; i < r.text.length; i++) best.at.push(best.runs.length);
        best.u = Math.max(best.u, u);
        best.runs.push(r);
      } else
        lines.push({
          x,
          y,
          u,
          size,
          text: r.text,
          runs: [r],
          at: Array(r.text.length).fill(0), // 每個字屬於第幾段
          color: r.color,
          family: f?.family || "sans-serif",
          bold: !!f?.bold,
        });
    }
    const rules = s.rules
        .map(([x, y, u, v]) => [...put(V, x, y), ...put(V, u, v)])
        .filter((o) => Math.abs(o[1] - o[3]) < 1.5),
      split = (a, b) => {
        const x = Math.max(a.x, b.x) + 1;
        return rules.some(
          (o) =>
            o[1] > a.y - a.size * 0.1 &&
            o[1] < b.y - b.size * 0.5 &&
            Math.min(o[0], o[2]) <= x &&
            Math.max(o[0], o[2]) >= x,
        );
      };
    const paras = [];
    for (const l of lines
      .filter((l) => l.text.trim())
      .sort((a, b) => a.y - b.y || a.x - b.x)) {
      const q = paras.find((o) => {
        const z = o.lines.at(-1),
          gap = l.y - z.y;
        return (
          Math.abs(z.size - l.size) < l.size * 0.08 &&
          z.family === l.family &&
          z.bold === l.bold &&
          z.color === l.color &&
          gap > l.size * 0.8 &&
          gap < l.size * 2 &&
          (!o.gap || Math.abs(o.gap - gap) < l.size * 0.25) &&
          l.x > o.x - l.size * 2.6 &&
          l.x < o.x + l.size * 1.6 &&
          l.x < o.u &&
          !split(z, l)
        );
      });
      if (q) {
        q.gap ??= l.y - q.lines.at(-1).y;
        q.lines.push(l);
        q.x = Math.min(q.x, l.x);
        q.u = Math.max(q.u, l.u);
      } else paras.push({ lines: [l], x: l.x, u: l.u });
    }
    for (const q of paras) {
      const a = q.lines[0],
        z = q.lines.at(-1),
        size = a.size;
      let text = "";
      const joins = [];
      q.lines.forEach((l, i) => {
        const next = q.lines[i + 1];
        text += l.text.replace(/\s+$/, "");
        if (!next) return;
        // 前一行幾乎排滿才視為自動換行，否則保留換行
        const full =
          q.u - l.u < size * 1.6 &&
          next.x <= q.x + size * 0.5 &&
          // 下一行是編號開頭，就是新的一項
          !/^\s*([\u2460-\u249b•●○■□◆◇※]|[（(]?\d{1,2}[)）.、．](?!\d))/.test(next.text);
        joins.push(!full ? "\n" : /[!-~]$/.test(l.text.trim()) && /^[!-~]/.test(next.text) ? " " : "");
        text += joins.at(-1);
      });
      out.push({
        kind: "text",
        box: [q.x, a.y - size, q.u - q.x, z.y - a.y + size * 1.28],
        runs: q.lines.flatMap((l) => l.runs),
        lines: q.lines,
        joins,
        // 每個段落（按 Enter 分開的）各有哪些原稿片段
        hard: q.lines.reduce((o, l, i) => (i && joins[i - 1] !== "\n" ? o.at(-1).push(...l.runs) : o.push([...l.runs]), o), []),
        base: a.y,
        size,
        // 部分 PDF 會用部首或相容字碼，換回一般中文字
        text: text
          .replace(/\u0000/g, "")
          .replace(/[\u2e80-\u2fdf\uf900-\ufaff]/g, (c) => c.normalize("NFKC")),
        color: a.color,
        family: a.family,
        bold: a.bold,
        wrap: q.lines.length > 1 ? q.u - q.x + size * 0.2 : 0,
        lead: q.gap ? q.gap / size : 1.3,
      });
    }
    let scan = false;
    for (const o of s.pics) {
      let b = around(mul(V, o.m), [0, 0, 1, 1]);
      if (o.clip) {
        const c = around(V, o.clip);
        b = [
          Math.max(b[0], c[0]),
          Math.max(b[1], c[1]),
          Math.min(b[2], c[2]),
          Math.min(b[3], c[3]),
        ];
      }
      const w = b[2] - b[0],
        h = b[3] - b[1];
      if (!(w > 6 && h > 6)) continue;
      // 滿版圖片多半是掃描頁或底圖，不提供拖曳
      if (w * h > p.fullW * p.fullH * 0.9) {
        scan = true;
        continue;
      }
      out.push({ kind: "image", box: [b[0], b[1], w, h], pic: o });
    }
    out.scan = scan;
    out.lines = lines;
    out.size0 = size0;
    return out;
  }
  const rgba = (o) => {
    if (o.bitmap) return o.bitmap;
    const { width: w, height: h, data: s, kind } = o,
      c = mk(w, h),
      g = c.getContext("2d"),
      im = g.createImageData(w, h),
      t = im.data;
    if (kind === 3) t.set(s.subarray(0, t.length));
    else if (kind === 2)
      for (let i = 0, j = 0; j < t.length; j += 4) {
        t[j] = s[i++];
        t[j + 1] = s[i++];
        t[j + 2] = s[i++];
        t[j + 3] = 255;
      }
    else {
      const row = (w + 7) >> 3;
      for (let y = 0; y < h; y++)
        for (let x = 0; x < w; x++) {
          const j = (y * w + x) * 4;
          t[j] = t[j + 1] = t[j + 2] =
            (s[y * row + (x >> 3)] >> (7 - (x & 7))) & 1 ? 255 : 0;
          t[j + 3] = 255;
        }
    }
    g.putImageData(im, 0, 0);
    return c;
  };
  async function picture(p, b) {
    const s = await scene(p),
      o = b.pic;
    // 圖片若已隨頁面釋放，重新取一次
    if (!o.raw && !o.id.startsWith("g_") && !s.pg.objs.has(o.id)) await s.pg.getOperatorList({ annotationMode: 0 });
    const
      raw =
        o.raw ||
        (await new Promise((ok, no) => {
          setTimeout(() => no(Error("無法讀取這張圖片。")), 8000);
          (o.id.startsWith("g_") ? s.pg.commonObjs : s.pg.objs).get(o.id, ok);
        }));
    if (!raw) throw Error("無法讀取這張圖片。");
    const src = rgba(raw),
      [x, y, w, h] = b.box,
      m = mul(p.view.transform, o.m),
      k = limit(
        Math.max(
          raw.width / (Math.hypot(m[0], m[1]) || 1),
          raw.height / (Math.hypot(m[2], m[3]) || 1),
        ),
        1,
        3000 / Math.max(w, h),
      ),
      c = mk(w * k, h * k),
      g = c.getContext("2d");
    g.scale(c.width / w, c.height / h);
    g.translate(-x, -y);
    g.transform(...m);
    g.imageSmoothingQuality = "high";
    // PDF 圖片座標為左下原點
    g.transform(1, 0, 0, -1, 0, 1);
    g.drawImage(src, 0, 0, 1, 1);
    return c;
  }

  // ----- 從頁面內容移除指定的文字與圖片，輸出單頁新檔 -----
  function* tokens(s) {
    // 逐一回傳運算子：{ op, from, to, args }，from 是第一個運算元的位置
    const n = s.length,
      space = /[\0\t\n\f\r ]/,
      end = /[\0\t\n\f\r ()<>[\]{}\/%]/;
    let i = 0,
      from = -1,
      args = [];
    while (i < n) {
      const c = s[i];
      if (space.test(c)) {
        i++;
        continue;
      }
      if (c === "%") {
        while (i < n && s[i] !== "\n" && s[i] !== "\r") i++;
        continue;
      }
      if (from < 0) from = i;
      const a = i;
      if (c === "(") {
        let deep = 0;
        do {
          if (s[i] === "\\") i++;
          else if (s[i] === "(") deep++;
          else if (s[i] === ")") deep--;
          i++;
        } while (deep && i < n);
        args.push(s.slice(a, i));
      } else if (c === "<" && s[i + 1] !== "<") {
        while (i < n && s[i] !== ">") i++;
        args.push(s.slice(a, ++i));
      } else if ("[]{}".includes(c)) i++;
      else if (c === "<" || c === ">") i += 2;
      else {
        i++;
        while (i < n && !end.test(s[i])) i++;
        const w = s.slice(a, i);
        if (c === "/" || /^[+\-.\d]/.test(w) || /^(true|false|null)$/.test(w))
          args.push(w);
        else {
          if (w === "BI") {
            // 行內圖片：略過二進位資料
            const id = /\bID[\0\t\n\f\r ]/g;
            id.lastIndex = i;
            const q = id.exec(s),
              ei = /[\0\t\n\f\r ]EI(?=[\0\t\n\f\r ]|$)/g;
            if (!q) return;
            ei.lastIndex = id.lastIndex;
            const z = ei.exec(s);
            i = z ? ei.lastIndex : n;
          }
          yield { op: w, from, to: i, args };
          from = -1;
          args = [];
        }
      }
    }
  }
  let loadedPdf = null;
  async function strip(p, runs, pics) {
    const file = p.file || source,
      info = await scene(p),
      {
        PDFName: N,
        PDFArray,
        PDFRawStream,
        PDFDict,
        PDFRef,
        decodePDFRawStream,
      } = PDFLib;
    if (loadedPdf?.file !== file)
      loadedPdf = { file, pdf: await PDF.load(await solid(file).arrayBuffer()) };
    const from = loadedPdf.pdf,
      out = await PDF.create(),
      [pg] = await out.copyPages(from, [p.i - 1]),
      cx = out.context,
      killed = new Map(runs.map((r) => [r.n, r])),
      gone = new Set(pics.map((o) => o.n)),
      used = new Map(),
      busy = new Set();
    out.addPage(pg);
    let nRun = 0,
      nPic = 0;
    const bad = () => Error("這個檔案的內容格式較特殊，無法直接編輯。"),
      textIn = (st) => {
        const b = decodePDFRawStream(st).decode();
        let s = "";
        for (let i = 0; i < b.length; i += 12000)
          s += String.fromCharCode(...b.subarray(i, i + 12000));
        return s;
      },
      bytes = (s) => {
        const b = new Uint8Array(s.length);
        for (let i = 0; i < s.length; i++) b[i] = s.charCodeAt(i);
        return b;
      };
    // 回傳修改後的內容，沒有變更則回傳 null
    function walk(s, res) {
      const edits = [],
        list = res?.lookupMaybe(N.of("XObject"), PDFDict);
      for (const t of tokens(s)) {
        if (["Tj", "TJ", "'", '"'].includes(t.op)) {
          const r = killed.get(nRun++);
          if (!r) continue;
          const lead =
            t.op === "'"
              ? "T* "
              : t.op === '"'
                ? t.args[0] + " Tw " + t.args[1] + " Tc T* "
                : "";
          // 保留原本的前進距離，後面接續的字才不會移位
          edits.push([t.from, t.to, lead + "[" + r.back.toFixed(3) + "] TJ"]);
        } else if (t.op === "BI") {
          if (gone.has(nPic++)) edits.push([t.from, t.to, " "]);
        } else if (t.op === "Do") {
          const key = N.of((t.args.at(-1) || "").slice(1)),
            ref = list?.get(key),
            x = cx.lookup(ref);
          if (!(x instanceof PDFRawStream)) continue;
          const kind = x.dict.lookup(N.of("Subtype"));
          if (kind === N.of("Image")) {
            const u = used.get(ref) || { keep: 0, at: [] };
            u.at.push([list, key]);
            used.set(ref, u);
            if (gone.has(nPic++)) edits.push([t.from, t.to, " "]);
            else u.keep++;
          } else if (kind === N.of("Form")) {
            if (busy.size > 30) throw bad();
            const again = busy.has(ref);
            busy.add(ref);
            const s2 = walk(
              textIn(x),
              x.dict.lookupMaybe(N.of("Resources"), PDFDict) || res,
            );
            if (s2 !== null) {
              if (again || !(ref instanceof PDFRef)) throw bad();
              const y = cx.flateStream(bytes(s2));
              for (const [k, v] of x.dict.entries())
                if (!["/Filter", "/DecodeParms", "/Length"].includes(String(k)))
                  y.dict.set(k, v);
              cx.assign(ref, y);
            }
          }
        }
      }
      if (!edits.length) return null;
      let o = "",
        i = 0;
      for (const [a, b, t] of edits) {
        o += s.slice(i, a) + t;
        i = b;
      }
      return o + s.slice(i);
    }
    const c = pg.node.Contents(),
      parts = c instanceof PDFArray ? c.asArray().map((o) => cx.lookup(o)) : [c],
      next = walk(parts.map(textIn).join("\n"), pg.node.Resources());
    // 兩邊讀到的數量不同，代表無法可靠對應
    if (
      next === null && !busy.size ||
      (runs.length && nRun !== info.nRun) ||
      (pics.length && nPic !== info.nPic)
    )
      throw bad();
    if (next !== null)
      pg.node.set(N.of("Contents"), cx.register(cx.flateStream(bytes(next))));
    for (const [ref, u] of used)
      if (!u.keep && ref instanceof PDFRef) {
        for (const [d, k] of u.at) d.delete(k);
        cx.delete(ref);
      }
    // 表單欄位編號會改變，已填寫的內容要跟著對應
    const a = from.getPage(p.i - 1).node.Annots(),
      b = pg.node.Annots(),
      ids = new Map();
    if (a && b && a.size() === b.size())
      for (let i = 0; i < a.size(); i++)
        ids.set(a.get(i)?.objectNumber, b.get(i)?.objectNumber);
    const f = new File([await out.save()], file.name, {
        type: "application/pdf",
      }),
      d = await pdfDoc(f);
    extras.push(d);
    return {
      ...p,
      file: f,
      doc: d,
      i: 1,
      marks: p.marks.map((m) =>
        m.field ? { ...m, field: ids.get(parseInt(m.field)) + "R" } : m,
      ),
    };
  }

  // ----- 編輯內容模式 -----
  let blocks = null,
    edges5 = true,
    hoverBlock = null,
    blockSeq = 0;
  async function loadBlocks() {
    const seq = ++blockSeq,
      p = cur();
    blocks = hoverBlock = null;
    if (!content || !p?.view) return;
    try {
      const b = await findBlocks(p);
      if (seq !== blockSeq || p.i !== cur().i || p.r !== cur().r) return;
      blocks = b;
      if (!b.length)
        say(
          b.scan
            ? "這頁是掃描影像，沒有可直接修改的文字。可用「文字」「插入圖片」加上新內容。"
            : "這頁沒有可直接修改的橫排內容，可用「文字」「插入圖片」加上新內容。",
        );
    } catch (e) {
      console.warn(e);
      if (seq === blockSeq) say("無法解析這頁的內容。");
    }
    paint();
  }
  function blockAt(x, y) {
    let best = null;
    const pad = limit(7 / (+ink.dataset.scale || 1), 3, 14);
    for (const b of blocks || []) {
      const [l, t, w, h] = b.box,
        dx = Math.max(l - x, x - l - w, 0),
        dy = Math.max(t - y, y - t - h, 0);
      if (dx > pad || dy > pad) continue;
      // 真正點到的優先，其次才是邊緣容許範圍，文字優先於圖片
      const rank =
        (dx + dy) * 1e8 + (b.kind === "text" ? 0 : 1e7) + Math.min(w * h, 9e6);
      if (!best || rank < best.rank) best = { b, rank };
    }
    return best?.b || null;
  }
  function drawBlocks(g) {
    const s = +ink.dataset.scale || 1;
    g.lineWidth = 1 / s;
    for (const b of blocks || []) {
      if (b !== hoverBlock && !edges5) continue;
      const [x, y, w, h] = b.box;
      g.strokeStyle = b === hoverBlock ? "#1e68df" : "#0c7c6c66";
      g.fillStyle = "#0c7c6c14";
      g.setLineDash(b === hoverBlock ? [] : [3 / s, 3 / s]);
      if (b === hoverBlock) g.fillRect(x - 2, y - 2, w + 4, h + 4);
      g.strokeRect(x - 2, y - 2, w + 4, h + 4);
    }
    g.setLineDash([]);
  }
  // 把原有內容取出成可編輯物件；回傳取出前的狀態
  let lifting = false;
  async function lift(b) {
    if (lifting) return null;
    lifting = true;
    const p = cur(),
      before = snapshot();
    say("取出內容…");
    try {
      let m;
      if (b.kind === "text")
        m = {
          type: "text",
          text: b.text,
          x: b.box[0],
          y: 0,
          size: Math.round(b.size * 100) / 100,
          color: b.color,
          family: b.family,
          bold: b.bold,
          lead: Math.round(b.lead * 1000) / 1000,
          ...(b.wrap ? { wrap: b.wrap } : {}),
          r: p.r,
        };
      else {
        const im = await picture(p, b),
          [x, y, w, h] = b.box;
        m = { type: "image", im, x, y, width: w, height: h, r: p.r };
      }
      if (m.type === "text") {
        const own = await richOf(b, await scene(p), p);
        if (own) {
          const { base, was, ...more } = own;
          Object.assign(m, more, was, { was, y: base - was.size });
          delete m.wrap;
        } else m.y = b.base - drop(m);
      }
      const next = await strip(
        p,
        b.kind === "text" ? b.runs : [],
        b.kind === "image" ? [b.pic] : [],
      );
      if (cur() !== p) return null;
      pages[pos] = { ...next, marks: [...next.marks, m] };
      blocks = blocks.filter((o) => o !== b);
      hoverBlock = null;
      await show(true);
      say(hint());
      return before;
    } catch (e) {
      say(e.message || "無法編輯這個內容。");
      return null;
    } finally {
      lifting = false;
    }
  }
  function record(before) {
    history.push(before);
    future = [];
    dirty = true;
    version++;
    controls();
  }

  // ----- 直接在頁面上打字 -----
  const typer = E("typer"),
    typeBar = E("typeBar");
  // 畫布以字框頂端定位，換算到基線的距離
  function drop(m) {
    sketch.font = font(m);
    sketch.textBaseline = "top";
    const d = sketch.measureText("H").actualBoundingBoxDescent;
    sketch.textBaseline = "alphabetic";
    return d;
  }
  // 把縮放與位移併入字級與座標，打字時才不會從中心往外長
  function bake(m) {
    const k = m.scale || 1,
      [x, y, w, h] = textBounds(m),
      pad = (m.box?.pad || 0) * k,
      n = {
        ...m,
        size: m.size * k,
        x: x + w / 2 - (w * k) / 2 + pad,
        y: y + h / 2 - (h * k) / 2 + pad,
        scale: 1,
      };
    if (m.wrap) n.wrap = m.wrap * k;
    if (m.box)
      n.box = { ...m.box, pad, ...(m.box.min ? { min: m.box.min * k } : {}) };
    return n;
  }
  // 尺寸改變後，讓左上角留在原位
  function pin(old, m, p) {
    const a = bounds(old),
      b = bounds(m),
      q = matrix(old, p).transformPoint({ x: a[0], y: a[1] }),
      t = matrix(m, p).transformPoint({ x: b[0], y: b[1] });
    return shift(m, q.x - t.x, q.y - t.y, p);
  }
  function typeOn(i, before = snapshot(), how = "old", block = null, at = null) {
    const p = cur(),
      m = p.marks[i];
    if (m?.text === undefined || m.field) return;
    if (m.locked) return say("物件已鎖定，請先解除鎖定。");
    const marks = p.marks.slice();
    marks[i] = bake(m);
    pages[pos] = { ...p, marks };
    typing = { i, before, how, first: JSON.stringify(marks[i]), block };
    sel = -1;
    extra.clear();
    typer.value = m.text;
    typer.hidden = typeBar.hidden = false;
    fontMenu(E("typeFont"), () => typing && cur().marks[typing.i].family, (v) => {
      set5({ family: v });
    });
    E("typeColor").value = marks[i].color;
    if (narrow()) props.hidden = true;
    else if (!props.hidden)
      props.innerHTML =
        "<div class=pHead><b>輸入文字</b></div><small>字型、大小和顏色在文字旁的工具條調整。完成後可在這裡設定透明度、對齊等。</small>";
    placeTyper();
    paint();
    typer.focus({ preventScroll: true });
    if (how === "new") typer.setSelectionRange(0, 0);
    // 游標直接放在點到的字旁邊
    const near = at && richNow();
    if (near) {
      const n = indexFrom(near, at);
      typer.setSelectionRange(n, n);
    }
    drawCaret();
    say("直接輸入，畫面就是完成後的樣子。按 Esc 或點其他地方完成。");
  }
  function placeTyper() {
    const p = cur(),
      m = p.marks[typing.i],
      s = +ink.dataset.scale || 1,
      t = new DOMMatrix()
        .scale(s)
        .translate(-p.dx, -p.dy)
        .multiply(matrix(m, p)),
      lead = (m.lead || 1.3) * m.size;
    // 對齊瀏覽器與畫布的基線
    sketch.font = font(m);
    const f = sketch.measureText("H"),
      base =
        (lead - f.fontBoundingBoxAscent - f.fontBoundingBoxDescent) / 2 +
        f.fontBoundingBoxAscent,
      st = typer.style;
    t.translateSelf(m.x, m.y + drop(m) - base).scaleSelf(1 / s);
    st.transform = t.toString();
    st.font = font({ ...m, size: m.size * s });
    st.lineHeight = lead * s + "px";
    st.color = m.color;
    st.whiteSpace = m.wrap ? "pre-wrap" : "pre";
    st.textAlign = ["center", "right"].includes(m.align) ? m.align : "left";
    st.letterSpacing = (m.gap5 || 0) * s + "px";
    st.textDecoration = m.under ? "underline" : "none";
    if (rich(m)) {
      // 輸入框只負責接收打字，字和游標另外畫
      const [, , w, h] = richBounds(m);
      st.transform = new DOMMatrix().scale(s).translate(-p.dx, -p.dy).multiply(matrix(m, p)).translateSelf(m.x, m.y).scaleSelf(1 / s).toString();
      st.width = w * s + 2 + "px";
      st.height = h * s + "px";
    }
    drawCaret();
    const lines = rich(m) ? [""] : textLines(m),
      wide =
        m.wrap ||
        Math.max(...lines.map((q) => sketch.measureText(q).width)) +
          m.size * 1.2;
    if (!rich(m)) {
      st.width = wide * s + 0.6 + "px";
      st.height = "0px";
      st.height = Math.max(typer.scrollHeight, lead * s) + "px";
    }
    // 工具條放在文字上方，太靠近邊緣就改到下方
    const area = E("workspace").getBoundingClientRect(),
      view = stage.getBoundingClientRect(),
      box = typer.getBoundingClientRect(),
      bar = typeBar.style,
      h = typeBar.offsetHeight,
      up = box.top - h - 12;
    bar.top =
      limit(up > view.top ? up : box.bottom + 12, view.top + 6, view.bottom - h - 6) -
      area.top +
      "px";
    if (!narrow())
      bar.left =
        limit(
          box.left + typeBar.offsetWidth / 2 - 8,
          view.left + typeBar.offsetWidth / 2 + 6,
          view.right - typeBar.offsetWidth / 2 - 6,
        ) -
        area.left +
        "px";
    E("typeSize").textContent = Math.round(m.size * 10) / 10;
    E("typeBold").setAttribute("aria-pressed", !!m.bold);
  }
  function typed(change3) {
    const p = cur(),
      marks = p.marks.slice(),
      old = marks[typing.i];
    marks[typing.i] = pin(old, { ...old, ...change3 }, p);
    pages[pos] = { ...p, marks };
    placeTyper();
    paint();
  }
  typer.oninput = () => {
    const m = cur().marks[typing.i];
    if (!rich(m)) return typed({ text: typer.value });
    const was = JSON.parse(typing.first);
    // 改回原來的字，斷行也恢復原樣
    typed(
      was.text === typer.value && rich(was) && !m.fancy
        ? { text: was.text, cellText: was.text, cells: was.cells, st: was.st, edited: was.edited }
        : richEdit(m, typer.value, typer.selectionEnd),
    );
  };
  typer.onkeydown = (e) => {
    e.stopPropagation();
    if (e.isComposing) return;
    if (e.key === "Escape" || (e.key === "Enter" && (e.ctrlKey || e.metaKey))) {
      e.preventDefault();
      endType(true);
    } else if (
      (e.ctrlKey || e.metaKey) &&
      ["s", "p"].includes(e.key.toLowerCase())
    ) {
      e.preventDefault();
      endType();
      E(e.key.toLowerCase() !== "s" ? "print3" : canK ? "keep3" : "saveEdit").click();
    }
  };
  typer.onpaste = (e) => e.stopPropagation();
  // 完成輸入；stay 為真時保持選取剛才的文字
  function endType(stay = false) {
    if (!typing) return;
    const { i, before, how, first, block } = typing,
      p = cur(),
      m = p.marks[i],
      old = before.pages[pos],
      empty = !m.text.trim(),
      same = JSON.stringify(m) === first,
      home5 = back5 && how === "new";
    typing = null;
    typer.hidden = typeBar.hidden = true;
    drawCaret();
    if (mode === "select") clearSelection();
    if ((how === "new" && empty) || (how !== "new" && same)) {
      // 沒有變更就還原，原有文字維持 PDF 原本的字型
      pages[pos] = old;
      if (how === "lift") show(true);
      else paint();
      if (stay && how === "old") {
        tool("select");
        inspect(i);
      }
      return controls();
    }
    if (empty)
      pages[pos] = { ...p, marks: p.marks.filter((_, k) => k !== i) };
    record(before);
    paint();
    if (!empty && (stay || m.box) && how !== "gone") {
      tool("select");
      inspect(i);
    }
    say(empty ? "已刪除文字，可按上一步復原。" : "已套用，記得儲存。");
    if (home5) {
      tool("edit");
      if (!empty) inspect(i);
    }
    if (how === "lift" && block?.hard && rich(m)) keepLines(old, block, m, JSON.parse(first));
  }
  // 編輯時按下滑鼠，焦點留在輸入框
  ink.addEventListener("mousedown", (e) => typing && e.preventDefault());
  document.addEventListener(
    "pointerdown",
    (e) => {
      if (typing && !typer.contains(e.target) && !typeBar.contains(e.target) && !e.target.closest("#obj5") && !E("fontPick").contains(e.target))
        endType();
    },
    true,
  );
  typeBar.onpointerdown = (e) => {
    if (e.target.closest("button")) e.preventDefault();
  };
  const sized = (d) => {
    const m = mark5();
    if (m) set5({ size: limit(Math.round(m.size + d), 4, 240) });
  };
  on("typeLess", () => sized(-1));
  on("typeMore", () => sized(1));
  on("typeBold", () => {
    look5("bold");
  });
  E("typeColor").oninput = (e) => typing && tint5(e.target.value);
  E("typeColor").onchange = (e) => !typing && tint5(e.target.value);
  on("typeDone", () => {
    if (typing) return endType(true);
    clearSelection();
    paint();
  });
  on("typeDel", () => {
    if (!typing) return removeSelected();
    typer.value = "";
    typed({ text: "" });
    endType();
  });
  // 新增文字、文字方塊或便利貼，點下去就能打字
  function newText(m) {
    const { type, x, y, ...rest } = m,
      style =
        type === "note"
          ? {
              wrap: Math.max(110, m.size * 10),
              box: { fill: "#fff2a8", pad: 9, min: 60, note: true },
            }
          : type === "box"
            ? {
                wrap: Math.max(140, m.size * 13),
                box: { fill: "#ffffff", stroke: m.color, pad: 7 },
              }
            : {},
      before = snapshot(),
      p = cur(),
      t = { ...rest, type: "text", text: "", x, y, ...style };
    if (type === "text") t.y -= m.size * 0.6;
    pages[pos] = { ...p, marks: [...p.marks, t] };
    typeOn(p.marks.length, before, "new");
  }
  ink.addEventListener("dblclick", () => {
    if (mode === "select" && sel >= 0 && !extra.size) {
      if (cur().marks[sel].type === "link") linkDialog(null, sel);
      else typeOn(sel);
    }
  });

  // ----- 圖片：拖放、貼上與更換 -----
  const picFiles = (list) => [...list].filter((f) => isPicture(f));
  async function dropImages(files, at) {
    try {
      for (const [k, f] of files.entries())
        putImage(await img(f), at && [at[0] + k * 14, at[1] + k * 14]);
    } catch {
      say("無法讀取圖片，請改用 JPG 或 PNG。");
    }
  }
  let copyTag = null;
  document.addEventListener("paste", (e) => {
    if (
      !doc ||
      desk.hidden ||
      locked ||
      document.querySelector("dialog[open]") ||
      /INPUT|TEXTAREA|SELECT/.test(e.target.tagName)
    )
      return;
    const files = picFiles(e.clipboardData?.files || []),
      text = e.clipboardData?.getData("text/plain") || "";
    if (clipboard31 && (copyTag === null || text === copyTag)) paste31();
    else if (files.length) dropImages(files);
    else if (text.trim()) {
      const p = cur(),
        size = 14,
        wrap = p.w * 0.6;
      add({
        type: "text",
        text: text.replace(/\r/g, "").slice(0, 5000),
        x: p.dx + p.w * 0.2,
        y: p.dy + p.h * 0.2,
        size,
        wrap,
        color: "#162a48",
        r: p.r,
      });
      tool("select");
      inspect(cur().marks.length - 1);
    } else return;
    e.preventDefault();
  });
  function swapImage() {
    const i = sel;
    askFiles("image/*", async (fs) => {
      const im = await img(fs[0]),
        p = cur(),
        m = p.marks[i];
      if (!m?.im) return;
      const height = (m.width * im.height) / im.width;
      sel = i;
      updateMark({ im, cut: undefined, height, y: m.y + (m.height - height) / 2 });
      inspect(i);
    });
  }

  // ----- 頁面縮圖：直接旋轉、複製、刪除、插入與拖曳排序 -----
  const target = (i) =>
    picked.has(i) ? [...picked].sort((a, b) => a - b) : [i];
  function putPages(next, at) {
    change(cur());
    pages = next;
    go(limit(at, 0, next.length - 1));
  }
  // 觸控容易誤按，刪除前先問
  function askDrop(list) {
    popup(
      "刪除頁面",
      "<p>要刪除" + (list.length > 1 ? "選取的 " + list.length + " 頁" : "第 " + (list[0] + 1) + " 頁") + "嗎？刪除後可按「上一步」復原。</p>",
      () => dropPages(list),
      "刪除",
    );
  }
  function dropPages(list) {
    if (list.length >= pages.length) return say("至少需保留一頁。");
    const kill = new Set(list),
      here = pages[pos],
      next = pages.filter((_, i) => !kill.has(i)),
      at = next.indexOf(here);
    notice3 = "已刪除 " + list.length + " 頁，可按上一步復原。";
    putPages(next, at < 0 ? Math.min(pos, next.length - 1) : at);
  }
  function copyPages3(list) {
    const next = pages.slice(),
      at = list.at(-1) + 1;
    next.splice(at, 0, ...list.map((i) => ({ ...pages[i] })));
    putPages(next, at);
  }
  function shiftPages(list, at) {
    const set = new Set(list),
      group = list.map((i) => pages[i]),
      rest = pages.filter((_, i) => !set.has(i)),
      k = at - list.filter((i) => i < at).length,
      next = [...rest.slice(0, k), ...group, ...rest.slice(k)];
    if (next.every((p, i) => p === pages[i])) return;
    putPages(next, k);
  }
  const insertMenu = (e, at) => context(e, insertItems(at));
  function insertItems(at) {
    return [
      [
        "插入空白頁",
        () =>
          work(async () => {
            const s = await rdSize(pages[Math.max(0, at - 1)]);
            await append([await emptyFile([s.w, s.h])], at);
          }, "插入頁面"),
      ],
      [
        "插入 PDF 或圖片…",
        () =>
          askFiles("", (fs) => insertFiles(fs, at), true),
      ],
      [
        "插入多頁或指定頁…",
        () => {
          pos = Math.max(0, at - 1);
          E("insert3").click();
        },
      ],
    ];
  }
  async function insertFiles(fs, at) {
    const list = [];
    for (const f of fs) list.push(isPicture(f) ? await photosPdf([f]) : f);
    await append(list, at);
  }
  const turnPages = (list, deg) => {
    const keep = rail.scrollTop;
    rotate(new Set(list), deg);
    rail.scrollTop = keep;
  };
  function thumbButtons(b, i) {
    const box = document.createElement("div");
    box.className = "acts";
    for (const [name, path, fn] of [
      ["向左轉", "M4 4v6h6M4.500 10a8 8 0 1 1-.5 4", () => turnPages(target(i), 270)],
      ["向右轉", "M20 4v6h-6M19.500 10a8 8 0 1 0 .5 4", () => turnPages(target(i), 90)],
      ["複製", PINS.copy, () => copyPages3(target(i))],
      ["在後面插入", "M12 5v14M5 12h14", (e) => insertMenu(e, i + 1)],
      ["刪除", PINS.del, () => (finger() ? askDrop(target(i)) : dropPages(target(i)))],
    ]) {
      const a = document.createElement("button");
      a.innerHTML = icon(path);
      a.title = name;
      a.setAttribute("aria-label", name + "（第 " + (i + 1) + " 頁）");
      a.onclick = (e) => {
        e.stopPropagation();
        fn({
          clientX: e.clientX || a.getBoundingClientRect().left,
          clientY: e.clientY || a.getBoundingClientRect().bottom,
          preventDefault() {},
        });
      };
      box.append(a);
    }
    b.append(box);
  }
  let dragged = null;
  function dragThumb(b, i) {
    const after = (e) => {
        const r = b.getBoundingClientRect();
        return rail.classList.contains("cols") ? e.clientX > r.left + r.width / 2 : e.clientY > r.top + r.height / 2;
      },
      clear = () => {
        for (const t of rail.children) t.classList.remove("to-top", "to-end");
      };
    b.draggable = !finger(); // 觸控長按會變成拖曳換頁，改從選單移動
    b.ondragstart = (e) => {
      dragged = target(i);
      e.dataTransfer.setData("text/plain", String(i));
      e.dataTransfer.effectAllowed = "move";
      b.classList.add("lift");
    };
    b.ondragend = () => {
      dragged = null;
      b.classList.remove("lift");
      clear();
    };
    b.ondragover = (e) => {
      if (!dragged && !e.dataTransfer.types.includes("Files")) return;
      e.preventDefault();
      e.stopPropagation();
      clear();
      b.classList.add(after(e) ? "to-end" : "to-top");
    };
    b.ondragleave = clear;
    b.ondrop = (e) => {
      e.preventDefault();
      e.stopPropagation();
      clear();
      const at = i + (after(e) ? 1 : 0),
        fs = [...e.dataTransfer.files];
      if (fs.length) work(() => insertFiles(fs, at), "插入頁面");
      else if (dragged) shiftPages(dragged, at);
    };
    b.onkeydown = (e) => {
      if (e.target !== b) return;
      const act = {
        Enter: () => go(i),
        " ": () => choosePage(i, e),
        Delete: () => dropPages(target(i)),
        ArrowUp: () => (e.altKey ? i && shiftPages([i], i - 1) : go(i - 1)),
        ArrowDown: () => (e.altKey ? shiftPages([i], i + 2) : go(i + 1)),
      }[e.key];
      if (!act) return;
      e.preventDefault();
      e.stopPropagation();
      act();
      rail.children[pos]?.focus();
    };
  }
  // 縮圖底圖快取；註記另外疊上，修改後立即更新
  const thumbBase = new WeakMap();
  async function thumbDraw(btn, p, token) {
    const s = await rdSize(p);
    if (token !== sideSeq || !btn.isConnected) return;
    const k = Math.min(sizeT() / s.w, (sizeT() * 1.24) / s.h),
      d = k * Math.min(3, devicePixelRatio || 1),
      owner = p.doc || doc,
      key = [p.i, p.r, p.crop, d].join("|");
    if (!thumbBase.has(owner)) thumbBase.set(owner, new Map());
    const all = thumbBase.get(owner);
    let base3 = all.get(key);
    // 底圖一定有白底；若是透明的，代表內容遺失，重畫一次
    if (base3 && !base3.getContext("2d").getImageData(1, 1, 1, 1).data[3]) base3 = null;
    if (!base3) {
      base3 = mk(s.w * d, s.h * d);
      if (busyPage && crew.length < 2) throw Object.assign(Error("wait"), { name: "RenderingCancelledException" });
      // 已經備好的頁面直接縮小，不用重畫
      const have = stock.get(stockKey(p)),
        small = have && (await createImageBitmap(have, { resizeWidth: base3.width, resizeHeight: base3.height, resizeQuality: "high" }).catch(() => null)),
        task = (thumbTask = small
          ? { eng: true, promise: Promise.resolve(base3.getContext("2d").drawImage(small, 0, 0)), cancel() {} }
          : renderTo(base3, p, s, d, 2));
      small?.close();
      try {
        await task.promise;
      } finally {
        if (thumbTask === task) thumbTask = null;
      }
      if (s.pg !== lastPg && nextPage?.p !== p) freePg(s.pg);
      // 換過大小的舊底圖不留，省記憶體
      const same3 = [p.i, p.r, p.crop].join("|") + "|";
      for (const q of all.keys()) if (q.startsWith(same3)) all.delete(q);
      all.set(key, base3);
    }
    if (token !== sideSeq || pages[+btn.dataset.page] !== p) return;
    const c = mk(base3.width, base3.height),
      g = c.getContext("2d");
    g.drawImage(base3, 0, 0);
    if (p.marks.length) {
      const o = mk(c.width, c.height);
      draw(o, p.marks, s.w, s.h, p.r, {
        dx: s.dx,
        dy: s.dy,
        fullW: s.v.width,
        fullH: s.v.height,
      });
      g.drawImage(o, 0, 0);
    }
    c.style.width = s.w * k + "px";
    c.dataset.k = (s.w * k) / sizeT();
    // 還沒畫的縮圖先留同樣大小的空位，捲動時清單不會跳
    if (!rail.dataset.shape) {
      rail.dataset.shape = 1;
      rail.style.setProperty("--pw", c.dataset.k);
      rail.style.setProperty("--pr", s.w / s.h);
    }
    btn.querySelector("canvas")?.remove();
    btn.prepend(c);
  }

  // ----- 繪圖：毛筆、粉筆、霓虹筆、星形、五邊形、編號與印章 -----
  Object.assign(settings, {
    brush: ["#162a48", [3, 5, 8, 12, 18], 8],
    chalk: ["#2b8a3e", [3, 4, 6, 8, 12], 6],
    neon: ["#e6399b", [2, 3, 4, 6, 8], 4],
    num: ["#c82d34", [8, 10, 12, 16, 20], 12],
    seal: ["#c82d34", [18, 24, 32, 42], 24],
    star: ["#e8590c", [1, 2, 3, 5, 8], 3],
    penta: ["#1955cc", [1, 2, 3, 5, 8], 3],
  });
  Object.assign(messages, {
    brush: "按住拖曳書寫，筆畫粗細會隨方向改變。",
    chalk: "按住拖曳書寫，適合黑板頁面。",
    neon: "按住拖曳書寫。",
    num: "每點一下加一個編號，會自動往下數。",
    seal: "點一下要蓋印章的位置。",
    star: "拖曳繪製。按住 Shift 可固定比例。",
    penta: "拖曳繪製。按住 Shift 可固定比例。",
  });
  const INK = ["pen", "light", "brush", "chalk", "neon"],
    SPOTS = ["num", "seal", "tick"];
  let sealText = "讚";
  const spotR = (m) =>
    m.type !== "seal" ? m.size : m.size * (m.text3.length > 2 ? 1.12 : 1);
  const pale = (c) => {
    const n = parseInt(c.slice(1), 16);
    return ((n >> 16) * 3 + ((n >> 8) & 255) * 6 + (n & 255)) / 10 > 180;
  };
  const noise = (n) => {
    n = (n << 13) ^ n;
    return (
      ((Math.imul(n, Math.imul(Math.imul(n, n), 15731) + 789221) + 1376312589) &
        0x7fffffff) /
      2147483647
    );
  };
  const dust = new WeakMap(); // 粉筆的顆粒只算一次
  function chalkPath(m) {
    if (dust.has(m.points) && dust.get(m.points).n === m.points.length)
      return dust.get(m.points).path;
    const path = new Path2D(),
      w = m.size,
      dot = Math.max(0.6, w * 0.16);
    let seed = 1;
    const dab = (x, y) => {
      for (let k = 0; k < 4; k++) {
        const a = (noise(seed++) - 0.5) * w,
          b = (noise(seed++) - 0.5) * w,
          r = dot * (0.6 + noise(seed++) * 0.7);
        if (a * a + b * b > w * w * 0.25) continue;
        path.moveTo(x + a + r, y + b);
        path.arc(x + a, y + b, r, 0, 7);
      }
    };
    dab(...m.points[0]);
    for (let i = 1; i < m.points.length; i++) {
      const [x, y] = m.points[i - 1],
        [u, v] = m.points[i],
        n = Math.max(1, Math.floor(Math.hypot(u - x, v - y) / Math.max(0.8, w * 0.3)));
      for (let j = 1; j <= n; j++) dab(x + ((u - x) * j) / n, y + ((v - y) * j) / n);
    }
    dust.set(m.points, { n: m.points.length, path });
    return path;
  }
  function drawInk(g, m) {
    const P = m.points,
      a = m.opacity ?? 1;
    if (m.type === "brush") {
      const d = m.size * 0.36;
      g.beginPath();
      for (let i = 0; i < P.length; i++) {
        const [x, y] = P[Math.max(0, i - 1)],
          [u, v] = P[i],
          e = i ? 0 : 0.8;
        g.moveTo(x - d, y + d);
        g.lineTo(x + d, y - d);
        g.lineTo(u + d + e, v - d);
        g.lineTo(u - d + e, v + d);
        g.closePath();
        // 細線補滿轉折處的縫隙
        g.moveTo(u - d, v + d);
        g.lineTo(u + d, v - d);
      }
      g.fill("nonzero");
      g.lineWidth = Math.max(0.5, m.size * 0.09);
      g.lineJoin = "round";
      g.stroke();
      return true;
    }
    if (m.type === "chalk") {
      g.globalAlpha = 0.75 * a;
      g.fill(chalkPath(m));
      return true;
    }
    if (m.type === "neon") {
      g.lineCap = g.lineJoin = "round";
      for (const [k, o, white] of [
        [3.2, 0.16],
        [2, 0.35],
        [1, 1],
        [0.4, 0.9, true],
      ]) {
        g.globalAlpha = o * a;
        g.strokeStyle = white ? "#ffffff" : m.color;
        g.lineWidth = Math.max(0.4, m.size * k);
        g.beginPath();
        g.moveTo(...P[0]);
        g.lineTo(P[0][0] + 0.01, P[0][1]);
        for (const q of P) g.lineTo(...q);
        g.stroke();
      }
      return true;
    }
    if (m.type === "star" || m.type === "penta") {
      const [x, y, w, h] = bounds(m),
        n = m.type === "star" ? 10 : 5,
        q = Array.from({ length: n }, (_, i) => {
          const t = -Math.PI / 2 + (i * 2 * Math.PI) / n,
            r = m.type === "star" && i % 2 ? 0.4 : 1;
          return [Math.cos(t) * r, Math.sin(t) * r];
        }),
        X = q.map((o) => o[0]),
        Y = q.map((o) => o[1]),
        [l, r, t, b] = [Math.min(...X), Math.max(...X), Math.min(...Y), Math.max(...Y)];
      g.lineWidth = m.size;
      g.lineJoin = "round";
      lineStyle(g, m);
      g.beginPath();
      for (const [i, k] of q)
        g.lineTo(x + ((i - l) / (r - l)) * w, y + ((k - t) / (b - t)) * h);
      g.closePath();
      if (m.fill) {
        g.save();
        g.fillStyle = m.fill;
        g.fill();
        g.restore();
      }
      g.stroke();
      return true;
    }
    if (m.type === "num") {
      const [x, y] = P[0],
        r = m.size,
        s = String(m.no),
        light = pale(m.color);
      g.beginPath();
      g.arc(x, y, r, 0, 7);
      g.fill();
      g.lineWidth = r * 0.1;
      g.strokeStyle = light ? "#5a5a5a" : "#ffffff";
      g.stroke();
      g.fillStyle = light ? "#141414" : "#ffffff";
      g.font = "700 " + r * (s.length > 1 ? 1 : 1.3) + "px system-ui, sans-serif";
      g.textAlign = "center";
      g.textBaseline = "middle";
      g.fillText(s, x, y + r * 0.06);
      return true;
    }
    if (m.type === "seal") {
      const [x, y] = P[0],
        r = spotR(m) * 0.96,
        s = m.text3;
      g.lineWidth = r * 0.09;
      if (!/[✓✗★]/.test(s)) {
        g.beginPath();
        g.arc(x, y, r - g.lineWidth / 2, 0, 7);
        g.stroke();
        g.lineWidth = r * 0.03;
        g.beginPath();
        g.arc(x, y, r * 0.83, 0, 7);
        g.stroke();
      }
      g.textAlign = "center";
      g.textBaseline = "middle";
      const size = /[✓✗★]/.test(s) ? 1.9 : [0, 1.05, 0.72, 0.5, 0.4][s.length] || 0.36;
      g.font =
        "700 " +
        r * size +
        'px "Microsoft JhengHei", "PingFang TC", "Noto Sans TC", "Noto Sans CJK TC", system-ui, sans-serif';
      g.fillText(s, x, y + r * 0.04);
      return true;
    }
    return false;
  }
  function placeSpot(m, x, y) {
    const { type, r, color, size } = m;
    add({
      type,
      r,
      color,
      size,
      points: [[x, y]],
      ...(type === "num"
        ? {
            no:
              cur().marks.reduce(
                (n, o) => (o.type === "num" ? Math.max(n, o.no) : n),
                0,
              ) + 1,
          }
        : { text3: sealText }),
    });
    say(hint());
  }
  const PENS = [
      ["pen", "畫筆", paths.pen],
      ["light", "螢光筆", paths.light],
      ["brush", "毛筆", "M4 20q1-6 6-6l3 3q0 5-9 3ZM11 14l8-11 2 2-8 11"],
      ["chalk", "粉筆", "M4 20l2-5L16 5l3 3L9 18ZM3 22h3m3 0h2m4 0h1m3 0h2"],
      ["neon", "霓虹筆", "M3 15q4-12 7-4t5 1 6-6M3 20q4-6 8-3t10-6"],
      ["fade", "消失筆", paths.fade],
    ],
    SEALS = ["讚", "優", "很棒", "甲上", "再加油", "訂正", "已閱", "✓", "✗", "★"].map(
      (s) => [
        "",
        s,
        "M12 3a9 9 0 1 0 .1 0M8 12h8M12 8v8",
        () => {
          sealText = s;
          tool("seal");
        },
      ],
    );
  for (const [k, , p] of PENS) paths[k] = p;
  Object.assign(paths, {
    num: "M12 3a9 9 0 1 0 .1 0M10 9l2-1v8",
    sealBtn: "M3 18h18v3H3ZM5 15q0-4 5-4L8 5q4-5 8 0l-2 6q5 0 5 4Z",
    shapeBtn2: paths.shapeBtn,
    penBtn: paths.pen,
    wipeInk: "M4 15 14 5l6 6-9 9H7ZM3 21h18M15 14l5 5m0-5-5 5",
    gridBtn: "M3 3h18v18H3ZM3 9h18M3 15h18M9 3v18M15 3v18",
    black2: "M2 3h20v15H2ZM7 21l3-3m7 3-3-3M6 8q4 6 6 1t6 2",
    white2: paths.white,
    boardBtn: paths.white,
    rulerBtn: paths.geometry,
    grab: "M3 8V4h4M17 4h4v4M21 16v4h-4M7 20H3v-4M8 9h8v6H8Z",
    project2: paths.project,
    readMode: "M2 5h7l3 2 3-2h7v15h-7l-3 2-3-2H2ZM12 7v15",
    tile3: "M3 3h8v8H3ZM13 3h8v8h-8ZM3 13h8v8H3ZM13 13h8v8h-8Z",
  });
  Object.assign(paths, {
    attach3: "M20 11l-8 8a5 5 0 0 1-7-7l8-8a3.300 3.300 0 0 1 5 5l-8 8a1.600 1.600 0 0 1-2.500-2.500l7-7",
    under: "M7 4v7a5 5 0 0 0 10 0V4M5 20h14",
    strike: "M16 7q-1-3-4-3-4 0-4 3.500 0 2 4 3.500M4 12h16M8 16q1 4 4.500 4 4 0 4-4",
    theme9: "M20 14A8.500 8.500 0 1 1 10 4a7 7 0 0 0 10 10Z",
    tickBtn: "M3 5h13v14H3ZM6 11l4 4L21 4",
    phraseBtn: "M4 4h16v12H9l-5 4ZM8 8h8M8 12h5",
    link: "M10 14a4 4 0 0 0 6 0l4-4a4 4 0 0 0-6-6l-1 1M14 10a4 4 0 0 0-6 0l-4 4a4 4 0 0 0 6 6l1-1",
    notes3: "M4 4h16v16H4ZM8 9h8M8 13h8M8 17h5",
    swap3: "M4 7h13l-3-3M20 17H7l3 3M9 12h6",
    whiten3: "M5 3h14v18H5ZM12 8v0M9 12a3 3 0 1 0 6 0 3 3 0 1 0-6 0M12 6v1.500M12 16.500V18M6.500 12H8M16 12h1.500",
    quarter3: "M4 3h16v18H4ZM12 3v18M4 12h16",
    join4: "M4 3h7v8H4ZM13 3h7v8h-7ZM4 13h7v8H4ZM13 13h7v8h-7Z",
  });
  const RULE = [
      ["ruler", "直尺", "M2 16 16 2l6 6L8 22ZM7 11l3 3m1-7 3 3"],
      ["set45", "三角板 45°", "M4 4v16h16ZM8 14v2h2Z"],
      ["set30", "三角板 30°", "M3 6v13h19ZM7 14v2h4Z"],
      ["protractor", "量角器", "M2 18a10 10 0 0 1 20 0ZM12 18l5-7"],
      ["circle", "圓規畫圓", "M12 3a9 9 0 1 0 .1 0M12 12h9"],
    ].map(([k, n, p]) => [
      "",
      n,
      p,
      () => {
        E("geometry").click();
        E("geomType").value = k;
      },
    ]),
    PAPER = [
      ["cm", "方格 1 公分", "M3 3h18v18H3ZM12 3v18M3 12h18"],
      ["half", "方格 0.5 公分", "M3 3h18v18H3ZM8 3v18M13 3v18M18 3v18M3 8h18M3 13h18M3 18h18"],
      ["line", "橫線", "M3 6h18M3 11h18M3 16h18M3 21h18"],
      ["dot", "點陣", "M6 6h.1M12 6h.1M18 6h.1M6 12h.1M12 12h.1M18 12h.1M6 18h.1M12 18h.1M18 18h.1"],
      ["axis", "座標平面", "M12 2v20M2 12h20M9 5l3-3 3 3M19 9l3 3-3 3"],
    ].map(([k, n, p]) => ["", n, p, () => layPaper(k)]);
  function layPaper(kind) {
    const p = cur(),
      k = 2.5,
      cm = 72 / 2.54,
      c = mk(p.w * k, p.h * k),
      g = c.getContext("2d"),
      cx = Math.round(p.w / 2 / cm) * cm,
      cy = Math.round(p.h / 2 / cm) * cm;
    g.scale(k, k);
    g.strokeStyle = g.fillStyle = "#7fa8bd";
    g.lineWidth = 0.4;
    const step = { half: cm / 2, dot: cm / 2, line: cm * 0.9 }[kind] || cm;
    if (kind === "dot")
      for (let y = step; y < p.h; y += step)
        for (let x = step; x < p.w; x += step) {
          g.beginPath();
          g.arc(x, y, 0.8, 0, 7);
          g.fill();
        }
    else {
      g.beginPath();
      for (let y = step; y < p.h; y += step) {
        g.moveTo(0, y);
        g.lineTo(p.w, y);
      }
      if (kind !== "line")
        for (let x = step; x < p.w; x += step) {
          g.moveTo(x, 0);
          g.lineTo(x, p.h);
        }
      g.stroke();
    }
    if (kind === "axis") {
      g.strokeStyle = g.fillStyle = "#12394a";
      g.lineWidth = 1.2;
      g.beginPath();
      g.moveTo(0, cy);
      g.lineTo(p.w - 6, cy);
      g.moveTo(cx, p.h);
      g.lineTo(cx, 6);
      g.stroke();
      g.beginPath();
      g.moveTo(p.w - 1, cy);
      g.lineTo(p.w - 9, cy - 4);
      g.lineTo(p.w - 9, cy + 4);
      g.moveTo(cx, 1);
      g.lineTo(cx - 4, 9);
      g.lineTo(cx + 4, 9);
      g.fill();
      g.font = "8px system-ui, sans-serif";
      g.textAlign = "center";
      g.textBaseline = "top";
      for (let i = -40; i <= 40; i++) {
        const x = cx + i * cm,
          y = cy - i * cm;
        if (i && x > 8 && x < p.w - 14) g.fillText(i, x, cy + 3);
        if (i && y > 14 && y < p.h - 8) g.fillText(i, cx - 8, y - 4);
      }
      g.fillText("0", cx - 6, cy + 3);
    }
    const m = {
      type: "image",
      im: c,
      width: p.w,
      height: p.h,
      x: p.dx,
      y: p.dy,
      r: p.r,
      locked: true,
    };
    clearSelection();
    change({ ...p, marks: [m, ...p.marks] });
    paint();
    controls();
    say("已加上底紋並鎖定。要移除可按上一步，或從「物件」清單刪除。");
  }
  on("wipeInk", () => {
    const p = cur(),
      marks = p.marks.filter((m) => m.locked || !INK.includes(m.type));
    if (marks.length === p.marks.length) return say("這頁沒有手繪筆跡。");
    change({ ...p, marks });
    clearSelection();
    paint();
    controls();
    say("已清除這頁的手繪筆跡，文字和圖形都保留。可按上一步復原。");
  });
  async function colorPage(w, h, rgb, im) {
    const out = await PDF.create(),
      pg = out.addPage([w, h]);
    if (rgb)
      pg.drawRectangle({ x: 0, y: 0, width: w, height: h, color: PDFLib.rgb(...rgb) });
    if (im) pg.drawImage(await out.embedPng(im), { x: 0, y: 0, width: w, height: h });
    return new File([await out.save()], "page.pdf", { type: "application/pdf" });
  }
  on("white2", () => E("white").click());
  on("black2", () =>
    work(async () => {
      await append([await colorPage(960, 540, [0.11, 0.19, 0.15])], pos + 1);
      settings.chalk[0] = "#ffffff";
      tool("chalk");
    }),
  );
  on("project2", () => E("project").click());
  // 擷取其他視窗的畫面，放到頁面上繼續畫
  on("grab", async () => {
    if (!navigator.mediaDevices?.getDisplayMedia)
      return say("這台裝置的瀏覽器不能擷取螢幕，請改用截圖後按 Ctrl + V 貼上。");
    let stream;
    try {
      stream = await navigator.mediaDevices.getDisplayMedia({
        video: { frameRate: 5 },
        audio: false,
      });
      const v = document.createElement("video");
      v.muted = true;
      v.srcObject = stream;
      await v.play();
      await new Promise((r) => setTimeout(r, 350));
      const c = mk(v.videoWidth, v.videoHeight);
      c.getContext("2d").drawImage(v, 0, 0);
      let where = "page";
      popup(
        "擷取的畫面",
        "<img id=grabPic alt=擷取的畫面 style='width:100%;border-radius:8px'><div id=grabTo class=seg3><button data-v=page aria-pressed=true>新增一頁來畫</button><button data-v=here aria-pressed=false>放到本頁</button></div>",
        async () => {
          if (where === "here") return putImage(c);
          const png = await (await new Promise((r) => c.toBlob(r))).arrayBuffer(),
            k = 960 / Math.max(c.width, c.height);
          await append([await colorPage(c.width * k, c.height * k, null, png)], pos + 1);
          tool("pen");
        },
        "加入",
      );
      E("grabPic").src = c.toDataURL("image/jpeg", 0.85);
      segment("grabTo", (x) => (where = x));
    } catch (e) {
      if (e.name !== "NotAllowedError") console.warn(e);
      say("沒有擷取畫面。要再試一次，請選擇一個視窗或分頁。");
    } finally {
      stream?.getTracks().forEach((t) => t.stop());
    }
  });
  flyout("shapeBtn2", SHAPES);
  flyout("sealBtn", SEALS);
  flyout("rulerBtn", RULE);
  flyout("gridBtn", PAPER);
  flyout(
    "boardBtn",
    [
      ["white2", "白板"],
      ["black2", "黑板"],
      ["grab", "擷取螢幕"],
      ["project2", "投影來畫"],
    ].map(([id, name]) => ["", name, paths[id], () => E(id).click()]),
  );

  // ===== 2.2：塗黑個資、密碼、套印、掃描、比對、朗讀、注音、QR、裝訂邊、目錄 =====
  // 視窗裡的耗時工作：顯示進度，可取消，錯誤寫在視窗下方
  async function busyIn(title, fn) {
    const end = begin(title);
    E("warn3").textContent = "";
    try {
      return await fn();
    } catch (e) {
      if (e !== STOP) console.error(e);
      E("warn3").textContent = e === STOP ? "已取消。" : e.message;
    } finally {
      end();
    }
  }
  // 把目前文件的頁面嵌入另一份 PDF。文字與線條維持清晰，有互動元件的頁面才改用圖片
  // 除了網址連結以外，還有表單欄位或其他 PDF 註解
  const hasNotes = (p) => {
    const a = p.node.Annots();
    for (let i = 0; i < (a?.size() || 0); i++) {
      const kind = a.lookup(i)?.get?.(PDFLib.PDFName.of("Subtype"))?.toString();
      if (kind !== "/Link" && kind !== "/Popup") return true;
    }
    return false;
  };
  async function placer(out, list, from = pages) {
    const { degrees } = PDFLib,
      mm3 = 72 / 25.4,
      src = await PDF.load(await make(list.map((i) => from[i]))),
      plain = src
        .getPages()
        .filter((p) => !hasNotes(p) && p.node.Contents()),
      made = plain.length
        ? await out.embedPages(
            plain,
            plain.map((p) => {
              const b = p.getCropBox();
              return { left: b.x, bottom: b.y, right: b.x + b.width, top: b.y + b.height };
            }),
          )
        : [],
      items = new Map();
    for (const [n, i] of list.entries()) {
      const p = src.getPage(n),
        turn = ((p.getRotation().angle % 360) + 360) % 360,
        box = p.getCropBox(),
        side = turn % 180 !== 0,
        size = [
          (side ? box.height : box.width) / mm3,
          (side ? box.width : box.height) / mm3,
        ],
        item = made[plain.indexOf(p)];
      let flat = null;
      if (!item && p.node.Contents()) {
        await step(n, list.length, "處理第 " + (i + 1) + " 頁");
        const one = await PDF.create();
        one.addPage((await one.copyPages(src, [n]))[0]);
        const c = await tilePicture(
          null,
          Math.min(5000, (Math.max(...size) / 25.4) * 250),
          new File([await one.save()], "t.pdf", { type: "application/pdf" }),
        );
        flat = await out.embedJpg(c.toDataURL("image/jpeg", 0.93));
        c.width = 0;
      }
      // x、y 為左下角，單位皆為 pt
      items.set(i, {
        size,
        draw(pg, x, y, w, h) {
          if (flat) pg.drawImage(flat, { x, y, width: w, height: h });
          else if (item)
            pg.drawPage(item, {
              x: x + ([180, 270].includes(turn) ? w : 0),
              y: y + ([90, 180].includes(turn) ? h : 0),
              xScale: (side ? h : w) / box.width,
              yScale: (side ? w : h) / box.height,
              rotate: degrees(-turn),
            });
        },
      });
    }
    return items;
  }

  // ----- 取得頁面上每個字的位置（畫面方向，pt） -----
  // 回傳許多行，每行 { text, cells:[{c, box}], h }；text 不含空白，兩欄之間以 \u0001 隔開
  async function charLines(p, ocr) {
    const lib = await import("./pdf.min.mjs"),
      pg = await (p.doc || doc).getPage(p.i),
      got = await until(PdfWord.read(lib, pg, p.r)),
      out = [],
      line = (cells, h, loose) =>
        cells.length && out.push({ text: cells.map((x) => x.c).join(""), cells, h, loose });
    let atoms = [...got.atoms, ...got.hidden];
    const cellsOf = (a) => {
      const list = [];
      if (a.dir === "x") return [];
      let from = a.dir === "h" ? a.x : a.top;
      for (let i = 0; i < a.text.length; i++) {
        const to = a.ends[i] ?? from;
        if (a.text[i].trim())
          list.push({
            c: a.text[i].normalize("NFKC"),
            box:
              a.dir === "h"
                ? [Math.min(from, to), a.y - a.size * 0.95, Math.max(from, to), a.y + a.size * 0.25]
                : [a.cx - a.size * 0.6, Math.min(from, to), a.cx + a.size * 0.6, Math.max(from, to)],
          });
        from = to;
      }
      return list;
    };
    if (!atoms.length && ocr) {
      // 掃描頁：用辨識結果推算每個字的位置
      const s = await rdSize(p),
        c = await tilePicture({ ...p, stock: null }, 2300),
        k = s.w / c.width,
        r = await until(PdfOcr.read(c));
      c.width = 0;
      for (const l of r.lines) {
        const [x, y, u, v] = l.box.map((n) => n * k),
          tall = v - y > (u - x) * 1.3 && l.text.length > 1,
          cells = [...l.text],
          w = cells.map((t) => (/[!-~]/.test(t) ? 0.55 : 1)),
          sum = w.reduce((a, b) => a + b, 0) || 1,
          back = r.turn === 270 || r.turn === 180;
        let at = 0;
        line(
          cells
            .map((t, i) => {
              let a = at / sum,
                b = (at += w[i]) / sum;
              if (back) [a, b] = [1 - b, 1 - a];
              return {
                c: t.normalize("NFKC"),
                box: tall
                  ? [x + s.dx, y + (v - y) * a + s.dy, u + s.dx, y + (v - y) * b + s.dy]
                  : [x + (u - x) * a + s.dx, y + s.dy, x + (u - x) * b + s.dx, v + s.dy],
              };
            })
            .filter((t) => t.c.trim()),
          tall ? u - x : v - y,
        );
      }
      out.scan = true;
      return out;
    }
    const rows = [];
    for (const a of atoms.filter((a) => a.dir === "h").sort((a, b) => a.y - b.y || a.x - b.x)) {
      const q = rows.findLast((q) => Math.abs(q.y - a.y) < Math.min(q.size, a.size) * 0.4);
      q ? q.list.push(a) : rows.push({ y: a.y, size: a.size, list: [a] });
    }
    const join = (list, start, end, size) => {
      const cells = [];
      let last = null;
      for (const a of list) {
        if (last && start(a) - end(last) > size * 2.2) cells.push({ c: "\u0001", box: null });
        cells.push(...cellsOf(a));
        last = a;
      }
      return cells;
    };
    for (const q of rows)
      line(
        join(q.list.sort((a, b) => a.x - b.x), (a) => a.x, (a) => a.u, q.size),
        q.size,
      );
    // 直排：真正的直排字型，以及一字一字往下排的文字
    const cols = [];
    for (const a of atoms.filter((a) => a.dir === "v" || (a.dir === "h" && [...a.text].length === 1))) {
      const cx = a.cx ?? (a.x + a.u) / 2,
        q = cols.find((q) => Math.abs(q.cx - cx) < a.size * 0.35);
      q ? q.list.push(a) : cols.push({ cx, size: a.size, list: [a] });
    }
    const top = (a) => a.top ?? a.y - a.size * 0.88,
      low = (a) => a.end ?? a.y + a.size * 0.12;
    for (const q of cols.sort((a, b) => b.cx - a.cx))
      if (q.list.some((a) => a.dir === "v") || q.list.length > 1)
        line(join(q.list.sort((a, b) => top(a) - top(b)), top, low, q.size), q.size, !q.list.some((a) => a.dir === "v"));
    return out;
  }
  // 表格裡接在「姓名」後面的不是名字，而是下一欄的標題
  const TITLES = "日期|班級|年級|座號|性別|學號|學生|電話|手機|生日|出生|身分|家長|導師|老師|地址|住址|職稱|單位|簽名|簽章|年|月|日|班|號";
  const PRIVATE = {
    name: [
      "「姓名」後面的名字",
      new RegExp("(?<=姓名[:_]*\\u0001?)(?!" + TITLES + ")(?:[一-鿿]{2,4}?(?=" + TITLES + "|[^一-鿿]|$)|[一-鿿]{3})", "g"),
    ],
    addr: ["地址", /(?:[一-鿿]{2}[縣市])?[一-鿿]{1,3}[鄉鎮市區][一-鿿\d-]{2,24}?\d+(?:[之-]\d+)?號(?:[\d一二三四五六七八九十]+樓)?(?:之\d+)?/g],
    id: ["身分證字號", /(?<![A-Z])[A-Z][1289ABCD]\d{8}(?!\d)/gi],
    phone: ["電話、手機", /(?<!\d)(?:\+?886-?9\d{2}|09\d{2})-?\d{3}-?\d{3}(?!\d)|(?<!\d)\(?0[2-8]\d?\)?-?\d{3,4}-?\d{4}(?!\d)/g],
    mail: ["電子郵件", /[\w.+-]+@[\w-]+(?:\.[\w-]+)+/g],
    birth: ["日期（生日）", /(?<!\d)(?:民國)?(?:19|20)?\d{2,3}[年./-]\d{1,2}[月./-]\d{1,2}日?(?!\d)/g],
  };
  // 在各行中找詞與格式，回傳要塗黑的範圍
  function findPrivate(lines, terms, kinds) {
    const out = [],
      take = (cells, why) => {
        // 同一行相連的字合成一塊
        let q = null;
        for (const { box } of cells) {
          if (!box) continue;
          const [x, y, u, v] = box,
            h = Math.min(v - y, u - x + 99);
          if (
            q &&
            ((Math.abs(q.y - y) < h * 0.3 && x - q.u < h && x > q.x - 1) ||
              (Math.abs(q.x - x) < h * 0.3 && y - q.v < h && y > q.y - 1))
          ) {
            q.x = Math.min(q.x, x);
            q.y = Math.min(q.y, y);
            q.u = Math.max(q.u, u);
            q.v = Math.max(q.v, v);
          } else out.push((q = { x, y, u, v, why }));
        }
      },
      all = lines.flatMap((l) => l.cells),
      text = all.map((x) => x.c).join("").toLowerCase();
    // 每格可能不只一個字元，記下字元對應的格子
    const index = (cells) => cells.flatMap((x, i) => [...x.c].flatMap((c) => Array(c.length).fill(i))),
      at = index(all);
    for (const t of terms) {
      const key = t.normalize("NFKC").replace(/\s+/g, "").toLowerCase();
      if (!key) continue;
      for (let k = text.indexOf(key); k >= 0; k = text.indexOf(key, k + 1))
        take(all.slice(at[k], at[k + key.length - 1] + 1), t);
    }
    for (const l of lines) {
      const where = index(l.cells);
      for (const kind of kinds)
        for (const m of l.text.matchAll(PRIVATE[kind][1]))
          take(l.cells.slice(where[m.index], where[m.index + m[0].length - 1] + 1), PRIVATE[kind][0]);
    }
    return out;
  }
  const covers = (b, q, pad = 0.5) =>
    b[0] < q.u - pad && b[2] > q.x + pad && b[1] < q.v - pad && b[3] > q.y + pad;
  // 相同或重疊的範圍合併
  function mergeBoxes(list) {
    const out = [];
    for (const b of list) {
      const q = out.find(
        (q) => q.x - 1 <= b.x && q.y - 1 <= b.y && q.u + 1 >= b.u && q.v + 1 >= b.v,
      );
      if (!q) out.push(b);
    }
    return out;
  }
  let lastTerms = "";
  on("redact", async () => {
    if (!doc || !cur().view) return;
    const boxes = pages.map((p) =>
        p.marks
          .filter((m) => m.type === "black" && !m.hidden)
          .map((m) => {
            const [x, y, w, h] = boxOf(m, p);
            return { x, y, u: x + w, v: y + h, why: "已框選" };
          }),
      ),
      cache = new Map();
    let view = pos,
      token = 0,
      size = null;
    popup(
      "永久塗黑個資",
      '<div class="withSide two3"><div id=redSet><label>要塗黑的字（一行一個，例如姓名、學校、地址）<textarea id=redWords rows=4 placeholder="王小明&#10;某某國小"></textarea></label><div class=opts3>' +
        Object.entries(PRIVATE)
          .map(([k, [n]]) => '<label class=chk3><input type=checkbox data-kind=' + k + (k === "birth" ? "" : " checked") + "> " + n + "</label>")
          .join("") +
        '</div><button id=redFind class=primary>全部頁面一起找</button><p id=redSum role=status></p><label class=chk3><input id=redKeep type=checkbox checked> 塗黑頁的其他文字仍可搜尋</label><label>完成後<select id=redOut><option value=save>下載新的 PDF</option><option value=tab>在新分頁開啟</option></select></label></div><div><div id=redNav class=nav3><button id=redPrev aria-label=上一頁>‹</button><span id=redNo role=status></span><button id=redNext aria-label=下一頁>›</button></div><div id=redWrap><div id=redPage></div><canvas id=redInk></canvas></div><small>拖曳可加上黑框，點一下黑框可取消。輸出前請逐頁看過，圖片裡的字和手寫字可能找不到。</small></div></div>',
      () => redactMake(boxes, E("redOut").value === "tab", E("redKeep").checked, [
        ...words(),
      ]),
      "永久塗黑",
    );
    E("redWords").value = lastTerms;
    const words = () =>
        E("redWords").value.split(/\n/).map((t) => t.trim()).filter(Boolean),
      set = E("redSet"),
      pad = E("redInk"),
      sum = () => {
        const n = boxes.reduce((s, b) => s + b.length, 0),
          on3 = boxes.flatMap((b, i) => (b.length ? [i + 1] : []));
        E("redSum").textContent = n
          ? "共 " + n + " 處，在第 " + on3.slice(0, 20).join("、") + (on3.length > 20 ? "…" : "") + " 頁。"
          : "還沒有要塗黑的地方。";
        E("accept3").disabled = !n;
      },
      paint3 = (extra3) => {
        const g = pad.getContext("2d"),
          k = pad.width / size.w;
        g.clearRect(0, 0, pad.width, pad.height);
        for (const b of [...boxes[view], ...(extra3 ? [extra3] : [])]) {
          g.fillStyle = "#000000b8";
          g.strokeStyle = "#e4572e";
          g.lineWidth = 2;
          const a = [(b.x - size.dx) * k, (b.y - size.dy) * k, (b.u - b.x) * k, (b.v - b.y) * k];
          g.fillRect(...a);
          g.strokeRect(...a);
        }
      };
    async function draw3() {
      const t = ++token,
        p = pages[view],
        s = await rdSize(p);
      if (t !== token || !set.isConnected) return;
      size = s;
      const room = E("redWrap").parentNode.clientWidth - 4,
        k = Math.min(room / s.w, Math.max(320, innerHeight * 0.7) / s.h),
        wrap = E("redWrap");
      wrap.style.width = s.w * k + "px";
      wrap.style.height = s.h * k + "px";
      pad.width = Math.round(s.w * k * 1.5);
      pad.height = Math.round(s.h * k * 1.5);
      E("redNo").textContent =
        "第 " + (view + 1) + " / " + pages.length + " 頁" + (boxes[view].length ? "，" + boxes[view].length + " 處" : "");
      E("redPrev").disabled = !view;
      E("redNext").disabled = view === pages.length - 1;
      paint3();
      const box = document.createElement("div");
      await rdDraw(box, p, s, k, rd.token);
      if (t === token && set.isConnected) E("redPage").replaceChildren(...box.childNodes);
    }
    const move = (d) => {
      view = limit(view + d, 0, pages.length - 1);
      draw3().catch(() => {});
    };
    E("redPrev").onclick = () => move(-1);
    E("redNext").onclick = () => move(1);
    E("redFind").onclick = () =>
      busyIn("尋找個資", async () => {
        const terms = words(),
          kinds = [...set.querySelectorAll("[data-kind]:checked")].map((e) => e.dataset.kind);
        if (!terms.length && !kinds.length) throw Error("請先輸入要塗黑的字，或勾選一種資料。");
        lastTerms = E("redWords").value;
        let scans = 0;
        try {
          for (const [i, p] of pages.entries()) {
            await step(i, pages.length, "尋找第 " + (i + 1) + " / " + pages.length + " 頁");
            if (!cache.has(p)) cache.set(p, await charLines(p, true));
            const lines = cache.get(p);
            if (lines.scan) scans++;
            const found = findPrivate(lines, terms, kinds);
            for (const m of p.marks)
              if (
                m.text &&
                !m.hidden &&
                (terms.some((t) => m.text.replace(/\s/g, "").includes(t.replace(/\s/g, ""))) ||
                  kinds.some((k) => m.text.match(PRIVATE[k][1])))
              ) {
                const [x, y, w, h] = boxOf(m, p);
                found.push({ x, y, u: x + w, v: y + h, why: "註記" });
              }
            // 掃描檔的字距是推算的，兩端多蓋一點
            const more = (b) => {
              if (!lines.scan) return [1, 0.5];
              const w = b.u - b.x,
                h = b.v - b.y;
              return w > h ? [h * 0.8, 1] : [1, w * 0.8];
            };
            boxes[i] = mergeBoxes([
              ...boxes[i],
              ...found.map((b) => {
                const [dx, dy] = more(b);
                return { ...b, x: b.x - dx, y: b.y - dy, u: b.u + dx, v: b.v + dy };
              }),
            ]);
          }
        } finally {
          PdfOcr.close();
        }
        const first = boxes.findIndex((b) => b.length);
        if (first >= 0 && !boxes[view].length) view = first;
        sum();
        if (scans)
          E("redSum").textContent += "有 " + scans + " 頁是掃描檔，位置由 OCR 推算，請特別核對。";
        await draw3();
      });
    let from = null;
    const spot = (e) => {
      const r = pad.getBoundingClientRect();
      return [
        limit(((e.clientX - r.left) / r.width) * size.w, 0, size.w) + size.dx,
        limit(((e.clientY - r.top) / r.height) * size.h, 0, size.h) + size.dy,
      ];
    };
    const area = (a, b) => ({
      x: Math.min(a[0], b[0]),
      y: Math.min(a[1], b[1]),
      u: Math.max(a[0], b[0]),
      v: Math.max(a[1], b[1]),
      why: "手動",
    });
    pad.onpointerdown = (e) => {
      if (!size) return;
      pad.setPointerCapture(e.pointerId);
      from = spot(e);
    };
    pad.onpointermove = (e) => from && paint3(area(from, spot(e)));
    pad.onpointercancel = () => (from = null);
    pad.onpointerup = (e) => {
      if (!from) return;
      const to = spot(e),
        b = area(from, to);
      from = null;
      if (b.u - b.x < 4 && b.v - b.y < 4) {
        const k = boxes[view].findLastIndex(
          (q) => q.x <= to[0] && q.u >= to[0] && q.y <= to[1] && q.v >= to[1],
        );
        if (k >= 0) boxes[view].splice(k, 1);
      } else boxes[view].push(b);
      sum();
      draw3().catch(() => {});
    };
    sum();
    draw3().catch(() => {});
  });
  // 看不見但可搜尋的文字。cells 為 charLines 的格子
  function ghostText(out, page, fontRef, runs, H, dx, dy) {
    page.node.setFontDictionary(PDFLib.PDFName.of("OCR"), fontRef);
    let ops = "";
    for (const cells of runs) {
      const t = cells.map((c) => c.c).join("").replace(/[\uD800-\uDFFF\u0001]/g, "");
      if (!t) continue;
      const x = cells[0].box[0] - dx,
        w = cells.at(-1).box[2] - dx - x,
        y0 = cells[0].box[1] - dy,
        h = Math.max(1, cells[0].box[3] - cells[0].box[1]);
      if (w <= 0) continue;
      ops +=
        "BT /OCR " + h.toFixed(2) + " Tf 3 Tr " + ((100 * w) / t.length / h).toFixed(2) + " Tz 1 0 0 1 " +
        x.toFixed(2) + " " + (H - y0 - h * 0.85).toFixed(2) + " Tm <" +
        t.split("").map((c) => c.charCodeAt(0).toString(16).padStart(4, "0")).join("") + "> Tj ET\n";
    }
    if (ops) page.node.addContentStream(out.context.register(out.context.flateStream(ops)));
  }
  async function redactMake(boxes, tab, keepText, terms) {
    const { PDFName, PDFDict, PDFArray } = PDFLib,
      N = (s) => PDFName.of(s),
      hit = boxes.map((b) => b.length > 0),
      out = await PDF.create(),
      rest3 = pages.map((_, i) => i).filter((i) => !hit[i]);
    // 沒塗黑的頁面照原樣複製，但拿掉可能帶出其他頁內容的連結與附加資料
    let copies = [];
    if (rest3.length) {
      const src = await PDF.load(await make(rest3.map((i) => pages[i])));
      for (const p of src.getPages()) {
        for (const k of ["Thumb", "PieceInfo", "Metadata", "B", "StructParents", "AA"]) p.node.delete(N(k));
        const list = p.node.Annots();
        if (!list) continue;
        for (let i = list.size() - 1; i >= 0; i--) {
          const a = list.lookup(i, PDFDict),
            act = a.lookupMaybe(N("A"), PDFDict),
            kind = act?.get(N("S"))?.toString(),
            said = [N("Contents"), N("T"), N("V"), N("TU")]
              .map((k) => a.lookup(k))
              .map((v) => (v?.decodeText ? v.decodeText() : ""))
              .join(" ");
          if (
            a.has(N("Dest")) ||
            (act && kind !== "/URI") ||
            a.get(N("Subtype"))?.toString() === "/Widget" ||
            terms.some((t) => said.includes(t))
          )
            list.remove(i);
          else for (const k of ["P", "Parent", "Popup", "IRT", "StructParent"]) a.delete(N(k));
        }
      }
      copies = await out.copyPages(src, src.getPageIndices());
    }
    const fontRef = keepText ? invisibleFont(out) : null,
      gone = [];
    let at = 0;
    for (const [i, p] of pages.entries()) {
      await step(i, pages.length, "處理第 " + (i + 1) + " / " + pages.length + " 頁");
      if (!hit[i]) {
        out.addPage(copies[at++]);
        continue;
      }
      const bare = { ...p, stock: null },
        s = await rdSize(p),
        c = await tilePicture(bare, Math.min(4600, Math.max(s.w, s.h) * 3)),
        g = c.getContext("2d"),
        k = c.width / s.w;
      g.fillStyle = "#000000";
      for (const b of boxes[i])
        g.fillRect((b.x - s.dx) * k, (b.y - s.dy) * k, (b.u - b.x) * k, (b.v - b.y) * k);
      const paper = orientedSize(p)?.map((v) => v / mm) || [s.w, s.h],
        f = Math.min(paper[0] / s.w, paper[1] / s.h),
        page = out.addPage(paper),
        plain = !p.stock;
      page.drawImage(await out.embedJpg(c.toDataURL("image/jpeg", 0.92)), {
        x: (paper[0] - s.w * f) / 2,
        y: (paper[1] - s.h * f) / 2,
        width: s.w * f,
        height: s.h * f,
      });
      c.width = 0;
      const runs = [];
      for (const l of await charLines(p, false)) {
        if (l.loose) continue; // 逐字往下排的文字已算在橫列裡
        let run = [];
        for (const q of l.cells) {
          const covered = q.box && boxes[i].some((b) => covers(q.box, b, 0));
          if (covered) gone.push(q.c);
          if (!q.box || covered) {
            if (run.length) runs.push(run);
            run = [];
          } else run.push(q);
        }
        if (run.length && l.cells[0].box) runs.push(run);
        if (gone.at(-1) !== "\n") gone.push("\n");
      }
      if (keepText && plain)
        ghostText(out, page, fontRef, runs.filter((r) => r[0].box[3] - r[0].box[1] > 1), s.h, s.dx, s.dy);
    }
    // 書籤中含有塗黑字詞的一併遮掉
    const secrets = [
      ...new Set([...terms, ...gone.join("").split("\n")].map((t) => t.replace(/\s/g, "")).filter((t) => t.length > 1)),
    ];
    writeToc(
      out,
      pages,
      toc.map((b) =>
        secrets.some((t) => b.t.replace(/\s/g, "").includes(t)) ? { ...b, t: "■■■" } : b,
      ),
    );
    await step(1, 1, "重新檢查…");
    const bytes = await out.save(),
      again = await PDF.load(bytes);
    // 檔案裡不應留下沒有放進文件的頁面物件
    let leaf = 0;
    for (const [, o] of again.context.enumerateIndirectObjects())
      if (o instanceof PDFDict && o.get(N("Type"))?.toString() === "/Page") leaf++;
    if (leaf !== pages.length)
      throw Error("無法確認原始頁面已移除，沒有產生檔案。請改用「點陣化另存」。");
    const d = await pdfDoc(new File([bytes], "t.pdf", { type: "application/pdf" }));
    try {
      for (let n = 1; n <= d.numPages; n++) {
        const t = (await (await d.getPage(n)).getTextContent()).items
          .map((x) => x.str)
          .join("")
          .replace(/\s/g, "");
        const left = hit[n - 1] ? terms.find((x) => t.includes(x.replace(/\s/g, ""))) : null;
        if (left)
          throw Error("第 " + n + " 頁還有沒塗到的「" + left + "」，請按「全部頁面一起找」再輸出。");
      }
    } finally {
      d.destroy();
    }
    const name = base() + "_塗黑.pdf";
    if (tab) await open(new File([bytes], name, { type: "application/pdf" }));
    else download(bytes, name);
    say("已塗黑並移除原始文字，請打開新檔確認。目前這份文件沒有變更。");
  }

  // ----- 密碼 -----
  let vault = null,
    vaultId = 0;
  function qpdf(bytes, args) {
    vault ??= new Worker("qpdf/worker.js");
    const id = ++vaultId;
    return new Promise((ok, no) => {
      const done = (fn) => (e) => {
        if (e.data && e.data.id !== id) return;
        vault?.terminate();
        vault = null;
        fn(e);
      };
      vault.onmessage = done((e) => ok(e.data));
      vault.onerror = done(() => no(Error("無法載入密碼工具，請確認網路後再試一次。")));
      vault.postMessage({ id, bytes, args });
    });
  }
  async function unlockFile(f, password) {
    const bytes = new Uint8Array(await solid(f).arrayBuffer()),
      info = await until(qpdf(bytes.slice(), ["--show-encryption", "--password=" + password, "/in.pdf"]));
    if (/invalid password/i.test(info.log)) throw Error("密碼不正確，請再試一次。");
    if (
      !/supplied password is owner password/i.test(info.log) &&
      /modify (?:document assembly|other|anything): not allowed/i.test(info.log)
    )
      throw Error("這份檔案限制修改，請輸入「權限密碼」。只有開啟密碼時，請向提供檔案的人索取可編輯的版本。");
    const r = await until(qpdf(bytes, ["--decrypt", "--password=" + password, "/in.pdf", "/out.pdf"]));
    if (!r.out || r.code === 2) throw Error("無法解開這份檔案。");
    return new File([r.out], f.name, { type: "application/pdf" });
  }
  function askPassword(f, then) {
    popup(
      "這份檔案有密碼",
      "<p id=pwName></p><label>密碼<input id=pwIn type=password autocomplete=off></label><small>密碼只在這台裝置使用，不會上傳或保存。解開後另存的檔案不再有密碼，需要時請用「加密另存」。</small>",
      async () => {
        const got = await unlockFile(f, E("pwIn").value);
        setTimeout(() => then(got), 30);
      },
      "開啟",
    );
    E("pwName").textContent = f.name;
    E("pwIn").onkeydown = (e) => {
      if (e.key === "Enter") {
        e.preventDefault();
        E("accept3").click();
      }
    };
    E("pwIn").focus();
  }
  on("lock3", () => {
    if (!doc) return;
    popup(
      "加密另存",
      "<label>開啟密碼<input id=pwA type=password autocomplete=new-password></label><label>再輸入一次<input id=pwB type=password autocomplete=new-password></label><label class=chk3><input id=pwShow type=checkbox> 顯示密碼</label><small>使用 AES-256 加密，較舊的 PDF 軟體可能打不開。忘記密碼就無法開啟，請保留原檔。傳送檔案時，請用另一種方式告知密碼。</small>",
      async () => {
        const a = E("pwA").value;
        if (a.length < 4) throw Error("密碼至少 4 個字。");
        if (a !== E("pwB").value) throw Error("兩次輸入的密碼不一樣。");
        if (/[^\x20-\x7e]/.test(a)) throw Error("密碼請用英文、數字或符號。");
        const bytes = await make(pages);
        await step(0, 0, "加密中…");
        const r = await until(
          qpdf(bytes, ["--encrypt", a, a, "256", "--", "/in.pdf", "/out.pdf"]),
        );
        if (!r.out || r.code === 2) throw Error("加密失敗，沒有產生檔案。");
        download(r.out, base() + "_加密.pdf");
      },
      "產生加密檔",
    );
    E("pwShow").onchange = (e) => {
      E("pwA").type = E("pwB").type = e.target.checked ? "text" : "password";
    };
  });
  on("unlock3", () => source && askPassword(source, open));

  // ----- 套印名單：頁面上的 {欄位} 換成每一筆資料 -----
  let roster = "";
  const FIELD = /\{([^{}\n]{1,20})\}/g,
    hasField = (m) => m.type === "text" && !m.hidden && /\{[^{}\n]{1,20}\}/.test(m.text);
  function readTable(text) {
    const lines = text.replace(/^\ufeff/, "").replace(/\r/g, "").split("\n").filter((l) => l.trim());
    if (!lines.length) return null;
    const sep = lines[0].includes("\t") ? "\t" : /[,，]/.test(lines[0]) ? "," : /\s/.test(lines[0].trim()) ? " " : "\t",
      cut = (l) => {
        if (sep === "\t") return l.split("\t");
        if (sep === " ") return l.trim().split(/\s+/);
        const out = [];
        let t = "",
          q = false;
        for (let i = 0; i < l.length; i++) {
          const c = l[i];
          if (q) {
            if (c === '"' && l[i + 1] === '"') (t += c), i++;
            else if (c === '"') q = false;
            else t += c;
          } else if (c === '"' && !t) q = true;
          else if (c === "," || c === "，") out.push(t), (t = "");
          else t += c;
        }
        return [...out, t];
      },
      rows = lines.map((l) => cut(l).map((t) => t.trim()));
    let head = rows[0];
    // 第一列沒有欄位名稱時自動命名
    const named = head.some((t) => /姓名|座號|班級|學號|名字|編號|號碼|成績|name/i.test(t));
    if (named) rows.shift();
    else {
      let extra3 = 0;
      head = head.map((_, i) =>
        rows.every((r) => /^\d{1,3}$/.test(r[i] || "")) ? "座號" : rows.some((r) => /^[\u4e00-\u9fff]{2,4}$/.test(r[i] || "")) && !extra3++ ? "姓名" : "欄位" + (i + 1),
      );
    }
    head = head.map((t, i) => t.replace(/[{}]/g, "") || "欄位" + (i + 1));
    return { head, rows: rows.map((r) => Object.fromEntries(head.map((h, i) => [h, r[i] ?? ""]))) };
  }
  const fillMark = (m, row) => ({
    ...m,
    text: m.text.replace(FIELD, (a, k) => (k.trim() in row ? row[k.trim()] : a)),
  });
  on("merge3", () => {
    if (!doc || !cur().view) return;
    let table = null,
      at = 0,
      token = 0,
      timer;
    popup(
      "套印名單",
      '<div class="withSide two3"><div id=mgSet><label>1. 貼上名單（可從 Excel 複製，第一列放欄位名稱）<textarea id=mgText placeholder="座號&#9;姓名&#10;1&#9;王小明&#10;2&#9;林小華"></textarea></label><button id=mgFile>選擇 Excel 或 CSV</button><input id=mgPick type=file accept=".xlsx,.xls,.csv,.txt" hidden><p id=mgInfo role=status></p><b class=step3>2. 把欄位放到頁面</b><div id=mgHead class=chips3></div><small>按欄位名稱會加到目前頁面，關閉視窗後可用「選取」移動、改字型和大小。也可以用「文字」工具自己打 {姓名}。</small><b class=step3>3. 輸出</b><label>哪些頁<select id=mgPages><option value=all>整份文件</option><option value=one>只有本頁</option></select></label><label>檔案<select id=mgOut><option value=one>全部合成一份 PDF</option><option value=zip>每人一份（ZIP）</option></select></label></div><div><div class=nav3><button id=mgPrev aria-label=上一筆>‹</button><span id=mgNo role=status></span><button id=mgNext aria-label=下一筆>›</button></div><div id=mgView></div><small>名單只在這台裝置處理，不會上傳，也不會存在這份 PDF 裡。</small></div></div>',
      async () => {
        if (!table?.rows.length) throw Error("請先貼上名單。");
        const list = E("mgPages").value === "one" ? [pos] : pages.map((_, i) => i);
        if (!used(list).length) throw Error("頁面上還沒有欄位。請按上方的欄位名稱，或用文字工具打 {姓名}。");
        const lost = used(list).filter((k) => !table.head.includes(k));
        if (lost.length) throw Error("名單裡沒有「" + lost.join("、") + "」這個欄位。");
        if (table.rows.length * list.length > 3000) throw Error("超過 3000 頁，請分批輸出。");
        await mergeMake(table, list, E("mgOut").value === "zip");
      },
      "產生",
    );
    const used = (list) => [
        ...new Set(
          list.flatMap((i) =>
            pages[i].marks.flatMap((m) =>
              m.type === "text" && !m.hidden ? [...m.text.matchAll(FIELD)].map((x) => x[1].trim()) : [],
            ),
          ),
        ),
      ],
      set = E("mgSet");
    async function preview() {
      const t = ++token,
        i = E("mgPages").value === "one" || used([pos]).length ? pos : Math.max(0, pages.findIndex((_, k) => used([k]).length)),
        p = pages[i],
        row = table?.rows[at] || {},
        s = await rdSize(p),
        k = Math.min(520 / s.w, (innerHeight * 0.55) / s.h),
        box = document.createElement("div");
      E("mgNo").textContent = table?.rows.length
        ? "第 " + (at + 1) + " / " + table.rows.length + " 筆"
        : "尚未輸入名單";
      E("mgPrev").disabled = !at;
      E("mgNext").disabled = !table || at >= table.rows.length - 1;
      await rdDraw(box, { ...p, marks: p.marks.map((m) => (m.type === "text" ? fillMark(m, row) : m)) }, s, k, rd.token);
      if (t !== token || !set.isConnected) return;
      const c = box.firstChild;
      if (c) c.style.cssText = "display:block;margin:0 auto 10px;max-width:100%;box-shadow:0 1px 8px #14233930;width:" + s.w * k + "px";
      E("mgView").replaceChildren(...box.childNodes);
    }
    const update = () => {
      roster = E("mgText").value;
      table = readTable(roster);
      at = 0;
      E("mgInfo").textContent = table
        ? table.rows.length + " 筆資料，欄位：" + table.head.join("、")
        : "";
      E("mgHead").replaceChildren(
        ...(table?.head || ["座號", "姓名"]).map((h) => {
          const b = document.createElement("button");
          b.textContent = "＋ " + h;
          b.onclick = () => {
            const p = cur(),
              n = p.marks.filter(hasField).length;
            E("warn3").textContent = "";
            add({
              type: "text",
              text: "{" + h + "}",
              x: p.dx + p.w * 0.1 + (n % 4) * p.w * 0.2,
              y: p.dy + p.h * 0.05 + Math.floor(n / 4) * 30,
              size: 18,
              color: "#142433",
              family: "kai",
              r: p.r,
            });
            preview().catch(() => {});
          };
          return b;
        }),
      );
      preview().catch(() => {});
    };
    E("mgText").value = roster;
    E("mgText").oninput = () => {
      clearTimeout(timer);
      timer = setTimeout(update, 250);
    };
    E("mgPages").onchange = () => preview().catch(() => {});
    E("mgPrev").onclick = () => (at--, preview());
    E("mgNext").onclick = () => (at++, preview());
    E("mgFile").onclick = () => E("mgPick").click();
    E("mgPick").onchange = async () => {
      const f = E("mgPick").files[0];
      if (!f) return;
      try {
        if (/\.(csv|txt)$/i.test(f.name)) {
          const b = await f.arrayBuffer();
          let t = new TextDecoder("utf-8").decode(b);
          if (t.includes("\ufffd")) t = new TextDecoder("big5").decode(b);
          E("mgText").value = t;
        } else {
          if (!window.XLSX) await loadScript("xlsx.mini.min.js");
          const w = XLSX.read(await f.arrayBuffer(), { type: "array" });
          E("mgText").value = XLSX.utils.sheet_to_csv(w.Sheets[w.SheetNames[0]], { FS: "\t" });
        }
        E("warn3").textContent = "";
        update();
      } catch (e) {
        E("warn3").textContent = "無法讀取這個檔案，請改用複製貼上。";
      }
    };
    update();
  });
  async function mergeMake(table, list, zip) {
    // 底頁只做一次，每筆資料只疊上自己的文字，檔案不會變得太大
    const full = pages,
      fields = list.map((i) => full[i].marks.filter(hasField)),
      sizes = [];
    for (const i of list) sizes.push([await rdSize(full[i]), orientedSize(full[i])]);
    const start = async () => {
        const out = await PDF.create();
        // 套印的文字畫在最上層，其餘註記留在底頁
        const keep = pages;
        pages = full.map((p) => ({ ...p, marks: p.marks.filter((m) => !hasField(m)) }));
        try {
          return { out, items: await placer(out, list) };
        } finally {
          pages = keep;
        }
      },
      put3 = async ({ out, items }, row) => {
        for (const [n, i] of list.entries()) {
          const [s, stock] = sizes[n],
            w = stock ? stock[0] / mm : s.w,
            h = stock ? stock[1] / mm : s.h,
            f = Math.min(w / s.w, h / s.h),
            pg = out.addPage([w, h]);
          items.get(i).draw(pg, 0, 0, w, h);
          const p = full[i];
          for (const m0 of fields[n]) {
            const m = fillMark(m0, row);
            if (!m.text.trim()) continue;
            const [x, y, bw, bh] = boxOf(m, p),
              pad = 3,
              k = Math.min(4.2, 3000 / Math.max(bw, bh)),
              c = mk((bw + pad * 2) * k, (bh + pad * 2) * k);
            draw(c, [m], bw + pad * 2, bh + pad * 2, p.r, {
              dx: x - pad,
              dy: y - pad,
              fullW: s.v.width,
              fullH: s.v.height,
            });
            const im = await out.embedPng(await (await new Promise((r) => c.toBlob(r))).arrayBuffer());
            pg.drawImage(im, {
              x: (w - s.w * f) / 2 + (x - pad - s.dx) * f,
              y: h - (h - s.h * f) / 2 - (y - pad - s.dy + bh + pad * 2) * f,
              width: (bw + pad * 2) * f,
              height: (bh + pad * 2) * f,
            });
            c.width = 0;
          }
        }
      };
    if (!zip) {
      const one = await start();
      for (const [n, row] of table.rows.entries()) {
        await step(n, table.rows.length, "套印第 " + (n + 1) + " / " + table.rows.length + " 筆");
        await put3(one, row);
      }
      await step(0, 0, "寫入 PDF…");
      return download(await one.out.save(), base() + "_套印.pdf");
    }
    const z = new JSZip(),
      seen = new Set();
    for (const [n, row] of table.rows.entries()) {
      const one = await start();
      await step(n, table.rows.length, "製作第 " + (n + 1) + " / " + table.rows.length + " 份");
      await put3(one, row);
      const label = ["座號", "姓名"].map((k) => row[k]).filter(Boolean).join("_") || Object.values(row).filter(Boolean).slice(0, 2).join("_");
      let name = String(n + 1).padStart(3, "0") + (label ? "_" + label.replace(/[\\/:*?"<>|\s]/g, "") : "");
      while (seen.has(name)) name += "_2";
      seen.add(name);
      z.file(name + ".pdf", await one.out.save());
    }
    await step(0, 0, "打包 ZIP…");
    download(await z.generateAsync({ type: "blob" }), base() + "_套印.zip", "application/zip");
  }

  // ----- 拍照變掃描檔：找四角、拉正、去陰影 -----
  // 找出照片中的紙張，回傳四個角（比例 0 到 1，左上、右上、右下、左下）
  function paperCorners(im) {
    const k = 360 / Math.max(im.width, im.height),
      w = Math.max(8, Math.round(im.width * k)),
      h = Math.max(8, Math.round(im.height * k)),
      c = mk(w, h),
      g = c.getContext("2d", { willReadFrequently: true });
    g.filter = "blur(2px)";
    g.drawImage(im, 0, 0, w, h);
    const d = g.getImageData(0, 0, w, h).data,
      n = w * h,
      v = new Uint8Array(n),
      hist = new Float64Array(256);
    for (let i = 0; i < n; i++) {
      const a = d[i * 4],
        b = d[i * 4 + 1],
        e = d[i * 4 + 2],
        hi = Math.max(a, b, e),
        lo = Math.min(a, b, e);
      // 紙張又亮又接近灰白
      v[i] = Math.max(0, Math.min(255, lo - (hi - lo) * 0.5));
      hist[v[i]]++;
    }
    let sum = 0,
      total = 0;
    for (let i = 0; i < 256; i++) total += i * hist[i];
    let wB = 0,
      best = 0,
      cut = 128;
    for (let i = 0; i < 256; i++) {
      wB += hist[i];
      if (!wB || wB === n) continue;
      sum += i * hist[i];
      const mB = sum / wB,
        mF = (total - sum) / (n - wB),
        q = wB * (n - wB) * (mB - mF) ** 2;
      if (q > best) (best = q), (cut = i);
    }
    // 最大的連通亮區
    const mark = new Int32Array(n),
      stack = new Int32Array(n);
    let id = 0,
      top = null;
    for (let i = 0; i < n; i++) {
      if (mark[i] || v[i] <= cut) continue;
      let z = 0,
        size = 0;
      stack[z++] = i;
      mark[i] = ++id;
      while (z) {
        const q = stack[--z],
          x = q % w;
        size++;
        for (const t of [x ? q - 1 : -1, x < w - 1 ? q + 1 : -1, q - w, q + w])
          if (t >= 0 && t < n && !mark[t] && v[t] > cut) {
            mark[t] = id;
            stack[z++] = t;
          }
      }
      if (!top || size > top.size) top = { id, size };
    }
    const whole = [[0, 0], [1, 0], [1, 1], [0, 1]];
    if (!top || top.size < n * 0.12) return { sure: false, q: whole };
    // 凸包，再逐步拿掉影響最小的點，直到剩四個角
    const edge = [];
    for (let y = 0; y < h; y++) {
      let l = -1,
        r3 = -1;
      for (let x = 0; x < w; x++)
        if (mark[y * w + x] === top.id) {
          if (l < 0) l = x;
          r3 = x;
        }
      if (l >= 0) edge.push([l, y], [r3 + 1, y], [l, y + 1], [r3 + 1, y + 1]);
    }
    edge.sort((a, b) => a[0] - b[0] || a[1] - b[1]);
    const cross = (o, a, b) => (a[0] - o[0]) * (b[1] - o[1]) - (a[1] - o[1]) * (b[0] - o[0]),
      half = (list) => {
        const s = [];
        for (const p of list) {
          while (s.length > 1 && cross(s.at(-2), s.at(-1), p) <= 0) s.pop();
          s.push(p);
        }
        s.pop();
        return s;
      };
    let hull = [...half(edge), ...half([...edge].reverse())];
    const areaOf = (q) =>
      Math.abs(q.reduce((s, p, i) => s + p[0] * q[(i + 1) % q.length][1] - p[1] * q[(i + 1) % q.length][0], 0)) / 2;
    const full = areaOf(hull);
    // 去掉一條邊，兩側的邊延長相交，取增加面積最小的
    while (hull.length > 4) {
      let pick = null;
      for (let i = 0; i < hull.length; i++) {
        const m = hull.length,
          a = hull[(i - 1 + m) % m],
          b = hull[i],
          c3 = hull[(i + 1) % m],
          e = hull[(i + 2) % m],
          d1 = [b[0] - a[0], b[1] - a[1]],
          d2 = [c3[0] - e[0], c3[1] - e[1]],
          z = d1[0] * d2[1] - d1[1] * d2[0];
        if (Math.abs(z) < 1e-6) continue;
        const t = ((e[0] - a[0]) * d2[1] - (e[1] - a[1]) * d2[0]) / z,
          p = [a[0] + d1[0] * t, a[1] + d1[1] * t];
        if (t < 1 - 1e-9) continue;
        const more = Math.abs(cross(b, c3, p)) / 2;
        if (!pick || more < pick.more) pick = { i, p, more };
      }
      if (!pick) break;
      const m = hull.length,
        j = (pick.i + 1) % m;
      hull[pick.i] = pick.p;
      hull.splice(j, 1);
    }
    if (hull.length !== 4) return { sure: false, q: whole };
    let q = hull.map(([x, y]) => [limit(x / w, 0, 1), limit(y / h, 0, 1)]);
    const s = (p) => p[0] + p[1],
      f = q.reduce((m, p, i) => (s(p) < s(q[m]) ? i : m), 0);
    q = [...q.slice(f), ...q.slice(0, f)];
    if (cross(q[0], q[1], q[2]) < 0) q = [q[0], q[3], q[2], q[1]];
    const ok = areaOf(hull) < full * 1.25 && top.size > areaOf(hull) * 0.7,
      cx = q.reduce((t, p) => t + p[0], 0) / 4,
      cy = q.reduce((t, p) => t + p[1], 0) / 4;
    // 往內縮一點，避免把桌面拍進邊緣
    q = q.map(([x, y]) => [cx + (x - cx) * 0.984, cy + (y - cy) * 0.984]);
    return { sure: ok, q: ok ? q : whole };
  }
  // 四點透視：由成品的 (u, v) 求照片的位置
  function homography(q, W, H) {
    const [a, b, c, d] = q,
      dx1 = b[0] - c[0],
      dx2 = d[0] - c[0],
      dx3 = a[0] - b[0] + c[0] - d[0],
      dy1 = b[1] - c[1],
      dy2 = d[1] - c[1],
      dy3 = a[1] - b[1] + c[1] - d[1],
      z = dx1 * dy2 - dx2 * dy1 || 1e-9,
      g = (dx3 * dy2 - dx2 * dy3) / z,
      h = (dx1 * dy3 - dx3 * dy1) / z;
    return [
      (b[0] - a[0] + g * b[0]) / W,
      (d[0] - a[0] + h * d[0]) / H,
      a[0],
      (b[1] - a[1] + g * b[1]) / W,
      (d[1] - a[1] + h * d[1]) / H,
      a[1],
      g / W,
      h / H,
    ];
  }
  // 由四角推回紙張真正的寬高比（假設鏡頭中心在照片中央），推不出來時回傳 0
  function trueAspect(q, w, h) {
    const p = q.map(([x, y]) => [x - w / 2, y - h / 2, 1]),
      [a, b, d, c] = [p[0], p[1], p[2], p[3]],
      x3 = (u, v) => [u[1] * v[2] - u[2] * v[1], u[2] * v[0] - u[0] * v[2], u[0] * v[1] - u[1] * v[0]],
      dot = (u, v) => u[0] * v[0] + u[1] * v[1] + u[2] * v[2],
      k2 = dot(x3(a, d), c) / dot(x3(b, d), c),
      k3 = dot(x3(a, d), b) / dot(x3(c, d), b),
      n2 = b.map((v, i) => k2 * v - a[i]),
      n3 = c.map((v, i) => k3 * v - a[i]);
    if (Math.abs(n2[2]) < 0.02 && Math.abs(n3[2]) < 0.02)
      return Math.hypot(n2[0], n2[1]) / Math.hypot(n3[0], n3[1]);
    const f2 = -(n2[0] * n3[0] + n2[1] * n3[1]) / (n2[2] * n3[2]),
      f = Math.sqrt(f2) / Math.max(w, h);
    if (!(f > 0.4 && f < 4)) return 0;
    const len = (n) => Math.sqrt((n[0] ** 2 + n[1] ** 2) / f2 + n[2] ** 2),
      r3 = len(n2) / len(n3);
    return r3 > 0.2 && r3 < 5 ? r3 : 0;
  }
  function flatten3(im, corners, max, look, paper, [low, span4] = [0.28, 0.6]) {
    const q = corners.map(([x, y]) => [x * im.width, y * im.height]),
      len = (a, b) => Math.hypot(a[0] - b[0], a[1] - b[1]);
    let W = Math.max(len(q[0], q[1]), len(q[3], q[2])),
      H = Math.max(len(q[0], q[3]), len(q[1], q[2]));
    const land = W > H,
      real = trueAspect(q, im.width, im.height);
    let r = real || W / H;
    // 指定紙張就用紙張比例；否則接近 A、B 系列比例時直接採用
    if (PAPERS[paper]) r = PAPERS[paper][land ? 1 : 0] / PAPERS[paper][land ? 0 : 1];
    else if (Math.abs(Math.min(r, 1 / r) - Math.SQRT1_2) < 0.045) r = r > 1 ? Math.SQRT2 : Math.SQRT1_2;
    land ? (H = W / r) : (W = H * r);
    const k = Math.min(max / Math.max(W, H), 1.5);
    W = Math.max(8, Math.round(W * k));
    H = Math.max(8, Math.round(H * k));
    const sc = mk(im.width, im.height),
      sg = sc.getContext("2d", { willReadFrequently: true });
    sg.drawImage(im, 0, 0);
    const S = sg.getImageData(0, 0, sc.width, sc.height).data,
      sw = sc.width,
      sh = sc.height,
      c = mk(W, H),
      g = c.getContext("2d"),
      out = g.createImageData(W, H),
      D = out.data,
      [m0, m1, m2, m3, m4, m5, m6, m7] = homography(q, W, H);
    for (let y = 0; y < H; y++)
      for (let x = 0; x < W; x++) {
        const t = 1 / (m6 * x + m7 * y + 1),
          u = Math.max(0, Math.min(sw - 1.001, (m0 * x + m1 * y + m2) * t)),
          v = Math.max(0, Math.min(sh - 1.001, (m3 * x + m4 * y + m5) * t)),
          i = u | 0,
          j = v | 0,
          a = u - i,
          b = v - j,
          p = (j * sw + i) * 4,
          o = (y * W + x) * 4;
        for (let e = 0; e < 3; e++)
          D[o + e] =
            (S[p + e] * (1 - a) + S[p + 4 + e] * a) * (1 - b) +
            (S[p + sw * 4 + e] * (1 - a) + S[p + sw * 4 + 4 + e] * a) * b;
        D[o + 3] = 255;
      }
    sc.width = 0;
    if (look !== "photo") {
      // 估計紙面亮度：小格取偏亮的值，再平滑放大，整張除以它
      const cell = Math.max(8, Math.round(Math.max(W, H) / 60)),
        gw = Math.ceil(W / cell),
        gh = Math.ceil(H / cell),
        bg = [0, 1, 2].map(() => new Float32Array(gw * gh));
      for (let gy = 0; gy < gh; gy++)
        for (let gx = 0; gx < gw; gx++)
          for (let e = 0; e < 3; e++) {
            const list = [];
            for (let y = gy * cell; y < Math.min(H, (gy + 1) * cell); y += 2)
              for (let x = gx * cell; x < Math.min(W, (gx + 1) * cell); x += 2)
                list.push(D[(y * W + x) * 4 + e]);
            list.sort((a, b) => a - b);
            bg[e][gy * gw + gx] = list[Math.floor(list.length * 0.85)] || 1;
          }
      const smooth = (src) => {
        // 先取鄰近最大值跨過大片文字或色塊，再平均
        const pass = (a, fn) => {
          const o = new Float32Array(a.length);
          for (let y = 0; y < gh; y++)
            for (let x = 0; x < gw; x++) {
              let acc = fn === "max" ? 0 : 0,
                n = 0;
              for (let j = -2; j <= 2; j++)
                for (let i = -2; i <= 2; i++) {
                  const v = a[limit(y + j, 0, gh - 1) * gw + limit(x + i, 0, gw - 1)];
                  fn === "max" ? (acc = Math.max(acc, v)) : (acc += v);
                  n++;
                }
              o[y * gw + x] = fn === "max" ? acc : acc / n;
            }
          return o;
        };
        return pass(pass(pass(src, "max"), "avg"), "avg");
      };
      const B = bg.map(smooth);
      for (let y = 0; y < H; y++) {
        const fy = limit(y / cell - 0.5, 0, gh - 1.001),
          j = fy | 0,
          b = fy - j,
          j2 = Math.min(gh - 1, j + 1);
        for (let x = 0; x < W; x++) {
          const fx = limit(x / cell - 0.5, 0, gw - 1.001),
            i = fx | 0,
            a = fx - i,
            i2 = Math.min(gw - 1, i + 1),
            o = (y * W + x) * 4;
          for (let e = 0; e < 3; e++) {
            const t = B[e],
              light =
                (t[j * gw + i] * (1 - a) + t[j * gw + i2] * a) * (1 - b) +
                (t[j2 * gw + i] * (1 - a) + t[j2 * gw + i2] * a) * b,
              n = Math.min(1, D[o + e] / Math.max(24, light));
            // 拉開對比：接近紙色變白，字變深
            D[o + e] = 255 * limit((n - low) / span4, 0, 1);
          }
          if (look === "gray") {
            const t = 0.3 * D[o] + 0.59 * D[o + 1] + 0.11 * D[o + 2];
            D[o] = D[o + 1] = D[o + 2] = t;
          }
        }
      }
    }
    g.putImageData(out, 0, 0);
    return c;
  }
  on("photo3", () => {
    const list = [];
    let now = -1,
      token = 0,
      hold3 = -1;
    popup(
      "拍照變掃描檔",
      '<div class="withSide two3"><div id=phSet><div class=line3><button id=phShot class=primary>拍照</button><button id=phAdd>選擇照片</button></div><input id=phIn type=file accept="image/*" multiple hidden><input id=phCam type=file accept="image/*" capture=environment hidden><div id=phList class=chips3></div><label>效果<select id=phLook><option value=color>彩色文件（去陰影）</option><option value=gray>黑白文件（去陰影）</option><option value=photo>只拉正，不改顏色</option></select></label><label>紙張<select id=phPaper><option value=auto>依照片比例</option><option value=A4 selected>A4</option><option value=B4>B4</option><option value=B5>B5</option></select></label><label id=phToBox>完成後<select id=phTo><option value=open>開成新文件</option><option value=add>加到目前文件最後</option></select></label><small>平放、光線均勻、四邊都拍進去，效果最好。照片只在這台裝置處理。</small></div><div><div class=nav3><button id=phTurn aria-label=轉90度>↻</button><span id=phNo role=status>還沒有照片</span><button id=phDel aria-label=移除這張>🗑</button></div><div id=phWrap hidden><canvas id=phPic></canvas><svg id=phLine preserveAspectRatio=none><polygon id=phPoly points=""></polygon></svg></div><button id=phAuto hidden>重新自動找邊</button><div id=phResult></div></div></div>',
      async () => {
        if (!list.length) throw Error("請先拍照或選擇照片。");
        const out = await PDF.create(),
          look = E("phLook").value,
          paper = E("phPaper").value;
        for (const [n, o] of list.entries()) {
          await step(n, list.length, "處理第 " + (n + 1) + " / " + list.length + " 張");
          const c = flatten3(o.im, o.q, 2340, look, paper),
            wide = c.width > c.height,
            [a, b] = PAPERS[paper] || [],
            size = a
              ? (wide ? [b, a] : [a, b]).map((v) => v / mm)
              : [c.width, c.height].map((v) => (v * 842) / Math.max(c.width, c.height)),
            f = Math.min(size[0] / c.width, size[1] / c.height),
            pg = out.addPage(size),
            im = await out.embedJpg(c.toDataURL("image/jpeg", 0.88));
          pg.drawImage(im, {
            x: (size[0] - c.width * f) / 2,
            y: (size[1] - c.height * f) / 2,
            width: c.width * f,
            height: c.height * f,
          });
          c.width = 0;
        }
        const d = new Date(),
          f = new File([await out.save()], "掃描_" + (d.getMonth() + 1) + "月" + d.getDate() + "日.pdf", { type: "application/pdf" });
        if (doc && E("phTo").value === "add") await append([f], pages.length);
        else await open(f);
      },
      "產生 PDF",
    );
    E("phToBox").hidden = !doc;
    if (!/Android|iPhone|iPad/.test(navigator.userAgent)) E("phShot").hidden = true;
    const set = E("phSet"),
      wrap = E("phWrap"),
      line = E("phLine"),
      dots = [0, 1, 2, 3].map((i) => {
        const b = document.createElement("button");
        b.className = "corner3";
        b.setAttribute("aria-label", ["左上角", "右上角", "右下角", "左下角"][i]);
        b.onpointerdown = (e) => {
          e.preventDefault();
          b.setPointerCapture(e.pointerId);
          hold3 = i;
        };
        b.onpointermove = (e) => {
          if (hold3 !== i) return;
          const r = wrap.getBoundingClientRect();
          list[now].q[i] = [limit((e.clientX - r.left) / r.width, 0, 1), limit((e.clientY - r.top) / r.height, 0, 1)];
          shape();
        };
        b.onpointerup = b.onpointercancel = () => {
          hold3 = -1;
          result();
        };
        b.onkeydown = (e) => {
          const d = { ArrowLeft: [-1, 0], ArrowRight: [1, 0], ArrowUp: [0, -1], ArrowDown: [0, 1] }[e.key];
          if (!d) return;
          e.preventDefault();
          const q = list[now].q[i];
          list[now].q[i] = [limit(q[0] + d[0] * 0.005, 0, 1), limit(q[1] + d[1] * 0.005, 0, 1)];
          shape();
          result();
        };
        wrap.append(b);
        return b;
      });
    let later;
    const shape = () => {
        const q = list[now].q;
        line.setAttribute("viewBox", "0 0 1000 1000");
        E("phPoly").setAttribute("points", q.map((p) => p[0] * 1000 + "," + p[1] * 1000).join(" "));
        dots.forEach((b, i) => {
          b.style.left = q[i][0] * 100 + "%";
          b.style.top = q[i][1] * 100 + "%";
        });
      },
      result = () => {
        const t = ++token;
        clearTimeout(later);
        later = setTimeout(() => {
          if (t !== token || !set.isConnected || now < 0) return;
          const c = flatten3(list[now].im, list[now].q, 620, E("phLook").value, E("phPaper").value);
          c.setAttribute("aria-label", "處理後的樣子");
          E("phResult").replaceChildren(c);
        }, 60);
      },
      view = () => {
        wrap.hidden = E("phAuto").hidden = now < 0;
        E("phTurn").disabled = E("phDel").disabled = now < 0;
        E("phNo").textContent =
          now < 0 ? "還沒有照片" : "第 " + (now + 1) + " / " + list.length + " 張" + (list[now].sure ? "" : "，請拉四個角對準紙張");
        E("phList").replaceChildren(
          ...list.map((_, i) => {
            const b = document.createElement("button");
            b.textContent = i + 1;
            b.setAttribute("aria-pressed", i === now);
            b.setAttribute("aria-label", "第 " + (i + 1) + " 張");
            b.onclick = () => ((now = i), view());
            return b;
          }),
        );
        if (now < 0) return E("phResult").replaceChildren();
        const im = list[now].im,
          c = E("phPic"),
          k = Math.min(1, 900 / Math.max(im.width, im.height));
        c.width = im.width * k;
        c.height = im.height * k;
        c.getContext("2d").drawImage(im, 0, 0, c.width, c.height);
        shape();
        result();
      },
      take = (files) =>
        busyIn("讀取照片", async () => {
          for (const [n, f] of [...files].entries()) {
            await step(n, files.length, "讀取 " + f.name);
            const b = await createImageBitmap(f, { imageOrientation: "from-image" }).catch(() => {
                throw Error("無法讀取「" + f.name + "」，請改用 JPG 或 PNG。");
              }),
              k = Math.min(1, 3000 / Math.max(b.width, b.height)),
              im = mk(b.width * k, b.height * k);
            im.getContext("2d").drawImage(b, 0, 0, im.width, im.height);
            b.close();
            list.push({ im, ...paperCorners(im) });
            now = list.length - 1;
          }
          view();
        });
    for (const [b, i] of [["phAdd", "phIn"], ["phShot", "phCam"]]) {
      E(b).onclick = () => {
        E(i).value = "";
        E(i).click();
      };
      E(i).onchange = () => E(i).files.length && take(E(i).files);
    }
    E("phLook").onchange = E("phPaper").onchange = () => now >= 0 && result();
    E("phAuto").onclick = () => {
      Object.assign(list[now], paperCorners(list[now].im));
      view();
    };
    E("phDel").onclick = () => {
      list.splice(now, 1);
      now = Math.min(now, list.length - 1);
      view();
    };
    E("phTurn").onclick = () => {
      const o = list[now],
        c = mk(o.im.height, o.im.width),
        g = c.getContext("2d");
      g.translate(c.width, 0);
      g.rotate(Math.PI / 2);
      g.drawImage(o.im, 0, 0);
      o.im = c;
      o.q = [3, 0, 1, 2].map((i) => [1 - o.q[i][1], o.q[i][0]]);
      view();
    };
    view();
  });

  // ----- 比對兩份 PDF -----
  // 逐字比對，回傳 a、b 各自不同的區段 [[a0,a1,b0,b1]…]
  function textDiff(a, b) {
    const out = [];
    const push = (a0, a1, b0, b1) => {
      if (a0 === a1 && b0 === b1) return;
      const q = out.at(-1);
      // 中間只隔一兩個相同的字，合成一處比較好讀
      if (q && a0 - q[1] <= 2 && b0 - q[3] <= 2) (q[1] = a1), (q[3] = b1);
      else out.push([a0, a1, b0, b1]);
    };
    const small = (a0, a1, b0, b1) => {
      const n = a1 - a0,
        m = b1 - b0,
        cap = Math.min(n + m, 1800),
        v = new Int32Array(2 * cap + 3),
        trace = [];
      let D = -1;
      find: for (let d = 0; d <= cap; d++) {
        trace.push(v.slice(cap - d, cap + d + 3));
        for (let k = -d; k <= d; k += 2) {
          const o = k + cap + 1;
          let x = k === -d || (k !== d && v[o - 1] < v[o + 1]) ? v[o + 1] : v[o - 1] + 1,
            y = x - k;
          while (x < n && y < m && a[a0 + x] === b[b0 + y]) x++, y++;
          v[o] = x;
          if (x >= n && y >= m) {
            D = d;
            break find;
          }
        }
      }
      if (D < 0) return push(a0, a1, b0, b1);
      const steps = [];
      let x = n,
        y = m;
      for (let d = D; d > 0; d--) {
        const t = trace[d],
          at = (k) => t[k + d + 1],
          k = x - y,
          pk = k === -d || (k !== d && at(k - 1) < at(k + 1)) ? k + 1 : k - 1,
          px = at(pk),
          py = px - pk;
        steps.push([a0 + px, a0 + (pk < k ? px + 1 : px), b0 + py, b0 + (pk < k ? py : py + 1)]);
        x = px;
        y = py;
      }
      for (const s of steps.reverse()) push(...s);
    };
    const run = (a0, a1, b0, b1, K) => {
      while (a0 < a1 && b0 < b1 && a[a0] === b[b0]) a0++, b0++;
      while (a0 < a1 && b0 < b1 && a[a1 - 1] === b[b1 - 1]) a1--, b1--;
      if (a0 === a1 || b0 === b1) return push(a0, a1, b0, b1);
      if (a1 - a0 + b1 - b0 < 1600 || K < 4) return small(a0, a1, b0, b1);
      // 找兩邊都只出現一次的字串當定位點
      const grams = (s, i0, i1) => {
          const m = new Map();
          for (let i = i0; i + K <= i1; i++) {
            const g = s.slice(i, i + K).join("");
            m.set(g, m.has(g) ? -1 : i);
          }
          return m;
        },
        A = grams(a, a0, a1),
        B = grams(b, b0, b1),
        hits = [];
      for (const [g, i] of A) {
        const j = B.get(g);
        if (i >= 0 && j >= 0) hits.push([i, j]);
      }
      if (!hits.length) return run2(a0, a1, b0, b1, K);
      const tails = [],
        prev = new Int32Array(hits.length).fill(-1);
      hits.forEach(([, j], n) => {
        let lo = 0,
          hi = tails.length;
        while (lo < hi) {
          const mid = (lo + hi) >> 1;
          hits[tails[mid]][1] < j ? (lo = mid + 1) : (hi = mid);
        }
        if (lo) prev[n] = tails[lo - 1];
        tails[lo] = n;
      });
      const chain = [];
      for (let n = tails.at(-1); n >= 0; n = prev[n]) chain.push(hits[n]);
      let x = a0,
        y = b0;
      for (const [i, j] of chain.reverse()) {
        if (i < x || j < y) continue;
        if (i > x || j > y) small2(x, i, y, j, K);
        x = i + 1;
        y = j + 1;
      }
      small2(x, a1, y, b1, K);
    };
    const run2 = (a0, a1, b0, b1, K) => (K > 4 ? run(a0, a1, b0, b1, 4) : small(a0, a1, b0, b1)),
      small2 = (a0, a1, b0, b1, K) =>
        a0 === a1 || b0 === b1 ? push(a0, a1, b0, b1) : K > 4 ? run(a0, a1, b0, b1, 4) : small(a0, a1, b0, b1);
    run(0, a.length, 0, b.length, 10);
    // 單純增加或刪除時，讓範圍從句子開頭算起
    for (const s of out)
      for (const [t, i, j, o] of [[a, 0, 1, 2], [b, 2, 3, 0]])
        if (s[o] === s[o + 1])
          for (let n = 0; n < 40 && s[i] < s[j] && /[，。、；：！？,.;:!?」』）)]/.test(t[s[i]]) && t[s[i]] === t[s[j]]; n++)
            s[i]++, s[j]++, s[o]++, s[o + 1]++;
    return out;
  }
  // 兩張圖不同的區塊（比例座標）
  function pictureDiff(c1, c2) {
    const w = 640,
      h = Math.round((w * c1.height) / c1.width),
      get = (c) => {
        const t = mk(w, h),
          g = t.getContext("2d", { willReadFrequently: true });
        g.fillStyle = "#fff";
        g.fillRect(0, 0, w, h);
        g.filter = "blur(0.7px)";
        g.drawImage(c, 0, 0, w, h);
        return g.getImageData(0, 0, w, h).data;
      },
      a = get(c1),
      b = get(c2),
      cell = 8,
      cw = Math.ceil(w / cell),
      ch = Math.ceil(h / cell),
      on3 = new Uint8Array(cw * ch);
    for (let y = 1; y < h - 1; y++)
      for (let x = 1; x < w - 1; x++) {
        const i = (y * w + x) * 4,
          far = (p, q) => Math.abs(p[i] - q[i]) + Math.abs(p[i + 1] - q[i + 1]) + Math.abs(p[i + 2] - q[i + 2]);
        if (far(a, b) < 130) continue;
        on3[((y / cell) | 0) * cw + ((x / cell) | 0)]++;
      }
    const seen = new Uint8Array(cw * ch),
      out = [];
    for (let i = 0; i < on3.length; i++) {
      if (seen[i] || on3[i] < 4) continue;
      const st = [i],
        q = [cw, ch, 0, 0];
      seen[i] = 1;
      while (st.length) {
        const t = st.pop(),
          x = t % cw,
          y = (t / cw) | 0;
        q[0] = Math.min(q[0], x);
        q[1] = Math.min(q[1], y);
        q[2] = Math.max(q[2], x + 1);
        q[3] = Math.max(q[3], y + 1);
        for (let j = -2; j <= 2; j++)
          for (let k = -2; k <= 2; k++) {
            const u = x + k,
              v = y + j,
              n = v * cw + u;
            if (u >= 0 && v >= 0 && u < cw && v < ch && !seen[n] && on3[n] >= 4) {
              seen[n] = 1;
              st.push(n);
            }
          }
      }
      out.push([(q[0] * cell) / w, (q[1] * cell) / h, (q[2] * cell) / w, (q[3] * cell) / h]);
    }
    return out;
  }
  on("diff3", () => {
    if (!doc || !cur().view) return;
    const A = pages.map((p) => ({ ...p, doc: p.doc || doc })),
      nameA = source.name;
    let B = null,
      nameB = "",
      mine = null,
      items = [],
      now = 0,
      kind = "text",
      token = 0;
    const others = docs.map((d, i) => ({ d, i })).filter((x) => x.i !== active && x.d?.doc);
    popup(
      "比對兩份 PDF",
      '<div class="withSide two3"><div id=dfSet><p>目前這份：<b id=dfA></b></p><label>和哪一份比<select id=dfWith><option value=file>選擇檔案…</option></select></label><button id=dfPick class=primary>選擇另一份 PDF</button><input id=dfIn type=file accept=".pdf,application/pdf" hidden><p id=dfB></p><div id=dfKind class=seg3><button data-v=text aria-pressed=true>文字<small>逐字比對</small></button><button data-v=pic aria-pressed=false>畫面<small>同頁碼比對</small></button></div><div id=dfList role=list></div></div><div><div class=nav3><button id=dfPrev aria-label=上一處>‹</button><span id=dfNo role=status>先選另一份 PDF</span><button id=dfNext aria-label=下一處>›</button></div><div id=dfView><figure><figcaption>目前這份 <i id=dfPA></i></figcaption><div id=dfPicA></div></figure><figure><figcaption>另一份 <i id=dfPB></i></figcaption><div id=dfPicB></div></figure></div><small>紅色是只有目前這份才有的，綠色是只有另一份才有的。掃描頁會用 OCR 辨識，辨識錯字也會被當成不同。</small></div></div>',
      async () => {
        if (!B) throw Error("請先選另一份 PDF。");
        if (!items.length) throw Error("兩份沒有不同，不需要報告。");
        await report();
        return false;
      },
      "下載對照報告",
    );
    panel.addEventListener("close", () => mine?.destroy(), { once: true });
    const set = E("dfSet"),
      pick = E("dfWith");
    E("dfA").textContent = nameA;
    for (const { d, i } of others) {
      const o = document.createElement("option");
      o.value = i;
      o.textContent = d.source.name;
      pick.append(o);
    }
    pick.onchange = () => {
      E("dfPick").hidden = pick.value !== "file";
      const d = docs[+pick.value];
      if (pick.value !== "file" && d) start(d.pages.map((p) => ({ ...p, doc: p.doc || d.doc })), d.source.name);
    };
    E("dfPick").onclick = () => E("dfIn").click();
    E("dfIn").onchange = async () => {
      const f = E("dfIn").files[0];
      if (!f) return;
      const got = await busyIn("讀取檔案", () => pdfDoc(f));
      if (!got) return;
      mine?.destroy();
      mine = got;
      start(Array.from({ length: got.numPages }, (_, i) => ({ doc: got, i: i + 1, r: 0, marks: [] })), f.name);
    };
    segment("dfKind", (v) => {
      kind = v;
      if (B) compare();
    });
    function start(list, name) {
      B = list;
      nameB = name;
      E("dfB").textContent = "另一份：" + name;
      compare();
    }
    const said = (cells) => {
      const t = cells.map((c) => (c.c === "\u0001" ? " " : c.c)).join("");
      return t.length > 26 ? t.slice(0, 25) + "…" : t;
    };
    // 每一頁要標的框
    const boxesOf = (cells) => {
      const out = [];
      for (const { box, n } of cells) {
        if (!box) continue;
        const q = out.at(-1),
          h = box[3] - box[1];
        if (q && q.n === n && Math.abs(q.b[1] - box[1]) < h * 0.4 && box[0] - q.b[2] < h && box[0] >= q.b[0]) {
          q.b[2] = Math.max(q.b[2], box[2]);
          q.b[3] = Math.max(q.b[3], box[3]);
        } else out.push({ n, b: [...box] });
      }
      return out;
    };
    async function compare() {
      items = [];
      now = 0;
      await busyIn("比對中", async () => {
        if (kind === "text") {
          const read = async (list, label) => {
            const all = [];
            for (const [n, p] of list.entries()) {
              await step(n, list.length, "讀取" + label + "第 " + (n + 1) + " / " + list.length + " 頁");
              for (const l of await charLines(p, true))
                if (!l.loose) for (const c of l.cells) if (c.box) all.push({ ...c, n });
            }
            return all;
          };
          let a, b;
          try {
            a = await read(A, "目前這份");
            b = await read(B, "另一份");
          } finally {
            PdfOcr.close();
          }
          await step(0, 0, "比對文字…");
          for (const [a0, a1, b0, b1] of textDiff(a.map((c) => c.c), b.map((c) => c.c))) {
            const x = a.slice(a0, a1),
              y = b.slice(b0, b1),
              near = (list, i) => (list[i] || list[i - 1] || { n: 0 }).n;
            items.push({
              a: boxesOf(x),
              b: boxesOf(y),
              na: near(a, a0),
              nb: near(b, b0),
              said: x.length && y.length ? "改：「" + said(x) + "」→「" + said(y) + "」" : x.length ? "少了：「" + said(x) + "」" : "多了：「" + said(y) + "」",
            });
          }
        } else {
          const count = Math.max(A.length, B.length);
          for (let n = 0; n < count; n++) {
            await step(n, count, "比對第 " + (n + 1) + " / " + count + " 頁");
            if (!A[n] || !B[n]) {
              items.push({ a: [], b: [], na: Math.min(n, A.length - 1), nb: Math.min(n, B.length - 1), said: "第 " + (n + 1) + " 頁只有" + (A[n] ? "目前這份" : "另一份") + "有" });
              continue;
            }
            const [sa, sb] = [await rdSize(A[n]), await rdSize(B[n])],
              [ca, cb] = [await shot(A[n], sa, 1.3), await shot(B[n], sb, 1.3)],
              found = pictureDiff(ca, cb);
            ca.width = cb.width = 0;
            const back = (s) => found.map((q) => ({ n, b: [q[0] * s.w + s.dx, q[1] * s.h + s.dy, q[2] * s.w + s.dx, q[3] * s.h + s.dy] }));
            if (found.length)
              items.push({ a: back(sa), b: back(sb), na: n, nb: n, said: "第 " + (n + 1) + " 頁有 " + found.length + " 處不同" });
          }
        }
      });
      if (!set.isConnected) return;
      E("dfList").replaceChildren(
        ...items.slice(0, 400).map((it, i) => {
          const b = document.createElement("button");
          b.textContent = i + 1 + ". " + it.said;
          b.onclick = () => ((now = i), view());
          return b;
        }),
      );
      await view();
    }
    async function shot(p, s, k) {
      const box = document.createElement("div"),
        c = mk(s.w * k, s.h * k),
        g = c.getContext("2d");
      await rdDraw(box, p, s, k, rd.token);
      g.fillStyle = "#fff";
      g.fillRect(0, 0, c.width, c.height);
      if (box.firstChild) g.drawImage(box.firstChild, 0, 0, c.width, c.height);
      return c;
    }
    async function marked(side, n, strong) {
      const list = side === "a" ? A : B,
        s = await rdSize(list[n]),
        k = 1.6,
        c = await shot(list[n], s, k),
        g = c.getContext("2d");
      items.forEach((it, i) => {
        for (const { n: m, b } of it[side])
          if (m === n) {
            const at = [(b[0] - s.dx) * k - 2, (b[1] - s.dy) * k - 2, (b[2] - b[0]) * k + 4, (b[3] - b[1]) * k + 4];
            g.fillStyle = side === "a" ? "#e0342b38" : "#0a9a4e38";
            g.fillRect(...at);
            g.strokeStyle = side === "a" ? "#d0261d" : "#08803f";
            g.lineWidth = i === strong ? 4 : 1.2;
            g.strokeRect(...at);
          }
      });
      return c;
    }
    async function view() {
      const t = ++token,
        it = items[now];
      E("dfPrev").disabled = !now;
      E("dfNext").disabled = now >= items.length - 1;
      E("dfNo").textContent = items.length ? "第 " + (now + 1) + " / " + items.length + " 處" : B ? "沒有找到不同" : "先選另一份 PDF";
      [...E("dfList").children].forEach((b, i) => b.setAttribute("aria-pressed", i === now));
      E("dfList").children[now]?.scrollIntoView({ block: "nearest" });
      if (!B) return;
      const na = it?.na ?? 0,
        nb = it?.nb ?? 0,
        [a, b] = [await marked("a", na, now), await marked("b", nb, now)];
      if (t !== token || !set.isConnected) return;
      E("dfPA").textContent = "第 " + (na + 1) + " 頁";
      E("dfPB").textContent = "第 " + (nb + 1) + " 頁";
      E("dfPicA").replaceChildren(a);
      E("dfPicB").replaceChildren(b);
    }
    E("dfPrev").onclick = () => (now--, view());
    E("dfNext").onclick = () => (now++, view());
    async function report() {
      const out = await PDF.create(),
        pairs = [...new Map(items.map((it) => [it.na + "," + it.nb, it])).values()];
      for (const [n, it] of pairs.entries()) {
        await step(n, pairs.length, "製作報告 " + (n + 1) + " / " + pairs.length);
        const pg = out.addPage([842, 595]),
          two = [await marked("a", it.na, -1), await marked("b", it.nb, -1)],
          title = mk(1684, 70),
          g = title.getContext("2d");
        g.font = '600 24px "Microsoft JhengHei", "PingFang TC", "Noto Sans CJK TC", sans-serif';
        g.fillStyle = "#b3201a";
        g.fillText(("目前：" + nameA).slice(0, 34) + "　第 " + (it.na + 1) + " 頁", 40, 45);
        g.fillStyle = "#08703a";
        g.fillText(("另一份：" + nameB).slice(0, 34) + "　第 " + (it.nb + 1) + " 頁", 862, 45);
        pg.drawImage(await out.embedPng(title.toDataURL("image/png")), { x: 0, y: 560, width: 842, height: 35 });
        for (const [k, c] of two.entries()) {
          const f = Math.min(391 / c.width, 540 / c.height),
            im = await out.embedJpg(c.toDataURL("image/jpeg", 0.88));
          pg.drawImage(im, { x: 20 + k * 411 + (391 - c.width * f) / 2, y: 556 - c.height * f, width: c.width * f, height: c.height * f });
          c.width = 0;
        }
      }
      download(await out.save(), base() + "_比對報告.pdf");
    }
    view();
  });

  // ----- 朗讀 -----
  let talk = null;
  async function pageSpeech(p) {
    const pg = await (p.doc || doc).getPage(p.i),
      t = await pg.getTextContent();
    let text = "",
      last = null;
    for (const it of t.items) {
      if (it.str === undefined) continue;
      const s = it.str.replace(/\u0000/g, "");
      if (last && s && it.transform) {
        const h = Math.hypot(it.transform[2], it.transform[3]) || 1,
          same = Math.abs(it.transform[5] - last.y) < h * 0.5,
          gap = it.transform[4] - last.u;
        // 標題和內文字級不同，分開唸
        if (!same && Math.abs(h - last.h) > h * 0.12 && !text.endsWith("\n")) text += "\n";
        else if (/[A-Za-z0-9,.]$/.test(text) && /^[A-Za-z0-9]/.test(s) && (!same || gap > h * 0.12)) text += " ";
        if (Math.abs(h - last.h) > h * 0.12 && text.endsWith("\n")) text += "\n";
      }
      text += s + (it.hasEOL ? "\n" : "");
      if (s.trim() && it.transform)
        last = { y: it.transform[5], u: it.transform[4] + it.width, h: Math.hypot(it.transform[2], it.transform[3]) || 1 };
    }
    if (!text.trim()) {
      const c = await tilePicture(p, 2200);
      try {
        text = (await PdfOcr.read(c)).text;
      } finally {
        PdfOcr.close();
        c.width = 0;
      }
    }
    return text.normalize("NFKC");
  }
  // 斷成一句一句；換行處若上一行沒有句讀就接起來
  function sentences(text) {
    return text
      .replace(/([\u3400-\u9fff，、；：])[ \t]*\n(?!\n)[ \t]*(?=[\u3400-\u9fff「『（])/g, "$1")
      .replace(/([A-Za-z,])[ \t]*\n[ \t]*(?=[a-z])/g, "$1 ")
      .split(/(?<=[。！？!?；;][」』）)]*)|\n+/)
      .flatMap((s) => (s.length > 120 ? s.match(/.{1,100}(?:[，,、]|$)|.{1,100}/g) : [s]))
      .map((s) => s.trim())
      .filter((s) => /[\p{L}\p{N}]/u.test(s));
  }
  function stopTalk() {
    if (!talk) return;
    talk.off = true;
    talk = null;
    speechSynthesis.cancel();
    E("talkBar").hidden = true;
  }
  function voices3() {
    const all = speechSynthesis.getVoices(),
      zh = all.filter((v) => /^(zh|cmn)/i.test(v.lang)),
      score = (v) => (v.localService ? 0 : 10) + (/TW|Hant/i.test(v.lang) ? 0 : /HK|yue/i.test(v.lang) ? 5 : 2);
    return (zh.length ? zh : all).sort((a, b) => score(a) - score(b));
  }
  on("speak", async () => {
    if (!doc) return;
    if (!("speechSynthesis" in window)) return say("這個瀏覽器不支援朗讀，請改用 Edge、Chrome 或 Safari。");
    if (talk) return stopTalk();
    const picked3 = pickedNow();
    speechSynthesis.cancel();
    talk = { off: false, list: [], at: 0, only: !!picked3 };
    const me = talk;
    E("talkBar").hidden = false;
    E("talkText").textContent = "準備朗讀…";
    const fill = () => {
      const list = voices3(),
        s = E("talkVoice"),
        old = s.value;
      s.replaceChildren(
        ...list.map((v) => {
          const o = document.createElement("option");
          o.value = v.voiceURI;
          o.textContent = v.name.replace(/^(Microsoft|Google)\s*/i, "$1 ") + (v.localService ? "" : "（需連線）");
          return o;
        }),
      );
      if (list.some((v) => v.voiceURI === old)) s.value = old;
      s.hidden = !list.length;
    };
    fill();
    speechSynthesis.onvoiceschanged = fill;
    try {
      me.list = sentences(picked3 || (await pageSpeech(cur())));
    } catch (e) {
      console.error(e);
    }
    if (me.off) return;
    if (!me.list.length) {
      stopTalk();
      return say("這頁沒有可以朗讀的文字。");
    }
    talkNext(me);
  });
  async function talkNext(me) {
    if (me.off || talk !== me) return;
    while (me.at >= me.list.length) {
      if (me.only || !E("talkAll").checked || pos >= pages.length - 1) {
        stopTalk();
        return say("朗讀完畢。");
      }
      go(pos + 1);
      E("talkText").textContent = "準備第 " + (pos + 1) + " 頁…";
      me.list = sentences(await pageSpeech(cur()).catch(() => ""));
      me.at = 0;
      if (me.off) return;
    }
    const u = new SpeechSynthesisUtterance(me.list[me.at]),
      v = speechSynthesis.getVoices().find((v) => v.voiceURI === E("talkVoice").value);
    // 整句是英文時交給系統的英文聲音
    const english = !/[\u3400-\u9fff]/.test(u.text);
    if (english) u.lang = "en-US";
    else {
      u.lang = v?.lang || "zh-TW";
      if (v) u.voice = v;
    }
    u.rate = +E("talkRate").value;
    E("talkText").textContent = u.text;
    const mine = (me.turn = (me.turn || 0) + 1);
    u.onend = () => {
      if (me.off || mine !== me.turn) return;
      me.at++;
      talkNext(me);
    };
    u.onerror = (e) => {
      if (me.off || mine !== me.turn || ["interrupted", "canceled"].includes(e.error)) return;
      stopTalk();
      say("無法朗讀，請換一個聲音，或到系統設定安裝中文語音。");
    };
    me.held = false;
    E("talkHold").textContent = "暫停";
    speechSynthesis.speak(u);
  }
  function talkMove(d) {
    if (!talk) return;
    talk.at = Math.max(0, talk.at + d);
    talk.turn++;
    speechSynthesis.cancel();
    talkNext(talk);
  }
  on("talkStop", stopTalk);
  on("talkBack", () => talkMove(-1));
  on("talkNext", () => talkMove(1));
  // 有些手機的暫停不可靠，改成停止並從同一句重唸
  on("talkHold", () => {
    if (!talk) return;
    if (talk.held) return talkMove(0);
    talk.held = true;
    talk.turn++;
    speechSynthesis.cancel();
    E("talkHold").textContent = "繼續";
  });
  E("talkRate").onchange = E("talkVoice").onchange = () => talk && !talk.held && talkMove(0);
  window.addEventListener("pagehide", stopTalk);

  // ----- QR Code -----
  on("qr3", async () => {
    if (!doc || !cur().view) return;
    popup(
      "加入 QR Code",
      '<label>網址或文字<textarea id=qrText rows=3 placeholder="https://"></textarea></label><label>下方說明（可不填）<input id=qrNote maxlength=30 placeholder="例如：掃描看影片"></label><div id=qrView></div><p id=qrInfo role=status></p><small>內容直接存在圖案裡，不會過期，也不會經過其他網站。印出來建議至少 2 公分寬。</small>',
      () => {
        if (!made) throw Error("請先輸入網址或文字。");
        putImage(made);
      },
      "放到頁面",
    );
    if (!window.qrcode) await busyIn("載入工具", () => loadScript("qrcode.js").then(() => (qrcode.stringToBytes = (s) => [...new TextEncoder().encode(s)])));
    let made = null;
    const draw3 = () => {
      const t = E("qrText").value.trim(),
        note = E("qrNote").value.trim();
      made = null;
      E("qrView").replaceChildren();
      E("qrInfo").textContent = "";
      if (!t) return;
      let q;
      try {
        q = qrcode(0, t.length > 300 ? "L" : "M");
        q.addData(t, "Byte");
        q.make();
      } catch {
        E("qrInfo").textContent = "內容太長，請縮短或改用短網址。";
        return;
      }
      const n = q.getModuleCount(),
        k = Math.max(4, Math.round(900 / (n + 8))),
        w = (n + 8) * k,
        c = mk(w, w + (note ? w * 0.14 : 0)),
        g = c.getContext("2d");
      g.fillStyle = "#fff";
      g.fillRect(0, 0, c.width, c.height);
      g.fillStyle = "#000";
      for (let y = 0; y < n; y++) for (let x = 0; x < n; x++) if (q.isDark(y, x)) g.fillRect((x + 4) * k, (y + 4) * k, k, k);
      if (note) {
        let s = w * 0.085;
        const f = () => (g.font = "600 " + s + 'px "Microsoft JhengHei", "PingFang TC", "Noto Sans CJK TC", sans-serif');
        f();
        while (g.measureText(note).width > w * 0.94 && s > 10) (s *= 0.92), f();
        g.textAlign = "center";
        g.textBaseline = "middle";
        g.fillText(note, w / 2, w + w * 0.045);
      }
      made = c;
      E("qrView").replaceChildren(c);
      if (n > 57) E("qrInfo").textContent = "內容較長，圖案很密，請印大一點。";
      else if (/^https?:\/\/(localhost|127\.|192\.168\.|10\.)/.test(t)) E("qrInfo").textContent = "這是內部網址，別人的手機可能打不開。";
    };
    E("qrText").oninput = E("qrNote").oninput = draw3;
    E("qrText").focus();
  });

  // ----- 注音 -----
  let bpmf = null,
    zyLast = "";
  async function loadBpmf() {
    if (bpmf) return bpmf;
    const r = await fetch("bpmf/data.txt");
    if (!r.ok) throw Error("無法載入注音資料，請確認網路後再試一次。");
    const [a, b, c] = (await r.text()).split("\n"),
      sound = a.split(" "),
      num = (s, i) => (s.charCodeAt(i) - 48) * 64 + s.charCodeAt(i + 1) - 48,
      chars = new Map(),
      words = new Map();
    for (const e of b.split(" ")) {
      const list = [];
      for (let i = 1; i < e.length; i += 2) list.push(sound[num(e, i)]);
      chars.set(e[0], list);
    }
    for (const e of c.split("\t")) {
      const w = e.match(/^[\u3400-\u9fff]+/)?.[0];
      if (!w) continue;
      const fix = [];
      for (let i = w.length; i < e.length; i += 3) fix.push([+e[i], sound[num(e, i + 1)]]);
      words.set(w, fix);
    }
    return (bpmf = { chars, words });
  }
  function zhuyinOf(text) {
    const { chars, words } = bpmf,
      list = [...text],
      out = list.map((c) => (chars.has(c) ? { all: chars.get(c), s: chars.get(c)[0] } : null));
    for (let i = 0; i < list.length; ) {
      let step3 = 1;
      for (let n = Math.min(8, list.length - i); n > 1; n--) {
        const fix = words.get(list.slice(i, i + n).join(""));
        if (!fix) continue;
        for (const [k, s] of fix) out[i + k].s = s;
        step3 = n;
        break;
      }
      i += step3;
    }
    // 「一」「不」的變調
    list.forEach((c, i) => {
      if (!out[i] || !"一不".includes(c)) return;
      const next = out[i + 1]?.s;
      if (c === "不") out[i].s = next?.endsWith("ˋ") ? "ㄅㄨˊ" : "ㄅㄨˋ";
      else if (
        !next ||
        /[第十百千零〇一二三四五六七八九初]/.test(list[i - 1] || "") ||
        /[二三四五六七八九十月日號班]/.test(list[i + 1]) ||
        (list[i + 1] === "年" && list[i + 2] === "級") ||
        /[週期]/.test(list[i - 1] || "")
      )
        out[i].s = "ㄧ";
      else out[i].s = /[ˋ˙]$/.test(next) ? "ㄧˊ" : "ㄧˋ";
      if (out[i].s && !out[i].all.includes(out[i].s)) out[i].all = [...out[i].all, out[i].s];
    });
    return out;
  }
  // 畫出國字與右側注音，回傳每個字的位置供點選
  function zhuyinDraw(text, zy, o) {
    const S = 100,
      fam = {
        kai: 'DFKai-SB, BiauKaiTC, BiauKai, "標楷體", "AR PL UKai TW", "Noto Serif CJK TC", serif',
        serif: 'PMingLiU, "Songti TC", "Noto Serif CJK TC", serif',
        sans: '"Microsoft JhengHei", "PingFang TC", "Noto Sans TC", "Noto Sans CJK TC", sans-serif',
      }[o.font],
      g0 = mk(1, 1).getContext("2d"),
      cells = [],
      pitch = S * 1.62,
      lead = o.tall ? pitch : S * 1.45;
    g0.font = S + "px " + fam;
    let at = 0,
      line = 0,
      most = 0;
    [...text].forEach((c, i) => {
      if (c === "\n") {
        at = 0;
        line++;
        return;
      }
      const z = zy[i],
        wide = o.tall ? S * 1.12 : z ? pitch : /[!-~]/.test(c) ? g0.measureText(c).width + 4 : S * 1.05;
      if (at && at + wide > o.max * (o.tall ? S * 1.12 : pitch) + 1 && !/[，。、！？：；」』）]/.test(c)) {
        at = 0;
        line++;
      }
      cells.push({ i, c, z, at, line, wide });
      at += wide;
      most = Math.max(most, at);
    });
    const n = line + 1,
      pad = 12,
      W = (o.tall ? n * lead : most) + pad * 2,
      H = (o.tall ? most : n * lead) + pad * 2,
      k = Math.min(1.6, 4000 / Math.max(W, H)),
      c = mk(W * k, H * k),
      g = c.getContext("2d");
    g.scale(k, k);
    g.fillStyle = g.strokeStyle = o.color;
    g.textBaseline = "middle";
    g.textAlign = "center";
    for (const e of cells) {
      e.x = pad + (o.tall ? (n - 1 - e.line) * lead : e.at);
      e.y = pad + (o.tall ? e.at : e.line * lead + S * 0.1);
      e.w = o.tall ? pitch : e.wide;
      e.h = S * 1.12;
      g.font = S + "px " + fam;
      const cx = e.x + (e.z || o.tall ? S / 2 : e.wide / 2);
      g.fillText(e.c, cx, e.y + S * 0.56);
      if (!e.z?.s) continue;
      const tone = e.z.s.match(/[ˊˇˋ˙]$/)?.[0] || "",
        parts = [...e.z.s.replace(/[ˊˇˋ˙]/g, "")],
        z = S * 0.33,
        x = e.x + S * 1.17,
        h = z * 0.96,
        top = e.y + S * 0.56 - (parts.length * h) / 2 + (tone === "˙" ? z * 0.12 : 0);
      g.font = z + "px " + fam;
      parts.forEach((p, j) => {
        const y = top + (j + 0.5) * h;
        if (p === "ㄧ") {
          // 直式注音的「ㄧ」寫成橫的
          g.lineWidth = z * 0.09;
          g.beginPath();
          g.moveTo(x - z * 0.36, y);
          g.lineTo(x + z * 0.36, y);
          g.stroke();
        } else g.fillText(p, x, y);
      });
      if (tone === "˙") {
        g.beginPath();
        g.arc(x, top - z * 0.2, z * 0.09, 0, 7);
        g.fill();
      } else if (tone) {
        const y = top + (parts.length - 1) * h + h * 0.1,
          tx = x + z * 0.66,
          a = z * 0.16;
        g.lineWidth = z * 0.09;
        g.lineCap = "round";
        g.beginPath();
        if (tone === "ˊ") g.moveTo(tx - a, y + a), g.lineTo(tx + a, y - a);
        if (tone === "ˋ") g.moveTo(tx - a, y - a), g.lineTo(tx + a, y + a);
        if (tone === "ˇ") g.moveTo(tx - a * 1.1, y - a), g.lineTo(tx, y + a * 0.8), g.lineTo(tx + a * 1.1, y - a);
        g.stroke();
      }
    }
    return { c, cells, k };
  }
  on("zhuyin", async () => {
    if (!doc || !cur().view) return;
    const m = cur().marks[sel],
      from = pickedNow() ? pickedNow() : m?.type === "text" ? m.text : "";
    popup(
      "加上注音",
      '<div class="withSide two3"><div id=zySet><label>文字<textarea id=zyText rows=4 placeholder="輸入或貼上課文、生字"></textarea></label><label>字型<select id=zyFont><option value=kai>標楷體</option><option value=serif>明體</option><option value=sans>黑體</option></select></label><label>方向<select id=zyDir><option value=h>橫排</option><option value=v>直排</option></select></label><label>每行幾個字<input id=zyMax type=number min=1 max=60 value=12></label><label>文字顏色<input id=zyColor type=color value="#142433"></label></div><div><div id=zyView></div><p id=zyInfo role=status></p><small>點預覽中的字，可以換成其他讀音。破音字可能標錯，請核對後再使用。放到頁面後是圖片，可以縮放和移動。</small></div></div>',
      () => {
        if (!made) throw Error("請先輸入文字。");
        putImage(made.c);
      },
      "放到頁面",
    );
    const set = E("zySet");
    let zy = [],
      made = null,
      timer;
    E("zyText").value = from || zyLast;
    await busyIn("載入注音資料", loadBpmf);
    const paint3 = () => {
        const text = E("zyText").value.replace(/\r/g, "");
        made = null;
        E("zyView").replaceChildren();
        if (!text.trim() || !bpmf) return (E("zyInfo").textContent = "");
        made = zhuyinDraw(text, zy, {
          font: E("zyFont").value,
          tall: E("zyDir").value === "v",
          max: limit(+E("zyMax").value || 12, 1, 60),
          color: E("zyColor").value,
        });
        const c = made.c;
        c.onclick = (e) => {
          const r = c.getBoundingClientRect(),
            x = ((e.clientX - r.left) / r.width) * (c.width / made.k),
            y = ((e.clientY - r.top) / r.height) * (c.height / made.k),
            q = made.cells.find((q) => q.z && x >= q.x && x < q.x + q.w && y >= q.y && y < q.y + q.h);
          if (!q) return;
          const all = q.z.all;
          q.z.s = all[(all.indexOf(q.z.s) + 1) % all.length];
          paint3();
          E("zyInfo").textContent = "「" + q.c + "」" + (all.length > 1 ? "的讀音：" + all.map((s) => (s === q.z.s ? "【" + s + "】" : s)).join("　") : "只有一個讀音：" + q.z.s);
        };
        E("zyView").replaceChildren(c);
      },
      read = () => {
        const text = E("zyText").value.replace(/\r/g, "").slice(0, 600);
        zyLast = text;
        if (E("zyText").value.length > 600) E("zyInfo").textContent = "一次最多 600 字。";
        zy = bpmf ? zhuyinOf(text) : [];
        const many = [...text].filter((c, i) => zy[i]?.all.length > 1).length;
        paint3();
        if (bpmf) E("zyInfo").textContent = many ? "有 " + many + " 個多音字，請核對。" : "";
      };
    E("zyText").oninput = () => {
      clearTimeout(timer);
      timer = setTimeout(read, 200);
    };
    set.onchange = (e) => e.target.id !== "zyText" && paint3();
    read();
  });

  // ----- 裝訂邊：單雙頁往內或往外移，打洞或裝訂時不會壓到字 -----
  on("gutter3", async () => {
    if (!doc || !cur().view) return;
    let chosen,
      at = 0,
      token = 0,
      timer;
    popup(
      "裝訂邊",
      "<div class=withSide>" +
        sideHtml +
        '<div id=gtSet><div class=nav3><button id=gtPrev aria-label=前面的頁面>‹</button><span id=gtNo role=status></span><button id=gtNext aria-label=後面的頁面>›</button></div><canvas id=gtPic></canvas><div class=cols3><label>印法<select id=gtSide><option value=two>雙面（左右頁輪流）</option><option value=one>單面（每頁同一側）</option></select></label><label>裝訂位置<select id=gtEdge><option value=l>左邊（橫書）</option><option value=r>右邊（直書）</option><option value=t>上方</option></select></label><label>留多寬（毫米）<input id=gtMm type=number min=1 max=50 value=10></label><label>做法<select id=gtHow><option value=fit>縮小一點再移（不會切到字）</option><option value=move>只平移，不縮小</option></select></label></div><label class=line3><input id=gtHole type=checkbox> <span>在預覽標出兩孔位置</span></label><label>完成後<select id=gtOut><option value=save>下載 PDF</option><option value=tab>在新分頁開啟</option></select></label></div></div>',
      async () => {
        const list = [...chosen()].sort((a, b) => a - b),
          out = await PDF.create(),
          items = await placer(out, list),
          mm3 = 72 / 25.4;
        for (const [n, i] of list.entries()) {
          const it = items.get(i),
            [W, H] = it.size,
            q = spot(n, W, H),
            pg = out.addPage([W * mm3, H * mm3]);
          it.draw(pg, q.x * mm3, (H - q.y - q.h) * mm3, q.w * mm3, q.h * mm3);
        }
        await step(1, 1, "寫入 PDF…");
        writeToc(out, list.map((i) => pages[i]));
        const bytes = await out.save(),
          name = base() + "_裝訂邊.pdf";
        if (E("gtOut").value === "save") download(bytes, name);
        else await open(new File([bytes], name, { type: "application/pdf" }));
      },
      "產生",
    );
    const set = E("gtSet"),
      // 第 n 張的內容位置（毫米，左上原點）
      spot = (n, W, H) => {
        const v = limit(+E("gtMm").value || 10, 1, 50),
          two = E("gtSide").value === "two",
          e = E("gtEdge").value,
          back = two && n % 2 === 1,
          side = e === "t" ? (back ? "b" : "t") : back ? (e === "l" ? "r" : "l") : e,
          fit = E("gtHow").value === "fit",
          k = fit ? (side === "t" || side === "b" ? (H - v) / H : (W - v) / W) : 1,
          w = W * k,
          h = H * k;
        return {
          side,
          v,
          w,
          h,
          x: side === "l" ? (fit ? W - w : v) : side === "r" ? (fit ? 0 : -v) : (W - w) / 2,
          y: side === "t" ? (fit ? H - h : v) : side === "b" ? (fit ? 0 : -v) : (H - h) / 2,
        };
      };
    async function preview() {
      const t = ++token;
      let list;
      try {
        list = [...chosen()].sort((a, b) => a - b);
      } catch (e) {
        E("gtNo").textContent = e.message;
        return;
      }
      at = limit(at, 0, Math.max(0, Math.ceil(list.length / 2) - 1));
      E("gtPrev").disabled = !at;
      E("gtNext").disabled = (at + 1) * 2 >= list.length;
      const two = [at * 2, at * 2 + 1].filter((n) => n < list.length),
        got = [];
      for (const n of two) {
        const p = pages[list[n]];
        got.push({ n, i: list[n], size: await joinSize(p), c: await tilePicture(p, 620) });
        if (t !== token || !set.isConnected) return;
      }
      const gap = 14,
        W = got.reduce((s, q) => s + q.size[0] + gap, -gap),
        H = Math.max(...got.map((q) => q.size[1])),
        k = Math.min(900 / W, 620 / H),
        c = E("gtPic"),
        g = c.getContext("2d");
      c.width = W * k;
      c.height = H * k;
      g.scale(k, k);
      let x = 0;
      for (const q of got) {
        const [w, h] = q.size,
          o = spot(q.n, w, h);
        g.save();
        g.translate(x, 0);
        g.fillStyle = "#fff";
        g.fillRect(0, 0, w, h);
        g.beginPath();
        g.rect(0, 0, w, h);
        g.clip();
        g.drawImage(q.c, o.x, o.y, o.w, o.h);
        g.fillStyle = "#0c7c6c26";
        if (o.side === "l") g.fillRect(0, 0, o.v, h);
        if (o.side === "r") g.fillRect(w - o.v, 0, o.v, h);
        if (o.side === "t") g.fillRect(0, 0, w, o.v);
        if (o.side === "b") g.fillRect(0, h - o.v, w, o.v);
        if (E("gtHole").checked) {
          // 兩孔相距 80 毫米，孔中心離邊 12 毫米，孔徑 6 毫米
          g.strokeStyle = "#d0261d";
          g.lineWidth = 0.6;
          for (const s of [-40, 40]) {
            const [a, b] = { l: [12, h / 2 + s], r: [w - 12, h / 2 + s], t: [w / 2 + s, 12], b: [w / 2 + s, h - 12] }[o.side];
            g.beginPath();
            g.arc(a, b, 3, 0, 7);
            g.stroke();
          }
        }
        g.restore();
        x += w + gap;
        q.c.width = 0;
      }
      E("gtNo").textContent = "第 " + got.map((q) => q.i + 1).join("、") + " 頁";
    }
    const later = () => {
      clearTimeout(timer);
      timer = setTimeout(() => preview().catch(() => {}), 140);
    };
    chosen = sidePick((n) => {
      try {
        const k = [...chosen()].sort((a, b) => a - b).indexOf(n);
        if (k >= 0) at = k >> 1;
      } catch {}
      later();
    });
    if (picked.size < 2) E("pickQuick").querySelector("[data-q=all]").click();
    set.addEventListener("input", later);
    E("pickSide").addEventListener("click", () => setTimeout(later, 60));
    E("pickSide").addEventListener("input", later);
    E("gtPrev").onclick = () => (at--, later());
    E("gtNext").onclick = () => (at++, later());
    later();
  });

  // ----- 自動目錄：依書籤做出可以點的目錄頁 -----
  // 沒有書籤時，用每頁字級最大的一行當標題
  async function guessTitles() {
    const lib = await import("./pdf.min.mjs"),
      list = [];
    for (const [i, p] of pages.entries()) {
      await step(i, pages.length, "尋找標題 " + (i + 1) + " / " + pages.length);
      const got = await PdfWord.read(lib, await (p.doc || doc).getPage(p.i), p.r),
        a = got.atoms.filter((q) => q.dir === "h" && q.text.trim().length > 1);
      if (!a.length) continue;
      const big = Math.max(...a.map((q) => q.size)),
        mid = [...a].sort((x, y) => x.size - y.size)[a.length >> 1].size,
        top = a.filter((q) => q.size > big * 0.97).sort((x, y) => x.y - y.y || x.x - y.x),
        text = top.filter((q) => Math.abs(q.y - top[0].y) < 2).map((q) => q.text).join("").trim().normalize("NFKC");
      list.push({ i, text, size: big, mid });
    }
    const body = list.map((q) => q.mid).sort((a, b) => a - b)[list.length >> 1] || 0;
    return list.filter((q) => q.size > body * 1.15).map((q) => q.text.slice(0, 60) + "\t" + (q.i + 1));
  }
  on("toc3", async () => {
    if (!doc || !cur().view) return;
    popup(
      "製作目錄頁",
      '<label>目錄標題<input id=tcHead value="目錄" maxlength=30></label><label>項目（一行一個，標題後面按 Tab 或空格再打頁碼，前面加「- 」會縮排）<textarea id=tcList rows=10></textarea></label><p id=tcFrom role=status></p><div class=cols3><label>插入位置<select id=tcAt><option value=0>整份最前面</option><option value=1>第 1 頁（封面）後面</option></select></label><label>頁碼<select id=tcCount><option value=real>算進目錄頁（和閱讀器一致）</option><option value=body>不算目錄頁</option></select></label></div><small>目錄頁會放進新的 PDF，點項目可以跳到那一頁。目前這份文件不會變更。</small>',
      async () => {
        const rows = [];
        for (const line of E("tcList").value.split("\n")) {
          if (!line.trim()) continue;
          const m = line.match(/^(\s*(?:[-－•]\s*)*)(.*?)[\s.…·]+(\d+)\s*$/);
          if (!m || !m[2].trim()) throw Error("這一行看不懂：「" + line.trim().slice(0, 20) + "」。請用「標題 頁碼」。");
          const n = +m[3];
          if (n < 1 || n > pages.length) throw Error("「" + m[2].slice(0, 12) + "」的頁碼 " + n + " 超過範圍，這份共 " + pages.length + " 頁。");
          rows.push({ t: m[2].trim(), n: n - 1, l: Math.min(3, (m[1].match(/[-－•]/g) || []).length) });
        }
        if (!rows.length) throw Error("請至少輸入一個項目。");
        await tocMake(rows, E("tcHead").value.trim() || "目錄", +E("tcAt").value, E("tcCount").value === "real");
      },
      "產生含目錄的 PDF",
    );
    if (toc.length) {
      E("tcList").value = toc
        .map((b) => ({ ...b, n: pageOf(b) }))
        .filter((b) => b.n >= 0)
        .map((b) => "- ".repeat(Math.min(3, b.l)) + b.t.replace(/\s+/g, " ") + "\t" + (b.n + 1))
        .join("\n");
      E("tcFrom").textContent = "已帶入 " + toc.length + " 個書籤，可直接修改。";
    } else {
      const got = await busyIn("尋找標題", guessTitles);
      if (!E("tcList")) return;
      E("tcList").value = (got || []).join("\n");
      E("tcFrom").textContent = got?.length
        ? "這份沒有書籤，先用各頁最大的字猜標題，請修改後再產生。"
        : "沒有找到書籤或標題，請自行輸入。";
    }
  });
  async function tocMake(rows, head, at, real) {
    const { PDFName, PDFNumber } = PDFLib,
      N = (s) => PDFName.of(s),
      first = await joinSize(pages[0]),
      [W, H] = first.map((v) => v / mm),
      f = Math.min(W, H) / 595,
      mx = 62 * f,
      top = 74 * f,
      lead = 27 * f,
      size = 14 * f,
      per0 = Math.max(4, Math.floor((H - top - 70 * f - 46 * f) / lead)),
      per = Math.max(4, Math.floor((H - top - 60 * f) / lead)),
      sheets = [];
    for (let i = 0; i < rows.length; ) {
      const n = sheets.length ? per : per0;
      sheets.push(rows.slice(i, i + n));
      i += n;
    }
    const src = await PDF.load(await make(pages)),
      out = await PDF.create(),
      where = Math.min(at, pages.length),
      copies = await out.copyPages(src, src.getPageIndices());
    copies.slice(0, where).forEach((p) => out.addPage(p));
    const own = sheets.map(() => out.addPage([W, H]));
    copies.slice(where).forEach((p) => out.addPage(p));
    const index = (n) => (n < where ? n : n + sheets.length),
      shown = (n) => (real ? index(n) + 1 : n + 1),
      k = 3.2,
      fam = '"Microsoft JhengHei", "PingFang TC", "Noto Sans TC", "Noto Sans CJK TC", sans-serif';
    for (const [s, list] of sheets.entries()) {
      await step(s, sheets.length, "製作目錄 " + (s + 1) + " / " + sheets.length);
      const c = mk(W * k, H * k),
        g = c.getContext("2d"),
        links = [];
      g.scale(k, k);
      g.fillStyle = "#fff";
      g.fillRect(0, 0, W, H);
      g.fillStyle = "#142433";
      g.textBaseline = "alphabetic";
      let y = top;
      if (!s) {
        g.font = "700 " + 24 * f + "px " + fam;
        g.textAlign = "center";
        g.fillText(head, W / 2, y);
        y += 46 * f;
      }
      for (const r of list) {
        const x = mx + r.l * 20 * f,
          no = String(shown(r.n));
        g.font = (r.l ? "" : "600 ") + (r.l ? size * 0.93 : size) + "px " + fam;
        g.textAlign = "right";
        g.fillText(no, W - mx, y);
        const nw = g.measureText(no).width;
        g.textAlign = "left";
        let t = r.t;
        const room = W - mx - nw - 30 * f - x;
        if (g.measureText(t).width > room) {
          while (t.length > 1 && g.measureText(t + "…").width > room) t = t.slice(0, -1);
          t += "…";
        }
        g.fillText(t, x, y);
        const tw = g.measureText(t).width;
        g.strokeStyle = "#8b98a3";
        g.lineWidth = 0.9 * f;
        g.setLineDash([0.9 * f, 3.6 * f]);
        g.beginPath();
        g.moveTo(x + tw + 7 * f, y - 2.5 * f);
        g.lineTo(W - mx - nw - 7 * f, y - 2.5 * f);
        g.stroke();
        g.setLineDash([]);
        links.push(
          out.context.register(
            out.context.obj({
              Type: "Annot",
              Subtype: "Link",
              Rect: [x - 3 * f, H - y - 7 * f, W - mx + 3 * f, H - y + size],
              Border: [0, 0, 0],
              Dest: [out.getPage(index(r.n)).ref, "Fit"],
            }),
          ),
        );
        y += lead;
      }
      const pg = own[s];
      pg.drawImage(await out.embedPng(await (await new Promise((r) => c.toBlob(r))).arrayBuffer()), { x: 0, y: 0, width: W, height: H });
      c.width = 0;
      pg.node.set(N("Annots"), out.context.obj(links));
    }
    // 書籤保留；原本沒有書籤時，用目錄項目當書籤
    const marks = pages.map((p, n) => ({ uid: p.uid, n })),
      order = Array.from({ length: out.getPageCount() }, () => ({ uid: null }));
    for (const m of marks) order[index(m.n)] = { uid: m.uid };
    order[where] = { uid: "toc" };
    writeToc(out, order, [
      { t: head, u: "toc", l: 0 },
      ...(toc.length ? toc : rows.map((r) => ({ t: r.t, u: pages[r.n].uid, l: r.l }))),
    ]);
    download(await out.save(), base() + "_含目錄.pdf");
  }

  // ----- 浮動工具列與彩筆盒：操作方式和「螢幕畫筆小幫手」相同 -----
  const penBox3 = E("penbox3"),
    penStore = (k, d) => {
      try {
        const v = localStorage.getItem("pdf-pen-" + k);
        return v === null ? d : JSON.parse(v);
      } catch {
        return d;
      }
    },
    penKeep = (k, v) => {
      pen3[k] = v;
      try {
        localStorage.setItem("pdf-pen-" + k, JSON.stringify(v));
      } catch {}
    },
    small3 = innerWidth < 800,
    pen3 = {
      last: "pen",
      stroke: "pen",
      line: 0,
      fill: false,
      dock: penStore("dock", small3 ? "bottom" : "right"),
      tall: penStore("tall", true),
      at: penStore("at", [0.9, 0]),
      size: penStore("size", small3 ? 40 : 30),
      pin: penStore("pin", !small3),
      more: penStore("more", false),
      ask: penStore("ask", true),
    },
    penFree = ["pen", "light", "brush", "chalk", "neon", "fade"],
    penShapes = ["line", "arrow", "both", "rect", "ellipse", "triangle", "penta", "poly", "star"],
    penSame = [...penFree.filter((t) => t !== "light"), ...penShapes, "dash", "num", "text"],
    penColors = [
      ["#e61e1e", "紅色"], ["#ff8200", "橘色"], ["#ffd200", "黃色"], ["#14aa3c", "綠色"], ["#1e5ae6", "藍色"], ["#8c3cc8", "紫色"],
      ["#ec4899", "粉紅色"], ["#000000", "黑色"], ["#ffffff", "白色"], ["#00afbe", "青色"], ["#192d8c", "深藍色"], ["#6eb9ff", "淺藍色"],
      ["#8cd23c", "淺綠色"], ["#825023", "咖啡色"], ["#960023", "深紅色"], ["#808080", "灰色"], ["#cdcdcd", "淺灰色"],
    ],
    solid3 = (d) => (f) => '<path d="' + d + '" stroke-linejoin="round" ' + (f ? 'fill="currentColor"/>' : 'fill="none" stroke="currentColor" stroke-width="1.8"/>'),
    curve3 = "M4 15c3-8 6 6 9-1s4-3 5-6",
    line3 = (c, d) => '<path d="M5 17L17 5" stroke="' + c + '" stroke-width="2.2" stroke-linecap="round" stroke-dasharray="' + d + '"/>',
    look3 = 'fill="none" stroke="currentColor" stroke-width="1.5" stroke-linecap="round" stroke-linejoin="round"',
    penIcons = {
      pen: (f, c) => `<path d="${curve3}" stroke="${c}" stroke-width="2.4" fill="none" stroke-linecap="round"/>`,
      light: () => '<path d="M4 15l14-6" stroke="#ffc800" stroke-opacity=".65" stroke-width="6"/><path d="M4 15l14-6" stroke="#2d3440" stroke-width="1.2"/>',
      brush: (f, c) => `<path d="M4 16L9 5l2-.5-.5 4 7 7-11 2z" fill="${c}"/>`,
      chalk: (f, c) => [...Array(18)].map((_, i) => `<circle cx="${4 + i * 0.8}" cy="${12 + Math.sin(i / 2.5) * 3}" r="${0.7 + (i % 3) * 0.3}" fill="${c}"/>`).join(""),
      neon: (f, c) => `<path d="${curve3}" stroke="${c}" stroke-opacity=".3" stroke-width="6" fill="none" stroke-linecap="round"/><path d="${curve3}" stroke="${c}" stroke-width="2.2" fill="none" stroke-linecap="round"/><path d="${curve3}" stroke="#fff" stroke-width=".8" fill="none"/>`,
      fade: (f, c) => `<path d="${curve3}" stroke="${c}" stroke-width="2.4" fill="none" stroke-linecap="round" stroke-dasharray="6 2.500 3 3 1 4"/>`,
      line: () => '<path d="M5 17L17 5" stroke="currentColor" stroke-width="1.8" stroke-linecap="round"/>',
      arrow: () => '<path d="M5 17L15 7" stroke="currentColor" stroke-width="1.8" stroke-linecap="round"/><path d="M18 4l-8 2 6 6z" fill="currentColor"/>',
      both: () => '<path d="M7 15l8-8" stroke="currentColor" stroke-width="1.8"/><path d="M18.500 3.500l-7 2 5 5zM3.500 18.500l2-7 5 5z" fill="currentColor"/>',
      rect: solid3("M4 6h14v10H4z"),
      ellipse: solid3("M4 11a7 5.500 0 1 0 14 0a7 5.500 0 1 0-14 0z"),
      triangle: solid3("M11 4l7.500 13h-15z"),
      penta: solid3("M11 4l7 5-2.700 8H6.700L4 9z"),
      poly: solid3("M11 3.500l6.500 3.750v7.500L11 18.500l-6.500-3.750v-7.500z"),
      star: solid3("M11 3l2.200 5.200 5.600.4-4.300 3.600 1.400 5.500L11 14.800 6.100 17.700l1.400-5.500L3.200 8.600l5.600-.4z"),
      text: () => '<text x="11" y="16.500" text-anchor="middle" font-size="15" font-weight="700" font-family="Segoe UI,sans-serif" fill="currentColor">A</text>',
      num: (f, c) => `<circle cx="11" cy="11" r="7" fill="${c}"/><text x="11" y="15" text-anchor="middle" font-size="10" font-weight="700" fill="#fff">1</text>`,
      erase: () => '<g transform="rotate(-35 11 11)"><path d="M4 8h7v6H4z" fill="#f48fb1"/><path d="M11 8h7v6h-7z" fill="#d2d6de"/><path d="M4 8h14v6H4z" fill="none" stroke="#2d3440" stroke-width="1.1"/></g>',
      rub: () => '<g transform="rotate(-35 11 9)"><path d="M5 6h6v6H5z" fill="#f48fb1"/><path d="M11 6h6v6h-6z" fill="#d2d6de"/><path d="M5 6h12v6H5z" fill="none" stroke="#2d3440" stroke-width="1.1"/></g><path d="M4 18h2m2.500 0h2m2.500 0h2m2.500 0h1" stroke="currentColor" stroke-width="1.6"/>',
      select: () => '<path d="M6 3.500l10.500 8-5 .9-2.500 4.600z" fill="none" stroke="currentColor" stroke-width="1.700" stroke-linejoin="round"/>',
      fill: () => '<path d="M5 5h12v12H5z" fill="none" stroke="currentColor" stroke-width="1.6"/><path d="M5 5h6v12H5z" fill="currentColor"/>',
      undo: () => '<path d="M6 13a5.500 5.500 0 0 1 11 0" fill="none" stroke="currentColor" stroke-width="1.6" stroke-linecap="round"/><path d="M3.500 12.500h5L6 16.500z" fill="currentColor"/>',
      redo: () => '<path d="M5 13a5.500 5.500 0 0 1 11 0" fill="none" stroke="currentColor" stroke-width="1.6" stroke-linecap="round"/><path d="M13.500 12.500h5L16 16.500z" fill="currentColor"/>',
      clear: () => `<path d="M5 7h12M9 7V5h4v2M6.500 8l1 10h7l1-10M11 10v6" ${look3}/>`,
      white: () => '<path d="M4 5h14v10H4z" fill="#fff" stroke="currentColor" stroke-width="1.4"/><path d="M7 15l-2 4M15 15l2 4" stroke="currentColor" stroke-width="1.4"/>',
      black: () => '<path d="M4 5h14v10H4z" fill="#1c3026" stroke="currentColor" stroke-width="1.4"/><path d="M7 9h6" stroke="#eee"/><path d="M7 15l-2 4M15 15l2 4" stroke="currentColor" stroke-width="1.4"/>',
      save: () => `<path d="M4.500 4.500h11l2 2v11h-13zM8 4.500v4h6v-4M7.500 17.500V12h7v5.500" ${look3}/>`,
      copy: () => `<path d="M4 4h9v11H4z" ${look3}/><path d="M9 8h9v11H9z" fill="#f1f3f6" stroke="currentColor" stroke-width="1.5"/>`,
      gear: () => `<path d="M4 7h7m4 0h3M4 15h3m4 0h7M13 5v4M9 13v4" ${look3}/>`,
      smaller: () => `<path d="M4.500 9.500a5 5 0 1 0 10 0a5 5 0 1 0-10 0M13 13l5 5M7 9.500h5" ${look3}/>`,
      bigger: () => `<path d="M4.500 9.500a5 5 0 1 0 10 0a5 5 0 1 0-10 0M13 13l5 5M7 9.500h5M9.500 7v5" ${look3}/>`,
      pin: () => '<g transform="rotate(35 11 11)" fill="currentColor"><path d="M7.500 4h7v3h-2v4H15v1.600H7V11h2.500V7h-2z"/><path d="M11 12v6" stroke="currentColor" stroke-width="1.4"/></g>',
    },
    penNames = {
      pen: "畫筆", light: "螢光筆", brush: "毛筆", chalk: "粉筆", neon: "霓虹筆", fade: "消失筆（約兩秒後自己消失）",
      line: "直線", arrow: "箭頭", both: "雙向箭頭", rect: "矩形", ellipse: "橢圓", triangle: "三角形", penta: "五邊形", poly: "六邊形", star: "星形",
      text: "文字", num: "編號標籤", erase: "橡皮擦：點一下擦掉整筆", rub: "局部擦：拖曳擦掉一部分", select: "選取、移動已畫的內容",
      undo: "上一步 (Ctrl+Z)", redo: "下一步 (Ctrl+Y)", clear: "清除這頁的筆跡", white: "加一頁白板", black: "加一頁黑板",
      save: "另存 PDF (Ctrl+S)", copy: "把這頁複製成圖片", gear: "工具列位置與大小", smaller: "工具列縮小", bigger: "工具列放大",
    },
    svg3 = (t, f, c) => '<svg aria-hidden="true" viewBox="0 0 22 22">' + penIcons[t](f, c) + "</svg>",
    penRefs = {},
    penAccent = () => (pale(penColor()) ? "#5a5a5a" : penColor()),
    penColor = () => (settings[pen3.stroke === "light" ? "pen" : pen3.stroke] || settings.pen)[0];
  for (const t of [...penFree, ...penShapes, "dash"])
    if (t !== "light" && settings[t]) {
      const o = settings[t][1];
      for (const n of [12, 18, 24, 32]) if (!o.includes(n) && n > o.at(-1)) o.push(n);
    }
  // 虛線、點線與實心只在工具列開著時套用，關掉後回到一般畫法
  penStyle = (t) =>
    box.hidden
      ? {}
      : {
          ...(pen3.line && ["pen", ...penShapes].includes(t) ? { line3: pen3.line } : {}),
          ...(pen3.fill && FILLS.includes(t) ? { fill: color.value } : {}),
        };
  function penBtn(cls, html, name, fn) {
    const b = document.createElement("button");
    b.type = "button";
    b.className = cls;
    b.innerHTML = html;
    b.title = name;
    b.setAttribute("aria-label", name);
    b.onclick = fn;
    return b;
  }
  const penSec = (...kids) => {
      const d = document.createElement("div");
      d.className = "sec";
      d.append(...kids);
      return d;
    },
    penSep = () => Object.assign(document.createElement("i"), { className: "sep" });
  function penTool(t) {
    if (penFree.includes(t)) pen3.stroke = t;
    if (t !== "read") pen3.last = t;
    tool(t);
  }
  function penPaint(c) {
    if (!settings[mode]) penTool(pen3.stroke);
    color.value = c;
    settings[mode][0] = c;
    // 換顏色時各種筆和圖形一起換，螢光筆保留自己的顏色
    if (mode !== "light") for (const t of penSame) if (settings[t]) settings[t][0] = c;
    markDots();
    remember();
    penSync();
  }
  function penWidth(i) {
    if (!settings[mode]) penTool(pen3.stroke);
    weight.selectedIndex = limit(i, 0, weight.options.length - 1);
    const n = +weight.value;
    settings[mode][2] = n;
    if (mode === "pen" || penShapes.includes(mode))
      for (const t of ["pen", "fade", ...penShapes]) if (settings[t][1].includes(n)) settings[t][2] = n;
    remember();
    say(weight.selectedOptions[0].textContent.trim());
  }
  async function penCopy() {
    const c = mk(sheet.width, sheet.height),
      g = c.getContext("2d");
    g.fillStyle = "#fff";
    g.fillRect(0, 0, c.width, c.height);
    for (const s of [sheet, ink]) g.drawImage(s, 0, 0, c.width, c.height);
    const png = await new Promise((r) => c.toBlob(r));
    try {
      await navigator.clipboard.write([new ClipboardItem({ "image/png": png })]);
      say("已複製這一頁，可貼到 Word、PowerPoint 或 LINE。");
    } catch {
      download(png, base() + "_第" + (pos + 1) + "頁.png");
    }
  }
  const grow3 = (d) => () => (penKeep("size", limit(pen3.size + d, 24, 56)), penBuild());
  const penTall = () =>
    pen3.dock === "free" ? pen3.tall : pen3.dock === "left" || pen3.dock === "right";
  function penMenu() {
    const r = penRefs.gear.getBoundingClientRect(),
      dock = (v) => () => {
        if (v !== "free") penKeep("tall", v === "left" || v === "right");
        penKeep("dock", v);
        penBuild();
      },
      row = (v, name, sep) => [name, dock(v), "", false, sep, "", pen3.dock === v];
    context(
      { clientX: r.left, clientY: r.bottom, preventDefault() {} },
      [
        row("right", "直排，靠右"),
        row("left", "直排，靠左"),
        row("bottom", "橫排，靠下"),
        row("top", "橫排，靠上"),
        ["把這頁複製成圖片", penCopy, "", false, true],
        ["工具列放大", grow3(4)],
        ["工具列縮小", grow3(-4)],
        [pen3.pin ? "彩筆盒收起來" : "彩筆盒一直顯示", () => (penKeep("pin", !pen3.pin), penBuild()), "", false, true],
        [pen3.ask ? "全螢幕時不要問" : "全螢幕時先問要不要叫出來", () => penKeep("ask", !pen3.ask)],
      ],
      "工具列位置",
    );
  }
  // 全螢幕時收起工具列仍留在全螢幕，左下角的筆可以再叫出來
  function penEnd() {
    tool("read");
    penShow(false);
  }
  // 進入全螢幕先問要不要叫出繪圖小幫手，不理它過幾秒會自己消失
  const ask9 = document.createElement("div");
  let ask9t;
  ask9.id = "ask9";
  ask9.hidden = true;
  ask9.setAttribute("role", "group");
  ask9.setAttribute("aria-label", "繪圖小幫手");
  ask9.append(
    Object.assign(document.createElement("b"), { textContent: "要叫出繪圖小幫手嗎？" }),
    penBtn("yes", "叫出來", "叫出繪圖小幫手", () => {
      penAsk(false);
      if (box.hidden) E("palette").click();
    }),
    penBtn("", "不用", "先不用，左下角的筆可以隨時叫出來", () => penAsk(false)),
    penBtn("", "以後不要問", "以後進入全螢幕不要再問", () => {
      penKeep("ask", false);
      penAsk(false);
      tip9("要用時按左下角的筆", 3000);
    }),
  );
  desk.append(ask9);
  penAsk = (on) => {
    clearTimeout(ask9t);
    ask9.hidden = !(on && pen3.ask && box.hidden);
    if (!ask9.hidden) ask9t = setTimeout(() => (ask9.hidden = true), 10000);
  };
  function penBuild() {
    if (box.hidden) return;
    const v = penTall(),
      act = (t, fn) => (penRefs[t] = penBtn("tb act", svg3(t), penNames[t], fn)),
      pick = (t) => (penRefs[t] = penBtn("tb", "", penNames[t], () => penTool(t)));
    box.className = v ? "v" : "h";
    box.style.setProperty("--pb", pen3.size + "px");
    const grip = document.createElement("div");
    grip.className = "grip";
    grip.id = "grip";
    grip.innerHTML = "<span title=拖曳移動>⋮⋮</span>";
    grip.append(penBtn("close", "✕", "關閉工具列", penEnd));
    grip.onpointerdown = penDrag;
    penRefs.pause = penBtn("tb txt", "", "暫停畫圖，去捲動或操作頁面", () =>
      penTool(mode === "read" ? pen3.last : "read"),
    );
    const done = penBtn("tb txt done", "完成", "結束畫圖，畫的內容會保留", penEnd);
    penRefs.box = penBtn("boxbtn wide", "", "彩筆盒：選筆的種類和顏色", () => {
      if (!penFree.includes(mode)) penTool(pen3.stroke);
      penKeep("pin", penBox3.hidden);
      penBoxBuild();
      penSync();
    });
    const slide = document.createElement("div");
    slide.className = "slider";
    slide.innerHTML = '<input type=range min=0 step=1 aria-label="粗細" title="粗細">';
    penRefs.slide = slide.firstChild;
    penRefs.slide.oninput = () => penWidth(+penRefs.slide.value);
    penRefs.lines = ["實線", "虛線", "點線"].map((n, i) =>
      penBtn("tb", "", n, () => {
        pen3.line = i;
        if (!["pen", ...penShapes].includes(mode)) penTool("pen");
        penSync();
      }),
    );
    penRefs.fill = penBtn("tb", svg3("fill"), "圖形畫成實心", () => {
      pen3.fill = !pen3.fill;
      if (!FILLS.includes(mode)) penTool("rect");
      penSync();
    });
    box.replaceChildren(
      grip,
      penSec(penRefs.pause, done, act("undo", () => E("undoEdit").click()), act("redo", () => E("redoEdit").click())),
      penSep(),
      penSec(penRefs.box, ...["pen", "light", "text", "num", "erase", "rub", "select"].map(pick), act("save", () => E("saveEdit").click())),
      penSep(),
      penSec(...penShapes.map(pick), penRefs.fill, ...penRefs.lines, act("clear", () => E("wipeInk").click())),
      penSep(),
      penSec(slide),
      penSep(),
      penSec(
        act("white", () => E("white2").click()),
        act("black", () => E("black2").click()),
        act("gear", penMenu),
      ),
    );
    penBoxBuild();
    penSync();
    penPlace();
  }
  // 六種筆各有造型，筆尖朝上；選到的筆會往上推出一點
  function penShape(t, c, on) {
    const y = on ? 1 : 6,
      light = pale(c),
      edge = light ? ' stroke="#8f98a3" stroke-width=".8"' : "",
      r = (x, top, w, h, fill, more = "") => `<rect x="${x}" y="${top}" width="${w}" height="${h}" fill="${fill}" ${more}/>`,
      d = (path, fill, more = "") => `<path d="${path}" fill="${fill}" ${more}/>`,
      body = {
        pen: () =>
          r(5, y + 13, 14, 26 - y, c, edge) +
          r(14.5, y + 13, 4.5, 26 - y, "#000", 'opacity=".16"') +
          d(`M5 ${y + 13}h14L12 ${y}z`, "#eed2a5") +
          d(`M9.300 ${y + 5}h5.400L12 ${y}z`, c, edge),
        light: () =>
          d(`M8 ${y + 9}V${y + 4}L16 ${y}V${y + 9}z`, c, edge) +
          r(7, y + 9, 10, 3, "#ced4da") +
          r(4, y + 12, 16, 27 - y, c, 'rx="3.500" opacity=".82"' + edge) +
          r(4, 32, 16, 7, "#000", 'rx="2" opacity=".22"') +
          r(6.500, y + 15, 2, 13 - y / 2, "#fff", 'rx="1" opacity=".6"'),
        brush: () =>
          r(9.500, y + 19, 5, 20 - y, "#cc9f5f") +
          r(8, y + 15.500, 8, 3.800, "#a5adb7") +
          d(`M12 ${y}C17 ${y + 6} 18.500 ${y + 11} 16 ${y + 16}H8C5.500 ${y + 11} 7 ${y + 6} 12 ${y}z`, c, edge),
        chalk: () =>
          r(6, y + 5, 12, 34 - y, c, 'rx="3"' + edge) +
          r(6, 27, 12, 12, "#eceee8", light ? 'stroke="#8f98a3" stroke-width=".8"' : "") +
          [[8.500, 9], [11, 13], [14, 17], [10, 18]].map(([a, b]) => `<circle cx="${a}" cy="${y + b}" r=".9" fill="${light ? "#8f98a3" : "#fff"}" opacity=".6"/>`).join(""),
        neon: () =>
          r(3, y, 18, 38 - y, c, 'rx="9" opacity=".16"') +
          r(5.500, y + 2.500, 13, 33 - y, c, 'rx="6.500" opacity=".28"') +
          r(8.500, y + 5, 7, 28 - y, c, 'rx="3.500"' + edge) +
          r(11, y + 8, 2, 21 - y, "#fff", 'rx="1" opacity=".9"') +
          r(6.500, 32, 11, 7, "#59636e", 'rx="1"'),
        fade: () =>
          `<circle cx="12" cy="${y + 3.500}" r="3.300" fill="${c}"${edge}/>` +
          r(11.200, y + 7, 1.600, 4, c) +
          r(8.800, y + 10.500, 6.400, 4, "#3d454f", 'rx="1"') +
          r(7.500, y + 13.500, 9, 25.500 - y, "#98a0ab", 'rx="2"') +
          r(13.500, y + 13.500, 3, 25.500 - y, "#6d7580", 'rx="1.500"') +
          r(10, y + 18, 4, 4, c, edge),
      }[t];
    return (
      '<svg aria-hidden="true" class="penpic" viewBox="0 0 24 44">' + body() + (on ? '<path d="M3 41h18v3H3z" fill="#1e68df"/>' : "") + "</svg>"
    );
  }
  function penBoxBuild() {
    const show = !box.hidden && pen3.pin,
      v = penTall();
    penBox3.hidden = !show;
    if (!show) return;
    const at = penArea(),
      right = box.offsetLeft + box.offsetWidth / 2 > at.x + at.w / 2,
      raw = color.hidden ? penColor() : color.value,
      rgb = (c) => [1, 3, 5].map((i) => parseInt(c.slice(i, i + 2), 16)),
      // 很接近常用色的，就當成那個顏色，避免出現兩支幾乎一樣的筆
      now = penColors.find(([c]) => Math.hypot(...rgb(c).map((n, i) => n - rgb(raw)[i])) < 60)?.[0] ?? raw,
      wheel = penBtn(
        "pencil wheel",
        '<svg aria-hidden="true" viewBox="0 0 18 18">' +
          ["#e62828", "#fac800", "#28b446", "#1ea0dc", "#2846dc", "#be32c8"]
            .map((c, i) => {
              const a = ((i * 60 - 90) * Math.PI) / 180,
                b = a + Math.PI / 3;
              return `<path d="M9 9L${9 + 8 * Math.cos(a)} ${9 + 8 * Math.sin(a)}A8 8 0 0 1 ${9 + 8 * Math.cos(b)} ${9 + 8 * Math.sin(b)}z" fill="${c}"/>`;
            })
            .join("") +
          `<circle cx="9" cy="9" r="3.800" fill="${now}" stroke="#fff"/></svg>`,
        "自己選顏色",
        () => {
          const c = document.createElement("input");
          c.type = "color";
          c.value = now;
          c.oninput = () => penPaint(c.value);
          c.click();
        },
      );
    // 平常只放常用色，按「更多」展開全部
    const usual = ["#000000", "#e61e1e", "#1e5ae6", "#14aa3c", "#ffd200", "#ffffff"],
      list = pen3.more
        ? penColors
        : [
            ...usual.map((c) => penColors.find((x) => x[0] === c)),
            ...(usual.includes(now) ? [] : [penColors.find((x) => x[0] === now) || [now, "目前的顏色"]]),
          ],
      rows = Math.ceil((list.length + 1) / 2),
      kind = penFree.includes(mode) ? mode : pen3.stroke,
      wide = pen3.size + 6;
    penBox3.className = v ? "v" : "h";
    penBox3.style.maxHeight = at.h + "px";
    penBox3.style.maxWidth = at.w + "px";
    penBox3.style.setProperty("--pw", wide + "px");
    penBox3.style.setProperty("--ph", v ? limit((at.h - (wide + 8) * 3 - 98) / rows, 26, wide + 10) + "px" : wide + 10 + "px");
    penBox3.replaceChildren(
      penBtn("close", "✕", "收起彩筆盒", () => (penKeep("pin", false), penBuild())),
      ...penFree.map((t) => {
        const b = penBtn("tb kind", penShape(t, (settings[t] || settings.pen)[0], mode === t), penNames[t], () => penTool(t));
        b.setAttribute("aria-pressed", mode === t);
        return b;
      }),
      penSep(),
      ...list.map(([c, n]) => {
        const b = penBtn("pencil", penShape(kind, c, c === now), n, () => penPaint(c));
        b.setAttribute("aria-pressed", c === now);
        return b;
      }),
      wheel,
      penBtn("more", pen3.more ? "收合 ▴" : "更多 ▾", pen3.more ? "只留常用顏色" : "顯示全部顏色", () => {
        penKeep("more", !pen3.more);
        penBoxBuild();
      }),
    );
    // 放在工具列旁邊，對齊「彩筆盒」按鈕
    const b = penRefs.box,
      w = penBox3.offsetWidth,
      h = penBox3.offsetHeight,
      x = v ? (right ? box.offsetLeft - w - 6 : box.offsetLeft + box.offsetWidth + 6) : box.offsetLeft + b.offsetLeft - box.scrollLeft,
      y = v
        ? box.offsetTop + b.offsetTop - box.scrollTop
        : box.offsetTop + box.offsetHeight / 2 > at.y + at.h / 2
          ? box.offsetTop - h - 6
          : box.offsetTop + box.offsetHeight + 6;
    penBox3.style.left = limit(x, at.x, Math.max(at.x, at.x + at.w - w)) + "px";
    penBox3.style.top = limit(y, at.y, Math.max(at.y, at.y + at.h - h)) + "px";
  }
  const penArea = () => {
    const s = E("stage");
    return { x: s.offsetLeft + 6, y: s.offsetTop + 6, w: s.offsetWidth - 12, h: s.offsetHeight - 12 };
  };
  function penPlace() {
    if (box.hidden) return;
    const a = penArea(),
      v = penTall();
    box.style.maxWidth = a.w + "px";
    box.style.maxHeight = a.h + "px";
    // 固定排兩排；放不下時按鈕先縮小，真的太矮才多排
    const full = () => (v ? box.scrollHeight > box.clientHeight + 1 : box.scrollWidth > box.clientWidth + 1);
    let n = 2,
      b = pen3.size;
    const least = matchMedia("(pointer:coarse)").matches ? 30 : 22,
      set = () => (box.style.setProperty("--pc", n), box.style.setProperty("--pb", b + "px"));
    set();
    while (full() && b > least) (b -= 1), set();
    if (v) while (full() && n < 6) (n += 1), set();
    else if (full()) (b = pen3.size), set(); // 手機橫排改成左右滑動
    const w = a.w - box.offsetWidth,
      h = a.h - box.offsetHeight,
      [x, y] = {
        right: [w - (E("stage").offsetWidth - E("stage").clientWidth), 0],
        left: [0, 0],
        top: [w / 2, 0],
        bottom: [w / 2, h],
        free: [pen3.at[0] * w, pen3.at[1] * h],
      }[pen3.dock];
    box.style.left = a.x + limit(x, 0, Math.max(0, w)) + "px";
    box.style.top = a.y + limit(y, 0, Math.max(0, h)) + "px";
    penBoxBuild();
  }
  function penDrag(e) {
    if (e.target.closest("button") || e.button) return;
    e.preventDefault();
    const grip = e.currentTarget,
      a = penArea(),
      dx = e.clientX - box.offsetLeft,
      dy = e.clientY - box.offsetTop;
    grip.setPointerCapture(e.pointerId);
    grip.onpointermove = (m) => {
      const w = Math.max(1, a.w - box.offsetWidth),
        h = Math.max(1, a.h - box.offsetHeight),
        x = limit(m.clientX - dx - a.x, 0, w),
        y = limit(m.clientY - dy - a.y, 0, h);
      pen3.tall = penTall();
      pen3.dock = "free";
      pen3.at = [x / w, y / h];
      box.style.left = a.x + x + "px";
      box.style.top = a.y + y + "px";
      penBoxBuild();
    };
    grip.onpointerup = grip.onpointercancel = () => {
      grip.onpointermove = grip.onpointerup = null;
      for (const k of ["tall", "dock", "at"]) penKeep(k, pen3[k]);
    };
  }
  penSync = () => {
    if (box.hidden || !penRefs.box) return;
    const c = penAccent(),
      off = mode === "read";
    if (penFree.includes(mode)) pen3.stroke = mode;
    if (!off) pen3.last = mode;
    for (const t of ["pen", "light", "text", "num", "erase", "rub", "select", ...penShapes]) {
      const b = penRefs[t],
        html = t === "pen" || t === "light" ? penShape(t, settings[t][0], false) : svg3(t, pen3.fill && FILLS.includes(t), c);
      if (b.innerHTML !== html) b.innerHTML = html;
      b.setAttribute("aria-pressed", mode === t);
    }
    penRefs.pause.textContent = off ? "開始" : "暫停";
    penRefs.pause.classList.toggle("go", off);
    penRefs.pause.title = off ? "繼續畫圖" : "暫停畫圖，去捲動或操作頁面";
    penRefs.pause.setAttribute("aria-label", penRefs.pause.title);
    penRefs.fill.setAttribute("aria-pressed", pen3.fill);
    penRefs.lines.forEach((b, i) => {
      b.innerHTML = '<svg aria-hidden="true" viewBox="0 0 22 22">' + line3(c, ["none", "3 4", "0.1 4"][i]) + "</svg>";
      b.setAttribute("aria-pressed", pen3.line === i);
    });
    const set = settings[mode] || settings[pen3.stroke];
    penRefs.slide.max = set[1].length - 1;
    penRefs.slide.value = set[1].indexOf(settings[mode] ? +weight.value : set[2]);
    penRefs.undo.disabled = E("undoEdit").disabled;
    penRefs.redo.disabled = E("redoEdit").disabled;
    penRefs.box.innerHTML = penShape(pen3.stroke, (settings[pen3.stroke] || settings.pen)[0], false) + "<span>彩筆盒</span>";
    penRefs.box.setAttribute("aria-pressed", pen3.pin);
    penBoxBuild();
  };
  penShow = (on) => {
    box.hidden = !on;
    if (on) penBuild();
    else penBox3.hidden = true;
  };
  E("penBox").onclick = E("palette").onclick = () => {
    const on = box.hidden;
    penShow(on);
    if (on) penTool(pen3.last);
    else tool("read");
  };
  color.addEventListener("input", () => penSync());
  new ResizeObserver(() => penPlace()).observe(E("stage"));


  // ----- 列印中心：左邊設定、右邊即時預覽，可直接列印或存成 PDF -----
  // sizes：每頁 [寬, 高] 毫米。回傳每張紙的大小與各頁位置，預覽和輸出共用
  function printPlan(o, sizes) {
    const paper = (land) => {
        const [a, b] = o.sheet || PAPERS[o.paper];
        return land ? [b, a] : [a, b];
      },
      sheets = [];
    if (o.kind === "size") {
      sizes.forEach(([w, h], n) => {
        const land = o.dir === "auto" ? w > h : o.dir === "l",
          [W, H] = o.paper === "same" ? [w, h] : paper(land),
          m = o.paper === "same" ? 0 : o.margin,
          fit = Math.min((W - m * 2) / w, (H - m * 2) / h),
          k = { fit, real: 1, less: Math.min(1, fit), rate: o.rate / 100 }[o.scale];
        sheets.push({ W, H, cells: [{ n, k, x: (W - w * k) / 2, y: (H - h * k) / 2, w: w * k, h: h * k }] });
      });
      return sheets;
    }
    const book = o.kind === "book",
      n = book ? 2 : o.each,
      m = o.margin,
      first = sizes[0],
      grids = { 2: [[1, 2], [2, 1]], 4: [[2, 2]], 6: [[2, 3], [3, 2]], 9: [[3, 3]], 16: [[4, 4]] }[n],
      best = [];
    for (const land of book ? [true] : o.dir === "auto" ? [false, true] : [o.dir === "l"])
      for (const [c, r] of book ? [[2, 1]] : grids) {
        const [W, H] = paper(land),
          cw = (W - m * 2) / c,
          ch = (H - m * 2) / r;
        best.push({ W, H, c, cw, ch, k: Math.min(cw / first[0], ch / first[1]) });
      }
    const g = best.reduce((a, b) => (b.k > a.k + 1e-6 ? b : a));
    let order = sizes.map((_, i) => i);
    if (book) {
      const N = Math.ceil(sizes.length / 4) * 4;
      order = [];
      for (let i = 0; i < N / 4; i++) {
        const four = [N - 1 - i * 2, i * 2, i * 2 + 1, N - 2 - i * 2];
        order.push(...(o.right ? [four[1], four[0], four[3], four[2]] : four));
      }
    }
    const pad = book ? 0 : 1.2;
    order.forEach((id, i) => {
      if (i % n === 0) sheets.push({ W: g.W, H: g.H, cells: [], boxes: [] });
      const s = sheets.at(-1),
        x = m + ((i % n) % g.c) * g.cw,
        y = m + Math.floor((i % n) / g.c) * g.ch;
      s.boxes.push([x, y, g.cw, g.ch]);
      if (id >= sizes.length) return;
      const [w, h] = sizes[id],
        k = Math.min((g.cw - pad * 2) / w, (g.ch - pad * 2) / h);
      s.cells.push({ n: id, k, x: x + (g.cw - w * k) / 2, y: y + (g.ch - h * k) / 2, w: w * k, h: h * k });
    });
    return sheets;
  }
  // 超出紙張的長度（毫米）
  const printOver = (s) => {
    const c = s.cells[0];
    return c && !s.boxes ? [Math.max(0, c.w - s.W), Math.max(0, c.h - s.H)] : [0, 0];
  };
  async function printMake(o, list) {
    const pp = list.map((i) => (o.notes ? pages[i] : { ...pages[i], marks: pages[i].marks.filter((m) => m.field) })),
      out = await PDF.create(),
      mm3 = 72 / 25.4,
      flat = o.grey || o.light,
      pics = [],
      sizes = [];
    let items;
    if (flat)
      await eachCanvas(
        async (c, i, v) => {
          const g = c.getContext("2d");
          if (o.grey) {
            const a = g.getImageData(0, 0, c.width, c.height),
              d = a.data;
            for (let j = 0; j < d.length; j += 4)
              d[j] = d[j + 1] = d[j + 2] = 0.3 * d[j] + 0.59 * d[j + 1] + 0.11 * d[j + 2];
            g.putImageData(a, 0, 0);
          }
          if (o.light) {
            g.fillStyle = "#ffffff59";
            g.fillRect(0, 0, c.width, c.height);
          }
          pics.push(await out.embedJpg(c.toDataURL("image/jpeg", 0.94)));
          sizes.push([v.width / mm3, v.height / mm3]);
        },
        3,
        pp,
      );
    else {
      items = await placer(out, [...pp.keys()], pp);
      pp.forEach((_, i) => sizes.push(items.get(i).size));
    }
    for (const s of printPlan(o, sizes)) {
      const pg = out.addPage([s.W * mm3, s.H * mm3]);
      for (const c of s.cells) {
        const at = [c.x * mm3, (s.H - c.y - c.h) * mm3, c.w * mm3, c.h * mm3];
        if (flat) pg.drawImage(pics[c.n], { x: at[0], y: at[1], width: at[2], height: at[3] });
        else items.get(c.n).draw(pg, ...at);
      }
      if (o.border && s.boxes)
        for (const [x, y, w, h] of s.boxes)
          pg.drawRectangle({ x: x * mm3, y: (s.H - y - h) * mm3, width: w * mm3, height: h * mm3, borderWidth: 0.45, borderColor: PDFLib.grayscale(0.65) });
    }
    // 告訴印表機視窗不要再縮放一次
    const view = out.catalog.getOrCreateViewerPreferences();
    view.setPrintScaling("None");
    if (o.kind === "book") view.setDuplex("DuplexFlipShortEdge");
    return out.save();
  }
  async function printTint(data, o) {
    const lib = await import("./pdf.min.mjs"),
      d = await lib.getDocument({ data, isEvalSupported: false, useSystemFonts: true, cMapUrl: new URL("cmaps/", document.baseURI).href, cMapPacked: true }).promise,
      out = await PDF.create();
    try {
      for (let i = 1; i <= d.numPages; i++) {
        await step(i - 1, d.numPages, "處理第 " + i + " / " + d.numPages + " 張");
        const p = await d.getPage(i),
          v = p.getViewport({ scale: 1 }),
          k = Math.min(3, Math.sqrt(16e6 / (v.width * v.height))),
          c = mk(v.width * k, v.height * k);
        await until(p.render({ canvasContext: c.getContext("2d"), viewport: p.getViewport({ scale: k }) }).promise);
        inkFx(c, o);
        out.addPage([v.width, v.height]).drawImage(await out.embedJpg(c.toDataURL("image/jpeg", 0.94)), { x: 0, y: 0, width: v.width, height: v.height });
        c.width = 0;
        p.cleanup();
      }
    } finally {
      d.destroy();
    }
    out.catalog.getOrCreateViewerPreferences().setPrintScaling("None");
    return out.save();
  }
  // 交給瀏覽器的列印視窗；不支援時改成下載
  function printSend(data) {
    E("printer3")?.remove();
    const file = new Blob([data], { type: "application/pdf" }),
      phone = matchMedia("(pointer:coarse)").matches && innerWidth < 1000;
    if (phone || navigator.pdfViewerEnabled === false) {
      download(file, base() + "_列印.pdf");
      say("已存成列印版 PDF，請打開後列印。");
      return;
    }
    const f = document.createElement("iframe"),
      url = URL.createObjectURL(file);
    f.id = "printer3";
    f.title = "列印";
    f.style.cssText = "position:fixed;right:0;bottom:0;width:1px;height:1px;border:0;opacity:0";
    f.onload = () =>
      setTimeout(() => {
        try {
          f.contentWindow.focus();
          f.contentWindow.print();
          say("已開啟列印視窗。請選同樣的紙張，縮放選「實際大小」或 100%。");
        } catch {
          download(file, base() + "_列印.pdf");
          say("這個瀏覽器不能直接列印，已改存成 PDF。");
        }
      }, 400);
    f.src = url;
    document.body.append(f);
  }
  // ----- 安裝版：每張紙畫成圖交給 Windows 印表機，不經過瀏覽器的列印視窗 -----
  function hostPrint(data, o) {
    return new Promise((done, fail) => {
      let go2 = null;
      const old = heardPrint;
      heardPrint = (kind, x) => {
        if (kind === "next") go2?.();
        else if (kind === "done") {
          heardPrint = old;
          x ? fail(Error(x)) : done();
        } else old?.(kind, x);
      };
      const tell = (s) => new Promise((ok) => ((go2 = ok), hostK.postMessage(s)));
      (async () => {
        const lib = await import("./pdf.min.mjs"),
          d = await lib.getDocument({ data, isEvalSupported: false, useSystemFonts: true, cMapUrl: new URL("cmaps/", document.baseURI).href, cMapPacked: true }).promise;
        try {
          await tell("print:start:" + [o.printer, (source.name || "Leafold PDF").replace(/[\r\n]/g, " "), o.copies, o.collate ? 1 : 0, o.grey ? 0 : 1, o.duplex].join("\n"));
          for (let i = 1; i <= d.numPages; i++) {
            await step(i - 1, d.numPages, "送到印表機 " + i + " / " + d.numPages);
            const p = await d.getPage(i),
              v = p.getViewport({ scale: 1 }),
              // 300 dpi，很大的紙再降一點
              k = Math.min(300 / 72, 9000 / Math.max(v.width, v.height), Math.sqrt(36e6 / (v.width * v.height))),
              c = mk(v.width * k, v.height * k),
              g = c.getContext("2d");
            g.fillStyle = "#fff";
            g.fillRect(0, 0, c.width, c.height);
            await until(p.render({ canvasContext: g, viewport: p.getViewport({ scale: k }), intent: "print" }).promise);
            inkFx(c, o);
            const pic = c.toDataURL("image/jpeg", 0.95);
            c.width = 0;
            p.cleanup();
            await until(tell("print:page:" + ((v.width * 25.4) / 72).toFixed(2) + "," + ((v.height * 25.4) / 72).toFixed(2) + "," + pic.slice(pic.indexOf(",") + 1)));
          }
          await step(1, 1, "正在列印…");
          hostK.postMessage("print:go");
        } finally {
          d.destroy();
        }
      })().catch((e) => {
        heardPrint = old;
        hostK.postMessage("print:stop");
        fail(e);
      });
    });
  }
  function inkFx(c, o) {
    const g = c.getContext("2d");
    if (o.grey) {
      const a = g.getImageData(0, 0, c.width, c.height),
        d = a.data;
      for (let j = 0; j < d.length; j += 4) d[j] = d[j + 1] = d[j + 2] = 0.3 * d[j] + 0.59 * d[j + 1] + 0.11 * d[j + 2];
      g.putImageData(a, 0, 0);
    }
    if (o.light) {
      g.fillStyle = "#ffffff59";
      g.fillRect(0, 0, c.width, c.height);
    }
  }
  const POSTERS = { grid: "指定張數", width: "指定寬度", "297,420": "A3", "420,594": "A2", "594,841": "A1", "841,1189": "A0", "393,545": "四開", "545,787": "對開", "787,1092": "全開" };
  on("print3", () => {
    if (!cur()?.view) return;
    const seg = (id, list) => "<div class=seg3 id=" + id + ">" + list.map(([v, n], i) => "<button type=button data-v=" + v + " aria-pressed=" + !i + ">" + n + "</button>").join("") + "</div>",
      radio = (name, v, text, on) => "<label class=pick3><input type=radio name=" + name + " value=" + v + (on ? " checked" : "") + "> " + text + "</label>",
      tick = (id, text, on, tip = "") => "<label class=pick3" + (tip ? " title='" + tip + "'" : "") + "><input id=" + id + " type=checkbox" + (on ? " checked" : "") + "> " + text + "</label>";
    let kind = "size",
      at = 0,
      turn = 0,
      timer,
      want = null,
      info = null, // 目前這台印表機的紙張與功能
      memo = {};
    try {
      memo = JSON.parse(localStorage.getItem("pdf-print")) || {};
    } catch {}
    memo.by ||= {};
    popup(
      "列印",
      "<div id=printSet class='two3 printBox'><div id=pTop>" +
        (hostK
          ? "<div id=pHost><label class=who3>印表機<select id=pWho disabled><option value=''>正在尋找印表機…</option></select></label><button type=button id=pProp disabled title='打開印表機原廠的設定視窗，可調整裝訂、紙匣等'>印表機內容…</button><label class=num9>份數<input id=pCopies type=number min=1 max=999 value=1></label>" +
            tick("pCollate", "逐份列印", true, "印多份時，一份印完再印下一份") +
            "</div>"
          : "") +
        "<div class=picks3>" +
        tick("grey", "黑白") +
        tick("saveInk", "省墨水") +
        tick("pNotes", "印出註記", true) +
        (hostK ? "" : "<small>印表機、份數和雙面，按「列印」後在瀏覽器的視窗選。</small>") +
        "</div></div><div id=pLeft><fieldset><legend>要列印的頁面</legend><div class=picks3>" +
        radio("pRange", "all", "全部", !picked.size) +
        radio("pRange", "one", "目前這頁") +
        radio("pRange", "some", "頁面", picked.size) +
        "<input id=pText aria-label=頁碼 placeholder='例如 1, 3, 5-8' autocomplete=off></div><details id=pMore><summary>更多選項</summary><div class=cols3><label>奇偶頁<select id=pOdd><option value=all>全部都印</option><option value=odd>只印奇數頁</option><option value=even>只印偶數頁</option></select></label><label class=line3><input id=pBack type=checkbox> <span>從最後一頁印起</span></label></div></details></fieldset>" +
        "<fieldset><legend>大小與排法</legend>" +
        seg("pKind", [["size", "大小"], ["tile", "海報"], ["many", "多頁"], ["book", "小冊子"]]) +
        "<div id=pSize class=picks3>" +
        radio("pScale", "fit", "符合紙張", true) +
        radio("pScale", "real", "實際大小") +
        radio("pScale", "less", "只縮小太大的頁面") +
        radio("pScale", "rate", "自訂比例") +
        "<span id=pRateBox hidden><input id=pRate type=number min=10 max=400 value=100 aria-label=比例> %</span></div>" +
        "<div id=pMany hidden class=cols3><label>每張放幾頁<select id=layout3><option>2</option><option>4</option><option>6</option><option>9</option><option>16</option></select></label><label class=line3><input id=border3 type=checkbox checked> <span>裁切框線</span></label></div>" +
        "<div id=pBook hidden><label class=line3><input id=pRight type=checkbox> <span>右邊裝訂（直書、由右往左讀）</span></label><small>雙面列印時選「短邊翻」，對摺後頁序就會正確。</small></div>" +
        "<div id=pTile hidden><div class=cols3><label>成品大小<select id=pBy>" +
        Object.entries(POSTERS).map(([v, n]) => '<option value="' + v + '">' + n + "</option>").join("") +
        "</select></label><label id=pColsBox>橫排幾張<input id=pCols type=number min=1 max=20 value=2></label><label id=pRowsBox>直排幾張<input id=pRows type=number min=1 max=20 value=2></label><label id=pWideBox hidden>成品寬度（公分）<input id=pWide type=number min=10 max=600 value=100></label><label>重疊（毫米）<input id=pLap type=number min=0 max=40 value=10></label></div><div class=picks3>" +
        tick("pMark", "裁切與塗膠線", true) +
        tick("pNoT", "編號", true) +
        "<button type=button id=pTileMore>更多海報設定…</button></div></div>" +
        "<div class='cols3 trio'><label>方向<select id=pDir><option value=auto>自動</option><option value=p>直向</option><option value=l>橫向</option></select></label><label id=pMarginBox>四周留白（毫米）<input id=pMargin type=number min=0 max=40 value=5></label>" +
        (hostK ? "<label id=pDuoBox>雙面<select id=pDuo><option value=one>單面</option><option value=long>雙面，長邊翻</option><option value=short>雙面，短邊翻</option></select></label>" : "") +
        "</div></fieldset></div>" +
        "<div id=printView><small id=pDoc></small><div id=printWrap><canvas id=printPic></canvas></div><div id=printNav><button type=button id=pPrev aria-label=上一張>‹</button><input id=pSlide type=range min=0 value=0 aria-label=選擇第幾張><button type=button id=pNext aria-label=下一張>›</button></div><b id=pNo role=status></b><label id=pPaper>紙張<select id=size3></select></label><p id=pWarn hidden></p></div></div>",
      async () => {
        const o = read();
        if (!hostK) return printSend(await output());
        if (!E("pWho").value) throw Error("沒有可用的印表機。可以先按「存成 PDF」。");
        // 顏色交給最後一步處理，文字才會清楚
        await hostPrint(await output({ grey: false, light: false }), {
          printer: E("pWho").value,
          copies: Math.round(num("pCopies", 1, 999, 1)),
          collate: E("pCollate").checked,
          duplex: E("pDuo").value,
          grey: o.grey,
          light: o.light,
        });
        keepSet();
        tellK("已送到印表機「" + E("pWho").value + "」。");
      },
      hostK ? "列印" : "列印…",
    );
    const set = E("printSet"),
      pics = new Map(),
      sizes = new Map(),
      val = (n) => set.querySelector("[name=" + n + "]:checked").value,
      num = (id, a, b, d) => {
        const v = parseFloat(E(id).value);
        return Number.isFinite(v) ? limit(v, a, b) : d;
      },
      // 紙張選單：先放常用的，印表機自己的其他紙張接在後面
      fillPaper = (keep) => {
        const pick = E("size3"),
          near = ([a, b]) => info?.papers?.map((p) => [p, Math.max(Math.abs(Math.min(p[1], p[2]) - a), Math.abs(Math.max(p[1], p[2]) - b))]).sort((x, y) => x[1] - y[1])[0],
          used = new Set(),
          list = [];
        for (const [k, s] of Object.entries(PAPERS)) {
          const q = near(s);
          if (info?.papers?.length && !(q && q[1] <= (/K$/.test(k) ? 6 : 3))) continue;
          if (q && q[1] <= 6) used.add(q[0]);
          const [w, h] = q && q[1] <= 6 ? [Math.min(q[0][1], q[0][2]), Math.max(q[0][1], q[0][2])] : s;
          list.push(Object.assign(new Option(k, k), { mm: k in { A4: 1, A3: 1, A5: 1, A6: 1, B4: 1, B5: 1, B6: 1 } ? s : [w, h] }));
        }
        pick.replaceChildren(...list);
        const rest = (info?.papers || []).filter((p) => !used.has(p) && Math.min(p[1], p[2]) > 50);
        if (rest.length) {
          const g = document.createElement("optgroup");
          g.label = "這台印表機的其他紙張";
          g.append(...rest.slice(0, 80).map((p) => Object.assign(new Option(p[0], "@" + p[0]), { mm: [Math.min(p[1], p[2]), Math.max(p[1], p[2])] })));
          pick.append(g);
        }
        pick.append(Object.assign(new Option("和 PDF 一樣大", "same"), { mm: null }));
        for (const v of [keep, "A4"]) if (v && [...pick.options].some((x) => x.value === v)) return (pick.value = v);
        pick.selectedIndex = 0;
      },
      read = () => ({
        kind,
        paper: E("size3").value,
        sheet: E("size3").selectedOptions[0]?.mm || null,
        dir: E("pDir").value,
        scale: val("pScale"),
        rate: num("pRate", 10, 400, 100),
        margin: num("pMargin", 0, 40, 5),
        each: +E("layout3").value,
        border: kind === "many" && E("border3").checked,
        right: E("pRight").checked,
        grey: E("grey").checked,
        light: E("saveInk").checked,
        notes: E("pNotes").checked,
      }),
      poster = () => {
        const by = E("pBy").value,
          [w, h] = by.includes(",") ? by.split(",").map(Number) : [num("pWide", 10, 600, 100) * 10, 0],
          o = read();
        return {
          paper: o.paper,
          sheet: o.sheet,
          dir: o.dir,
          by: by.includes(",") ? "size" : by,
          w,
          h,
          cols: Math.round(num("pCols", 1, 20, 2)),
          rows: Math.round(num("pRows", 1, 20, 2)),
          margin: Math.max(3, o.margin),
          overlap: num("pLap", 0, 40, 10),
          fx: "none",
          fill: false,
          mark: E("pMark").checked,
          no: E("pNoT").checked,
          guide: false,
          back: true,
        };
      },
      chosen = () => {
        const r = val("pRange");
        let a = pages.map((_, i) => i);
        if (r === "one") a = [pos];
        if (r === "some") {
          const s = pageSet(E("pText").value);
          if (!s) throw Error("頁碼格式不正確，請輸入 1 到 " + pages.length + "，例如 1, 3, 5-8。");
          a = [...s].sort((x, y) => x - y);
        }
        const odd = E("pOdd").value;
        if (odd !== "all") a = a.filter((i) => (i % 2 === 0) === (odd === "odd"));
        if (!a.length) throw Error("沒有符合條件的頁面。");
        return E("pBack").checked ? a.reverse() : a;
      },
      output = async (more) => {
        const o = { ...read(), ...more };
        if (kind !== "tile") return printMake(o, chosen());
        const data = await tileMake(poster(), chosen());
        // 海報要黑白或省墨水時，再處理一次
        return o.grey || o.light ? printTint(data, o) : data;
      },
      sizeOf = async (i) => {
        if (!sizes.has(i)) sizes.set(i, await joinSize(pages[i]));
        return sizes.get(i);
      },
      keepSet = () => {
        const name = E("pWho")?.value;
        if (name) {
          memo.last = name;
          memo.by[name] = { paper: E("size3").value, duo: E("pDuo").value, grey: E("grey").checked };
        } else memo.web = { paper: E("size3").value, grey: E("grey").checked };
        try {
          localStorage.setItem("pdf-print", JSON.stringify(memo));
        } catch {}
      };
    fillPaper(memo.web?.paper);
    E("pText").value = pageText(picked.size ? picked : new Set(pages.keys()));
    // 「存成 PDF」放在「列印」旁邊
    const save = document.createElement("button");
    save.type = "button";
    save.id = "pSave";
    save.textContent = "存成 PDF";
    save.onclick = () =>
      work(async () => {
        download(await output(), base() + "_列印.pdf");
      });
    E("accept3").before(save);
    panel.addEventListener(
      "close",
      () => {
        save.remove();
        heardPrint = null;
      },
      { once: true },
    );
    if (hostK) {
      const who = E("pWho"),
        ask = () => {
          info = null;
          E("pProp").disabled = true;
          hostK.postMessage("print:info:" + who.value);
        };
      heardPrint = (what, x) => {
        if (!set.isConnected) return;
        if (what === "list") {
          who.replaceChildren(...x.printers.map((n) => new Option(n, n)));
          who.disabled = !x.printers.length;
          if (!x.printers.length) {
            who.append(new Option("這台電腦沒有安裝印表機", ""));
            return later();
          }
          who.value = x.printers.includes(memo.last) ? memo.last : x.first || x.printers[0];
          ask();
        } else if (what === "info" && x.printer === who.value) {
          E("pProp").disabled = !!x.bad;
          info = x.bad ? null : x;
          const m = memo.by[x.printer] || {},
            own = x.now && Object.entries(PAPERS).find(([, s]) => Math.abs(s[0] - Math.min(x.now.w, x.now.h)) <= 3 && Math.abs(s[1] - Math.max(x.now.w, x.now.h)) <= 3)?.[0];
          fillPaper(m.paper || own);
          // 第一次用這台印表機：有和文件一樣大的紙就用那種
          if (!m.paper)
            sizeOf(pos).then(([a, b]) => {
              const hit = [...E("size3").options].find((q) => q.mm && Math.abs(q.mm[0] - Math.min(a, b)) <= 3 && Math.abs(q.mm[1] - Math.max(a, b)) <= 3);
              if (hit && set.isConnected && who.value === x.printer) ((E("size3").value = hit.value), later());
            });
          const two = E("pDuo");
          for (const q of two.options) q.disabled = q.value !== "one" && !x.duplex;
          two.value = x.duplex ? m.duo || x.now?.duplex || "one" : "one";
          two.title = x.duplex ? "" : "這台印表機沒有回報自動雙面功能";
          if ("grey" in m) E("grey").checked = m.grey;
          else E("grey").checked = x.color === false;
          if (x.bad) E("pNo").textContent = "這台印表機目前無法使用。";
          later();
        } else if (what === "prop") {
          // 在原廠視窗改過的紙張、份數、雙面，帶回這裡
          const n = x.now;
          E("pCopies").value = n.copies;
          E("pCollate").checked = n.collate;
          E("grey").checked = !n.color;
          if (info?.duplex) E("pDuo").value = n.duplex;
          const hit = [...E("size3").options].find((q) => q.mm && Math.abs(q.mm[0] - Math.min(n.w, n.h)) <= 3 && Math.abs(q.mm[1] - Math.max(n.w, n.h)) <= 3);
          if (hit) E("size3").value = hit.value;
          later();
        }
      };
      who.onchange = ask;
      on("pProp", () => hostK.postMessage("print:prop:" + who.value));
      hostK.postMessage("print:list");
    }
    // 雙面或多份時，算出真正會用幾張紙
    const paperUse = (n) => {
      if (!hostK) return "";
      const two = E("pDuo").value !== "one",
        c = Math.round(num("pCopies", 1, 999, 1));
      return two || c > 1 ? "，用 " + (two ? Math.ceil(n / 2) : n) * c + " 張紙" : "";
    };
    async function preview() {
      const t = ++turn,
        o = read(),
        live = () => t === turn && set.isConnected;
      let list;
      E("pSize").hidden = kind !== "size";
      E("pMany").hidden = kind !== "many";
      E("pBook").hidden = kind !== "book";
      E("pTile").hidden = kind !== "tile";
      const by = E("pBy").value;
      E("pColsBox").hidden = E("pRowsBox").hidden = by !== "grid";
      E("pWideBox").hidden = by !== "width";
      const same = E("size3").querySelector("[value=same]");
      same.disabled = kind !== "size";
      if (same.selected && same.disabled) {
        E("size3").value = [...E("size3").options].some((q) => q.value === "A4") ? "A4" : E("size3").options[0].value;
        Object.assign(o, read());
      }
      E("pDir").disabled = kind === "book" || o.paper === "same";
      E("pMarginBox").hidden = o.paper === "same" || (kind === "size" && ["real", "rate"].includes(o.scale));
      E("pRateBox").hidden = o.scale !== "rate";
      E("pWarn").hidden = true;
      try {
        list = chosen();
      } catch (e) {
        E("pNo").textContent = e.message;
        E("accept3").disabled = save.disabled = true;
        return;
      }
      E("accept3").disabled = save.disabled = false;
      if (kind === "tile") {
        const i = want !== null && list.includes(want) ? want : list[0],
          pic = await tilePicture(o.notes ? pages[i] : { ...pages[i], marks: [] }, 1000);
        if (!live()) return;
        const q = poster(),
          a = pic.width / pic.height;
        if (q.by === "size" && a > 1) [q.w, q.h] = [q.h, q.w];
        const L = tilePlan(q, a),
          total = L.tiles.length * list.length;
        E("printPic").style.filter = o.grey ? "grayscale(1)" : "";
        tilePreview(E("printPic"), L, pic, q, "all");
        E("pDoc").textContent = "成品約 " + (Math.min(L.w, L.W) / 10).toFixed(1) + " × " + (Math.min(L.h, L.H) / 10).toFixed(1) + " 公分";
        E("pNo").textContent = "每頁拼 " + L.tiles.length + " 張" + (L.land ? "橫" : "直") + "的紙" + (list.length > 1 ? "，共 " + total + " 張" : "");
        E("printNav").hidden = true;
        return;
      }
      const all = [];
      for (const i of list) all.push(await sizeOf(i));
      if (!live()) return;
      const sheets = printPlan(o, all);
      if (want !== null) {
        const k = sheets.findIndex((s) => s.cells.some((c) => list[c.n] === want));
        if (k >= 0) at = k;
        want = null;
      }
      at = limit(at, 0, sheets.length - 1);
      const s = sheets[at];
      for (const c of s.cells) {
        const key = list[c.n] + (o.notes ? "" : "x");
        if (pics.has(key)) continue;
        if (pics.size > 40) pics.clear();
        const p = pages[list[c.n]],
          im = await tilePicture(o.notes ? p : { ...p, marks: [] }, s.cells.length > 4 ? 420 : 900);
        if (!live()) return;
        pics.set(key, im);
      }
      const c = E("printPic"),
        [ox, oy] = printOver(s),
        // 內容比紙大時，把超出的部分也畫出來並變暗
        VW = s.W + ox,
        VH = s.H + oy,
        k = Math.min(760 / VW, 760 / VH),
        g = c.getContext("2d"),
        X = ox / 2,
        Y = oy / 2;
      c.width = Math.round(VW * k);
      c.height = Math.round(VH * k);
      g.imageSmoothingQuality = "high";
      g.scale(k, k);
      g.fillStyle = "#fff";
      g.fillRect(X, Y, s.W, s.H);
      c.style.filter = o.grey ? "grayscale(1)" : "";
      for (const q of s.cells) {
        const im = pics.get(list[q.n] + (o.notes ? "" : "x"));
        if (im) g.drawImage(im, X + q.x, Y + q.y, q.w, q.h);
      }
      if (o.light) {
        g.fillStyle = "#ffffff59";
        g.fillRect(X, Y, s.W, s.H);
      }
      if (o.border && s.boxes) {
        g.strokeStyle = "#999";
        g.lineWidth = 0.4;
        for (const [x, y, w, h] of s.boxes) g.strokeRect(X + x, Y + y, w, h);
      }
      if (kind === "book") {
        g.strokeStyle = "#8aa";
        g.lineWidth = 0.4;
        g.setLineDash([3, 2]);
        g.beginPath();
        g.moveTo(s.W / 2, 0);
        g.lineTo(s.W / 2, s.H);
        g.stroke();
        g.setLineDash([]);
      }
      const cut = ox > 0.5 || oy > 0.5;
      if (cut) {
        g.fillStyle = "#1c2b40a6";
        g.beginPath();
        g.rect(0, 0, VW, VH);
        g.rect(X, Y, s.W, s.H);
        g.fill("evenodd");
        g.strokeStyle = "#d6336c";
        g.lineWidth = 1.4 / k;
        g.strokeRect(X, Y, s.W, s.H);
      }
      const r = (n) => Math.round(n),
        q = s.cells[0],
        doc3 = q && all[q.n];
      E("pDoc").textContent =
        (doc3 ? "文件 " + r(doc3[0]) + " × " + r(doc3[1]) + " 毫米　→　" : "") +
        "紙張 " + (o.paper === "same" ? "" : o.paper.replace("@", "") + " ") + r(s.W) + " × " + r(s.H) + " 毫米";
      E("pNo").textContent =
        "第 " + (at + 1) + " / " + sheets.length + (kind === "book" ? " 面" : " 張") + (q ? "，縮放 " + r(q.k * 100) + "%" : "，空白") + paperUse(sheets.length);
      E("pSlide").max = sheets.length - 1;
      E("pSlide").value = at;
      E("printNav").hidden = sheets.length < 2;
      E("pPrev").disabled = !at;
      E("pNext").disabled = at === sheets.length - 1;
      const w = E("pWarn");
      w.hidden = !cut;
      if (cut)
        w.textContent =
          "變暗的部分印不出來：" +
          [ox > 0.5 && "左右共超出 " + r(ox) + " 毫米", oy > 0.5 && "上下共超出 " + r(oy) + " 毫米"].filter(Boolean).join("，") +
          "。可改選「符合紙張」、換大一點的紙，或用「海報」分成多張。";
    }
    const later = () => {
      clearTimeout(timer);
      timer = setTimeout(
        () =>
          preview().catch((e) => {
            console.warn(e);
            if (set.isConnected) E("pNo").textContent = "無法產生這頁的預覽。";
          }),
        90,
      );
    };
    for (const b of E("pKind").children)
      b.onclick = () => {
        kind = b.dataset.v;
        if (kind === "book" && info?.duplex) E("pDuo").value = "short";
        for (const x of E("pKind").children) x.setAttribute("aria-pressed", x === b);
        later();
      };
    set.querySelectorAll("[name=pRange]").forEach(
      (x) =>
        (x.onchange = () => {
          if (x.value === "some") setTimeout(() => E("pText").select(), 120);
        }),
    );
    E("pText").onfocus = () => {
      set.querySelector("[name=pRange][value=some]").checked = true;
      later();
    };
    set.addEventListener("input", later);
    set.addEventListener("change", later);
    E("pPrev").onclick = () => (at--, later());
    E("pNext").onclick = () => (at++, later());
    E("pSlide").oninput = () => ((at = +E("pSlide").value), later());
    on("pTileMore", () => {
      panel.close();
      E("tile3").click();
    });
    want = pos;
    later();
  });


  // ----- 寬螢幕版面：快速存取列、分組功能區、文件分頁、左側圖示欄、底部檢視列 -----
  const left3 = E("left3"),
    quick3 = E("quick3"),
    tabs3 = document.querySelector("#modes .tabs"),
    wide3 = matchMedia("(min-width:1000px) and (min-height:501px)"),
    // 每組的按鈕，加 ! 的是大按鈕，其餘每三個排一欄
    GROUPS3 = {
      art: [["工具", "read select pick edit!"], ["文字", "text! box note phraseBtn"], ["標示與測量", "light! under strike pen shapeBtn measureBtn"], ["清除", "erase rub"], ["插入與填寫", "insert! sign form tickBtn link"], ["查閱", "notes3 swap3 attach3"]],
      draw: [["工具", "read select"], ["筆", "pen! light! brush chalk neon fade"], ["圖形與印章", "shapeBtn2! num sealBtn"], ["清除", "erase rub wipeInk"], ["教具與背景", "rulerBtn geometry gridBtn boardBtn white2 black2 grab project2"], ["工具列", "palette!"]],
      organize: [["插入", "insert3! photo3 copy3 replace3"], ["整理", "turn3! move3 cut"], ["裁剪", "crop! batch trim size31"], ["版面", "join2! half quarter3 join4 gutter3 toc3"], ["拆分", "split! extract odd"]],
      classroom: [["投影", "project! white freeze curtain"], ["題目", "snip! autoQ bank"], ["答案", "mask! reveal resetMask"], ["朗讀與標音", "speak zhuyin qr3"], ["指示", "laser! fade spot magnify measureBtn2"], ["課堂", "timer3! random3 penBox pair3 clock"]],
      publish: [["儲存", "project3!"], ["掃描檔", "ocr3! whiten3"], ["列印", "print3! tile3 merge3"], ["保護與比對", "redact! lock3 diff3 unlock3 black flatten"], ["標示", "stamp waterPic"], ["匯出", "word3! pngs jpg ppt excel md"]],
    },
    wrap3 = (name, kids) => {
      const g = document.createElement("div"),
        row = document.createElement("div"),
        cap = document.createElement("small");
      g.className = "grp";
      cap.textContent = name;
      g.title = name;
      row.append(...kids);
      g.append(row, cap);
      return g;
    },
    via3 = (name, d, run, cls = "") => {
      const b = document.createElement("button");
      b.type = "button";
      b.className = "only3 " + cls;
      b.title = name;
      b.setAttribute("aria-label", name);
      b.innerHTML = icon(d) + "<span>" + name + "</span>";
      b.onclick = run;
      return b;
    },
    press3 = (id) => () => E(id).click();
  for (const [id, list] of Object.entries(GROUPS3)) {
    const bar = E(id),
      done = list.map(([name, keys]) =>
        wrap3(
          name,
          keys
            .split(" ")
            .map((k) => {
              const id = k.replace("!", ""),
                b = bar.querySelector('[data-tool="' + id + '"],#' + id);
              if (id !== k) b?.classList.add("big");
              return b;
            })
            .filter(Boolean),
        ),
      );
    bar.append(...done);
  }
  // 「檔案」開啟選單，「檢視」是寬螢幕才有的功能分頁
  const fileTab = via3("檔案", "", () => {
      const r = fileTab.getBoundingClientRect();
      context({ clientX: r.left, clientY: r.bottom, preventDefault() {} }, group("檔案", "file")[1]);
    }),
    // 只有寬螢幕才有的分頁：常用、檢視
    wideTab = (id, name) => {
      const b = via3(name, "", () => {
        const folded = desk.classList.contains("fold");
        if (b.classList.contains("active")) return fold(!folded);
        if (folded) fold(false);
        pickTab(id);
      });
      b.dataset.panel = id;
      return b;
    },
    mainTab = wideTab("main3", "常用"),
    viewTab = wideTab("view3", "檢視"),
    main3 = document.createElement("div"),
    view3 = document.createElement("div"),
    ICON3 = {
      find: "M10 4a6 6 0 1 0 .1 0M14.500 14.500 20 20",
      wide: "M3 4v16M21 4v16M6 12h12M9 9l-3 3 3 3M15 9l3 3-3 3",
      page: "M5 3h14v18H5ZM9 8l3-3 3 3M9 16l3 3 3-3M12 5v14",
      rail: "M4 4h6v7H4ZM4 14h6v6H4ZM14 5h6M14 9h4M14 15h6M14 19h4",
      mark: "M7 4h10v16l-5-4-5 4Z",
      layer: "M3 9l9-5 9 5-9 5ZM3 14l9 5 9-5",
      open: "M3 19V5h6l2 3h9v3M3 19l3-8h16l-3 8Z",
      save: "M4 4h13l3 3v13H4ZM8 4v5h8V4M7 20v-7h10v7",
      help: "M12 3a9 9 0 1 0 .1 0M9.500 9.500q0-2.500 2.500-2.500t2.500 2.300q0 1.700-2.500 2.700v1.500M12 17h.1",
      book: "M12 6C9 4 6 4 3 5v14c3-1 6-1 9 1 3-2 6-2 9-1V5c-3-1-6-1-9 1ZM12 6v14",
      keys: "M2 6h20v12H2ZM6 10h1m3 0h1m3 0h1m3 0h1M7 14h10",
    };
  for (const [el, id] of [
    [main3, "main3"],
    [view3, "view3"],
  ]) {
    el.className = "bar";
    el.id = id;
    el.hidden = true;
  }
  tabs3.prepend(fileTab, mainTab);
  tabs3.append(viewTab);
  E("tools3").append(main3, view3);
  // 復原與開啟：寬螢幕在快速存取列只顯示圖示
  for (const [id, sign, name] of [["undoEdit", "↶", "上一步"], ["redoEdit", "↷", "下一步"]]) {
    E(id).innerHTML = "<i>" + sign + "</i><span> " + name + "</span>";
    E(id).setAttribute("aria-label", name);
  }
  E("openBtn").innerHTML = icon(ICON3.open) + "<span>" + E("openBtn").textContent + "</span>";
  E("openBtn").title = "開啟 PDF（Ctrl+O）";
  // 左上角的儲存與另存：跟著原本的按鈕一起能按或不能按
  const quickOf = (id, name, d, key) => {
      const b = via3(name, d, press3(id)),
        real = E(id),
        same = () => {
          b.disabled = real.disabled;
          b.hidden = real.hidden;
        };
      b.id = id + "8";
      b.title = name + (key ? "（" + key + "）" : "");
      b.setAttribute("aria-label", name);
      new MutationObserver(same).observe(real, { attributes: true, attributeFilter: ["disabled", "hidden"] });
      same();
      return b;
    },
    save8 = quickOf("keep3", "儲存", "M4 4h13l3 3v13H4ZM8 4v6h8V4M7 20v-7h10v7", "Ctrl+S"),
    saveAs8 = quickOf("saveEdit", "另存 PDF", "M12 20H4V4h13l3 3v4M8 4v6h8V4M7 20v-7h5M15 20l1-3 5-5 2 2-5 5Z");
  const print8 = via3("列印", paths.print3, press3("print3")),
    // 和原本工具按鈕同步按下狀態的捷徑
    tool8 = (t, name, cls = "") => {
      const real = E("tools3").querySelector('[data-tool="' + t + '"]'),
        b = via3(name || real.textContent, paths[t], () => real.click(), cls),
        same = () => b.setAttribute("aria-pressed", real.getAttribute("aria-pressed") === "true");
      new MutationObserver(same).observe(real, { attributes: true, attributeFilter: ["aria-pressed"] });
      same();
      return b;
    },
    go8 = (id, name, cls = "", d = paths[id]) => via3(name, d, press3(id), cls),
    handles3 = [tool8("read", "手形"), tool8("select", "選取")],
    seek8 = via3("搜尋", ICON3.find, press3("find3")),
    clip8 = via3("附件", paths.attach3, press3("attach3"));
  clip8.id = "clip8";
  E("prevEdit").before(via3("第一頁", "M18 5l-7 7 7 7M7 5v14", () => go(0), "end3"));
  E("nextEdit").after(via3("最後一頁", "M6 5l7 7-7 7M17 5v14", () => go(pages.length - 1), "end3"));
  // 搬動的都是同一組按鈕，窄螢幕和投影時放回原位
  const home3 = ["menu31", "railBtn", "bookmarks", "layers", "readMode", "find3", "help31", "undoEdit", "redoEdit", "openBtn", "keep3", "saveEdit", "toolSearch", "fold3"].map((id) => {
    const el = E(id),
      mark = document.createComment(id);
    el.before(mark);
    return [el, mark];
  });
  main3.append(
    wrap3("頁面", [
      go8("insert3", "插入頁面", "big"),
      go8("join2", "兩頁拼一頁", "big"),
      go8("turn3", "旋轉"),
      go8("half", "切成兩頁"),
      tool8("crop"),
      go8("copy3", "複製頁"),
      go8("trim", "去白邊"),
      go8("cut", "刪除此頁"),
    ]),
    wrap3("編輯", [tool8("edit", "編輯內容", "big"), tool8("text"), tool8("light"), tool8("under", "下底線"), go8("sign", "簽名"), go8("insert", "插入圖片"), tool8("erase"), go8("palette", "筆盒")]),
    wrap3("上課", [go8("project", "全螢幕投影", "big"), tool8("mask"), go8("reveal", "揭曉一題"), go8("zhuyin", "注音")]),
    wrap3("轉換與保護", [go8("ocrBar", "OCR", "big", paths.ocr3), go8("word3", "匯出 Word", "", paths.word3), go8("other", "壓縮", "", "M4 8h14l-4-4M20 16H6l4 4"), go8("tile3", "分割列印"), go8("redact", "永久塗黑")]),
  );
  view3.append(
    wrap3("閱讀", [go8("readMode", "閱讀模式", "big", ICON3.book), go8("project", "全螢幕投影", "big")]),
    wrap3("尋找", [go8("find3", "搜尋文字", "big", ICON3.find), go8("swap3", "尋找並取代"), go8("notes3", "註記清單")]),
    wrap3("頁面大小", [go8("fitEdit", "適合寬度", "", ICON3.wide), go8("whole", "整頁", "", ICON3.page)]),
    wrap3("側邊面板", [go8("railBtn", "頁面縮圖", "", ICON3.rail), go8("bookmarks", "書籤", "", ICON3.mark), go8("attach3", "附件"), go8("layers", "物件清單", "", ICON3.layer)]),
    wrap3("說明", [E("help31"), go8("deskhelp", "操作說明", "", ICON3.help), go8("guide8", "圖文教學", "", paths.note)]),
  );
  // 記住上次用的分頁；只有寬螢幕才有的分頁，離開寬螢幕時先換成一般分頁
  let away3 = "main3";
  try {
    const t = localStorage.getItem("pdf-tab");
    if (t && E(t)?.matches("#tools3 .bar")) away3 = t;
  } catch {}
  tabs3.addEventListener("click", (e) => {
    const t = e.target.closest("[data-panel]")?.dataset.panel;
    try {
      if (t) localStorage.setItem("pdf-tab", t);
    } catch {}
  });
  // 功能區放不下時，從右邊的群組開始把小按鈕縮成只有圖示
  const squeeze = () => {
    const bar = E("tools3").querySelector(".bar:not([hidden])");
    if (!bar || !desk.classList.contains("wide")) return;
    const groups = [...bar.querySelectorAll(".grp")];
    for (const g of groups) g.classList.remove("tight");
    for (const g of groups.reverse()) {
      if (bar.scrollWidth <= bar.clientWidth) break;
      if (g.querySelector("button:not(.big):not([hidden])")) g.classList.add("tight");
    }
  };
  const seen8 = new ResizeObserver(squeeze);
  for (const b of E("tools3").querySelectorAll(".bar")) seen8.observe(b);
  // 第一列右側：常用選單直接攤開，不必先按「☰」
  const menus3 = document.createElement("div"),
    drop3 = (name, key, d, title = name) => {
      const b = via3(name, d, () => {
        const r = b.getBoundingClientRect();
        context({ clientX: r.left, clientY: r.bottom + 2, preventDefault() {} }, group(title, key)[1]);
      });
      b.title = title;
      b.setAttribute("aria-haspopup", "menu");
      b.insertAdjacentHTML("beforeend", "<i aria-hidden=true>▾</i>");
      return b;
    };
  menus3.id = "menus3";
  menus3.append(
    drop3("編輯", "edit", paths.edit),
    drop3("插入", "insert", "M12 5v14M5 12h14"),
    drop3("工具", "tools", "M20.500 7.500a5 5 0 0 1-6.700 5L7 19.300a1.900 1.900 0 0 1-2.700-2.700l6.800-6.800a5 5 0 0 1 6.200-6.500L14.500 6l.6 2.900 2.900.6Z"),
    drop3("轉檔", "convert", "M4 8h14l-4-4M20 16H6l4 4", "轉檔與匯出"),
    go8("ocrBar", "OCR", "", paths.ocr3),
    go8("readMode", "閱讀模式", "", ICON3.book),
    via3("尋找", "M10 4a6 6 0 1 0 .1 0M15 15l5 5", () => ask4()),
    go8("help31", "快捷鍵", "short", ICON3.keys),
    go8("deskhelp", "操作說明", "short", ICON3.help),
  );
  ["#d9480f", "#2b8a3e", "#1971c2", "#9c36b5", "#0b7285", "#a86500", "#364fc7", "#495057", "#c2255c"].forEach((c, i) =>
    menus3.children[i].style.setProperty("--c", c),
  );
  menus3.children[6].title = "尋找工具（Ctrl+K）";
  E("modes").append(menus3);
  // 放不下時只留圖示
  new ResizeObserver(() => {
    const row = E("modes");
    menus3.classList.remove("mini");
    if (row.scrollWidth > row.clientWidth) menus3.classList.add("mini");
  }).observe(E("modes"));
  const quickHome = document.createComment("quick"),
    tabHome = document.createComment("tabs"),
    ver3 = document.createElement("small");
  quick3.before(quickHome);
  tabs3.before(tabHome);
  ver3.id = "ver3";
  ver3.textContent = desk.querySelector(".brand").textContent;
  E("base").append(ver3);
  // 最上面一列：圖示、檔案分頁、尋找工具、深淺色
  const glass = document.createElement("div");
  glass.id = "glass";
  glass.innerHTML = '<img src="icon192.png" alt="">';
  E("desk").querySelector(":scope>.strip").after(glass);
  layout3 = () => {
    const show8 = desk.classList.contains("projection"),
      on = wide3.matches && !show8;
    if (on === desk.classList.contains("wide")) return;
    desk.classList.toggle("wide", on);
    if (on) {
      glass.append(E("docs"), E("toolSearch"), E("theme9"));
      quick3.append(E("menu31"), E("openBtn"), save8, saveAs8, print8, E("undoEdit"), E("redoEdit"));
      left3.append(...handles3, E("railBtn"), E("bookmarks"), clip8, E("layers"), seek8);
      // 快速按鈕、功能分頁和另存放在同一列，文件分頁在功能區下面
      E("modes").prepend(quick3, tabs3, menus3, E("keep3"), E("saveEdit"), E("fold3"));
      view3.lastChild.firstChild.prepend(E("help31"));
      if (away3) pickTab(away3);
      away3 = "";
    } else {
      const now = tabs3.querySelector(".active")?.dataset.panel;
      if (now === "main3" || now === "view3") {
        away3 = now;
        pickTab(show8 ? "classroom" : "art");
      }
      E("editTools").after(E("docs"));
      quickHome.after(quick3);
      tabHome.after(tabs3);
      for (const [el, mark] of [...home3].reverse()) mark.after(el);
    }
  };
  E("help31").innerHTML = icon(ICON3.keys) + "<span>快捷鍵</span>";
  wide3.addEventListener("change", () => {
    layout3();
    if (doc) show();
  });
  // 等工具圖示都加好再排版
  queueMicrotask(() => {
    layout3();
    if (doc) show();
  });


  // ----- 閱讀模式：底色與自動捲動 -----
  const LOOK8 = [["", "底色：白"], ["warm", "底色：護眼"], ["dark", "底色：夜間"]],
    look8 = (k) => {
      const at = Math.max(0, LOOK8.findIndex((x) => x[0] === k));
      E("rdView").dataset.look = LOOK8[at][0];
      E("rdLook").textContent = LOOK8[at][1];
      E("rdLook").setAttribute("aria-pressed", at > 0);
      try {
        localStorage.setItem("pdf-reader-look", LOOK8[at][0]);
      } catch {}
      return at;
    };
  let auto8 = 0;
  E("rdLook").onclick = () => look8(LOOK8[(look8(E("rdView").dataset.look) + 1) % 3][0]);
  try {
    look8(localStorage.getItem("pdf-reader-look") || "");
  } catch {}
  const stop8 = () => {
    cancelAnimationFrame(auto8);
    auto8 = 0;
    E("rdAuto").textContent = "▶ 自動捲動";
    E("rdAuto").setAttribute("aria-pressed", false);
    E("rdSpeed").hidden = true;
  };
  E("rdAuto").onclick = () => {
    if (auto8) return stop8();
    if (E("rdAll").getAttribute("aria-pressed") !== "true") E("rdAll").click();
    const v = E("rdView");
    E("rdAuto").textContent = "❚❚ 停止捲動";
    E("rdAuto").setAttribute("aria-pressed", true);
    E("rdSpeed").hidden = false;
    let last = 0,
      y = v.scrollTop,
      idle = 0;
    const run = (t) => {
      if (E("reader").hidden || E("rdAll").getAttribute("aria-pressed") !== "true") return stop8();
      const dt = last ? Math.min(100, t - last) : 0;
      last = t;
      // 手動捲動後從新的位置繼續
      if (Math.abs(v.scrollTop - y) > 3) y = v.scrollTop;
      const max = v.scrollHeight - v.clientHeight;
      if (max > 0) {
        y = Math.min(max, y + (dt * (+E("rdSpeed").value * 9)) / 1000);
        v.scrollTop = y;
        idle = y >= max ? idle + dt : 0;
        if (idle > 1200) return stop8();
      }
      auto8 = requestAnimationFrame(run);
    };
    auto8 = requestAnimationFrame(run);
  };


  // ----- 真正的全螢幕：工具列收起，點畫面翻頁（投影與閱讀模式共用） -----
  const bars9 = [
      { root: desk, on: () => desk.classList.contains("projection") && E("reader").hidden, top: E("editTools"), foot: E("base") },
      { root: E("reader"), on: () => E("reader").classList.contains("full9"), top: E("rdTop"), foot: E("rdBottom") },
    ],
    now9 = () => bars9.find((b) => b.on()),
    set9 = (b, up, down) => {
      b.root.classList.toggle("top9", up);
      b.root.classList.toggle("foot9", down);
    };
  for (const b of bars9) {
    const c = document.createElement("div"),
      add9 = (label, path, fn) => {
        const x = document.createElement("button");
        x.title = label;
        x.setAttribute("aria-label", label);
        x.innerHTML = icon(path);
        x.onclick = fn;
        c.append(x);
      };
    c.className = "corner9";
    b.tip = document.createElement("div");
    b.tip.className = "tip9";
    b.tip.setAttribute("role", "status");
    if (b.root === desk)
      add9("筆盒", "M4 20l1-4L16 5l3 3L8 19ZM14 7l3 3", () => E("palette").click());
    add9("顯示或隱藏工具列", "M4 6h16M4 12h16M4 18h16", () => {
      b.pin = !b.root.classList.contains("top9");
      set9(b, b.pin, b.pin);
    });
    b.root.append(c, b.tip);
  }
  let hush9, idle9;
  function tip9(text, ms = 1100) {
    const b = now9();
    if (!b) return;
    b.tip.textContent = text;
    b.tip.classList.add("on");
    clearTimeout(hush9);
    hush9 = setTimeout(() => bars9.forEach((x) => x.tip.classList.remove("on")), ms);
  }
  function full9(on) {
    for (const b of bars9) {
      b.pin = false;
      set9(b, false, false);
      b.tip.classList.remove("on");
    }
    if (on)
      tip9(
        matchMedia("(pointer:coarse)").matches
          ? "點左半邊上一頁、右半邊下一頁。" + (innerWidth > 800 ? "左下角" : "左上角") + "可打開工具列。"
          : "點左半邊上一頁、右半邊下一頁。滑鼠移到最上或最下會出現工具列，按 Esc 退出。",
        4500,
      );
  }
  document.addEventListener(
    "pointermove",
    (e) => {
      const b = now9();
      if (!b || e.pointerType !== "mouse") return;
      b.root.classList.add("stir9");
      clearTimeout(idle9);
      idle9 = setTimeout(() => bars9.forEach((x) => x.root.classList.remove("stir9")), 2500);
      if (b.pin || e.buttons || !E("fly3").hidden || document.querySelector("dialog[open]")) return;
      const up = b.root.classList.contains("top9"),
        down = b.root.classList.contains("foot9"),
        y = e.clientY,
        H = innerHeight;
      set9(
        b,
        y <= (up ? b.top.offsetHeight + 24 : 5),
        y >= H - (down ? b.foot.offsetHeight + 24 : 6),
      );
    },
    true,
  );
  // 工具列因觸控或左下角按鈕打開時，點頁面先收起，不翻頁
  function shut9() {
    const b = now9();
    if (!b?.pin) return false;
    b.pin = false;
    set9(b, false, false);
    return true;
  }
  function turn9(d) {
    const to = hop(d);
    if (to < 0) return tip9("已經是第一頁");
    if (to >= pages.length) return tip9("已經是最後一頁");
    go(to);
    tip9(to + 1 + " / " + pages.length);
  }
  let down9 = null,
    swipe9 = 0,
    wheel9 = 0;
  const free9 = () =>
      desk.classList.contains("projection") && !locked && ["read", "laser"].includes(mode),
    skip9 = (t) => t.closest?.("button,a,input,textarea,select,[contenteditable],#float3,#penbox3,#lens");
  stage.addEventListener("pointerdown", (e) => (down9 = e.isPrimary ? [e.clientX, e.clientY] : null), true);
  stage.addEventListener("click", (e) => {
    if (!free9() || skip9(e.target) || e.timeStamp - swipe9 < 500) return;
    if (!down9 || Math.hypot(e.clientX - down9[0], e.clientY - down9[1]) > 8) return;
    if (shut9()) return;
    // 點到答案遮罩就揭曉那一題
    if (ink.contains(e.target) || e.target === ink) {
      const i = hit(...point(e)),
        p = cur();
      if (i >= 0 && p.marks[i].type === "mask" && !p.marks[i].hidden) {
        change({ ...p, marks: p.marks.map((m, n) => (n === i ? { ...m, hidden: true } : m)) });
        paint();
        controls();
        return;
      }
    }
    turn9(e.clientX < innerWidth / 2 ? -1 : 1);
  });
  let touch9 = null;
  stage.addEventListener(
    "touchstart",
    (e) => (touch9 = e.touches.length === 1 ? [e.touches[0].clientX, e.touches[0].clientY] : null),
    { passive: true },
  );
  stage.addEventListener("touchend", (e) => {
    if (!touch9 || !free9() || skip9(e.target) || stage.scrollWidth > stage.clientWidth + 2) return;
    const x = e.changedTouches[0].clientX - touch9[0],
      y = e.changedTouches[0].clientY - touch9[1];
    touch9 = null;
    if (Math.abs(x) < 45 || Math.abs(x) < Math.abs(y) * 1.4) return;
    swipe9 = e.timeStamp;
    turn9(x < 0 ? 1 : -1);
  });
  // 滾輪翻頁：頁面還能捲就先捲，到頂端或底端再滾才換頁
  let push9 = 0,
    moved9 = 0,
    last9 = 0,
    used9 = false;
  async function roll9(d) {
    const to = hop(d),
      full = desk.classList.contains("projection");
    if (to < 0 || to >= pages.length) {
      if (full) turn9(d);
      return;
    }
    pos = to;
    if (full) tip9(to + 1 + " / " + pages.length);
    await show();
    // 往下從新頁開頭看起，往上則接到前一頁的底部
    if (pos === to) stage.scrollTop = d > 0 ? 0 : stage.scrollHeight;
  }
  stage.addEventListener(
    "wheel",
    (e) => {
      if (see === "all" || !doc || locked || typing || trimC || e.buttons || e.ctrlKey || e.metaKey || e.shiftKey || skip9(e.target)) return;
      const y = e.deltaY * (e.deltaMode === 1 ? 40 : e.deltaMode === 2 ? 400 : 1),
        room = stage.scrollHeight - stage.clientHeight;
      if (!y || Math.abs(y) < Math.abs(e.deltaX)) return;
      // 觸控板一次滑動會送出很多小量，停手前只換一頁
      if (e.timeStamp - last9 > 150 || Math.abs(y) >= 60) used9 = false;
      last9 = e.timeStamp;
      if (room > 2 && (y > 0 ? stage.scrollTop < room - 2 : stage.scrollTop > 2)) {
        push9 = 0;
        moved9 = e.timeStamp;
        return;
      }
      e.preventDefault();
      // 剛換頁或觸控板慣性還在滑時，不要一次跳過好幾頁
      if (used9 || e.timeStamp - wheel9 < 280) return;
      push9 = Math.sign(push9) === Math.sign(y) ? push9 + y : y;
      const glide = room > 2 && e.timeStamp - moved9 < 250;
      if (Math.abs(push9) < (glide ? 240 : 40)) return;
      push9 = 0;
      used9 = Math.abs(y) < 60;
      wheel9 = e.timeStamp;
      roll9(y > 0 ? 1 : -1);
    },
    { passive: false },
  );
  // 顯示卡重設（更新驅動、睡眠喚醒、接投影機等）會清空畫布，恢復後重畫
  let wake9;
  document.addEventListener(
    "contextrestored",
    () => {
      clearTimeout(wake9);
      wake9 = setTimeout(() => {
        if (!doc || locked || typing) return;
        if (!E("reader").hidden) rdShow();
        else show();
      }, 150);
    },
    true,
  );

  // ----- 首頁：推薦工具、釘選與尋找工具 -----
  // [按鈕 id 或 tool:名稱, 名稱, 說明, 色系, 是否要先開檔, 搜尋用別名]
  // 匯出 Word：直接用目前打開的文件，在原畫面轉好就下載
  on("word3", () => {
    if (!doc || locked) return;
    endType();
    let chosen,
      look = "layout";
    popup(
      "匯出 Word",
      "<div class=withSide>" +
        sideHtml +
        "<div><p id=wordFile></p><div id=wordLook class=seg3><button data-v=layout aria-pressed=true>可以編輯<small>保留版面、文字和表格</small></button><button data-v=image aria-pressed=false>和原檔一樣<small>每頁一張圖，不能改字</small></button></div><p>直接用目前打開的內容，包含註記、刪頁和裁剪，不用重新選檔。</p><p>掃描檔會自動辨識文字。沒有框線的表格和複雜算式可能會跑掉，請核對。</p></div></div>",
      async () => {
        const list = [...chosen()].sort((a, b) => a - b).map((n) => pages[n]),
          f = new File([await make(list)], base() + ".pdf", { type: "application/pdf" });
        let r;
        try {
          r = await PdfWord.make(f, {
            look,
            how: "auto",
            until,
            say: (t) => {
              if (job && !job.off) E("jobText").textContent = "正在轉換" + t;
            },
            read: (image, label) =>
              until(
                PdfOcr.read(image, (t) => {
                  if (job && !job.off) E("jobText").textContent = label + "，" + t;
                }),
              ),
          });
        } finally {
          PdfOcr.close();
        }
        download(r.blob, base() + ".docx");
        tellK(
          "已匯出 Word，共 " + r.pages + " 頁" +
            (r.tables ? "、" + r.tables + " 個表格" : "") +
            (r.ocr ? "。其中 " + r.ocr + " 頁是掃描檔，請核對文字" : "") + "。",
        );
      },
      "匯出 Word",
    );
    E("wordFile").textContent = "檔案：" + (docs[active].disk?.name || source.name);
    segment("wordLook", (v) => (look = v));
    chosen = sidePick(null, true);
  });
  // 頁面是否本來就有文字；看不見的 OCR 文字層也算
  async function hasWords(list) {
    const lib = await import("./pdf.min.mjs"),
      d = await until(
        lib.getDocument({ data: await make(list), isEvalSupported: false, cMapUrl: new URL("cmaps/", document.baseURI).href, cMapPacked: true }).promise,
      );
    let n = 0;
    try {
      for (let i = 1; i <= d.numPages; i++) {
        const text = (await until((await d.getPage(i)).getTextContent())).items.map((x) => x.str || "").join("");
        if (text.replace(/\s/g, "").length > 20 && !text.includes("\ufffd")) n++;
      }
    } finally {
      await d.destroy();
    }
    return n > d.numPages / 2;
  }
  const list4 = [
      ["join2", "兩頁拼一頁", "A4 拼 B4 · A3 · 8K", "page", 1, "合併 併頁 b4 講義 縮印"],
      ["insert3", "合併 PDF", "接上另一份檔案 · 空白頁", "page", 1, "插入 頁面 檔案 加頁"],
      ["tool:edit", "編輯內容", "改原本的文字 · 圖片", "mark", 1, "修改 改字 編輯"],
      ["palette", "筆盒", "六種筆 · 圖形 · 印章", "mark", 1, "畫筆 螢光筆 重點 毛筆 粉筆"],
      ["print3", "列印", "先看預覽 · 小冊子", "out", 1, "列印中心 印表機 每張多頁"],
      ["quickOcr", "OCR 辨識", "掃描檔、照片轉文字", "scan", 0, "文字辨識 掃描 辨識 取字"],
      ["word3", "PDF 轉 Word", "保留版面 · 可改字", "turn", 1, "匯出 doc docx 轉檔 轉換 文書"],
      ["quickConvert", "壓縮 PDF", "縮小檔案，方便寄送", "turn", 0, "壓縮與轉檔 瘦身 變小 轉檔"],
      ["project", "全螢幕投影", "點畫面翻頁 · 遮答案", "teach", 1, "上課 投影 簡報"],
      ["redact", "永久塗黑", "姓名 · 電話 · 個資", "safe", 1, "遮蔽 個資 隱私"],
      ["photoGo", "拍照掃描", "裁邊 · 拉正 · 去陰影", "scan", 0, "拍照變掃描檔 手機 相機 掃描"],
      ["imgPdf", "圖片轉 PDF", "支援多張照片", "turn", 0, "照片 jpg png"],
      ["newBlank", "空白文件", "A4 或 16:9 白板", "page", 0, "新增 白板"],
      ["split", "拆分", "一份拆成多份", "page", 1, "分割 切開"],
      ["extract", "擷取頁面", "只取其中幾頁", "page", 1, "抽出 部分"],
      ["turn3", "旋轉", "順逆時鐘 · 180°", "page", 1, "轉正 方向"],
      ["batch", "裁剪", "A4 · B4 · 16K 比例", "page", 1, "裁切 比例"],
      ["trim", "去白邊", "自動裁掉四周空白", "page", 1, "裁邊"],
      ["half", "切成兩頁", "左右或上下切開", "page", 1, "一頁分兩頁 對切"],
      ["quarter3", "切成四頁", "田字形，一次切好", "page", 1, "一頁分四頁 四格 通知單"],
      ["join4", "一張放四份", "同一頁排滿 · 裁切線", "page", 1, "四格 通知單 四份 四頁拼一張"],
      ["copy3", "複製頁", "同一份檔案內複製", "page", 1, "重複"],
      ["tool:text", "加文字", "直接在頁面上打字", "mark", 1, "打字 文字方塊"],
      ["tickBtn", "打勾", "✓ ✗ ○，對準方格", "mark", 1, "勾選 打叉 圈選 記號"],
      ["phraseBtn", "常用文字", "日期、評語點一下放上", "mark", 1, "片語 罐頭 日期"],
      ["attach3", "附件", "夾帶檔案、另存附件", "page", 1, "迴紋針 夾帶 attachment"],
      ["tool:under", "下底線", "沿著文字畫線", "mark", 1, "底線 畫線 畫重點"],
      ["swap3", "尋找並取代", "整份換掉同樣的字", "mark", 1, "取代 替換 改字 學年度"],
      ["notes3", "註記清單", "列出重點 · 可匯出", "mark", 1, "重點整理 螢光筆 論文"],
      ["tool:link", "超連結", "點了開網址或跳頁", "mark", 1, "網址 連結"],
      ["whiten3", "去除底色", "灰底、透字變白", "scan", 1, "去底 漂白 省墨 掃描"],
      ["sign", "簽名", "手寫或圖片", "mark", 1, "簽章"],
      ["tool:form", "填表單", "勾選 · 填寫欄位", "mark", 1, "表格"],
      ["stamp", "浮水印／頁碼", "頁首頁尾 · 編號", "mark", 1, "頁碼 浮水印"],
      ["tile3", "分割列印", "放大拼成海報", "out", 1, "海報 大圖"],
      ["merge3", "套印名單", "每人一份印上姓名", "out", 1, "合併列印 座號"],
      ["pngs", "轉成圖片", "每頁存成 PNG", "turn", 1, "png 圖檔"],
      ["tool:mask", "答案遮罩", "蓋住答案逐題揭曉", "teach", 1, "遮答案"],
      ["bank", "題庫與組卷", "框題目出考卷", "teach", 1, "考卷 題目"],
      ["zhuyin", "注音", "幫文字標注音", "teach", 1, "標音"],
      ["speak", "朗讀", "念出頁面文字", "teach", 1, "語音 唸"],
      ["qr3", "QR Code", "網址做成條碼", "teach", 1, "二維碼 連結"],
      ["lock3", "加密另存", "開啟時要輸入密碼", "safe", 1, "密碼 保護"],
      ["diffGo", "比對兩份 PDF", "標出新舊版不同的地方", "safe", 0, "比較 差異"],
    ].map(([id, name, note, hue, need, more]) => ({ id, name, note, hue, need, more })),
    best4 = 12,
    home4 = E("introEdit").querySelector(".quick"),
    more4 = {
      quickConvert: "M4 8h14l-4-4M20 16H6l4 4",
      quickOcr: "M3 3h4M3 3v4M21 3h-4M21 3v4M3 21h4M3 21v-4M21 21h-4M21 21v-4M7 8h10M12 8v9",
      photoGo: "M3 7h4l2-3h6l2 3h4v13H3ZM12 9.5a4 4 0 1 1-.1 0",
      imgPdf: "M3 5h18v14H3ZM4 18l5-6 4 4 3-3 4 4M15 9h.1",
      newBlank: "M5 3h10l4 4v14H5ZM12 10v7M8.5 13.5h7",
      diffGo: "M3 4h7v16H3ZM14 4h7v16h-7M5 8h3M5 12h3m8-4h3m-3 4h3m-3 4h3",
      palette: "M4 20l1-4L16 5l3 3L8 19ZM14 7l3 3",
    },
    pathOf4 = (t) =>
      more4[t.id] || paths[t.id.replace("tool:", "")] || "M5 2h10l4 4v16H5ZM14 2v5h5M8 12h8M8 16h6",
    btn4 = (t) =>
      t.id.startsWith("tool:")
        ? E("tools3").querySelector('[data-tool="' + t.id.slice(5) + '"]') ||
          desk.querySelector('[data-tool="' + t.id.slice(5) + '"]')
        : E(t.id);
  let pins4 = [],
    next4 = null,
    all4 = false;
  try {
    pins4 = JSON.parse(localStorage.getItem("pdf-pins") || "[]").map((id) => (id === "wordGo" ? "word3" : id)).filter((id) => list4.some((t) => t.id === id));
  } catch {}
  // 需要文件的工具：還沒開檔就先請使用者選檔，開好後接著打開工具
  function use4(t) {
    if (locked) return;
    if (t.need && !doc) {
      next4 = t;
      pickK();
      return;
    }
    const b = btn4(t),
      bar = b?.closest("#tools3 .bar");
    if (doc && bar) pickTab(bar.id);
    b?.click();
  }
  function after4() {
    const t = next4;
    next4 = null;
    if (t && doc && !locked) use4(t);
  }
  file.addEventListener("cancel", () => (next4 = null));
  E("startEdit").addEventListener("click", () => (next4 = null), true);
  const face4 = (t) => {
      const i = document.createElement("i"),
        b = document.createElement("b"),
        s = document.createElement("small"),
        go = document.createElement("em");
      i.className = "ic4";
      i.innerHTML = icon(pathOf4(t));
      b.textContent = t.name;
      s.textContent = t.note;
      go.textContent = t.need ? "選檔案開始" : "立即使用";
      return [i, b, s, go];
    },
    find4 = (q) => {
      q = q.trim().toLowerCase();
      if (!q) return [];
      const words = q.split(/\s+/),
        text = (t) => (t.name + " " + t.note + " " + t.more).toLowerCase();
      return list4
        .filter((t) => words.every((w) => text(t).includes(w)))
        .sort((a, b) => b.name.toLowerCase().includes(q) - a.name.toLowerCase().includes(q));
    };
  const bench4 = document.createElement("section");
  bench4.id = "bench4";
  bench4.innerHTML =
    '<label class="seek4">' +
    icon("M10 4a6 6 0 1 0 .1 0M15 15l5 5") +
    '<input id="seekHome4" type="search" placeholder="尋找工具，例如：拼 B4、塗黑、簽名" aria-label="尋找工具"></label><div id="pinBox4"><h2>已釘選的工具</h2><div id="pinList4"></div></div><div class="head4"><h2 id="headName4">推薦工具</h2><button id="allBtn4" aria-expanded="false">全部工具</button></div>';
  home4.before(bench4);
  bench4.append(home4);
  const cards4 = list4.map((t) => {
    const card = document.createElement("div"),
      // 不用先開檔的工具沿用原本的按鈕
      go = t.need ? document.createElement("button") : E(t.id),
      pin = document.createElement("button");
    card.className = "card4 hue-" + t.hue;
    go.classList.add("go4");
    go.replaceChildren(...face4(t));
    if (t.need) go.onclick = () => use4(t);
    pin.className = "pin4";
    pin.innerHTML = icon("M9 3h6l-1 6 4 4H6l4-4ZM12 13v8");
    pin.onclick = () => {
      pins4 = pins4.includes(t.id) ? pins4.filter((x) => x !== t.id) : [...pins4, t.id];
      try {
        localStorage.setItem("pdf-pins", JSON.stringify(pins4));
      } catch {}
      draw4();
    };
    card.append(go, pin);
    return { t, card, pin };
  });
  home4.replaceChildren(...cards4.map((c) => c.card));
  const none4 = document.createElement("p");
  none4.id = "none4";
  home4.after(none4);
  function draw4() {
    const q = E("seekHome4").value,
      hits = find4(q),
      chips = pins4.map((id) => {
        const t = list4.find((x) => x.id === id),
          b = document.createElement("button");
        b.className = "chip4 hue-" + t.hue;
        b.append(...face4(t).slice(0, 2));
        b.onclick = () => use4(t);
        return b;
      });
    if (!chips.length) {
      const p = document.createElement("p");
      p.textContent = "按卡片右上角的圖釘，把常用工具放在這裡。";
      chips.push(p);
    }
    E("pinList4").replaceChildren(...chips);
    E("pinBox4").hidden = !!q.trim();
    cards4.forEach(({ t, card, pin }, i) => {
      const on = pins4.includes(t.id);
      card.hidden = q.trim() ? !hits.includes(t) : !all4 && i >= best4;
      pin.setAttribute("aria-pressed", on);
      pin.title = on ? "取消釘選" : "釘選";
      pin.setAttribute("aria-label", pin.title + t.name);
    });
    E("headName4").textContent = q.trim() ? "搜尋結果" : all4 ? "全部工具" : "推薦工具";
    E("allBtn4").hidden = !!q.trim();
    E("allBtn4").textContent = all4 ? "只看推薦" : "全部工具（" + list4.length + "）";
    E("allBtn4").setAttribute("aria-expanded", all4);
    none4.textContent = q.trim() && !hits.length ? "找不到，換個說法試試，例如「合併」「裁剪」「密碼」。" : "";
  }
  E("allBtn4").onclick = () => {
    all4 = !all4;
    draw4();
  };
  E("seekHome4").oninput = draw4;
  E("seekHome4").onkeydown = (e) => {
    if (e.key !== "Enter" || e.isComposing) return;
    e.preventDefault();
    const t = find4(e.target.value)[0];
    if (t) use4(t);
  };
  draw4();
  // 開著文件時用 Ctrl+K 尋找工具
  const seek4 = document.createElement("dialog");
  seek4.id = "seek4";
  seek4.setAttribute("aria-label", "尋找工具");
  seek4.innerHTML =
    '<input id="seekIn4" type="search" placeholder="尋找工具，例如：旋轉、頁碼" aria-label="尋找工具"><div id="seekList4"></div>';
  desk.append(seek4);
  let at4 = 0;
  function rows4() {
    const q = E("seekIn4").value,
      hits = q.trim()
        ? find4(q)
        : [...pins4.map((id) => list4.find((t) => t.id === id)), ...list4.filter((t) => !pins4.includes(t.id))].slice(0, 9);
    at4 = Math.max(0, Math.min(at4, hits.length - 1));
    E("seekList4").replaceChildren(
      ...hits.map((t, i) => {
        const b = document.createElement("button");
        b.className = "row4 hue-" + t.hue + (i === at4 ? " at4" : "");
        b.append(...face4(t).slice(0, 3));
        b.onclick = () => {
          seek4.close();
          use4(t);
        };
        return b;
      }),
    );
    if (!hits.length) E("seekList4").textContent = "找不到符合的工具。";
  }
  function ask4() {
    if (locked || desk.hidden || document.querySelector("dialog[open]")) return;
    endType();
    E("seekIn4").value = "";
    at4 = 0;
    rows4();
    seek4.showModal();
    E("seekIn4").focus();
  }
  E("seekIn4").oninput = () => {
    at4 = 0;
    rows4();
  };
  seek4.onkeydown = (e) => {
    if (e.isComposing) return;
    if (e.key === "ArrowDown" || e.key === "ArrowUp") {
      e.preventDefault();
      at4 += e.key === "ArrowDown" ? 1 : -1;
      rows4();
      E("seekList4").querySelector(".at4")?.scrollIntoView({ block: "nearest" });
    } else if (e.key === "Enter" && e.target === E("seekIn4")) {
      e.preventDefault();
      E("seekList4").querySelector(".at4")?.click();
    }
  };
  seek4.onclick = (e) => e.target === seek4 && seek4.close();
  document.addEventListener(
    "keydown",
    (e) => {
      if (!(e.ctrlKey || e.metaKey) || e.shiftKey || e.altKey || e.key.toLowerCase() !== "k") return;
      if (desk.hidden || !E("reader").hidden) return;
      e.preventDefault();
      if (doc) ask4();
      else E("seekHome4").focus();
    },
    true,
  );

  // ----- 儲存：直接存回原本的檔案 -----
  // 頁籤的 disk 記住檔案在哪裡：網頁版是 { handle, time }，桌面版是 { id }
  const hostK = window.chrome?.webview || null,
    canK = !!hostK || "showSaveFilePicker" in window,
    keepK = E("keep3"),
    noteK = document.createElement("div"),
    waitK = new Map();
  let hushK, turnK = 0,
    heardPrint = null; // 列印視窗開著時，接收印表機的回應
  noteK.id = "noteK";
  noteK.setAttribute("role", "status");
  desk.append(noteK);
  keepK.hidden = !canK;
  function tellK(text, bad) {
    say(text);
    noteK.textContent = text;
    noteK.className = bad ? "on bad" : "on";
    clearTimeout(hushK);
    hushK = setTimeout(() => (noteK.className = ""), bad ? 7000 : 2600);
  }
  // 桌面版傳回的結果
  function heardK(m) {
    if (m?.writing && waitK.has(m.writing)) {
      const mb = n => (n / 1048576).toFixed(1);
      const label = m.finalizing ? "正在儲存至目的地" : "寫入暫存檔";
      progress(m.bytes, m.total, label + "　" + mb(m.bytes) + (m.total ? " / " + mb(m.total) : "") + " MiB");
      return;
    }
    if (m?.cancel) next4 = null;
    if (m?.print) heardPrint?.(m.print, m.data);
    if (typeof m?.default === "boolean") heardDefault(m.default);
    const done = waitK.get(m?.save);
    if (!done) return;
    waitK.delete(m.save);
    done(m);
  }
  function hostSave(bytes, id, name) {
    return new Promise((ok) => {
      const n = ++turnK + "x" + Date.now(),
        a = document.createElement("a"),
        url = URL.createObjectURL(new Blob([bytes], { type: "application/pdf" }));
      waitK.set(n, (m) => {
        URL.revokeObjectURL(url);
        ok(m);
      });
      a.href = url;
      // 外殼程式依檔名認出這是「儲存」：有編號就寫回原檔，0 則詢問位置
      a.download = "pdfhelper-save-" + (id || 0) + "-" + n + "-" + name;
      a.click();
    });
  }
  const isPdfK = (n) => /\.pdf$/i.test(n),
    whyK = (e) =>
      ({
        NotAllowedError: "沒有取得寫入權限，檔案沒有變更。",
        NotFoundError: "找不到原本的檔案，可能被移動或刪除了。請改用「另存 PDF」或「存可編輯版」。",
        NoModificationAllowedError: "檔案正被其他程式使用，請先關閉那個程式再儲存。",
        QuotaExceededError: "磁碟空間不足，檔案沒有變更。",
      })[e?.name] || "儲存失敗，原檔沒有變更。可改用「另存 PDF」。";
  async function saveK() {
    if (!doc || locked) return;
    endType();
    if (!canK) return saveProject();
    const t = docs[active];
    if (t.disk && !dirty && !unsavedBank(bank)) return tellK("沒有新的修改，不用儲存。");
    let to = t.disk;
    if (!to) {
      // 新文件、圖片轉成的 PDF 等還沒有原檔，先選位置
      if (hostK) to = { id: 0 };
      else
        try {
          to = {
            handle: await showSaveFilePicker({
              suggestedName: base() + ".pdf",
              types: [{ description: "PDF", accept: { "application/pdf": [".pdf"] } }],
            }),
          };
        } catch (e) {
          if (e.name !== "AbortError") tellK(whyK(e), true);
          return;
        }
      return putK(t, to);
    }
    if (t.sure) return putK(t, to);
    popup(
      "存回原檔",
      '<p id="nameK"></p><p>會直接更新這個檔案，不會另外產生新檔。註記、裁剪和頁序下次打開都還能再改。</p><p><b>檔案裡會保留完整原稿</b>，包括被遮住、裁掉或刪除的內容，檔案也會變大。要交給別人或有學生個資時，請用「另存 PDF」或「永久塗黑」。</p><small>有數位簽章的文件請不要存回原檔，簽章會失效。同一份文件只問這一次。</small>',
      () => {
        t.sure = true;
        setTimeout(() => putK(t, to));
      },
      "存回原檔",
    );
    E("nameK").textContent = "檔案：" + (to.name || source.name);
  }
  async function putK(t, to, force) {
    if (docs[active] !== t || locked) return;
    const h = to.handle;
    try {
      if (h) {
        const how = { mode: "readwrite" };
        if ((await h.queryPermission?.(how)) === "prompt" && (await h.requestPermission(how)) !== "granted")
          return tellK("沒有取得寫入權限，檔案沒有變更。", true);
        if (to.time && !force && (await h.getFile()).lastModified !== to.time)
          return popup(
            "檔案被改過了",
            "<p>打開之後，這個檔案在別的地方被修改過。繼續儲存會蓋掉那些修改。</p>",
            () => void setTimeout(() => putK(t, to, true)),
            "仍要覆蓋",
          );
      }
    } catch (e) {
      return tellK(whyK(e), true);
    }
    let made, got, bad;
    await work(async () => {
      made = await editable();
      // 覆寫之前，每份開著的文件都要先有自己的複本
      for (const d of docs) copyLater(d.source);
      copyLater(source);
      await step(0, 0, "確認原始文件備份…");
      await until(Promise.all(copying));
      await step(0, 0, "準備寫入 " + (made.bytes.length / 1048576).toFixed(1) + " MiB…");
      if (job?.off) throw STOP;
      if (job) {
        job.committing = true;
        E("jobStop").disabled = true;
      }
      try {
        if (h) {
          const w = await h.createWritable();
          try {
            for (let i = 0; i < made.bytes.length; i += 4194304) {
              const end = Math.min(i + 4194304, made.bytes.length);
              await w.write(made.bytes.subarray(i, end));
              progress(end, made.bytes.length, "寫入檔案 " + Math.floor(end * 100 / made.bytes.length) + "%");
            }
            await w.close();
          } catch (e) {
            await w.abort?.().catch(() => {});
            throw e;
          }
          const f = await h.getFile();
          if (f.size !== made.bytes.length) throw Error("size");
          got = { handle: h, time: f.lastModified, name: f.name };
        } else {
          const m = await hostSave(made.bytes, to.id, base() + ".pdf");
          if (m.ok) got = { id: m.id, name: m.name };
          else if (m.why) bad = m.why;
          else made = null; // 使用者按了取消
        }
      } catch (e) {
        console.error(e);
        bad = whyK(e);
      }
    }, "儲存");
    if (bad) return tellK(bad, true);
    if (!got) return made === null ? tellK("已取消儲存。") : undefined;
    t.disk = got;
    t.sure = true;
    bank.saved = made.kept;
    dirty = false;
    drawTabs();
    if (hostK) say("已儲存 " + got.name); // 桌面版由原生面板提示
    else tellK("已儲存 " + got.name);
  }
  keepK.onclick = saveK;
  // 開檔時記住原檔位置，之後才能存回去
  async function pickK() {
    if (locked) return;
    if (hostK) return hostK.postMessage("open");
    if (!("showOpenFilePicker" in window) || window.plainPick) return file.click();
    let list;
    try {
      list = await showOpenFilePicker({
        multiple: true,
        types: [{ description: "PDF", accept: { "application/pdf": [".pdf", ".pdfproj", ".yhpdf"] } }],
      });
    } catch (e) {
      if (e.name !== "AbortError") return file.click();
      next4 = null;
      return;
    }
    await openK(list);
    after4();
  }
  // 原檔被改寫後，瀏覽器不准再讀舊的檔案物件；顯示後會在背景複製一份（copyLater）
  async function heldK(h, f) {
    if (!isPdfK(f.name)) return f;
    return Object.assign(f, { disk3: { handle: h, time: f.lastModified, name: f.name } });
  }
  async function openK(list) {
    for (const h of list) {
      if (!h || h.kind === "directory") continue;
      if ((await open(await heldK(h, await h.getFile()))) === false) break;
    }
  }
  E("openBtn").onclick = E("startEdit").onclick = pickK;

  // ----- 裁剪：像 Word 一樣，直接在頁面或圖片上拉黑色把手 -----
  // 圖片裁剪只記下保留的範圍 m.cut = [左, 上, 寬, 高]（佔原圖比例），之後還能拉回來
  let trimC = null,
    dragC = null,
    skipC = false;
  const NSC = "http://www.w3.org/2000/svg",
    svgC = document.createElementNS(NSC, "svg"),
    barC = document.createElement("div"),
    PAGEC = [["0", "自由調整"], [210 / 297, "A4、B4 直式"], [297 / 210, "A4、B4 橫式"], [197 / 273, "8K、16K 直式"], [273 / 197, "8K、16K 橫式"], [1, "正方形"], [16 / 9, "投影 16:9"]],
    PICC = [["0", "自由調整"], ["same", "原圖比例"], [1, "正方形"], [4 / 3, "4:3"], [3 / 4, "3:4"], [16 / 9, "16:9"]];
  svgC.id = "trimC";
  svgC.setAttribute("hidden", "");
  svgC.setAttribute("role", "group");
  svgC.setAttribute("aria-label", "裁剪框");
  E("paper").append(svgC);
  barC.id = "barC";
  barC.hidden = true;
  barC.innerHTML =
    '<b id="nameC"></b><span id="sizeC"></span><label>比例<select id="ratioC"></select></label><label id="rangeC">套用到<select id="scopeC"><option value="one">這一頁</option><option value="picked">勾選的頁面</option><option value="all">全部頁面</option></select></label><button id="moreC">更多設定…</button><button id="pageC">改裁整頁</button><button id="stopC">取消</button><button id="doneC" class="primary">✓ 完成</button>';
  E("base").append(barC);

  const sameC = (a, b) => a.every((v, i) => Math.abs(v - b[i]) < 0.05);
  // 換成另一個保留範圍；中心改變時補上位移，旋轉或縮放過的圖片才不會跑位
  function recutC(m, [x, y, w, h], full) {
    const a = ((m.turn || 0) * Math.PI) / 180,
      k = m.scale || 1,
      dx = x + w / 2 - m.x - m.width / 2,
      dy = y + h / 2 - m.y - m.height / 2,
      cut = [(x - full[0]) / full[2], (y - full[1]) / full[3], w / full[2], h / full[3]];
    return {
      ...m,
      x,
      y,
      width: w,
      height: h,
      cut: cut[2] > 0.9995 && cut[3] > 0.9995 ? undefined : cut,
      tx: (m.tx || 0) + k * (dx * Math.cos(a) - dy * Math.sin(a)) - dx,
      ty: (m.ty || 0) + k * (dx * Math.sin(a) + dy * Math.cos(a)) - dy,
    };
  }
  const fullC = (m) => {
    const [l, t, w, h] = m.cut || [0, 0, 1, 1],
      W = m.width / w,
      H = m.height / h;
    return [m.x - l * W, m.y - t * H, W, H];
  };
  function openC(t, list) {
    trimC = t;
    dragC = null;
    E("ratioC").replaceChildren(...list.map(([v, n]) => new Option(n, v)));
    const page = t.kind === "page";
    E("rangeC").hidden = E("moreC").hidden = !page;
    E("pageC").hidden = page;
    E("nameC").textContent = page ? "裁剪頁面" : "裁剪圖片";
    E("scopeC").value = "one";
    E("scopeC").options[1].disabled = !picked.size;
    barC.hidden = false;
    svgC.removeAttribute("hidden");
    desk.classList.add("trimming");
  }
  function closeC() {
    if (trimC.zoom) zoom = trimC.zoom;
    trimC = dragC = null;
    barC.hidden = true;
    svgC.setAttribute("hidden", "");
    svgC.replaceChildren();
    desk.classList.remove("trimming");
  }
  async function trimPage() {
    if (!doc || locked || !cur()?.view) return;
    const p = cur(),
      had = !!p.crop;
    clearSelection();
    props.hidden = true;
    openC({ kind: "page", p, box: [p.dx, p.dy, p.w, p.h], full: [0, 0, p.fullW, p.fullH] }, PAGEC);
    trimC.old = trimC.box;
    // 手機不能邊裁邊捲，先縮到看得到整頁
    if (innerWidth < 800 || matchMedia("(pointer:coarse)").matches) {
      trimC.zoom = zoom;
      zoom = "page";
    }
    // 裁過的頁面先顯示整頁，才能把範圍拉回來
    if (had || trimC.zoom) await show();
    else {
      paint();
      say(hint());
    }
  }
  function trimImage(i = sel) {
    const p = cur(),
      m = p?.marks[i];
    if (!m?.im || locked) return;
    if (m.locked) return say("這張圖片已鎖定，請先解除鎖定。");
    if (mode !== "select") tool("select");
    const full = fullC(m),
      mark = recutC(m, full, full);
    clearSelection();
    openC({ kind: "image", p, i, m, mark, box: [m.x, m.y, m.width, m.height], full }, PICC);
    trimC.old = trimC.box;
    paint();
    say("拖曳黑色把手裁剪圖片，按 Enter 或點圖片外面完成，按 Esc 取消。");
  }
  // 不套用就離開
  function dropC(redraw = true) {
    const t = trimC;
    if (!t) return;
    closeC();
    if (t.kind === "page") {
      if (mode === "crop") tool("read");
      if (redraw && (t.p.crop || t.zoom)) show();
      else if (redraw) paint();
    } else if (redraw) {
      if (cur() === t.p) inspect(t.i);
      paint();
    }
  }
  function commitC() {
    const t = trimC;
    if (!t || locked) return;
    const [x, y, w, h] = t.box,
      scope = E("scopeC").value;
    if (t.kind === "image") {
      if (sameC(t.box, t.old)) return dropC();
      closeC();
      const p = cur();
      change({ ...p, marks: p.marks.map((m, i) => (i === t.i ? recutC(t.mark, t.box, t.full) : m)) });
      inspect(t.i);
      paint();
      controls();
      return say("已裁剪圖片。再按一次「裁剪」可以把範圍拉回來。");
    }
    if (scope === "one" && sameC(t.box, t.old)) return dropC();
    const whole = sameC(t.box, t.full),
      one = (p) => {
        const v = p.view,
          a = v.width / t.full[2],
          b = v.height / t.full[3],
          q = { ...p, stock: null };
        if (!whole) return cropped(q, x * a, y * b, (x + w) * a, (y + h) * b);
        delete q.crop;
        return q;
      };
    const finish = (next, n) => {
      closeC();
      change(cur());
      pages = next;
      tool("read");
      notice3 = whole ? "已恢復整頁。" : "已裁剪" + (n > 1 ? " " + n + " 頁" : "這一頁") + "，可按上一步復原。";
      show();
    };
    const next = pages.slice();
    if (scope === "one") {
      next[pos] = one(t.p);
      return finish(next, 1);
    }
    work(async () => {
      const list = pages.map((_, i) => i).filter((i) => scope === "all" || picked.has(i));
      for (const [n, i] of list.entries()) {
        await step(n, list.length, "裁剪第 " + (n + 1) + " / " + list.length + " 頁");
        next[i] = one({ ...pages[i], view: await view31(pages[i]) });
      }
      finish(next, list.length);
    });
  }
  const matC = () => (trimC.kind === "page" ? new DOMMatrix() : matrix(trimC.mark, cur()));
  function drawC() {
    if (!trimC) return;
    const p = cur(),
      t = matC(),
      size = trimC.kind === "image" ? trimC.m.scale || 1 : 1,
      u = 1 / ((+ink.dataset.scale || 1) * size), // 螢幕 1 px 的長度
      [x, y, w, h] = trimC.box,
      [X, Y, W, H] = trimC.full;
    svgC.setAttribute("viewBox", [p.dx, p.dy, p.w, p.h].join(" "));
    const L = Math.min(18 * u, w / 3, h / 3),
      grip = [];
    // 粗把手：四角 L 形，四邊短線，畫在框內
    for (const sx of [-1, 0, 1])
      for (const sy of [-1, 0, 1]) {
        if (!sx && !sy) continue;
        const cx = x + (w * (sx + 1)) / 2,
          cy = y + (h * (sy + 1)) / 2,
          d =
            sx && sy
              ? `M${cx - sx * L} ${cy}H${cx}V${cy - sy * L}`
              : sx
                ? `M${cx} ${cy - L / 2}v${L}`
                : `M${cx - L / 2} ${cy}h${L}`;
        grip.push([sx, sy, d, cx, cy]);
      }
    const coarse = matchMedia("(pointer:coarse)").matches ? 40 : 26,
      hit = [Math.min(coarse * u, Math.max(w / 2, 12 * u)), Math.min(coarse * u, Math.max(h / 2, 12 * u))],
      turn = Math.round((Math.atan2(t.b, t.a) * 180) / Math.PI / 45),
      way = (sx, sy) => {
        const a = Math.round((Math.atan2(sy, sx) * 180) / Math.PI / 45) + turn;
        return ["ew", "nwse", "ns", "nesw"][((a % 4) + 4) % 4] + "-resize";
      };
    svgC.innerHTML =
      `<rect data-c="out" x="${p.dx}" y="${p.dy}" width="${p.w}" height="${p.h}" fill="transparent" style="cursor:${trimC.kind === "page" ? "crosshair" : "default"}"/>` +
      `<g transform="matrix(${[t.a, t.b, t.c, t.d, t.e, t.f].join(" ")})">` +
      `<path pointer-events="none" fill="#0f172a" fill-opacity=".5" fill-rule="evenodd" d="M${X} ${Y}h${W}v${H}h${-W}ZM${x} ${y}h${w}v${h}h${-w}Z"/>` +
      `<rect data-c="in" x="${x}" y="${y}" width="${w}" height="${h}" fill="transparent" stroke="#fff" stroke-width="${u}" style="cursor:${sameC(trimC.box, trimC.full) ? "crosshair" : "move"}"/>` +
      (dragC
        ? `<path pointer-events="none" fill="none" stroke="#fff" stroke-opacity=".8" stroke-width="${u}" d="M${x + w / 3} ${y}v${h}M${x + (w * 2) / 3} ${y}v${h}M${x} ${y + h / 3}h${w}M${x} ${y + (h * 2) / 3}h${w}"/>`
        : "") +
      grip.map(([, , d]) => `<path pointer-events="none" fill="none" stroke="#fff" stroke-width="${8 * u}" stroke-linecap="square" d="${d}"/>`).join("") +
      grip.map(([, , d]) => `<path pointer-events="none" fill="none" stroke="#111" stroke-width="${5 * u}" stroke-linecap="square" d="${d}"/>`).join("") +
      grip
        .sort((a, b) => Math.abs(a[0] * a[1]) - Math.abs(b[0] * b[1]))
        .map(([sx, sy, , cx, cy]) => `<rect data-c="${sx},${sy}" x="${cx - hit[0] / 2}" y="${cy - hit[1] / 2}" width="${hit[0]}" height="${hit[1]}" fill="transparent" style="cursor:${way(sx, sy)}"/>`)
        .join("") +
      "</g>";
    const f = (v) => Math.round(v * size * mm);
    E("sizeC").textContent = f(w) + " × " + f(h) + " mm";
  }
  const atC = (e) => {
    const r = svgC.getBoundingClientRect(),
      p = cur(),
      q = matC()
        .inverse()
        .transformPoint({ x: p.dx + ((e.clientX - r.left) * p.w) / r.width, y: p.dy + ((e.clientY - r.top) * p.h) / r.height });
    return [q.x, q.y];
  };
  const ratioC = () => {
    const v = E("ratioC").value;
    return v === "same" ? trimC.full[2] / trimC.full[3] : +v;
  };
  // 拉把手。有比例時角落固定對角，邊則以中線對稱
  function pullC(s, sx, sy, dx, dy, a) {
    const [X, Y, W, H] = trimC.full,
      least = Math.min(8, W, H);
    let l = s[0],
      t = s[1],
      r = l + s[2],
      b = t + s[3];
    if (sx < 0) l = limit(l + dx, X, r - least);
    if (sx > 0) r = limit(r + dx, l + least, X + W);
    if (sy < 0) t = limit(t + dy, Y, b - least);
    if (sy > 0) b = limit(b + dy, t + least, Y + H);
    if (!a) return [l, t, r - l, b - t];
    const mx = s[0] + s[2] / 2,
      my = s[1] + s[3] / 2,
      roomW = sx < 0 ? r - X : sx > 0 ? X + W - l : 2 * Math.min(mx - X, X + W - mx),
      roomH = sy < 0 ? b - Y : sy > 0 ? Y + H - t : 2 * Math.min(my - Y, Y + H - my),
      w = Math.min(sx && sy ? Math.max(r - l, (b - t) * a) : sx ? r - l : (b - t) * a, roomW, roomH * a),
      h = w / a;
    return [sx < 0 ? r - w : sx > 0 ? l : mx - w / 2, sy < 0 ? b - h : sy > 0 ? t : my - h / 2, w, h];
  }
  svgC.addEventListener("pointerdown", (e) => {
    if (!trimC || !e.isPrimary || e.button !== 0 || locked) return;
    e.preventDefault();
    e.stopPropagation();
    const c = e.target.dataset?.c;
    if (!c) return;
    if (document.activeElement !== document.body) document.activeElement?.blur?.();
    if (c === "out" && trimC.kind === "image") return commitC();
    const [x, y] = atC(e),
      [X, Y, W, H] = trimC.full,
      fresh = c === "out" || (c === "in" && sameC(trimC.box, trimC.full));
    dragC = { id: e.pointerId, x, y, was: trimC.box, s: trimC.box, k: c.includes(",") ? c.split(",").map(Number) : null };
    if (fresh) dragC.fresh = [limit(x, X, X + W), limit(y, Y, Y + H)];
    svgC.setPointerCapture(e.pointerId);
    drawC();
  });
  svgC.addEventListener("pointermove", (e) => {
    if (!dragC || e.pointerId !== dragC.id) return;
    const [x, y] = atC(e),
      s = dragC.s,
      [X, Y, W, H] = trimC.full,
      a = ratioC() || (e.shiftKey ? s[2] / s[3] : 0);
    if (dragC.fresh) {
      const [u, v] = dragC.fresh;
      // 點一下不算重畫
      if (Math.max(Math.abs(x - u), Math.abs(y - v)) * (+ink.dataset.scale || 1) < 8) trimC.box = dragC.was;
      else {
        const sx = x < u ? -1 : 1,
          sy = y < v ? -1 : 1,
          least = Math.min(8, W, H),
          l = limit(u, X + (sx < 0 ? least : 0), X + W - (sx > 0 ? least : 0)),
          t = limit(v, Y + (sy < 0 ? least : 0), Y + H - (sy > 0 ? least : 0));
        trimC.box = pullC([l, t, 0, 0], sx, sy, x - l, y - t, ratioC());
      }
    } else if (dragC.k) trimC.box = pullC(s, ...dragC.k, x - dragC.x, y - dragC.y, a);
    else trimC.box = [limit(s[0] + x - dragC.x, X, X + W - s[2]), limit(s[1] + y - dragC.y, Y, Y + H - s[3]), s[2], s[3]];
    drawC();
  });
  const endC = () => {
    if (!dragC) return;
    dragC = null;
    drawC();
  };
  svgC.addEventListener("pointerup", endC);
  svgC.addEventListener("pointercancel", endC);
  svgC.addEventListener("dblclick", (e) => e.stopPropagation());
  E("ratioC").onchange = () => {
    const a = ratioC();
    if (!a || !trimC) return;
    // 換比例時，在目前範圍內取最大的一塊
    const [x, y, w, h] = trimC.box,
      nw = Math.min(w, h * a),
      nh = nw / a;
    trimC.box = [x + (w - nw) / 2, y + (h - nh) / 2, nw, nh];
    drawC();
  };
  on("stopC", () => dropC());
  on("doneC", commitC);
  on("pageC", () => {
    dropC(false);
    clearSelection();
    tool("crop");
  });
  on("moreC", () => {
    const [x, y, w, h] = trimC.box,
      scope = E("scopeC").value,
      box = { x: x * mm, y: y * mm, w: w * mm, h: h * mm };
    dropC();
    openLab("manual", box).then(() => {
      E("scope31").value = scope;
      bar31();
    });
  });
  // 和 Word 一樣，點其他地方就完成裁剪，再執行點到的功能
  document.addEventListener(
    "pointerdown",
    (e) => {
      skipC = false;
      if (!trimC || locked || e.button || barC.contains(e.target) || E("paper").contains(e.target)) return;
      if (e.target.closest("dialog")) return;
      if (e.target === stage) {
        // 點到捲軸不算
        const r = stage.getBoundingClientRect();
        if (trimC.kind === "page" || e.clientX > r.left + stage.clientWidth || e.clientY > r.top + stage.clientHeight) return;
      }
      skipC = trimC.kind === "page" && E("scopeC").value !== "one";
      // 再按一次「裁剪」只是完成，不要又重新開始
      const b = e.target.closest("button");
      if (b && (b.dataset.tool === "crop" || b.textContent.trim() === "裁剪")) skipC = true;
      commitC();
    },
    true,
  );
  document.addEventListener(
    "click",
    (e) => {
      if (!skipC) return;
      skipC = false;
      e.preventDefault();
      e.stopPropagation();
    },
    true,
  );
  window.addEventListener(
    "keydown",
    (e) => {
      if (!trimC || locked || e.isComposing || document.querySelector("dialog[open]")) return;
      const k = e.key,
        ctrl = e.ctrlKey || e.metaKey,
        field = /INPUT|SELECT|TEXTAREA/.test(e.target.tagName),
        way = { ArrowLeft: [-1, 0], ArrowRight: [1, 0], ArrowUp: [0, -1], ArrowDown: [0, 1] }[k];
      if (k === "Escape" || (ctrl && k.toLowerCase() === "z")) dropC();
      else if (k === "Enter" && e.target.tagName !== "BUTTON" && !field) commitC();
      else if (ctrl && !/^(control|meta|=|\+|-|0)$/i.test(k)) return void commitC();
      else if (!field && !ctrl && (way || /^(Page|Home|End|Delete|Backspace| )/.test(k))) {
        if (k === " " && e.target.tagName === "BUTTON") return;
        if (way) {
          const n = (e.shiftKey ? 10 : 1) / (+ink.dataset.scale || 1),
            [x, y, w, h] = trimC.box,
            [X, Y, W, H] = trimC.full;
          trimC.box = [limit(x + way[0] * n, X, X + W - w), limit(y + way[1] * n, Y, Y + H - h), w, h];
          drawC();
        }
      } else return;
      e.preventDefault();
      e.stopImmediatePropagation();
    },
    true,
  );

  // ===== 3.0：打勾、常用文字、尋找並取代、去除底色、超連結、註記清單 =====
  // ----- 打勾：點一下放記號，靠近 □ 時自動對準，點已有的記號就取消 -----
  const TICKS = [
    ["v", "打勾 ✓", "M4 13l5 6L20 5"],
    ["x", "打叉 ✗", "M5 5l14 14M19 5 5 19"],
    ["o", "圓圈 ○", "M12 4a8 8 0 1 0 .1 0"],
    ["dot", "實心圓 ●", "M12 6a6 6 0 1 0 .1 0M12 9a3 3 0 1 0 .1 0"],
    ["tri", "三角 △", "M12 4 21 19H3Z"],
    ["sq", "塗滿 ■", "M5 5h14v14H5ZM8 8h8v8H8Z"],
  ];
  let tickKind = "v";
  const boxesD = new WeakMap(); // 頁面 → □ 的位置
  Object.assign(messages, {
    tick: "點一下放記號，靠近 □ 會自動對準。再點一次記號可取消。",
    phrase: "點一下要放文字的位置。",
    link: "拖曳框出要能點的範圍，放開後輸入網址。",
  });
  settings.tick = ["#c82d34", [6, 8, 10, 12, 16, 20, 28, 40], 8];
  settings.phrase = ["#162a48", [10, 12, 14, 16, 20, 24, 32, 48], 14];
  function drawTick(g, m) {
    const [x, y] = m.points[0],
      r = m.size;
    g.lineWidth = r * 0.26;
    g.lineCap = g.lineJoin = "round";
    g.beginPath();
    if (m.kind === "v") {
      g.moveTo(x - r * 0.82, y + r * 0.02);
      g.lineTo(x - r * 0.22, y + r * 0.66);
      g.lineTo(x + r * 0.86, y - r * 0.76);
    } else if (m.kind === "x") {
      g.moveTo(x - r * 0.68, y - r * 0.68);
      g.lineTo(x + r * 0.68, y + r * 0.68);
      g.moveTo(x + r * 0.68, y - r * 0.68);
      g.lineTo(x - r * 0.68, y + r * 0.68);
    } else if (m.kind === "o") g.arc(x, y, r * 0.8, 0, 7);
    else if (m.kind === "tri") {
      g.moveTo(x, y - r * 0.78);
      g.lineTo(x + r * 0.84, y + r * 0.66);
      g.lineTo(x - r * 0.84, y + r * 0.66);
      g.closePath();
    } else if (m.kind === "dot") {
      g.arc(x, y, r * 0.62, 0, 7);
      g.fill();
      return;
    } else {
      g.fillRect(x - r * 0.66, y - r * 0.66, r * 1.32, r * 1.32);
      return;
    }
    g.stroke();
  }
  // 頁面上的 □：先找好位置，點下去才能立刻對準
  function seekBoxes() {
    const p = cur();
    if (!p?.view || boxesD.has(p.doc || doc) && boxesD.get(p.doc || doc).has(p.i + "|" + p.r)) return;
    const all = boxesD.get(p.doc || doc) || new Map();
    boxesD.set(p.doc || doc, all);
    all.set(p.i + "|" + p.r, []);
    charLines(p, false)
      .then((lines) =>
        all.set(
          p.i + "|" + p.r,
          lines.flatMap((l) => l.cells.filter((c) => c.box && /[□☐◻▢○◯〇]/.test(c.c)).map((c) => c.box)),
        ),
      )
      .catch(() => {});
  }
  function putTick(x, y, m) {
    const p = cur(),
      old = p.marks.findLastIndex((o) => {
        if (o.type !== "tick" || o.locked || o.hidden) return false;
        const [l, t, w, h] = boxOf(o, p);
        return x >= l - 1 && x <= l + w + 1 && y >= t - 1 && y <= t + h + 1;
      });
    if (old >= 0) return removeMark(old);
    let best = null;
    for (const [l, t, u, v] of boxesD.get(p.doc || doc)?.get(p.i + "|" + p.r) || []) {
      const cx = (l + u) / 2,
        cy = (t + v) / 2,
        d = Math.hypot(x - cx, y - cy);
      if (d < Math.max(9, (v - t) * 0.9) && (!best || d < best.d)) best = { d, cx, cy, r: (v - t) * 0.46 };
    }
    add({
      type: "tick",
      kind: tickKind,
      r: p.r,
      color: m.color,
      size: best ? best.r : m.size,
      points: [best ? [best.cx, best.cy] : [x, y]],
    });
    say(hint());
  }
  flyout(
    "tickBtn",
    TICKS.map(([k, n, d]) => [
      "",
      n,
      d,
      () => {
        tickKind = k;
        tool("tick");
      },
    ]),
  );

  // ----- 常用文字：存在這台裝置，點一下就放上去 -----
  const PHRASE0 = ["{民國日期}", "{西元日期}", "已閱", "請家長簽名", "訂正後再交", "表現很棒，繼續保持！"],
    dayD = (t) => {
      const d = new Date(),
        a = [d.getMonth() + 1, d.getDate()];
      return t
        .replaceAll("{民國日期}", "民國 " + (d.getFullYear() - 1911) + " 年 " + a[0] + " 月 " + a[1] + " 日")
        .replaceAll("{西元日期}", d.getFullYear() + "/" + a.map((n) => String(n).padStart(2, "0")).join("/"));
    },
    phrases = [],
    phraseItems = [];
  let phraseNow = "";
  try {
    const a = JSON.parse(localStorage.getItem("pdf-phrases"));
    phrases.push(...(Array.isArray(a) ? a.map(String) : PHRASE0));
  } catch {
    phrases.push(...PHRASE0);
  }
  function usePhrase(t) {
    phraseNow = t;
    tool("phrase");
  }
  function phraseDialog() {
    popup(
      "管理常用文字",
      "<label>一行一則，可用 <b>\\n</b> 換行<textarea id=phraseText rows=10></textarea></label><small>{民國日期} 和 {西元日期} 會換成當天日期。內容只存在這台裝置的這個瀏覽器，共用電腦請不要放學生資料。</small>",
      () => {
        phrases.splice(0, 99, ...E("phraseText").value.split("\n").map((t) => t.trim()).filter(Boolean).slice(0, 40));
        try {
          localStorage.setItem("pdf-phrases", JSON.stringify(phrases));
        } catch {}
        listPhrases();
        say("已更新常用文字。");
      },
      "儲存",
    );
    E("phraseText").value = phrases.join("\n");
  }
  function listPhrases() {
    const cut = (t) => (t.length > 16 ? t.slice(0, 15) + "…" : t);
    phraseItems.splice(
      0,
      99,
      ...phrases.map((t) => ["", cut(dayD(t).replaceAll("\\n", " ")), paths.text, () => usePhrase(t), t]),
      ["", "管理常用文字…", "M4 20l1-4L16 5l3 3L8 19Z", phraseDialog],
    );
  }
  listPhrases();
  flyout("phraseBtn", phraseItems);
  E("phraseBtn").addEventListener("click", () => fly.classList.toggle("listD", !fly.hidden));
  for (const id of ["tickBtn", "shapeBtn", "shapeBtn2", "sealBtn", "measureBtn", "measureBtn2", "rulerBtn", "gridBtn", "boardBtn"])
    E(id).addEventListener("click", () => fly.classList.remove("listD"));
  function putPhrase(x, y, m) {
    const text = dayD(phraseNow).replaceAll("\\n", "\n");
    if (!text) return;
    add({ type: "text", text, x, y: y - m.size * 0.6, size: m.size, color: m.color, r: cur().r });
    say(hint());
  }

  // ----- 尋找並取代 -----
  const plainD = (s) => s.replace(/[^\u0000-\u007f]/g, (c) => { const n = c.normalize("NFKC"); return n.length === 1 ? n : c; });
  // 找出文字所在的行與片段
  async function seekText(key, same, scope, on3) {
    const out = [],
      fold = (s) => (same ? plainD(s) : plainD(s).toLowerCase()),
      q = fold(key),
      tight = q.replace(/\s/g, "");
    let left = 0,
      scans = 0;
    for (const [i, p] of pages.entries()) {
      if (scope === "one" && i !== pos) continue;
      await step(i, pages.length, "尋找第 " + (i + 1) + " / " + pages.length + " 頁");
      const s = await rdSize(p),
        page = { ...p, view: s.v, fullW: s.v.width, fullH: s.v.height };
      let n = 0,
        lines = [];
      try {
        lines = (await until(findBlocks(page))).lines;
      } catch (e) {
        if (e === STOP) throw e;
      }
      for (const l of lines) {
        const t = fold(l.text);
        if (t.length !== l.text.length) continue;
        for (let k = t.indexOf(q); k >= 0; k = t.indexOf(q, k + q.length)) {
          out.push({ i, p, page, line: l, at: k, text: l.text });
          n++;
        }
      }
      p.marks.forEach((m, j) => {
        if (m.text === undefined || m.hidden || m.field) return;
        const t = fold(m.text);
        if (t.length !== m.text.length) return;
        for (let k = t.indexOf(q); k >= 0; k = t.indexOf(q, k + q.length))
          out.push({ i, p, mark: j, at: k, text: m.text.replace(/\n/g, " ") });
      });
      // 直排、跨行的字換不到，數出來提醒
      const flat = await charLines(p, false);
      if (!flat.length) scans++;
      const all = fold(flat.filter((l) => !l.loose).map((l) => l.text).join(""));
      let c = 0;
      for (let k = tight ? all.indexOf(tight) : -1; k >= 0; k = all.indexOf(tight, k + tight.length)) c++;
      if (c > n) left += c - n;
      on3?.(i);
    }
    return { out, left, scans };
  }
  // 一頁裡的原有文字：整理成要拿掉的片段與要放上的新字
  function swapPlan(list, key, to) {
    const V = list[0].page.view.transform,
      byLine = new Map(),
      runs = [],
      marks = [];
    for (const h of list) byLine.set(h.line, [...(byLine.get(h.line) || []), h]);
    for (const [l, hits] of byLine) {
      const spot = l.runs.map((r) => [put(V, r.x, r.y)[0], put(V, r.u, r.v)[0]]),
        parts = [];
      for (const h of hits) {
        const used = l.at.slice(h.at, h.at + key.length);
        let a = Math.min(...used),
          b = Math.max(...used);
        // 字數不同時，後面緊接的字要一起往前或往後移
        if (to.length !== key.length)
          while (b + 1 < l.runs.length && spot[b + 1][0] - spot[b][1] < l.size * 0.35) b++;
        const z = parts.at(-1);
        if (z && a <= z.b) {
          z.b = Math.max(z.b, b);
          z.hits.push(h);
        } else parts.push({ a, b, hits: [h] });
      }
      for (const q of parts) {
        let from = l.at.findIndex((n) => n === q.a),
          end = l.at.findLastIndex((n) => n === q.b) + 1,
          text = "",
          at = from;
        for (const h of q.hits) {
          text += l.text.slice(at, h.at) + to;
          at = h.at + key.length;
        }
        text += l.text.slice(at, end);
        const old = l.text.slice(from, end),
          m = {
            type: "text",
            text: tidyD(text),
            x: spot[q.a][0],
            y: 0,
            size: l.size,
            color: l.color,
            family: l.family,
            bold: l.bold,
            lead: 1.3,
            swap: true,
            r: list[0].p.r,
          };
        // 換了字型後比原本寬，就稍微縮小
        sketch.font = font(m);
        const wide = sketch.measureText(tidyD(old)).width,
          room = spot[q.b][1] - spot[q.a][0];
        if (wide > room * 1.02) m.size *= limit(room / wide, 0.85, 1);
        m.size = Math.round(m.size * 100) / 100;
        m.y = l.y - drop(m);
        runs.push(...l.runs.slice(q.a, q.b + 1));
        if (m.text.trim()) marks.push(m);
      }
    }
    return { runs, marks };
  }
  const tidyD = (s) => s.replace(/\u0000/g, "").replace(/[\u2e80-\u2fdf\uf900-\ufaff]/g, (c) => c.normalize("NFKC"));
  on("swap3", () => {
    if (!doc || !cur().view) return;
    let found = null,
      asked = "";
    popup(
      "尋找並取代",
      '<div id=swapSet><div class=cols3><label>尋找<input id=swapFrom autocomplete=off placeholder="114學年度"></label><label>取代成<input id=swapTo autocomplete=off placeholder="115學年度（留白就是刪除）"></label></div><div class=cols3><label>範圍<select id=swapScope><option value=all>全部頁面</option><option value=one>這一頁</option></select></label><label class=line3><input id=swapCase type=checkbox> <span>分辨大小寫</span></label></div><button id=swapFind class=primary>尋找</button><p id=swapSum role=status></p><div id=swapList></div><small>換上的字會用相近的字型。輸出後，換過的字是圖片，不能再搜尋或複製。</small></div>',
      async () => {
        const key = E("swapFrom").value,
          to = E("swapTo").value,
          pick = found.filter((_, n) => E("swapList").querySelector('[data-n="' + n + '"]')?.checked);
        if (key !== asked) throw Error("要尋找的字改過了，請再按一次「尋找」。");
        if (!pick.length) throw Error("請至少勾選一處。");
        const next = pages.slice(),
          failed = [];
        let done = 0;
        const by = new Map();
        for (const h of pick) by.set(h.i, [...(by.get(h.i) || []), h]);
        for (const [i, list] of by) {
          await step(done, pick.length, "取代第 " + (i + 1) + " 頁");
          let p = pages[i];
          const marks = p.marks.slice(),
            own = list.filter((h) => h.mark !== undefined);
          for (const h of own.sort((a, b) => b.at - a.at)) {
            const m = marks[h.mark];
            const t = m.text.slice(0, h.at) + to + m.text.slice(h.at + key.length);
            marks[h.mark] = rich(m) ? richEdit(m, t, h.at + to.length) : { ...m, text: t };
          }
          done += own.length;
          p = { ...p, marks };
          const old = list.filter((h) => h.line);
          if (old.length)
            try {
              const plan = swapPlan(old.sort((a, b) => a.at - b.at), key, to),
                bare = await until(strip({ ...p, view: old[0].page.view }, plan.runs, []));
              p = { ...bare, marks: [...bare.marks, ...plan.marks] };
              done += old.length;
            } catch (e) {
              if (e === STOP) throw e;
              console.warn(e);
              failed.push(i + 1);
            }
          next[i] = p;
        }
        if (!done) throw Error("這份檔案的內容格式較特殊，無法直接取代。");
        change(cur());
        pages = next;
        tool("read");
        notice3 =
          "已取代 " + done + " 處，可按上一步復原。" +
          (failed.length ? "第 " + failed.join("、") + " 頁的格式較特殊，沒有換到。" : "");
        show();
      },
      "取代",
    );
    const reset = () => {
      found = null;
      E("accept3").disabled = true;
    };
    reset();
    E("swapFrom").oninput = E("swapCase").onchange = E("swapScope").onchange = reset;
    E("swapFrom").onkeydown = (e) => {
      if (e.key === "Enter" && !e.isComposing) {
        e.preventDefault();
        E("swapFind").click();
      }
    };
    E("swapFind").onclick = () =>
      busyIn("尋找文字", async () => {
        const key = E("swapFrom").value,
          list = E("swapList");
        if (!key.trim()) throw Error("請輸入要尋找的字。");
        reset();
        list.replaceChildren();
        const { out, left, scans } = await seekText(key, E("swapCase").checked, E("swapScope").value);
        if (!list.isConnected) return;
        found = out;
        asked = key;
        list.append(
          ...out.slice(0, 500).map((h, n) => {
            const row = document.createElement("label"),
              box = document.createElement("input"),
              no = document.createElement("b"),
              say3 = document.createElement("span"),
              hit3 = document.createElement("mark");
            box.type = "checkbox";
            box.checked = true;
            box.dataset.n = n;
            no.textContent = "第 " + (h.i + 1) + " 頁";
            hit3.textContent = h.text.slice(h.at, h.at + key.length);
            say3.append((h.at > 12 ? "…" : "") + h.text.slice(Math.max(0, h.at - 12), h.at), hit3, h.text.slice(h.at + key.length, h.at + key.length + 18));
            row.append(box, no, say3);
            return row;
          }),
        );
        E("swapSum").textContent =
          (out.length ? "找到 " + out.length + " 處" + (out.length > 500 ? "，一次最多取代 500 處" : "") + "，不想換的取消勾選。" : "沒有找到可以取代的字。") +
          (left ? "另外有 " + left + " 處是直排或分成兩行，不能自動取代。" : "") +
          (scans ? "有 " + scans + " 頁沒有文字（可能是掃描檔），不能取代。" : "");
        E("accept3").disabled = !out.length;
      }).then(() => {
        if (found && !found.length) E("accept3").disabled = true;
      });
    E("swapFrom").focus();
  });

  // ----- 去除底色：掃描頁的灰底、泛黃、背面透過來的字變白 -----
  const WHITE = { low: [0.15, 0.8], mid: [0.28, 0.6], high: [0.36, 0.42] };
  async function whitePicture(p, side, look, level) {
    const pg = await (p.doc || doc).getPage(p.i),
      v = pg.getViewport({ scale: 1, rotation: 0 }),
      k = Math.min(side / Math.max(v.width, v.height), Math.sqrt((narrow() ? 6e6 : 12e6) / (v.width * v.height))),
      c = mk(v.width * k, v.height * k),
      g = c.getContext("2d");
    g.fillStyle = "#fff";
    g.fillRect(0, 0, c.width, c.height);
    await until(pg.render({ canvasContext: g, viewport: pg.getViewport({ scale: k, rotation: 0 }) }).promise);
    const done = look ? flatten3(c, [[0, 0], [1, 0], [1, 1], [0, 1]], Math.max(c.width, c.height), look, "", WHITE[level]) : c;
    if (done !== c) c.width = 0;
    return { c: done, pg, w: v.width, h: v.height };
  }
  async function whiteMake(list, look, level) {
    const out = await PDF.create(),
      fontRef = invisibleFont(out),
      next = pages.slice();
    for (const [n, i] of list.entries()) {
      await step(n, list.length, "處理第 " + (i + 1) + " 頁");
      const p = pages[i],
        { c, pg, w, h } = await whitePicture(p, 3000, look, level),
        [x0, y0] = pg.view,
        page = out.addPage([w, h]);
      page.setMediaBox(x0, y0, w, h);
      page.setRotation(PDFLib.degrees(pg.rotate));
      page.drawImage(await out.embedJpg(c.toDataURL("image/jpeg", 0.88)), { x: x0, y: y0, width: w, height: h });
      c.width = 0;
      // 原本就能搜尋的字留下來
      const runs = [];
      for (const l of await charLines({ ...p, r: (360 - (pg.rotate % 360)) % 360 }, false)) {
        if (l.loose) continue;
        let run = [];
        for (const q of l.cells)
          if (q.box) run.push(q);
          else {
            if (run.length) runs.push(run);
            run = [];
          }
        if (run.length) runs.push(run);
      }
      ghostText(out, page, fontRef, runs.filter((r) => r[0].box[3] - r[0].box[1] > 1), h + y0, -x0, 0);
    }
    const f = new File([await out.save()], base() + "_去底色.pdf", { type: "application/pdf" }),
      d = await pdfDoc(f);
    extras.push(d);
    list.forEach((i, n) => (next[i] = { ...pages[i], file: f, doc: d, i: n + 1 }));
    return next;
  }
  on("whiten3", () => {
    if (!doc || !cur().view) return;
    let chosen,
      view = firstPick(),
      token = 0,
      timer;
    popup(
      "去除底色",
      "<div class=withSide>" +
        sideHtml +
        '<div id=whiteSet><div id=whitePair><figure><canvas id=whiteA></canvas><figcaption>原本</figcaption></figure><figure><canvas id=whiteB></canvas><figcaption>處理後</figcaption></figure></div><small id=whiteNo role=status></small><div class=cols3><label>強度<select id=whiteLevel><option value=low>輕（保留淺色）</option><option value=mid selected>一般</option><option value=high>強（背面透字）</option></select></label><label>顏色<select id=whiteLook><option value=color>保留彩色</option><option value=gray>變成黑白</option></select></label></div><small>適合掃描或影印的考卷、講義。處理後整頁會變成圖片，原本能搜尋的字仍可搜尋。</small></div></div>',
      async () => {
        const list = [...chosen()].sort((a, b) => a - b),
          next = await whiteMake(list, E("whiteLook").value, E("whiteLevel").value);
        change(cur());
        pages = next;
        notice3 = "已去除 " + list.length + " 頁的底色，可按上一步復原。";
        show();
      },
      "套用",
    );
    const set = E("whiteSet");
    async function preview() {
      const t = ++token,
        p = pages[view],
        a = await whitePicture(p, 900, "", ""),
        b = await whitePicture(p, 900, E("whiteLook").value, E("whiteLevel").value);
      if (t !== token || !set.isConnected) return;
      for (const [id, o] of [["whiteA", a], ["whiteB", b]]) {
        const q = E(id),
          turn = (a.pg.rotate + p.r) % 360,
          side = turn % 180 !== 0,
          g = q.getContext("2d");
        q.width = side ? o.c.height : o.c.width;
        q.height = side ? o.c.width : o.c.height;
        g.translate(q.width / 2, q.height / 2);
        g.rotate((turn * Math.PI) / 180);
        g.drawImage(o.c, -o.c.width / 2, -o.c.height / 2);
        o.c.width = 0;
      }
      E("whiteNo").textContent = "預覽第 " + (view + 1) + " 頁";
    }
    const later = () => {
      clearTimeout(timer);
      timer = setTimeout(() => preview().catch(() => {}), 120);
    };
    chosen = sidePick((n) => {
      view = n;
      later();
    });
    E("whiteLevel").onchange = E("whiteLook").onchange = later;
    later();
  });

  // ----- 超連結 -----
  function linkRect(m) {
    const [a, b] = m.points[0],
      [u, v] = m.points.at(-1);
    return [Math.min(a, u), Math.min(b, v), Math.abs(a - u), Math.abs(b - v)];
  }
  // 只在編輯畫面顯示框線，不會印出來
  function drawLink(g, m) {
    if (g.canvas !== ink || desk.classList.contains("projection")) return;
    const [x, y, w, h] = linkRect(m);
    g.globalAlpha = 1;
    g.fillStyle = "#1971c21f";
    g.strokeStyle = "#1971c2";
    g.lineWidth = 1;
    g.setLineDash([4, 3]);
    g.fillRect(x, y, w, h);
    g.strokeRect(x, y, w, h);
  }
  function webD(t) {
    t = t.trim();
    if (/^[^\s@/:]+@[^\s@/:]+\.[^\s@/:]+$/.test(t)) t = "mailto:" + t;
    else if (!/^[a-z][a-z\d+.-]*:/i.test(t) || /^[\w.-]+:\d+(\/|$)/.test(t)) t = "https://" + t;
    let u;
    try {
      u = new URL(t);
    } catch {
      throw Error("網址格式不正確，例如 https://www.example.com");
    }
    if (!["http:", "https:", "mailto:", "tel:"].includes(u.protocol) || (/^http/.test(u.protocol) && !/\./.test(u.hostname) && u.hostname !== "localhost"))
      throw Error("網址格式不正確，例如 https://www.example.com");
    return u.href;
  }
  // m：新的範圍；i：修改既有的連結
  function linkDialog(m, i = -1) {
    const old = i >= 0 ? cur().marks[i] : m,
      there = old.to ? pages.findIndex((p) => p.uid === old.to) : -1;
    popup(
      i >= 0 ? "修改連結" : "加上連結",
      '<label>點了之後<select id=linkKind><option value=web>開啟網址</option><option value=page>跳到某一頁</option></select></label><label id=linkWebBox>網址或 Email<input id=linkWeb autocomplete=off inputmode=url placeholder="https://"></label><label id=linkPageBox>頁碼<input id=linkPage type=number min=1 max=' +
        pages.length +
        "></label><small>藍色虛線框只在編輯時看得到，不會印出來。另存 PDF 後，用一般 PDF 軟體打開也能點。</small>",
      () => {
        let to = {};
        if (E("linkKind").value === "web") to = { url: webD(E("linkWeb").value), to: undefined };
        else {
          const n = +E("linkPage").value - 1;
          if (!pages[n]) throw Error("請輸入 1 到 " + pages.length + " 的頁碼。");
          to = { to: pages[n].uid, url: undefined };
        }
        const next = { ...old, ...to };
        if (i >= 0) {
          change({ ...cur(), marks: cur().marks.map((o, k) => (k === i ? next : o)) });
          paint();
          controls();
        } else add(next);
        say(i >= 0 ? "已修改連結。" : "已加上連結，按「手形」後點它就會開啟。");
      },
      "確定",
    );
    const swap = () => {
      const web = E("linkKind").value === "web";
      E("linkWebBox").hidden = !web;
      E("linkPageBox").hidden = web;
    };
    E("linkKind").value = there >= 0 ? "page" : "web";
    E("linkWeb").value = old.url || "";
    E("linkPage").value = there >= 0 ? there + 1 : Math.min(pos + 2, pages.length);
    E("linkKind").onchange = swap;
    swap();
    (there >= 0 ? E("linkPage") : E("linkWeb")).focus();
  }
  // 替選取的物件加上連結
  function linkMark(i) {
    const p = cur(),
      [x, y, w, h] = boxOf(p.marks[i], p);
    linkDialog({ type: "link", r: p.r, color: "#1971c2", size: 1, points: [[x, y], [x + w, y + h]] });
  }
  // 輸出：畫面座標換成 PDF 座標
  function linkOut(p, x, y, w, h, rot, W, H) {
    return p.marks
      .filter((m) => m.type === "link" && !m.hidden && (m.url || m.to))
      .map((m) => {
        const [l, t, a, b] = boxOf(m, { ...p, fullW: W, fullH: H }),
          at = (vx, vy) =>
            rot === 90 ? [x + vy, y + vx] : rot === 180 ? [x + w - vx, y + vy] : rot === 270 ? [x + w - vy, y + h - vx] : [x + vx, y + h - vy],
          q = at(l, t),
          z = at(l + a, t + b);
        return { url: m.url, to: m.to, rect: [Math.min(q[0], z[0]), Math.min(q[1], z[1]), Math.max(q[0], z[0]), Math.max(q[1], z[1])] };
      });
  }
  function linkWrite(d, keep, links) {
    const { PDFName, PDFArray, PDFString } = PDFLib,
      N = (s) => PDFName.of(s),
      all = d.getPages();
    for (const [i, list] of links) {
      const node = all[i].node;
      for (const o of list) {
        const n = o.to ? keep.findIndex((p) => p.uid === o.to) : -1;
        if (!o.url && n < 0) continue;
        const a = d.context.register(
          d.context.obj({
            Type: "Annot",
            Subtype: "Link",
            Rect: o.rect,
            Border: [0, 0, 0],
            F: 4,
            ...(o.url ? { A: { Type: "Action", S: "URI", URI: PDFString.of(o.url.replace(/[()\\]/g, (c) => "%" + c.charCodeAt(0).toString(16))) } } : { Dest: [all[n].ref, N("Fit")] }),
          }),
        );
        if (!(node.lookup(N("Annots")) instanceof PDFArray)) node.set(N("Annots"), d.context.obj([]));
        node.lookup(N("Annots")).push(a);
      }
    }
  }
  // 閱讀時點連結：自己加的，以及 PDF 原本就有的
  const linksD = new WeakMap();
  function seekLinks(p) {
    const own = p.doc || doc;
    if (!linksD.has(own)) linksD.set(own, new Map());
    const all = linksD.get(own);
    if (!all.has(p.i)) {
      all.set(p.i, []);
      own
        .getPage(p.i)
        .then((pg) => pg.getAnnotations())
        .then((a) => all.set(p.i, a.filter((o) => o.subtype === "Link" && (o.url || o.dest))))
        .catch(() => {});
    }
    return all.get(p.i);
  }
  function linkAt(x, y) {
    const p = cur();
    if (!p?.view) return null;
    const m = p.marks.findLast((m) => {
      if (m.type !== "link" || m.hidden) return false;
      const [l, t, w, h] = boxOf(m, p);
      return x >= l && x <= l + w && y >= t && y <= t + h;
    });
    if (m) return m;
    return seekLinks(p).find((o) => {
      const [a, b, c, d] = p.view.convertToViewportRectangle(o.rect);
      return x >= Math.min(a, c) && x <= Math.max(a, c) && y >= Math.min(b, d) && y <= Math.max(b, d);
    });
  }
  async function followLink(o) {
    if (o.url) {
      let u;
      try {
        u = new URL(o.url);
      } catch {
        return;
      }
      if (!["http:", "https:", "mailto:", "tel:"].includes(u.protocol)) return;
      const a = document.createElement("a");
      a.href = u.href;
      a.rel = "noopener noreferrer";
      if (/^http/.test(u.protocol)) a.target = "_blank";
      a.click();
      return say("已開啟 " + u.href.slice(0, 80));
    }
    if (o.to) {
      const n = pages.findIndex((p) => p.uid === o.to);
      return n < 0 ? say("這個連結的頁面已經刪除。") : go(n);
    }
    const p = cur(),
      own = p.doc || doc,
      dest = typeof o.dest === "string" ? await own.getDestination(o.dest) : o.dest;
    if (!dest) return;
    const i = (typeof dest[0] === "object" ? await own.getPageIndex(dest[0]) : dest[0]) + 1,
      n = pages.findIndex((q) => (q.doc || doc) === own && q.i === i);
    if (n >= 0) go(n);
  }
  let downD = null;
  stage.addEventListener("pointerdown", (e) => (downD = [e.clientX, e.clientY]), true);
  stage.addEventListener(
    "click",
    (e) => {
      if (mode !== "read" || locked || e.target !== ink || !downD || Math.hypot(e.clientX - downD[0], e.clientY - downD[1]) > 6) return;
      const o = linkAt(...point(e));
      if (!o) return;
      e.stopImmediatePropagation();
      followLink(o).catch(() => {});
    },
    true,
  );
  ink.addEventListener("pointermove", (e) => {
    if (mode === "read" && e.pointerType === "mouse" && !e.buttons) {
      const o = linkAt(...point(e));
      ink.style.cursor = o ? "pointer" : "default";
      ink.title = o?.url ? "開啟 " + o.url : o ? "跳到連結的頁面" : "";
    } else if (ink.title) ink.title = "";
  });

  // ----- 註記清單 -----
  const KINDS = [
    ["hl", "畫重點", (m) => ["hl", "ul", "st", "light"].includes(m.type)],
    ["text", "文字與便利貼", (m) => m.text !== undefined && !m.field],
    ["link", "連結", (m) => m.type === "link"],
    ["other", "其他", () => true],
  ];
  const kindOf = (m) => KINDS.find(([, , ok]) => ok(m))[0];
  // 重點底下的文字
  function underMark(m, p, lines) {
    const t = matrix(m, p),
      map = ([x, y]) => t.transformPoint({ x, y }),
      cells = [];
    let ok;
    if (m.rects) {
      const list = m.rects.map(([x, y, w, h]) => {
        const a = map([x, y]),
          b = map([x + w, y + h]);
        return [Math.min(a.x, b.x), Math.min(a.y, b.y), Math.max(a.x, b.x), Math.max(a.y, b.y)];
      });
      ok = (x, y, h) => list.some((r) => x > r[0] - 0.5 && x < r[2] + 0.5 && y > r[1] - h * 0.2 && y < r[3] + h * 0.2);
    } else {
      const q = m.points.map(map),
        half = (m.size * (m.scale || 1)) / 2;
      ok = (x, y, h) =>
        q.some((a, i) => {
          const b = q[i + 1] || a,
            dx = b.x - a.x,
            dy = b.y - a.y,
            k = limit(((x - a.x) * dx + (y - a.y) * dy) / (dx * dx + dy * dy || 1), 0, 1);
          return Math.hypot(x - a.x - dx * k, y - a.y - dy * k) < half + h * 0.12;
        });
    }
    for (const l of lines) {
      if (l.loose) continue;
      for (const c of l.cells)
        if (c.box && ok((c.box[0] + c.box[2]) / 2, (c.box[1] + c.box[3]) / 2, c.box[3] - c.box[1])) {
          // 英文字之間補回空格
          const z = cells.at(-1);
          if (z && /[!-~]$/.test(z.c) && /^[!-~]/.test(c.c) && c.box[0] - z.box[2] > (c.box[3] - c.box[1]) * 0.12) cells.push({ c: " ", box: z.box });
          cells.push(c);
        }
    }
    return cells.map((c) => c.c).join("");
  }
  async function gatherNotes() {
    const out = [];
    for (const [i, p] of pages.entries()) {
      await step(i, pages.length, "整理第 " + (i + 1) + " / " + pages.length + " 頁");
      const s = await rdSize(p),
        q = { ...p, view: s.v, fullW: s.v.width, fullH: s.v.height },
        old = (await until(s.pg.getAnnotations())).filter((a) =>
          ["Highlight", "Underline", "StrikeOut", "Squiggly", "Text", "FreeText", "Ink", "Square", "Circle", "Line", "Stamp"].includes(a.subtype),
        ),
        need = old.some((a) => a.quadPoints) || p.marks.some((m) => kindOf(m) === "hl"),
        lines = need ? await charLines(p, false) : [],
        rows = [];
      p.marks.forEach((m, k) => {
        if (m.hidden || m.field || m.swap || (m.im && m.locked)) return;
        const [x, y] = boxOf(m, q),
          kind = kindOf(m);
        rows.push({
          i,
          k,
          x,
          y,
          kind,
          name: markName(m) || "註記",
          color: m.color || "#8898a8",
          text:
            kind === "hl"
              ? underMark(m, q, lines)
              : m.text ?? (m.type === "link" ? m.url || "第 " + (pages.findIndex((o) => o.uid === m.to) + 1) + " 頁" : (m.text3 ?? "")),
        });
      });
      // 其他軟體加的註解
      for (const a of old) {
        const r = s.v.convertToViewportRectangle(a.rect),
          name = { Highlight: "螢光標示", Underline: "底線", StrikeOut: "刪除線", Squiggly: "波浪線", Text: "附註", FreeText: "文字" }[a.subtype] || "圖形",
          said = (a.contentsObj?.str || "").trim();
        let text = said;
        if (a.quadPoints) {
          const flat = Array.from(a.quadPoints.flat ? a.quadPoints.flat(2) : a.quadPoints),
            nums = flat.flatMap((v) => (typeof v === "object" ? [v.x, v.y] : [v])),
            rects = [];
          for (let n = 0; n + 7 < nums.length; n += 8) {
            const X = [0, 2, 4, 6].map((d) => nums[n + d]),
              Y = [1, 3, 5, 7].map((d) => nums[n + d]),
              b = s.v.convertToViewportRectangle([Math.min(...X), Math.min(...Y), Math.max(...X), Math.max(...Y)]);
            rects.push([Math.min(b[0], b[2]), Math.min(b[1], b[3]), Math.abs(b[2] - b[0]), Math.abs(b[3] - b[1])]);
          }
          const under = underMark({ type: "hl", rects, r: p.r, points: [[0, 0], [1, 1]] }, q, lines);
          text = [under, said && said !== under ? "（" + said + "）" : ""].filter(Boolean).join(" ");
        }
        rows.push({
          i,
          k: -1,
          x: Math.min(r[0], r[2]),
          y: Math.min(r[1], r[3]),
          kind: a.quadPoints ? "hl" : ["Text", "FreeText"].includes(a.subtype) ? "text" : "other",
          name,
          color: a.color ? "rgb(" + [...a.color].join(",") + ")" : "#8898a8",
          text,
        });
      }
      out.push(...rows.sort((a, b) => a.y - b.y || a.x - b.x));
    }
    return out;
  }
  on("notes3", () =>
    work(async () => {
      const all = await gatherNotes();
      say(hint());
      if (!all.length) return say("這份文件還沒有註記。");
      const off = new Set();
      popup(
        "註記清單",
        '<div id=noteSet><div class=chips3 id=noteKind></div><p id=noteSum role=status></p><div id=noteList></div><div class=line3><button id=noteCopy>複製全部</button><button id=noteTxt>存成文字檔</button><button id=noteCsv>存成 Excel（CSV）</button></div></div>',
        null,
      );
      const list = E("noteList"),
        shown = () => all.filter((o) => !off.has(o.kind)),
        plain = () => shown().map((o) => "第 " + (o.i + 1) + " 頁　" + o.name + (o.text ? "：" + o.text : "")).join("\r\n"),
        cell = (t) => '"' + (/^[=+\-@\t]/.test(t) ? "'" : "") + String(t).replace(/"/g, '""') + '"';
      function drawNotes() {
        const a = shown();
        E("noteSum").textContent = "共 " + a.length + " 則，點一下可跳到那一頁。";
        list.replaceChildren(
          ...a.slice(0, 1500).map((o) => {
            const b = document.createElement("button"),
              no = document.createElement("b"),
              dot = document.createElement("i"),
              t = document.createElement("span");
            no.textContent = o.i + 1;
            dot.style.background = o.color;
            t.textContent = o.text || o.name;
            if (!o.text) t.className = "dim";
            b.title = o.name;
            b.setAttribute("aria-label", "第 " + (o.i + 1) + " 頁，" + o.name + "，" + o.text);
            b.append(no, dot, t);
            b.onclick = async () => {
              panel.close();
              pos = o.i;
              await show();
              if (o.k < 0) return;
              tool("select");
              inspect(o.k);
              paint();
            };
            return b;
          }),
        );
      }
      E("noteKind").append(
        ...KINDS.filter(([k]) => all.some((o) => o.kind === k)).map(([k, name]) => {
          const b = document.createElement("button");
          b.textContent = name + " " + all.filter((o) => o.kind === k).length;
          b.setAttribute("aria-pressed", true);
          b.onclick = () => {
            off.has(k) ? off.delete(k) : off.add(k);
            b.setAttribute("aria-pressed", !off.has(k));
            drawNotes();
          };
          return b;
        }),
      );
      on("noteCopy", async () => {
        await copyText(plain());
        E("noteSum").textContent = "已複製 " + shown().length + " 則。";
      });
      on("noteTxt", () => download("\ufeff" + plain(), base() + "_註記.txt", "text/plain"));
      on("noteCsv", () =>
        download(
          "\ufeff" + ["頁碼,種類,內容", ...shown().map((o) => [o.i + 1, cell(o.name), cell(o.text)].join(","))].join("\r\n"),
          base() + "_註記.csv",
          "text/csv",
        ),
      );
      drawNotes();
    }, "整理註記"),
  );
  // ----- 一頁切成四頁、一張放四份 -----
  on("quarter3", async () => {
    await E("half").onclick();
    if (!E("halfDir")) return;
    E("halfDir").value = "xy";
    E("halfDir").onchange();
  });
  on("join4", async () => {
    await E("join2").onclick();
    if (!E("joinWhat")) return;
    E("joinWhat").value = "quad";
    E("joinWhat").onchange();
    E("joinSet").dispatchEvent(new Event("input"));
  });

  // ----- 縮圖：按「編輯頁面」才出現工具，做完按「確定」 -----
  const railHead = document.createElement("div");
  railHead.id = "railHead";
  railHead.innerHTML = "<b>頁面縮圖</b><button id=editPagesBtn>編輯頁面</button>";
  rail.after(railHead);
  function editPages(on3, at = -1) {
    editD = on3;
    rail.classList.toggle("editing", on3);
    railHead.classList.toggle("editing", on3);
    E("toolsG").hidden = !on3;
    rail.classList.toggle("tall", on3);
    const b = E("editPagesBtn");
    b.textContent = on3 ? "確定" : "編輯頁面";
    b.title = (on3 ? "完成編輯，收起工具" : "多選、旋轉、複製、插入、刪除頁面") + "（B）";
    if (!on3) {
      if (picked.size) cancelPicked();
      return say("已完成頁面編輯。" + (dirty ? "記得儲存。" : ""));
    }
    if (rail.hidden) E("railBtn").click();
    if (at >= 0 && at !== pos) go(at);
    say("可勾選多頁，做完按「確定」。");
    rail.children[pos]?.scrollIntoView({ block: "nearest" });
  }
  E("editPagesBtn").onclick = () => editPages(!editD);
  const placeHead = () => {
    railHead.hidden = rail.hidden || !rail.offsetWidth;
    if (railHead.hidden) return;
    railHead.style.left = rail.offsetLeft + "px";
    railHead.style.top = rail.offsetTop + "px";
    railHead.style.width = rail.clientWidth + "px";
    rail.style.paddingTop = rail.style.scrollPaddingTop = railHead.offsetHeight + 6 + "px";
  };
  new ResizeObserver(placeHead).observe(railHead);
  new ResizeObserver(placeHead).observe(rail);
  new MutationObserver(placeHead).observe(rail, { attributes: true, attributeFilter: ["hidden"], childList: true });
  placeHead();

  // ----- 單鍵切換工具 -----
  // 等工具名稱都設好再加上按鍵提示
  queueMicrotask(() => {
    for (const b of desk.querySelectorAll("#tools3 button,#left3 button")) {
      const q = LETTERS.find(([, id, n]) => (b.dataset.tool ? b.dataset.tool === id : b.id ? b.id === id : b.title === n));
      if (q) b.title += "（" + q[0] + "）";
    }
  });
  window.addEventListener("keydown", (e) => {
    if (
      !doc || locked || typing || trimC || plot || e.repeat || e.isComposing || e.defaultPrevented ||
      e.ctrlKey || e.metaKey || e.altKey || e.shiftKey || !ctx.hidden || !fly.hidden || !E("reader").hidden ||
      desk.hidden || desk.classList.contains("projection") || document.querySelector("dialog[open]") ||
      /INPUT|TEXTAREA|SELECT/.test(e.target.tagName) || e.target.isContentEditable
    )
      return;
    const q = LETTERS.find(([k]) => "Key" + k === e.code);
    if (!q) return;
    e.preventDefault();
    if (q[1] === "pages") editPages(!editD);
    else if (q[1] === "tick") tool("tick");
    else if (q[1] === "notes3") E("notes3").click();
    else E("tools3").querySelector('[data-tool="' + q[1] + '"]').click();
  });

  // ----- 外觀：淺色、深色、跟隨系統 -----
  const THEMES = [["", "淺色"], ["dark", "深色"], ["auto", "跟隨系統"]],
    night9 = matchMedia("(prefers-color-scheme:dark)");
  let theme9 = "";
  try {
    theme9 = localStorage.getItem("pdf-theme") || "";
  } catch {}
  const MOON9 = paths.theme9,
    SUN9 = "M12 8a4 4 0 1 0 .1 0M12 2v2M12 20v2M2 12h2M20 12h2M5 5l1.500 1.500M17.500 17.500 19 19M19 5l-1.500 1.500M6.500 17.500 5 19",
    isDark = () => document.documentElement.classList.contains("dark"),
    // 太陽／月亮開關：標題列一顆，寬螢幕的功能列一顆
    switches = ["themeA", "theme9"].map((id) => {
      const b = document.createElement("button");
      b.id = id;
      b.className = "theme3";
      b.setAttribute("role", "switch");
      b.setAttribute("aria-label", "深色模式");
      b.innerHTML = icon(SUN9) + icon(MOON9) + "<i></i>";
      b.onclick = () => setTheme(isDark() ? "" : "dark");
      return b;
    });
  desk.querySelector(".strip").append(switches[0]);
  menus3.after(switches[1]);
  function setTheme(k, keep = true) {
    theme9 = k;
    const on3 = k === "dark" || (k === "auto" && night9.matches);
    document.documentElement.classList.toggle("dark", on3);
    for (const b of switches) {
      b.setAttribute("aria-checked", on3);
      b.title = on3 ? "目前是深色，按一下換成淺色" : "目前是淺色，按一下換成深色";
    }
    const m = document.querySelector('meta[name="theme-color"]');
    // 桌面版：視窗標題列跟著換
    window.chrome?.webview?.postMessage("theme:" + (on3 ? "dark" : "light"));
    if (m) m.content = on3 ? "#1b1b1e" : m.dataset.was || (m.dataset.was = m.content);
    if (!keep) return;
    try {
      localStorage.setItem("pdf-theme", k);
    } catch {}
  }
  night9.addEventListener("change", () => theme9 === "auto" && setTheme("auto", false));
  // 同時開著的其他分頁一起換
  window.addEventListener("storage", (e) => e.key === "pdf-theme" && setTheme(e.newValue || "", false));
  setTheme(theme9, false);

  // ----- 本機字型：family 以 @ 開頭，例如 "@微軟正黑體" -----
  const BASEF = [["sans-serif", "黑體"], ["serif", "明體"], ["kai", "標楷體"], ["monospace", "等寬"]],
    NAMEF = {
      "Microsoft JhengHei": "微軟正黑體",
      "Microsoft JhengHei UI": "微軟正黑體 UI",
      "Microsoft YaHei": "微軟雅黑",
      "DFKai-SB": "標楷體",
      BiauKai: "標楷體",
      PMingLiU: "新細明體",
      MingLiU: "細明體",
      "PMingLiU-ExtB": "新細明體-ExtB",
      "MingLiU-ExtB": "細明體-ExtB",
      MingLiU_HKSCS: "細明體_HKSCS",
      SimSun: "宋體",
      SimHei: "黑體（簡）",
      KaiTi: "楷體（簡）",
      "PingFang TC": "蘋方-繁",
      "Heiti TC": "黑體-繁",
      "Songti TC": "宋體-繁",
      "Noto Sans TC": "思源黑體",
      "Noto Serif TC": "思源宋體",
      "jf open 粉圓 2.1": "jf open 粉圓",
    },
    CJKF = /[\u4e00-\u9fff]|JhengHei|YaHei|MingLiU|Kai|Mincho|Song|Sung|Heiti|SimHei|SimSun|PingFang|\bTC\b|CJK|Huninn|Han ?(Sans|Serif)|GenS|GenJ|GenR|TW-|^DF|HanWang|cwTeX|Yuan|LXGW|Chiron|Iansui/i,
    nameF = (f) => NAMEF[f] || f,
    loadedF = new Set(); // 從檔案載入、只在這次開啟有效
  let recentF = [],
    listF = null,
    applyF = null;
  try {
    const a = JSON.parse(localStorage.getItem("pdf-fonts") || "[]");
    if (Array.isArray(a)) recentF = a.filter((v) => typeof v === "string").slice(0, 8);
  } catch {}
  // 電腦裡的字型直接列在選單第一層，中文字型在前
  function pcGroups(own) {
    const skip = new Set(own),
      rest = (listF || []).filter((f) => !skip.has(f.family));
    return [["電腦的中文字型", true], ["電腦的其他字型", false]].flatMap(([label, zh]) => {
      const list = rest.filter((f) => !!(CJKF.test(f.family) || NAMEF[f.family]) === zh);
      if (!list.length) return [];
      const g = document.createElement("optgroup");
      g.label = label;
      g.append(...list.map((f) => new Option(nameF(f.family), "@" + f.family)));
      return [g];
    });
  }
  function fillFont(select, value) {
    value = value || "sans-serif";
    if (value.startsWith("own:") && !rich(cur()?.marks[typing ? typing.i : sel] || {})) value = value.slice(4);
    const own = [...new Set([...(value[0] === "@" ? [value.slice(1)] : []), ...loadedF, ...recentF])],
      group = document.createElement("optgroup");
    group.label = "用過的字型";
    group.append(...own.map((f) => new Option(nameF(f), "@" + f)));
    const mark = doc && cur()?.marks[typing ? typing.i : sel],
      first = rich(mark || {}) ? mark.was.family : "";
    select.replaceChildren(...(first ? [new Option("原本的字型", first)] : []), ...BASEF.map(([v, n]) => new Option(n, v)), ...(own.length ? [group] : []), ...pcGroups(own), new Option("搜尋或載入字型檔…", "+"));
    select.value = value;
  }
  // 真的有這個字型，量出來的寬度會和兩種後備字型都不同（或都相同）
  function hasFont(f) {
    const q = '"' + f.replace(/["\\]/g, "") + '"',
      s = "mmMWil10永",
      w = (stack) => ((sketch.font = "72px " + stack), sketch.measureText(s).width);
    return w(q + ",monospace") === w(q + ",serif") || w(q + ",monospace") !== w("monospace");
  }
  const bareF = (s) => s.replace(/^[A-Z]{6}\+/, "").replace(/[-, ]*(regular|bold|italic|medium|light|semibold|heavy|normal|mt|roman)+$/i, "").replace(/[^0-9a-z\u4e00-\u9fff]/gi, "").toLowerCase();
  // PDF 用的字型這台電腦也有，就直接沿用
  const sameFont = (name) => {
    const q = bareF(name || "");
    return (q && listF?.find((f) => f.keys.has(q))?.family) || "";
  };
  async function readFonts() {
    if (listF || !window.queryLocalFonts) return listF;
    const all = new Map();
    for (const f of await window.queryLocalFonts()) {
      const o = all.get(f.family) || { family: f.family, keys: new Set([bareF(f.family)]) };
      o.keys.add(bareF(f.postscriptName));
      o.keys.add(bareF(f.fullName));
      all.set(f.family, o);
    }
    if (!all.size) return null;
    const rank = (f) => (CJKF.test(f.family) || NAMEF[f.family] ? 0 : 1);
    return (listF = [...all.values()].sort((a, b) => rank(a) - rank(b) || nameF(a.family).localeCompare(nameF(b.family), "zh-Hant")));
  }
  // 已經允許過就先讀好，改原有文字時才對得到字型
  navigator.permissions
    ?.query({ name: "local-fonts" })
    .then((s) => s.state === "granted" && readFonts())
    .catch(() => {});

  const pickF = document.createElement("dialog");
  pickF.id = "fontPick";
  pickF.setAttribute("aria-label", "選擇字型");
  pickF.innerHTML =
    '<h2>選擇字型</h2><input id="fontSeek" type="search" autocomplete="off" placeholder="搜尋或直接輸入字型名稱" aria-label="搜尋或直接輸入字型名稱"><p id="fontNote" role="status"></p><div id="fontList"></div><div class="row"><button id="fontFile">載入字型檔…</button><button id="fontStop">關閉</button></div><input id="fontIn" type="file" accept=".ttf,.otf,.woff,.woff2" hidden>';
  desk.append(pickF);
  function noteFont(f) {
    if (loadedF.has(f)) return;
    recentF = [f, ...recentF.filter((v) => v !== f)].slice(0, 8);
    try {
      localStorage.setItem("pdf-fonts", JSON.stringify(recentF));
    } catch {}
  }
  function useFont(f) {
    noteFont(f);
    const go3 = applyF;
    applyF = null;
    pickF.close();
    go3?.("@" + f);
  }
  function drawFonts() {
    const q = E("fontSeek").value.trim(),
      k = q.toLowerCase(),
      names = [...new Set([...loadedF, ...recentF, ...(listF || []).map((f) => f.family)])].filter(
        (f) => !k || f.toLowerCase().includes(k) || nameF(f).toLowerCase().includes(k),
      ),
      row = (f, note) => {
        const b = document.createElement("button"),
          a = document.createElement("small"),
          s = document.createElement("span");
        a.textContent = note || nameF(f) + (loadedF.has(f) ? "（載入的檔案）" : "");
        s.textContent = "永遠學習 Abc 123";
        s.style.fontFamily = '"' + f.replace(/["\\]/g, "") + '",sans-serif';
        b.dataset.font = f;
        b.append(a, s);
        b.onclick = () => useFont(f);
        return b;
      },
      rows = names.slice(0, 1200).map((f) => row(f));
    // 清單裡沒有，但電腦認得這個名稱
    if (q && !names.some((f) => f.toLowerCase() === k || nameF(f).toLowerCase() === k) && hasFont(q)) rows.unshift(row(q, "使用「" + q + "」"));
    E("fontList").replaceChildren(...rows);
    if (q && !rows.length) E("fontList").textContent = "找不到「" + q + "」，請確認字型已安裝，或載入字型檔。";
  }
  async function chooseFont(apply) {
    applyF = apply;
    E("fontSeek").value = "";
    E("fontNote").textContent = window.queryLocalFonts
      ? listF
        ? "共 " + listF.length + " 種字型，中文字型排在前面。"
        : "正在讀取字型。瀏覽器詢問時，請按「允許」。"
      : "這個瀏覽器不能列出字型。可以直接輸入字型名稱，或載入字型檔；電腦請用 Chrome、Edge 或安裝版。";
    drawFonts();
    pickF.showModal();
    if (!narrow()) E("fontSeek").focus();
    if (!window.queryLocalFonts || listF) return;
    try {
      await readFonts();
    } catch {}
    E("fontNote").textContent = listF
      ? "共 " + listF.length + " 種字型，中文字型排在前面。"
      : "沒有取得讀取字型的權限。可以直接輸入字型名稱，或在網址列左邊的網站設定允許「字型」後再試。";
    drawFonts();
  }
  E("fontSeek").oninput = drawFonts;
  E("fontSeek").onkeydown = (e) => {
    e.stopPropagation();
    if (e.key !== "Enter" || e.isComposing) return;
    e.preventDefault();
    E("fontList").querySelector("button")?.click();
  };
  on("fontStop", () => pickF.close());
  on("fontFile", () => {
    E("fontIn").value = "";
    E("fontIn").click();
  });
  E("fontIn").onchange = async () => {
    const f = E("fontIn").files[0];
    if (!f) return;
    const name = f.name.replace(/\.\w+$/, "").replace(/["\\]/g, "");
    try {
      const face = new FontFace(name, await f.arrayBuffer());
      await face.load();
      document.fonts.add(face);
      loadedF.add(name);
      useFont(name);
      say("已載入「" + name + "」。下次開啟要再載入一次，或安裝到電腦。");
    } catch {
      E("fontNote").textContent = "這個字型檔無法使用，請換 TTF、OTF 或 WOFF 檔。";
    }
  };
  // 沒有選就關閉：選單恢復原本的字型
  pickF.addEventListener("close", () => {
    const f = applyF;
    applyF = null;
    f?.("");
  });
  // 下拉選單共用：選「搜尋或載入字型檔…」就開清單
  let askedF = false;
  // 安裝版不必詢問，第一次點畫面時就先讀好
  if (window.chrome?.webview) document.addEventListener("pointerdown", () => readFonts().catch(() => {}), { once: true, capture: true });
  function fontMenu(select, now, set) {
    fillFont(select, now());
    // 選單打開前補上電腦字型；網頁版第一次會由瀏覽器詢問
    select.onpointerdown = (e) => {
      if (select.querySelector("[label^=電腦]")) return;
      if (listF) return fillFont(select, now());
      if (askedF || !window.queryLocalFonts || e.button) return;
      askedF = true;
      e.preventDefault();
      readFonts()
        .catch(() => {})
        .then(() => {
          if (!select.isConnected) return;
          fillFont(select, now());
          try {
            select.showPicker();
          } catch {
            say(listF ? "電腦字型已列出，請再點一次字型選單。" : "沒有取得字型權限，可從選單最下面搜尋或載入字型檔。");
          }
        });
    };
    select.onchange = () => {
      if (select.value[0] === "@") noteFont(select.value.slice(1));
      if (select.value !== "+") return set(select.value);
      fillFont(select, now());
      chooseFont((v) => {
        if (v) set(v);
        if (select.isConnected) fillFont(select, now());
      });
    };
  }

  // ----- 附件：PDF 裡夾帶的檔案 -----
  // clips = [{ name, data: Uint8Array, type, note }]，跟著文件分頁、復原與可編輯存檔走
  const clipBox = document.createElement("aside"),
    RISKY = /\.(exe|msi|bat|cmd|com|scr|js|jse|vbs|vbe|wsf|ps1|jar|hta|lnk|reg|dll|apk|iso|docm|xlsm|pptm)$/i,
    MIME = { pdf: "application/pdf", png: "image/png", jpg: "image/jpeg", jpeg: "image/jpeg", txt: "text/plain", csv: "text/csv", zip: "application/zip", mp3: "audio/mpeg", mp4: "video/mp4", docx: "application/vnd.openxmlformats-officedocument.wordprocessingml.document", xlsx: "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet", pptx: "application/vnd.openxmlformats-officedocument.presentationml.presentation" },
    sizeOf = (n) => (n < 1024 ? n + " B" : n < 1048576 ? (n / 1024).toFixed(n < 10240 ? 1 : 0) + " KB" : (n / 1048576).toFixed(1) + " MB");
  let clipAt = -1;
  clipBox.id = "clip3";
  clipBox.hidden = true;
  clipBox.innerHTML =
    '<div class="pHead"><b>附件</b><button id="clipClose" class="icoG" title="收起面板" aria-label="收起附件">' + icon("M6 6l12 12M18 6 6 18") + '</button></div><div class="rowG" id="clipTools"></div><div id="clipList"></div>';
  tocBox.after(clipBox);
  for (const [id, name, d] of [
    ["clipAdd", "加入附件", paths.attach3 + "M18 15v7M14.500 18.500h7"],
    ["clipOpen", "開啟附件（PDF）", "M3 7h7l2 2h9v11H3ZM12 17v-5M9.500 14l2.500-2.500 2.500 2.500"],
    ["clipSave", "另存附件", "M12 3v12M7 10l5 5 5-5M4 17v4h16v-4"],
    ["clipDel", "刪除附件", PINS.del],
  ]) {
    const b = document.createElement("button");
    b.id = id;
    b.className = "icoG";
    b.title = name;
    b.setAttribute("aria-label", name);
    b.innerHTML = icon(d);
    E("clipTools").append(b);
  }
  function editClips(next, at) {
    change(cur());
    clips = next;
    clipAt = at;
    controls();
    drawClips();
  }
  function drawClips() {
    E("attach3").setAttribute("aria-pressed", !clipBox.hidden);
    if (clipBox.hidden || !doc) return;
    clipAt = Math.min(clipAt, clips.length - 1);
    const c = clips[clipAt];
    E("clipSave").disabled = E("clipDel").disabled = !c;
    E("clipOpen").disabled = !c || !/\.pdf$/i.test(c.name);
    const list = E("clipList");
    if (!clips.length) {
      list.innerHTML = "<p>這份 PDF 沒有附件。按上方的迴紋針加入檔案，或把檔案拖到這裡。</p><p>附件會跟著 PDF 一起傳給別人，請先確認沒有學生個資。</p>";
      return;
    }
    list.replaceChildren(
      ...clips.map((q, i) => {
        const b = document.createElement("button"),
          n = document.createElement("span"),
          s = document.createElement("i");
        n.textContent = q.name;
        s.textContent = sizeOf(q.data.length);
        b.title = q.name + (q.note ? "\n" + q.note : "");
        b.setAttribute("aria-pressed", i === clipAt);
        b.append(n, s);
        b.onclick = () => {
          clipAt = i;
          drawClips();
        };
        b.ondblclick = () => E(/\.pdf$/i.test(q.name) ? "clipOpen" : "clipSave").click();
        return b;
      }),
    );
  }
  async function addClips(files) {
    const list = files.filter((f) => f.size);
    if (!list.length) return say("檔案是空的，沒有加入。");
    const sum = [...list, ...clips.map((c) => ({ size: c.data.length }))].reduce((a, f) => a + f.size, 0);
    if (sum > 100 * 1048576) return say("附件合計超過 100 MB，PDF 會打不開或寄不出去，請減少檔案。");
    const next = clips.slice();
    for (const f of list) {
      // 同名的檔案加上編號，才不會互相蓋掉
      const m = f.name.match(/^(.*?)(\.[^.]*)?$/);
      let name = f.name;
      for (let k = 2; next.some((c) => c.name === name) || name === DATA; k++) name = m[1] + " (" + k + ")" + (m[2] || "");
      next.push({ name, data: new Uint8Array(await f.arrayBuffer()), type: f.type || MIME[name.split(".").pop().toLowerCase()] || "application/octet-stream", note: "" });
    }
    editClips(next, next.length - 1);
    say("已加入 " + list.length + " 個附件，記得儲存。");
  }
  on("clipAdd", () => {
    const f = E("aux3");
    askFiles("", (list) => addClips(list), true);
    f.accept = "";
  });
  on("clipSave", () => {
    const c = clips[clipAt];
    if (!c) return;
    const go3 = () => download(c.data, c.name.replace(/[\\/:*?"<>|\u0000-\u001f]/g, "_"), c.type);
    if (!RISKY.test(c.name)) return go3();
    popup("這類檔案可能有風險", "<p id=clipWarn></p>", go3, "仍要儲存");
    E("clipWarn").textContent = "「" + c.name + "」是可以執行程式的檔案。不確定來源時，請不要儲存或打開。";
  });
  on("clipOpen", () => {
    const c = clips[clipAt];
    if (c) open(new File([c.data], c.name, { type: "application/pdf" }));
  });
  on("clipDel", () => {
    const c = clips[clipAt];
    if (!c) return;
    editClips(clips.filter((q) => q !== c), clipAt);
    say("已刪除附件「" + c.name + "」，可按上一步復原。");
  });
  on("clipClose", () => E("attach3").click());
  on("attach3", () => {
    if (!doc) return;
    clipBox.hidden = !clipBox.hidden;
    if (!clipBox.hidden) {
      rail.hidden = tocBox.hidden = true;
      if (clipAt < 0 && clips.length) clipAt = 0;
    }
    drawClips();
    show();
  });
  // 打開縮圖或書籤時，附件面板讓位
  const yield3 = new MutationObserver(() => {
    if (clipBox.hidden || (rail.hidden && tocBox.hidden)) return;
    clipBox.hidden = true;
    drawClips();
  });
  for (const el of [rail, tocBox]) yield3.observe(el, { attributes: true, attributeFilter: ["hidden"] });
  clipBox.addEventListener("dragover", (e) => {
    if (!e.dataTransfer.types.includes("Files")) return;
    e.preventDefault();
    e.stopPropagation();
  });
  clipBox.addEventListener("drop", (e) => {
    if (!e.dataTransfer.files.length) return;
    e.preventDefault();
    e.stopPropagation();
    const list = [...e.dataTransfer.files];
    work(() => addClips(list), "加入附件");
  });
  // 讀出原有附件；自己的編輯資料不列
  async function readClips(d, box) {
    try {
      return Object.values(box || (await until(d.getAttachments())) || {})
        .filter((x) => x.filename !== DATA && x.content)
        .map((x) => ({
          name: x.filename || "附件",
          data: x.content,
          type: MIME[(x.filename || "").split(".").pop().toLowerCase()] || "application/octet-stream",
          note: x.description || "",
        }));
    } catch (e) {
      if (e === STOP) throw e;
      return [];
    }
  }

  // ===== 側邊面板：標題列、工具列、縮圖大小、拉寬、一鍵收合 =====
  const spaceG = E("workspace"),
    WIDE_G = { rail: 148, toc: 232, clip: 232 },
    panels = { rail, toc: tocBox, clip: clipBox },
    openG = { rail: "railBtn", toc: "bookmarks", clip: "attach3" },
    sizeG = { rail: 0, toc: 0, clip: 0 },
    I_DEL = PINS.del,
    I_MARK = "M6 3h9v17l-4.500-4L6 20Z";
  let lastG = "rail";
  try {
    const a = JSON.parse(localStorage.getItem("pdf-side") || "{}");
    for (const k of ["rail", "toc", "clip"]) if (a[k] > 90 && a[k] < 3000) sizeG[k] = a[k];
    if (a.t >= 70 && a.t <= 320) thumbT = a.t;
  } catch {}
  const saveG = () => {
    try {
      localStorage.setItem("pdf-side", JSON.stringify({ ...sizeG, t: thumbT }));
    } catch {}
  };
  const baseG = (k) => (narrow() && k === "rail" ? 164 : WIDE_G[k]),
    maxG = () => Math.max(170, spaceG.clientWidth - E("left3").offsetWidth - (narrow() ? 28 : 260)),
    nowG = () => (!rail.hidden ? "rail" : !tocBox.hidden ? "toc" : !clipBox.hidden ? "clip" : "");
  function applyG(k) {
    const w = sizeG[k] ? limit(sizeG[k], k === "rail" ? baseG(k) : 180, maxG()) : 0;
    panels[k].style.flexBasis = panels[k].style.width = w ? w + "px" : "";
    if (k === "rail") {
      // 一欄時縮圖不超過欄寬
      const room = (w || baseG(k)) - 44;
      rail.style.setProperty("--th", Math.min(thumbT, room) + 18 + "px");
    }
  }
  const sizeT = () => Math.min(thumbT, (sizeG.rail ? limit(sizeG.rail, baseG("rail"), maxG()) : baseG("rail")) - 43);
  let fitTimer = 0;
  // 面板寬度變了，頁面重新配合視窗
  const refit = () => {
    clearTimeout(fitTimer);
    fitTimer = setTimeout(() => {
      if (doc && cur()?.w && typeof zoom !== "number" && !typing && !trimC) show(true);
    }, 120);
  };
  function redrawT() {
    for (const c of rail.querySelectorAll(".th canvas")) c.style.width = c.dataset.k * sizeT() + "px";
    clearTimeout(redrawT.timer);
    redrawT.timer = setTimeout(() => {
      if (observer)
        for (const b of rail.children) {
          observer.unobserve(b);
          observer.observe(b);
        }
      rail.children[pos]?.scrollIntoView({ block: "nearest" });
    }, 160);
  }
  function widthG(k, w, done = true) {
    sizeG[k] = w;
    applyG(k);
    if (k === "rail") redrawT();
    if (!done) return;
    saveG();
    refit();
    syncG();
  }

  // 縮圖面板的標題列與工具列
  railHead.innerHTML =
    "<div class=rowG><b>頁面縮圖</b><button id=moreG class=icoG></button><button id=closeG class=icoG title=收起面板 aria-label=收起面板>" +
    icon("M6 6l12 12M18 6 6 18") +
    "</button></div><div class=rowG><button id=editPagesBtn>編輯頁面</button><span id=sizeBox role=group aria-label=縮圖大小><button id=lessG class=icoG title=縮圖縮小 aria-label=縮圖縮小>" +
    icon("M5 12h14") +
    "</button><button id=plusG class=icoG title=縮圖放大 aria-label=縮圖放大>" +
    icon("M5 12h14M12 5v14") +
    "</button></span></div><div class=rowG id=toolsG hidden></div>";
  E("editPagesBtn").onclick = () => editPages(!editD);
  for (const [n, name, d] of [
    [4, "刪除", I_DEL],
    [3, "插入", "M7 3h7l4 4v5M7 3v18h6M17 15v6M14 18h6"],
    [2, "複製", PINS.copy],
    [0, "向左轉", "M4 4v6h6M4.500 10a8 8 0 1 1-.5 4"],
    [1, "向右轉", "M20 4v6h-6M19.500 10a8 8 0 1 0 .5 4"],
  ]) {
    const b = document.createElement("button");
    b.className = "icoG";
    b.innerHTML = icon(d);
    b.title = name;
    b.dataset.do = name;
    b.setAttribute("aria-label", name + "所選頁面");
    b.onclick = () => {
      const i = picked.size && !picked.has(pos) ? Math.min(...picked) : pos,
        r = b.getBoundingClientRect(),
        real = rail.children[i]?.querySelectorAll(".acts button")[n];
      real?.dispatchEvent(new MouseEvent("click", { bubbles: true, clientX: r.left, clientY: r.bottom + 4 }));
    };
    E("toolsG").append(b);
    if (n === 4) E("toolsG").append(document.createElement("hr"));
  }
  E("closeG").onclick = () => E("railBtn").click();
  // 拉成多欄，再按一次回到一欄
  const isWideG = () => rail.offsetWidth > baseG("rail") + 60;
  E("moreG").onclick = () => {
    if (isWideG()) {
      thumbT = 105;
      return widthG("rail", 0);
    }
    const w = 3 * (thumbT + 26) + 40;
    widthG("rail", narrow() ? maxG() : Math.min(w, spaceG.clientWidth * 0.5));
  };
  const SIZES_G = [70, 85, 105, 130, 160, 200, 250, 320];
  function stepG(d) {
    const now = sizeT(),
      one = !rail.classList.contains("cols"),
      next = d > 0 ? SIZES_G.find((n) => n > now + 3) : SIZES_G.findLast((n) => n < now - 3);
    if (!next) return;
    thumbT = next;
    // 只有一欄時，欄位跟著縮圖變寬或變窄；多欄時欄位不動
    const need = next + 44;
    if (one || rail.offsetWidth < need) sizeG.rail = need <= baseG("rail") ? 0 : Math.min(need, maxG());
    widthG("rail", sizeG.rail);
    placeHead();
  }
  E("lessG").onclick = () => stepG(-1);
  E("plusG").onclick = () => stepG(1);

  // 書籤面板：選單、刪除、新增、改指到目前頁
  const oldTools = tocBox.querySelector(".pIcons"),
    tocTools = document.createElement("div");
  oldTools.hidden = true;
  tocTools.className = "rowG";
  tocTools.id = "tocTools";
  oldTools.after(tocTools);
  for (const [id, name, d, fn] of [
    ["tocMenu", "書籤選項", "M3 5h18v14H3ZM7 10h.1M7 14h.1M11 10h6M11 14h6", (e) => {
      const r = E("tocMenu").getBoundingClientRect(),
        go3 = (n, id, key = "", sep = false) => [n, () => E(id).click(), key, E(id).disabled, sep];
      context({ clientX: r.left, clientY: r.bottom + 4, preventDefault() {} }, [
        go3("改名…", "tocName", "雙擊"),
        go3("上移", "tocUp", "", true),
        go3("下移", "tocDown"),
        go3("往內一層", "tocIn", "", true),
        go3("往外一層", "tocOut"),
      ]);
      e.stopPropagation();
    }],
    ["tocDrop", "刪除書籤", I_DEL, () => E("tocDel").click()],
    ["tocPlus", "在目前頁新增書籤", I_MARK + "M19 13v7M15.500 16.500h7", () => E("tocAdd").click()],
    ["tocHere", "把所選書籤改到目前這頁", I_MARK + "M10.500 7v5M8 9.500h5", () => {
      if (tocAt < 0) return;
      if (!cur().uid || pageOf({ u: cur().uid }) !== pos) pages[pos] = { ...cur(), uid: ++uidN };
      const u = cur().uid;
      editToc(toc.map((b, i) => (i === tocAt ? { ...b, u } : b)));
      say("書籤已改到第 " + (pos + 1) + " 頁。");
    }],
  ]) {
    const b = document.createElement("button");
    b.id = id;
    b.className = "icoG";
    b.title = name;
    b.setAttribute("aria-label", name);
    b.innerHTML = icon(d);
    b.onclick = fn;
    tocTools.append(b);
  }
  new MutationObserver(() => {
    for (const id of ["tocDrop", "tocHere"]) E(id).disabled = E("tocDel").disabled;
  }).observe(E("tocDel"), { attributes: true, attributeFilter: ["disabled"] });
  for (const id of ["tocDrop", "tocHere"]) E(id).disabled = E("tocDel").disabled;

  // 邊緣：拖曳改寬度，中間的箭頭一鍵收合
  const grip = document.createElement("div");
  grip.id = "gripG";
  grip.innerHTML = '<button id="foldG"></button>';
  spaceG.append(grip);
  function syncG() {
    const k = nowG(),
      f = E("foldG");
    if (k) lastG = k;
    grip.hidden = !doc || desk.classList.contains("projection");
    grip.classList.toggle("shut", !k);
    const el = k && panels[k];
    grip.style.left = (el ? el.offsetLeft + el.offsetWidth : E("left3").offsetWidth) - (k ? 4 : 0) + "px";
    f.innerHTML = icon(k ? "M15 5l-7 7 7 7Z" : "M9 5l7 7-7 7Z");
    f.title = k ? "收起面板" : "打開面板";
    f.setAttribute("aria-label", f.title);
    E("lessG").disabled = sizeT() <= SIZES_G[0] + 3;
    E("plusG").disabled = sizeT() >= Math.min(SIZES_G.at(-1), maxG() - 44) - 3;
    const w = isWideG(),
      b = E("moreG");
    b.innerHTML = icon(w ? "M11 6l-6 6 6 6M19 6l-6 6 6 6" : "M13 6l6 6-6 6M5 6l6 6-6 6");
    b.title = w ? "縮回一欄" : "拉寬成多欄";
    b.setAttribute("aria-label", b.title);
    rail.classList.toggle("cols", rail.children.length > 1 && rail.children[0].offsetTop === rail.children[1].offsetTop);
  }
  E("foldG").onclick = (e) => {
    e.stopPropagation();
    const k = nowG();
    E(openG[k || lastG]).click();
  };
  let pullG = null;
  grip.onpointerdown = (e) => {
    const k = nowG();
    if (!k || e.button || e.target.closest("button")) return;
    e.preventDefault();
    pullG = { k, x: e.clientX, w: panels[k].offsetWidth };
    grip.setPointerCapture(e.pointerId);
    grip.classList.add("pull");
  };
  grip.onpointermove = (e) => {
    if (!pullG) return;
    const w = pullG.w + e.clientX - pullG.x;
    pullG.last = w;
    widthG(pullG.k, Math.max(w, 100), false);
    placeHead();
    syncG();
  };
  grip.onpointerup = grip.onpointercancel = () => {
    if (!pullG) return;
    const { k, last, w } = pullG;
    pullG = null;
    grip.classList.remove("pull");
    if (last === undefined) return;
    // 拉到很窄就是收起
    if (last < 90) {
      sizeG[k] = w === baseG(k) ? 0 : w;
      applyG(k);
      return E("foldG").click();
    }
    widthG(k, last);
  };
  grip.ondblclick = (e) => {
    if (!e.target.closest("button") && nowG()) widthG(nowG(), 0);
  };
  const watchG = new ResizeObserver(syncG);
  watchG.observe(rail);
  watchG.observe(tocBox);
  watchG.observe(clipBox);
  watchG.observe(spaceG);
  watchG.observe(E("left3"));
  new MutationObserver(syncG).observe(rail, { attributes: true, attributeFilter: ["hidden"], childList: true });
  new MutationObserver(syncG).observe(clipBox, { attributes: true, attributeFilter: ["hidden"] });
  new MutationObserver(syncG).observe(tocBox, { attributes: true, attributeFilter: ["hidden"] });
  new MutationObserver(syncG).observe(desk, { attributes: true, attributeFilter: ["class"] });
  window.addEventListener("resize", () => {
    applyG("rail");
    applyG("toc");
    applyG("clip");
  });
  applyG("rail");
  applyG("toc");
  applyG("clip");
  syncG();

  // ===== 反白文字：手形和選取工具都能直接在字上拖曳 =====
  // 滑鼠移到字上、底下又沒有物件或連結時，才把文字層打開
  function liveAt(e) {
    if (typing || moving || pending || plot || trimC || locked) return false;
    const q = point(e);
    if (mode === "select" && (grab(...q) || multi)) return false;
    return hit(...q) < 0 && !linkAt(...q);
  }
  E("paper").addEventListener(
    "pointermove",
    (e) => {
      if (textLayer.hidden || !textLayer.classList.contains("live") || e.buttons) return;
      textLayer.classList.toggle("on", e.pointerType === "mouse" && liveAt(e));
    },
    true,
  );
  textLayer.addEventListener("pointerdown", (e) => {
    if (!textLayer.classList.contains("live") || e.button) return;
    textLayer.classList.add("hold");
    if (sel >= 0) {
      clearSelection();
      paint();
    }
  });
  for (const t of ["pointerup", "pointercancel", "blur"]) window.addEventListener(t, () => textLayer.classList.remove("hold"), true);
  // 點空白處或物件就取消反白
  ink.addEventListener("pointerdown", () => {
    if (pickedNow()) getSelection().removeAllRanges();
  });
  window.addEventListener(
    "keydown",
    (e) => {
      if (e.key !== "Escape" || !pickedNow() || document.querySelector("dialog[open]")) return;
      getSelection().removeAllRanges();
      e.stopImmediatePropagation();
    },
    true,
  );
  // Ctrl + C：去掉 PDF 文字層多出來的空格
  document.addEventListener("copy", (e) => {
    const t = pickedNow();
    if (!t) return;
    e.clipboardData.setData("text/plain", t);
    e.preventDefault();
    say("已複製文字。");
  });

  // ===== 螢光筆：自由畫，或貼齊文字 =====
  const lightHow = document.createElement("select"),
    linesH = new WeakMap(); // 文件 → 每頁的文字片段
  let dragH = null,
    byText = false;
  try {
    byText = localStorage.getItem("pdf-light") === "text";
  } catch {}
  lightHow.id = "lightHow";
  lightHow.setAttribute("aria-label", "螢光筆畫法");
  lightHow.append(new Option("自由畫", ""), new Option("畫文字", "text"));
  lightHow.value = byText ? "text" : "";
  weight.after(lightHow);
  // 目前是哪一種貼齊文字的標示
  const TEXTK = { under: "ul", strike: "st" },
    textKind = () => TEXTK[mode] || (mode === "light" && byText ? "hl" : ""),
    isTextLight = () => !!textKind();
  settings.under = ["#c82d34", [1], 1];
  settings.strike = ["#c82d34", [1], 1];
  function syncLight() {
    lightHow.hidden = mode !== "light";
    if (TEXTK[mode]) weight.hidden = true;
    if (mode === "light") weight.hidden = byText;
    if (!isTextLight()) return;
    ink.style.cursor = "text";
    if (doc) seekSegs();
  }
  messages.light = "拖曳畫重點，切回閱讀可捲動。";
  lightHow.onchange = () => {
    byText = lightHow.value === "text";
    try {
      localStorage.setItem("pdf-light", lightHow.value);
    } catch {}
    ink.style.cursor = "crosshair";
    syncLight();
    say(byText ? "沿著文字拖曳，會整齊貼著字上色。" : hint());
  };
  // 一行裡隔得很開的字分成不同片段，才不會跨欄
  function seekSegs() {
    const p = cur();
    if (!p?.view) return null;
    const own = p.doc || doc,
      key = p.i + "|" + p.r;
    if (!linesH.has(own)) linesH.set(own, new Map());
    const all = linesH.get(own);
    if (!all.has(key)) {
      const slot = { segs: null };
      all.set(key, slot);
      slot.ready = charLines(p, false)
        .then((lines) => {
          slot.segs = [];
          for (const l of lines) {
            if (l.loose) continue;
            let run = [];
            const cut = () => {
              if (run.length)
                slot.segs.push({
                  cells: run,
                  x: Math.min(...run.map((b) => b[0])),
                  y: Math.min(...run.map((b) => b[1])),
                  u: Math.max(...run.map((b) => b[2])),
                  v: Math.max(...run.map((b) => b[3])),
                });
              run = [];
            };
            for (const c of l.cells) c.box ? run.push(c.box) : cut();
            cut();
          }
          for (const s of slot.segs) s.tall = s.cells.length > 1 && s.v - s.y > (s.u - s.x) * 1.5;
        })
        .catch(() => (slot.segs = []));
    }
    return all.get(key);
  }
  // 離游標最近的片段與字
  function nearSeg(segs, x, y, far) {
    let best = null;
    segs.forEach((s, i) => {
      const dx = Math.max(s.x - x, 0, x - s.u),
        dy = Math.max(s.y - y, 0, y - s.v),
        d = Math.hypot(dx * 0.5, dy);
      if (d <= far && (!best || d < best.d)) best = { d, i };
    });
    if (!best) return null;
    const s = segs[best.i],
      k = s.tall ? 1 : 0,
      at = s.tall ? y : x;
    // 以字的中線分界：回傳游標落在第幾個字之前
    let n = 0;
    for (const c of s.cells) if (at > (c[k] + c[k + 2]) / 2) n++;
    return { i: best.i, n };
  }
  function rectsH(segs, a, b) {
    const box = (s, from, to) => {
        const c = s.cells.slice(from, to);
        if (!c.length) return null;
        const x = Math.min(...c.map((q) => q[0])),
          y = Math.min(...c.map((q) => q[1]));
        return [x, y, Math.max(...c.map((q) => q[2])) - x, Math.max(...c.map((q) => q[3])) - y];
      },
      A = segs[a.i],
      B = segs[b.i];
    if (a.i === b.i) {
      // 只點一下或拖很短，至少畫一個字
      let [f, t] = a.n <= b.n ? [a.n, b.n] : [b.n, a.n];
      if (f === t) return [];
      return [box(A, f, t)].filter(Boolean);
    }
    const tall = A.tall,
      // 橫排由上往下，直排由右往左
      ahead = tall ? A.x > B.x : A.y < B.y || (Math.abs(A.y - B.y) < 2 && A.x < B.x),
      [s, e] = ahead ? [a, b] : [b, a],
      S = segs[s.i],
      E3 = segs[e.i],
      lo = tall ? Math.min(S.y, E3.y) : Math.min(S.x, E3.x),
      hi = tall ? Math.max(S.v, E3.v) : Math.max(S.u, E3.u),
      out = [box(S, s.n), box(E3, 0, e.n)];
    segs.forEach((q, i) => {
      if (i === s.i || i === e.i || q.tall !== tall) return;
      const mid = tall ? (q.x + q.u) / 2 : (q.y + q.v) / 2,
        between = tall ? mid < S.x && mid > E3.u : mid > S.v && mid < E3.y,
        over = tall ? Math.min(q.v, hi) - Math.max(q.y, lo) : Math.min(q.u, hi) - Math.max(q.x, lo);
      if (between && over > 0) out.push(box(q, 0));
    });
    return out.filter((r) => r && r[2] > 0.5 && r[3] > 0.5);
  }
  function markH(rects) {
    const x = Math.min(...rects.map((r) => r[0])),
      y = Math.min(...rects.map((r) => r[1]));
    return {
      type: dragH.kind,
      color: dragH.color,
      size: 1,
      r: cur().r,
      // 直排的線畫在字的旁邊
      side: dragH.segs[dragH.from.i].tall ? 90 : 0,
      rects,
      points: [[x, y], [Math.max(...rects.map((r) => r[0] + r[2])), Math.max(...rects.map((r) => r[1] + r[3]))]],
    };
  }
  // 傳回 true 表示由「畫文字」處理
  function downH(e, x, y) {
    if (!isTextLight()) return false;
    const slot = seekSegs();
    if (!slot?.segs) {
      say("正在讀取這頁的文字，請再試一次。");
      return true;
    }
    if (!slot.segs.length) {
      say("這頁沒有文字層（可能是掃描檔），請先做 OCR，或改用螢光筆的「自由畫」。");
      return true;
    }
    const from = nearSeg(slot.segs, x, y, 14);
    if (!from) {
      say("請從文字上開始拖曳。");
      return true;
    }
    dragH = { kind: textKind(), segs: slot.segs, from, color: color.value, rects: [] };
    ink.setPointerCapture(e.pointerId);
    return true;
  }
  function moveH(e) {
    if (!dragH || !e.isPrimary) return !!dragH;
    const to = nearSeg(dragH.segs, ...point(e), 1e9);
    dragH.rects = rectsH(dragH.segs, dragH.from, to);
    pending = dragH.rects.length ? markH(dragH.rects) : null;
    paint();
    return true;
  }
  function upH(ok = true) {
    if (!dragH) return false;
    const m = dragH.rects.length && ok ? markH(dragH.rects) : null;
    dragH = pending = null;
    if (m) add(m);
    else paint();
    return true;
  }

  // ----- 設為預設 PDF 程式（只有安裝版）-----
  const defBox = document.createElement("div");
  let isDefault = null;
  defBox.id = "defBox";
  defBox.hidden = true;
  defBox.innerHTML =
    "<span>要把 Leafold PDF設為預設的 PDF 程式嗎？之後點兩下 PDF 就會用它打開。</span><button id=defYes class=primary>設為預設</button><button id=defNo>不用，不要再問</button>";
  bench4.before(defBox);
  const mutedDef = () => {
    try {
      return localStorage.getItem("pdf-default") === "no";
    } catch {
      return false;
    }
  };
  function heardDefault(yes) {
    // 剛設定完成時告訴使用者
    if (isDefault === false && yes) tellK("已經是預設的 PDF 程式。");
    isDefault = yes;
    defBox.hidden = yes || mutedDef();
  }
  function askDefault() {
    if (!hostK) return;
    if (isDefault)
      return popup("預設 PDF 程式", "<p>Leafold PDF已經是預設的 PDF 程式。</p><p>想換成別的程式，請到 Windows 設定 → 應用程式 → 預設應用程式，搜尋「.pdf」後更改。</p>", null);
    popup(
      "設為預設 PDF 程式",
      "<p>Windows 規定要由你自己選，按下面的按鈕會打開設定頁：</p><ol><li>在「Leafold PDF」頁面，點「.pdf」。</li><li>選「Leafold PDF」。</li><li>按「設定預設值」。</li></ol><p><small>如果只打開預設應用程式清單，請在上方搜尋「.pdf」再選。</small></p>",
      () => hostK.postMessage("default"),
      "打開 Windows 設定",
    );
  }
  E("defYes").onclick = askDefault;
  E("defNo").onclick = () => {
    try {
      localStorage.setItem("pdf-default", "no");
    } catch {}
    defBox.hidden = true;
    say("不會再詢問。之後可從「檔案 → 設為預設 PDF 程式」更改。");
  };

  // ----- 檢視切換：單頁、兩頁並排、連續捲動 -----
  // 三種都在編輯畫面裡：其他頁排在旁邊，點哪一頁就編輯哪一頁
  let cover9 = false;
  const VIEWS9 = [
      ["one", "單頁", "M7 3h10v18H7Z", "1"],
      ["two", "兩頁並排", "M3 5h8v14H3ZM13 5h8v14h-8Z", "2"],
      ["all", "連續捲動", "M6 2v7h12V2M6 22v-9h12v9", "3"],
    ],
    marks9 = [];
  function viewSeg() {
    const s = document.createElement("span");
    s.className = "view9";
    s.setAttribute("role", "group");
    s.setAttribute("aria-label", "檢視方式");
    for (const [m, name, d, key] of VIEWS9) {
      const b = document.createElement("button");
      b.innerHTML = icon(d) + "<span>" + name.slice(0, 2) + "</span>";
      b.title = name + "（" + key + "）";
      b.setAttribute("aria-label", name);
      b.dataset.view = m;
      b.onclick = (e) => {
        e.stopPropagation();
        setView(m);
      };
      s.append(b);
      marks9.push(b);
    }
    return s;
  }
  function markView() {
    const now = reader.hidden ? see : rd.mode;
    for (const b of marks9) b.setAttribute("aria-pressed", b.dataset.view === now);
    coverBtn.hidden = see !== "two";
    coverBtn.setAttribute("aria-pressed", cover9);
  }
  function setView(m) {
    if (!doc || locked) return;
    if (!reader.hidden) {
      rd.mode = m;
      rd.zoom = 1;
      rdShow();
      return rdView.focus();
    }
    if (m === see) return;
    endType();
    if (trimC) commitC();
    leavePage();
    see = m;
    // 兩頁先整頁放進畫面，一眼看到左右兩頁
    if (m === "two" || (m === "one" && desk.classList.contains("projection"))) zoom = "page";
    aim9 = true;
    markView();
    if (desk.classList.contains("projection")) tip9(VIEWS9.find((v) => v[0] === m)[1], 1500);
    show();
  }
  const flow9 = document.createElement("div"),
    coverBtn = document.createElement("button"),
    size9 = new WeakMap(); // 文件 → 每頁大小
  flow9.id = "flow9";
  coverBtn.id = "cover9";
  coverBtn.textContent = "封面單獨";
  coverBtn.title = "第一頁單獨一頁，後面兩頁一組，和翻開的課本一樣";
  coverBtn.hidden = true;
  try {
    cover9 = localStorage.getItem("pdf-cover") === "1";
  } catch {}
  coverBtn.onclick = () => {
    cover9 = !cover9;
    try {
      localStorage.setItem("pdf-cover", cover9 ? "1" : "");
    } catch {}
    aim9 = true;
    markView();
    show();
  };
  let aim9 = false, // 換頁後要捲到那一頁
    soft9 = false, // 點頁面或捲動造成的換頁，不要再捲
    eye9 = null,
    laid9 = -1;
  // 兩頁一組的第一頁
  const head9 = (i) => {
      const o = cover9 ? 1 : 0;
      return i < o ? 0 : i - ((i - o) % 2);
    },
    pair9 = (i) => {
      const a = head9(i);
      return (cover9 && !a) || a + 1 >= pages.length ? [a] : [a, a + 1];
    };
  hop = (d) => {
    if (see !== "two") return pos + d;
    const p = pair9(pos);
    return d > 0 ? p.at(-1) + 1 : p[0] ? head9(p[0] - 1) : -1;
  };
  async function sizeOf9(p) {
    const d = p.doc || doc,
      k = [p.i, p.r, p.crop].join("|");
    let m = size9.get(d);
    if (!m) size9.set(d, (m = new Map()));
    if (!m.has(k)) m.set(k, await rdSize(p));
    return m.get(k);
  }
  const boxAt9 = (i) => [...flow9.children].find((b) => +b.dataset.at === i);
  function marks9On(b) {
    const { p9: p, s9: s } = b,
      c = b.base9;
    b.ink9?.remove();
    b.ink9 = null;
    if (!c || !p.marks.length) return;
    const o = mk(c.width, c.height);
    draw(o, p.marks, s.w, s.h, p.r, { dx: s.dx, dy: s.dy, fullW: s.v.width, fullH: s.v.height });
    c.after(o);
    b.ink9 = o;
  }
  function wipe9(b) {
    b.turn9 = (b.turn9 || 0) + 1;
    b.job9?.cancel();
    b.job9 = null;
    for (const c of [b.base9, b.ink9]) if (c) ((c.width = 0), c.remove());
    b.base9 = b.ink9 = null;
  }
  function setBase9(b, c) {
    if (b.base9) ((b.base9.width = 0), b.base9.remove());
    b.base9 = c;
    b.prepend(c);
    marks9On(b);
  }
  // 目前這頁由編輯畫布顯示，其他頁各畫一張
  async function draw9(b) {
    const t = (b.turn9 = (b.turn9 || 0) + 1),
      { p9: p, s9: s } = b;
    b.job9?.cancel();
    if (!b.base9) {
      const j = stock.get(stockKey(p)),
        pic = j && (await createImageBitmap(j).catch(() => null));
      if (pic && b.turn9 === t && !b.base9) {
        const c = mk(pic.width, pic.height);
        c.getContext("2d").drawImage(pic, 0, 0);
        setBase9(b, c);
      }
      pic?.close();
      if (b.turn9 !== t) return;
      // 快速捲過的頁面不畫
      if (see === "all") await new Promise((ok) => setTimeout(ok, 110));
      if (b.turn9 !== t) return;
    }
    const d = sharp(s.w, s.h, b.k9 * Math.max(1, devicePixelRatio)),
      c = mk(Math.ceil(s.w * d), Math.ceil(s.h * d)),
      job = renderTo(c, p, s, d, 1);
    b.job9 = job;
    try {
      await job.promise;
    } catch {
      return;
    }
    if (b.turn9 !== t) return ((c.width = 0), undefined);
    b.job9 = null;
    b.fine9 = b.k9;
    setBase9(b, c);
  }
  const need9 = (b) => b.near9 && +b.dataset.at !== pos && (!b.base9 || b.fine9 !== b.k9);
  // 換到別頁前，把這頁現在的樣子留在原位
  leavePage = () => {
    const b = paperEl.parentNode;
    if (!b?.p9) return;
    const p = pages.find((q) => q.uid === b.p9.uid && (q.doc || doc) === (b.p9.doc || doc));
    if (!p || p === cur() || paperEl.style.visibility === "hidden") return;
    if (!sheet.width || paperEl.dataset.rough || p.crop !== b.p9.crop || p.r !== b.p9.r || p.w === undefined) return;
    const c = mk(sheet.width, sheet.height);
    c.getContext("2d").drawImage(sheet, 0, 0);
    b.p9 = p;
    b.turn9 = (b.turn9 || 0) + 1;
    b.fine9 = b.k9;
    setBase9(b, c);
  };
  const paperEl = E("paper");
  layPages = async (p, seq) => {
    if (see === "one") {
      if (paperEl.parentNode !== stage) {
        eye9?.disconnect();
        for (const b of flow9.children) wipe9(b);
        stage.append(paperEl);
        flow9.remove();
        flow9.replaceChildren();
        stage.classList.remove("many");
        laid9 = -1;
      }
      return null;
    }
    const list = see === "two" ? pair9(pos) : pages.map((_, i) => i),
      sizes = [];
    for (let i = 0; i < list.length; i += 40) {
      sizes.push(...(await Promise.all(list.slice(i, i + 40).map((n) => sizeOf9(pages[n])))));
      if (seq !== serial) return null;
    }
    const here = list.indexOf(pos),
      dim = sizes.map((s, n) => (n === here ? { w: p.w, h: p.h } : s)),
      room = desk.classList.contains("projection") ? 0 : 36,
      gap = desk.classList.contains("projection") && see === "two" ? 2 : 14,
      W = stage.clientWidth - room,
      H = stage.clientHeight - room,
      wide = Math.max(...dim.map((d) => d.w)),
      tall = Math.max(...dim.map((d) => d.h)),
      sum = see === "two" ? (dim.length > 1 ? dim[0].w + dim[1].w : wide * 2) : wide,
      fitW = (W - (see === "two" ? gap : 0)) / sum,
      s = Math.max(0.04, typeof zoom === "number" ? zoom : zoom === "page" ? Math.min(fitW, H / tall) : fitW);
    // 記住目前看到的位置，縮放或增減頁面後回到同一處
    const was = paperEl.parentNode?.p9 ? paperEl.parentNode : null,
      keep = was && was.offsetHeight ? (stage.scrollTop - was.offsetTop) / was.offsetHeight : 0,
      old = [...flow9.children],
      boxes = list.map((n, k) => {
        const q = pages[n];
        let b = old.find((x) => x.p9 === q) || old.find((x) => x.p9.uid === q.uid && x.p9.i === q.i && (x.p9.doc || doc) === (q.doc || doc) && !x.used9);
        if (!b) {
          b = document.createElement("div");
          b.className = "pg9";
        }
        const changed = b.p9 && b.p9 !== q,
          turned = b.s9 && b.s9 !== sizes[k];
        b.used9 = true;
        b.p9 = q;
        b.s9 = sizes[k];
        b.k9 = s;
        b.dataset.at = n;
        b.setAttribute("role", "group");
        b.setAttribute("aria-label", "第 " + (n + 1) + " 頁");
        b.style.width = dim[k].w * s + "px";
        b.style.height = dim[k].h * s + "px";
        if (turned) wipe9(b);
        else if (changed) marks9On(b);
        return b;
      });
    for (const b of old) if (!boxes.includes(b)) (wipe9(b), eye9?.unobserve(b));
    const box = boxes[here],
      moved = paperEl.parentNode !== box;
    if (moved) {
      box.append(paperEl);
      paperEl.style.visibility = "hidden";
    }
    if (boxes.length !== old.length || boxes.some((b, n) => b !== old[n])) flow9.replaceChildren(...boxes);
    for (const b of boxes) b.used9 = false;
    flow9.className = see;
    flow9.style.gap = gap + "px";
    if (flow9.parentNode !== stage) {
      stage.append(flow9);
      stage.classList.add("many");
      eye9 = null;
    }
    // 只畫看得到和快要看到的頁面，離開很遠就放掉
    eye9 ||= new IntersectionObserver(
      (es) => {
        for (const { target: b, isIntersecting: on } of es) {
          b.near9 = on;
          if (!on) wipe9(b);
          else if (need9(b)) draw9(b).catch(() => {});
        }
      },
      { root: stage, rootMargin: "700px 0px" },
    );
    for (const b of boxes) {
      b.classList.toggle("now", b === box);
      eye9.observe(b);
      if (need9(b)) draw9(b).catch(() => {});
    }
    if (see === "all") {
      const far = pos !== laid9 && !soft9;
      if (aim9 || far) stage.scrollTop = Math.max(0, box.offsetTop - 12);
      else if (!moved) stage.scrollTop = box.offsetTop + keep * box.offsetHeight;
    } else if (aim9 || (!soft9 && !list.includes(laid9))) stage.scrollTo(0, 0);
    aim9 = soft9 = false;
    laid9 = pos;
    return { s, base: moved && box.base9?.width && box.fine9 === s ? box.base9 : null };
  };
  // 點另一頁：先換過去，再把這一下交給編輯畫布，畫筆可以直接下筆
  async function step9(i) {
    endType();
    leavePage();
    pos = i;
    soft9 = true;
    await show();
    return pos === i;
  }
  const other9 = (e) => {
      if (see === "one" || !doc || locked) return -1;
      const b = e.target.closest?.(".pg9");
      return b && +b.dataset.at !== pos ? +b.dataset.at : -1;
    },
    same9 = (type, e, more = {}) =>
      new (type === "click" ? MouseEvent : PointerEvent)(type, {
        bubbles: true,
        cancelable: true,
        clientX: e.clientX,
        clientY: e.clientY,
        button: e.button,
        buttons: e.buttons,
        pointerId: e.pointerId,
        pointerType: e.pointerType,
        isPrimary: e.isPrimary,
        pressure: e.pressure,
        shiftKey: e.shiftKey,
        altKey: e.altKey,
        ctrlKey: e.ctrlKey,
        ...more,
      });
  // 轉交時手指可能已經離開，抓不到指標也照樣畫
  const hold9 = ink.setPointerCapture.bind(ink);
  ink.setPointerCapture = (id) => {
    try {
      hold9(id);
    } catch {}
  };
  let eat9 = 0;
  stage.addEventListener(
    "pointerdown",
    async (e) => {
      const i = other9(e);
      if (i < 0 || e.ghost9 || !e.isPrimary) return;
      // 手形用點的才換頁，按住是要捲動
      if (mode === "read" && e.button === 0) return;
      e.stopPropagation();
      if (e.button === 0) e.preventDefault();
      eat9 = e.timeStamp;
      let up = null;
      const end = (u) => u.pointerId === e.pointerId && (up = u);
      window.addEventListener("pointerup", end, true);
      window.addEventListener("pointercancel", end, true);
      const ok = await step9(i);
      window.removeEventListener("pointerup", end, true);
      window.removeEventListener("pointercancel", end, true);
      if (!ok || e.button || ["pick", "form"].includes(mode) || up?.type === "pointercancel") return;
      ink.dispatchEvent(Object.assign(same9("pointerdown", e), { ghost9: true }));
      if (up) ink.dispatchEvent(same9("pointerup", up));
    },
    true,
  );
  stage.addEventListener(
    "click",
    async (e) => {
      if (e.ghost9) return;
      if (e.timeStamp - eat9 < 400 && other9(e) >= 0) return e.stopImmediatePropagation();
      const i = other9(e);
      if (i < 0 || mode !== "read") return;
      e.stopImmediatePropagation();
      if ((await step9(i)) && desk.classList.contains("projection")) ink.dispatchEvent(Object.assign(same9("click", e), { ghost9: true }));
    },
    true,
  );
  // 連續捲動：停下來後，目前頁跟著換成眼前這一頁
  let rest9 = 0;
  stage.addEventListener(
    "scroll",
    () => {
      if (see !== "all" || !doc) return;
      const r = stage.getBoundingClientRect(),
        kids = flow9.children;
      let lo = 0,
        hi = kids.length - 1;
      while (lo < hi) {
        const m = (lo + hi) >> 1;
        if (kids[m].getBoundingClientRect().bottom < r.top + r.height * 0.4) lo = m + 1;
        else hi = m;
      }
      const seen = (b) => {
          if (!b) return 0;
          const q = b.getBoundingClientRect();
          return Math.max(0, Math.min(q.bottom, r.bottom) - Math.max(q.top, r.top)) / Math.min(q.height, r.height);
        },
        left = seen(boxAt9(pos));
      if (document.activeElement !== num) num.value = (left < 0.4 ? lo : pos) + 1;
      clearTimeout(rest9);
      rest9 = setTimeout(() => {
        if (see !== "all" || lo === pos || left >= 0.4 || locked || typing || trimC || pending || moving || plot) return;
        if ((sel >= 0 || content || pickedNow()) && left > 0) return;
        step9(lo);
      }, 160);
    },
    { passive: true },
  );
  E("whole").after(viewSeg(), coverBtn);
  for (const b of bars9) b.root.querySelector(":scope>.corner9").append(viewSeg());
  window.addEventListener(
    "keydown",
    (e) => {
      if (e.ctrlKey || e.metaKey || e.altKey || !"123".includes(e.key) || e.isComposing) return;
      if (desk.hidden || locked || !doc || document.querySelector("dialog[open]")) return;
      if (e.target.closest?.("input,textarea,select,[contenteditable]")) return;
      e.preventDefault();
      setView(VIEWS9[e.key - 1][0]);
    },
    true,
  );
  for (const b of marks9) b.setAttribute("aria-pressed", b.dataset.view === "one");

  // ===== 編輯原有文字：沿用 PDF 內嵌的字型、顏色與每個字的位置 =====
  // 物件多了 cells：m.text 每個字元對應 [字型裡的字碼, 樣式編號, 前進寬度, 換行資料]
  // 樣式 st：{ f 字型, c 顏色, s 字級, b 粗體, g 備用字型 }
  const faceTab = new Map(), // 字型名稱 → { data, glyphs: 字 → [字碼, 寬度比例] }
    rowsOf = new WeakMap();
  // 方正「F-BZ」符號字型沒有正確的文字對應，實際是 1. (1) ① 這些編號
  let bzMap = null;
  function bzChar(t) {
    if (!bzMap) {
      bzMap = new Map();
      const d = new TextDecoder("gbk");
      for (const [from, to] of [
        [0xb1, 0x2488],
        [0xc5, 0x2474],
        [0xd9, 0x2460],
      ])
        for (let i = 0; i < 20; i++) if (from + i < 0xff) bzMap.set(d.decode(new Uint8Array([0xd3, from + i])), String.fromCharCode(to + i));
    }
    return bzMap.get(t) || t;
  }
  async function ownFace(data) {
    let a = 2166136261;
    for (let i = 0; i < data.length; i++) a = Math.imul(a ^ data[i], 16777619);
    const name = "own" + (a >>> 0).toString(36) + "_" + data.length.toString(36);
    if (!faceTab.has(name)) {
      const f = new FontFace(name, data);
      await f.load();
      document.fonts.add(f);
      faceTab.set(name, { data, glyphs: new Map() });
    }
    return name;
  }
  const cleanCh = (c) => (/[\u2e80-\u2fdf\uf900-\ufaff]/.test(c) ? c.normalize("NFKC") : c);
  // 把一個文字區塊整理成 { text, cells, st, ... }；字型讀不到就回傳 null，改用一般方式
  async function richOf(b, s, p) {
    try {
      const V = p.view.transform,
        names = new Map();
      for (const id of new Set(b.runs.map((r) => r.font))) {
        const data = s.pg.commonObjs.get(id)?.data;
        names.set(id, data?.length ? await ownFace(data) : "");
      }
      // 這一頁同字型出現過的字都能拿來用
      for (const r of s.runs) {
        const t = faceTab.get(names.get(r.font));
        if (t && r.fs) for (const q of r.q) if (q.t.length === 1 && q.w > 0 && !t.glyphs.has(q.t)) t.glyphs.set(cleanCh(q.t), [q.c, q.w]);
      }
      const st = [],
        styleOf = (r, size) => {
          const f = names.get(r.font),
            o = { f, c: r.color, s: Math.round(size * 100) / 100, b: !!s.faces[r.font]?.bold, g: s.faces[r.font]?.family || "sans-serif" },
            i = st.findIndex((x) => x.f === o.f && x.c === o.c && x.s === o.s && x.g === o.g);
          return i < 0 ? st.push(o) - 1 : i;
        };
      let text = "";
      const cells = [],
        base = b.lines[0].y;
      let dx0 = 0;
      b.lines.forEach((l, n) => {
        const list = [];
        for (const r of l.runs) {
          const [x] = put(V, r.x, r.y),
            [u] = put(V, r.u, r.v),
            y = put(V, r.x, r.y)[1],
            size = Math.hypot(...put([V[0], V[1], V[2], V[3], 0, 0], ...r.up)),
            k = styleOf(r, size);
          for (const q of r.q) list.push({ t: q.t, c: q.c, k, x: x + (u - x) * q.a, u: x + (u - x) * q.z, size, y });
        }
        list.sort((a, c) => a.x - c.x);
        // 行尾空白不留
        while (list.length && !list.at(-1).t.trim() && list.at(-1).t) list.pop();
        if (!list.length) return;
        let mark = null;
        if (cells.length) {
          const row = { x: list[0].x - b.box[0], y: l.y - b.lines[n - 1].y };
          if (b.joins[n - 1] === "") mark = row;
          else {
            text += b.joins[n - 1];
            cells.push(["", cells.at(-1)[1], b.joins[n - 1] === "\n" ? 0 : null, b.joins[n - 1] === "\n" ? row : 0]);
            if (b.joins[n - 1] !== "\n") mark = row;
          }
        } else dx0 = list[0].x - b.box[0];
        list.forEach((o, i) => {
          const next = list[i + 1],
            t = o.t ? [...o.t].map(cleanCh).join("") : "\ufffd",
            step = (next ? next.x : o.u) - o.x,
            gap = next ? next.x - o.u : 0,
            space = gap > o.size * 0.18 && /[!-~]$/.test(t) && /^[!-~]/.test(next.t);
          for (let j = 0; j < t.length; j++) {
            text += t[j];
            cells.push([j ? "" : o.c, o.k, j ? 0 : space ? o.u - o.x : step, mark || 0]);
            mark = null;
          }
          if (space) {
            text += " ";
            cells.push(["", o.k, gap, 0]);
          }
        });
      });
      if (text.length !== cells.length || !cells.length) return null;
      return {
        text,
        cells,
        st,
        cellText: text,
        was: { size: st[cells[0][1]].s, color: b.color, family: "own:" + b.family, bold: b.bold, lead: Math.round(b.lead * 1000) / 1000 },
        dx0,
        wide: b.box[2],
        ...evenEnd(b, V),
        base,
      };
    } catch (e) {
      console.warn(e);
      return null;
    }
  }
  // 原稿各行右邊對得齊，就是左右對齊的段落；記下右邊界
  function evenEnd(b, V) {
    const list = [];
    b.lines.forEach((l, n) => {
      if (n === b.lines.length - 1 || b.joins[n] === "\n") return;
      list.push(Math.max(...l.runs.flatMap((r) => r.q.filter((q) => q.t.trim()).map((q) => put(V, r.x, r.y)[0] + (put(V, r.u, r.v)[0] - put(V, r.x, r.y)[0]) * q.z))) - b.box[0]);
    });
    if (list.length < 2) return {};
    list.sort((p, q) => p - q);
    return list.at(-1) - list[0] < b.size * 0.8 ? { full: Math.round(list[list.length >> 1] * 100) / 100 } : {};
  }
  const rich = (m) => !!m.cells && m.cellText === m.text;
  function cellFont(m, st) {
    const plain = m.family !== m.was.family,
      k = m.size / m.was.size,
      extra = m.bold && !m.was.bold,
      own = !plain && st.f,
      base = font({ italic: st.i ?? m.italic, size: st.s * k, bold: st.w !== undefined ? st.w : own ? extra : m.bold || (st.b && !(!m.bold && m.was.bold)), family: plain ? m.family : st.g });
    return own ? base.replace(/px /, 'px "' + st.f + '", ') : base;
  }
  // 排成一列一列：[{ x, y, list: [[索引, x, 寬]], end }]，座標相對於物件左上角
  function richRows(m) {
    const seen = rowsOf.get(m);
    if (seen) return seen;
    const k = m.size / m.was.size,
      plain = m.family !== m.was.family,
      loose = m.lead / m.was.lead,
      fonts = m.st.map((s) => cellFont(m, s)),
      limit3 = m.wrap || (m.full || m.wide || 0) * k * 1.02 + 0.5,
      roomy = (m.gap5 || 0) * (m.size / m.was.size),
      rows = [],
      gap0 = m.was.size * m.was.lead;
    let x = m.dx0 * k,
      y = m.was.size * k,
      row = { x, y, list: [], from: 0 };
    const cut = (from, nx, dy) => {
      row.end = x;
      row.free = free;
      rows.push(row);
      x = nx;
      y += dy;
      row = { x, y, list: [], from };
    };
    let hang = 0, // 自動換行時對齊的左緣
      free = !!m.wrap || plain; // 這一段改過字，改由程式重新換行
    // 改過的段落才重新換行
    const touched = new Set(m.edited || []);
    let para = 0;
    const freeNow = () => !!m.wrap || plain || !!m.gap5 || touched.has(para);
    free = freeNow();
    for (let i = 0; i < m.cells.length; i++) {
      const [g, s, a, br] = m.cells[i],
        t = m.text[i];
      if (t === "\n") {
        row.list.push([i, x, 0]);
        para++;
        free = freeNow();
        hang = 0;
        cut(i + 1, br ? br.x * k : row.x, (br ? br.y : gap0) * k * loose);
        continue;
      }
      if (br) {
        hang = br.x * k;
        if (!free) cut(i, hang, br.y * k * loose);
      }
      let w = a === null || a === undefined || plain ? null : a * k;
      if (w === null) {
        sketch.font = fonts[s];
        w = sketch.measureText(g && !plain ? g : t).width;
      }
      if (free && row.list.length && t.trim() && x + w > limit3 && !/[，。、．！？；：」』）》〉】〕”’…‥·～,.!?;:)\]}]/.test(t)) {
        // 英文單字與數字不從中間切開
        let from = i;
        if (/[!-~]/.test(t)) while (from > row.from + 1 && /[!-~]/.test(m.text[from - 1])) from--;
        if (from <= row.from + 1) from = i;
        const back = row.list.splice(row.list.findIndex((q) => q[0] >= from) >= 0 ? row.list.findIndex((q) => q[0] >= from) : row.list.length);
        if (back.length) x = back[0][1];
        cut(from, hang, gap0 * k * loose);
        for (const q of back) {
          row.list.push([q[0], x, q[2]]);
          x += q[2];
        }
      }
      if (w) w += roomy;
      row.list.push([i, x, w]);
      x += w;
    }
    row.end = x;
    row.free = free;
    rows.push(row);
    lineUp(m, rows, k);
    rowsOf.set(m, rows);
    return rows;
  }
  // 每一列的左右對齊。沒指定時，改過的段落照原稿的左右對齊排好
  function lineUp(m, rows, k) {
    const room = m.wrap || (m.full || m.wide || 0) * k,
      latin = /[!-~]/;
    rows.forEach((r, n) => {
      const how = m.align || (r.free && m.full ? "justify" : ""),
        last = m.text[r.list.at(-1)?.[0]] === "\n" || n === rows.length - 1,
        first = !n || m.text[r.from - 1] === "\n";
      if (!how || !r.list.length) return;
      let z = r.list.length - 1;
      while (z > 0 && !m.text[r.list[z][0]].trim()) z--;
      const end = r.list[z][1] + r.list[z][2],
        wide = end - r.x;
      let by = 0;
      if (how === "left") by = first && !last && rows[n + 1].x < r.x ? 0 : -r.x;
      if (how === "center") by = (room - wide) / 2 - r.x;
      if (how === "right") by = room - wide - r.x;
      if (by) {
        for (const q of r.list) q[1] += by;
        r.x += by;
        r.end += by;
      }
      if (how !== "justify" || last) return;
      const left = room - end;
      if (left > room * 0.35 || left < -m.size * 1.2 || Math.abs(left) < 0.05) return;
      const open5 = [];
      for (let i = 0; i < z; i++) {
        const a = m.text[r.list[i][0]],
          b = m.text[r.list[i + 1][0]];
        if (r.list[i][2] > 0 && !(latin.test(a) && latin.test(b))) open5.push(i);
      }
      if (!open5.length) return;
      const each = left / open5.length;
      let add = 0,
        o = 0;
      r.list.forEach((q, i) => {
        q[1] += add;
        if (open5[o] === i) {
          q[2] += each;
          add += each;
          o++;
        }
      });
      r.end += add;
    });
  }
  // 改一段字的樣式；change 收到原樣式，回傳新樣式。字級變了，字寬跟著變
  function restyle(m, a, z, change) {
    const st = m.st.slice(),
      seen = new Map(),
      cells = m.cells.slice();
    for (let i = a; i < z; i++) {
      const c = cells[i],
        s = c[1];
      if (!seen.has(s)) {
        const want = { ...st[s], ...change(st[s]) },
          key = JSON.stringify(want);
        let at = st.findIndex((x) => JSON.stringify(x) === key);
        if (at < 0) at = st.push(want) - 1;
        seen.set(s, [at, want.s / st[s].s]);
      }
      const [at, k] = seen.get(s);
      cells[i] = [c[0], at, c[2] ? c[2] * k : c[2], c[3]];
    }
    return { st, cells, fancy: true };
  }
  function richBounds(m) {
    const rows = richRows(m),
      k = m.size / m.was.size;
    return [m.x, m.y, m.wrap || Math.max((m.wide || 0) * k, ...rows.map((r) => r.end)), rows.at(-1).y + m.was.size * k * 0.28];
  }
  function richDraw(g, m) {
    const fonts = m.st.map((s) => cellFont(m, s)),
      plain = m.family !== m.was.family,
      same = m.color === m.was.color;
    g.textBaseline = "alphabetic";
    g.textAlign = "left";
    let now = -1;
    const size = m.size / m.was.size;
    for (const r of richRows(m)) {
      let from = null;
      const line5 = (to) => {
        if (from && to > from.x) {
          g.fillStyle = from.c;
          g.fillRect(m.x + from.x, m.y + r.y + from.s * 0.13, to - from.x, Math.max(0.4, from.s * 0.055));
          now = -1;
        }
        from = null;
      };
      for (const [i, x, w] of r.list) {
        const look = m.st[m.cells[i][1]],
          under = (look.u ?? m.under) && m.text[i] !== "\n",
          ink5 = same || look.k ? look.c : m.color;
        if (from && (!under || from.c !== ink5)) line5(x);
        if (under && !from) from = { x, c: ink5, s: look.s * size };
        const [c, s] = m.cells[i],
          t = m.text[i];
        if ((!c && !t.trim()) || t === "\ufffd" && !c) continue;
        if (!c && m.cells[i][2] === 0) continue; // 合字的後半
        if (s !== now) {
          g.font = fonts[s];
          g.fillStyle = same || m.st[s].k ? m.st[s].c : m.color;
          now = s;
        }
        g.fillText(c && !plain ? c : t, m.x + x, m.y + r.y - (look.v || 0) * (look.s0 || look.s) * size);
      }
      line5(r.end);
    }
  }
  // 打字後：找出改動的一段，新字沿用旁邊的字型與顏色
  function richEdit(m, text, caret) {
    const a = m.text,
      n = a.length,
      z = text.length;
    let i = 0;
    const most = Math.min(n, z, caret === undefined ? Infinity : z >= n ? caret - (z - n) : caret);
    while (i < most && a[i] === text[i]) i++;
    let j = 0;
    while (j < Math.min(n, z) - i && a[n - 1 - j] === text[z - 1 - j]) j++;
    const left = m.cells[i - 1],
      right = m.cells[i],
      gone = m.cells.slice(i, n - j),
      // 換掉的字、左邊的字、右邊的字，依序決定樣式
      lineStart = i === 0 || a[i - 1] === "\n",
      ref = (gone.length && a[i] !== "\n" && gone[0]) || (!lineStart && left) || (right && a[i] !== "\n" && right) || left || [0, 0],
      fresh = [...text.slice(i, z - j)].flatMap((t) => {
        let s = ref[1];
        if (t === "\n") return [["", s, 0, 0]];
        let hitG = faceTab.get(m.st[s].f)?.glyphs.get(t);
        // 同一段的另一種字型有這個字（例如中文裡的數字），就用那個字型、維持顏色
        if (!hitG)
          for (const [k, o] of m.st.entries()) {
            const h = o.g !== m.st[s].g && !/[!-~]/.test(t) ? null : faceTab.get(o.f)?.glyphs.get(t);
            if (h && Math.abs(o.s - m.st[s].s) < o.s * 0.2) {
              hitG = h;
              const { i: i5, u, v, w, k: k5, s0 } = m.st[s],
                want = { ...o, c: m.st[s].c, i: i5, u, v, w, k: k5, s0 },
                at = m.st.findIndex((x) => ["f", "c", "s", "i", "u", "v", "w", "k"].every((q) => x[q] === want[q]));
              if (at < 0) m = { ...m, st: [...m.st, want] };
              s = at < 0 ? m.st.length - 1 : at;
              break;
            }
          }
        const one = hitG ? [hitG[0], s, hitG[1] * m.st[s].s, 0] : ["", s, null, 0];
        return t.length > 1 ? [["", s, null, 0], ["", s, 0, 0]] : [one];
      });
    // 改到一半的合字與字距，重新量
    const cells = [...m.cells.slice(0, i), ...fresh, ...m.cells.slice(n - j)],
      paraOf = (str, at) => str.slice(0, at).split("\n").length - 1,
      p0 = paraOf(a, i),
      p1 = paraOf(a, n - j),
      grow = text.split("\n").length - a.split("\n").length,
      edited = new Set((m.edited || []).filter((q) => q < p0));
    for (let q = p0; q <= p1 + grow; q++) edited.add(q);
    for (const q of m.edited || []) if (q > p1) edited.add(q + grow);
    // 段落原本第一個字的換行資料，換字後要留著
    const lost = gone.find((c) => c[3] && c[3].x !== undefined);
    if (lost && fresh.length && text[i] !== "\n" && a[i] !== "\n") fresh[0][3] = lost[3];
    return { ...m, text, cellText: text, cells, edited: [...edited] };
  }

  // ----- 自己畫游標與選取範圍，讓它對準原本的字 -----
  const caretBox = document.createElement("div");
  caretBox.id = "caret9";
  caretBox.hidden = true;
  typer.after(caretBox);
  const richNow = () => typing && rich(cur().marks[typing.i]) && cur().marks[typing.i];
  // 字元索引 → [列, x]
  function spotOf(m, at) {
    const rows = richRows(m);
    for (let n = 0; n < rows.length; n++) {
      const r = rows[n],
        next = rows[n + 1];
      if (next && at >= next.from) continue;
      const q = r.list.find((o) => o[0] >= at);
      return [n, q ? q[1] : r.end];
    }
    return [rows.length - 1, rows.at(-1).end];
  }
  function indexAt(m, n, x) {
    const rows = richRows(m),
      r = rows[limit(n, 0, rows.length - 1)];
    for (const [i, a, w] of r.list) {
      if (m.text[i] === "\n") return i;
      if (x < a + w / 2) return i;
    }
    const last = r.list.at(-1);
    return last ? last[0] + 1 : r.from;
  }
  function indexFrom(m, e) {
    const [px, py] = point(e),
      q = matrix(m, cur()).inverse().transformPoint({ x: px, y: py }),
      rows = richRows(m),
      size = m.size;
    let n = rows.findIndex((r) => q.y - m.y < r.y + size * 0.35);
    if (n < 0) n = rows.length - 1;
    return indexAt(m, n, q.x - m.x);
  }
  function drawCaret() {
    const m = richNow();
    caretBox.hidden = !m;
    typer.classList.toggle("rich9", !!m);
    if (!m) return;
    const box3 = richBounds(m);
    const s = +ink.dataset.scale || 1,
      p = cur(),
      rows = richRows(m),
      a = typer.selectionStart,
      z = typer.selectionEnd,
      bar = (cls, x, y, w, h) => {
        const d = document.createElement("i");
        d.className = cls;
        Object.assign(d.style, { left: x * s + "px", top: y * s + "px", width: w * s + "px", height: h * s + "px" });
        return d;
      };
    caretBox.style.transform = new DOMMatrix().scale(s).translate(-p.dx, -p.dy).multiply(matrix(m, p)).translateSelf(m.x, m.y).scaleSelf(1 / s).toString();
    if (a === z) {
      const [n, x] = spotOf(m, a),
        d = bar("cur9", x, rows[n].y - m.size * 0.92, 0, m.size * 1.18);
      d.style.width = "";
      caretBox.replaceChildren(bar("edge", 0, 0, box3[2], box3[3]), d);
    } else {
      const [n0, x0] = spotOf(m, a),
        [n1, x1] = spotOf(m, z),
        list = [];
      for (let n = n0; n <= n1; n++) {
        const l = n === n0 ? x0 : rows[n].x,
          r = n === n1 ? x1 : Math.max(rows[n].end, l + m.size * 0.3);
        list.push(bar("pick", l, rows[n].y - m.size * 0.92, r - l, m.size * 1.18));
      }
      caretBox.replaceChildren(bar("edge", 0, 0, box3[2], box3[3]), ...list);
    }
  }
  document.addEventListener("selectionchange", () => richNow() && drawCaret());
  typer.addEventListener("select", drawCaret);
  let holdL = null;
  // 在頁面上按下後直接接著拖曳選字
  function dragPick(e) {
    if (!richNow()) return;
    holdL = typer.selectionStart;
    try {
      typer.setPointerCapture(e.pointerId);
    } catch {
      holdL = null;
    }
  }
  function pickTo(e) {
    const m = richNow();
    if (!m) return;
    const a = typer.selectionStart,
      z = indexFrom(m, e);
    typer.setSelectionRange(Math.min(a, z), Math.max(a, z), z < a ? "backward" : "forward");
    drawCaret();
  }
  typer.addEventListener("pointerdown", (e) => {
    const m = richNow();
    if (!m || e.button) return;
    e.preventDefault();
    typer.focus({ preventScroll: true });
    const at = indexFrom(m, e),
      from = e.shiftKey ? (typer.selectionDirection === "backward" ? typer.selectionEnd : typer.selectionStart) : at;
    holdL = from;
    typer.setSelectionRange(Math.min(from, at), Math.max(from, at), at < from ? "backward" : "forward");
    typer.setPointerCapture(e.pointerId);
    drawCaret();
  });
  typer.addEventListener("mousedown", (e) => richNow() && !e.button && e.preventDefault());
  typer.addEventListener("pointermove", (e) => {
    const m = richNow();
    if (!m || holdL === null || !(e.buttons & 1)) return;
    const at = indexFrom(m, e);
    typer.setSelectionRange(Math.min(holdL, at), Math.max(holdL, at), at < holdL ? "backward" : "forward");
    drawCaret();
  });
  for (const t of ["pointerup", "pointercancel"]) typer.addEventListener(t, () => (holdL = null));
  typer.addEventListener("dblclick", (e) => {
    const m = richNow();
    if (!m) return;
    e.preventDefault();
    const kind = (c) => (!c || c === "\n" ? "" : /\s/.test(c) ? " " : /[0-9A-Za-z_.]/.test(c) ? "a" : /[\u3400-\u9fff]/.test(c) ? "漢" : "點"),
      at = Math.min(indexFrom(m, e), m.text.length - 1),
      k = kind(m.text[at]);
    let a = at,
      z = at + 1;
    if (!k) return;
    while (a > 0 && kind(m.text[a - 1]) === k) a--;
    while (z < m.text.length && kind(m.text[z]) === k) z++;
    typer.setSelectionRange(a, z);
    drawCaret();
  });
  // 上下鍵、Home、End 依畫面上的列移動
  let wantX = null;
  typer.addEventListener(
    "keydown",
    (e) => {
      const m = richNow();
      if (!m || e.isComposing) return;
      if (!["ArrowUp", "ArrowDown", "Home", "End"].includes(e.key) || e.ctrlKey || e.metaKey || e.altKey) {
        wantX = null;
        return;
      }
      e.preventDefault();
      const back = typer.selectionDirection === "backward",
        head = back ? typer.selectionStart : typer.selectionEnd,
        tail = back ? typer.selectionEnd : typer.selectionStart,
        rows = richRows(m),
        [n, x] = spotOf(m, head);
      let to;
      if (e.key === "Home") to = indexAt(m, n, -1e6);
      else if (e.key === "End") to = indexAt(m, n, 1e6);
      else {
        wantX ??= x;
        const go3 = n + (e.key === "ArrowUp" ? -1 : 1);
        to = go3 < 0 ? 0 : go3 >= rows.length ? m.text.length : indexAt(m, go3, wantX);
      }
      // 自動換行的行尾和下一行開頭是同一個位置，停在行內
      if (e.key !== "Home" && rows[n + 1] && to === rows[Math.min(n + 1, rows.length - 1)].from && e.key === "End" && m.text[to - 1] !== "\n") to--;
      const from = e.shiftKey ? tail : to;
      typer.setSelectionRange(Math.min(from, to), Math.max(from, to), to < from ? "backward" : "forward");
      drawCaret();
    },
    true,
  );
  typer.addEventListener("keyup", () => richNow() && drawCaret());
  typer.addEventListener("blur", () => (caretBox.hidden = true));
  typer.addEventListener("focus", () => richNow() && drawCaret());

  // 完成後，沒改到的行換回原稿，只留改過的那幾行當物件
  async function keepLines(old, b, m, first) {
    const o = first.text.split("\n"),
      n = m.text.split("\n"),
      plainSame = !m.fancy && ["size", "color", "family", "bold", "lead", "x", "y", "tx", "ty", "turn", "scale", "wrap", "italic", "under", "align", "gap5"].every((k) => m[k] === first[k] || (["tx", "ty", "turn", "gap5"].includes(k) && Math.abs((m[k] || 0) - (first[k] || 0)) < 0.01));
    if (!plainSame || o.length !== n.length || o.length < 2 || b.hard.length !== o.length) return;
    let a = 0,
      z = o.length - 1;
    while (a < z && o[a] === n[a]) a++;
    while (z > a && o[z] === n[z]) z--;
    if (!a && z === o.length - 1) return;
    const from = n.slice(0, a).join("\n").length + (a ? 1 : 0),
      to = from + n.slice(a, z + 1).join("\n").length,
      rows = richRows(m),
      r0 = rows.find((r) => r.from === from);
    if (!r0) return;
    const text = m.text.slice(from, to),
      part = {
        ...m,
        text,
        cellText: text,
        cells: m.cells.slice(from, to),
        edited: (m.edited || []).filter((q) => q >= a && q <= z).map((q) => q - a),
        dx0: r0.x / (m.size / m.was.size),
        y: m.y + r0.y - m.size,
      };
    part.cells[0] = [...part.cells[0].slice(0, 3), 0];
    const page = cur(),
      runs = b.hard.slice(a, z + 1).flat();
    try {
      const next = await strip(old, runs, []);
      if (cur() !== page || typing || moving || locked) return;
      const k = page.marks.indexOf(m);
      if (k < 0) return;
      const marks = page.marks.slice();
      marks[k] = part;
      pages[pos] = { ...next, marks };
      version++;
      await show(true);
      if (sel === k) inspect(k);
    } catch (e) {
      console.warn(e);
    }
  }

  // ===== 右側面板：平常放常用工具，編輯內容時換成格式與物件 =====
  const sideM = document.createElement("aside"),
    listM = [
      ["insert3", "合併檔案"],
      ["tool:edit", "編輯內容"],
      ["pages5", "整理頁面", "M4 3h7v8H4ZM13 3h7v8h-7ZM4 13h7v8H4ZM16.500 14v6M13.500 17h6", "page"],
      ["sign", "簽名"],
      ["tool:form", "填表單"],
      ["tool:note", "便利貼", "", "teach"],
      ["word3", "轉成 Word"],
      ["quickConvert", "壓縮"],
      ["quickOcr", "OCR 辨識"],
      ["redact", "永久塗黑"],
      ["lock3", "加密"],
      ["print3", "列印"],
    ],
    fmt5 = [
      ["ital5", "斜體", "M10 4h8M6 20h8M14 4l-4 16"],
      ["line5", "底線", "M7 4v7a5 5 0 0 0 10 0V4M5 20h14"],
      ["sup5", "上標", "M4 8l9 11M13 8 4 19M16 5q4-3 4 0 0 2-4 4h4.500"],
      ["sub5", "下標", "M4 5l9 11M13 5 4 16M16 17q4-3 4 0 0 2-4 4h4.500"],
      ["lft5", "靠左", "M4 6h16M4 10h10M4 14h16M4 18h10"],
      ["ctr5", "置中", "M4 6h16M7 10h10M4 14h16M7 18h10"],
      ["rgt5", "靠右", "M4 6h16M10 10h10M4 14h16M10 18h10"],
      ["jus5", "左右對齊", "M4 6h16M4 10h16M4 14h16M4 18h16"],
    ],
    obj5 = [
      ["flipV5", "上下翻面", "M3 12h18M6 9V3l12 6ZM6 15v6l12-6Z"],
      ["flipH5", "左右翻面", "M12 3v18M9 6H3l6 12ZM15 6h6l-6 12Z"],
      ["cut5", "裁剪圖片", paths.crop],
      ["swap5", "更換圖片", "M3 5h13v9M3 5v12h8M4 15l4-4 4 4M14 19h7M18 16l3 3-3 3"],
      ["turnL5", "向左轉 90 度", "M4 5v5h5M4.500 10a8 8 0 1 1 0 5"],
      ["turnR5", "向右轉 90 度", "M20 5v5h-5M19.500 10a8 8 0 1 0 0 5"],
      ["up5", "移到最上層", PINS.front],
      ["down5", "移到最下層", PINS.back],
      ...["left", "center", "right", "top", "middle", "bottom"].map((k) => ["al5" + k, { left: "靠頁面左邊", center: "頁面水平置中", right: "靠頁面右邊", top: "靠頁面上方", middle: "頁面垂直置中", bottom: "靠頁面下方" }[k], PINS[k]]),
    ],
    chev5 = "M9 5l7 7-7 7";
  let fold5 = innerWidth < 1200,
    famM = null;
  try {
    const v = localStorage.getItem("pdf-tools5");
    if (v) fold5 = v === "0";
    edges5 = localStorage.getItem("pdf-edges") !== "0";
  } catch {}
  sideM.id = "side5";
  sideM.innerHTML =
    "<button id=fold5>" + icon(chev5) + "</button><div id=list5 role=group aria-label=常用工具></div>" +
    '<div id=edit5 hidden><div class=top5><b>編輯內容</b><button id=quit5 title="結束編輯（Esc）">' + icon("M6 6l12 12M18 6 6 18") + "關閉</button></div>" +
    "<h3>新增</h3><div id=add5>" +
    [["addT5", "文字", paths.text], ["addP5", "圖片", "M3 5h18v14H3ZM4 18l5-6 4 4 3-3 4 4M15 9h.1"], ["addL5", "連結", paths.link], ["addC5", "裁切頁面", paths.crop], ["addH5", "頁首頁尾", "M5 2h14v20H5ZM5 7h14M5 17h14"]]
      .map(([id, n, d]) => "<button id=" + id + ">" + icon(d || "M5 2h10l4 4v16H5Z") + n + "</button>")
      .join("") +
    "</div><h3>格式</h3><div id=slot5></div><h3>物件</h3><div id=obj5 class=pIcons>" +
    obj5.map((o) => tip(...o)).join("") +
    "</div><label id=edgeBox5><input id=edgeOn5 type=checkbox>顯示外框</label><small>點文字可以修改，拖曳外框可以移動。</small></div>";
  props.after(sideM);
  for (const [id, name, d, hue] of listM) {
    const t = list4.find((x) => x.id === id) || { id, hue },
      b = document.createElement("button"),
      go5 = () => (id === "pages5" ? editPages(true) : btn4(t)?.click());
    b.className = "hue-" + (hue || t.hue);
    b.dataset.go5 = id;
    b.title = name + (t.note ? "　" + t.note : "");
    b.innerHTML = icon(d || pathOf4(t)) + "<span>" + name + "</span>";
    b.onclick = go5;
    E("list5").append(b);
  }
  // 格式列多出來的按鈕，只在右側面板顯示
  const moreM = document.createElement("div");
  moreM.id = "fmt5";
  moreM.innerHTML =
    "<div class=pIcons>" + fmt5.map((o) => tip(...o)).join("") + "</div>" +
    '<label title="行距（倍）">行距<input id=lead5 type=number min=0.8 max=5 step=0.1></label><label title="字與字之間加寬或縮小（點）">字距<input id=gap5 type=number min=-5 max=30 step=0.5></label>';
  E("typeDel").before(moreM);

  function mark5() {
    return typing ? cur().marks[typing.i] : sel >= 0 && !extra.size ? cur()?.marks[sel] : null;
  }
  function set5(change3) {
    const m = mark5();
    if (!m || m.text === undefined) return;
    if (typing) {
      typed(change3);
      typer.focus({ preventScroll: true });
    } else if (m.locked) say("物件已鎖定，請先解除鎖定。");
    else updateMark((o) => pin(o, { ...o, ...change3 }, cur()));
  }
  // 有反白就只改那幾個字，否則整段一起改
  const part5 = (m) => (typing && rich(m) && typer.selectionStart < typer.selectionEnd ? [typer.selectionStart, typer.selectionEnd] : null),
    KEY5 = { bold: "w", italic: "i", under: "u" };
  function has5(m, k) {
    const r = part5(m);
    if (!rich(m)) return !!m[k];
    const at = r || [0, m.text.length],
      list = m.cells.slice(...at).map((c) => m.st[c[1]]);
    return list.length ? list.every((s) => s[KEY5[k]] ?? (k === "bold" ? m.bold : m[k])) : !!m[k];
  }
  function look5(k) {
    const m = mark5();
    if (!m || m.text === undefined) return;
    const on5 = !has5(m, k),
      r = part5(m);
    if (r) return set5(restyle(m, ...r, () => ({ [KEY5[k]]: on5 })));
    set5({ [k]: on5, ...(rich(m) && m.fancy ? restyle(m, 0, m.cells.length, () => ({ [KEY5[k]]: undefined })) : {}) });
  }
  function tint5(c) {
    const m = mark5(),
      r = m && part5(m);
    if (!m) return;
    if (r) typed(restyle(m, ...r, () => ({ c, k: 1 })));
    else set5({ color: c, ...(rich(m) && m.fancy ? restyle(m, 0, m.cells.length, () => ({ k: undefined })) : {}) });
  }
  function script5(v) {
    const m = mark5();
    if (!m || !rich(m)) return;
    const r = part5(m);
    if (!r) return say("先反白要改成" + (v > 0 ? "上標" : "下標") + "的字。");
    const off = m.cells.slice(...r).every((c) => Math.sign(m.st[c[1]].v || 0) === v);
    set5(
      restyle(m, ...r, (s) => {
        const full = s.s0 || s.s;
        return off ? { s: full, s0: undefined, v: undefined } : { s: Math.round(full * 62) / 100, s0: full, v: v > 0 ? 0.36 : -0.14 };
      }),
    );
  }
  on("ital5", () => look5("italic"));
  on("line5", () => look5("under"));
  on("sup5", () => script5(1));
  on("sub5", () => script5(-1));
  for (const [id, k] of [["lft5", "left"], ["ctr5", "center"], ["rgt5", "right"], ["jus5", "justify"]])
    on(id, () => set5({ align: mark5()?.align === k ? undefined : k }));
  E("lead5").onchange = (e) => set5({ lead: limit(+e.target.value || 1.3, 0.8, 5) });
  E("gap5").onchange = (e) => set5({ gap5: limit(+e.target.value || 0, -5, 30) });
  for (const id of ["lead5", "gap5"])
    E(id).onkeydown = (e) => {
      if (e.key === "Enter") e.target.blur();
      e.stopPropagation();
    };

  // 打字中直接換掉目前的物件（旋轉、對齊頁面），不固定左上角
  function swapIn5(m) {
    const p = cur(),
      marks = p.marks.slice();
    marks[typing.i] = m;
    pages[pos] = { ...p, marks };
    placeTyper();
    paint();
    typer.focus({ preventScroll: true });
  }
  const turn5 = (d) => {
    const m = mark5();
    if (!m || m.locked) return;
    if (typing) swapIn5({ ...m, turn: (m.turn || 0) + d });
    else updateMark((o) => ({ turn: (o.turn || 0) + d }));
  };
  on("flipV5", () => flip5(false));
  on("flipH5", () => flip5(true));
  on("cut5", () => trimImage());
  on("swap5", swapImage);
  on("turnL5", () => turn5(-90));
  on("turnR5", () => turn5(90));
  for (const [id, top] of [["up5", true], ["down5", false]])
    on(id, () => {
      const p = cur(),
        m = p.marks[sel];
      if (!m) return;
      const rest = p.marks.filter((_, i) => i !== sel);
      change({ ...p, marks: top ? [...rest, m] : [m, ...rest] });
      inspect(top ? rest.length : 0);
      controls();
    });
  for (const k of ["left", "center", "right", "top", "middle", "bottom"])
    on("al5" + k, () => {
      if (!typing) return sel >= 0 && align(k);
      const p = cur(),
        m = mark5(),
        [x, y, w, h] = boxOf(m, p);
      swapIn5(
        shift(
          m,
          { left: p.dx - x, center: p.dx + (p.w - w) / 2 - x, right: p.dx + p.w - w - x }[k] || 0,
          { top: p.dy - y, middle: p.dy + (p.h - h) / 2 - y, bottom: p.dy + p.h - h - y }[k] || 0,
          p,
        ),
      );
    });
  E("edgeOn5").checked = edges5;
  E("edgeOn5").onchange = (e) => {
    edges5 = e.target.checked;
    try {
      localStorage.setItem("pdf-edges", edges5 ? "1" : "0");
    } catch {}
    paint();
  };

  on("quit5", () => tool("read"));
  on("addT5", () => {
    tool("text");
    back5 = true;
    side5();
    say("點一下要加字的位置，打完會回到編輯內容。");
  });
  on("addP5", () => E("insert").click());
  on("addL5", () => tool("link"));
  on("addC5", () => tool("crop"));
  on("addH5", () => E("stamp").click());
  E("fold5").onclick = () => {
    fold5 = !fold5;
    try {
      localStorage.setItem("pdf-tools5", fold5 ? "0" : "1");
    } catch {}
    side5();
  };
  // 手機與窄視窗沒有右側面板，改放一顆關閉按鈕
  const exitM = document.createElement("button");
  exitM.id = "exit5";
  exitM.hidden = true;
  exitM.innerHTML = icon("M6 6l12 12M18 6 6 18") + "關閉編輯";
  exitM.onclick = () => tool("read");
  spaceG.append(exitM);

  const placeM = () => (exitM.style.right = Math.max(12, spaceG.clientWidth - stage.offsetLeft - stage.clientWidth + 14) + "px");
  new ResizeObserver(placeM).observe(stage);
  const homeBar = typeBar.nextSibling;
  let wasM = "";
  side5 = () => {
    const edit = content || back5,
      wide = desk.classList.contains("wide"),
      docked = edit && wide && !fold5,
      now = [edit, wide, fold5].join();
    exitM.hidden = !edit || docked;
    for (const b of E("list5").children) b.setAttribute("aria-pressed", b.dataset.go5 === (content ? "tool:edit" : "tool:" + mode));
    if (now === wasM) return paint5();
    wasM = now;
    sideM.classList.toggle("thin5", fold5);
    E("fold5").title = fold5 ? "展開右側面板" : "收合右側面板";
    E("fold5").setAttribute("aria-label", E("fold5").title);
    E("fold5").setAttribute("aria-expanded", !fold5);
    E("list5").hidden = docked;
    E("edit5").hidden = !docked;
    desk.classList.toggle("dock5", docked);
    if (docked) E("slot5").append(typeBar);
    else {
      spaceG.insertBefore(typeBar, homeBar);
      typeBar.classList.remove("off5");
      for (const q of typeBar.querySelectorAll("button,input,select")) q.disabled = false;
      typeBar.hidden = !typing;
      if (typing) placeTyper();
    }
    famM = null;
    refit();
    paint5();
  };
  paint5 = () => {
    if (!desk.classList.contains("dock5") || !cur()) return;
    const m = mark5(),
      word = m?.text !== undefined && !m.field,
      can = word && rich(m);
    typeBar.hidden = false;
    typeBar.classList.toggle("off5", !word);
    for (const q of typeBar.querySelectorAll("button,input,select")) q.disabled = !word;
    E("typeDel").disabled = !m;
    E("sup5").disabled = E("sub5").disabled = E("jus5").disabled = !can;
    for (const id of ["flipV5", "flipH5", "cut5", "swap5"]) E(id).disabled = !m?.im;
    for (const id of ["turnL5", "turnR5"]) E(id).disabled = !m;
    for (const id of ["up5", "down5"]) E(id).disabled = !m || !!typing;
    for (const q of sideM.querySelectorAll("[id^=al5]")) q.disabled = !m;
    if (!word) {
      E("typeSize").textContent = "";
      for (const id of ["lead5", "gap5"]) E(id).value = "";
      for (const q of typeBar.querySelectorAll("[aria-pressed]")) q.setAttribute("aria-pressed", false);
      return;
    }
    if (famM !== m.family) {
      famM = m.family;
      fontMenu(E("typeFont"), () => mark5()?.family, (v) => set5({ family: v }));
    }
    E("typeSize").textContent = Math.round(m.size * 10) / 10;
    for (const [id, k] of [["typeBold", "bold"], ["ital5", "italic"], ["line5", "under"]]) E(id).setAttribute("aria-pressed", has5(m, k));
    for (const [id, k] of [["lft5", "left"], ["ctr5", "center"], ["rgt5", "right"], ["jus5", "justify"]]) E(id).setAttribute("aria-pressed", m.align === k);
    if (document.activeElement !== E("lead5")) E("lead5").value = Math.round((m.lead || 1.3) * 100) / 100;
    if (document.activeElement !== E("gap5")) E("gap5").value = m.gap5 || 0;
    if (document.activeElement !== E("typeColor") && /^#[0-9a-f]{6}$/i.test(m.color)) E("typeColor").value = m.color;
  };
  document.addEventListener("selectionchange", () => typing && paint5());
  new MutationObserver(side5).observe(desk, { attributes: true, attributeFilter: ["class"] });
  side5();

  // ===== 新版通知 =====
  // 只讀網站上的 version.json 比對版本，不會傳出檔案或使用紀錄。下載網址固定寫在程式裡。
  const SITEN = "https://power19881210.github.io/pdf-tools/",
    nowN = document.querySelector("#desk .brand b").textContent.trim(),
    cardN = document.createElement("section"),
    rowN = document.createElement("button"),
    hourN = 36e5;
  let newsN = {};
  try {
    newsN = JSON.parse(localStorage.getItem("pdf-news") || "{}") || {};
  } catch {}
  const keepN = (o) => {
      newsN = { ...newsN, ...o };
      try {
        localStorage.setItem("pdf-news", JSON.stringify(newsN));
      } catch {}
    },
    newerN = (a, b) => {
      const p = String(a).split("."),
        q = String(b).split(".");
      for (let i = 0; i < 4; i++) {
        const d = (+p[i] || 0) - (+q[i] || 0);
        if (d) return d > 0;
      }
      return false;
    };
  async function readN(url) {
    const r = await fetch(url, { cache: "no-store", credentials: "omit", signal: AbortSignal.timeout(12000) });
    if (!r.ok) throw Error("version");
    const j = await r.json();
    if (!/^\d+(\.\d+){1,3}$/.test(j?.v)) throw Error("version");
    return { v: j.v, notes: (Array.isArray(j.notes) ? j.notes : []).filter((t) => typeof t === "string").slice(0, 6).map((t) => t.slice(0, 80)) };
  }
  cardN.id = "cardN";
  cardN.hidden = true;
  cardN.setAttribute("role", "status");
  desk.append(cardN);
  function showN(title, notes, note, buttons) {
    const h = document.createElement("b"),
      ul = document.createElement("ul"),
      p = document.createElement("p"),
      box = document.createElement("div");
    h.textContent = title;
    p.textContent = note;
    ul.append(...notes.map((t) => Object.assign(document.createElement("li"), { textContent: t })));
    for (const [name, run, main] of buttons) {
      const b = document.createElement("button");
      b.textContent = name;
      if (main) b.className = "primary";
      b.onclick = () => {
        cardN.hidden = true;
        run?.();
      };
      box.append(b);
    }
    cardN.replaceChildren(h, ...(notes.length ? [ul] : []), ...(note ? [p] : []), box);
    cardN.hidden = false;
  }
  const busyN = () => desk.classList.contains("projection") || document.fullscreenElement || document.querySelector("dialog[open]") || !cardN.hidden;
  function offerN(f) {
    rowN.textContent = "有新版 " + f.v;
    rowN.classList.add("newN");
    showN(
      "Leafold PDF " + f.v + " 可以更新了",
      f.notes,
      hostK ? "目前是 " + nowN + "。下載後請先存檔、關閉程式，再點兩下安裝檔，會直接蓋過舊版。" : "目前是 " + nowN + "。請先存檔，再重新整理。",
      [
        hostK ? ["下載新版", () => window.open(SITEN + "PDFHelperSetup.msi?v=" + f.v, "_blank", "noopener"), true] : ["重新整理", () => location.reload(), true],
        ["明天再說", () => keepN({ later: Date.now() + 20 * hourN })],
        ["略過這版", () => keepN({ skip: f.v })],
      ],
    );
  }
  // 投影或開著視窗時先不打擾
  function quietN(run) {
    if (busyN()) return setTimeout(() => quietN(run), 60000);
    run();
  }
  async function checkN(asked, startup = false) {
    if (asked) say("正在檢查更新…");
    else if (newsN.off || navigator.onLine === false) return;
    let f = newsN.found;
    if (asked || (hostK && startup) || Date.now() - (newsN.at || 0) > (hostK ? 12 : 3) * hourN || newsN.at > Date.now())
      try {
        f = await readN(hostK ? SITEN + "version.json" : "./version.json");
        keepN({ at: Date.now(), found: f });
      } catch {
        if (asked) showN("現在無法檢查更新", [], "請確認網路連線後再試。程式仍可正常離線使用。", [["知道了", null, true]]);
        if (asked) return;
      }
    const fresh = f && newerN(f.v, nowN);
    if (asked) {
      if (fresh) offerN(f);
      else
        showN("已經是最新版", [], "目前是 " + nowN + "。" + (newsN.off ? "自動通知已關閉。" : "有新版時會自動通知。"), [
          ["知道了", null, true],
          [newsN.off ? "開啟自動通知" : "關閉自動通知", () => (keepN({ off: !newsN.off }), say(newsN.off ? "已關閉新版通知，可隨時按「檢查更新」。" : "有新版時會通知你。"))],
        ]);
    } else if (fresh && newsN.skip !== f.v && Date.now() > (newsN.later || 0)) quietN(() => offerN(f));
  }
  rowN.id = "checkN";
  rowN.textContent = "檢查更新";
  rowN.onclick = () => checkN(true);
  E("install3").after(rowN);
  // 更新後第一次開啟，說明這版改了什麼
  (async () => {
    const before = newsN.seen;
    keepN({ seen: nowN });
    if (before && newerN(nowN, before))
      try {
        const own = await readN("./version.json");
        if (own.v === nowN && own.notes.length) quietN(() => showN("已更新到 " + nowN, own.notes, "", [["知道了", null, true]]));
      } catch {}
    setTimeout(() => checkN(false, true), hostK ? 1000 : 5000);
    setInterval(checkN, hourN);
  })();

  // ----- 兩頁拼一頁：左右或上下放在同一張紙，保留原本的文字與線條 -----
  // sizes：兩頁的寬高（毫米），空位為 null
  function joinPlan(o, sizes) {
    const has = sizes.filter(Boolean),
      m = o.margin,
      gap = o.gap;
    let W, H;
    if (o.paper === "same") {
      const w = Math.max(...has.map((s) => s[0])),
        h = Math.max(...has.map((s) => s[1]));
      W = (o.side || o.four ? w * 2 + gap : w) + m * 2;
      H = (o.side && !o.four ? h : h * 2 + gap) + m * 2;
    } else {
      const [a, b] = PAPERS[o.paper];
      [W, H] = o.side ? [b, a] : [a, b];
    }
    const cw = o.side || o.four ? (W - m * 2 - gap) / 2 : W - m * 2,
      ch = o.side && !o.four ? H - m * 2 : (H - m * 2 - gap) / 2,
      cells = sizes.map((s, n) => {
        if (!s) return null;
        const col = o.four ? (o.swap ? 1 - (n % 2) : n % 2) : o.side ? (o.swap ? 1 - n : n) : 0,
          row = o.four ? n >> 1 : o.side ? 0 : n,
          k = Math.min(cw / s[0], ch / s[1], o.grow ? 9 : 1),
          w = s[0] * k,
          h = s[1] * k;
        return {
          k,
          w,
          h,
          x: m + col * (cw + gap) + (cw - w) / 2,
          y: m + row * (ch + gap) + (ch - h) / 2,
        };
      });
    return { W, H, cells };
  }
  const joinSize = async (p) => {
    const a = orientedSize(p);
    if (a) return a;
    const s = await rdSize(p);
    return [s.w * mm, s.h * mm];
  };
  on("join2", async () => {
    if (!cur().view) return;
    let chosen,
      at = 0,
      turn = 0,
      timer;
    popup(
      "多頁拼一張",
      "<div class=withSide>" +
        sideHtml +
        '<div id=joinSet><div id=joinWrap><canvas id=joinPic></canvas><div id=joinNav><button id=joinPrev aria-label=上一張>‹</button><span id=joinNo role=status></span><button id=joinNext aria-label=下一張>›</button></div></div><div class=seg3 id=joinPaper><button data-v=A4>A4</button><button data-v=B4>B4</button><button data-v=A3>A3</button><button data-v="8K">8K</button><button data-v="16K">16K</button><button data-v=same>原寸</button></div><div class=cols3><label>排法<select id=joinDir><option value=x>左右並排（橫式紙）</option><option value=y>上下排列（直式紙）</option></select></label><label>內容<select id=joinWhat><option value=next>前後兩頁拼一張</option><option value=twin>同一頁放兩份</option><option value=quad>同一頁放四份</option><option value=four>四頁拼一張</option></select></label><label>四周白邊（毫米）<input id=joinM type=number min=0 max=40 value=0></label><label>中間間隔（毫米）<input id=joinGap type=number min=0 max=60 value=0></label></div><label class=line3 id=joinSwapBox><input id=joinSwap type=checkbox> <span>第一頁放右邊（直書、由右往左讀）</span></label><label class=line3><input id=joinGrow type=checkbox checked> <span>頁面較小時放大到填滿</span></label><label class=line3><input id=joinLine type=checkbox> <span>中間畫裁切虛線</span></label><label>完成後<select id=joinOut><option value=save>下載 PDF</option><option value=tab>在新分頁開啟，繼續編輯</option></select></label></div></div>',
      async () => {
        const o = read(),
          list = [...chosen()].sort((a, b) => a - b),
          bytes = await joinMake(o, list),
          name = base() + (o.four ? "_一張四格" : "_兩頁拼一頁") + (o.paper === "same" ? "" : "_" + o.paper) + ".pdf";
        if (E("joinOut").value === "save") download(bytes, name);
        else await open(new File([bytes], name, { type: "application/pdf" }));
      },
      "拼頁",
    );
    const set = E("joinSet"),
      pics = new Map(),
      num = (id, max) => Math.max(0, Math.min(max, +E(id).value || 0)),
      read = () => ({
        paper: E("joinPaper").querySelector("[aria-pressed=true]").dataset.v,
        side: E("joinDir").value === "x",
        twin: ["twin", "quad"].includes(E("joinWhat").value),
        four: ["quad", "four"].includes(E("joinWhat").value),
        margin: num("joinM", 40),
        gap: num("joinGap", 60),
        swap: E("joinSwap").checked,
        grow: E("joinGrow").checked,
        line: E("joinLine").checked,
      });
    async function preview() {
      const t = ++turn,
        o = read();
      let list;
      E("joinSwapBox").hidden = (!o.side && !o.four) || o.twin;
      try {
        list = [...chosen()].sort((a, b) => a - b);
      } catch (e) {
        E("joinNo").textContent = e.message;
        return;
      }
      const sheets = joinSheets(o, list);
      at = limit(at, 0, sheets.length - 1);
      E("joinPrev").disabled = !at;
      E("joinNext").disabled = at === sheets.length - 1;
      const pair = sheets[at],
        sizes = [];
      for (const i of pair) {
        sizes.push(i === undefined ? null : await joinSize(pages[i]));
        if (i !== undefined && !pics.has(i)) {
          if (pics.size > 24) pics.clear();
          const c = await tilePicture(pages[i], 760);
          if (t !== turn || !set.isConnected) return;
          pics.set(i, c);
        }
      }
      if (t !== turn || !set.isConnected) return;
      const L = joinPlan(o, sizes),
        c = E("joinPic"),
        k = Math.min(960 / L.W, 640 / L.H),
        g = c.getContext("2d");
      c.width = Math.round(L.W * k);
      c.height = Math.round(L.H * k);
      g.scale(k, k);
      g.fillStyle = "#fff";
      g.fillRect(0, 0, L.W, L.H);
      L.cells.forEach((q, n) => q && g.drawImage(pics.get(pair[n]), q.x, q.y, q.w, q.h));
      g.lineWidth = 1.5 / k;
      g.strokeStyle = o.line ? "#555" : "#b9c6cc";
      g.setLineDash([7 / k, 5 / k]);
      g.beginPath();
      if (o.side || o.four) {
        g.moveTo(L.W / 2, 0);
        g.lineTo(L.W / 2, L.H);
      }
      if (!o.side || o.four) {
        g.moveTo(0, L.H / 2);
        g.lineTo(L.W, L.H / 2);
      }
      g.stroke();
      const zoom = [...new Set(L.cells.filter(Boolean).map((q) => Math.round(q.k * 100)))];
      E("joinNo").textContent =
        "第 " + (at + 1) + " / " + sheets.length + " 張 · " +
        (o.paper === "same" ? Math.round(L.W) + " × " + Math.round(L.H) + " mm" : o.paper + (o.side ? " 橫式" : " 直式")) +
        " · 每頁縮放 " + zoom.join("、") + "%";
    }
    const later = () => {
      clearTimeout(timer);
      timer = setTimeout(
        () =>
          preview().catch(() => {
            if (set.isConnected) E("joinNo").textContent = "無法產生這頁的預覽。";
          }),
        120,
      );
    };
    chosen = sidePick((n) => {
      // 點縮圖時跳到該頁所在的那一張
      try {
        const o = read(),
          k = joinSheets(o, [...chosen()].sort((a, b) => a - b)).findIndex((s) => s.includes(n));
        if (k >= 0) at = k;
      } catch {}
      later();
    });
    if (picked.size < 2)
      E("pickQuick").querySelector("[data-q=all]").click();
    segment("joinPaper", later);
    // 四格時紙張方向跟頁面一致；裁切線預設打開
    const words = [...E("joinDir").options].map((x) => x.text);
    E("joinWhat").onchange = () => {
      const four = ["quad", "four"].includes(E("joinWhat").value);
      if (four === set.classList.contains("four")) return;
      set.classList.toggle("four", four);
      [...E("joinDir").options].forEach((x, i) => (x.text = four ? ["橫式紙", "直式紙"][i] : words[i]));
      const flat = w > h;
      E("joinDir").value = flat === four ? "x" : "y";
      if (four) {
        E("joinLine").checked = true;
        for (const b of E("joinPaper").children) b.setAttribute("aria-pressed", b.dataset.v === "A4");
      }
    };
    // 橫式頁面多半適合上下排，直式適合左右排；A4 拼 B4、較小的頁面拼 A4
    const [w, h] = await joinSize(pages[firstPick()]);
    if (!set.isConnected) return;
    E("joinDir").value = w > h ? "y" : "x";
    const first = Math.max(w, h) < 215 ? "A4" : "B4";
    for (const b of E("joinPaper").children)
      b.setAttribute("aria-pressed", b.dataset.v === first);
    set.addEventListener("input", later);
    E("pickSide").addEventListener("click", () => setTimeout(later, 60));
    E("pickSide").addEventListener("input", later);
    E("joinPrev").onclick = () => (at--, later());
    E("joinNext").onclick = () => (at++, later());
    later();
  });
  const joinSheets = (o, list) => {
    const n = o.four ? 4 : 2;
    if (o.twin) return list.map((i) => Array(n).fill(i));
    const out = [];
    for (let i = 0; i < list.length; i += n) out.push(Array.from({ length: n }, (_, k) => list[i + k]));
    return out;
  };
  async function joinMake(o, list) {
    const { rgb } = PDFLib,
      out = await PDF.create(),
      mm3 = 72 / 25.4,
      items = await placer(out, list);
    for (const pair of joinSheets(o, list)) {
      const q = pair.map((i) => items.get(i)),
        L = joinPlan(o, q.map((x) => x?.size || null)),
        pg = out.addPage([L.W * mm3, L.H * mm3]);
      L.cells.forEach((c, n) => {
        if (!c) return;
        q[n].draw(pg, c.x * mm3, (L.H - c.y - c.h) * mm3, c.w * mm3, c.h * mm3);
      });
      for (const side of o.line ? (o.four ? [true, false] : [o.side]) : [])
        pg.drawLine({
          start: side ? { x: (L.W * mm3) / 2, y: 0 } : { x: 0, y: (L.H * mm3) / 2 },
          end: side ? { x: (L.W * mm3) / 2, y: L.H * mm3 } : { x: L.W * mm3, y: (L.H * mm3) / 2 },
          thickness: 0.6,
          dashArray: [5, 4],
          color: rgb(0.45, 0.45, 0.45),
        });
    }
    await step(1, 1, "寫入 PDF…");
    return out.save();
  }

  // ----- 分割列印：把頁面放大，拆成多張紙拼成海報 -----
  const PAPERS = {
      A4: [210, 297],
      A3: [297, 420],
      B4: [257, 364],
      B5: [182, 257],
      A5: [148, 210],
      "8K": [273, 393],
      "16K": [197, 273],
      "32K": [136, 197],
      A6: [105, 148],
      B6: [128, 182],
      Letter: [215.9, 279.4],
    },
    ORANGE = "#ad4510",
    BLUE = "#12528c";
  const rowName = (j) => {
      let s = "";
      for (j++; j > 0; j = Math.floor((j - 1) / 26))
        s = String.fromCharCode(65 + ((j - 1) % 26)) + s;
      return s;
    },
    tileName = (t) => rowName(t.j) + (t.i + 1);
  // aspect：頁面寬高比。長度單位皆為毫米
  function tilePlan(o, aspect) {
    const plan = (land) => {
      let [pw, ph] = o.sheet || PAPERS[o.paper];
      if (land) [pw, ph] = [ph, pw];
      const m = o.margin,
        cw = pw - m * 2,
        ch = ph - m * 2,
        ov = Math.min(o.overlap, cw * 0.45, ch * 0.45),
        sx = cw - ov,
        sy = ch - ov;
      let cols, rows, w, h;
      if (o.by === "grid") {
        cols = o.cols;
        rows = o.rows;
        const W = cols * sx + ov,
          H = rows * sy + ov;
        w = (o.fill ? Math.max : Math.min)(W, H * aspect);
        h = w / aspect;
      } else {
        w = o.by === "size" ? Math.min(o.w, o.h * aspect) : o.w;
        h = w / aspect;
        cols = Math.max(1, Math.ceil((w - ov) / sx - 1e-6));
        rows = Math.max(1, Math.ceil((h - ov) / sy - 1e-6));
      }
      const W = cols * sx + ov,
        H = rows * sy + ov,
        ox = (W - w) / 2,
        oy = (H - h) / 2,
        tiles = [];
      for (let j = 0; j < rows; j++)
        for (let i = 0; i < cols; i++) {
          const x = i * sx,
            y = j * sy;
          if (
            Math.min(x + cw, ox + w) - Math.max(x, ox) > 0.5 &&
            Math.min(y + ch, oy + h) - Math.max(y, oy) > 0.5
          )
            tiles.push({ i, j, x, y });
        }
      return { pw, ph, m, cw, ch, ov, sx, sy, cols, rows, w, h, W, H, ox, oy, tiles, land };
    };
    if (o.dir !== "auto") return plan(o.dir === "l");
    const p = plan(false),
      l = plan(true);
    return o.by === "grid"
      ? l.w * l.h > p.w * p.h * 1.001
        ? l
        : p
      : l.tiles.length < p.tiles.length
        ? l
        : p;
  }
  // 每張紙要畫的線與標示，座標為紙張左上原點
  function tileMarks(L, t) {
    const has = (i, j) => L.tiles.some((q) => q.i === i && q.j === j),
      l = L.m,
      r = L.pw - L.m,
      a = L.m,
      b = L.ph - L.m,
      lines = [],
      labels = [],
      cut = (...v) => lines.push([ORANGE, 0.23, ...v]),
      glue = (...v) => lines.push([BLUE, 0.14, ...v]);
    if (has(t.i - 1, t.j)) {
      cut(l - 0.25, a - 2, l - 0.25, b + 2);
      labels.push(["cut", l - 1.7, a + L.ch * 0.45, true]);
    }
    if (has(t.i, t.j - 1)) {
      cut(l - 2, a - 0.25, r + 2, a - 0.25);
      labels.push(["cut", l + L.cw * 0.65, a - 1.7, false]);
    }
    if (has(t.i + 1, t.j)) {
      if (!L.ov) {
        cut(r + 0.25, a - 2, r + 0.25, b + 2);
        labels.push(["cut", r + 1.7, a + L.ch * 0.45, true]);
      } else {
        glue(r - L.ov + 0.4, a + 3, r - 0.4, a + 3);
        glue(r - L.ov + 0.4, b - 3, r - 0.4, b - 3);
        glue(r - L.ov + 0.4, a + 3, r - L.ov + 0.4, b - 3);
        if (L.ov >= 4) labels.push(["glue", r - L.ov / 2, a + L.ch * 0.55, true]);
      }
    }
    if (has(t.i, t.j + 1)) {
      if (!L.ov) {
        cut(l - 2, b + 0.25, r + 2, b + 0.25);
        labels.push(["cut", l + L.cw * 0.65, b + 1.7, false]);
      } else {
        glue(l + 3, b - L.ov + 0.4, l + 3, b - 0.4);
        glue(r - 3, b - L.ov + 0.4, r - 3, b - 0.4);
        glue(l + 3, b - L.ov + 0.4, r - 3, b - L.ov + 0.4);
        if (L.ov >= 4) labels.push(["glue", l + L.cw / 2, b - L.ov / 2, false]);
      }
    }
    return { lines, labels };
  }
  function tileEffect(c, kind) {
    if (kind === "none") return c;
    const w = c.width,
      h = c.height,
      g = c.getContext("2d"),
      a = g.getImageData(0, 0, w, h),
      d = a.data,
      n = w * h;
    if (kind === "gray" || kind === "pale")
      for (let k = 0; k < d.length; k += 4) {
        if (kind === "gray")
          d[k] = d[k + 1] = d[k + 2] = 0.299 * d[k] + 0.587 * d[k + 1] + 0.114 * d[k + 2];
        else for (let i = 0; i < 3; i++) d[k + i] = 255 - (255 - d[k + i]) * 0.3;
      }
    else {
      // 線稿：先縮小模糊去雜訊，再找邊緣並加粗
      const blur = mk(w, h),
        q = blur.getContext("2d");
      q.filter = "blur(" + Math.max(0.6, Math.max(w, h) / 1400) + "px)";
      q.drawImage(c, 0, 0);
      const s = q.getImageData(0, 0, w, h).data,
        y = new Float32Array(n),
        e = new Float32Array(n),
        count = new Uint32Array(256);
      for (let i = 0; i < n; i++)
        y[i] = 0.299 * s[i * 4] + 0.587 * s[i * 4 + 1] + 0.114 * s[i * 4 + 2];
      for (let v = 1; v < h - 1; v++)
        for (let u = 1; u < w - 1; u++) {
          const i = v * w + u,
            gx =
              y[i - w + 1] + 2 * y[i + 1] + y[i + w + 1] - y[i - w - 1] - 2 * y[i - 1] - y[i + w - 1],
            gy =
              y[i + w - 1] + 2 * y[i + w] + y[i + w + 1] - y[i - w - 1] - 2 * y[i - w] - y[i - w + 1];
          e[i] = Math.min(255, Math.hypot(gx, gy) / 4);
          count[e[i] | 0]++;
        }
      let sum = 0,
        limit3 = 14;
      for (let v = 0; v < 256; v++) {
        sum += count[v];
        if (sum >= n * 0.86) {
          limit3 = Math.max(14, v);
          break;
        }
      }
      const r = Math.max(1, Math.round(Math.max(w, h) / 1100));
      d.fill(255);
      for (let i = 0; i < n; i++)
        if (e[i] > limit3) {
          const u = i % w;
          for (let b = 0; b < r; b++)
            for (let x = 0; x < r && u + x < w; x++) {
              const k = (i + b * w + x) * 4;
              if (k < d.length) d[k] = d[k + 1] = d[k + 2] = 0;
            }
        }
    }
    g.putImageData(a, 0, 0);
    return c;
  }
  function tag3(text, color, k = 6) {
    const c = mk(1, 1),
      f = '700 20px "Microsoft JhengHei", "PingFang TC", "Noto Sans TC", "Noto Sans CJK TC", sans-serif';
    let g = c.getContext("2d");
    g.font = f;
    c.width = Math.ceil(g.measureText(text).width) + k;
    c.height = 26;
    g = c.getContext("2d");
    g.font = f;
    g.fillStyle = "#ffffff";
    g.fillRect(0, 0, c.width, c.height);
    g.fillStyle = color;
    g.textBaseline = "middle";
    g.fillText(text, k / 2, 14);
    return c;
  }
  const TAGS = { cut: ["要剪掉", ORANGE], glue: ["要塗膠", BLUE] };
  on("tile3", () => {
    const num = (id, d, v) => Math.min(v[1], Math.max(v[0], +E(id).value || d));
    popup(
      "分割列印",
      '<div class=withSide><div id=tileSet><label>哪些頁<select id=tileWhich><option value=one>本頁</option><option value=all>全部頁面</option><option value=some>指定頁…</option></select></label><label id=tileTextBox hidden>頁碼<input id=tileText placeholder="例如 1, 3, 5-8" autocomplete=off></label><div class=cols3><label>紙張<select id=tilePaper>' +
        Object.keys(PAPERS)
          .map((k) => "<option>" + k + "</option>")
          .join("") +
        '</select></label><label>方向<select id=tileDir><option value=auto>自動</option><option value=p>直向</option><option value=l>橫向</option></select></label></div><label>成品大小<select id=tileBy><option value=grid>指定張數</option><option value=width>指定寬度</option><option value="297,420">A3</option><option value="420,594">A2</option><option value="594,841">A1</option><option value="841,1189">A0</option><option value="393,545">四開</option><option value="545,787">對開</option><option value="787,1092">全開</option></select></label><div id=tileGrid class=cols3><label>橫排幾張<input id=tileCols type=number min=1 max=20 value=2></label><label>直排幾張<input id=tileRows type=number min=1 max=20 value=2></label></div><label id=tileWide hidden>成品寬度（公分）<input id=tileW type=number min=10 max=600 value=100></label><div class=cols3><label>四周白邊（mm）<input id=tileM type=number min=3 max=30 value=8></label><label>重疊（mm）<input id=tileO type=number min=0 max=40 value=10></label></div><label>效果<select id=tileFx><option value=none>原圖</option><option value=gray>黑白</option><option value=line>線稿（分組著色）</option><option value=pale>淡色（描圖、省墨）</option></select></label><label class=chk3><input id=tileFill type=checkbox> 裁切滿版，不留空白</label><label class=chk3><input id=tileMark type=checkbox checked> 剪裁與塗膠標示</label><label class=chk3><input id=tileNo type=checkbox checked> 每張印上位置（A1、B2…）</label><label class=chk3><input id=tileGuide type=checkbox checked> 附拼貼說明頁</label></div><div><div id=tileView class=seg3><button data-v=all aria-pressed=true>拼好的樣子</button><button data-v=each aria-pressed=false>逐張檢視</button></div><canvas id=tilePic></canvas><p id=tileInfo role=status></p><small>列印時請選「實際大小」或「100%」，不要選「符合紙張」。要做布條、加標題或拼圖，可用<a href="https://power19881210.github.io/split-print/online.html" target=_blank rel=noopener>完整版分割列印</a>。</small></div></div>',
      async () => {
        const o = read(),
          list = which();
        if (!list.length) throw Error("頁碼格式不正確，例如 1, 3, 5-8。");
        await tileMake(o, list);
      },
      "產生分割 PDF",
    );
    let view3 = "all",
      token = 0,
      timer,
      src = null;
    const read = () => {
        const by = E("tileBy").value,
          [w, h] = by.includes(",") ? by.split(",").map(Number) : [0, 0];
        return {
          paper: E("tilePaper").value,
          dir: E("tileDir").value,
          by: by.includes(",") ? "size" : by,
          w: w || num("tileW", 100, [10, 600]) * 10,
          h,
          cols: Math.round(num("tileCols", 2, [1, 20])),
          rows: Math.round(num("tileRows", 2, [1, 20])),
          margin: num("tileM", 8, [3, 30]),
          overlap: E("tileO").value === "" ? 10 : num("tileO", 0, [0, 40]),
          fx: E("tileFx").value,
          fill: E("tileFill").checked && by === "grid",
          mark: E("tileMark").checked,
          no: E("tileNo").checked,
          guide: E("tileGuide").checked,
        };
      },
      which = () => {
        const v = E("tileWhich").value;
        if (v === "one") return picked.size ? [...picked].sort((a, b) => a - b) : [pos];
        if (v === "all") return pages.map((_, i) => i);
        return [...(pageSet(E("tileText").value) || [])].sort((a, b) => a - b);
      };
    if (picked.size)
      E("tileWhich").options[0].textContent = "已勾選的 " + picked.size + " 頁";
    try {
      const old = JSON.parse(localStorage.getItem("pdf-tile") || "{}");
      for (const [k, v] of Object.entries(old))
        if (/^tile/.test(k) && E(k))
          E(k).type === "checkbox" ? (E(k).checked = v) : (E(k).value = v);
    } catch {}
    async function preview() {
      const t = ++token,
        o = read(),
        list = which(),
        size = o.by === "size" ? [o.w, o.h] : null;
      E("tileTextBox").hidden = E("tileWhich").value !== "some";
      E("tileGrid").hidden = E("tileFill").parentNode.hidden = o.by !== "grid";
      E("tileWide").hidden = o.by !== "width";
      const i = list[0] ?? pos;
      try {
        if (src?.i !== i || src.fx !== o.fx) {
          E("tileInfo").textContent = "準備預覽…";
          const c = await tilePicture(pages[i], 1100);
          if (t !== token) return;
          src = { i, fx: o.fx, c: tileEffect(c, o.fx) };
        }
      } catch {
        if (t === token) E("tileInfo").textContent = "無法產生這頁的預覽。";
        return;
      }
      if (!E("tilePic")) return;
      const c = src.c,
        a = c.width / c.height;
      if (size && a > 1) [o.w, o.h] = [size[1], size[0]];
      const L = tilePlan(o, a);
      tilePreview(E("tilePic"), L, c, o, view3);
      E("tileInfo").textContent =
        "每頁 " +
        L.tiles.length +
        " 張 " +
        o.paper +
        (L.land ? " 橫向" : " 直向") +
        "，成品約 " +
        (Math.min(L.w, L.W) / 10).toFixed(1) +
        " × " +
        (Math.min(L.h, L.H) / 10).toFixed(1) +
        " 公分" +
        (list.length > 1 ? "，共 " + list.length + " 頁" : "") +
        "。";
    }
    E("tileSet").oninput = () => {
      clearTimeout(timer);
      timer = setTimeout(preview, 160);
    };
    segment("tileView", (v) => {
      view3 = v;
      preview();
    });
    preview();
  });
  // 取得頁面成品的樣子（含註記與裁剪）
  async function tilePicture(p, side, file) {
    const d = await pdfDoc(
      file || new File([await make([p])], "t.pdf", { type: "application/pdf" }),
    );
    try {
      const pg = await d.getPage(1),
        v = pg.getViewport({ scale: 1 }),
        k = Math.min(
          side / Math.max(v.width, v.height),
          Math.sqrt((narrow() ? 9e6 : 28e6) / (v.width * v.height)),
        ),
        c = mk(v.width * k, v.height * k),
        g = c.getContext("2d");
      g.fillStyle = "#ffffff";
      g.fillRect(0, 0, c.width, c.height);
      await pg.render({ canvasContext: g, viewport: pg.getViewport({ scale: k }) })
        .promise;
      return c;
    } finally {
      d.destroy();
    }
  }
  function tilePreview(c, L, pic, o, view) {
    const gap = view === "each" ? Math.max(L.pw, L.ph) * 0.06 : 0,
      W = gap ? L.cols * (L.pw + gap) - gap : L.W,
      H = gap ? L.rows * (L.ph + gap) - gap : L.H,
      k = Math.min(1100 / W, 900 / H);
    c.width = Math.round(W * k);
    c.height = Math.round(H * k);
    const g = c.getContext("2d");
    g.scale(k, k);
    if (!gap) {
      g.fillStyle = "#fff";
      g.fillRect(0, 0, W, H);
      g.drawImage(pic, L.ox, L.oy, L.w, L.h);
      g.lineWidth = 1.6 / k;
      g.strokeStyle = "#e4572e";
      g.setLineDash([9 / k, 6 / k]);
      g.beginPath();
      for (let i = 1; i < L.cols; i++) {
        g.moveTo(i * L.sx, 0);
        g.lineTo(i * L.sx, H);
      }
      for (let j = 1; j < L.rows; j++) {
        g.moveTo(0, j * L.sy);
        g.lineTo(W, j * L.sy);
      }
      g.stroke();
      g.setLineDash([]);
      for (const t of L.tiles) badge(t, t.x + 12 / k, t.y + 12 / k);
      return;
    }
    for (const t of L.tiles) {
      g.save();
      g.translate(t.i * (L.pw + gap), t.j * (L.ph + gap));
      g.fillStyle = "#fff";
      g.fillRect(0, 0, L.pw, L.ph);
      g.beginPath();
      g.rect(L.m, L.m, L.cw, L.ch);
      g.save();
      g.clip();
      g.drawImage(pic, L.m - t.x + L.ox, L.m - t.y + L.oy, L.w, L.h);
      g.restore();
      if (o.mark) {
        const q = tileMarks(L, t);
        for (const [color, w, x, y, u, v] of q.lines) {
          g.strokeStyle = color;
          g.lineWidth = Math.max(w, 1.4 / k);
          g.beginPath();
          g.moveTo(x, y);
          g.lineTo(u, v);
          g.stroke();
        }
      }
      badge(t, 10 / k, 10 / k);
      g.restore();
    }
    function badge(t, x, y) {
      const s = 24 / k;
      g.fillStyle = "#12394a";
      g.beginPath();
      g.roundRect(x, y, s * 1.7, s, 4 / k);
      g.fill();
      g.fillStyle = "#fff";
      g.font = "700 " + s * 0.66 + "px system-ui, sans-serif";
      g.textAlign = "center";
      g.textBaseline = "middle";
      g.fillText(tileName(t), x + s * 0.85, y + s * 0.54);
    }
  }
  async function tileMake(o, list) {
    const {
        pushGraphicsState,
        popGraphicsState,
        rectangle,
        clip,
        endPath,
        degrees,
        rgb,
        StandardFonts,
      } = PDFLib,
      out = await PDF.create(),
      face = await out.embedFont(StandardFonts.HelveticaBold),
      mm3 = 72 / 25.4,
      hex = (c) =>
        rgb(...[1, 3, 5].map((i) => parseInt(c.slice(i, i + 2), 16) / 255)),
      tags = {};
    for (const [k, v] of Object.entries(TAGS)) {
      const c = tag3(...v);
      tags[k] = {
        im: await out.embedPng(c.toDataURL("image/png")),
        w: (2.3 * c.width) / c.height,
        h: 2.3,
      };
    }
    let total = 0,
      guide = null;
    for (const [n, i] of list.entries()) {
      await step(n, list.length, "分割第 " + (i + 1) + " 頁");
      const bytes = await make([pages[i]]),
        one = await PDF.load(bytes),
        pg0 = one.getPage(0),
        turn = ((pg0.getRotation().angle % 360) + 360) % 360,
        box = pg0.getCropBox(),
        side = turn % 180 !== 0,
        a = side ? box.height / box.width : box.width / box.height,
        q = { ...o };
      if (o.by === "size" && a > 1) [q.w, q.h] = [o.h, o.w];
      const L = tilePlan(q, a);
      total += L.tiles.length;
      if (total > 400) throw Error("張數超過 400 張，請縮小成品或減少頁數。");
      let item,
        flat = null;
      // 原圖直接嵌入，文字和線條放大後仍清楚；有表單元件或效果時改用圖片
      if (o.fx === "none" && !hasNotes(pg0))
        [item] = await out.embedPages([pg0], [
          {
            left: box.x,
            bottom: box.y,
            right: box.x + box.width,
            top: box.y + box.height,
          },
        ]);
      else {
        const c = tileEffect(
          await tilePicture(
            null,
            Math.min(7000, (Math.max(L.w, L.h) / 25.4) * 200),
            new File([bytes], "t.pdf", { type: "application/pdf" }),
          ),
          o.fx,
        );
        flat = await out.embedJpg(c.toDataURL("image/jpeg", 0.92));
      }
      if (n === 0 && o.guide)
        guide = { L, c: tileEffect(await tilePicture(pages[i], 900), o.fx) };
      for (const [k, t] of L.tiles.entries()) {
        const pg = out.addPage([L.pw * mm3, L.ph * mm3]),
          X = (L.m - t.x + L.ox) * mm3,
          W = L.w * mm3,
          H = L.h * mm3,
          Y = (L.ph - (L.m - t.y + L.oy)) * mm3 - H;
        pg.pushOperators(
          pushGraphicsState(),
          rectangle(L.m * mm3, L.m * mm3, L.cw * mm3, L.ch * mm3),
          clip(),
          endPath(),
        );
        if (flat) pg.drawImage(flat, { x: X, y: Y, width: W, height: H });
        else
          pg.drawPage(item, {
            x: X + ([180, 270].includes(turn) ? W : 0),
            y: Y + ([90, 180].includes(turn) ? H : 0),
            xScale: (side ? H : W) / box.width,
            yScale: (side ? W : H) / box.height,
            rotate: degrees(-turn),
          });
        pg.pushOperators(popGraphicsState());
        if (o.mark) {
          const marks = tileMarks(L, t),
            at = (x, y) => ({ x: x * mm3, y: (L.ph - y) * mm3 });
          for (const [color, w, x, y, u, v] of marks.lines)
            pg.drawLine({
              start: at(x, y),
              end: at(u, v),
              thickness: w * mm3,
              color: hex(color),
            });
          for (const [kind, x, y, up] of marks.labels) {
            const { im, w, h } = tags[kind],
              p = up ? at(x + h / 2, y + w / 2) : at(x - w / 2, y + h / 2);
            pg.drawImage(im, {
              ...p,
              width: w * mm3,
              height: h * mm3,
              rotate: degrees(up ? 90 : 0),
            });
          }
        }
        if (o.no)
          pg.drawText(
            (list.length > 1 ? "P" + (i + 1) + "  " : "") +
              tileName(t) +
              "   " +
              (k + 1) +
              "/" +
              L.tiles.length,
            {
              x: (L.m + 2) * mm3,
              y: Math.max(1.2, L.m - 3.6) * mm3,
              size: 7,
              font: face,
              color: rgb(0.35, 0.4, 0.45),
            },
          );
      }
    }
    if (guide) {
      const c = tileHelp(guide.L, guide.c, o),
        pg = out.addPage([595, 842]);
      pg.drawImage(await out.embedPng(c.toDataURL("image/png")), {
        x: 0,
        y: 0,
        width: 595,
        height: 842,
      });
    }
    await step(1, 1, "寫入 PDF…");
    const made = await out.save();
    if (o.back) return made;
    download(made, base() + "_分割列印.pdf");
    try {
      const keep = {};
      for (const e of E("tileSet").querySelectorAll("input,select"))
        if (!["tileWhich", "tileText"].includes(e.id))
          keep[e.id] = e.type === "checkbox" ? e.checked : e.value;
      localStorage.setItem("pdf-tile", JSON.stringify(keep));
    } catch {}
    say("已產生 " + total + " 張分割列印檔。列印時請選「實際大小」。");
  }
  function tileHelp(L, pic, o) {
    const c = mk(1190, 1684),
      g = c.getContext("2d"),
      k = Math.min(1000 / L.W, 820 / L.H),
      x = (1190 - L.W * k) / 2,
      f = (s, b) =>
        (b ? "700 " : "") +
        s +
        'px "Microsoft JhengHei", "PingFang TC", "Noto Sans TC", "Noto Sans CJK TC", sans-serif';
    g.fillStyle = "#fff";
    g.fillRect(0, 0, c.width, c.height);
    g.fillStyle = "#12394a";
    g.font = f(44, true);
    g.textBaseline = "top";
    g.fillText("拼貼說明（這張不用貼）", 95, 80);
    g.save();
    g.translate(x, 170);
    g.beginPath();
    g.rect(0, 0, L.W * k, L.H * k);
    g.clip();
    g.globalAlpha = 0.4;
    g.drawImage(pic, L.ox * k, L.oy * k, L.w * k, L.h * k);
    g.restore();
    g.strokeStyle = "#12394a";
    g.lineWidth = 3;
    g.textAlign = "center";
    g.textBaseline = "middle";
    g.font = f(Math.min(60, L.sx * k * 0.3), true);
    for (const t of L.tiles) {
      const w = t.i === L.cols - 1 ? L.cw : L.sx,
        h = t.j === L.rows - 1 ? L.ch : L.sy;
      g.strokeRect(x + t.x * k, 170 + t.y * k, w * k, h * k);
      g.fillText(tileName(t), x + (t.x + w / 2) * k, 170 + (t.y + h / 2) * k);
    }
    g.textAlign = "left";
    g.textBaseline = "top";
    let y = 170 + L.H * k + 50;
    const list = [
      "1. 先照上圖排好：字母往下是 A、B、C，數字往右是 1、2、3。",
      ...(L.ov
        ? [
            o.mark
              ? "2. 沿橘色線剪掉標示「要剪掉」的白邊（左邊和上邊）。"
              : "2. 每張剪掉左邊和上邊的白邊，最左排和最上排除外。",
            o.mark
              ? "3. 在標示「要塗膠」的地方塗膠，把下一張蓋上去，對齊藍線。"
              : "3. 右邊和下邊有 " + +L.ov.toFixed(1) + " 毫米重疊，在這裡塗膠再蓋上下一張。",
          ]
        : [
            "2. 沿橘色線剪掉相鄰兩邊的白邊，讓圖案接在一起。",
            "3. 對齊後翻到背面，用膠帶或接紙貼住接縫。",
          ]),
      "4. 先把同一排貼成長條，再把各排由上往下貼起來。",
      "成品約 " +
        (Math.min(L.w, L.W) / 10).toFixed(1) +
        " × " +
        (Math.min(L.h, L.H) / 10).toFixed(1) +
        " 公分，共 " +
        L.tiles.length +
        " 張 " +
        o.paper +
        "。",
    ];
    g.fillStyle = "#22313c";
    g.font = f(29);
    for (const s of list) {
      g.fillText(s, 95, y);
      y += 58;
    }
    return c;
  }

  // ----- 選單內容 -----
  const viaBtn = (name, id, key, sep, path = paths[id]) => [
      name,
      () => E(id).click(),
      key,
      E(id).disabled,
      sep,
      path,
    ],
    viaTool = (name, t, sep) => [
      name,
      () =>
        document.querySelector('#tools3 [data-tool="' + t + '"]')
          ? document.querySelector('#tools3 [data-tool="' + t + '"]').click()
          : tool(t),
      KEYSD[t] || "",
      false,
      sep,
      paths[t],
      mode === t ? t !== "select" || !content : t === "edit" && content,
    ],
    fromList = (list) =>
      list.map(([key, name, path, act], i) => [
        name,
        act || (() => tool(key)),
        "",
        false,
        !!act && i > 0,
        path,
        !!key && mode === key,
      ]),
    MENUS = {
      file: () => [
        viaBtn("開啟 PDF…", "openBtn", "Ctrl+O"),
        viaBtn("開新視窗", "newTab"),
        ...(canK ? [viaBtn("儲存", "keep3", "Ctrl+S", true)] : []),
        viaBtn("另存 PDF", "saveEdit", canK ? "" : "Ctrl+S", !canK),
        ["存可編輯版", saveProject, "Ctrl+Shift+S"],
        viaBtn("列印中心…", "print3", "Ctrl+P"),
        viaBtn("兩頁拼一頁（A4、B4、8K…）…", "join2"),
        viaBtn("分割列印（拼海報）…", "tile3"),
        viaBtn("比對兩份 PDF…", "diff3", "", true),
        viaBtn("套印名單（每人一份）…", "merge3"),
        viaBtn("永久塗黑個資…", "redact", "", true),
        viaBtn("加密另存…", "lock3"),
        viaBtn("輸入檔案密碼…", "unlock3"),
        hostK ? ["設為預設 PDF 程式…", askDefault, "", false, true] : null,
        viaBtn("擷取頁面成新檔…", "extract", "", true),
        viaBtn("拆分成多份…", "split"),
        ["關閉這份文件", () => closeTab(active), "", false, true],
      ],
      edit: () => [
        viaBtn("上一步", "undoEdit", "Ctrl+Z"),
        viaBtn("下一步", "redoEdit", "Ctrl+Y"),
        ["剪下", () => copy31(true), "Ctrl+X", sel < 0, true],
        ["複製", () => copy31(), "Ctrl+C", sel < 0],
        ["貼上", () => paste31(), "Ctrl+V", !clipboard31],
        ["建立副本", duplicate31, "Ctrl+D", sel < 0],
        ["刪除", removeSelected, "Delete", sel < 0],
        viaBtn("搜尋文字…", "find3", "Ctrl+F", true),
        viaBtn("尋找並取代…", "swap3", "Ctrl+H"),
        viaBtn("註記清單…", "notes3", KEYSD.notes3),
        viaBtn("附件", "attach3"),
        viaBtn("本頁物件清單", "layers"),
      ],
      view: () => [
        viaBtn("閱讀模式", "readMode"),
        viaBtn("全螢幕投影", "project"),
        ["外觀", THEMES.map(([k, n]) => [n, () => setTheme(k), "", false, false, "", theme9 === k]), "", false, false, paths.theme9],
        ["放大", () => E("plus").click(), "Ctrl++", false, true],
        ["縮小", () => E("minus").click(), "Ctrl+−"],
        ["實際大小", actual31, "Ctrl+0"],
        ["符合頁寬", () => E("fitEdit").click()],
        ["符合整頁", () => E("whole").click()],
        [
          rail.hidden ? "顯示頁面縮圖" : "隱藏頁面縮圖",
          () => E("railBtn").click(),
          "",
          false,
          true,
        ],
        [
          tocBox.hidden ? "顯示書籤" : "隱藏書籤",
          () => E("bookmarks").click(),
        ],
        ["上一頁", () => go(pos - 1), "PgUp", !pos, true],
        ["下一頁", () => go(pos + 1), "PgDn", pos === pages.length - 1],
      ],
      insert: () => [
        viaTool("文字", "text"),
        viaTool("文字方塊", "box"),
        viaTool("便利貼", "note"),
        viaBtn("圖片…", "insert", "", true),
        viaBtn("拍照變掃描檔…", "photo3"),
        viaBtn("QR Code…", "qr3"),
        viaBtn("注音文字…", "zhuyin"),
        viaBtn("簽名…", "sign"),
        ["圖形", fromList(SHAPES), "", false, false, paths.shapeBtn],
        viaTool("編號", "num"),
        ["勾選記號", TICKS.map(([k, n, d]) => [n, () => ((tickKind = k), tool("tick")), "", false, false, d]), "", false, false, paths.tickBtn],
        ["常用文字", phraseItems.map((x) => [x[1], x[3]]), "", false, false, paths.phraseBtn],
        viaTool("超連結", "link"),
        ["印章", fromList(SEALS).map((x) => [x[0], x[1]]), "", false, false, paths.sealBtn],
        ["底紋", fromList(PAPER).map((x) => [...x.slice(0, 4), false, x[5]]), "", false, false, paths.gridBtn],
        viaBtn("擷取螢幕畫面…", "grab"),
        viaBtn("浮水印與頁碼…", "stamp", "", true),
        viaBtn("圖片浮印…", "waterPic"),
        viaBtn("頁面或檔案…", "insert3", "", true),
      ],
      page: () => [
        ["插入", insertItems(pos + 1), "", false, false, paths.insert3],
        ["旋轉", turnItems((d) => rotate(new Set([pos]), d)), "", false, false, paths.turn3],
        ["裁切與尺寸", cropItems(), "", false, false, paths.crop],
        viaBtn("複製本頁", "copy3", "", true),
        viaBtn("移動到…", "move3"),
        viaBtn("用其他檔案替換…", "replace3"),
        viaBtn("切成兩頁…", "half"),
        viaBtn("切成四頁…", "quarter3"),
        viaBtn("兩頁拼一頁（A4、B4、8K…）…", "join2"),
        viaBtn("一張放四份…", "join4"),
        viaBtn("裝訂邊（打洞、裝訂）…", "gutter3"),
        viaBtn("製作目錄頁…", "toc3"),
        viaBtn("奇偶頁分離", "odd"),
        viaBtn("擷取頁面…", "extract", "", true),
        viaBtn("刪除本頁", "cut"),
      ],
      tools: () => [
        viaTool("閱讀", "read"),
        viaTool("選文字", "pick"),
        viaTool("下底線", "under"),
        viaTool("刪除線", "strike"),
        viaTool("編輯內容", "edit"),
        viaTool("選取", "select"),
        ["畫筆", fromList(PENS), "", false, true, paths.pen],
        viaTool("整筆擦", "erase"),
        viaTool("局部擦", "rub"),
        ["圖形", fromList(SHAPES), "", false, true, paths.shapeBtn],
        ["測量", fromList(RULERS), "", false, false, paths.measureBtn],
        viaTool("填表單", "form", true),
        ["尺規", fromList(RULE).map((x) => [...x.slice(0, 4), false, x[5]]), "", false, false, paths.geometry],
        viaTool("框選塗銷", "black"),
        viaBtn("浮動筆盒（彩筆盒）", "palette"),
      ],
      teach: () => [
        viaBtn("全螢幕投影", "project"),
        viaBtn("白板", "white"),
        viaBtn("黑板", "black2"),
        viaBtn("雙頁對照", "pair3"),
        viaBtn("朗讀這一頁", "speak"),
        viaBtn("注音文字…", "zhuyin"),
        [
          "投影工具",
          [
            viaTool("雷射筆", "laser"),
            viaTool("聚光燈", "spot"),
            viaTool("放大鏡", "magnify"),
            viaTool("消失筆", "fade"),
            viaBtn("遮幕", "curtain", "", true),
            viaBtn("暫停畫面", "freeze"),
          ],
          "",
          false,
          true,
          paths.laser,
        ],
        [
          "答案遮罩",
          [
            viaTool("加上遮罩", "mask"),
            viaBtn("揭曉一題", "reveal"),
            viaBtn("全部重遮", "resetMask"),
          ],
          "",
          false,
          false,
          paths.mask,
        ],
        [
          "題庫",
          [
            viaTool("框選題目", "snip"),
            viaBtn("依題號切割…", "autoQ"),
            viaBtn("題庫與組卷…", "bank"),
          ],
          "",
          false,
          false,
          paths.bank,
        ],
        viaBtn("倒數計時…", "timer3", "", true),
        viaBtn("抽號…", "random3"),
      ],
      convert: () => [
        viaBtn("匯出 Word…", "word3"),
        viaBtn("OCR 文字辨識…", "ocr3"),
        viaBtn("去除底色…", "whiten3"),
        viaBtn("PNG 圖片…", "pngs", "", true),
        viaBtn("JPG 圖片…", "jpg"),
        viaBtn("PowerPoint", "ppt"),
        viaBtn("Excel", "excel"),
        viaBtn("Markdown", "md"),
        viaBtn("點陣化另存", "flatten", "", true),
        viaBtn("壓縮 PDF…", "other"),
      ],
    },
    group = (name, key, path, sep) => [
      name,
      MENUS[key](),
      "",
      false,
      sep,
      path,
    ];
  function turnItems(act) {
    return [
      ["向右轉 90°", () => act(90)],
      ["向左轉 90°", () => act(270)],
      ["轉 180°", () => act(180)],
      ["選擇多頁旋轉…", () => E("turn3").click(), "", false, true],
    ];
  }
  const cropItems = () => [
    viaTool("裁剪", "crop"),
    viaBtn("去白邊…", "trim"),
    viaBtn("調整成 A4…", "size31"),
    viaBtn("批次裁剪…", "batch"),
  ];
  const allMenus = () => [
    group("檔案", "file", "M5 2h10l4 4v16H5ZM14 2v5h5"),
    group("編輯", "edit", paths.edit),
    group("檢視", "view", "M2 12q10-13 20 0-10 13-20 0ZM12 9.500a2.500 2.500 0 1 1-.1 0"),
    group("插入", "insert", "M12 5v14M5 12h14", true),
    group("頁面", "page", "M4 4h11v13H4ZM9 20h11V8"),
    group("工具", "tools", paths.pen),
    group("教學", "teach", "M3 4h18v12H3ZM8 21l4-5 4 5"),
    group("轉檔與匯出", "convert", "M4 8h14l-4-4M20 16H6l4 4"),
    viaBtn("OCR 文字辨識", "ocr3", "", true),
    viaBtn("閱讀模式", "readMode"),
    ["快捷鍵", () => E("help31").click(), "", false, true],
    ["操作說明", () => E("deskhelp").click()],
  ];
  function menu31(e) {
    if (locked || !doc || !cur().view) return;
    endType();
    const r = ink.getBoundingClientRect(),
      inside =
        e.clientX >= r.left &&
        e.clientX <= r.right &&
        e.clientY >= r.top &&
        e.clientY <= r.bottom,
      xy = inside ? point(e) : null,
      index = inside ? hit(...xy) : -1,
      undo = [
        viaBtn("上一步", "undoEdit", "Ctrl+Z", true),
        viaBtn("下一步", "redoEdit", "Ctrl+Y"),
      ],
      more = ["全部功能", allMenus(), "", false, true, ""];
    if (pickedNow()) {
      const press = (q) => () => pickBar.querySelector(q).click();
      return context(e, [
        ["複製文字", press("[data-do=copy]"), "Ctrl+C"],
        [
          "螢光標示",
          [...pickBar.querySelectorAll(".dot3")].map((b) => [
            b.getAttribute("aria-label"),
            () => b.click(),
          ]),
          "",
          false,
          true,
        ],
        ["底線", press("[data-do=ul]")],
        ["刪除線", press("[data-do=st]")],
        more,
      ]);
    }
    if (index >= 0) {
      tool("select");
      if (index !== sel && !extra.has(index)) inspect(index);
      const m = cur().marks[index],
        many = extra.size,
        spin = (d) => () => updateMark((o) => ({ turn: (o.turn || 0) + d }), true);
      return context(
        e,
        [
          !many && m.text !== undefined
            ? ["修改文字", () => typeOn(index), "雙擊"]
            : null,
          !many && m.im ? ["裁剪圖片", () => trimImage(index), "", false, false, paths.crop] : null,
          !many && m.im ? ["更換圖片…", swapImage] : null,
          !many && m.type === "link" ? ["修改連結…", () => linkDialog(null, index), "", false, false, paths.link] : null,
          !many && m.type === "link" ? ["開啟連結", () => followLink(m)] : null,
          !many && m.type !== "link" ? ["加上連結…", () => linkMark(index), "", false, false, paths.link] : null,
          ["剪下", () => copy31(true), "Ctrl+X", false, !many && (m.im || m.text !== undefined)],
          ["複製", () => copy31(), "Ctrl+C"],
          ["貼上", () => paste31(xy), "Ctrl+V", !clipboard31],
          ["建立副本", duplicate31, "Ctrl+D"],
          [
            "順序",
            [
              ["移到最上層", () => E("front").click()],
              ["移到最下層", () => E("backObj").click()],
            ],
            "",
            false,
            true,
          ],
          [
            "旋轉",
            [
              ["向右 15°", spin(15)],
              ["向左 15°", spin(-15)],
              ["向右 90°", spin(90), "", false, true],
              ["向左 90°", spin(-90)],
              ["180°", spin(180)],
              ["恢復水平", () => updateMark({ turn: 0 }, true), "", false, true],
            ],
          ],
          [
            many ? "對齊所選物件" : "對齊頁面",
            [
              ["left", "靠左"],
              ["center", "水平置中"],
              ["right", "靠右"],
              ["top", "靠上"],
              ["middle", "垂直置中"],
              ["bottom", "靠下"],
              ...(many > 1
                ? [
                    ["hgap", "水平平均分布"],
                    ["vgap", "垂直平均分布"],
                  ]
                : []),
            ].map(([k, n]) => [
              n,
              () => align(k),
              "",
              false,
              k === "top" || k === "hgap",
              PINS[k],
            ]),
          ],
          [
            "透明度",
            [100, 75, 50, 25].map((v) => [
              v + "%",
              () => {
                updateMark({ opacity: v / 100 }, true);
                inspect(sel, true);
              },
              "",
              false,
              false,
              "",
              Math.round((m.opacity ?? 1) * 100) === v,
            ]),
          ],
          [m.locked ? "解除鎖定" : "鎖定", () => E("lockObj").click(), "", false, true],
          ["隱藏", () => E("hiddenMark").click()],
          ["刪除", removeSelected, "Delete", false, true],
          more,
        ],
        many ? "已選 " + (many + 1) + " 個物件" : markName(m),
      );
    }
    const b = xy && content ? blockAt(...xy) : null,
      place = (type) => () => {
        const [color, , size] = settings[type];
        newText({ type, x: xy[0], y: xy[1], r: cur().r, color, size });
      },
      take = async (next) => {
        const before = await lift(b);
        if (!before) return;
        const i = cur().marks.length - 1;
        next(i, before);
      };
    context(e, [
      b?.kind === "text"
        ? ["修改這段文字", () => take((i, was) => typeOn(i, was, "lift"))]
        : null,
      b
        ? [
            b.kind === "text" ? "刪除這段文字" : "刪除這張圖片",
            () =>
              take((i, was) => {
                const p = cur();
                pages[pos] = { ...p, marks: p.marks.filter((_, k) => k !== i) };
                record(was);
                paint();
                say("已刪除，可按上一步復原。");
              }),
          ]
        : null,
      b?.kind === "image"
        ? [
            "裁剪這張圖片",
            () =>
              take((i, was) => {
                record(was);
                trimImage(i);
              }),
            "",
            false,
            false,
            paths.crop,
          ]
        : null,
      b?.kind === "image"
        ? [
            "更換這張圖片…",
            () =>
              take((i, was) => {
                record(was);
                inspect(i);
                swapImage();
              }),
          ]
        : null,
      xy
        ? [
            "在這裡加入",
            [
              ["文字", place("text"), "", false, false, paths.text],
              ["文字方塊", place("box"), "", false, false, paths.box],
              ["便利貼", place("note"), "", false, false, paths.note],
              ["勾選記號", TICKS.map(([k, n, d]) => [n, () => { tickKind = k; putTick(...xy, { color: settings.tick[0], size: settings.tick[2] }); }, "", false, false, d]), "", false, false, paths.tickBtn],
              ["常用文字", phraseItems.map((x) => [x[1], x[3] === phraseDialog ? phraseDialog : () => { phraseNow = x[4]; putPhrase(...xy, { color: settings.phrase[0], size: settings.phrase[2] }); }]), "", false, false, paths.phraseBtn],
              [
                "圖片…",
                () => askFiles("image/*", (fs) => dropImages(fs, xy), true),
                "",
                false,
                true,
                paths.insert,
              ],
            ],
            "",
            false,
            !!b,
          ]
        : null,
      ["貼上", () => paste31(xy), "Ctrl+V", !clipboard31],
      ...undo,
      viaTool("裁剪", "crop", true),
      viaBtn("尋找並取代…", "swap3", "Ctrl+H", false, ""),
      viaBtn("註記清單…", "notes3", KEYSD.notes3, false, ""),
      group("工具", "tools", "", true),
      group("頁面", "page"),
      group("檢視", "view"),
      canK ? viaBtn("儲存", "keep3", "Ctrl+S", true, "") : null,
      viaBtn("另存 PDF", "saveEdit", canK ? "" : "Ctrl+S", !canK, ""),
      viaBtn("列印中心…", "print3", "Ctrl+P", false, ""),
      viaBtn("分割列印…", "tile3", "", false, ""),
      more,
    ].map((x) => x && [...x.slice(0, 5), "", x[6]]));
  }

  let allTools = [...E("tools3").querySelectorAll(".bar button:not(.only3):not(#help31)")];
  for (const b of allTools) {
    let id = b.dataset.tool || b.id,
      title = b.textContent;
    b.title = title;
    let path = paths[id] || "M5 2h10l4 4v16H5ZM14 2v5h5M8 12h8M8 16h6";
    b.insertAdjacentHTML(
      "afterbegin",
      '<svg aria-hidden="true" viewBox="0 0 24 24"><path d="' +
        path +
        '"/></svg>',
    );
  }
  E("shapeBtn").title = "圖形：直線、箭頭、虛線、矩形、橢圓、三角形、六邊形";
  E("measureBtn").title = "測量：距離、角度、周長、面積、比例尺";
  E("insert3").title = "插入頁面／檔案（合併 PDF、空白頁）";
  E("ocr3").title = "OCR 文字辨識（取得文字、可搜尋的 PDF）";
  E("toolSearch").onkeydown = (e) => {
    if (e.key !== "Enter") return;
    e.preventDefault();
    let q = e.target.value.trim(),
      b = allTools.find((t) => t.title.includes(q));
    if (!q || !b) return say("找不到符合的工具。");
    pickTab(b.closest(".bar").id);
    b.focus();
    b.scrollIntoView({ block: "nearest", inline: "nearest" });
    say("已定位「" + b.title + "」，按 Enter 使用。");
  };

  on("geometry", () => {
    popup(
      "尺規工具",
      '<label>選擇工具<select id=geomType><option value="ruler">直尺</option><option value="set45">三角板 45°</option><option value="set30">三角板 30°、60°</option><option value="protractor">量角器</option><option value="circle">圓規（指定半徑）</option></select></label><label>直尺、三角板底邊或圓半徑的長度（公分）<input id=geomLen type=number min=1 max=30 value=5></label><small>依 PDF 紙張尺寸繪製。印出時請使用原尺寸。移動後仍可用物件面板轉動。</small>',
      () => {
        let type = E("geomType").value,
          length = Math.min(30, Math.max(1, Number(E("geomLen").value))),
          p = cur(),
          w =
            type === "protractor"
              ? 290
              : ((length * 72) / 2.54) * (type === "circle" ? 2 : 1),
          h =
            type === "ruler"
              ? 45
              : type === "circle" || type === "set45"
                ? w
                : type === "set30"
                  ? w / Math.sqrt(3)
                  : 165;
        let c = mk(w * 3, h * 3),
          g = c.getContext("2d");
        g.scale(3, 3);
        g.strokeStyle = g.fillStyle = "#18408b";
        g.font = "9px sans-serif";
        if (type === "ruler") {
          g.fillStyle = "#aaddff66";
          g.fillRect(0, 0, w, h);
          g.fillStyle = "#18408b";
          g.strokeRect(0.5, 0.5, w - 1, h - 1);
          for (let i = 0; i <= length * 10; i++) {
            let x = (i * 72) / 25.4;
            g.fillRect(x, 0, 0.7, i % 10 === 0 ? 17 : i % 5 === 0 ? 12 : 7);
            if (i % 10 === 0)
              g.fillText(String(i / 10), Math.min(x, w - 12), 29);
          }
        } else if (type.startsWith("set")) {
          // 直角在左下，兩股都有刻度
          const cm = 72 / 2.54;
          g.beginPath();
          g.moveTo(0.5, 0.5);
          g.lineTo(0.5, h - 0.5);
          g.lineTo(w - 0.5, h - 0.5);
          g.closePath();
          g.moveTo(w * 0.2, h * 0.5);
          g.lineTo(w * 0.2, h * 0.8);
          g.lineTo(w * 0.5, h * 0.8);
          g.closePath();
          g.fillStyle = "#aaddff66";
          g.fill("evenodd");
          g.stroke();
          g.fillStyle = "#18408b";
          for (let i = 1; i <= length * 10; i++) {
            const d = (i * cm) / 10,
              n = i % 10 === 0 ? 11 : i % 5 === 0 ? 8 : 5;
            if (d < w - 14) g.fillRect(d, h - n, 0.6, n);
            if (d < h - 14) g.fillRect(0, h - d, n, 0.6);
            if (i % 10 === 0 && d < w * 0.9 - 14) g.fillText(i / 10, d - 3, h - 14);
          }
        } else if (type === "circle") {
          g.beginPath();
          g.arc(w / 2, w / 2, w / 2 - 0.6, 0, Math.PI * 2);
          g.stroke();
          g.fillRect(w / 2 - 1, w / 2 - 1, 2, 2);
        } else {
          g.translate(145, 147);
          g.beginPath();
          g.arc(0, 0, 140, Math.PI, 2 * Math.PI);
          g.closePath();
          g.stroke();
          g.textAlign = "center";
          for (let i = 0; i <= 180; i++) {
            let a = (i * Math.PI) / 180,
              r = i % 10 === 0 ? 124 : i % 5 === 0 ? 130 : 135;
            g.beginPath();
            g.moveTo(140 * Math.cos(a), -140 * Math.sin(a));
            g.lineTo(r * Math.cos(a), -r * Math.sin(a));
            g.stroke();
            if (i % 10 === 0)
              g.fillText(i + "°", 111 * Math.cos(a), -111 * Math.sin(a));
          }
          g.fillRect(-1, -2, 2, 4);
        }
        add({
          type: "image",
          im: c,
          width: w,
          height: h,
          x: p.dx + (p.w - w) / 2,
          y: p.dy + (p.h - h) / 2,
          r: p.r,
        });
        tool("select");
        inspect(cur().marks.length - 1);
      },
      "加到本頁",
    );
  });
  on("autoQ", () =>
    work(async () => {
      let p = cur(),
        pg = await (p.doc || doc).getPage(p.i),
        items = (await pg.getTextContent()).items,
        ys = [];
      for (let it of items) {
        if (
          !/^\s*(?:[（(]?\d{1,3}[)）.．、]|[一二三四五六七八九十]+、)/.test(
            it.str,
          )
        )
          continue;
        let [x, y] = p.view.convertToViewportPoint(...it.transform.slice(4));
        if (
          x - p.dx >= 0 &&
          x - p.dx < p.w * 0.24 &&
          y > p.dy &&
          y < p.dy + p.h
        )
          ys.push(Math.max(0, y - it.height - 4 - p.dy));
      }
      ys.sort((a, b) => a - b);
      ys = ys.filter((v, i) => !i || v - ys[i - 1] > 12);
      if (!ys.length) return say("找不到左側題號，請使用框選題目。");
      if (
        !confirm(
          "偵測到 " + ys.length + " 段。依單欄題號切割目前畫面並加入題庫？",
        )
      )
        return;
      const k = sheet.height / p.h;
      ys.forEach((v, i) => {
        let c = mk(sheet.width, ((ys[i + 1] || p.h) - v) * k),
          g = c.getContext("2d");
        for (let s of [sheet, ink]) g.drawImage(s, 0, -v * k);
        bank.push(c);
      });
      say("已加入 " + ys.length + " 題，請到題庫確認。");
    }),
  );
  on("waterPic", () =>
    askFiles("image/*", async (fs) => {
      const im = await img(fs[0]),
        a = [];
      for (let [i, p] of pages.entries()) {
        await step(i, pages.length, "加入第 " + (i + 1) + " 頁");
        const pg = await (p.doc || doc).getPage(p.i),
          v = pg.getViewport({ scale: 1, rotation: (pg.rotate + p.r) % 360 }),
          [x, y, u, t] = p.crop
            ? v.convertToViewportRectangle(p.crop)
            : [0, 0, v.width, v.height],
          w = Math.min(
            Math.abs(u - x) * 0.45,
            (Math.abs(t - y) * 0.45 * im.width) / im.height,
          ),
          h = (w * im.height) / im.width;
        a.push({
          ...p,
          marks: [
            ...p.marks,
            {
              type: "image",
              im,
              width: w,
              height: h,
              x: (x + u - w) / 2,
              y: (y + t - h) / 2,
              r: p.r,
              opacity: 0.25,
            },
          ],
        });
      }
      change(cur());
      pages = a;
      show();
    }),
  );
  on("freeze", () => {
    if (E("stopFreeze")) return;
    let c = mk(sheet.width, sheet.height),
      g = c.getContext("2d");
    g.drawImage(sheet, 0, 0);
    g.drawImage(ink, 0, 0);
    popup("暫停畫面", '<div id="stopFreeze"></div>');
    panel.style.width = "96vw";
    panel.onclose = () => {
      panel.style.width = "";
      panel.onclose = null;
    };
    c.style.cssText =
      "max-height:70vh;max-width:100%;display:block;margin:auto";
    E("stopFreeze").append(c);
  });
  function eraseSome(m) {
    const p = cur(),
      marks = [];
    for (const a of p.marks) {
      if (!INK.includes(a.type) || a.hidden || a.locked) {
        marks.push(a);
        continue;
      }
      const t = matrix(a, p);
      let group = [],
        parts = [],
        touched = false;
      for (let i = 0; i < a.points.length; i++) {
        let [x, y] = a.points[i],
          pt = t.transformPoint({ x, y });
        if (
          m.points.some(
            ([u, v]) => Math.hypot(pt.x - u, pt.y - v) < 10 + a.size / 2,
          )
        ) {
          touched = true;
          if (group.length) parts.push(group);
          group = [];
        } else group.push([pt.x, pt.y]);
      }
      if (group.length) parts.push(group);
      if (!touched) marks.push(a);
      else
        for (let points of parts)
          if (points.length > 1)
            marks.push({
              ...a,
              r: p.r,
              points,
              turn: 0,
              tx: 0,
              ty: 0,
              scale: 1,
              size: a.size * (a.scale || 1),
            });
    }
    change({ ...p, marks });
    paint();
    controls();
  }
  try {
    let saved = JSON.parse(localStorage.getItem("pdf-brush") || "{}");
    for (let k of Object.keys(settings))
      if (
        saved[k] &&
        /^#[\da-f]{6}$/i.test(saved[k][0]) &&
        settings[k][1].includes(saved[k][1])
      ) {
        settings[k][0] = saved[k][0];
        settings[k][2] = saved[k][1];
      }
  } catch {}
  function remember() {
    try {
      if (settings[mode]) {
        settings[mode][0] = color.value;
        settings[mode][2] = +weight.value;
        localStorage.setItem(
          "pdf-brush",
          JSON.stringify(
            Object.fromEntries(
              Object.entries(settings).map(([k, v]) => [k, [v[0], v[2]]]),
            ),
          ),
        );
      }
    } catch {}
  }
  color.onchange = weight.onchange = remember;

  on("deskhelp", () =>
    popup(
      "Leafold PDF 操作說明",
      "<p>開啟多份 PDF 後可切換文件分頁。點縮圖跳頁，勾選或按 Ctrl／Shift 多選，右鍵開啟頁面選單。手機可在工具圖示列左右滑動。</p><p>註記 → 選取可拖曳物件，點「物件」可找出被覆蓋的註記。「改字」只支援部分簡單英數原文，其餘為外觀覆寫。另存後註記會固定，請先保留原檔。</p><p>「儲存」（Ctrl+S）直接存回原本的檔案，註記、裁剪、頁序和題庫下次都能繼續改。有些手機和瀏覽器（Safari、Firefox）不能存回原檔，不會出現這個按鈕，請用「存可編輯版」。這種檔案內含完整的原始 PDF，交給別人請用「另存 PDF」。</p><p>滑鼠移到字上直接拖曳就能反白，可複製原文或沿文字畫螢光、底線、刪除線；觸控裝置請用「選文字」。掃描檔要先用 OCR 做成可搜尋的 PDF。「編輯內容」會框出頁面原有的文字和圖片，點文字直接改，拖曳可移動。「文字」點一下頁面就能打字，字型選單最下面的「搜尋或載入字型檔」可用這台電腦安裝的字型。圖片可用拖放或 Ctrl + V 加入。按左上角「☰」可找到全部功能，在頁面、物件或縮圖按右鍵（手機長按）會出現對應的選單。左側縮圖按「編輯頁面」後，可勾選多頁、旋轉、複製、插入與刪除，做完按「確定」。電腦上可拖曳縮圖排序。「選取」物件後可拖曳、縮放、旋轉、對齊與鎖定，Shift 點選可多選。「填表單」可填寫 PDF 內建欄位。「測量」可量長度、角度、周長與面積。「書籤」可新增與改名，另存後會保留。</p><p>「繪圖」分頁有毛筆、粉筆、霓虹筆、編號、印章、三角板、底紋和黑板，也能擷取螢幕畫面來畫。「分割列印」可把頁面放大，拆成多張紙拼成海報。</p><p>「插入」可加入 PDF、照片或空白頁並指定位置。「OCR」可取出掃描檔的文字，或做成可搜尋的 PDF。再按一次目前的分頁名稱，可收合工具列。</p><p>「切成兩頁」「旋轉」與「OCR」左側有頁面面板，可勾選多頁、輸入 1, 3, 5-8，或按全部、奇數、偶數快選。</p><p>上方的太陽／月亮開關可切換淺色和深色模式，頁面內容維持白底，列印不受影響。</p><p>「閱讀模式」可單頁、雙頁翻閱或連續捲動，手機可左右滑動翻頁。可自動捲動、調整速度，也能換成護眼或夜間底色。</p><p>批次去白邊前，先在裁剪面板按「逐頁檢查」，可能切到題目的頁面會標出來，可逐頁調整或略過。</p><p>教學 → 框選題目 → 題庫與組卷。題號切割適用單欄文字型 PDF。遮罩只供教學，若需移除框內內容，使用框選塗銷再點陣化另存，並檢查輸出檔。</p><p>「匯出與列印」有永久塗黑個資、加密另存、套印名單和比對兩份 PDF。塗黑會把原始文字從新檔移除，輸出前請逐頁看過。「頁面」有拍照掃描、裝訂邊和目錄頁。「教學」有朗讀、注音和 QR Code。</p><p>「裁剪」可輸入上下左右各裁掉幾毫米，並依 A、B 或 K 系列紙張的比例裁剪和輸出。</p><p>「頁面 → 兩頁拼一頁」可把兩頁放在同一張 A4、B4、A3 或 8K，也能把同一頁放兩份。</p><p>「壓縮與轉檔 → 轉 Word」會保留表格、直排、圖片和字級，每頁對應一頁。想要外觀完全一樣，選「和原檔一樣，不能改字」。沒有框線的表格請核對。</p><p>「列印中心」右邊有即時預覽，可選頁數、紙張、符合或實際大小、每張多頁、小冊子和灰階，再直接列印或存成 PDF。PPT 是圖片投影片，Excel 擷取文字，需核對欄位。</p><small>Ctrl／⌘ 搭配 O 開啟、S 儲存、Z 復原、Y 重做、F 搜尋、P 列印。圖形按住 Shift 可固定比例。S 加 Shift 是存可編輯版。文件與題庫不會自動保存。</small>",
    ),
  );
  if ("launchQueue" in window)
    window.launchQueue.setConsumer(async (params) => {
      await openK(params.files || []);
    });
  if (/^#edit-[a-f0-9-]{36}$/.test(location.hash)) {
    const bc = new BroadcastChannel(location.hash.slice(6));
    bc.onmessage = async (e) => {
      if (e.data instanceof File) {
        await open(e.data);
        bc.postMessage("ok");
        bc.close();
      }
    };
    bc.postMessage("ready");
    window.history.replaceState(null, "", location.pathname);
  }
  // 閱讀模式：單頁、雙頁或連續捲動，顯示內容含註記與裁剪
  const reader = E("reader"),
    rdView = E("rdView"),
    rd = { mode: "one", zoom: 1, at: 0, cover: false, token: 0, seen: null };
  try {
    Object.assign(rd, JSON.parse(localStorage.getItem("pdf-reader") || "{}"));
  } catch {}
  if (!["one", "two", "all"].includes(rd.mode)) rd.mode = "one";
  async function rdSize(p) {
    const pg = await (p.doc || doc).getPage(p.i),
      v = pg.getViewport({ scale: 1, rotation: (pg.rotate + p.r) % 360 }),
      [x, y, u, t] = p.crop
        ? v.convertToViewportRectangle(p.crop)
        : [0, 0, v.width, v.height];
    return {
      pg,
      v,
      dx: Math.min(x, u),
      dy: Math.min(y, t),
      w: Math.abs(u - x),
      h: Math.abs(t - y),
    };
  }
  // 先放背景備好的頁面，畫好再換成清楚的
  async function rdDraft(box, p, s, token) {
    const b = stock.get(stockKey(p));
    if (!b || p.marks.length) return false;
    const pic = await createImageBitmap(b).catch(() => null);
    if (!pic) return false;
    if (token === rd.token && !box.firstChild) {
      const c = mk(pic.width, pic.height);
      c.getContext("2d").drawImage(pic, 0, 0);
      box.replaceChildren(c);
    }
    pic.close();
    return true;
  }
  async function rdDraw(box, p, s, k, token) {
    const d = sharp(s.w, s.h, k * Math.max(1, devicePixelRatio)),
      c = mk(s.w * d, s.h * d);
    await renderTo(c, p, s, d, 1).promise;
    if (token !== rd.token) return;
    if (p.marks.length) {
      const o = mk(c.width, c.height);
      draw(o, p.marks, s.w, s.h, p.r, {
        dx: s.dx,
        dy: s.dy,
        fullW: s.v.width,
        fullH: s.v.height,
      });
      c.getContext("2d").drawImage(o, 0, 0);
    }
    box.replaceChildren(c);
  }
  function rdSpread() {
    if (rd.mode !== "two") return [rd.at];
    const o = rd.cover ? 1 : 0;
    if (rd.at < o) return [0];
    const a = rd.at - ((rd.at - o) % 2);
    return a + 1 < pages.length ? [a, a + 1] : [a];
  }
  function rdBar() {
    markView();
    const list = rdSpread(),
      last = list[list.length - 1];
    E("rdNo").textContent =
      list.map((i) => i + 1).join("–") + " / " + pages.length;
    E("rdPrev").disabled = !list[0];
    E("rdNext").disabled = last === pages.length - 1;
    for (const [id, m] of [
      ["rdOne", "one"],
      ["rdTwo", "two"],
      ["rdAll", "all"],
    ])
      E(id).setAttribute("aria-pressed", rd.mode === m);
    E("rdCover").hidden = rd.mode !== "two";
    E("rdCover").setAttribute("aria-pressed", !!rd.cover);
    E("rdZoom").textContent = Math.round(rd.zoom * 100) + "%";
    try {
      localStorage.setItem(
        "pdf-reader",
        JSON.stringify({ mode: rd.mode, cover: !!rd.cover }),
      );
    } catch {}
  }
  async function rdShow() {
    const token = ++rd.token,
      all = rd.mode === "all";
    rd.seen?.disconnect();
    rdBar();
    try {
      const list = all ? pages.map((_, i) => i) : rdSpread(),
        sizes = [];
      // 一次問 40 頁的大小，頁數多時比較快
      for (let i = 0; i < list.length; i += 40) {
        sizes.push(...(await Promise.all(list.slice(i, i + 40).map((n) => rdSize(pages[n])))));
        if (token !== rd.token) return;
      }
      const full = reader.classList.contains("full9"),
        W = rdView.clientWidth - (all ? 28 : full ? 0 : 24),
        H = rdView.clientHeight - (full ? 0 : 24),
        total = sizes.reduce((a, s) => a + s.w, 0),
        fit = all
          ? Math.min(W, 900) / Math.max(...sizes.map((s) => s.w))
          : Math.min(
              (W - (list.length - 1) * 4) / total,
              H / Math.max(...sizes.map((s) => s.h)),
            ),
        k = fit * rd.zoom,
        boxes = list.map((i, n) => {
          const b = document.createElement("div");
          b.className = "rdPage";
          b.dataset.page = i;
          b.setAttribute("role", "img");
          b.setAttribute("aria-label", "第 " + (i + 1) + " 頁");
          b.style.width = sizes[n].w * k + "px";
          b.style.height = sizes[n].h * k + "px";
          return b;
        });
      const inner = document.createElement("div");
      inner.className = all ? "rdFlow" : "rdSpread";
      inner.append(...boxes);
      if (!all) {
        const drafts = await Promise.all(boxes.map((b, n) => rdDraft(b, pages[list[n]], sizes[n], token)));
        if (token !== rd.token) return;
        if (drafts.every(Boolean)) {
          rdView.replaceChildren(inner);
          rdView.scrollTop = 0;
        }
        await Promise.all(
          boxes.map((b, n) =>
            rdDraw(b, pages[list[n]], sizes[n], k, token),
          ),
        );
        if (token !== rd.token) return;
        if (!inner.isConnected) {
          rdView.replaceChildren(inner);
          rdView.scrollTop = 0;
        }
        fillStock();
        return;
      }
      rdView.replaceChildren(inner);
      boxes[rd.at]?.scrollIntoView({ block: "start" });
      const waits = new Map(),
        near = (b) => {
          const r = b.getBoundingClientRect(),
            v = rdView.getBoundingClientRect();
          return r.bottom > v.top - 900 && r.top < v.bottom + 900;
        };
      rd.seen = new IntersectionObserver(
        (es) => {
          for (const e of es) {
            const n = +e.target.dataset.page;
            clearTimeout(waits.get(n));
            if (!e.isIntersecting) {
              for (const c of e.target.children) c.width = 0;
              e.target.replaceChildren();
            } else if (!e.target.firstChild) {
              const b = e.target;
              rdDraft(b, pages[n], sizes[n], token);
              // 快速捲過的頁面不畫，停下來才畫清楚的
              waits.set(
                n,
                setTimeout(() => {
                  if (token === rd.token && near(b)) rdDraw(b, pages[n], sizes[n], k, token).catch(() => {});
                }, 120),
              );
            }
          }
        },
        { root: rdView, rootMargin: "900px 0px" },
      );
      boxes.forEach((b) => rd.seen.observe(b));
      setTimeout(() => token === rd.token && fillStock(), 800);
    } catch (e) {
      if (token === rd.token) rdView.textContent = "無法顯示這一頁。";
    }
  }
  function rdGo(i) {
    i = Math.max(0, Math.min(pages.length - 1, i));
    if (rd.mode === "all") {
      rdView
        .querySelector('[data-page="' + i + '"]')
        ?.scrollIntoView({ block: "start" });
      rd.at = i;
      return rdBar();
    }
    if (rdSpread().includes(i)) return;
    rd.at = i;
    rdShow();
  }
  const rdTurn = (d) => {
    const list = rdSpread();
    rdGo(d < 0 ? list[0] - 1 : list[list.length - 1] + 1);
  };
  const rdScale = (f) => {
    const z = Math.max(0.5, Math.min(4, f ? rd.zoom * f : 1));
    if (z === rd.zoom) return;
    rd.zoom = z;
    rdShow();
  };
  function rdOpen() {
    if (!doc || locked) return;
    rd.at = pos;
    rd.zoom = 1;
    const pick = E("rdDoc");
    pick.replaceChildren(
      ...docs.map((t, i) => new Option(t.source.name, i, false, i === active)),
    );
    pick.disabled = docs.length < 2;
    reader.hidden = false;
    rdView.focus();
    rdShow();
  }
  function rdClose() {
    rd.token++;
    rd.seen?.disconnect();
    rdView.replaceChildren();
    reader.hidden = true;
    rdFill(false);
    go(rdSpread().includes(pos) && rd.mode !== "all" ? pos : rd.at);
    E("readMode").focus();
    markView();
  }
  on("readMode", rdOpen);
  on("rdClose", rdClose);
  on("rdPrev", () => rdTurn(-1));
  on("rdNext", () => rdTurn(1));
  on("rdIn", () => rdScale(1.25));
  on("rdOut", () => rdScale(0.8));
  on("rdZoom", () => rdScale(0));
  on("rdCover", () => {
    rd.cover = !rd.cover;
    rdShow();
  });
  for (const [id, m] of [
    ["rdOne", "one"],
    ["rdTwo", "two"],
    ["rdAll", "all"],
  ])
    on(id, () => {
      rd.mode = m;
      rd.zoom = 1;
      rdShow();
      rdView.focus();
    });
  function rdFill(b) {
    if (b === reader.classList.contains("full9")) return;
    reader.classList.toggle("full9", b);
    E("rdFull").textContent = b ? "離開全螢幕" : "全螢幕";
    if (b) reader.requestFullscreen?.().catch(() => {});
    else if (document.fullscreenElement === reader) document.exitFullscreen();
    full9(b);
    if (!reader.hidden) rdShow();
  }
  on("rdFull", () => {
    rdFill(!reader.classList.contains("full9"));
    rdView.focus();
  });
  document.addEventListener("fullscreenchange", () => {
    if (!document.fullscreenElement) rdFill(false);
  });
  E("rdDoc").onchange = (e) => {
    switchTab(+e.target.value);
    rd.at = pos;
    rdShow();
    rdView.focus();
  };
  rdView.onscroll = () => {
    if (rd.mode !== "all") return;
    const top = rdView.getBoundingClientRect().top + rdView.clientHeight / 3;
    let lo = 0,
      list = rdView.querySelectorAll(".rdPage"),
      hi = list.length - 1;
    while (lo < hi) {
      const m = (lo + hi) >> 1;
      if (list[m].getBoundingClientRect().bottom < top) lo = m + 1;
      else hi = m;
    }
    if (list.length && lo !== rd.at) {
      rd.at = lo;
      rdBar();
    }
  };
  const rdWide = () => rdView.scrollWidth > rdView.clientWidth + 2,
    rdTall = () => rdView.scrollHeight > rdView.clientHeight + 2;
  let rdWheel = 0,
    rdTouch = null,
    rdSwiped = 0;
  rdView.addEventListener(
    "wheel",
    (e) => {
      if (e.ctrlKey || e.metaKey) {
        e.preventDefault();
        e.stopPropagation();
        if (e.timeStamp - rdWheel < 120) return;
        rdWheel = e.timeStamp;
        return rdScale(e.deltaY < 0 ? 1.15 : 1 / 1.15);
      }
      if (rd.mode === "all" || rdTall() || Math.abs(e.deltaY) < 4) return;
      e.preventDefault();
      if (e.timeStamp - rdWheel < 280) return;
      rdWheel = e.timeStamp;
      rdTurn(e.deltaY > 0 ? 1 : -1);
    },
    { passive: false },
  );
  rdView.addEventListener(
    "touchstart",
    (e) => {
      const t = e.touches[0];
      rdTouch = e.touches.length === 1 ? [t.clientX, t.clientY] : null;
    },
    { passive: true },
  );
  rdView.addEventListener("touchend", (e) => {
    if (!rdTouch || rd.mode === "all" || rdWide()) return;
    const t = e.changedTouches[0],
      x = t.clientX - rdTouch[0],
      y = t.clientY - rdTouch[1];
    rdTouch = null;
    if (Math.abs(x) < 45 || Math.abs(x) < Math.abs(y) * 1.4) return;
    rdSwiped = Date.now();
    rdTurn(x < 0 ? 1 : -1);
  });
  // 點左右兩側翻頁；全螢幕時左右各半
  rdView.onclick = (e) => {
    const full = reader.classList.contains("full9");
    if (full && shut9()) return;
    if (((rd.mode === "all" || rdWide()) && !full) || Date.now() - rdSwiped < 500)
      return;
    const r = rdView.getBoundingClientRect(),
      x = (e.clientX - r.left) / r.width;
    if (x < (full ? 0.5 : 0.3)) rdTurn(-1);
    else if (x > (full ? 0.5 : 0.7)) rdTurn(1);
    if (full) tip9(E("rdNo").textContent);
  };
  window.addEventListener(
    "keydown",
    (e) => {
      if (reader.hidden) return;
      e.stopImmediatePropagation();
      if (e.target.tagName === "SELECT") return;
      if (!e.ctrlKey && !e.metaKey && !e.altKey && ["1", "2", "3"].includes(e.key)) return setView(VIEWS9[e.key - 1][0]);
      const all = rd.mode === "all",
        mod = e.ctrlKey || e.metaKey,
        k = e.key;
      let act;
      if (mod)
        act =
          k === "+" || k === "="
            ? () => rdScale(1.25)
            : k === "-"
              ? () => rdScale(0.8)
              : k === "0"
                ? () => rdScale(0)
                : "sopf".includes(k.toLowerCase())
                  ? () => {}
                  : null;
      else if (k === "Escape") act = rdClose;
      else if (k === "ArrowLeft" || (k === "PageUp" && !all))
        act = () => rdTurn(-1);
      else if (
        k === "ArrowRight" ||
        ((k === "PageDown" || k === " ") &&
          !all &&
          e.target.tagName !== "BUTTON")
      )
        act = () => rdTurn(1);
      else if (k === "Home") act = () => rdGo(0);
      else if (k === "End") act = () => rdGo(pages.length - 1);
      if (!act) return;
      e.preventDefault();
      act();
    },
    true,
  );
  let rdTimer;
  window.addEventListener("resize", () => {
    if (reader.hidden) return;
    clearTimeout(rdTimer);
    rdTimer = setTimeout(rdShow, 180);
  });
  E("pngs").onclick = () => {
    jpg = false;
    ask(false, true);
  };
  E("saveEdit").onclick = () => save("all");
  E("extract").onclick = () => ask(false);
  E("split").onclick = () => ask(true);
  E("openPart").onclick = () => save("open");
  E("getPart").onclick = () => save("download");
  E("cancelPart").onclick = () => dialog.close();
})();
