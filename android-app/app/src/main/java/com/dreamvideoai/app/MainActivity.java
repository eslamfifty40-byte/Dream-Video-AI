package com.dreamvideoai.app;

import android.Manifest;
import android.app.Activity;
import android.app.DownloadManager;
import android.content.Context;
import android.content.Intent;
import android.content.pm.PackageInfo;
import android.content.pm.PackageManager;
import android.content.res.ColorStateList;
import android.graphics.Typeface;
import android.net.Uri;
import android.os.Build;
import android.os.Bundle;
import android.os.Environment;
import android.provider.Settings;
import android.view.Gravity;
import android.view.View;
import android.view.ViewGroup;
import android.webkit.CookieManager;
import android.webkit.DownloadListener;
import android.webkit.JavascriptInterface;
import android.webkit.PermissionRequest;
import android.webkit.URLUtil;
import android.webkit.ValueCallback;
import android.webkit.WebChromeClient;
import android.webkit.WebSettings;
import android.webkit.WebView;
import android.webkit.WebViewClient;
import android.widget.FrameLayout;
import android.widget.LinearLayout;
import android.widget.ProgressBar;
import android.widget.TextView;
import android.widget.Toast;

import org.json.JSONObject;

import java.io.File;
import java.io.FileOutputStream;
import java.io.InputStream;
import java.net.HttpURLConnection;
import java.net.URL;
import java.util.concurrent.ExecutorService;
import java.util.concurrent.Executors;

/**
 * Dream Video AI — Android shell.
 * Loads the live Dream Video AI web app (the owner's deployed build) in a
 * full WebView with everything the app needs on a phone: photo/file upload
 * (narrator photo, voice files), microphone (dictation + voice recording),
 * camera, and MP4 downloads through the system DownloadManager.
 * Content updates arrive through the web app's own in-app updater, exactly
 * like the owner's other programs.
 *
 * ONE update screen (v1.1.8): the owner complained that updates arrived
 * through TWO screens — the web dialog and (v1.1.4) this shell's own
 * native APK-update dialog. The shell no longer checks for updates and
 * shows NO update UI of its own, ever. The web app's UpdateChecker
 * dialog is the single update surface for everything: it reads the
 * "apk" block of version.json itself, compares it against the wrapper
 * version it gets from the DvaBridge below, and drives the whole flow.
 * This shell only provides the machinery the page invokes through that
 * bridge: the installed wrapper version, a background APK download into
 * the app's PRIVATE cache (never the phone's Downloads folder) with
 * progress reported back into the page's own dialog, and the system
 * package-installer intent. If the "install unknown apps" permission
 * is missing, the page explains it (in Arabic) and asks the bridge to
 * open the settings screen; the install resumes when he comes back.
 */
public class MainActivity extends Activity {

    // The live deployment of Dream Video AI. Change this one line when the
    // app gets a new deployment address.
    static final String APP_URL =
        "https://dream-video-ai-gx6r5959r5qpfwww9-7860.app.github.dev";

    private static final int FILE_CHOOSER_REQUEST = 1001;
    private static final int PERMISSION_REQUEST = 1002;

    // APK updates are driven solely by the web page through DvaBridge;
    // the only URLs it may ask us to download are this repo's own
    // GitHub Release assets.
    private static final String APK_URL_PREFIX =
        "https://github.com/eslamfifty40-byte/Dream-Video-AI/releases/";

    private WebView webView;
    private View loadingOverlay;
    private ValueCallback<Uri[]> filePathCallback;
    private PermissionRequest pendingPermissionRequest;

    private final ExecutorService updateExecutor =
        Executors.newSingleThreadExecutor();
    private boolean awaitingInstallPermission = false;
    private int lastReportedApkProgress = -1;

    @Override
    protected void onCreate(Bundle savedInstanceState) {
        super.onCreate(savedInstanceState);
        webView = new WebView(this);
        // No white flash and no splash: the WebView starts on the app's
        // own dark background until the page paints.
        webView.setBackgroundColor(0xFF07060B);

        // Branded loading overlay (v1.1.3): from the very first frame the
        // owner sees the app's own dark brand screen with its name and a
        // spinner — never a black or white void while the page loads.
        // It removes itself the moment the page has painted.
        FrameLayout rootLayout = new FrameLayout(this);
        rootLayout.setBackgroundColor(0xFF07060B);
        rootLayout.addView(webView, new FrameLayout.LayoutParams(
            ViewGroup.LayoutParams.MATCH_PARENT,
            ViewGroup.LayoutParams.MATCH_PARENT));

        LinearLayout overlay = new LinearLayout(this);
        overlay.setOrientation(LinearLayout.VERTICAL);
        overlay.setGravity(Gravity.CENTER);
        overlay.setBackgroundColor(0xFF07060B);
        ProgressBar spinner = new ProgressBar(this);
        spinner.setIndeterminateTintList(ColorStateList.valueOf(0xFFA855F7));
        overlay.addView(spinner);
        TextView brand = new TextView(this);
        brand.setText("Dream Video AI");
        brand.setTextColor(0xFFF5F3FF);
        brand.setTextSize(20);
        brand.setTypeface(Typeface.DEFAULT_BOLD);
        LinearLayout.LayoutParams brandParams = new LinearLayout.LayoutParams(
            ViewGroup.LayoutParams.WRAP_CONTENT,
            ViewGroup.LayoutParams.WRAP_CONTENT);
        brandParams.topMargin = (int) (16 * getResources().getDisplayMetrics().density);
        overlay.addView(brand, brandParams);
        loadingOverlay = overlay;
        rootLayout.addView(overlay, new FrameLayout.LayoutParams(
            ViewGroup.LayoutParams.MATCH_PARENT,
            ViewGroup.LayoutParams.MATCH_PARENT));
        setContentView(rootLayout);

        WebSettings s = webView.getSettings();
        s.setJavaScriptEnabled(true);
        s.setDomStorageEnabled(true);
        s.setDatabaseEnabled(true);
        s.setMediaPlaybackRequiresUserGesture(false);
        s.setAllowFileAccess(true);
        s.setLoadWithOverviewMode(true);
        s.setUseWideViewPort(true);
        s.setCacheMode(WebSettings.LOAD_DEFAULT);
        CookieManager.getInstance().setAcceptCookie(true);
        CookieManager.getInstance().setAcceptThirdPartyCookies(webView, true);

        // The ONE update screen lives in the web app; this bridge is
        // the only channel it uses to reach the wrapper (version info +
        // APK download/install machinery). Registered before any page
        // load so window.DVAWrapper exists from the first script.
        webView.addJavascriptInterface(new DvaBridge(), "DVAWrapper");

        webView.setWebViewClient(new WebViewClient() {
            @Override
            public void onPageFinished(WebView view, String url) {
                super.onPageFinished(view, url);
                if (loadingOverlay != null) {
                    loadingOverlay.setVisibility(View.GONE);
                }
            }

            @Override
            public boolean shouldOverrideUrlLoading(WebView view, String url) {
                // blob:/data: navigations can never be real pages — the old
                // blob-URL video download used one and threw the owner out
                // of the app. Swallow them; downloads go through the
                // DownloadListener + DownloadManager instead.
                String scheme = Uri.parse(url).getScheme();
                if ("blob".equals(scheme) || "data".equals(scheme)) {
                    return true;
                }
                Uri uri = Uri.parse(url);
                String host = uri.getHost() == null ? "" : uri.getHost();
                if (host.endsWith("run.app") || host.endsWith("github.dev") || host.endsWith("google.com")
                        || "http".equals(uri.getScheme()) && host.isEmpty()) {
                    return false; // stay inside the app
                }
                if ("http".equals(uri.getScheme()) || "https".equals(uri.getScheme())) {
                    try {
                        startActivity(new Intent(Intent.ACTION_VIEW, uri));
                    } catch (Exception ignored) {
                    }
                    return true;
                }
                return false;
            }
        });

        webView.setWebChromeClient(new WebChromeClient() {
            @Override
            public void onProgressChanged(WebView view, int newProgress) {
                super.onProgressChanged(view, newProgress);
                if (newProgress >= 100 && loadingOverlay != null) {
                    loadingOverlay.setVisibility(View.GONE);
                }
            }

            @Override
            public boolean onShowFileChooser(WebView view,
                                             ValueCallback<Uri[]> callback,
                                             FileChooserParams params) {
                if (filePathCallback != null) {
                    filePathCallback.onReceiveValue(null);
                }
                filePathCallback = callback;
                Intent intent = params.createIntent();
                try {
                    startActivityForResult(intent, FILE_CHOOSER_REQUEST);
                } catch (Exception e) {
                    filePathCallback = null;
                    return false;
                }
                return true;
            }

            @Override
            public void onPermissionRequest(PermissionRequest request) {
                // Web app asks for mic/camera (dictation, voice recording).
                boolean needsRuntime = false;
                for (String res : request.getResources()) {
                    if (PermissionRequest.RESOURCE_AUDIO_CAPTURE.equals(res)
                            && checkSelfPermission(Manifest.permission.RECORD_AUDIO)
                            != PackageManager.PERMISSION_GRANTED) {
                        needsRuntime = true;
                    }
                    if (PermissionRequest.RESOURCE_VIDEO_CAPTURE.equals(res)
                            && checkSelfPermission(Manifest.permission.CAMERA)
                            != PackageManager.PERMISSION_GRANTED) {
                        needsRuntime = true;
                    }
                }
                if (needsRuntime) {
                    pendingPermissionRequest = request;
                    requestPermissions(
                        new String[]{Manifest.permission.RECORD_AUDIO,
                                     Manifest.permission.CAMERA},
                        PERMISSION_REQUEST);
                } else {
                    request.grant(request.getResources());
                }
            }
        });

        webView.setDownloadListener(new DownloadListener() {
            @Override
            public void onDownloadStart(String url, String userAgent,
                                        String contentDisposition,
                                        String mimeType, long contentLength) {
                String fileName = URLUtil.guessFileName(url, contentDisposition, mimeType);
                DownloadManager.Request req =
                    new DownloadManager.Request(Uri.parse(url));
                req.setMimeType(mimeType);
                req.addRequestHeader("User-Agent", userAgent);
                String cookies = CookieManager.getInstance().getCookie(url);
                if (cookies != null) {
                    req.addRequestHeader("Cookie", cookies);
                }
                req.setTitle(fileName);
                req.setNotificationVisibility(
                    DownloadManager.Request.VISIBILITY_VISIBLE_NOTIFY_COMPLETED);
                req.setDestinationInExternalPublicDir(
                    Environment.DIRECTORY_DOWNLOADS, fileName);
                DownloadManager dm =
                    (DownloadManager) getSystemService(Context.DOWNLOAD_SERVICE);
                if (dm != null) {
                    dm.enqueue(req);
                    Toast.makeText(MainActivity.this,
                        "بدأ تحميل: " + fileName, Toast.LENGTH_SHORT).show();
                }
            }
        });

        if (savedInstanceState != null) {
            webView.restoreState(savedInstanceState);
        } else {
            webView.loadUrl(APP_URL);
        }
    }

    // ------------------------------------------------------------------
    // APK update machinery — driven ONLY by the web page (v1.1.8)
    //
    // The single update screen is the web app's UpdateChecker dialog.
    // This shell never checks for updates and never shows update UI:
    // the page compares version.json's "apk" block against the wrapper
    // version it reads from DvaBridge, and when the owner taps
    // «حدّث الآن» / «تثبيت التحديث الآن» in that dialog, the page calls
    // the bridge methods below. Download progress and every state
    // change are reported back into the page (__dvaApk* callbacks) so
    // the progress bar and all messages live in the SAME dialog.
    // ------------------------------------------------------------------

    /**
     * JavaScript bridge exposed to the web app as window.DVAWrapper.
     * Methods run on the WebView's bridge thread — anything touching
     * the UI or the WebView itself is re-posted to the main thread.
     */
    private class DvaBridge {

        @JavascriptInterface
        public int getVersionCode() {
            return currentVersionCode();
        }

        @JavascriptInterface
        public String getVersionName() {
            try {
                PackageInfo info =
                    getPackageManager().getPackageInfo(getPackageName(), 0);
                return info.versionName != null ? info.versionName : "";
            } catch (Exception e) {
                return "";
            }
        }

        @JavascriptInterface
        public void startApkUpdate(String url) {
            if (url == null || !url.startsWith(APK_URL_PREFIX)) {
                callPageError("رابط التحديث غير صالح.");
                return;
            }
            downloadApk(url);
        }

        @JavascriptInterface
        public void installDownloadedApk() {
            runOnUiThread(() -> installDownloadedApkInternal());
        }

        @JavascriptInterface
        public void openInstallPermissionSettings() {
            runOnUiThread(() -> {
                awaitingInstallPermission = true;
                try {
                    Intent s = new Intent(
                        Settings.ACTION_MANAGE_UNKNOWN_APP_SOURCES,
                        Uri.parse("package:" + getPackageName()));
                    startActivity(s);
                } catch (Exception e) {
                    awaitingInstallPermission = false;
                    callPageError(
                        "افتح إعدادات الموبايل يدوياً واسمح للتطبيق بتثبيت التطبيقات.");
                }
            });
        }
    }

    private int currentVersionCode() {
        try {
            PackageInfo info = getPackageManager().getPackageInfo(getPackageName(), 0);
            if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.P) {
                return (int) info.getLongVersionCode();
            }
            return info.versionCode;
        } catch (Exception e) {
            return 0;
        }
    }

    /** Invoke a window.__dvaApk* callback in the page, on the UI thread. */
    private void callPage(String fn, String argJs) {
        runOnUiThread(() -> {
            if (webView != null) {
                webView.evaluateJavascript(
                    "window." + fn + "&&window." + fn + "(" + argJs + ")",
                    null);
            }
        });
    }

    private void callPageError(String message) {
        callPage("__dvaApkError", JSONObject.quote(message));
    }

    /**
     * Background download of the update APK into the app's PRIVATE
     * cache (never the phone's Downloads folder), reporting byte-counted
     * progress into the page's dialog. On success the page is told the
     * download is ready and the system install is attempted at once.
     */
    private void downloadApk(String url) {
        lastReportedApkProgress = -1;
        updateExecutor.execute(() -> {
            File target = UpdateProvider.updateFile(this);
            File tmp = new File(target.getParentFile(),
                UpdateProvider.UPDATE_FILE_NAME + ".part");
            boolean ok = false;
            try {
                if (target.getParentFile() != null) {
                    target.getParentFile().mkdirs();
                }
                HttpURLConnection conn = (HttpURLConnection)
                    new URL(url).openConnection();
                conn.setInstanceFollowRedirects(true);
                conn.setConnectTimeout(30000);
                conn.setReadTimeout(60000);
                if (conn.getResponseCode() != HttpURLConnection.HTTP_OK) {
                    throw new IllegalStateException(
                        "HTTP " + conn.getResponseCode());
                }
                long total = conn.getContentLengthLong();
                long done = 0;
                try (InputStream in = conn.getInputStream();
                     FileOutputStream out = new FileOutputStream(tmp)) {
                    byte[] buf = new byte[16384];
                    int n;
                    while ((n = in.read(buf)) != -1) {
                        out.write(buf, 0, n);
                        done += n;
                        if (total > 0) {
                            int p = (int) Math.min(100, (done * 100) / total);
                            if (p != lastReportedApkProgress) {
                                lastReportedApkProgress = p;
                                callPage("__dvaApkProgress",
                                    String.valueOf(p));
                            }
                        }
                    }
                    out.flush();
                }
                if (tmp.isFile() && tmp.length() > 0) {
                    if (target.exists()) {
                        target.delete();
                    }
                    ok = tmp.renameTo(target);
                }
            } catch (Exception e) {
                ok = false;
            } finally {
                if (tmp.isFile() && !ok) {
                    tmp.delete();
                }
            }
            if (ok) {
                callPage("__dvaApkProgress", "100");
                callPage("__dvaApkDownloaded", "");
                runOnUiThread(() -> installDownloadedApkInternal());
            } else {
                callPageError(
                    "حصلت مشكلة أثناء تحميل التحديث. اتأكد من اتصال الإنترنت وحاول مرة تانية.");
            }
        });
    }

    /**
     * Fire the system package installer for the already-downloaded
     * update APK. If the "install unknown apps" permission is missing,
     * the page is told so (__dvaApkNeedsPermission) and IT shows the
     * explanation and the settings button — no native prompt here.
     */
    private void installDownloadedApkInternal() {
        File apk = UpdateProvider.updateFile(this);
        if (!apk.isFile()) {
            callPageError("ملف التحديث مش موجود — حمّله من جديد.");
            return;
        }
        if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.O
                && !getPackageManager().canRequestPackageInstalls()) {
            callPage("__dvaApkNeedsPermission", "");
            return;
        }
        try {
            Intent intent = new Intent(Intent.ACTION_VIEW);
            intent.setDataAndType(UpdateProvider.updateUri(),
                "application/vnd.android.package-archive");
            intent.addFlags(Intent.FLAG_GRANT_READ_URI_PERMISSION
                | Intent.FLAG_ACTIVITY_NEW_TASK);
            startActivity(intent);
            callPage("__dvaApkInstallLaunched", "");
        } catch (Exception e) {
            callPageError("تعذّر فتح شاشة التثبيت. حاول مرة تانية.");
        }
    }

    @Override
    protected void onResume() {
        super.onResume();
        // Back from the unknown-sources settings screen (opened at the
        // page's request through the bridge): if the owner granted the
        // permission and the APK is already downloaded, go straight to
        // the system install screen.
        if (awaitingInstallPermission) {
            awaitingInstallPermission = false;
            if (Build.VERSION.SDK_INT < Build.VERSION_CODES.O
                    || getPackageManager().canRequestPackageInstalls()) {
                installDownloadedApkInternal();
            }
        }
    }

    @Override
    protected void onActivityResult(int requestCode, int resultCode, Intent data) {
        super.onActivityResult(requestCode, resultCode, data);
        if (requestCode == FILE_CHOOSER_REQUEST) {
            if (filePathCallback != null) {
                Uri[] results = null;
                if (resultCode == RESULT_OK && data != null) {
                    results = WebChromeClient.FileChooserParams.parseResult(resultCode, data);
                }
                filePathCallback.onReceiveValue(results);
                filePathCallback = null;
            }
        }
    }

    @Override
    public void onRequestPermissionsResult(int requestCode, String[] permissions,
                                           int[] grantResults) {
        super.onRequestPermissionsResult(requestCode, permissions, grantResults);
        if (requestCode == PERMISSION_REQUEST && pendingPermissionRequest != null) {
            boolean anyGranted = false;
            for (int r : grantResults) {
                if (r == PackageManager.PERMISSION_GRANTED) {
                    anyGranted = true;
                    break;
                }
            }
            if (anyGranted) {
                pendingPermissionRequest.grant(pendingPermissionRequest.getResources());
            } else {
                pendingPermissionRequest.deny();
            }
            pendingPermissionRequest = null;
        }
    }

    @Override
    protected void onPause() {
        super.onPause();
        // Persist cookies to disk NOW: the session (refresh) cookie is
        // what keeps the owner logged in across restarts, and the
        // WebView's async cookie store can lose it if the app is killed
        // before its own flush runs («الكود مش ثابت»).
        try {
            CookieManager.getInstance().flush();
        } catch (Exception ignored) {
        }
    }

    @Override
    protected void onSaveInstanceState(Bundle outState) {
        super.onSaveInstanceState(outState);
        if (webView != null) {
            webView.saveState(outState);
        }
    }

    @Override
    public void onBackPressed() {
        if (webView != null && webView.canGoBack()) {
            webView.goBack();
        } else {
            super.onBackPressed();
        }
    }

    @Override
    protected void onDestroy() {
        updateExecutor.shutdownNow();
        if (webView != null) {
            webView.destroy();
        }
        super.onDestroy();
    }
}
