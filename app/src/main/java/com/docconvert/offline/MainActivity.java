package com.docconvert.offline;

import android.app.Activity;
import android.content.ClipData;
import android.content.ContentResolver;
import android.content.ContentValues;
import android.content.Context;
import android.content.Intent;
import android.database.Cursor;
import android.graphics.Color;
import android.net.Uri;
import android.os.Bundle;
import android.os.Environment;
import android.os.Handler;
import android.os.Looper;
import android.os.Parcelable;
import android.print.PrintAttributes;
import android.print.PrintManager;
import android.provider.MediaStore;
import android.provider.OpenableColumns;
import android.util.Base64;
import android.util.Log;
import android.webkit.JavascriptInterface;
import android.webkit.ValueCallback;
import android.webkit.WebChromeClient;
import android.webkit.WebResourceRequest;
import android.webkit.WebResourceResponse;
import android.webkit.WebSettings;
import android.webkit.WebView;
import android.webkit.WebViewClient;
import android.widget.Toast;

import androidx.annotation.NonNull;
import androidx.core.content.FileProvider;
import androidx.webkit.WebViewAssetLoader;

import org.json.JSONArray;
import org.json.JSONObject;

import java.io.File;
import java.io.FileInputStream;
import java.io.FileOutputStream;
import java.io.IOException;
import java.io.InputStream;
import java.io.OutputStream;
import java.util.ArrayList;
import java.util.HashMap;
import java.util.List;
import java.util.Locale;
import java.util.Map;

/**
 * DocConvert for Android.
 *
 * The whole converter is the same HTML/JS app as the web edition, bundled in
 * assets/app and shown in a WebView. Everything runs on the phone - the app has
 * no INTERNET permission at all.
 *
 * Native helpers exposed to the page as window.AndroidBridge:
 *   - saveBegin / saveChunk / saveEnd : write a converted file to Downloads/DocConvert
 *   - openLast                         : open the file that was just saved
 *   - printHtml                        : Android print screen -> "Save as PDF"
 * plus: file picker (with camera option) and "Share to DocConvert" support.
 */
public class MainActivity extends Activity {

    private static final String TAG = "DocConvert";
    private static final String HOST = "appassets.androidplatform.net";
    private static final String START_URL = "https://" + HOST + "/assets/app/index.html";
    private static final int REQ_PICK = 1001;

    private WebView web;
    private WebView printView; // kept referenced until Android finishes printing
    private ValueCallback<Uri[]> pendingChooser;
    private Uri cameraUri;
    private boolean pageReady = false;
    private final List<Uri> pendingShared = new ArrayList<>();
    private final Handler ui = new Handler(Looper.getMainLooper());

    private static final Map<String, String> MIME = new HashMap<>();
    static {
        MIME.put("html", "text/html");
        MIME.put("htm", "text/html");
        MIME.put("js", "text/javascript");
        MIME.put("mjs", "text/javascript");
        MIME.put("css", "text/css");
        MIME.put("json", "application/json");
        MIME.put("wasm", "application/wasm");
        MIME.put("gz", "application/octet-stream");
        MIME.put("bcmap", "application/octet-stream");
        MIME.put("pfb", "application/octet-stream");
        MIME.put("ttf", "font/ttf");
        MIME.put("icc", "application/vnd.iccprofile");
        MIME.put("png", "image/png");
        MIME.put("jpg", "image/jpeg");
        MIME.put("svg", "image/svg+xml");
        MIME.put("txt", "text/plain");
        MIME.put("md", "text/plain");
        MIME.put("pdf", "application/pdf");
        MIME.put("docx", "application/vnd.openxmlformats-officedocument.wordprocessingml.document");
        MIME.put("xlsx", "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet");
        MIME.put("xls", "application/vnd.ms-excel");
        MIME.put("csv", "text/csv");
        MIME.put("zip", "application/zip");
    }

    static String mimeFor(String name) {
        int dot = name.lastIndexOf('.');
        if (dot < 0) return "application/octet-stream";
        String m = MIME.get(name.substring(dot + 1).toLowerCase(Locale.ROOT));
        return m != null ? m : "application/octet-stream";
    }

    // ------------------------------------------------------------ setup ---
    @Override
    protected void onCreate(Bundle savedInstanceState) {
        super.onCreate(savedInstanceState);
        getWindow().setStatusBarColor(Color.parseColor("#1F4E79"));

        web = new WebView(this);
        setContentView(web);

        WebSettings s = web.getSettings();
        s.setJavaScriptEnabled(true);
        s.setDomStorageEnabled(true);          // localStorage + IndexedDB (OCR data cache)
        s.setAllowFileAccess(false);
        s.setAllowContentAccess(true);         // read files the user picks
        s.setLoadWithOverviewMode(true);
        s.setUseWideViewPort(true);
        s.setSupportZoom(false);
        s.setMediaPlaybackRequiresUserGesture(true);

        final WebViewAssetLoader loader = new WebViewAssetLoader.Builder()
                .setDomain(HOST)
                .addPathHandler("/assets/", new AssetHandler(this))
                .addPathHandler("/shared/", new SharedHandler(this))
                .build();

        web.setWebViewClient(new WebViewClient() {
            @Override
            public WebResourceResponse shouldInterceptRequest(WebView view, WebResourceRequest request) {
                return loader.shouldInterceptRequest(request.getUrl());
            }

            @Override
            public boolean shouldOverrideUrlLoading(WebView view, WebResourceRequest request) {
                // stay inside the app; no external navigation
                return !HOST.equals(request.getUrl().getHost());
            }

            @Override
            public void onPageFinished(WebView view, String url) {
                pageReady = true;
                deliverShared();
            }
        });

        web.setWebChromeClient(new WebChromeClient() {
            @Override
            public boolean onShowFileChooser(WebView view, ValueCallback<Uri[]> callback,
                                             FileChooserParams params) {
                return openChooser(callback, params);
            }
        });

        web.addJavascriptInterface(new Bridge(), "AndroidBridge");
        web.loadUrl(START_URL);
        handleIncoming(getIntent());
    }

    @Override
    protected void onNewIntent(Intent intent) {
        super.onNewIntent(intent);
        setIntent(intent);
        handleIncoming(intent);
    }

    @Override
    public void onBackPressed() {
        if (web != null && web.canGoBack()) web.goBack();
        else super.onBackPressed();
    }

    @Override
    protected void onDestroy() {
        if (web != null) {
            web.removeJavascriptInterface("AndroidBridge");
            web.destroy();
        }
        super.onDestroy();
    }

    // ----------------------------------------------- serve bundled files ---
    /** Serves assets with the right MIME types (needed for .mjs modules and .wasm). */
    static class AssetHandler implements WebViewAssetLoader.PathHandler {
        private final Context ctx;

        AssetHandler(Context ctx) { this.ctx = ctx.getApplicationContext(); }

        @Override
        public WebResourceResponse handle(@NonNull String path) {
            if (path.contains("..")) return null;
            try {
                InputStream in;
                try {
                    in = ctx.getAssets().open(path);
                } catch (IOException notFound) {
                    // Android's packager unzips "*.gz" assets and drops the extension
                    // (eng.traineddata.gz -> eng.traineddata). Tesseract accepts either form.
                    if (!path.endsWith(".gz")) throw notFound;
                    in = ctx.getAssets().open(path.substring(0, path.length() - 3));
                }
                String mime = mimeFor(path);
                String enc = mime.startsWith("text/") || mime.equals("application/json") ? "utf-8" : null;
                WebResourceResponse r = new WebResourceResponse(mime, enc, in);
                Map<String, String> h = new HashMap<>();
                h.put("Cache-Control", "no-cache");
                h.put("Access-Control-Allow-Origin", "*");
                r.setResponseHeaders(h);
                return r;
            } catch (IOException e) {
                return null; // -> 404
            }
        }
    }

    /** Files shared into the app are copied to cache/shared and served from /shared/<n>. */
    static class SharedHandler implements WebViewAssetLoader.PathHandler {
        private final Context ctx;

        SharedHandler(Context ctx) { this.ctx = ctx.getApplicationContext(); }

        @Override
        public WebResourceResponse handle(@NonNull String path) {
            if (path.contains("/") || path.contains("..")) return null;
            File f = new File(new File(ctx.getCacheDir(), "shared"), path);
            if (!f.isFile()) return null;
            try {
                return new WebResourceResponse("application/octet-stream", null, new FileInputStream(f));
            } catch (IOException e) {
                return null;
            }
        }
    }

    // ------------------------------------------------------ file picker ---
    private boolean openChooser(ValueCallback<Uri[]> callback, WebChromeClient.FileChooserParams params) {
        if (pendingChooser != null) pendingChooser.onReceiveValue(null);
        pendingChooser = callback;
        cameraUri = null;

        Intent pick = new Intent(Intent.ACTION_GET_CONTENT);
        pick.addCategory(Intent.CATEGORY_OPENABLE);
        pick.setType("*/*");
        List<String> mimes = new ArrayList<>();
        boolean wantsImages = false;
        for (String a : params.getAcceptTypes()) {
            for (String part : a.split(",")) {
                String t = part.trim().toLowerCase(Locale.ROOT);
                if (t.isEmpty()) continue;
                String m = t.startsWith(".") ? mimeFor("x" + t) : t;
                if (t.equals(".jpg") || t.equals(".jpeg") || t.equals(".png") || t.equals(".webp")
                        || t.equals(".bmp") || t.equals(".gif") || m.startsWith("image/")) {
                    wantsImages = true;
                    m = "image/*";
                }
                if (t.equals(".doc") || t.equals(".odt") || t.equals(".rtf")) continue;
                if (!m.equals("application/octet-stream") && !mimes.contains(m)) mimes.add(m);
            }
        }
        if (!mimes.isEmpty()) pick.putExtra(Intent.EXTRA_MIME_TYPES, mimes.toArray(new String[0]));
        if (params.getMode() == WebChromeClient.FileChooserParams.MODE_OPEN_MULTIPLE) {
            pick.putExtra(Intent.EXTRA_ALLOW_MULTIPLE, true);
        }

        Intent chooser = Intent.createChooser(pick, "Choose file(s)");
        if (wantsImages) {
            try {
                File dir = new File(getCacheDir(), "camera");
                //noinspection ResultOfMethodCallIgnored
                dir.mkdirs();
                File photo = new File(dir, "photo_" + System.currentTimeMillis() + ".jpg");
                cameraUri = FileProvider.getUriForFile(this, getPackageName() + ".fileprovider", photo);
                Intent cam = new Intent(MediaStore.ACTION_IMAGE_CAPTURE);
                cam.putExtra(MediaStore.EXTRA_OUTPUT, cameraUri);
                cam.addFlags(Intent.FLAG_GRANT_WRITE_URI_PERMISSION | Intent.FLAG_GRANT_READ_URI_PERMISSION);
                chooser.putExtra(Intent.EXTRA_INITIAL_INTENTS, new Parcelable[]{cam});
            } catch (Exception e) {
                Log.w(TAG, "camera option unavailable", e);
                cameraUri = null;
            }
        }
        try {
            startActivityForResult(chooser, REQ_PICK);
        } catch (Exception e) {
            pendingChooser = null;
            toast("No file picker available");
            return false;
        }
        return true;
    }

    @Override
    protected void onActivityResult(int requestCode, int resultCode, Intent data) {
        super.onActivityResult(requestCode, resultCode, data);
        if (requestCode != REQ_PICK || pendingChooser == null) return;
        Uri[] result = null;
        if (resultCode == RESULT_OK) {
            List<Uri> uris = new ArrayList<>();
            if (data != null) {
                ClipData clip = data.getClipData();
                if (clip != null) {
                    for (int i = 0; i < clip.getItemCount(); i++) uris.add(clip.getItemAt(i).getUri());
                } else if (data.getData() != null) {
                    uris.add(data.getData());
                }
            }
            if (uris.isEmpty() && cameraUri != null) uris.add(cameraUri); // photo taken with camera
            if (!uris.isEmpty()) result = uris.toArray(new Uri[0]);
        }
        pendingChooser.onReceiveValue(result);
        pendingChooser = null;
    }

    // ------------------------------------------- "Share to DocConvert" ---
    private void handleIncoming(Intent intent) {
        if (intent == null) return;
        String action = intent.getAction();
        List<Uri> uris = new ArrayList<>();
        if (Intent.ACTION_SEND.equals(action)) {
            Uri u = intent.getParcelableExtra(Intent.EXTRA_STREAM);
            if (u != null) uris.add(u);
        } else if (Intent.ACTION_SEND_MULTIPLE.equals(action)) {
            ArrayList<Uri> list = intent.getParcelableArrayListExtra(Intent.EXTRA_STREAM);
            if (list != null) uris.addAll(list);
        } else if (Intent.ACTION_VIEW.equals(action) && intent.getData() != null) {
            uris.add(intent.getData());
        }
        if (uris.isEmpty()) return;
        pendingShared.addAll(uris);
        intent.setAction(Intent.ACTION_MAIN); // don't re-import on rotation
        deliverShared();
    }

    private void deliverShared() {
        if (!pageReady || pendingShared.isEmpty()) return;
        final List<Uri> uris = new ArrayList<>(pendingShared);
        pendingShared.clear();
        new Thread(() -> {
            JSONArray arr = new JSONArray();
            File dir = new File(getCacheDir(), "shared");
            //noinspection ResultOfMethodCallIgnored
            dir.mkdirs();
            File[] old = dir.listFiles();
            if (old != null) for (File f : old) //noinspection ResultOfMethodCallIgnored
                f.delete();
            int n = 0;
            for (Uri u : uris) {
                try {
                    String name = displayName(u);
                    File out = new File(dir, "f" + n);
                    try (InputStream in = getContentResolver().openInputStream(u);
                         OutputStream os = new FileOutputStream(out)) {
                        if (in == null) continue;
                        byte[] buf = new byte[64 * 1024];
                        int r;
                        while ((r = in.read(buf)) > 0) os.write(buf, 0, r);
                    }
                    JSONObject o = new JSONObject();
                    o.put("name", name);
                    o.put("type", mimeFor(name));
                    o.put("url", "https://" + HOST + "/shared/f" + n);
                    arr.put(o);
                    n++;
                } catch (Exception e) {
                    Log.w(TAG, "could not read shared file", e);
                }
            }
            if (arr.length() == 0) return;
            final String js = "(function(){var go=function(){if(window.DocConvert&&window.DocConvert.receiveShared)"
                    + "{window.DocConvert.receiveShared(" + arr + ");}else{setTimeout(go,300);}};go();})();";
            ui.post(() -> web.evaluateJavascript(js, null));
        }).start();
    }

    private String displayName(Uri u) {
        String name = null;
        try (Cursor c = getContentResolver().query(u, new String[]{OpenableColumns.DISPLAY_NAME}, null, null, null)) {
            if (c != null && c.moveToFirst()) name = c.getString(0);
        } catch (Exception ignored) {
        }
        if (name == null) name = u.getLastPathSegment();
        if (name == null) name = "file";
        name = name.replaceAll("[\\\\/:*?\"<>|]", "_");
        if (!name.contains(".")) {
            String type = getContentResolver().getType(u);
            if (type != null) {
                for (Map.Entry<String, String> e : MIME.entrySet()) {
                    if (e.getValue().equals(type)) { name += "." + e.getKey(); break; }
                }
                if (!name.contains(".") && type.startsWith("image/")) name += ".jpg";
            }
        }
        return name;
    }

    private void toast(String msg) {
        ui.post(() -> Toast.makeText(this, msg, Toast.LENGTH_LONG).show());
    }

    // ------------------------------------------------- JS <-> Android ---
    private class Bridge {
        private final Map<Integer, OutputStream> streams = new HashMap<>();
        private final Map<Integer, Uri> uris = new HashMap<>();
        private final Map<Integer, String> names = new HashMap<>();
        private int nextId = 1;
        private Uri lastUri;
        private String lastMime;

        @JavascriptInterface
        public String platform() { return "android"; }

        /** Start saving a file into Downloads/DocConvert. Returns an id, or -1 on failure. */
        @JavascriptInterface
        public synchronized int saveBegin(String name, String mime) {
            try {
                if (mime == null || mime.isEmpty() || mime.equals("application/octet-stream")) mime = mimeFor(name);
                ContentValues v = new ContentValues();
                v.put(MediaStore.MediaColumns.DISPLAY_NAME, name);
                v.put(MediaStore.MediaColumns.MIME_TYPE, mime);
                v.put(MediaStore.MediaColumns.RELATIVE_PATH, Environment.DIRECTORY_DOWNLOADS + "/DocConvert");
                v.put(MediaStore.MediaColumns.IS_PENDING, 1);
                ContentResolver cr = getContentResolver();
                Uri uri = cr.insert(MediaStore.Downloads.EXTERNAL_CONTENT_URI, v);
                if (uri == null) return -1;
                OutputStream os = cr.openOutputStream(uri);
                if (os == null) return -1;
                int id = nextId++;
                streams.put(id, os);
                uris.put(id, uri);
                names.put(id, name);
                lastMime = mime;
                return id;
            } catch (Exception e) {
                Log.e(TAG, "saveBegin", e);
                return -1;
            }
        }

        @JavascriptInterface
        public synchronized boolean saveChunk(int id, String base64) {
            OutputStream os = streams.get(id);
            if (os == null) return false;
            try {
                os.write(Base64.decode(base64, Base64.DEFAULT));
                return true;
            } catch (Exception e) {
                Log.e(TAG, "saveChunk", e);
                return false;
            }
        }

        /** Finish the file. Returns where it was saved (for the page to show), or "" on failure. */
        @JavascriptInterface
        public synchronized String saveEnd(int id) {
            OutputStream os = streams.remove(id);
            Uri uri = uris.remove(id);
            String name = names.remove(id);
            if (os == null || uri == null) return "";
            try {
                os.close();
                ContentValues v = new ContentValues();
                v.put(MediaStore.MediaColumns.IS_PENDING, 0);
                getContentResolver().update(uri, v, null, null);
                lastUri = uri;
                String where = "Downloads/DocConvert/" + name;
                toast("Saved to " + where);
                return where;
            } catch (Exception e) {
                Log.e(TAG, "saveEnd", e);
                return "";
            }
        }

        /** Open the file that was saved last, in whatever app handles it (Word, PDF viewer...). */
        @JavascriptInterface
        public void openLast() {
            if (lastUri == null) return;
            ui.post(() -> {
                try {
                    Intent i = new Intent(Intent.ACTION_VIEW);
                    i.setDataAndType(lastUri, lastMime);
                    i.addFlags(Intent.FLAG_GRANT_READ_URI_PERMISSION);
                    startActivity(Intent.createChooser(i, "Open with"));
                } catch (Exception e) {
                    toast("No app found to open this file. It is in Downloads/DocConvert.");
                }
            });
        }

        /** Print an HTML page through Android's print screen ("Save as PDF"). */
        @JavascriptInterface
        public void printHtml(final String html, final String title) {
            ui.post(() -> {
                final WebView pw = new WebView(MainActivity.this);
                printView = pw;
                pw.getSettings().setJavaScriptEnabled(false);
                pw.setWebViewClient(new WebViewClient() {
                    private boolean done = false;

                    @Override
                    public void onPageFinished(WebView view, String url) {
                        if (done) return;
                        done = true;
                        // small delay so fonts/images finish laying out
                        ui.postDelayed(() -> {
                            PrintManager pm = (PrintManager) getSystemService(Context.PRINT_SERVICE);
                            String job = (title == null || title.isEmpty()) ? "DocConvert" : title;
                            PrintAttributes attrs = new PrintAttributes.Builder()
                                    .setMediaSize(PrintAttributes.MediaSize.ISO_A4)
                                    .build();
                            pm.print(job, view.createPrintDocumentAdapter(job), attrs);
                        }, 600);
                    }
                });
                pw.loadDataWithBaseURL("https://" + HOST + "/assets/app/", html, "text/html", "utf-8", null);
            });
        }
    }
}
