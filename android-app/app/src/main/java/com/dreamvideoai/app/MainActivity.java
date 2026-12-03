package com.dreamvideoai.app;

import android.Manifest;
import android.app.Activity;
import android.app.AlertDialog;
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
import android.os.Handler;
import android.os.Looper;
import android.provider.Settings;
import android.view.Gravity;
import android.view.View;
import android.view.ViewGroup;
import android.webkit.CookieManager;
import android.webkit.DownloadListener;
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
 * Wrapper (APK) updates, v1.1.4: the shell itself also checks the same
 * version.json on the owner's GitHub (field "apk") at launch and every
 * ~30 minutes while open. When a newer wrapper versionCode exists it
 * shows the same style of update dialog; «حدّث الآن» downloads the new
 * APK with a byte-counted progress bar into the app's PRIVATE cache
 * (never the phone's Downloads folder), then fires the system package
 * installer so the owner sees the real «تثبيت التحديث» screen. If the
 * "install unknown apps" permission is missing, he is routed to grant
 * it (in Arabic) and the install resumes when he comes back.
 */
public class MainActivity extends Activity {

    // The live deployment of Dream Video AI. Change this one line when the
    // app gets a new deployment address.
    static final String APP_URL =
        "https://dream-video-ai-gx6r5959r5qpfwww9-7860.app.github.dev";

    private static final int FILE_CHOOSER_REQUEST = 1001;
    private static final int PERMISSION_REQUEST = 1002;

    // Wrapper self-update: same version file the web updater reads; the
    // "apk" object in it carries the latest wrapper versionCode + the
    // direct GitHub Release .apk URL.
    static final String VERSION_JSON_URL =
        "https://raw.githubusercontent.com/eslamfifty40-byte/Dream-Video-AI/main/public/version.json";
    private static final long APK_CHECK_INTERVAL_MS = 30 * 60 * 1000L;

    private WebView webView;
    private View loadingOverlay;
    private ValueCallback<Uri[]> filePathCallback;
    private PermissionRequest pendingPermissionRequest;

    private final ExecutorService updateExecutor =
        Executors.newSingleThreadExecutor();
    private long lastApkCheckMs = 0;
    private boolean apkDialogShowing = false;
    private boolean awaitingInstallPermission = false;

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

        // Wrapper update check: give the page a head start, then look for
        // a newer APK. Re-checked from onResume at most every ~30 min.
        new Handler(Looper.getMainLooper()).postDelayed(
            this::maybeCheckForApkUpdate, 4000);
    }

    // ------------------------------------------------------------------
    // Wrapper (APK) self-update — v1.1.4
    // ------------------------------------------------------------------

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

    private void maybeCheckForApkUpdate() {
        long now = System.currentTimeMillis();
        if (now - lastApkCheckMs < APK_CHECK_INTERVAL_MS) {
            return;
        }
        lastApkCheckMs = now;
        updateExecutor.execute(() -> {
            try {
                HttpURLConnection conn = (HttpURLConnection) new URL(
                    VERSION_JSON_URL + "?t=" + System.currentTimeMillis())
                    .openConnection();
                conn.setConnectTimeout(15000);
                conn.setReadTimeout(15000);
                conn.setRequestProperty("Cache-Control", "no-cache");
                if (conn.getResponseCode() != HttpURLConnection.HTTP_OK) {
                    return;
                }
                StringBuilder sb = new StringBuilder();
                try (InputStream in = conn.getInputStream()) {
                    byte[] buf = new byte[8192];
                    int n;
                    while ((n = in.read(buf)) != -1) {
                        sb.append(new String(buf, 0, n, "UTF-8"));
                    }
                }
                JSONObject apk = new JSONObject(sb.toString())
                    .optJSONObject("apk");
                if (apk == null) {
                    return;
                }
                int remoteCode = apk.optInt("versionCode", 0);
                String url = apk.optString("url", "");
                if (remoteCode <= currentVersionCode() || url.isEmpty()) {
                    return;
                }
                String versionName = apk.optString("versionName", "");
                String notes = apk.optString("notes", "");
                runOnUiThread(() ->
                    showApkUpdateDialog(versionName, url, notes));
            } catch (Exception ignored) {
                // Offline or repo unreachable: stay silent, retry later.
            }
        });
    }

    private void showApkUpdateDialog(String versionName, String url,
                                     String notes) {
        if (isFinishing() || apkDialogShowing) {
            return;
        }
        apkDialogShowing = true;
        StringBuilder msg = new StringBuilder();
        if (!versionName.isEmpty()) {
            msg.append("الإصدار الجديد: ").append(versionName).append("\n\n");
        }
        if (notes != null && !notes.isEmpty()) {
            msg.append(notes).append("\n\n");
        }
        msg.append("هيتم تحميل التحديث جوّه التطبيق، وبعد ما يخلّص هتظهر لك شاشة تثبيت التحديث الرسمية.");
        AlertDialog dialog = new AlertDialog.Builder(this)
            .setTitle("يوجد تحديث جديد للتطبيق")
            .setMessage(msg.toString())
            .setPositiveButton("حدّث الآن",
                (d, w) -> downloadApkAndInstall(url))
            .setNegativeButton("لاحقاً", null)
            .create();
        dialog.setOnDismissListener(d -> apkDialogShowing = false);
        dialog.show();
    }

    private void downloadApkAndInstall(String url) {
        // Progress UI: horizontal bar + percentage, byte-counted.
        float density = getResources().getDisplayMetrics().density;
        LinearLayout box = new LinearLayout(this);
        box.setOrientation(LinearLayout.VERTICAL);
        int pad = (int) (24 * density);
        box.setPadding(pad, (int) (16 * density), pad, 0);
        ProgressBar bar = new ProgressBar(this, null,
            android.R.attr.progressBarStyleHorizontal);
        bar.setMax(100);
        TextView pct = new TextView(this);
        pct.setText("0%");
        pct.setPadding(0, (int) (8 * density), 0, 0);
        box.addView(bar);
        box.addView(pct);
        AlertDialog progressDialog = new AlertDialog.Builder(this)
            .setTitle("جاري تحميل التحديث...")
            .setView(box)
            .setCancelable(false)
            .create();
        progressDialog.show();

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
                        final long doneNow = done;
                        runOnUiThread(() -> {
                            if (total > 0) {
                                int p = (int) Math.min(100,
                                    (doneNow * 100) / total);
                                bar.setIndeterminate(false);
                                bar.setProgress(p);
                                pct.setText(p + "%");
                            } else {
                                bar.setIndeterminate(true);
                                pct.setText((doneNow / 1024) + " KB");
                            }
                        });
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
            final boolean success = ok;
            runOnUiThread(() -> {
                progressDialog.dismiss();
                if (success) {
                    Toast.makeText(this, "تم تحميل التحديث بنجاح",
                        Toast.LENGTH_SHORT).show();
                    installDownloadedApk();
                } else {
                    new AlertDialog.Builder(this)
                        .setTitle("فشل تحميل التحديث")
                        .setMessage("حصلت مشكلة أثناء تحميل التحديث. اتأكد من اتصال الإنترنت وحاول مرة تانية.")
                        .setPositiveButton("حسناً", null)
                        .show();
                }
            });
        });
    }

    private void installDownloadedApk() {
        File apk = UpdateProvider.updateFile(this);
        if (!apk.isFile()) {
            return;
        }
        // The system refuses the install unless the owner has allowed
        // this app to install packages — route him to grant it, in
        // Arabic, and resume the install when he returns (see onResume).
        if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.O
                && !getPackageManager().canRequestPackageInstalls()) {
            promptInstallPermission();
            return;
        }
        try {
            Intent intent = new Intent(Intent.ACTION_VIEW);
            intent.setDataAndType(UpdateProvider.updateUri(),
                "application/vnd.android.package-archive");
            intent.addFlags(Intent.FLAG_GRANT_READ_URI_PERMISSION
                | Intent.FLAG_ACTIVITY_NEW_TASK);
            startActivity(intent);
        } catch (Exception e) {
            Toast.makeText(this, "تعذّر فتح شاشة التثبيت",
                Toast.LENGTH_LONG).show();
        }
    }

    private void promptInstallPermission() {
        new AlertDialog.Builder(this)
            .setTitle("إذن تثبيت التحديثات")
            .setMessage("علشان التحديث يتثبّت، لازم تسمح لتطبيق Dream Video AI بتثبيت التطبيقات من إعدادات الموبايل.\n\nاضغط «فتح الإعدادات» وفعّل خيار «السماح من هذا المصدر»، وبعدين ارجع هنا وهتظهر لك شاشة التثبيت على طول.")
            .setPositiveButton("فتح الإعدادات", (d, w) -> {
                awaitingInstallPermission = true;
                try {
                    Intent s = new Intent(
                        Settings.ACTION_MANAGE_UNKNOWN_APP_SOURCES,
                        Uri.parse("package:" + getPackageName()));
                    startActivity(s);
                } catch (Exception e) {
                    awaitingInstallPermission = false;
                    Toast.makeText(this,
                        "افتح الإعدادات يدوياً واسمح للتطبيق بتثبيت التطبيقات",
                        Toast.LENGTH_LONG).show();
                }
            })
            .setNegativeButton("لاحقاً", null)
            .show();
    }

    @Override
    protected void onResume() {
        super.onResume();
        // Back from the unknown-sources settings screen: if the owner
        // granted the permission and the APK is already downloaded, go
        // straight to the system install screen.
        if (awaitingInstallPermission) {
            awaitingInstallPermission = false;
            if (Build.VERSION.SDK_INT < Build.VERSION_CODES.O
                    || getPackageManager().canRequestPackageInstalls()) {
                installDownloadedApk();
            }
        }
        // Periodic wrapper update check while the app stays open
        // (internally throttled to ~30 minutes).
        maybeCheckForApkUpdate();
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
