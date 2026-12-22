package tw.fuxing.mathtoolbox;

import android.app.Activity;
import android.content.Intent;
import android.net.Uri;
import android.os.Bundle;
import android.util.Base64;
import android.view.View;
import android.webkit.JavascriptInterface;
import android.webkit.ValueCallback;
import android.webkit.WebChromeClient;
import android.webkit.WebResourceRequest;
import android.webkit.WebSettings;
import android.webkit.WebView;
import android.webkit.WebViewClient;
import android.widget.Toast;
import java.io.ByteArrayOutputStream;
import java.io.InputStream;
import java.io.OutputStream;
import org.json.JSONObject;

/** 數學教具箱 Android 版：以 WebView 顯示內建的離線網頁，並提供存檔、開檔與「用數學教具箱開啟 .mtb」。 */
public class MainActivity extends Activity {
  private static final int REQ_OPEN = 1, REQ_SAVE = 2;
  private WebView web;
  private ValueCallback<Uri[]> fileCb;
  private byte[] pendingData;
  private boolean pageReady = false;
  private Uri pendingOpen;

  @Override protected void onCreate(Bundle b) {
    super.onCreate(b);
    web = new WebView(this);
    setContentView(web);
    WebSettings s = web.getSettings();
    s.setJavaScriptEnabled(true);
    s.setDomStorageEnabled(true);
    s.setAllowFileAccess(true);
    s.setBuiltInZoomControls(false);
    s.setSupportZoom(false);
    s.setTextZoom(100);
    s.setMediaPlaybackRequiresUserGesture(false);
    web.addJavascriptInterface(new Bridge(), "AndroidBridge");
    web.setWebViewClient(new WebViewClient() {
      @Override public boolean shouldOverrideUrlLoading(WebView v, WebResourceRequest r) {
        Uri u = r.getUrl();
        if ("file".equals(u.getScheme())) return false;
        try { startActivity(new Intent(Intent.ACTION_VIEW, u)); } catch (Exception e) { }
        return true;
      }
      @Override public void onPageFinished(WebView v, String url) {
        pageReady = true;
        if (pendingOpen != null) { Uri u = pendingOpen; pendingOpen = null; openUri(u); }
      }
    });
    web.setWebChromeClient(new WebChromeClient() {
      @Override public boolean onShowFileChooser(WebView v, ValueCallback<Uri[]> cb, FileChooserParams p) {
        if (fileCb != null) fileCb.onReceiveValue(null);
        fileCb = cb;
        Intent i = new Intent(Intent.ACTION_OPEN_DOCUMENT);
        i.addCategory(Intent.CATEGORY_OPENABLE);
        i.setType("*/*");
        try { startActivityForResult(i, REQ_OPEN); } catch (Exception e) { fileCb = null; return false; }
        return true;
      }
    });
    if (b != null) web.restoreState(b); else web.loadUrl("file:///android_asset/index.html");
    handleIntent(getIntent());
  }

  @Override protected void onNewIntent(Intent i) { super.onNewIntent(i); handleIntent(i); }
  @Override protected void onSaveInstanceState(Bundle o) { super.onSaveInstanceState(o); web.saveState(o); }
  @Override public void onBackPressed() { if (web.canGoBack()) web.goBack(); else super.onBackPressed(); }

  private void handleIntent(Intent i) {
    if (i == null || !Intent.ACTION_VIEW.equals(i.getAction()) || i.getData() == null) return;
    if (pageReady) openUri(i.getData()); else pendingOpen = i.getData();
  }

  private void openUri(Uri u) {
    try (InputStream in = getContentResolver().openInputStream(u)) {
      ByteArrayOutputStream bo = new ByteArrayOutputStream(); byte[] buf = new byte[65536]; int n; long tot = 0;
      while ((n = in.read(buf)) > 0) { bo.write(buf, 0, n); tot += n; if (tot > 20L * 1024 * 1024) throw new Exception("too large"); }
      String text = bo.toString("UTF-8"), name = u.getLastPathSegment() == null ? "" : u.getLastPathSegment();
      web.evaluateJavascript("window.MTB_openText&&window.MTB_openText(" + JSONObject.quote(text) + "," + JSONObject.quote(name) + ")", null);
    } catch (Exception e) { Toast.makeText(this, "無法開啟這個檔案", Toast.LENGTH_LONG).show(); }
  }

  @Override protected void onActivityResult(int req, int res, Intent data) {
    super.onActivityResult(req, res, data);
    if (req == REQ_OPEN) {
      if (fileCb != null) { fileCb.onReceiveValue(res == RESULT_OK && data != null && data.getData() != null ? new Uri[]{data.getData()} : null); fileCb = null; }
    } else if (req == REQ_SAVE) {
      if (res == RESULT_OK && data != null && data.getData() != null && pendingData != null) {
        try (OutputStream out = getContentResolver().openOutputStream(data.getData(), "wt")) { out.write(pendingData); Toast.makeText(this, "已存檔", Toast.LENGTH_SHORT).show(); }
        catch (Exception e) { Toast.makeText(this, "存檔失敗", Toast.LENGTH_LONG).show(); }
      }
      pendingData = null;
    }
  }

  private class Bridge {
    @JavascriptInterface public void saveFile(final String name, final String mime, final String b64) {
      runOnUiThread(() -> {
        try {
          pendingData = Base64.decode(b64, Base64.DEFAULT);
          Intent i = new Intent(Intent.ACTION_CREATE_DOCUMENT);
          i.addCategory(Intent.CATEGORY_OPENABLE);
          i.setType(mime == null || mime.isEmpty() ? "application/octet-stream" : mime);
          i.putExtra(Intent.EXTRA_TITLE, name);
          startActivityForResult(i, REQ_SAVE);
        } catch (Exception e) { Toast.makeText(MainActivity.this, "存檔失敗", Toast.LENGTH_LONG).show(); }
      });
    }
    @JavascriptInterface public void setFullscreen(final boolean on) {
      runOnUiThread(() -> web.setSystemUiVisibility(on ? (View.SYSTEM_UI_FLAG_FULLSCREEN | View.SYSTEM_UI_FLAG_HIDE_NAVIGATION | View.SYSTEM_UI_FLAG_IMMERSIVE_STICKY) : 0));
    }
  }
}
