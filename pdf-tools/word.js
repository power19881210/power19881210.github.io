// PDF 轉 Word：PdfWord.make(來源, 選項) → { blob, tables, ocr }
// 選項：look（layout 保留版面／image 每頁一張圖）、how（auto／ocr／text）、say、until、read
(() => {
  const mul = (a, b) => [
      a[0] * b[0] + a[2] * b[1],
      a[1] * b[0] + a[3] * b[1],
      a[0] * b[2] + a[2] * b[3],
      a[1] * b[2] + a[3] * b[3],
      a[0] * b[4] + a[2] * b[5] + a[4],
      a[1] * b[4] + a[3] * b[5] + a[5],
    ],
    put = (m, x, y) => [m[0] * x + m[2] * y + m[4], m[1] * x + m[3] * y + m[5]],
    around = (m, [a, b, c, d]) => {
      const q = [put(m, a, b), put(m, c, b), put(m, a, d), put(m, c, d)],
        X = q.map((p) => p[0]),
        Y = q.map((p) => p[1]);
      return [Math.min(...X), Math.min(...Y), Math.max(...X), Math.max(...Y)];
    },
    hex = (a) =>
      typeof a[0] === "string"
        ? a[0].slice(1)
        : [...a]
            .slice(0, 3)
            .map((v) => Math.round(v).toString(16).padStart(2, "0"))
            .join(""),
    middle = (a) => [...a].sort((x, y) => x - y)[a.length >> 1] || 0,
    tw = (v) => Math.round(v * 20),
    emu = (v) => Math.round(v * 12700),
    within = (b, x, y, g = 0) =>
      x > b[0] - g && x < b[2] + g && y > b[1] - g && y < b[3] + g,
    esc = (s) =>
      s
        .replace(/[\x00-\x08\x0b-\x1f\ufffe\uffff]/g, "")
        .replaceAll("&", "&amp;")
        .replaceAll("<", "&lt;")
        .replaceAll(">", "&gt;")
        .replaceAll('"', "&quot;"),
    // 直排專用標點換回一般標點，Word 直排時會自動轉向
    TALL = Object.fromEntries(
      [..."︵（︶）︿〈﹀〉︽《︾》﹁「﹂」﹃『﹄』︻【︼】︷｛︸｝︹〔︺〕︱—︳＿︐，︑、︒。︓：︔；︕！︖？︙…︰："]
        .reduce((o, c, i, a) => (i % 2 ? o : [...o, [c, a[i + 1]]]), []),
    ),
    MARKS = { "\uf0b7": "•", "\uf0a7": "▪", "\uf0fc": "✓", "\uf0d8": "➢", "\uf06f": "□", "\uf0a8": "□", "\uf06e": "■", "\uf06c": "●" },
    clean = (s) =>
      s
        .replace(/[\u2e80-\u2fdf\uf900-\ufaff]/g, (c) => c.normalize("NFKC"))
        .replace(/[\ufe10-\ufe19\ufe30-\ufe48]/g, (c) => TALL[c] || c)
        .replace(/[\uf000-\uf0ff]/g, (c) => MARKS[c] || c),
    CJK = /[\u2e80-\u9fff\uf900-\ufaff\ufe10-\ufe4f\uff00-\uffef]/,
    LIST = /^\s*(\d{1,3}[.、)）]|[（(][\d一二三四五六七八九十]{1,3}[)）]|[一二三四五六七八九十]{1,3}、|[•●■□◆◎○★☆▪➢✓※①-⑳㈠-㈩])/;

  // ----- 讀出一頁的文字、圖形與圖片，座標換成畫面方向（左上原點，單位 pt） -----
  async function readPage(lib, pg, turn = 0) {
    const { OPS } = lib,
      vp = pg.getViewport({ scale: 1, rotation: (pg.rotate + turn) % 360 }),
      V = vp.transform,
      { fnArray: F, argsArray: A } = await pg.getOperatorList({
        annotationMode: 1,
      }),
      atoms = [],
      hidden = [],
      shapes = [],
      pics = [],
      stack = [],
      faces = {},
      ways = { 0: 0, 90: 0, 180: 0, 270: 0 };
    let s = {
        m: V,
        clip: [0, 0, vp.width, vp.height],
        color: "000000",
        edge: "000000",
        thick: 1,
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
      clipNext = false;
    const cut = (b) => [
      Math.max(b[0], s.clip[0]),
      Math.max(b[1], s.clip[1]),
      Math.min(b[2], s.clip[2]),
      Math.min(b[3], s.clip[3]),
    ];
    const face = (id) => {
      if (faces[id]) return faces[id];
      let f = {};
      try {
        f = pg.commonObjs.get(id) || {};
      } catch {}
      const name = f.name || "",
        kai = /kai|楷/i.test(name),
        serif =
          (/ming|song|serif|times|roman|termes|nimbusrom|pagella|palat|book|century|\bcm|\blm|明|宋|georgia|cambria|garamond/i.test(name) &&
            !/sans/i.test(name)) ||
          (f.isSerifFont && !/hei|黑|gothic|sans|arial|calibri/i.test(name));
      return (faces[id] = {
        f,
        vertical: !!f.vertical,
        bold: !!(f.bold || f.black) || /bold|heavy|black/i.test(name),
        italic: !!f.italic || /italic|oblique/i.test(name),
        east: kai ? "標楷體" : serif ? "新細明體" : "微軟正黑體",
        west: kai || serif
          ? "Times New Roman"
          : f.isMonospace || /mono|courier|consol/i.test(name)
            ? "Courier New"
            : /calibri/i.test(name)
              ? "Calibri"
              : "Arial",
      });
    };
    const show = (list) => {
      const f = face(s.font),
        tall = f.vertical,
        m = mul(s.m, tm),
        up = put([m[2], m[3], 0, 0, 0, 0], s.fs, 0),
        size = Math.hypot(...up),
        go = tall
          ? [-m[2], -m[3]]
          : [m[0], m[1]],
        gl = Math.hypot(...go) || 1,
        dir =
          Math.abs(go[1]) < gl * 0.05 && go[0] > 0
            ? "h"
            : Math.abs(go[0]) < gl * 0.05 && go[1] > 0
              ? "v"
              : "x";
      // 統計字的方向，整頁橫躺時轉正後再處理
      if (s.mode !== 3 && s.mode !== 7)
        ways[
          tall || dir === "h"
            ? 0
            : dir === "v"
              ? 270
              : Math.abs(go[0]) < gl * 0.05
                ? 90
                : Math.abs(go[1]) < gl * 0.05
                  ? 180
                  : 0
        ] += list.filter((g) => g?.unicode?.trim()).length;
      let pen = 0,
        now = null,
        space = 0,
        blanks = "";
      const pos = (p, r = 0) =>
        tall
          ? put(m, at[0] + r * s.fs, at[1] - p + s.rise)
          : put(m, at[0] + p * s.hs, at[1] + s.rise + r * s.fs);
      const flush = () => {
        if (now) {
          const [x, y] = pos(now.a),
            [u, v] = pos(now.b),
            o = {
              text: now.text,
              size,
              dir,
              color: s.color,
              f,
              ends: now.ends,
            };
          if (dir === "h") Object.assign(o, { x, u, y });
          else if (dir === "v") {
            const c = tall ? x : pos(now.a, 0.38)[0];
            Object.assign(o, { cx: c, top: y, end: v });
          } else
            o.box = [
              Math.min(x, u, x + up[0], u + up[0]),
              Math.min(y, v, y + up[1], v + up[1]),
              Math.max(x, u, x + up[0], u + up[0]),
              Math.max(y, v, y + up[1], v + up[1]),
            ];
          if (size >= 2) (s.mode === 3 || s.mode === 7 ? hidden : atoms).push(o);
        }
        now = null;
      };
      for (const g of list)
        if (typeof g === "number") {
          const k = ((tall ? 1 : -1) * g * s.fs) / 1000;
          pen += k;
          if (now) space += k;
        } else if (g) {
          const vm = g.vmetric || f.f.defaultVMetrics || [-1000],
            w = tall
              ? (-vm[0] * s.fs) / 1000 + s.cs
              : (g.width * s.fs) / 1000 + s.cs + (g.isSpace ? s.ws : 0),
            t = g.unicode ?? "";
          if (!t.trim()) {
            if (now) {
              space += w;
              blanks += t || " ";
            }
            pen += w;
            continue;
          }
          if (now && space > s.fs * 1.2) flush();
          if (now && space > s.fs * 0.14 && !blanks) {
            if (/[!-~]$/.test(now.text) && /^[!-~]/.test(t)) blanks = " ";
          }
          now ??= { text: "", a: pen, ends: [] };
          for (const c of blanks) {
            now.text += c;
            now.ends.push(pos(pen)[dir === "v" ? 1 : 0]);
          }
          space = 0;
          blanks = "";
          pen += w;
          now.b = pen - s.cs;
          for (let i = 0; i < t.length; i++)
            now.ends.push(pos(pen)[dir === "v" ? 1 : 0]);
          now.text += t;
        }
      flush();
      at = tall ? [at[0], at[1] - pen] : [at[0] + pen * s.hs, at[1]];
    };
    const moved = (x, y) => {
        line = [line[0] + x, line[1] + y];
        at = line.slice();
      },
      font = (a) => {
        s.font = a[0];
        s.fs = a[1];
      };
    // 畫出來的路徑：細長的當作線，其餘記外框
    const paint = (how) => {
      if (path?.box) {
        const w = s.thick * Math.sqrt(Math.abs(s.m[0] * s.m[3] - s.m[1] * s.m[2]));
        let plain = true;
        const segs = [],
          rects = [];
        for (const q of path.subs) {
          if (q.curve) plain = false;
          const p = q.p,
            X = p.map((o) => o[0]),
            Y = p.map((o) => o[1]),
            b = [Math.min(...X), Math.min(...Y), Math.max(...X), Math.max(...Y)],
            straight = p.every(
              (o, i) =>
                !i ||
                Math.abs(o[0] - p[i - 1][0]) < 0.6 ||
                Math.abs(o[1] - p[i - 1][1]) < 0.6,
            );
          if (how.fill && !q.curve && Math.min(b[2] - b[0], b[3] - b[1]) <= 2.6)
            segs.push(
              b[2] - b[0] > b[3] - b[1]
                ? [b[0], (b[1] + b[3]) / 2, b[2], (b[1] + b[3]) / 2]
                : [(b[0] + b[2]) / 2, b[1], (b[0] + b[2]) / 2, b[3]],
            );
          else if (how.fill && !q.curve && straight && p.length >= 4) {
            rects.push(b);
            if (how.stroke)
              for (let i = 1; i < p.length; i++) segs.push([...p[i - 1], ...p[i]]);
          } else if (!how.fill && !q.curve)
            for (let i = 1; i < p.length; i++) segs.push([...p[i - 1], ...p[i]]);
          else plain = false;
        }
        const color = how.fill ? s.color : s.edge;
        if (plain) {
          for (const r of rects) {
            const b = cut(r);
            if (b[2] - b[0] > 2 && b[3] - b[1] > 2)
              shapes.push({ kind: "fill", box: b, color: s.color });
          }
          for (const g of segs) {
            const b = cut([
              Math.min(g[0], g[2]),
              Math.min(g[1], g[3]),
              Math.max(g[0], g[2]),
              Math.max(g[1], g[3]),
            ]);
            if (b[2] < b[0] - 0.1 || b[3] < b[1] - 0.1) continue;
            const flat = Math.abs(g[1] - g[3]) < 0.8,
              tall = Math.abs(g[0] - g[2]) < 0.8;
            if (color === "ffffff") continue;
            shapes.push({
              kind: flat ? "flat" : tall ? "tall" : "slant",
              box: b,
              down: (g[2] - g[0]) * (g[3] - g[1]) > 0,
              thick: how.fill ? 0.75 : w,
              color,
            });
          }
        } else if (!(how.fill && !how.stroke && s.color === "ffffff")) {
          const b = cut(path.box);
          if (b[2] - b[0] > 0.5 && b[3] - b[1] > 0.5)
            shapes.push({
              kind: "free",
              box: b,
              color,
              fill: how.fill && s.color,
              n: path.subs.length,
              thick: w,
            });
        }
      }
      over();
    };
    const over = () => {
      if (clipNext && path?.box) s.clip = cut(path.box);
      clipNext = false;
      path = null;
    };
    const trace = ([ops, v]) => {
      path ??= { subs: [], box: null };
      let i = 0,
        q = null;
      const to = (x, y, fresh) => {
        const p = put(s.m, x, y);
        if (fresh || !q) path.subs.push((q = { p: [p] }));
        else q.p.push(p);
        const b = path.box;
        path.box = b
          ? [Math.min(b[0], p[0]), Math.min(b[1], p[1]), Math.max(b[2], p[0]), Math.max(b[3], p[1])]
          : [...p, ...p];
      };
      for (const o of ops || [])
        if (o === OPS.moveTo) to(v[i++], v[i++], true);
        else if (o === OPS.lineTo) to(v[i++], v[i++]);
        else if (o === OPS.rectangle) {
          const [a, b, w, h] = [v[i++], v[i++], v[i++], v[i++]];
          to(a, b, true);
          to(a + w, b);
          to(a + w, b + h);
          to(a, b + h);
          to(a, b);
          q = null;
        } else if (o === OPS.closePath) {
          if (q) q.p.push(q.p[0]);
        } else {
          const n = o === OPS.curveTo ? 3 : 2;
          for (let k = 0; k < n; k++) to(v[i++], v[i++]);
          if (q) q.curve = true;
        }
      path.subs = path.subs.filter((q) => q.p.length > 1);
    };
    for (let k = 0; k < F.length; k++) {
      const a = A[k];
      switch (F[k]) {
        case OPS.save:
          stack.push({ ...s });
          break;
        case OPS.restore:
        case OPS.paintFormXObjectEnd:
        case OPS.endAnnotation:
          s = stack.pop() || s;
          break;
        case OPS.transform:
          s.m = mul(s.m, a);
          break;
        case OPS.beginAnnotation:
          stack.push({ ...s });
          s.m = mul(mul(V, a[2]), a[3]);
          break;
        case OPS.paintFormXObjectBegin:
          stack.push({ ...s });
          if (a[0]) s.m = mul(s.m, a[0]);
          if (a[1]) s.clip = cut(around(s.m, a[1]));
          break;
        case OPS.constructPath:
          trace(a);
          break;
        case OPS.clip:
        case OPS.eoClip:
          clipNext = true;
          break;
        case OPS.endPath:
          over();
          break;
        case OPS.stroke:
        case OPS.closeStroke:
          paint({ stroke: true });
          break;
        case OPS.fill:
        case OPS.eoFill:
          paint({ fill: true });
          break;
        case OPS.fillStroke:
        case OPS.eoFillStroke:
        case OPS.closeFillStroke:
        case OPS.closeEOFillStroke:
          paint({ fill: true, stroke: true });
          break;
        case OPS.setLineWidth:
          s.thick = a[0];
          break;
        case OPS.setFillRGBColor:
          s.color = hex(a);
          break;
        case OPS.setStrokeRGBColor:
          s.edge = hex(a);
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
          for (const [key, v] of a[0])
            if (key === "Font") font(v);
            else if (key === "LW") s.thick = v;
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
        case OPS.showText:
          show(a[0]);
          break;
        case OPS.paintImageXObject:
        case OPS.paintInlineImageXObject:
        case OPS.paintImageMaskXObject:
        case OPS.paintSolidColorImageMask:
          pics.push(cut(around(s.m, [0, 0, 1, 1])));
          break;
        case OPS.shadingFill:
          shapes.push({ kind: "free", box: [...s.clip], fill: "cccccc", n: 1 });
          break;
        case OPS.paintImageXObjectRepeat:
        case OPS.paintImageMaskXObjectRepeat:
        case OPS.paintInlineImageXObjectGroup:
        case OPS.paintImageMaskXObjectGroup:
          pics.push([...s.clip]);
      }
    }
    return { W: vp.width, H: vp.height, atoms, hidden, shapes, pics, ways };
  }

  // ----- 直排：找出一個字一個字往下排的文字 -----
  function columns(page, flats) {
    const one = page.atoms.filter(
        (a) => a.dir === "h" && [...a.text].length === 1 && CJK.test(a.text),
      ),
      made = [];
    for (const a of one) {
      a.cx = (a.x + a.u) / 2;
      a.cy = a.y - a.size * 0.38;
    }
    const near = new Map(),
      tight = new Map();
    one.sort((a, b) => a.cy - b.cy);
    one.forEach((a, i) => {
      let down = null,
        skew = null,
        side = 1e9;
      for (let j = i + 1; j < one.length; j++) {
        const b = one[j],
          d = b.cy - a.cy;
        if (d > a.size * 1.35) break;
        if (Math.abs(b.size - a.size) > a.size * 0.1) continue;
        if (d > a.size * 0.6 && Math.abs(b.cx - a.cx) < a.size * 0.3)
          down ??= { b, d };
        // LibreOffice 的直排字，座標會左右錯開剛好一個字寬
        else if (
          Math.abs(d - a.size) < a.size * 0.02 &&
          Math.abs(Math.abs(b.cx - a.cx) - a.size) < a.size * 0.02
        )
          skew ??= { b, d };
      }
      if (down ? Math.abs(down.d - a.size) < a.size * 0.02 : skew) tight.set(a, (down || skew).b);
      if (!down) return;
      for (const b of page.atoms)
        if (b !== a && b.dir === "h" && Math.abs(b.y - a.y) < a.size * 0.3)
          side = Math.min(side, b.x >= a.u - 1 ? b.x - a.x : a.x >= b.u - 1 ? a.u - b.u : 0);
      if (
        side > down.d * 1.08 &&
        !flats.some(
          (r) =>
            r.box[0] < a.cx && r.box[2] > a.cx && r.box[1] > a.cy && r.box[1] < down.b.cy,
        )
      )
        near.set(a, down.b);
    });
    // 緊密相接且錯開的長行
    if (page.maker) {
      const first = new Set(tight.keys());
      for (const b of tight.values()) first.delete(b);
      for (const h of first) {
        const list = [h];
        while (tight.has(list.at(-1))) list.push(tight.get(list.at(-1)));
        if (list.length < 6) continue;
        const cx = Math.max(...list.map((a) => a.cx));
        list.forEach((a, i) => {
          a.cx = cx;
          i ? near.set(list[i - 1], a) : 0;
        });
      }
    }
    const heads = new Set(near.keys());
    for (const b of near.values()) heads.delete(b);
    const used = new Set(),
      few = [],
      stand = (list) =>
        list.forEach((a, i) =>
          made.push({ ...a, dir: "v", head: !i, top: a.cy - a.size / 2, end: a.cy + a.size / 2, ends: null }),
        );
    for (const h of heads) {
      const list = [];
      for (let a = h; a && !used.has(a); a = near.get(a)) {
        list.push(a);
        used.add(a);
      }
      if (list.length < 3) {
        list.forEach((a) => used.delete(a));
        few.push(list);
      } else stand(list);
    }
    // 只有一兩個字的行：上緣和旁邊的直排行對齊才算
    for (let more = made.length > 0; more; ) {
      more = false;
      for (const list of [...few, ...one.filter((a) => !used.has(a) && !near.has(a)).map((a) => [a])]) {
        const h = list[0];
        if (used.has(h)) continue;
        if (
          made.some(
            (b) =>
              b.head &&
              Math.abs(b.size - h.size) < h.size * 0.1 &&
              Math.abs(b.cx - h.cx) < h.size * 3.2 &&
              Math.abs(b.cx - h.cx) > h.size * 0.9 &&
              Math.abs(b.cy - h.cy) < h.size * 0.3,
          )
        ) {
          list.forEach((a) => used.add(a));
          stand(list);
          more = true;
        }
      }
    }
    let atoms = page.atoms.filter((a) => !used.has(a));
    const tall = [...made, ...atoms.filter((a) => a.dir === "v")];
    // 直排中的橫式數字與單獨一字也併入同一行
    atoms = atoms.filter((a) => a.dir !== "v");
    for (let more = tall.length > 0; more; ) {
      more = false;
      atoms = atoms.filter((a) => {
        if (a.dir !== "h" || a.u - a.x > a.size * 1.35) return true;
        const cx = (a.x + a.u) / 2,
          cy = a.y - a.size * 0.38,
          b = tall.find((b) => {
            const off = Math.abs(b.cx - cx);
            return (
              (off < b.size * 0.35 ||
                (page.maker && Math.abs(off - b.size) < b.size * 0.05)) &&
              Math.abs(b.size - a.size) < b.size * 0.3 &&
              (Math.abs(b.top - cy) < b.size * 0.8 || Math.abs(b.end - cy) < b.size * 0.8)
            );
          });
        if (!b) return true;
        tall.push({
          ...a,
          dir: "v",
          cx: b.cx,
          top: cy - a.size / 2,
          end: cy + a.size / 2,
          ends: null,
          flat: /^[!-~]{2,}$/.test(a.text),
        });
        more = true;
        return false;
      });
    }
    page.atoms = atoms.filter((a) => a.dir === "h");
    page.tall = tall;
    page.odd = atoms.filter((a) => a.dir === "x");
  }

  // ----- 表格：由橫線與直線還原格子 -----
  const groups = (list, gap) => {
    const out = [];
    for (const v of [...list].sort((a, b) => a - b))
      if (out.length && v - out.at(-1).z < gap) {
        out.at(-1).z = v;
        out.at(-1).all.push(v);
      } else out.push({ z: v, all: [v] });
    return out.map((g) => g.all.reduce((a, b) => a + b) / g.all.length);
  };
  function join(list, flat) {
    // 把同一直線上相連的線段接起來
    const [p, a, z] = flat ? [1, 0, 2] : [0, 1, 3],
      out = [];
    for (const s of [...list].sort(
      (m, n) => m.box[p] - n.box[p] || m.box[a] - n.box[a],
    )) {
      const o = out.findLast(
        (o) =>
          Math.abs(o.at - s.box[p]) < 1.4 &&
          s.box[a] < o.z + 2.6 &&
          s.box[z] > o.a - 2.6,
      );
      if (o) {
        o.a = Math.min(o.a, s.box[a]);
        o.z = Math.max(o.z, s.box[z]);
        o.from.push(s);
      } else
        out.push({ at: s.box[p], a: s.box[a], z: s.box[z], ghost: s.ghost, thick: s.thick, color: s.color, from: [s] });
    }
    return out;
  }
  function tables(page) {
    const { shapes, atoms, tall } = page,
      chars = (b) =>
        [...atoms, ...tall].reduce(
          (n, a) =>
            n + (within(b, a.cx ?? (a.x + a.u) / 2, a.y ? a.y - a.size * 0.38 : (a.top + a.end) / 2) ? a.text.length : 0),
          0,
        );
    // 圓角框內有文字時，當作一格的表格
    for (const s of shapes)
      if (
        s.kind === "free" &&
        s.n <= 2 &&
        s.box[2] - s.box[0] > 60 &&
        s.box[3] - s.box[1] > 16 &&
        s.box[3] - s.box[1] < page.H * 0.9 &&
        chars(s.box) > 14
      ) {
        const [a, b, c, d] = s.box,
          o = { thick: s.thick || 0.75, color: s.color };
        s.used = true;
        if (s.fill && s.fill !== "ffffff") shapes.push({ kind: "fill", box: s.box, color: s.fill });
        if (!s.fill || s.color !== s.fill)
          shapes.push(
            { ...o, kind: "flat", box: [a, b, c, b] },
            { ...o, kind: "flat", box: [a, d, c, d] },
            { ...o, kind: "tall", box: [a, b, a, d] },
            { ...o, kind: "tall", box: [c, b, c, d] },
          );
      }
    // 有底色的文字框：沒有框線時，用看不見的線圍成一格
    const lined = shapes.filter((s) => s.kind === "flat" || s.kind === "tall");
    for (const s of shapes.filter((s) => s.kind === "fill")) {
      const [a, b, c, d] = s.box;
      if (
        c - a < 40 ||
        d - b < 10 ||
        !chars(s.box) ||
        lined.some((o) => o.box[0] < c + 3 && o.box[2] > a - 3 && o.box[1] < d + 3 && o.box[3] > b - 3)
      )
        continue;
      for (const [kind, box] of [
        ["flat", [a, b, c, b]],
        ["flat", [a, d, c, d]],
        ["tall", [a, b, a, d]],
        ["tall", [c, b, c, d]],
      ])
        shapes.push({ kind, box, ghost: true });
    }
    // 只有橫線的表格：依文字之間的空白補上看不見的直線
    {
      const flats = join(lined.filter((s) => s.kind === "flat"), true).filter((o) => o.z - o.a > 100),
        talls = lined.filter((s) => s.kind === "tall"),
        done = new Set();
      for (const o of flats) {
        if (done.has(o)) continue;
        const same = flats
          .filter((q) => Math.abs(q.a - o.a) < 3 && Math.abs(q.z - o.z) < 3)
          .sort((p, q) => p.at - q.at);
        same.forEach((q) => done.add(q));
        const y0 = same[0].at,
          y1 = same.at(-1).at;
        if (same.length < 3 || talls.some((t) => t.box[1] < y1 && t.box[3] > y0 && t.box[0] > o.a - 4 && t.box[0] < o.z + 4))
          continue;
        const cells = atoms
          .filter((a) => a.x > o.a - 3 && a.u < o.z + 3 && a.y > y0 && a.y < y1 + 1)
          .sort((p, q) => p.x - q.x);
        // 每兩條線之間都要有文字，才不會把作答用的橫線當成表格
        if (same.some((q, i) => i && !cells.some((a) => a.y > same[i - 1].at && a.y < q.at + 1))) continue;
        let end = null;
        const cuts = [];
        for (const a of cells) {
          if (end !== null && a.x - end > 6) cuts.push((a.x + end) / 2);
          end = Math.max(end ?? 0, a.u);
        }
        for (const x of cuts) shapes.push({ kind: "tall", box: [x, y0, x, y1], ghost: true });
      }
    }
    const hs = join(shapes.filter((s) => s.kind === "flat"), true).filter((o) => o.z - o.a > 3),
      vs = join(shapes.filter((s) => s.kind === "tall"), false).filter((o) => o.z - o.a > 3),
      all = [...hs.map((o) => ({ ...o, h: 1 })), ...vs],
      root = all.map((_, i) => i),
      find = (i) => (root[i] === i ? i : (root[i] = find(root[i]))),
      out = [];
    page.flats = hs.filter((o) => !o.ghost);
    if (all.length > 4000) return out;
    for (let i = 0; i < hs.length; i++)
      for (let j = 0; j < vs.length; j++) {
        const h = hs[i],
          v = vs[j];
        if (v.at > h.a - 3 && v.at < h.z + 3 && h.at > v.a - 3 && h.at < v.z + 3)
          root[find(i)] = find(hs.length + j);
      }
    const parts = new Map();
    all.forEach((o, i) => {
      const r = find(i);
      parts.has(r) ? parts.get(r).push(o) : parts.set(r, [o]);
    });
    for (const list of parts.values()) {
      const H = list.filter((o) => o.h),
        T = list.filter((o) => !o.h);
      if (H.length + T.length < 3 || !H.length || !T.length) continue;
      const xs = groups([...T.map((o) => o.at), ...H.flatMap((o) => [o.a, o.z])], 3.2),
        ys = groups([...H.map((o) => o.at), ...T.flatMap((o) => [o.a, o.z])], 3.2),
        nx = xs.length - 1,
        ny = ys.length - 1;
      if (nx < 1 || ny < 1 || nx * ny > 5000) continue;
      const box = [xs[0], ys[0], xs[nx], ys[ny]],
        text = chars(box),
        extra = shapes.some(
          (s) =>
            (s.kind === "free" || s.kind === "slant") &&
            !s.used &&
            within(box, (s.box[0] + s.box[2]) / 2, (s.box[1] + s.box[3]) / 2, 2),
        ),
        thin = xs.filter((x, i) => i && x - xs[i - 1] < 8).length;
      // 坐標圖、圖形與空白小框保留成圖片
      if (!text && (extra || nx * ny === 1 || thin > nx / 2)) continue;
      if (nx * ny === 1 && box[2] - box[0] > page.W * 0.8 && box[3] - box[1] > page.H * 0.7) {
        // 整頁外框
        page.frame = { box, thick: H[0].thick, color: H[0].color };
        list.forEach((o) => o.from.forEach((s) => (s.used = true)));
        continue;
      }
      const hAt = (x0, x1, y) =>
          H.find((o) => Math.abs(o.at - y) < 3.2 && o.a < (x0 + x1) / 2 && o.z > (x0 + x1) / 2),
        vAt = (y0, y1, x) =>
          T.find((o) => Math.abs(o.at - x) < 3.2 && o.a < (y0 + y1) / 2 && o.z > (y0 + y1) / 2),
        grid = Array.from({ length: ny }, () => Array(nx).fill(null)),
        cells = [];
      for (let r = 0; r < ny; r++)
        for (let c = 0; c < nx; c++) {
          if (grid[r][c]) continue;
          let w = 1,
            h = 1;
          while (c + w < nx && !grid[r][c + w] && !vAt(ys[r], ys[r + 1], xs[c + w])) w++;
          grow: while (r + h < ny) {
            for (let k = 0; k < w; k++)
              if (
                grid[r + h][c + k] ||
                hAt(xs[c + k], xs[c + k + 1], ys[r + h]) ||
                (k && vAt(ys[r + h], ys[r + h + 1], xs[c + k]))
              )
                break grow;
            h++;
          }
          const cell = {
            r,
            c,
            w,
            h,
            box: [xs[c], ys[r], xs[c + w], ys[r + h]],
            edge: [
              hAt(xs[c], xs[c + 1], ys[r]),
              vAt(ys[r], ys[r + 1], xs[c]),
              hAt(xs[c], xs[c + 1], ys[r + h]),
              vAt(ys[r], ys[r + 1], xs[c + w]),
            ],
            atoms: [],
            tall: [],
          };
          for (let y = r; y < r + h; y++) for (let x = c; x < c + w; x++) grid[y][x] = cell;
          cells.push(cell);
        }
      list.forEach((o) => o.from.forEach((s) => (s.used = true)));
      out.push({ box, xs, ys, grid, cells });
    }
    // 表格包在另一個外框內：外框不當表格
    for (const t of [...out].sort(
      (a, b) => (b.box[2] - b.box[0]) * (b.box[3] - b.box[1]) - (a.box[2] - a.box[0]) * (a.box[3] - a.box[1]),
    )) {
      const inner = out.filter(
        (o) =>
          o !== t &&
          within(t.box, o.box[0], o.box[1], 1) &&
          within(t.box, o.box[2], o.box[3], 1),
      );
      if (!inner.length) continue;
      if (t.cells.length === 1) out.splice(out.indexOf(t), 1);
      else for (const o of inner) out.splice(out.indexOf(o), 1);
    }
    for (const t of out) {
      for (const s of shapes) {
        if (s.used) continue;
        const b = s.box;
        if (s.kind === "fill" && within(t.box, b[0], b[1], 3) && within(t.box, b[2], b[3], 3)) {
          for (const c of t.cells)
            if (within(b, (c.box[0] + c.box[2]) / 2, (c.box[1] + c.box[3]) / 2)) {
              c.shade = s.color;
              s.used = true;
            }
        } else if (s.kind === "slant") {
          const c = t.cells.find((c) => b.every((v, i) => Math.abs(v - c.box[i]) < 4));
          if (c) {
            c.slant = s;
            s.used = true;
          }
        }
      }
      const take = (a, x, y, key) => {
        if (!within(t.box, x, y)) return true;
        const c = t.cells.find((c) => within(c.box, x, y, 0.01));
        if (!c) return true;
        c[key].push(a);
        return false;
      };
      page.atoms = page.atoms.filter((a) =>
        take(a, (a.x + a.u) / 2, a.y - a.size * 0.38, "atoms"),
      );
      page.tall = page.tall.filter((a) => take(a, a.cx, (a.top + a.end) / 2, "tall"));
    }
    return out;
  }

  // ----- 分數、底線與填空線 -----
  function split(a, x) {
    // 在 x 位置把一段文字切成兩段
    if (!a.ends || x <= a.x + 1 || x >= a.u - 1) return [a];
    const n = a.ends.findIndex((e) => e > x + a.size * 0.2);
    if (n < 1) return [a];
    const y = a.ends[n - 1];
    return [
      { ...a, text: a.text.slice(0, n), ends: a.ends.slice(0, n), u: y },
      { ...a, text: a.text.slice(n), ends: a.ends.slice(n), x: y },
    ];
  }
  function marks(atoms, flats) {
    const math = /^[\w○△□?？+\-−×÷=().,\s甲乙丙丁]+$/;
    for (const r of flats) {
      if (r.from.some((s) => s.used)) continue;
      const w = r.z - r.a,
        inside = atoms.filter((a) => a.x > r.a - 3 && a.u < r.z + 3 && !a.frac),
        top = inside.filter((a) => a.y < r.at + 1 && r.at - a.y < a.size * 0.6),
        low = inside.filter((a) => a.y - r.at > a.size * 0.5 && a.y - r.at < a.size * 1.25),
        word = (l) => l.sort((a, b) => a.x - b.x).map((a) => a.text).join("");
      if (
        w < 90 &&
        top.length &&
        low.length &&
        [top, low].every((l) => word(l).length <= 9 && math.test(word(l)))
      ) {
        const one = top[0],
          side = atoms.find(
            (a) =>
              !top.includes(a) &&
              !low.includes(a) &&
              Math.abs(a.y - a.size * 0.35 - r.at) < a.size * 0.35 &&
              Math.min(Math.abs(a.u - r.a), Math.abs(a.x - r.z)) < a.size * 3,
          ),
          size = side?.size || one.size;
        for (const a of [...top, ...low]) atoms.splice(atoms.indexOf(a), 1);
        atoms.push({
          ...one,
          text: "",
          frac: [word(top), word(low)],
          x: r.a,
          u: r.z,
          y: side?.y ?? r.at + size * 0.35,
          size,
          deep: Math.max(...top.map((a) => a.size)) * 2.5,
          ends: null,
        });
        r.from.forEach((s) => (s.used = true));
        continue;
      }
      // 同一行的文字
      const row = atoms.filter(
        (a) =>
          !a.frac &&
          r.at - a.y > -a.size * 0.12 &&
          r.at - a.y < a.size * 0.45 &&
          (a.x < r.z + a.size * 14 && a.u > r.a - a.size * 14),
      );
      if (!row.length || w < 4) continue;
      // 文字上下的長分隔線，兩側都超出文字很多，不是底線
      const on = row.filter((a) => a.u > r.a && a.x < r.z);
      if (
        on.length &&
        Math.min(...on.map((a) => a.x)) > r.a + row[0].size * 2 &&
        Math.max(...on.map((a) => a.u)) < r.z - row[0].size * 2
      )
        continue;
      r.from.forEach((s) => (s.used = true));
      let x = r.a;
      const one = row[0],
        blank = (a, z) =>
          z - a > one.size * 0.9 &&
          atoms.push({ ...one, text: "", blank: true, line: true, x: a, u: z, ends: null });
      for (const a of [...row].sort((a, b) => a.x - b.x)) {
        if (a.u <= r.a + 1 || a.x >= r.z - 1) continue;
        const k = atoms.indexOf(a),
          bits = split(a, r.a),
          rest = split(bits.at(-1), r.z);
        const all = [...bits.slice(0, -1), ...rest];
        for (const b of all) if (b.x > r.a - 2 && b.u < r.z + 2) b.line = true;
        atoms.splice(k, 1, ...all);
        blank(x, a.x);
        x = Math.max(x, a.u);
      }
      blank(x, r.z);
    }
  }

  // ----- 字 → 行 -----
  function rows(atoms) {
    const out = [];
    for (const a of [...atoms].sort((p, q) => q.size - p.size || p.x - q.x)) {
      const l = out.find((l) => {
        const d = a.y - l.base;
        if (Math.abs(d) < l.size * 0.3) return true;
        // 上標、下標
        return (
          a.size < l.size * 0.88 &&
          d > -l.size * 0.65 &&
          d < l.size * 0.35 &&
          l.items.some((b) => Math.abs(b.u - a.x) < l.size * 0.3)
        );
      });
      if (l) {
        if (a.size < l.size * 0.88 && Math.abs(a.y - l.base) > l.size * 0.12)
          a.shift = a.y < l.base ? "superscript" : "subscript";
        l.items.push(a);
      } else out.push({ base: a.y, size: a.size, items: [a] });
    }
    for (const l of out) trim(l);
    return out;
  }
  const trim = (l) => {
    l.items.sort((a, b) => a.x - b.x);
    l.x = l.items[0].x;
    l.u = Math.max(...l.items.map((a) => a.u));
    l.tabs = l.items.some(
      (a, i) => a.blank || (i && a.x - l.items[i - 1].u > l.size * 0.9),
    );
    l.deep = Math.max(0, ...l.items.map((a) => a.deep || 0));
    l.text = l.items.map((a) => a.text).join("");
    return l;
  };
  // 直排行換成「由上往下」的座標：x 為字的上緣，base 為距右緣的位置
  function turned(tall, right) {
    const cols = [];
    for (const a of [...tall].sort((p, q) => q.size - p.size || p.top - q.top)) {
      const l = cols.find((l) => Math.abs(l.cx - a.cx) < l.size * 0.4);
      l ? l.items.push(a) : cols.push({ cx: a.cx, size: a.size, items: [a] });
    }
    return cols.map((l) => {
      l.items = l.items.map((a) => ({ ...a, x: a.top, u: a.end }));
      l.base = right - l.cx + l.size * 0.38;
      return trim(l);
    });
  }

  // ----- Word 內容 -----
  function face(a, extra = "") {
    const n = Math.max(2, Math.round((a.shift ? a.full || a.size * 1.5 : a.size) * 2));
    return (
      "<w:rPr>" +
      `<w:rFonts w:ascii="${a.f.west}" w:hAnsi="${a.f.west}" w:eastAsia="${a.f.east}" w:cs="${a.f.west}"/>` +
      (a.f.bold ? "<w:b/>" : "") +
      (a.f.italic ? "<w:i/>" : "") +
      (/^(000000|)$/.test(a.color) ? "" : `<w:color w:val="${a.color}"/>`) +
      `<w:sz w:val="${n}"/><w:szCs w:val="${n}"/>` +
      (a.line ? '<w:u w:val="single"/>' : "") +
      (a.shift ? `<w:vertAlign w:val="${a.shift}"/>` : "") +
      (a.flat ? '<w:eastAsianLayout w:id="1" w:vert="1"/>' : "") +
      extra +
      "</w:rPr>"
    );
  }
  function runs(l, stops, left) {
    let xml = "",
      last = null,
      keep = null,
      text = "";
    const flush = () => {
        if (keep) xml += `<w:r>${keep}<w:t xml:space="preserve">${esc(text)}</w:t></w:r>`;
        keep = null;
        text = "";
      },
      tab = (a, x, line) => {
        flush();
        stops.push(x - left);
        xml += `<w:r>${face({ ...a, line, shift: null, flat: false })}<w:tab/></w:r>`;
      };
    for (const a of l.items) {
      const gap = last ? a.x - last.u : 0;
      if (last && (gap > l.size * 0.9 || (last.blank && gap > l.size * 0.3)))
        tab(a, a.x, false);
      else if (last && gap > l.size * 0.18 && !last.blank && !a.blank)
        if (
          !last.shift &&
          !a.shift &&
          ((/[!-~]$/.test(last.text) && /^[!-~]/.test(a.text)) ||
            /[!-/:-@]$/.test(last.text))
        )
          text += " ";
      last = a;
      if (a.blank) {
        tab(a, a.u, true);
        continue;
      }
      if (a.frac) {
        flush();
        const m = (t) =>
          `<m:r><m:rPr><m:sty m:val="p"/></m:rPr><w:rPr><w:rFonts w:ascii="Cambria Math" w:hAnsi="Cambria Math"/><w:sz w:val="${Math.round(a.size * 2)}"/></w:rPr><m:t>${esc(clean(t))}</m:t></m:r>`;
        xml += `<m:oMath><m:f><m:num>${m(a.frac[0])}</m:num><m:den>${m(a.frac[1])}</m:den></m:f></m:oMath>`;
        continue;
      }
      a.full = l.size;
      const p = face(a);
      if (p !== keep) {
        const t = text;
        if (keep) flush();
        else text = t;
        keep = p;
      }
      text += clean(a.text);
    }
    flush();
    return xml;
  }
  // 前一行剩下的空間放不下下一行的開頭，才算自動換行
  const wraps = (z, l, right) => {
    const left = right - z.u,
      t = l.text.trim(),
      w = /^[!-~]/.test(t)
        ? Math.min(8, t.match(/^[!-~]+/)[0].length * 0.5 + 0.3)
        : /^.[，。、；：！？」』）》]/.test(t)
          ? 2
          : 1;
    return left < l.size * (w + 0.12);
  };
  // 一塊區域的內容。area：{ x0, x1, top, right, center }，回傳 xml 與結束位置
  function flow(lines, blocks, area) {
    const { x0, x1 } = area,
      paras = [];
    for (const l of lines.sort((a, b) => a.base - b.base || a.x - b.x)) {
      const p = paras.at(-1),
        z = p?.lines.at(-1),
        gap = z ? l.base - z.base : 0,
        between = z && blocks.some((b) => b.y > z.base - z.size * 0.5 && b.y < l.base);
      if (
        p &&
        !between &&
        !l.tabs &&
        !z.tabs &&
        !l.deep &&
        !z.deep &&
        Math.abs(z.size - l.size) < l.size * 0.06 &&
        z.items.at(-1).f.bold === l.items[0].f.bold &&
        gap > l.size * 0.8 &&
        gap < l.size * 2.3 &&
        (!p.gap || Math.abs(p.gap - gap) < l.size * 0.25) &&
        wraps(z, l, area.right) &&
        !LIST.test(l.text) &&
        (p.lines.length > 1
          ? Math.abs(l.x - p.rest) < l.size * 0.5
          : l.x > p.x - l.size * 2.7 && l.x < p.x + l.size * 4)
      ) {
        p.gap ??= gap;
        p.rest ??= l.x;
        p.lines.push(l);
      } else paras.push({ x: l.x, lines: [l] });
    }
    const items = [
      ...paras.map((p, i) => {
        const a = p.lines[0],
          next = paras[i + 1]?.lines[0],
          room = next && next.base > a.base + 1 ? next.base - p.lines.at(-1).base : 1e9;
        p.high = a.deep || p.gap || Math.max(a.size * 1.02, Math.min(a.size * 1.35, room));
        p.y = a.base - (a.deep ? a.deep * 0.62 : p.high * 0.8);
        p.end = p.y + p.high * p.lines.length;
        return p;
      }),
      ...blocks,
    ].sort((a, b) => a.y - b.y);
    let y = area.top,
      xml = "",
      prev = null;
    for (const p of items) {
      const gap = Math.max(0, p.y - y);
      if (p.xml !== undefined) {
        // 表格前以空行調整位置，也避免兩個表格黏在一起
        if (!p.free || prev?.xml !== undefined) xml += spacer(Math.max(1, p.free ? 1 : gap));
        xml += p.xml;
        if (!p.free) y = p.end;
        prev = p;
        continue;
      }
      const a = p.lines[0],
        stops = [],
        one = p.lines.length === 1,
        mid = Math.abs((a.x + a.u) / 2 - (x0 + x1) / 2),
        lgap = a.x - x0,
        rgap = x1 - a.u,
        jc =
          one && !a.tabs && lgap > a.size * 0.8 && mid < Math.max(2, a.size * 0.3)
            ? "center"
            : one && !a.tabs && lgap > a.size * 6 && rgap < a.size * 0.6
              ? "right"
              : "";
      let body = "";
      p.lines.forEach((l, i) => {
        if (i && /[!-~]$/.test(p.lines[i - 1].text.trim()) && /^[!-~]/.test(l.text.trim()))
          body += `<w:r>${face(l.items[0])}<w:t xml:space="preserve"> </w:t></w:r>`;
        body += runs(l, stops, x0);
      });
      const left = one ? a.x : p.rest,
        first = one ? 0 : a.x - p.rest,
        end = one ? -(area.slack || 0) : Math.max(0, x1 - Math.max(...p.lines.map((l) => l.u)) - a.size * 0.4),
        shade = area.fills?.find((s) =>
          within(s.box, (a.x + a.u) / 2, a.base - a.size * 0.38),
        );
      if (shade) shade.used = true;
      xml +=
        "<w:p><w:pPr>" +
        (shade ? `<w:shd w:val="clear" w:color="auto" w:fill="${shade.color}"/>` : "") +
        (stops.length
          ? `<w:tabs>${[...new Set(stops.map(tw))]
              .filter((v) => v > 0)
              .sort((a, b) => a - b)
              .map((v) => `<w:tab w:val="left" w:pos="${v}"/>`)
              .join("")}</w:tabs>`
          : "") +
        '<w:autoSpaceDE w:val="0"/><w:autoSpaceDN w:val="0"/>' +
        `<w:spacing w:before="${area.center && !prev ? 0 : tw(gap)}" w:after="0" w:line="${tw(p.high)}" w:lineRule="${a.deep ? "atLeast" : "exact"}"/>` +
        (jc
          ? ""
          : `<w:ind w:left="${Math.max(0, tw(left - x0))}" w:right="${tw(end)}"` +
            (Math.abs(first) > 1
              ? first > 0
                ? ` w:firstLine="${tw(first)}"`
                : ` w:hanging="${tw(-first)}"`
              : "") +
            "/>") +
        (jc ? `<w:jc w:val="${jc}"/>` : "") +
        "</w:pPr>" +
        body +
        "</w:p>";
      y = Math.max(y, p.y) + p.high * p.lines.length;
      prev = p;
    }
    return { xml, y, last: prev };
  }
  const spacer = (h, inner = "") =>
    `<w:p><w:pPr><w:spacing w:before="0" w:after="0" w:line="${Math.max(20, tw(h))}" w:lineRule="exact"/><w:rPr><w:sz w:val="2"/></w:rPr>${inner}</w:pPr></w:p>`;

  function cellXml(c) {
    const [x0, y0, x1, y1] = c.box,
      pad = 1.5,
      stand = c.tall.length && c.tall.length * 2 > c.atoms.length;
    let lines, area, height;
    if (stand) {
      // 直排儲存格
      lines = turned(c.tall, x1);
      area = { x0: y0 + pad, x1: y1 - pad, top: 0 };
      height = x1 - x0;
    } else {
      marks(c.atoms, c.flats || []);
      const atoms = [
        ...c.atoms,
        ...c.tall.map((a) => ({ ...a, x: a.cx - a.size / 2, u: a.cx + a.size / 2, y: a.top + a.size * 0.88 })),
      ];
      lines = rows(atoms);
      area = { x0: x0 + pad, x1: x1 - pad, top: y0 };
      height = y1 - y0;
    }
    area.right = area.x1 - 2;
    // 估計會超出格子的單行文字縮小一點，免得多換一行
    for (const l of lines) {
      const w = [...l.text].reduce((n, c) => n + (CJK.test(c) ? 1 : 0.5), 0) * l.size,
        room = area.x1 - area.x0 - 0.5;
      if (l.tabs || w <= room || l.u - l.x > room + 2) continue;
      const f = Math.max(0.7, room / w);
      l.size *= f;
      l.items = l.items.map((a) => ({ ...a, size: a.size * f }));
    }
    let v = "top",
      xml = "";
    if (lines.length) {
      const from = area.top,
        t = Math.min(...lines.map((l) => l.base - l.size * 0.88)) - from,
        b = from + height - Math.max(...lines.map((l) => l.base + l.size * 0.12)),
        s = lines[0].size;
      if (Math.abs(t - b) < Math.max(5, s * 0.6)) v = "center";
      else if (b < s * 0.8 && t > s) v = "bottom";
      area.center = v !== "top";
      xml = flow(lines, [], area).xml;
    }
    return {
      v,
      stand,
      xml: xml || '<w:p><w:pPr><w:spacing w:before="0" w:after="0"/></w:pPr></w:p>',
    };
  }
  function tableXml(t, left, free) {
    const { xs, ys, grid } = t,
      side = (tag, e) =>
        e && !e.ghost
          ? `<w:${tag} w:val="single" w:sz="${Math.min(48, Math.max(4, Math.round((e.thick || 0.5) * 8)))}" w:space="0" w:color="${e.color || "auto"}"/>`
          : `<w:${tag} w:val="nil"/>`;
    let xml =
      "<w:tbl><w:tblPr>" +
      (free
        ? `<w:tblpPr w:horzAnchor="page" w:vertAnchor="page" w:tblpX="${tw(xs[0])}" w:tblpY="${tw(ys[0])}"/>`
        : "") +
      `<w:tblW w:w="${tw(xs.at(-1) - xs[0])}" w:type="dxa"/>` +
      (free ? "" : `<w:tblInd w:w="${tw(xs[0] - left)}" w:type="dxa"/>`) +
      '<w:tblLayout w:type="fixed"/><w:tblCellMar><w:top w:w="0" w:type="dxa"/><w:left w:w="30" w:type="dxa"/><w:bottom w:w="0" w:type="dxa"/><w:right w:w="30" w:type="dxa"/></w:tblCellMar></w:tblPr><w:tblGrid>' +
      xs.slice(1).map((x, i) => `<w:gridCol w:w="${tw(x) - tw(xs[i])}"/>`).join("") +
      "</w:tblGrid>";
    for (let r = 0; r < grid.length; r++) {
      let row = "",
        exact = t.exact;
      for (let c = 0; c < xs.length - 1; ) {
        const cell = grid[r][c],
          top = cell.r === r,
          o = top ? (cell.made = cellXml(cell)) : cell.made;
        if (top && o.stand && cell.h === 1) exact = true;
        row +=
          `<w:tc><w:tcPr><w:tcW w:w="${tw(cell.box[2]) - tw(cell.box[0])}" w:type="dxa"/>` +
          (cell.w > 1 ? `<w:gridSpan w:val="${cell.w}"/>` : "") +
          (cell.h > 1 ? (top ? '<w:vMerge w:val="restart"/>' : "<w:vMerge/>") : "") +
          "<w:tcBorders>" +
          side("top", cell.edge[0]) +
          side("left", cell.edge[1]) +
          side("bottom", cell.edge[2]) +
          side("right", cell.edge[3]) +
          (cell.slant ? side(cell.slant.down ? "tl2br" : "tr2bl", cell.slant) : "") +
          "</w:tcBorders>" +
          (cell.shade ? `<w:shd w:val="clear" w:color="auto" w:fill="${cell.shade}"/>` : "") +
          (o.stand ? '<w:textDirection w:val="tbRl"/>' : "") +
          `<w:vAlign w:val="${o.v}"/></w:tcPr>` +
          (top ? o.xml : '<w:p><w:pPr><w:spacing w:before="0" w:after="0" w:line="20" w:lineRule="exact"/></w:pPr></w:p>') +
          "</w:tc>";
        c = cell.c + cell.w;
      }
      xml += `<w:tr><w:trPr><w:cantSplit/><w:trHeight w:val="${tw(ys[r + 1]) - tw(ys[r])}" w:hRule="${exact ? "exact" : "atLeast"}"/></w:trPr>${row}</w:tr>`;
    }
    return xml + "</w:tbl>";
  }

  // 左右兩欄的版面：回傳中間空隙與上下範圍
  function gutter(page, blocks) {
    const all = [
        ...page.atoms.map((a) => [a.x, a.y - a.size, a.u, a.y]),
        ...blocks.map((t) => t.box),
      ],
      L = Math.min(...all.map((b) => b[0])),
      R = Math.max(...all.map((b) => b[2]));
    if (page.atoms.length < 10 || R - L < 250) return null;
    let best = null;
    for (let x = L + (R - L) * 0.38; x < L + (R - L) * 0.62; x += 2) {
      const cross = all.filter((b) => b[0] < x && b[2] > x).map((b) => [b[1], b[3]]),
        cuts = [[0, 0], ...cross.sort((a, b) => a[0] - b[0]), [page.H, page.H]];
      let end = 0;
      for (const c of cuts) {
        if (c[0] - end > 100 && (!best || c[0] - end > best.b - best.a + 6)) {
          const part = page.atoms.filter((a) => a.y > end && a.y <= c[0]),
            l = rows(part.filter((a) => a.u <= x).map((a) => ({ ...a }))),
            r = rows(part.filter((a) => a.x >= x).map((a) => ({ ...a })));
          if (l.length >= 5 && r.length >= 5) {
            const lr = Math.max(...l.map((o) => o.u)),
              rl = Math.min(...r.map((o) => o.x)),
              full = (s, w) => s.filter((o) => o.u - o.x > w * 0.7).length > s.length * 0.4;
            if (
              rl - lr > 8 &&
              full(l, lr - Math.min(...l.map((o) => o.x))) &&
              full(r, Math.max(...r.map((o) => o.u)) - rl)
            )
              best = { x: (lr + rl) / 2, lr, rl, a: end, b: c[0] };
          }
        }
        end = Math.max(end, c[1]);
      }
    }
    return best;
  }

  // ----- 掃描檔的表格線：找出又長又細的深色線 -----
  // 回傳 { flat, tall, tilt }，座標為圖片像素，tilt 為歪斜角度（弧度）
  function rulings(c) {
    const W = c.width,
      H = c.height,
      d = c.getContext("2d", { willReadFrequently: true }).getImageData(0, 0, W, H).data,
      v = new Uint8Array(W * H),
      sum = new Float64Array((W + 1) * (H + 1));
    for (let y = 0; y < H; y++) {
      let row = 0;
      for (let x = 0; x < W; x++) {
        const i = (y * W + x) * 4;
        row += v[y * W + x] = (d[i] * 3 + d[i + 1] * 6 + d[i + 2]) / 10;
        sum[(y + 1) * (W + 1) + x + 1] = sum[y * (W + 1) + x + 1] + row;
      }
    }
    const R = 14,
      dark = new Uint8Array(W * H);
    for (let y = 0; y < H; y++) {
      const y0 = Math.max(0, y - R),
        y1 = Math.min(H, y + R + 1);
      for (let x = 0; x < W; x++) {
        const x0 = Math.max(0, x - R),
          x1 = Math.min(W, x + R + 1),
          mean =
            (sum[y1 * (W + 1) + x1] - sum[y0 * (W + 1) + x1] - sum[y1 * (W + 1) + x0] + sum[y0 * (W + 1) + x0]) /
            ((y1 - y0) * (x1 - x0));
        if (v[y * W + x] < mean - 16) dark[y * W + x] = 1;
      }
    }
    const min = Math.max(40, Math.max(W, H) * 0.022),
      scan = (flat) => {
        const A = flat ? H : W,
          B = flat ? W : H,
          at = flat ? (a, b) => dark[a * W + b] : (a, b) => dark[b * W + a],
          parts = [];
        let open = [];
        for (let a = 0; a < A; a++) {
          const runs = [];
          let from = -1,
            gap = 0,
            on = 0;
          for (let b = 0; b <= B; b++) {
            if (b < B && at(a, b)) {
              if (from < 0) from = b;
              gap = 0;
              on++;
            } else if (from >= 0 && (++gap > 3 || b === B)) {
              const len = b - gap + 1 - from;
              // 線要夠實，一整排的字不算
              if (len >= min * 0.45 && on > len * 0.94) runs.push([from, b - gap + 1]);
              from = -1;
              gap = on = 0;
            }
          }
          for (const [b0, b1] of runs) {
            let q = null;
            for (const o of open)
              if (a - o.last <= 2 && b0 < o.b1 + 8 && b1 > o.b0 - 8) {
                if (!q) q = o;
                else if (o !== q) {
                  q.pts.push(...o.pts);
                  q.b0 = Math.min(q.b0, o.b0);
                  q.b1 = Math.max(q.b1, o.b1);
                  q.area += o.area;
                  o.dead = true;
                }
              }
            if (!q) {
              q = { b0, b1, area: 0, pts: [] };
              open.push(q);
              parts.push(q);
            }
            q.b0 = Math.min(q.b0, b0);
            q.b1 = Math.max(q.b1, b1);
            q.last = a;
            q.area += b1 - b0;
            q.pts.push([(b0 + b1) / 2, a, b1 - b0]);
          }
          open = open.filter((o) => !o.dead && a - o.last <= 2);
        }
        return parts
          .filter((q) => !q.dead && q.b1 - q.b0 >= min && q.area / (q.b1 - q.b0) < Math.max(7, Math.max(W, H) * 0.0045))
          .map((q) => {
            // 加權直線擬合
            let n = 0,
              mx = 0,
              my = 0;
            for (const [b, a, w] of q.pts) (n += w), (mx += b * w), (my += a * w);
            mx /= n;
            my /= n;
            let xx = 0,
              xy = 0;
            for (const [b, a, w] of q.pts) (xx += w * (b - mx) ** 2), (xy += w * (b - mx) * (a - my));
            return { a: q.b0, z: q.b1, at: my, slope: xx > (q.b1 - q.b0) * 4 ? xy / xx : 0, thick: q.area / (q.b1 - q.b0) };
          });
      },
      flat = scan(true),
      tall = scan(false),
      long = [...flat.map((q) => [q.slope, q.z - q.a]), ...tall.map((q) => [-q.slope, q.z - q.a])].filter(
        (q) => q[1] > Math.max(W, H) * 0.12,
      );
    long.sort((a, b) => a[0] - b[0]);
    let half = long.reduce((n, q) => n + q[1], 0) / 2,
      tilt = 0;
    for (const [m, w] of long)
      if ((half -= w) <= 0) {
        tilt = Math.atan(m);
        break;
      }
    return { flat, tall, tilt };
  }

  // ----- 主流程 -----
  async function make(source, o) {
    const say = o.say || (() => {}),
      until = o.until || ((p) => p),
      zip = new JSZip(),
      // 不寫入資料夾項目，部分雲端服務會因此打不開
      add = (name, data, o) => zip.file(name, data, { createFolders: false, ...o }),
      media = [],
      body = [];
    let doc = null,
      maker = false,
      total = 1,
      count = 0,
      scanned = 0,
      serial = 0;
    const lib = await import("./pdf.min.mjs");
    lib.GlobalWorkerOptions.workerSrc = "./pdf.worker.min.mjs";
    const isPdf = /\.pdf$/i.test(source.name) || source.type === "application/pdf";
    if (isPdf) {
      doc = await lib.getDocument({
        data: await source.arrayBuffer(),
        isEvalSupported: false,
        useSystemFonts: true,
        cMapUrl: new URL("cmaps/", document.baseURI).href,
        cMapPacked: true,
      }).promise;
      total = doc.numPages;
      const { info } = await doc.getMetadata().catch(() => ({}));
      maker = /libreoffice|openoffice|ndc/i.test((info?.Producer || "") + (info?.Creator || ""));
    }
    const canvas = (w, h) => {
        const c = document.createElement("canvas");
        c.width = Math.max(1, Math.round(w));
        c.height = Math.max(1, Math.round(h));
        return c;
      },
      photo = async (c, box, behind, jpeg) => {
        const blob = await new Promise((r) =>
            c.toBlob(r, jpeg ? "image/jpeg" : "image/png", 0.9),
          ),
          n = ++serial,
          name = "image" + n + (jpeg ? ".jpg" : ".png");
        c.width = 0;
        if (!blob) throw Error("size");
        add("word/media/" + name, blob, { compression: "STORE" });
        media.push(name);
        const [x, y, u, v] = box,
          size = `cx="${emu(u - x)}" cy="${emu(v - y)}"`;
        return (
          `<w:r><w:drawing><wp:anchor distT="0" distB="0" distL="0" distR="0" simplePos="0" relativeHeight="${n}" behindDoc="${behind ? 1 : 0}" locked="0" layoutInCell="1" allowOverlap="1"><wp:simplePos x="0" y="0"/>` +
          `<wp:positionH relativeFrom="page"><wp:posOffset>${emu(x)}</wp:posOffset></wp:positionH><wp:positionV relativeFrom="page"><wp:posOffset>${emu(y)}</wp:posOffset></wp:positionV>` +
          `<wp:extent ${size}/><wp:effectExtent l="0" t="0" r="0" b="0"/><wp:wrapNone/><wp:docPr id="${n}" name="圖片 ${n}"/><wp:cNvGraphicFramePr/>` +
          `<a:graphic><a:graphicData uri="http://schemas.openxmlformats.org/drawingml/2006/picture"><pic:pic><pic:nvPicPr><pic:cNvPr id="${n}" name="${name}"/><pic:cNvPicPr/></pic:nvPicPr><pic:blipFill><a:blip r:embed="rIm${n}"/><a:stretch><a:fillRect/></a:stretch></pic:blipFill><pic:spPr><a:xfrm><a:off x="0" y="0"/><a:ext ${size}/></a:xfrm><a:prstGeom prst="rect"><a:avLst/></a:prstGeom></pic:spPr></pic:pic></a:graphicData></a:graphic></wp:anchor></w:drawing></w:r>`
        );
      },
      holder = (inner, sect = "") =>
        `<w:p><w:pPr><w:spacing w:before="0" w:after="0" w:line="20" w:lineRule="exact"/>${sect}</w:pPr>${inner}</w:p>`;
    const sectXml = ({ W, H, m, next, cols, stand, frame }) =>
      `<w:sectPr><w:type w:val="${next ? "nextPage" : "continuous"}"/><w:pgSz w:w="${tw(W)}" w:h="${tw(H)}"${W > H ? ' w:orient="landscape"' : ""}/>` +
      `<w:pgMar w:top="${tw(m[1])}" w:right="${tw(m[2])}" w:bottom="${tw(m[3])}" w:left="${tw(m[0])}" w:header="0" w:footer="0" w:gutter="0"/>` +
      (frame
        ? '<w:pgBorders w:offsetFrom="page">' +
          [
            ["top", frame.box[1]],
            ["left", frame.box[0]],
            ["bottom", H - frame.box[3]],
            ["right", W - frame.box[2]],
          ]
            .map(
              ([k, v]) =>
                `<w:${k} w:val="single" w:sz="${Math.max(4, Math.round((frame.thick || 0.5) * 8))}" w:space="${Math.max(0, Math.min(31, Math.round(v)))}" w:color="${frame.color || "auto"}"/>`,
            )
            .join("") +
          "</w:pgBorders>"
        : "") +
      (cols
        ? `<w:cols w:num="2" w:equalWidth="0"><w:col w:w="${tw(cols[0])}" w:space="${tw(cols[1])}"/><w:col w:w="${tw(cols[2])}"/></w:cols>`
        : "") +
      (stand ? '<w:textDirection w:val="tbRl"/>' : "") +
      "</w:sectPr>";
    // 掃描頁：以辨識結果的位置排版
    const fromOcr = (r, k, page) => {
      const f = { east: "新細明體", west: "Times New Roman" },
        list = r.lines.filter((l) => l.text.trim()),
        size = (l) => {
          const long = l.upright ? l.box[3] - l.box[1] : l.box[2] - l.box[0],
            n = [...l.text].reduce((n, c) => n + (CJK.test(c) ? 1 : 0.52), 0),
            high = (l.upright ? l.box[2] - l.box[0] : l.box[3] - l.box[1]) * 0.8;
          return Math.max(5, Math.min(long / n, high * 1.25) * k * 0.97);
        },
        sizes = [];
      for (const l of list) l.size = size(l);
      // 相近的字級統一，避免每行大小不一
      for (const l of [...list].sort((a, b) => a.size - b.size)) {
        const g = sizes.at(-1);
        if (g && l.size < g[0].size * 1.14) g.push(l);
        else sizes.push([l]);
      }
      for (const g of sizes) {
        const m = Math.round(middle(g.map((l) => l.size)) * 2) / 2;
        g.forEach((l) => (l.size = m));
      }
      page.atoms = [];
      page.tall = [];
      for (const l of list) {
        const [x, y, u, v] = l.box.map((n) => n * k),
          a = { text: l.text.trim(), size: l.size, color: "000000", f };
        if (l.upright || (l.text.length > 1 && v - y > (u - x) * 1.4))
          page.tall.push({ ...a, cx: (x + u) / 2, top: y, end: v });
        else page.atoms.push({ ...a, x, u, y: (y + v) / 2 + l.size * 0.38 });
      }
      // 直排頁中只有一兩個字的行
      if (page.tall.length > page.atoms.length)
        page.atoms = page.atoms.filter((a) => {
          if (a.text.length > 2) return true;
          const cy = a.y - a.size * 0.38;
          page.tall.push({ ...a, cx: (a.x + a.u) / 2, top: cy - (a.size * a.text.length) / 2, end: cy + (a.size * a.text.length) / 2 });
          return false;
        });
    };

    try {
      for (let n = 1; n <= total; n++) {
        const label = "第 " + n + " / " + total + " 頁",
          last = n === total;
        say(label);
        await until(new Promise((r) => setTimeout(r)));
        let pg = null,
          page,
          turn = 0,
          flat = null;
        if (doc) pg = await until(doc.getPage(n));
        else {
          flat = await createImageBitmap(source);
          const k = Math.min(595 / flat.width, 842 / flat.height);
          page = { W: flat.width * k, H: flat.height * k, atoms: [], tall: [], hidden: [], shapes: [], pics: [] };
        }
        const draw = async (scale, bare, c0) => {
          if (!pg) {
            const c = canvas(page.W * scale, page.H * scale);
            c.getContext("2d").drawImage(flat, 0, 0, c.width, c.height);
            return c;
          }
          const vp = pg.getViewport({ scale, rotation: (pg.rotate + turn) % 360 }),
            c = c0 || canvas(vp.width, vp.height),
            g = c.getContext("2d");
          if (bare) g.fillText = g.strokeText = () => {};
          await until(pg.render({ canvasContext: g, viewport: vp }).promise);
          return c;
        };
        if (o.look === "image") {
          const vp = pg?.getViewport({ scale: 1 }),
            W = vp?.width || page.W,
            H = vp?.height || page.H,
            c = await draw(Math.min(200 / 72, 3600 / Math.max(W, H)), false),
            pic = await photo(c, [0, 0, W, H], false, true),
            sect = sectXml({ W, H, m: [0, 0, 0, 0], next: true });
          body.push(holder(pic, last ? "" : sect) + (last ? sect : ""));
          pg?.cleanup();
          continue;
        }
        if (pg) {
          page = await until(readPage(lib, pg));
          const sum = Object.values(page.ways).reduce((a, b) => a + b);
          turn = [90, 180, 270].find((k) => page.ways[k] > sum * 0.6) || 0;
          if (turn) page = await until(readPage(lib, pg, turn));
        }
        let { W, H } = page;
        const seen = page.atoms.map((a) => a.text).join("");
        // 整頁掃描圖加上看不見的文字層（可搜尋的 PDF）：當成掃描檔處理，否則字會疊在圖上
        const veiled = !seen.trim() && page.hidden.length > 0,
          sheet = (b) => (b[2] - b[0]) * (b[3] - b[1]) > W * H * 0.85,
          scan = veiled && page.pics.some(sheet);
        if (veiled) page.atoms = page.hidden;
        if (scan) page.pics = page.pics.filter((b) => !sheet(b));
        const words = page.atoms.map((a) => a.text).join("").trim();
        let ocr =
          o.how === "ocr" ||
          (o.how !== "text" && (scan || !words || words.includes("\ufffd") || /^\d{1,4}$/.test(words)));
        // 完全空白或只有向量圖的頁面不必辨識
        if (ocr && o.how !== "ocr" && !words && pg && !page.pics.length && !page.shapes.length) ocr = false;
        const big = (b) => (b[2] - b[0]) * (b[3] - b[1]) > W * H * 0.85;
        if (ocr) {
          const k = Math.min(3, 2500 / Math.max(W, H));
          let c = await draw(k, false),
            ruled = rulings(c);
          // 有表格線可以參考時，先把歪斜的頁面轉正
          if (Math.abs(ruled.tilt) > 0.0015 && Math.abs(ruled.tilt) < 0.12) {
            const t = canvas(c.width, c.height),
              g = t.getContext("2d");
            g.fillStyle = "#fff";
            g.fillRect(0, 0, t.width, t.height);
            g.translate(t.width / 2, t.height / 2);
            g.rotate(-ruled.tilt);
            g.drawImage(c, -t.width / 2, -t.height / 2);
            c.width = 0;
            c = t;
            ruled = rulings(c);
          }
          const r = await o.read(c, label);
          c.width = 0;
          scanned++;
          if (r.turn) {
            // 掃描時放反或放橫：頁面一起轉正
            const w = W * k,
              h = H * k;
            for (const l of r.lines) {
              const [x, y, u, v] = l.box;
              l.box =
                r.turn === 90
                  ? [h - v, x, h - y, u]
                  : r.turn === 270
                    ? [y, w - u, v, w - x]
                    : [w - u, h - v, w - x, h - y];
            }
            if (pg) page = await until(readPage(lib, pg, (turn = (turn + r.turn) % 360)));
            else if (r.turn !== 180) [page.W, page.H] = [H, W];
            ({ W, H } = page);
          }
          fromOcr(r, 1 / k, page);
          if (!r.turn) {
            page.shapes = page.shapes.filter((s) => s.kind === "fill" || s.kind === "free");
            const line = (kind) => (q) => ({
              kind,
              scan: true,
              thick: q.thick / k > 2 ? 1.5 : 0.5,
              color: "000000",
              box: (kind === "flat" ? [q.a, q.at, q.z, q.at] : [q.at, q.a, q.at, q.z]).map((n) => n / k),
            });
            page.shapes.push(...ruled.flat.map(line("flat")), ...ruled.tall.map(line("tall")));
            // 辨識時連成一行、但中間有直線隔開的文字，依字數比例切開
            const cuts = page.shapes.filter((s) => s.scan && s.kind === "tall"),
              wide = (t) => [...t].reduce((n, c) => n + (CJK.test(c) ? 1 : 0.52), 0);
            page.atoms = page.atoms.flatMap((a) => {
              const mid = a.y - a.size * 0.38,
                xs = cuts
                  .filter((s) => s.box[1] < mid && s.box[3] > mid && s.box[0] > a.x + a.size * 0.6 && s.box[0] < a.u - a.size * 0.6)
                  .map((s) => s.box[0])
                  .sort((x, y) => x - y);
              if (!xs.length) return [a];
              const out = [],
                one = (a.u - a.x) / wide(a.text);
              let x = a.x,
                part = { ...a, text: "" };
              for (const c of a.text) {
                const w = one * wide(c);
                while (xs.length && x + w / 2 > xs[0]) {
                  if (part.text.trim()) out.push({ ...part, u: Math.min(x, xs[0] - 1) });
                  part = { ...a, text: "", x: xs.shift() + 1 };
                }
                part.text += c;
                x += w;
              }
              if (part.text.trim()) out.push(part);
              return out;
            });
          }
          page.odd = [];
          page.pics = page.pics.filter((b) => !big(b));
        } else {
          page.maker = maker;
          columns(page, page.shapes.filter((s) => s.kind === "flat"));
        }
        // 整頁底色：放一張純色圖在文字後方
        const paper = ocr ? null : page.shapes.findLast((s) => s.kind === "fill" && big(s.box));
        page.shapes = page.shapes.filter((s) => !(s.kind === "fill" && (s.color === "ffffff" || big(s.box))));
        const grids = tables(page);
        count += grids.length;
        for (const t of grids)
          for (const c of t.cells)
            c.flats = page.flats.filter((r) => within(c.box, (r.a + r.z) / 2, r.at, -1));
        marks(page.atoms, page.flats);
        // 掃描檔裡沒用到的線多半是筆畫或雜點
        page.shapes = page.shapes.filter((s) => !s.scan || s.used);

        // 圖形與圖片
        const pictures = [];
        {
          const parts = [
            ...page.shapes
              .filter((s) => {
                if (s.used || s.ghost) return false;
                // 有文字的色塊改成段落底色
                if (s.kind === "fill" && page.atoms.some((a) => within(s.box, (a.x + a.u) / 2, a.y - a.size * 0.38)))
                  return false;
                return !(ocr && big(s.box));
              })
              .map((s) => ({ box: s.box, line: 1 })),
            ...page.odd.map((a) => ({ box: a.box, line: 1 })),
            ...page.pics.map((b) => ({ box: b, line: 0 })),
          ].filter((p) => p.box[2] > p.box[0] - 0.1 && p.box[3] > p.box[1] - 0.1);
          for (const p of parts) {
            let b = [...p.box],
              line = p.line;
            for (let i = 0; i < pictures.length; ) {
              const q = pictures[i],
                g = line && q.line ? 5 : 1;
              if (b[0] < q.box[2] + g && b[2] > q.box[0] - g && b[1] < q.box[3] + g && b[3] > q.box[1] - g) {
                b = [Math.min(b[0], q.box[0]), Math.min(b[1], q.box[1]), Math.max(b[2], q.box[2]), Math.max(b[3], q.box[3])];
                line = Math.max(line, q.line);
                pictures.splice(i, 1);
                i = 0;
              } else i++;
            }
            pictures.push({ box: b, line });
          }
        }
        let shots = "";
        if (paper && paper.color !== "ffffff") {
          const c = canvas(16, 16),
            g = c.getContext("2d");
          g.fillStyle = "#" + paper.color;
          g.fillRect(0, 0, 16, 16);
          shots += await photo(c, paper.box, true, false);
        }
        if (pictures.length) {
          const k = Math.min(3, 3600 / Math.max(W, H));
          let bare = null,
            full = null;
          for (const p of pictures.slice(0, 300)) {
            const pad = p.line ? 1.5 : 0,
              b = [
                Math.max(0, p.box[0] - pad),
                Math.max(0, p.box[1] - pad),
                Math.min(W, p.box[2] + pad),
                Math.min(H, p.box[3] + pad),
              ];
            if (b[2] - b[0] < 1.5 || b[3] - b[1] < 1.5) continue;
            const spots = [
                page.atoms,
                page.tall,
                ...grids.flatMap((t) => t.cells.flatMap((c) => [c.atoms, c.tall])),
              ],
              hit = (a) => within(b, a.cx ?? (a.x + a.u) / 2, a.top !== undefined ? (a.top + a.end) / 2 : a.y - a.size * 0.38),
              inside = spots.flatMap((l) => l.filter(hit)),
              labels =
                p.line &&
                !ocr &&
                inside.length &&
                inside.every((a) => a.text.length <= 14 && !a.frac && !a.blank) &&
                inside.reduce((n, a) => n + a.text.length, 0) <= 80 &&
                !big(b);
            // 圖中的短標示跟著圖片走，長文字仍保留可編輯
            if (labels) for (const l of spots) l.splice(0, l.length, ...l.filter((a) => !hit(a)));
            const src = labels || p.line === 0 && !inside.length ? (full ??= await draw(k, false)) : (bare ??= await draw(k, true)),
              x = Math.floor(b[0] * k),
              y = Math.floor(b[1] * k),
              w = Math.max(1, Math.min(src.width - x, Math.ceil((b[2] - b[0]) * k))),
              h = Math.max(1, Math.min(src.height - y, Math.ceil((b[3] - b[1]) * k))),
              c = canvas(w, h),
              g = c.getContext("2d");
            g.drawImage(src, x, y, w, h, 0, 0, w, h);
            const d = g.getImageData(0, 0, w, h).data;
            let blank = true;
            for (let i = 0; i < d.length && blank; i += 4)
              if (d[i] < 246 || d[i + 1] < 246 || d[i + 2] < 246) blank = false;
            if (blank) continue;
            shots += await photo(
              c,
              [x / k, y / k, (x + w) / k, (y + h) / k],
              inside.length > 0 && !labels,
              !p.line && w * h > 40000,
            );
          }
          if (bare) bare.width = 0;
          if (full) full.width = 0;
        }

        const fills = page.shapes.filter((s) => s.kind === "fill" && !s.used),
          stand = page.tall.length && !page.atoms.length && !grids.length && !shots;
        if (page.tall.length && !stand) {
          // 直排與橫排混用：每一塊直排文字放進一個無框線的直排格子
          const cols = turned(page.tall, 0).sort((a, b) => b.cx - a.cx),
            sets = [];
          for (const l of cols) {
            const q = sets.find(
              (q) => q.x0 - l.cx < l.size * 3.2 && l.x < q.y1 && l.u > q.y0,
            );
            if (q) {
              q.x0 = Math.min(q.x0, l.cx - l.size * 0.6);
              q.y0 = Math.min(q.y0, l.x);
              q.y1 = Math.max(q.y1, l.u);
              q.list.push(...l.items);
              q.size = Math.max(q.size, l.size);
            } else
              sets.push({ x0: l.cx - l.size * 0.6, x1: l.cx + l.size * 0.6, y0: l.x, y1: l.u, list: [...l.items], size: l.size });
          }
          for (const q of sets) {
            const box = [q.x0 - 2, q.y0 - 2, q.x1 + 2, Math.min(H, q.y1 + q.size * 0.7)],
              cell = { r: 0, c: 0, w: 1, h: 1, box, edge: [], atoms: [], tall: q.list };
            grids.push({ box, xs: [box[0], box[2]], ys: [box[1], box[3]], grid: [[cell]], cells: [cell], exact: true });
          }
          page.tall = [];
        }
        // 頁面邊界
        const lines = stand ? turned(page.tall, W) : null,
          edge = stand
            ? [
                Math.min(...page.tall.map((a) => a.cx - a.size * 0.7)),
                Math.min(...page.tall.map((a) => a.top)),
                Math.max(...page.tall.map((a) => a.cx + a.size * 0.7)),
                Math.max(...page.tall.map((a) => a.end)),
              ]
            : [
                Math.min(W * 0.4, ...page.atoms.map((a) => a.x), ...grids.map((t) => t.box[0])),
                Math.min(H * 0.6, ...page.atoms.map((a) => a.y - a.size * 1.05), ...grids.map((t) => t.box[1] - 2)),
                Math.max(W * 0.6, ...page.atoms.map((a) => a.u), ...grids.map((t) => t.box[2])),
                Math.max(H * 0.4, ...page.atoms.map((a) => a.y + a.size * 0.3), ...grids.map((t) => t.box[3])),
              ],
          m = [
            Math.max(0, edge[0]),
            Math.max(0, edge[1] - 2),
            // 右邊與下方多留一點，字型寬度略有差異時不會提早換行或換頁
            Math.max(0, W - edge[2] - (stand ? 0 : 3)),
            Math.max(0, Math.min(H - edge[3] - 14, 60)),
          ];
        if (stand) {
          m[3] = Math.max(0, H - edge[3] - page.tall[0].size * 0.5);
          m[0] = Math.max(0, m[0] - 40);
        }
        const base = { W, H, m, frame: page.frame };
        let xml = shots ? holder(shots) : "",
          top = m[1] + (shots ? 1 : 0);
        const block = (t, i, list) => {
          const free = list.some(
            (q, j) => j < i && q.box[3] > t.box[1] + 3 && q.box[1] < t.box[3] - 3,
          );
          return { y: t.box[1], end: t.box[3], free, table: t };
        };
        const part = (x0, x1, a, b, from) => {
          const own = grids
              .filter((t) => {
                const cx = (t.box[0] + t.box[2]) / 2,
                  cy = (t.box[1] + t.box[3]) / 2;
                return cx >= x0 - 3 && cx <= x1 + 3 && cy >= a && cy < b;
              })
              .sort((p, q) => p.box[1] - q.box[1] || p.box[0] - q.box[0])
              .map(block)
              .map((k) => ({ ...k, xml: tableXml(k.table, x0, k.free) })),
            atoms = page.atoms.filter((t) => {
              const cx = (t.x + t.u) / 2;
              return cx >= x0 - 3 && cx <= x1 + 3 && t.y >= a && t.y < b;
            }),
            ls = rows(atoms);
          return flow(ls, own, {
            x0,
            x1,
            top: from,
            right: Math.max(...ls.map((l) => l.u), 0),
            slack: x1 >= W - m[2] - 1 ? Math.min(m[2], 30) : 0,
            fills,
          });
        };
        const left = m[0],
          right = W - m[2];
        let sect;
        if (stand) {
          // 整頁直排：Word 頁面也設為直排
          const side = m[2];
          lines.forEach((l) => (l.base -= side));
          const f = flow(lines, [], {
            x0: m[1],
            x1: H - m[3],
            top: 0,
            right: Math.max(...lines.map((l) => l.u)),
          });
          xml += f.xml;
          sect = sectXml({ ...base, next: true, stand: true });
        } else {
          const g = gutter(page, grids);
          if (g) {
            const a = part(left, right, -1, g.a + 0.01, top);
            if (g.a) {
              xml += a.xml + holder("", sectXml({ ...base, next: true }));
              top = a.y + 1;
            } else xml += "";
            const from = top,
              l = part(left, g.lr + 3, g.a + 0.01, g.b, from),
              r = part(g.rl, right, g.a + 0.01, g.b, from),
              cols = [g.lr + 3 - left, g.rl - g.lr - 3, right - g.rl];
            xml +=
              l.xml +
              '<w:p><w:pPr><w:spacing w:before="0" w:after="0" w:line="20" w:lineRule="exact"/></w:pPr><w:r><w:br w:type="column"/></w:r></w:p>' +
              r.xml;
            const two = sectXml({ ...base, next: !g.a, cols });
            if (g.b < H) {
              xml += holder("", two);
              xml += part(left, right, g.b, H + 99, Math.max(l.y, r.y) + 1).xml;
              sect = sectXml(base);
            } else sect = two;
          } else {
            xml += part(left, right, -1e9, 1e9, top).xml;
            sect = sectXml({ ...base, next: true });
          }
        }
        body.push(xml + (last ? (/<\/w:tbl>$/.test(xml) || !xml ? holder("") : "") + sect : holder("", sect)));
        pg?.cleanup();
        flat?.close();
      }
    } finally {
      await doc?.destroy();
    }
    const X = '<?xml version="1.0" encoding="UTF-8" standalone="yes"?>',
      O = "http://schemas.openxmlformats.org/",
      R = O + "officeDocument/2006/relationships",
      T = "application/vnd.openxmlformats-officedocument.wordprocessingml.";
    add(
      "[Content_Types].xml",
      `${X}<Types xmlns="${O}package/2006/content-types"><Default Extension="rels" ContentType="application/vnd.openxmlformats-package.relationships+xml"/><Default Extension="png" ContentType="image/png"/><Default Extension="jpg" ContentType="image/jpeg"/><Override PartName="/word/document.xml" ContentType="${T}document.main+xml"/><Override PartName="/word/styles.xml" ContentType="${T}styles+xml"/><Override PartName="/word/settings.xml" ContentType="${T}settings+xml"/></Types>`,
    );
    add(
      "_rels/.rels",
      `${X}<Relationships xmlns="${O}package/2006/relationships"><Relationship Id="rId1" Type="${R}/officeDocument" Target="word/document.xml"/></Relationships>`,
    );
    add(
      "word/_rels/document.xml.rels",
      `${X}<Relationships xmlns="${O}package/2006/relationships"><Relationship Id="rId1" Type="${R}/styles" Target="styles.xml"/><Relationship Id="rId2" Type="${R}/settings" Target="settings.xml"/>` +
        media.map((n, i) => `<Relationship Id="rIm${i + 1}" Type="${R}/image" Target="media/${n}"/>`).join("") +
        "</Relationships>",
    );
    add(
      "word/styles.xml",
      `${X}<w:styles xmlns:w="${O}wordprocessingml/2006/main"><w:docDefaults><w:rPrDefault><w:rPr><w:rFonts w:ascii="Times New Roman" w:hAnsi="Times New Roman" w:eastAsia="新細明體" w:cs="Times New Roman"/><w:sz w:val="24"/><w:szCs w:val="24"/><w:lang w:val="en-US" w:eastAsia="zh-TW"/></w:rPr></w:rPrDefault><w:pPrDefault/></w:docDefaults><w:style w:type="paragraph" w:default="1" w:styleId="a"><w:name w:val="Normal"/></w:style><w:style w:type="table" w:default="1" w:styleId="a1"><w:name w:val="Normal Table"/><w:tblPr><w:tblInd w:w="0" w:type="dxa"/><w:tblCellMar><w:top w:w="0" w:type="dxa"/><w:left w:w="0" w:type="dxa"/><w:bottom w:w="0" w:type="dxa"/><w:right w:w="0" w:type="dxa"/></w:tblCellMar></w:tblPr></w:style></w:styles>`,
    );
    add(
      "word/settings.xml",
      `${X}<w:settings xmlns:w="${O}wordprocessingml/2006/main"><w:compat><w:compatSetting w:name="compatibilityMode" w:uri="http://schemas.microsoft.com/office/word" w:val="15"/></w:compat></w:settings>`,
    );
    add(
      "word/document.xml",
      `${X}<w:document xmlns:w="${O}wordprocessingml/2006/main" xmlns:r="${R}" xmlns:m="${O}officeDocument/2006/math" xmlns:wp="${O}drawingml/2006/wordprocessingDrawing" xmlns:a="${O}drawingml/2006/main" xmlns:pic="${O}drawingml/2006/picture"><w:body>${body.join("")}</w:body></w:document>`,
    );
    return {
      blob: await zip.generateAsync({
        type: "blob",
        compression: "DEFLATE",
        mimeType: T + "document",
      }),
      pages: total,
      tables: count,
      ocr: scanned,
    };
  }
  window.PdfWord = { make, read: readPage };
})();
