// 密碼處理：在背景執行 qpdf，檔案與密碼都只留在這台裝置
self.exports = {};
importScripts("qpdf.js");
const make = self.exports.Module || self.Module;
self.onmessage = async ({ data: { id, bytes, args } }) => {
  let text = "";
  try {
    const q = await make({
      locateFile: (f) => new URL(f, self.location.href).href,
      noInitialRun: true,
      // 訊息逐字元送出
      stdout: (c) => (text += c === null ? "" : String.fromCharCode(c)),
      stderr: (c) => (text += c === null ? "" : String.fromCharCode(c)),
    });
    q.FS.writeFile("/in.pdf", bytes);
    let code = 0;
    const run = (list) => {
      try {
        return q.callMain(list) || 0;
      } catch (e) {
        if (typeof e?.status === "number") return e.status;
        throw e;
      }
    };
    code = run(args);
    let out = null;
    try {
      out = q.FS.readFile("/out.pdf");
    } catch {}
    postMessage({ id, code, out, log: text }, out ? [out.buffer] : []);
  } catch (e) {
    postMessage({ id, code: 99, out: null, log: String(e?.message || e) + "\n" + text });
  }
};
