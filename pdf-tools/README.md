# 育宏文件小幫手

純靜態網站，PDF、圖片及 Word 內容在瀏覽器中處理。網站需透過 HTTPS 或本機 HTTP 開啟以載入模組與 OCR 引擎。

在這個目錄執行 `python -m http.server 8000 --bind 127.0.0.1`，開啟 http://127.0.0.1:8000/ 。

- PDF 壓縮會重新編碼支援的圖片，請保留原件，避免處理已簽署文件。
- OCR 支援繁體中文與英文。下載前請核對錯字及公式。
- PDF 或圖片轉 DOCX 會輸出段落文字，無法還原圖表版面。
- DOCX 轉 PNG 可逐張下載或匯出 ZIP。瀏覽器字型和自動分頁可能與 Word 不同。

## 相依套件

pdf-lib 1.17.1、PDF.js 4.10.38、Tesseract.js 6.0.1、tesseract.js-core 6.0.0、chi_tra 與 eng 4.0.0_best_int、JSZip 3.10.1、docx-preview 0.3.6、html2canvas 1.4.1。請保留各套件的授權聲明。
