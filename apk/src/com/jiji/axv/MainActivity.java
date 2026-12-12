package com.jiji.axv;

import android.app.Activity;
import android.content.ContentValues;
import android.content.BroadcastReceiver;
import android.content.Context;
import android.content.IntentFilter;
import android.app.AlertDialog;
import android.app.DownloadManager;
import android.app.ProgressDialog;
import android.database.Cursor;
import android.content.Intent;
import android.content.SharedPreferences;
import android.graphics.Color;
import android.net.Uri;
import android.os.Build;
import android.os.Bundle;
import android.os.Environment;
import android.os.Handler;
import android.os.Looper;
import android.provider.DocumentsContract;
import android.provider.MediaStore;
import android.provider.Settings;
import android.content.pm.PackageManager;
import android.Manifest;
import java.io.FileInputStream;
import java.util.zip.ZipInputStream;
import java.util.zip.ZipEntry;

import org.json.JSONArray;
import org.json.JSONObject;
import android.util.Base64;
import android.util.Log;
import android.util.TypedValue;
import android.view.ActionMode;
import android.view.Gravity;
import android.view.MotionEvent;
import android.view.ViewConfiguration;
import android.view.ViewGroup;
import android.webkit.ConsoleMessage;
import android.webkit.JavascriptInterface;
import android.webkit.ValueCallback;
import android.webkit.WebChromeClient;
import android.webkit.WebResourceRequest;
import android.webkit.WebResourceResponse;
import android.webkit.WebSettings;
import android.webkit.WebView;
import android.webkit.WebViewClient;
import android.widget.FrameLayout;
import android.widget.ScrollView;
import android.widget.TextView;
import android.widget.Toast;

import java.io.ByteArrayInputStream;
import java.io.ByteArrayOutputStream;
import java.io.File;
import java.io.FileOutputStream;
import java.io.IOException;
import java.io.InputStream;
import java.io.OutputStream;
import java.io.PrintWriter;
import java.io.StringWriter;
import java.util.HashMap;
import java.util.Locale;
import java.util.Map;

/**
 * M9 真机壳 v3：WebView + shouldInterceptRequest 直接读 assets/www。
 *
 * v1（127.0.0.1 静态服务）在手机上白屏，v2 已改拦截方案；v3 在这基础上加
 * 自诊断：如果页面渲染完 body 还是空的，就把 WebView 版本 / UA / console 报错
 * 直接贴在屏幕上，不用连 USB 也能看到原因。
 */
public class MainActivity extends Activity {
    private static final String TAG = "AXV";
    private static final String HOST = "https://axv.local";
    private static final String ASSET_ROOT = "www";
    private static final int REQ_FILE = 1001;
    private static final int REQ_TREE = 1002;
    private static final int REQ_SAVE_TREE = 1003;
    /** M212：导入 APK 选择器 */
    private static final int REQ_APK = 1004;
    /** 默认工作目录名（外存根下）：AndroidUIIDE/Project */
    private static final String DEFAULT_DIR = "AndroidUIIDE/Project";
    private static final String PREF = "axv";

    private Uri treeUri;
    /** M21：另存为时的待写内容（等用户在系统选择器里选完文件夹再写） */
    private String pendingBundleJson;
    private String pendingBundleName;

    private WebView web;
    /** M32b：桥实例持强引用，防被 GC；onResume 重新注入也用同一个 */
    private Bridge bridge;
    /** M100：返回键正在等 JS 回调，防连按重复触发 */
    private boolean backAsking;
    /** M570：WebView 渲染进程崩溃计数（第一次自动 recreate 恢复，再崩只报诊断，防循环） */
    private int webCrashCount = 0;
    /** M572：白屏自动重载标记（每次进程只自动重载一次，防死循环） */
    private boolean blankAutoReloaded = false;
    /** M32c：AI 专用 MessagePort（不依赖 JS 桥对象注册表，页面重载后重建） */
    private android.webkit.WebMessagePort aiPort;
    /** M549：port 是否经过 JS 握手确认（未确认就用 evaluateJavascript，避免静默丢消息） */
    private volatile boolean aiPortOk = false;
    private FrameLayout root;
    private TextView diag;
    private ScrollView diagScroll;
    private ValueCallback<Uri[]> fileCallback;
    private final StringBuilder logs = new StringBuilder();

    private static final Map<String, String> MIME = new HashMap<>();

    static {
        MIME.put("html", "text/html");
        MIME.put("htm", "text/html");
        MIME.put("js", "application/javascript");
        MIME.put("mjs", "application/javascript");
        MIME.put("css", "text/css");
        MIME.put("json", "application/json");
        MIME.put("webmanifest", "application/manifest+json");
        MIME.put("svg", "image/svg+xml");
        MIME.put("png", "image/png");
        MIME.put("jpg", "image/jpeg");
        MIME.put("jpeg", "image/jpeg");
        MIME.put("webp", "image/webp");
        MIME.put("ico", "image/x-icon");
        MIME.put("ttf", "font/ttf");
        MIME.put("otf", "font/otf");
        MIME.put("woff", "font/woff");
        MIME.put("woff2", "font/woff2");
        MIME.put("xml", "application/xml");
        MIME.put("txt", "text/plain");
        MIME.put("map", "application/json");
    }

    @Override
    protected void onCreate(Bundle saved) {
        super.onCreate(saved);
        installCrashHandler();

        root = new FrameLayout(this);
        web = new WebView(this);
        web.setLayoutParams(new FrameLayout.LayoutParams(
                ViewGroup.LayoutParams.MATCH_PARENT, ViewGroup.LayoutParams.MATCH_PARENT));

        WebSettings s = web.getSettings();
        s.setJavaScriptEnabled(true);
        s.setDomStorageEnabled(true);
        s.setDatabaseEnabled(true);
        s.setAllowFileAccess(false);
        s.setAllowContentAccess(false);
        s.setLoadWithOverviewMode(true);
        s.setUseWideViewPort(true);
        s.setSupportZoom(false);
        s.setBuiltInZoomControls(false);
        s.setMediaPlaybackRequiresUserGesture(false);

        if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.KITKAT) {
            WebView.setWebContentsDebuggingEnabled(true);
        }

        // M571：版本升级后首次启动清 WebView 缓存（含脚本代码缓存）。
        // 升版后沿用旧缓存是混合 App 白屏的常见来源（旧脚本/旧 HTML 与新包混用）。
        // 只清 HTTP/代码缓存，不动 localStorage（用户的草稿数据）。
        try {
            int vc = getPackageManager().getPackageInfo(getPackageName(), 0).versionCode;
            int lastVc = getSharedPreferences(PREF, MODE_PRIVATE).getInt("lastVersionCode", -1);
            if (lastVc != vc) {
                getSharedPreferences(PREF, MODE_PRIVATE).edit().putInt("lastVersionCode", vc).apply();
                web.clearCache(true);
                note("版本变化 " + lastVc + " -> " + vc + "，已清理 WebView 缓存");
            }
        } catch (Exception e) {
            note("版本缓存检查失败 " + e);
        }

        web.setWebViewClient(new WebViewClient() {
            @Override
            public WebResourceResponse shouldInterceptRequest(WebView view, WebResourceRequest req) {
                return serve(req.getUrl());
            }

            @Override
            public void onReceivedError(WebView view, WebResourceRequest req,
                                        android.webkit.WebResourceError err) {
                note("LOAD ERROR " + req.getUrl() + " -> " + err.getDescription());
            }

            // M570：渲染进程崩了（系统杀 WebView 渲染进程，页面瞬间变空白）。
            // 自动 recreate 一次；再崩不再 recreate（防循环），把诊断显示出来。
            @Override
            public boolean onRenderProcessGone(WebView view, android.webkit.RenderProcessGoneDetail detail) {
                boolean crashed = detail != null && detail.didCrash();
                webCrashCount++;
                note("RENDER PROCESS GONE crashed=" + crashed + " count=" + webCrashCount);
                if (webCrashCount <= 1) {
                    recreate();
                } else {
                    showDiag("WebView 渲染进程崩溃且自动恢复失败，请重启应用再试");
                }
                return true; // 已处理，系统不再回收本进程
            }

            @Override
            public void onPageFinished(WebView view, String url) {
                setupAiPort();
                // 页面渲染完还是一片空白时，把诊断信息直接显示出来。
                // 查两次：load 事件可能早于 React hydration，只查一次会误报。
                probe(0);
                view.postDelayed(() -> probe(1500), 1500);
            }

            private void probe(int delayOrFlag) {
                if (web == null) return;
                web.evaluateJavascript(
                        "(function(){try{"
                                + "var b=document.body;"
                                + "var t=b?b.innerText.trim():'';"
                                + "var ok=!!document.querySelector('.axv-phone, .axv-stage, .axv-editor, .axv-home');"
                                + "var js=document.querySelectorAll('script').length;"
                                + "return (ok?1:0)+'|'+t.length+'|'+(document.title||'')+'|'+js;"
                                + "}catch(e){return '-2|-2|'+e.message+'|0';}})()",
                        value -> {
                            String v = value == null ? "" : value.replace("\"", "");
                            String[] parts = v.split("\\|");
                            boolean rendered = parts.length > 0 && "1".equals(parts[0].trim());
                            // M413：第二段是 innerText 长度——内容不止一屏文字量就不算白屏，
                            // 选择器只是辅助信号（M412 首页换了根节点 class，旧哨点会误报）
                            int textLen = 0;
                            try { if (parts.length > 1) textLen = Integer.parseInt(parts[1].trim()); } catch (Exception ignored) { }
                            note("probe(" + delayOrFlag + "): " + v);
                            if (!rendered && textLen < 60 && delayOrFlag != 0) {
                                dumpBlank(v);
                            }
                        });
            }

            /** M572：白屏现场转储（到底剩了什么 DOM）+ 自动重载一次（防死循环） */
        private void dumpBlank(String probeValue) {
            if (web == null) return;
            web.evaluateJavascript(
                    "(function(){try{var b=document.body,err=document.getElementById('axv-js-err');"
                            + "var a=['href='+location.href,'state='+document.readyState,"
                            + "'h='+(b?b.scrollHeight:-1),'vis='+document.visibilityState,"
                            + "'err='+(err?err.textContent.slice(0,300):'none'),"
                            + "'DOM='+(b?b.innerHTML.slice(0,500):'')];"
                            + "return a.join(' | ');}catch(e){return 'dump-err '+e.message;}})()",
                    dump -> {
                        String d = dump == null ? "" : dump.replace("\\n", " ").replace("\\\"", "'");
                        note("BLANK DUMP: " + d);
                        if (!blankAutoReloaded) {
                            blankAutoReloaded = true;
                            note("检测到白屏，自动重载一次");
                            web.reload();
                        } else {
                            showDiag("编辑器没有渲染出来（" + probeValue + "）");
                        }
                    });
            }
        });

        web.setWebChromeClient(new WebChromeClient() {
            @Override
            public boolean onConsoleMessage(ConsoleMessage m) {
                String line = m.message() + " @" + m.sourceId() + ":" + m.lineNumber();
                Log.d(TAG, "console: " + line);
                note(line);
                return true;
            }

            @Override
            public boolean onShowFileChooser(WebView view, ValueCallback<Uri[]> cb,
                                             FileChooserParams params) {
                if (fileCallback != null) fileCallback.onReceiveValue(null);
                fileCallback = cb;
                try {
                    Intent i = new Intent(Intent.ACTION_GET_CONTENT);
                    i.addCategory(Intent.CATEGORY_OPENABLE);
                    i.setType("*/*");
                    startActivityForResult(Intent.createChooser(i, "选择 XML 文件"), REQ_FILE);
                    return true;
                } catch (Exception e) {
                    fileCallback = null;
                    return false;
                }
            }
        });

        diag = new TextView(this);
        diag.setTextSize(TypedValue.COMPLEX_UNIT_SP, 11);
        diag.setTextColor(Color.parseColor("#B3261E"));
        diag.setBackgroundColor(Color.parseColor("#FFF8F7"));
        diag.setPadding(24, 24, 24, 24);
        diag.setGravity(Gravity.TOP | Gravity.START);
        diag.setTextIsSelectable(true);

        // 只在 onCreate 里包一次 ScrollView，showDiag 只改文字/显隐。
        // （之前每次 showDiag 都新建 ScrollView 加 diag，diag 还挂在旧父级上 → 直接崩）
        diagScroll = new ScrollView(this);        diagScroll.addView(diag, new FrameLayout.LayoutParams(
                ViewGroup.LayoutParams.MATCH_PARENT, ViewGroup.LayoutParams.WRAP_CONTENT));
        diagScroll.setVisibility(android.view.View.GONE);

        root.addView(web);
        root.addView(diagScroll, new FrameLayout.LayoutParams(
                ViewGroup.LayoutParams.MATCH_PARENT, ViewGroup.LayoutParams.MATCH_PARENT));
        setContentView(root);

        // 原生保存桥：网页里的导出走这里，不再靠 blob 下载（WebView 不支持）
        SharedPreferences sp = getSharedPreferences(PREF, MODE_PRIVATE);
        String savedTree = sp.getString("tree", null);
        if (savedTree != null) {
            try {
                treeUri = Uri.parse(savedTree);
            } catch (Throwable ignored) {
            }
        }
        web.addJavascriptInterface(bridge = new Bridge(), "AxvNative");

        String crash = readLastCrash();
        if (crash != null) {
            note("=== 上次崩溃 ===\n" + crash);
            showDiag("上次启动崩溃了，下面是堆栈");
            return;
        }

        if (!assetExists("xml/index.html")) {
            showDiag("APK 内缺少 www/xml/index.html");
            return;
        }
        web.loadUrl(HOST + "/xml/");
        registerRuntimeLogReceiver();
    }

    /* ===== M288：接收「被打出来的 App」广播的运行日志 → 灌进编辑器抽屉「运行日志」tab ===== */
    private static final String ACTION_RUNTIME_LOG = "com.jiji.axv.RUNTIME_LOG";
    private BroadcastReceiver runtimeLogRx;

    private void registerRuntimeLogReceiver() {
        if (runtimeLogRx != null) {
            return;
        }
        runtimeLogRx = new BroadcastReceiver() {
            @Override
            public void onReceive(Context c, Intent it) {
                if (it == null || !ACTION_RUNTIME_LOG.equals(it.getAction())) {
                    return;
                }
                final String line = it.getStringExtra("line");
                if (line == null || line.length() == 0) {
                    return;
                }
                String js;
                try {
                    JSONObject o = new JSONObject();
                    o.put("appPkg", it.getStringExtra("appPkg") == null ? "" : it.getStringExtra("appPkg"));
                    o.put("line", line);
                    o.put("level", it.getStringExtra("level") == null ? "log" : it.getStringExtra("level"));
                    long ts = it.getLongExtra("ts", 0L);
                    o.put("ts", ts > 0 ? ts : System.currentTimeMillis());
                    js = "window.__axvRuntimeLog && window.__axvRuntimeLog(" + JSONObject.quote(o.toString()) + ");";
                } catch (Exception e) {
                    return;
                }
                final String jsFinal = js;
                if (web != null) {
                    web.post(() -> web.evaluateJavascript(jsFinal, null));
                }
            }
        };
        IntentFilter f = new IntentFilter(ACTION_RUNTIME_LOG);
        try {
            if (Build.VERSION.SDK_INT >= 33) {
                // Android 13+：动态注册非系统广播必须显式声明导出（日志来自别的 App）
                registerReceiver(runtimeLogRx, f, Context.RECEIVER_EXPORTED);
            } else {
                registerReceiver(runtimeLogRx, f);
            }
        } catch (Throwable t) {
            android.util.Log.w("AxvLogRx", "register failed: " + t);
            runtimeLogRx = null;
        }
    }

    /**
     * M32c：建一条 AI 专用 WebMessagePort 通道。
     * 为什么：addJavascriptInterface 的对象会在 WebView 重载/渲染进程重启后从注册表掉丢，
     * 调用时报「Java bridge method can't be invoked on a non-injected object」。
     * WebMessagePort 是独立通道（API 23+），页面重载后重建一条即可，不碰那个注册表。
     * 每次 onPageFinished 重建（旧 port 直接丢弃）。
     */
    private void setupAiPort() {
        if (Build.VERSION.SDK_INT < 23 || web == null) return;
        try {
            android.webkit.WebMessagePort[] ch = web.createWebMessageChannel();
            final android.webkit.WebMessagePort mine = ch[0];
            android.webkit.WebMessagePort theirs = ch[1];
            aiPortOk = false;
            mine.setWebMessageCallback(new android.webkit.WebMessagePort.WebMessageCallback() {
                @Override
                public void onMessage(android.webkit.WebMessagePort port, android.webkit.WebMessage message) {
                    String data = message.getData();
                    if (bridge != null) bridge.handleAiWebMessage(data);
                }
            });
            aiPort = mine;
            // targetOrigin 只能是 scheme://host[:port]，带路径会被当非法 origin 直接丢掉
            web.postWebMessage(new android.webkit.WebMessage("axv-ai-init",
                    new android.webkit.WebMessagePort[]{theirs}), Uri.parse(HOST));
        } catch (Throwable t) {
            Log.e(TAG, "setupAiPort", t);
            aiPort = null;
        }
    }

    /** getAssets() 读 zip 失败会直接崩进程；包一层，把异常显示在屏幕上 */
    private boolean assetExists(String path) {
        try {
            InputStream is = getAssets().open(ASSET_ROOT + "/" + path);
            if (is != null) is.close();
            return true;
        } catch (Throwable t) {
            note("getAssets().open 异常: " + t);
            return false;
        }
    }

    private void note(String line) {
        if (logs.length() > 12000) logs.delete(0, logs.length() - 8000);
        logs.append(line).append('\n');
    }

    private void showDiag(String reason) {
        runOnUiThread(() -> {
            StringBuilder sb = new StringBuilder();
            sb.append(reason).append("\n\n");
            sb.append("Android ").append(Build.VERSION.RELEASE)
                    .append(" (API ").append(Build.VERSION.SDK_INT).append(")\n");
            sb.append("WebView: ").append(webViewVersion()).append("\n");
            sb.append("网页: ").append(web.getUrl()).append("\n\n");
            sb.append("--- 日志 ---\n");
            sb.append(logs.length() == 0 ? "(无)" : logs.toString());
            diag.setText(sb.toString());
            diagScroll.setVisibility(android.view.View.VISIBLE);
            diagScroll.bringToFront();
        });
    }

    private String webViewVersion() {
        try {
            if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.O) {
                android.content.pm.PackageInfo pi = android.webkit.WebView.getCurrentWebViewPackage();
                return pi == null ? "未知" : pi.packageName + " " + pi.versionName;
            }
        } catch (Throwable ignored) {
        }
        return WebSettings.getDefaultUserAgent(this);
    }

    @Override
    protected void onActivityResult(int req, int res, Intent data) {
        if (req == REQ_TREE) {
            if (res == RESULT_OK && data != null && data.getData() != null) {
                treeUri = data.getData();
                int flags = data.getFlags() & (Intent.FLAG_GRANT_READ_URI_PERMISSION
                        | Intent.FLAG_GRANT_WRITE_URI_PERMISSION);
                try {
                    getContentResolver().takePersistableUriPermission(treeUri, flags);
                } catch (Throwable t) {
                    Log.w(TAG, "takePersistableUriPermission 失败: " + t);
                }
                getSharedPreferences(PREF, MODE_PRIVATE).edit()
                        .putString("tree", treeUri.toString()).apply();
                toast("工作目录：" + workspaceLabel());
            }
            return;
        }
        if (req == REQ_SAVE_TREE) {
            String json = pendingBundleJson;
            pendingBundleJson = null;
            if (res != RESULT_OK || data == null || data.getData() == null) {
                notifySaved("{\"ok\":false,\"canceled\":true,\"reason\":\"已取消\"}");
                return;
            }
            Uri target = data.getData();
            int flags = data.getFlags() & (Intent.FLAG_GRANT_READ_URI_PERMISSION
                    | Intent.FLAG_GRANT_WRITE_URI_PERMISSION);
            try {
                getContentResolver().takePersistableUriPermission(target, flags);
            } catch (Throwable ignored) {
            }
            try {
                org.json.JSONArray files = new org.json.JSONArray(json == null ? "[]" : json);
                org.json.JSONArray saved = new org.json.JSONArray();
                writeBundleToTree(target, files, saved);
                String label;
                try {
                    String id = DocumentsContract.getTreeDocumentId(target);
                    int slash = id.lastIndexOf(':');
                    label = slash >= 0 ? id.substring(slash + 1) : id;
                } catch (Throwable t) {
                    label = "所选文件夹";
                }
                toast("已保存 " + saved.length() + " 个文件到 " + label);
                notifySaved("{\"ok\":true,\"label\":\"" + esc(label) + "\",\"count\":" + saved.length() + "}");
            } catch (Throwable t) {
                Log.e(TAG, "saveBundle write fail", t);
                notifySaved("{\"ok\":false,\"reason\":\"" + esc(t.getMessage()) + "\"}");
            }
            return;
        }
        if (req == REQ_APK) {
            final Uri picked = (res == RESULT_OK && data != null) ? data.getData() : null;
            if (picked == null) {
                evalJsOnUi("window.__axvPickedApk && window.__axvPickedApk('' , 'err:canceled')");
                return;
            }
            new Thread(() -> {
                try {
                    File dir = new File(getCacheDir(), "import");
                    dir.mkdirs();
                    File dest = new File(dir, "apked.apk");
                    InputStream is = getContentResolver().openInputStream(picked);
                    OutputStream os = new FileOutputStream(dest);
                    try {
                        byte[] buf = new byte[64 * 1024];
                        int n;
                        while ((n = is.read(buf)) > 0) os.write(buf, 0, n);
                    } finally {
                        is.close();
                        os.close();
                    }
                    String name = dest.getName();
                    String js = "window.__axvPickedApk && window.__axvPickedApk(" + JSONObject.quote(dest.getAbsolutePath())
                            + "," + JSONObject.quote("ok:" + name) + ");";
                    evalJsOnUi(js);
                } catch (Throwable t) {
                    String js = "window.__axvPickedApk && window.__axvPickedApk(''," + JSONObject.quote("err:" + t.getMessage()) + ");";
                    evalJsOnUi(js);
                }
            }).start();
            return;
        }
        if (req == REQ_FILE) {
            Uri[] out = null;
            if (res == RESULT_OK && data != null && data.getData() != null) {
                out = new Uri[] { data.getData() };
            }
            if (fileCallback != null) {
                fileCallback.onReceiveValue(out);
                fileCallback = null;
            }
            return;
        }
        super.onActivityResult(req, res, data);
    }

    /** 把未捕获异常的堆栈写到私有目录，下次启动直接显示（没 adb 也能定位闪退） */
    private void installCrashHandler() {
        final Thread.UncaughtExceptionHandler prev = Thread.getDefaultUncaughtExceptionHandler();
        Thread.setDefaultUncaughtExceptionHandler((t, e) -> {
            try {
                java.io.StringWriter sw = new java.io.StringWriter();
                e.printStackTrace(new java.io.PrintWriter(sw));
                try (java.io.FileWriter w = new java.io.FileWriter(
                        new java.io.File(getFilesDir(), "last_crash.txt"))) {
                    w.write("thread: " + t.getName() + "\n" + sw);
                }
            } catch (Throwable ignored) {
            }
            if (prev != null) prev.uncaughtException(t, e);
        });
    }

    private String readLastCrash() {
        try {
            java.io.File f = new java.io.File(getFilesDir(), "last_crash.txt");
            if (!f.exists()) return null;
            byte[] b = new byte[(int) f.length()];
            try (java.io.FileInputStream in = new java.io.FileInputStream(f)) {
                int off = 0, n;
                while (off < b.length && (n = in.read(b, off, b.length - off)) > 0) off += n;
            }
            f.delete();
            return new String(b, "UTF-8");
        } catch (Throwable t) {
            return null;
        }
    }

    /** M46：文件操作回调（放在 MainActivity 顶层，Bridge 是内部类，不能声明静态成员） */
    private interface FileOp { String run(String abs) throws Exception; }
    private interface FileOp2 { String run(String a, String b) throws Exception; }

    /** JS 桥：网页通过 window.AxvNative 调用 */
    public class Bridge {
        /** M550：代码编辑器聚焦时把 WebView 原生选择工具栏压掉（否则左耳会弹系统的 粘贴/全选/网页搜索） */
        @JavascriptInterface
        public void setSelectionToolbarSuppressed(boolean on) {
            suppressActionMode = on;
        }
        /** M154：真机渲染——把编辑器里的 xml + 资源用设备上的 aapt2 现场编译成资源包，
         *  再交给 PreviewActivity 用 ResourcesLoader 挂载、LayoutInflater 真渲染。
         *  JS 侧通过 window.__axvRender(id, json) 拿结果（异步，不堵 JS 线程）。 */
        @JavascriptInterface
        public void renderReal(String id, String payloadJson) {
            new Thread(() -> {
                String out;
                try {
                    out = buildRenderApk(payloadJson);
                } catch (Throwable t) {
                    Log.e(TAG, "renderReal fail", t);
                    StringWriter sw = new StringWriter();
                    t.printStackTrace(new PrintWriter(sw));
                    String path = writeRenderLog("render-crash", payloadJson, 0, new StringBuilder(), "异常: " + t);
                    out = "{\"ok\":false,\"logFile\":" + quote(path) + ",\"log\":" + quote(sw.toString()) + "}";
                }
                final String json = out;
                runOnUiThread(() -> {
                    if (web == null) return;
                    web.evaluateJavascript(
                            "window.__axvRender(" + quote(id) + "," + quote(json) + ")", null);
                });
            }, "axv-render").start();
        }

        @JavascriptInterface
        public void openThemePreview(String presetId, String parent, String paletteJson, String kind, String featuresJson) {
            // M320：主题面板点「预览」→ 跳专用 ThemePreviewActivity，代码里 setTheme 加载选中主题样式
            // M321：kind=dialog 时该页会真弹 Dialog（而不是给 Activity 套对话框主题）
            // M324：featuresJson 携带 {noActionBar,fullscreen,dialogStyle}，预览页据此控制窗口 + 弹窗风格
            runOnUiThread(() -> {
                try {
                    Intent it = new Intent(MainActivity.this, ThemePreviewActivity.class);
                    it.putExtra("presetId", presetId == null ? "" : presetId);
                    it.putExtra("parent", parent == null ? "" : parent);
                    it.putExtra("palette", paletteJson == null ? "" : paletteJson);
                    it.putExtra("kind", kind == null ? "activity" : kind);
                    it.putExtra("features", featuresJson == null ? "" : featuresJson);
                    startActivity(it);
                } catch (Throwable t) {
                    Log.e(TAG, "openThemePreview fail", t);
                    toast("打开主题预览失败: " + t.getMessage());
                }
            });
        }

        @JavascriptInterface
        public String saveFile(String name, String mime, String base64) {
            try {
                byte[] data = Base64.decode(base64, Base64.DEFAULT);
                String where = writeToWorkspace(name, mime == null || mime.isEmpty() ? "application/octet-stream" : mime, data);
                toast("已保存：" + where);
                return "ok:" + where;
            } catch (Throwable t) {
                Log.e(TAG, "save fail", t);
                toast("保存失败：" + t.getMessage());
                return "err:" + t;
            }
        }

        /** M21：把文本写回原路径（content:// 或默认目录内的绝对路径） */
        @JavascriptInterface
        public String writeText(String target, String base64) {
            try {
                byte[] data = Base64.decode(base64, Base64.DEFAULT);
                if (target == null) return "err:target 为空";
                if (target.startsWith("content://")) {
                    try (OutputStream os = getContentResolver().openOutputStream(Uri.parse(target), "wt")) {
                        if (os == null) return "err:无法打开输出流";
                        os.write(data);
                    }
                    return "ok:" + target;
                }
                File f = new File(target);
                String canon = f.getCanonicalPath();
                // M337：放开到 allowedRoots（含 /AndroidUIIDE/libs 本地库目录，手动 URL 下载存本地库要走这里）
                if (!underAllowedRoots(canon)) return "err:超出工作目录";
                File parent = f.getParentFile();
                if (parent != null && !parent.exists()) parent.mkdirs();
                try (OutputStream os = new FileOutputStream(f)) {
                    os.write(data);
                }
                return "ok:" + canon;
            } catch (Throwable t) {
                Log.e(TAG, "writeText fail", t);
                return "err:" + t;
            }
        }

        /** M21：另存整包 —— 弹系统文件夹选择器（可新建文件夹），
         *  然后把 layout/drawable/values 一起写进去；完成后回调 JS：AxvNativeSaved(json) */
        @JavascriptInterface
        public void saveBundle(String name, String filesJson) {
            runOnUiThread(() -> startSaveBundle(name, filesJson));
        }

        /** M192：一键打包成可安装 APK（资源 + 壳 dex + apksig 签名）。返回 JSON 字符串 */
        @JavascriptInterface
        public String buildInstallApk(String payloadJson) {
            return MainActivity.this.buildInstallApk(payloadJson);
        }

        /** M192：异步版（打包要几秒，不能堵 JS 线程）→ window.__axvBuildApk(id, resultJson) */
        @JavascriptInterface
        public void buildInstallApkAsync(final String id, final String payloadJson) {
            new Thread(() -> {
                final String res = MainActivity.this.buildInstallApk(payloadJson);
                final String js = "window.__axvBuildApk && window.__axvBuildApk(" + JSONObject.quote(id) + ","
                        + JSONObject.quote(res) + ");";
                if (web != null) web.post(() -> web.evaluateJavascript(js, null));
            }).start();
        }

        /** M405：debug 运行·编译步（异步）→ window.__axvDebugCompile(id, resultJson) */
        @JavascriptInterface
        public void debugCompileToDexAsync(final String id, final String payloadJson) {
            new Thread(() -> {
                final String res = MainActivity.this.debugCompileToDex(payloadJson);
                final String js = "window.__axvDebugCompile && window.__axvDebugCompile(" + JSONObject.quote(id) + ","
                        + JSONObject.quote(res) + ");";
                MainActivity.this.evalJsOnUi(js);
            }).start();
        }

        /** M405：debug 运行·执行步（异步）→ window.__axvDebugRun(id, resultJson) */
        @JavascriptInterface
        public void debugRunAsync(final String id, final String payloadJson) {
            new Thread(() -> {
                final String res = MainActivity.this.debugRun(payloadJson);
                final String js = "window.__axvDebugRun && window.__axvDebugRun(" + JSONObject.quote(id) + ","
                        + JSONObject.quote(res) + ");";
                MainActivity.this.evalJsOnUi(js);
            }).start();
        }

        /** M192：调系统安装器装刚打出来的包 */
        @JavascriptInterface
        public void installApk(String path) {
            MainActivity.this.installApkFromProject(path);
        }

        /** M197：把刚打出来的 APK 分享出去（微信/QQ/邮件/蓝牙…） */
        @JavascriptInterface
        public void shareApk(String path) {
            MainActivity.this.shareApkFromProject(path);
        }

        // ===================== M228 插件：编译器按需下载 =====================

        /** M212：导入 APK 选择器（选中后把 apk 拷进 cache，再回话 window.__axvPickedApk(path, result)） */
        @JavascriptInterface
        public void pickApk() {
            MainActivity.this.runOnUiThread(() -> MainActivity.this.pickApkFile());
        }

        /** M212：列出 APK 里的条目（JSON 数组 [{name,size}]） */
        @JavascriptInterface
        public String listApkEntries(String apkPath) {
            return MainActivity.this.listApkEntries(apkPath);
        }

        /** M212：异步重打包（换资源 + 重签名）→ window.__axvRepackApk(id, resultJson) */
        @JavascriptInterface
        public void repackApkAsync(String id, String payloadJson) {
            new Thread(() -> {
                final String res = MainActivity.this.repackApk(payloadJson);
                final String js = "window.__axvRepackApk && window.__axvRepackApk(" + JSONObject.quote(id) + ","
                        + JSONObject.quote(res) + ");";
                MainActivity.this.evalJsOnUi(js);
            }).start();
        }

        /** M191：在设备上生成 release 签名用的 keystore（PKCS#12）。
         *  path 必须落在默认工作目录内（与 writeText 同一道护栏）。
         *  返回 "ok:<字节数>" / "err:<原因>" */
        @JavascriptInterface
        public String makeKeystore(String path, String alias, String password, String cn, String org, int years) {
            try {
                if (path == null || path.trim().isEmpty()) return "err:路径为空";
                File f = new File(path.trim());
                String base = defaultDir().getCanonicalPath();
                String canon = f.getCanonicalPath();
                // M384：带分隔符判断——只用 startsWith 会把 /sdcard/AndroidUIIDE2 这类同级目录也放进来
                if (!canon.equals(base) && !canon.startsWith(base + File.separator)) return "err:只能写在项目目录里";
                long n = KeystoreMaker.make(canon, alias, password, cn, org, years);
                return "ok:" + n;
            } catch (Throwable t) {
                String m = t.getMessage();
                return "err:" + (m == null ? t.getClass().getSimpleName() : m);
            }
        }

        /** M331：原生下载库文件（多镜像兜底）。urlsJson 是候选 URL 的 JSON 数组，逐个试，
         *  成功写到 destAbs 并返回 "ok:<字节数>@<url>"；全失败返回 "err:<最后错误>"。
         *  destAbs 必须在项目目录内（同 writeText 护栏）。同步执行（用户单点触发，超时受控）。 */
        @JavascriptInterface
        public String downloadLib(String urlsJson, String destAbs) {
            try {
                if (urlsJson == null || destAbs == null || destAbs.isEmpty()) return "err:参数空";
                // M384：目标路径不接受上跳——防止项目内容（build.gradle 坐标/扫描结果）把落盘位置带出去。
                // 注意 M332 是故意不限制目录（项目 libs 可能在 SAF 任意路径），但「..」没有正当用途。
                if (destAbs.contains("..")) return "err:目标路径不合法（含 ..）";
                // M385：系统目录/其它应用私有目录/本应用私有目录一律不写
                {
                    String canonDest = new File(destAbs).getCanonicalPath();
                    if (isForbiddenWriteTarget(canonDest)) return "err:目标路径不合法（受保护目录）";
                }
                File f = new File(destAbs);
                // M332：不限制必须在工作目录（项目 libs 可能在 SAF/全文件访问的任意路径）
                java.util.List<String> urls = jsonUrlList(urlsJson);
                if (urls.isEmpty()) urls.add(urlsJson.trim());
                File dest = ensureDir(f);
                if (dest == null) {
                    // M333：项目 libs 路径写不了，退到应用自己的可写目录，让下载至少能成
                    File fb = new File(getExternalFilesDir(null), "axv-libs");
                    try { fb.mkdirs(); } catch (Throwable ignore) {}
                    dest = new File(fb, f.getName());
                }
                byte[] data = null;
                String goodUrl = null;
                String lastNet = "";
                for (String u : urls) {
                    if (u == null || u.isEmpty()) continue;
                    try {
                        java.net.HttpURLConnection conn = (java.net.HttpURLConnection) new java.net.URL(u).openConnection();
                        conn.setConnectTimeout(12000);
                        conn.setReadTimeout(60000);
                        conn.setInstanceFollowRedirects(true);
                        int code = conn.getResponseCode();
                        if (code < 200 || code >= 300) {
                            lastNet = u + " HTTP " + code;
                            conn.disconnect();
                            continue;
                        }
                        try (java.io.InputStream in = conn.getInputStream()) {
                            java.io.ByteArrayOutputStream bos = new java.io.ByteArrayOutputStream();
                            byte[] buf = new byte[8192];
                            int r;
                            while ((r = in.read(buf)) != -1) bos.write(buf, 0, r);
                            data = bos.toByteArray();
                        }
                        conn.disconnect();
                        if (data.length < 512) { lastNet = u + " 内容过小(" + data.length + ")"; data = null; continue; }
                        goodUrl = u;
                        break;
                    } catch (Throwable t) {
                        lastNet = u + " " + (t.getMessage() == null ? t.getClass().getSimpleName() : t.getMessage());
                        data = null;
                    }
                }
                if (data == null) return "err:全部源都试了→" + lastNet;
                // 写文件（目标或 fallback）
                File wf = dest;
                try {
                    wf.getParentFile().mkdirs();
                    try (java.io.OutputStream out = new java.io.BufferedOutputStream(new java.io.FileOutputStream(wf))) {
                        out.write(data);
                    }
                } catch (Throwable wt) {
                    // 再退到 cache 目录
                    try {
                        File cf = new File(getCacheDir(), "axv-libs");
                        cf.mkdirs();
                        wf = new File(cf, f.getName());
                        try (java.io.OutputStream out = new java.io.BufferedOutputStream(new java.io.FileOutputStream(wf))) {
                            out.write(data);
                        }
                    } catch (Throwable wt2) {
                        return "err:下载成功(" + data.length + " 字节，" + goodUrl + ")但写入失败→" + (wt2.getMessage() == null ? wt2.getClass().getSimpleName() : wt2.getMessage());
                    }
                }
                boolean fellBack = !wf.getAbsolutePath().equals(f.getAbsolutePath());
                return "ok:" + data.length + "@" + goodUrl + "@" + wf.getAbsolutePath() + (fellBack ? "@fallback" : "");
            } catch (Throwable t) {
                String m = t.getMessage();
                return "err:" + (m == null ? t.getClass().getSimpleName() : m);
            }
        }

        /* ===== M357：系统下载器（DownloadManager，后台/切页不中断/系统通知）+ 原生 ProgressDialog ===== */

        /** M357：交给系统 DownloadManager 下载。urlsJson=候选镜像数组（换源由 JS 逐个重试）；name=目标文件名；
         *  destDir=目标目录（绝对路径，共享库 /AndroidUIIDE/libs）。快返回 jobId，下载在后台跑。
         *  返回 "ok:<jobId>" / "err:no-permission" / "err:<原因>"。
         *  注意：本方法只在 Android native 桥上有；浏览器模式 JS 自己走 a[download]，不会调到这里。 */
        @JavascriptInterface
        public String systemDownload(String urlsJson, String name, String destDir) {
            try {
                if (name == null || name.isEmpty() || destDir == null || destDir.isEmpty()) return "err:参数空";
                if (!hasAllFiles()) return "err:no-permission";
                // M384：文件名必须清洗——name 可能来自 build.gradle 坐标/目录扫描结果（项目内容可被换），
                // 带 / 或 .. 就能配合全文件权限写到任意位置。sanitize 把路径分隔符换成 _。
                String safeName = sanitize(name);
                if (!safeName.equals(name)) name = safeName;
                java.util.List<String> urls = jsonUrlList(urlsJson);
                if (urls.isEmpty()) return "err:无候选 URL";
                File target = new File(new File(destDir), name);
                // M385：目标路径守卫（系统/私有目录不写）
                if (isForbiddenWriteTarget(target.getCanonicalPath())) return "err:目标路径不合法（受保护目录）";
                try { target.getParentFile().mkdirs(); } catch (Throwable ignore) {}
                android.app.DownloadManager dm = (android.app.DownloadManager) getSystemService(android.app.DownloadManager.class);
                if (dm == null) return "err:DownloadManager 不可用";
                android.app.DownloadManager.Request req =
                        new android.app.DownloadManager.Request(android.net.Uri.parse(urls.get(0)));
                req.setDestinationUri(android.net.Uri.fromFile(target));
                req.setTitle(name);
                req.setNotificationVisibility(android.app.DownloadManager.Request.VISIBILITY_VISIBLE);
                req.setAllowedNetworkTypes(android.app.DownloadManager.Request.NETWORK_WIFI | android.app.DownloadManager.Request.NETWORK_MOBILE);
                long id = dm.enqueue(req);
                if (id < 0) return "err:enqueue 失败";
                return "ok:" + id;
            } catch (Throwable t) {
                return "err:" + (t.getMessage() == null ? t.getClass().getSimpleName() : t.getMessage());
            }
        }

        /** M357：查 DownloadManager 下载进度。jobId → JSON {state,cur,total,done,failed}。
         *  state: 0=成功 1=排队 2=运行 3=失败 4=暂停 5=已取消 */
        @JavascriptInterface
        public String downloadProgress(String jobId) {
            JSONObject out = new JSONObject();
            try {
                if (jobId == null || jobId.isEmpty()) { out.put("browser", true); return out.toString(); }
                android.app.DownloadManager dm = (android.app.DownloadManager) getSystemService(android.app.DownloadManager.class);
                if (dm == null) { out.put("error", "DownloadManager 不可用"); return out.toString(); }
                android.app.DownloadManager.Query q = new android.app.DownloadManager.Query();
                q.setFilterById(Long.parseLong(jobId.trim()));
                Cursor c = dm.query(q);
                if (c == null || c.getCount() == 0) { out.put("gone", true); return out.toString(); }
                c.moveToFirst();
                int st = c.getInt(c.getColumnIndexOrThrow(android.app.DownloadManager.COLUMN_STATUS));
                long cur = 0, total = -1;
                int ci = c.getColumnIndexOrThrow(android.app.DownloadManager.COLUMN_BYTES_DOWNLOADED_SO_FAR);
                int ti = c.getColumnIndex(android.app.DownloadManager.COLUMN_TOTAL_SIZE_BYTES);
                if (ci >= 0) cur = c.getLong(ci);
                if (ti >= 0) total = c.getLong(ti);
                c.close();
                out.put("state", st);
                out.put("cur", cur);
                out.put("total", total);
                out.put("done", st == android.app.DownloadManager.STATUS_SUCCESSFUL);
                out.put("failed", st == android.app.DownloadManager.STATUS_FAILED || st == android.app.DownloadManager.STATUS_PAUSED);
                return out.toString();
            } catch (Throwable t) {
                try { out.put("error", t.getMessage() == null ? t.getClass().getSimpleName() : t.getMessage()); } catch (Throwable ignore) {}
                return out.toString();
            }
        }

        /** M357：取消某个 DownloadManager 下载（可选，给「取消下载」按钮用；关 dialog 不取消，下载继续）。 */
        @JavascriptInterface
        public String cancelDownload(String jobId) {
            try {
                if (jobId == null || jobId.isEmpty()) return "ok:none";
                android.app.DownloadManager dm = (android.app.DownloadManager) getSystemService(android.app.DownloadManager.class);
                if (dm == null) return "err:no-dm";
                long[] ids = { Long.parseLong(jobId.trim()) };
                int n = dm.remove(ids);
                return "ok:" + n;
            } catch (Throwable t) { return "err:" + (t.getMessage() == null ? t.getClass().getSimpleName() : t.getMessage()); }
        }

        /* ===== M357：原生 ProgressDialog（打包编译=不可关·成败自动关；下载=可关·后台继续）=====
         *  opKey 区分多个并发操作（构建 / 下载）。showOpProgress 建一个带进度条的 AlertDialog，
         *  setOpProgress 更新文案/百分比，closeOpProgress 关掉。构建类 cancelable=false；下载类 cancelable=true（
         *  关掉只是藏 dialog，DownloadManager 后台照跑 + 系统通知不断）。 */
        private final java.util.Map<String, ProgressDialog> opDialogs = new java.util.concurrent.ConcurrentHashMap<>();

        @JavascriptInterface
        public void showOpProgress(final String opKey, final String title, final String msg, final boolean cancelable) {
            final MainActivity act = MainActivity.this;
            runOnUiThread(() -> {
                try {
                    ProgressDialog old = opDialogs.get(opKey);
                    if (old != null) old.dismiss();
                    ProgressDialog d = new ProgressDialog(act);
                    d.setTitle(title);
                    d.setMessage(msg == null || msg.isEmpty() ? "正在处理…" : msg);
                    d.setCancelable(cancelable);
                    d.setOnCancelListener(null); // cancelable 时用户点掉也不打断后台任务，JS 会 closeOpProgress
                    opDialogs.put(opKey, d);
                    d.show();
                } catch (Throwable t) { Log.e(TAG, "showOpProgress " + opKey, t); }
            });
        }

        @JavascriptInterface
        public void setOpProgress(final String opKey, final int percent, final String msg) {
            final MainActivity act = MainActivity.this;
            runOnUiThread(() -> {
                try {
                    ProgressDialog d = opDialogs.get(opKey);
                    if (d == null) return;
                    if (percent >= 0 && percent <= 100) {
                        d.setProgressStyle(ProgressDialog.STYLE_HORIZONTAL);
                        d.setMax(100);
                        d.setProgress(percent);
                    }
                    if (msg != null && !msg.isEmpty()) d.setMessage(msg);
                } catch (Throwable t) { /* 进度更新失败不阻断任务 */ }
            });
        }

        @JavascriptInterface
        public void closeOpProgress(final String opKey) {
            final MainActivity act = MainActivity.this;
            runOnUiThread(() -> {
                try {
                    ProgressDialog d = opDialogs.remove(opKey);
                    if (d != null) d.dismiss();
                } catch (Throwable t) { Log.e(TAG, "closeOpProgress " + opKey, t); }
            });
        }

        /** 能建父目录就返回目标；建不了返回 null（让调用方走 fallback）。 */
        private File ensureDir(File target) {
            try {
                File p = target.getParentFile();
                if (p != null && !p.exists()) p.mkdirs();
                // 验证可写（touch 一个小探测文件再删）
                File probe = new File(p, ".axvprobe" + System.currentTimeMillis());
                try (java.io.FileOutputStream fos = new java.io.FileOutputStream(probe)) { fos.write(new byte[1]); }
                probe.delete();
                return target;
            } catch (Throwable t) {
                return null;
            }
        }

        /** 解析候选 URL 数组：容错（兼容直接给单串）。返回纯列表，不抛异常。 */
        private java.util.List<String> jsonUrlList(String urlsJson) {
            java.util.List<String> out = new java.util.ArrayList<>();
            if (urlsJson == null) return out;
            String s = urlsJson.trim();
            if (s.startsWith("[")) {
                // 手动解析简单字符串数组（避免 JSONArray API 差异）
                String inner = s.substring(1, s.lastIndexOf(']') > 0 ? s.lastIndexOf(']') : s.length());
                for (String part : inner.split(",")) {
                    String v = part.trim();
                    if (v.length() >= 2 && v.startsWith("\"") && v.endsWith("\"")) v = v.substring(1, v.length() - 1);
                    if (!v.isEmpty()) out.add(v);
                }
            } else {
                out.add(s);
            }
            return out;
        }

        @JavascriptInterface
        public String getWorkspace() {
            return workspaceLabel();
        }

        /** JS 侧复制文本（WebView 的 navigator.clipboard 不可靠，走原生 ClipboardManager） */
        @JavascriptInterface
        public String copyText(String text) {
            try {
                runOnUiThread(() -> {
                    try {
                        if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.HONEYCOMB) {
                            android.content.ClipData d = android.content.ClipData
                                    .newPlainText("axv", text == null ? "" : text);
                            android.content.ClipboardManager cm =
                                    (android.content.ClipboardManager) getSystemService(android.content.Context.CLIPBOARD_SERVICE);
                            if (cm == null) throw new IOException("ClipboardManager 为空");
                            cm.setPrimaryClip(d);
                        } else {
                            android.text.ClipboardManager cm =
                                    (android.text.ClipboardManager) getSystemService(android.content.Context.CLIPBOARD_SERVICE);
                            if (cm == null) throw new IOException("ClipboardManager 为空");
                            cm.setText(text == null ? "" : text);
                        }
                    } catch (Throwable t) {
                        Log.w(TAG, "copy fail", t);
                    }
                });
                return "ok";
            } catch (Throwable t) {
                Log.e(TAG, "copyText", t);
                return "err:" + t;
            }
        }

        /** JS 侧读取剪贴板文本（WebView 的 navigator.clipboard.readText 在 APK 壳里拿不到，
         *  必须走原生 ClipboardManager；Android 10+ 要求应用在前台，用户点菜单时满足）。
         *  返回纯文本；剪贴板为空/无权限返回空串（JS 侧会继续降级）。 */
        @JavascriptInterface
        public String readClipboard() {
            try {
                android.content.ClipboardManager cm =
                        (android.content.ClipboardManager) getSystemService(android.content.Context.CLIPBOARD_SERVICE);
                if (cm == null || !cm.hasPrimaryClip()) return "";
                android.content.ClipData clip = cm.getPrimaryClip();
                if (clip == null || clip.getItemCount() == 0) return "";
                CharSequence cs = clip.getItemAt(0).coerceToText(MainActivity.this);
                return cs == null ? "" : cs.toString();
            } catch (Throwable t) {
                Log.e(TAG, "readClipboard", t);
                return "";
            }
        }

        @JavascriptInterface
        public void pickWorkspace() {
            runOnUiThread(MainActivity.this::chooseTree);
        }

        /** M19：触觉反馈。type 取值：long(30ms 长按) / toggle(15ms 开关·勾选·单选) / none。
         *  没有震动马达的设备静默忽略。在 JS 桥线程调用，需要自己切 UI 线程。 */
        @JavascriptInterface
        public void haptic(String type) {
            try {
                long ms = "long".equals(type) ? 30L : "toggle".equals(type) ? 15L : 0L;
                if (ms <= 0 || Build.VERSION.SDK_INT < Build.VERSION_CODES.O) return;
                android.view.View v = root;
                if (v == null || !v.isAttachedToWindow()) return;
                // performHapticFeedback 必须在 UI 线程
                runOnUiThread(() -> vibrateMs(ms));
            } catch (Throwable t) {
                Log.w(TAG, "haptic", t);
            }
        }

        /** 精确时长震动。API26+ 用 VibrationEffect 造一个「延迟0、震ms」的波形（最干净，
         *  不触发 deprecation 警告）；24–25 退化成系统标准时长；更低版本静默不震。 */
        private void vibrateMs(long ms) {
            if (Build.VERSION.SDK_INT < 24) return; // minSdk 是 24，这里防御一下
            try {
                android.os.Vibrator v = (android.os.Vibrator) getSystemService(android.content.Context.VIBRATOR_SERVICE);
                if (v == null || !v.hasVibrator()) return;
                if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.O) {
                    v.vibrate(android.os.VibrationEffect.createOneShot(ms, 200));
                } else {
                    // API24/25：createOneShot 也是 26 才有，用 vibrate(long)（deprecated 但可用）
                    v.vibrate(ms);
                }
            } catch (Throwable ignored) {}
        }

        /** 恢复内置默认目录（清掉自选文件夹） */
        @JavascriptInterface
        public void resetWorkspace() {
            runOnUiThread(() -> {
                treeUri = null;
                try {
                    getSharedPreferences(PREF, MODE_PRIVATE).edit().remove("tree").apply();
                } catch (Throwable ignored) {
                }
                toast("已恢复默认目录：AndroidUIIDE/Project");
            });
        }

        /* ===== 工作目录（M16i）===== */

        /** 内置默认工作目录：/AndroidUIIDE/Project（不存在会建出来） */
        @JavascriptInterface
        public String getDefaultWorkspace() {
            try {
                return defaultDir().getAbsolutePath();
            } catch (Throwable t) {
                return "";
            }
        }

        /** 当前生效目录 + 权限状态（JSON） */
        @JavascriptInterface
        public String getWorkspaceInfo() {
            return workspaceInfoJson();
        }

        @JavascriptInterface
        public boolean hasAllFilesAccess() {
            return hasAllFiles();
        }

        /** 申请「所有文件访问权」（默认目录在根下，普通权限读不到） */
        @JavascriptInterface
        public void requestAllFilesAccess() {
            runOnUiThread(MainActivity.this::askAllFiles);
        }

        /** 列工作目录下的项目（JSON：{ok,dir,items:[{name,kind,rel,layoutCount,readable}]}） */
        @JavascriptInterface
        public String listProjects() {
            try {
                return listProjectsJson();
            } catch (Throwable t) {
                Log.e(TAG, "listProjects", t);
                return "{\"ok\":false,\"error\":\"" + t.getMessage() + "\"}";
            }
        }

        /** M30：只列**顶层**项目卡片（不递归整棵树）——面板轮询用这个，避免每个 final 都深扫 */
        @JavascriptInterface
        public String listTopProjects() {
            try {
                return listTopProjectsJson();
            } catch (Throwable t) {
                Log.e(TAG, "listTopProjects", t);
                return "{\"ok\":false,\"error\":\"" + t.getMessage() + "\"}";
            }
        }

        /* ===== M59：性能日志（AndroidUIIDE/log/perf-*.log）=====
         * 为什么要日志文件而不是只在 logcat：手机上看不了 logcat，用户能直接把文件导出来。
         * 全部后台线程 + 有界队列，绝不阻塞 JS / UI 线程。 */
        private static final int LOG_QUEUE_MAX = 2000;
        private static final long LOG_FILE_MAX = 2L * 1024 * 1024;
        private final java.util.ArrayDeque<String> logQueue = new java.util.ArrayDeque<>();
        private volatile boolean logWorkerRunning = false;
        private volatile int logDropped = 0;
        private volatile File logDirCache = null;

        /** JS 端埋点入口：asyncLog(tag, msg)，一行一条，自动带时间戳 */
        @JavascriptInterface
        public void asyncLog(final String tag, final String msg) {
            try {
                String t = new java.text.SimpleDateFormat("HH:mm:ss.SSS", Locale.US).format(new java.util.Date());
                enqueueLog(t + " [" + (tag == null ? "-" : tag) + "] " + (msg == null ? "" : msg));
            } catch (Throwable ignored) {
            }
        }

        /** 立即把内存里 JS 的日志刷出来（导出前调用） */
        @JavascriptInterface
        public String logPath() {
            File f = currentLogFile();
            return f == null ? "" : f.getAbsolutePath();
        }

        /** 清空当天日志（调试用） */
        @JavascriptInterface
        public void clearLog() {
            try {
                File d = logDir();
                if (d == null) return;
                File[] fs = d.listFiles();
                if (fs == null) return;
                for (File f : fs) {
                    if (f.getName().startsWith("perf-")) f.delete();
                }
            } catch (Throwable ignored) {
            }
        }

        private File logDir() {
            if (logDirCache != null) return logDirCache;
            try {
                File base = new File(Environment.getExternalStorageDirectory(), "AndroidUIIDE");
                File d = new File(base, "log");
                if (!d.exists()) d.mkdirs();
                logDirCache = d;
                return d;
            } catch (Throwable t) {
                Log.e(TAG, "logDir", t);
                return null;
            }
        }

        private File currentLogFile() {
            File d = logDir();
            if (d == null) return null;
            String day = new java.text.SimpleDateFormat("yyyyMMdd", Locale.US).format(new java.util.Date());
            for (int i = 1; i <= 99; i++) {
                String nm = i == 1 ? "perf-" + day + ".log" : "perf-" + day + "-" + i + ".log";
                File f = new File(d, nm);
                if (!f.exists() || f.length() < LOG_FILE_MAX) return f;
            }
            return new File(d, "perf-" + day + ".log");
        }

        private void enqueueLog(String line) {
            if (line == null) return;
            synchronized (logQueue) {
                if (logQueue.size() >= LOG_QUEUE_MAX) {
                    logDropped++;
                    return;
                }
                logQueue.addLast(line);
            }
            startLogWorker();
        }

        private void startLogWorker() {
            if (logWorkerRunning) return;
            synchronized (logQueue) {
                if (logWorkerRunning) return;
                logWorkerRunning = true;
            }
            Thread t = new Thread(new Runnable() {
                @Override
                public void run() {
                    StringBuilder sb = new StringBuilder(8192);
                    int n = 0;
                    while (true) {
                        synchronized (logQueue) {
                            String line = logQueue.pollFirst();
                            if (line == null) {
                                logWorkerRunning = false;
                                break;
                            }
                            sb.append(line).append('\n');
                            n++;
                            // 攒一批再写，减少 IO 次数
                            if (n < 64 && logQueue.size() > 0) continue;
                        }
                        flushLog(sb, logDropped);
                        logDropped = 0;
                        sb.setLength(0);
                        n = 0;
                    }
                }
            }, "axv-log");
            t.setDaemon(true);
            t.start();
        }

        private void flushLog(StringBuilder sb, int dropped) {
            if (sb.length() == 0) return;
            File f = currentLogFile();
            if (f == null) return;
            java.io.FileOutputStream out = null;
            try {
                out = new java.io.FileOutputStream(f, true);
                if (dropped > 0) sb.append("(日志队列满，丢弃 ").append(dropped).append(" 条)\n");
                out.write(sb.toString().getBytes("UTF-8"));
                out.flush();
            } catch (Throwable t) {
                Log.e(TAG, "flushLog", t);
            } finally {
                if (out != null) {
                    try {
                        out.close();
                    } catch (Throwable ignored) {
                    }
                }
            }
        }

        /** M56：listProjects 深扫走后台线程（同步版保留给老调用，JS 端有 hasListProjectsAsync 时优先用异步） */
        @JavascriptInterface
        public void listProjectsAsync(final String id) {
            ioAsync(id, new java.util.concurrent.Callable<String>() {
                @Override
                public String call() throws Exception {
                    return listProjectsJson();
                }
            });
        }

        /** M59：列顶层项目 / 工作目录信息 转后台线程（原来同步 JNI 会冻界面） */
        @JavascriptInterface
        public void listTopProjectsAsync(final String id) {
            ioAsync(id, new java.util.concurrent.Callable<String>() {
                @Override
                public String call() throws Exception {
                    return listTopProjectsJson();
                }
            });
        }

        /** M60：顶层项目「快速列表」——只列目录 + 数一层 xml，毫秒级，先出卡片 */
        @JavascriptInterface
        public void listTopProjectsQuickAsync(final String id) {
            ioAsync(id, new java.util.concurrent.Callable<String>() {
                @Override
                public String call() throws Exception {
                    return listTopProjectsQuickJson();
                }
            });
        }

        @JavascriptInterface
        public void getWorkspaceInfoAsync(final String id) {
            ioAsync(id, new java.util.concurrent.Callable<String>() {
                @Override
                public String call() throws Exception {
                    return workspaceInfoJson();
                }
            });
        }

        private String workspaceInfoJson() {
            try {
                JSONObject o = new JSONObject();
                o.put("defaultPath", defaultDir().getAbsolutePath());
                o.put("custom", treeUri != null ? workspaceLabel() : JSONObject.NULL);
                o.put("effective", effectiveLabel());
                o.put("allFiles", hasAllFiles());
                o.put("sdk", Build.VERSION.SDK_INT);
                return o.toString();
            } catch (Throwable t) {
                return "{}";
            }
        }

        /** M33：异步读文件（后台线程，不卡 UI 线程/JS）。结果回调：
         *    window.__axvIo(id, textOrNull)    —— 文本
         *    window.__axvIo(id, base64OrNull)  —— base64
         *    window.__axvIo(id, listDirJson)   —— listDir
         *  为什么：APK 里所有读操作原都是同步 JAN 调用，项目列要读几十个文件，
         *  直接把 JS 线程堵住 → 项目页面一点就卡。 */
        @JavascriptInterface
        public void readTextAsync(final String id, final String target) {
            ioAsync(id, new java.util.concurrent.Callable<String>() {
                @Override
                public String call() throws Exception {
                    return readTextTarget(target);
                }
            });
        }

        @JavascriptInterface
        public void readBase64Async(final String id, final String target) {
            ioAsync(id, new java.util.concurrent.Callable<String>() {
                @Override
                public String call() throws Exception {
                    byte[] bytes = readBytesTarget(target);
                    return bytes == null ? null
                            : android.util.Base64.encodeToString(bytes, android.util.Base64.NO_WRAP);
                }
            });
        }

        @JavascriptInterface
        public void listDirAsync(final String id, final String path) {
            ioAsync(id, new java.util.concurrent.Callable<String>() {
                @Override
                public String call() throws Exception {
                    return listDirJson(path);
                }
            });
        }

        @JavascriptInterface
        public void listDirAsyncCached(final String id, final String path) {
            ioAsync(id, new java.util.concurrent.Callable<String>() {
                @Override
                public String call() throws Exception {
                    return listDirJson(path);
                }
            });
        }

        private void ioAsync(final String id, final java.util.concurrent.Callable<String> job) {
            if (id == null) return;
            Thread t = new Thread(new Runnable() {
                @Override
                public void run() {
                    String out = null;
                    try {
                        out = job.call();
                    } catch (Throwable t) {
                        out = null;
                    }
                    final String js = "window.__axvIo&&window.__axvIo(" + JSONObject.quote(id) + ","
                            + (out == null ? "null" : JSONObject.quote(out)) + ")";
                    aiEval(js);
                }
            }, "axv-io-" + id);
            t.setDaemon(true);
            t.start();
        }

        /** 读文本：支持绝对路径（限默认目录下）或 content:// URI */
        @JavascriptInterface
        public String readText(String target) {
            try {
                return readTextTarget(target);
            } catch (Throwable t) {
                Log.e(TAG, "readText", t);
                return null;
            }
        }

        /** M31h：读二进制（图片图标等）→ base64；同样限默认目录 或 content:// */
        @JavascriptInterface
        public String readBase64(String target) {
            try {
                byte[] bytes = readBytesTarget(target);
                if (bytes == null) return null;
                return android.util.Base64.encodeToString(bytes, android.util.Base64.NO_WRAP);
            } catch (Throwable t) {
                Log.e(TAG, "readBase64", t);
                return null;
            }
        }

        /** M31h：列一层的直接子项（目录 + 文件）→ {"ok":true,"items":[{name,kind,path}]}；
         *  给结构树懒加载用，这样 drawable/mipmap 里的图片也能列出来。同样限默认目录。 */
        @JavascriptInterface
        public String listDir(String path) {
            try {
                return listDirJson(path);
            } catch (Throwable t) {
                Log.e(TAG, "listDir", t);
                return "{\"ok\":false}";
            }
        }

        /* ===== M46：项目树文件管理（新建/重命名/移动/复制/删除/存在检查） =====
         *  全部限默认目录下；每个方法返回 JSON 字符串 {"ok":bool,"error":..}
         *  越界/失败返回 ok:false，不崩溃。 */

        /** M46：判断路径是否存在 → {"ok":true,"exists":bool} */
        @JavascriptInterface
        public String fileExists(String path) {
            try {
                return fileOpJson((b) -> {
                    File f = new File(b);
                    JSONObject o = new JSONObject();
                    o.put("ok", true);
                    o.put("exists", f.exists());
                    return o.toString();
                }, path);
            } catch (Throwable t) {
                return opError(t);
            }
        }

        /** M46：创建空文件或目录（isDir=true 建目录，否则建空文件）→ {"ok":bool,"error":..} */
        @JavascriptInterface
        public String createEntry(String path, boolean isDir) {
            try {
                return fileOpJson((b) -> {
                    File f = new File(b);
                    String canon = f.getCanonicalPath();
                    // M337：放开到 allowedRoots（含 /AndroidUIIDE/libs 本地库目录）
                    if (!underAllowedRoots(canon))
                        return "err:超出工作目录";
                    if (f.exists()) return "err:同名已存在";
                    boolean ok;
                    if (isDir) {
                        ok = f.mkdirs() || f.isDirectory();
                    } else {
                        File parent = f.getParentFile();
                        if (parent != null && !parent.exists()) parent.mkdirs();
                        ok = f.createNewFile();
                    }
                    JSONObject o = new JSONObject();
                    o.put("ok", ok);
                    if (!ok) o.put("error", "创建失败");
                    return o.toString();
                }, path);
            } catch (Throwable t) {
                return opError(t);
            }
        }

        /** M46：重命名/移动（同父目录内改名或跨目录移动）→ {"ok":bool,"error":..} */
        @JavascriptInterface
        public String renameEntry(String from, String to) {
            try {
                return fileOp2Json((a, b) -> {
                    File f = new File(a), d = new File(b);
                    String ca = f.getCanonicalPath(), cb = d.getCanonicalPath();
                    // M337：源/目标都放开到 allowedRoots（含本地库目录）
                    if (!underAllowedRoots(ca)) return "err:源超出工作目录";
                    if (!underAllowedRoots(cb)) return "err:目标超出工作目录";
                    if (!f.exists()) return "err:源不存在";
                    if (d.exists()) return "err:目标同名已存在";
                    File parent = d.getParentFile();
                    if (parent != null && !parent.exists()) parent.mkdirs();
                    boolean ok = f.renameTo(d);
                    JSONObject o = new JSONObject();
                    o.put("ok", ok);
                    if (!ok) o.put("error", "重命名失败（跨存储卷时可能需复制+删除）");
                    return o.toString();
                }, from, to);
            } catch (Throwable t) {
                return opError(t);
            }
        }

        /** M46：删除（recursive=true 递归删目录）→ {"ok":bool,"error":..} */
        @JavascriptInterface
        public String deleteEntry(String path, boolean recursive) {
            try {
                return fileOpJson((b) -> {
                    File f = new File(b);
                    String canon = f.getCanonicalPath();
                    // M337：放开到 allowedRoots（含本地库目录）；任何允许根自身不可删
                    if (!underAllowedRoots(canon)) return "err:超出工作目录";
                    for (String r : allowedRoots()) if (canon.equals(r)) return "err:不能删除根目录本身";
                    if (!f.exists()) return "err:不存在";
                    boolean ok = recursive ? deleteRec(f) : f.delete();
                    JSONObject o = new JSONObject();
                    o.put("ok", ok);
                    if (!ok) o.put("error", "删除失败");
                    return o.toString();
                }, path);
            } catch (Throwable t) {
                return opError(t);
            }
        }

        /** M46：复制（目录 recursive=true 递归）→ {"ok":bool,"error":..} */
        @JavascriptInterface
        public String copyEntry(String from, String to, boolean recursive) {
            try {
                return fileOp2Json((a, b) -> {
                    File f = new File(a), d = new File(b);
                    String cb = d.getCanonicalPath();
                    // M335+M337：源允许在本地库 /AndroidUIIDE/libs（项目外）；目标必须写进工作目录
                    if (!underAllowedRoots(cb)) return "err:目标超出工作目录";
                    if (!f.exists()) return "err:源不存在";
                    if (d.exists()) return "err:目标同名已存在";
                    boolean ok;
                    if (f.isDirectory()) {
                        if (!recursive) return "err:目录需 recursive=true";
                        ok = copyRec(f, d);
                    } else {
                        File parent = d.getParentFile();
                        if (parent != null && !parent.exists()) parent.mkdirs();
                        ok = copyFileRec(f, d);
                    }
                    JSONObject o = new JSONObject();
                    o.put("ok", ok);
                    if (!ok) o.put("error", "复制失败");
                    return o.toString();
                }, from, to);
            } catch (Throwable t) {
                return opError(t);
            }
        }

        /* M46 helper：越界检查 + 执行 */
        private String opError(Throwable t) {
            try {
                JSONObject o = new JSONObject();
                o.put("ok", false);
                o.put("error", String.valueOf(t.getMessage()));
                return o.toString();
            } catch (Throwable e) {
                return "{\"ok\":false}";
            }
        }

        private String fileOpJson(FileOp op, String path) throws Exception {
            if (path == null) return opError(new Exception("path 为空"));
            String out = op.run(path);
            // M59：结构变更后目录列表必须重读，否则树里看不到新建/删除的项
            invalidateDirCache();
            return out;
        }
        private String fileOp2Json(FileOp2 op, String a, String b) throws Exception {
            if (a == null || b == null) return opError(new Exception("参数为空"));
            String out = op.run(a, b);
            invalidateDirCache();
            return out;
        }

        private boolean deleteRec(File f) {
            File[] kids = f.listFiles();
            if (kids != null) for (File c : kids) deleteRec(c);
            return f.delete();
        }
        private boolean copyRec(File f, File d) {
            if (!d.isDirectory() && !d.mkdirs()) return false;
            File[] kids = f.listFiles();
            if (kids == null) return true;
            for (File c : kids) {
                File dst = new File(d, c.getName());
                if (!c.isDirectory() || !copyRec(c, dst)) {
                    if (c.isDirectory() && !copyRec(c, dst)) return false;
                }
            }
            return true;
        }
        private boolean copyFileRec(File f, File d) {
            try (InputStream in = new java.io.FileInputStream(f);
                 OutputStream os = new java.io.FileOutputStream(d)) {
                byte[] buf = new byte[8192]; int n;
                while ((n = in.read(buf)) > 0) os.write(buf, 0, n);
                return true;
            } catch (Throwable t) { return false; }
        }

        /* ===== M32：AI 流式直连（原生 HTTP，不受 WebView 跨域限制） =====
         *  JS 侧约定：
         *    window.__axvAiChunk(id, text)       —— 增量正文
         *    window.__axvAiDone(id, status)      —— 正常结束
         *    window.__axvAiError(id, message)    —— 失败（message 已转义安全）
         *  回调都在主线程 evaluateJavascript 里发，所以不会碰 JS 线程。 */

        private final java.util.Map<String, Thread> aiJobs = new java.util.concurrent.ConcurrentHashMap<>();
        private final java.util.Map<String, java.net.HttpURLConnection> aiConns = new java.util.concurrent.ConcurrentHashMap<>();

        private void aiEval(final String js) {
            final WebView w = web;
            if (w == null) return;
            w.post(new Runnable() {
                @Override
                public void run() {
                    try {
                        w.evaluateJavascript(js, null);
                    } catch (Throwable ignored) {
                    }
                }
            });
        }

        /** M32c：优先走 MessagePort 推事件（不依赖 JS 桥对象）；port 不在就退回 evaluateJavascript */
        private void aiNotify(String kind, String id, String text, int status) {
            String payload = null;
            try {
                JSONObject o = new JSONObject();
                o.put("t", kind);
                o.put("id", id);
                if (text != null) o.put("v", text);
                o.put("status", status);
                payload = o.toString();
            } catch (Throwable ignored) {
            }
            android.webkit.WebMessagePort p = aiPort;
            if (p != null && aiPortOk && payload != null) {
                try {
                    p.postMessage(new android.webkit.WebMessage(payload));
                    return;
                } catch (Throwable t) {
                    aiPort = null;
                    aiPortOk = false;
                }
            }
            // 回退：老路（evaluateJavascript 调 window.__axvAi*）
            String fn = kind.equals("chunk") ? "__axvAiChunk" : kind.equals("raw") ? "__axvAiRaw" : kind.equals("done") ? "__axvAiDone" : kind.equals("pong") ? "__axvAiPong" : "__axvAiError";
            String args = kind.equals("chunk") || kind.equals("raw") || kind.equals("error")
                    ? JSONObject.quote(id) + "," + JSONObject.quote(text == null ? "" : text)
                    : JSONObject.quote(id) + "," + status;
            aiEval("window." + fn + "&&window." + fn + "(" + args + ")");
        }

        private void aiEmitChunk(String id, String text) {
            if (text == null || text.isEmpty()) return;
            aiNotify("chunk", id, text, 0);
        }

        /** M32c：WebMessageListener 入口。JS 侧：
         *   window.webkit.messageHandlers.axvAi.postMessage(JSON.stringify({type:"aiChatStream",id,url,apiKey,body,timeoutMs}))
         *  优点：不依赖 addJavascriptInterface 的对象注册表，渲染进程重启后仍然可用；
         *  响应仍走 evaluateJavascript（Java→JS 方向本来就不能用 WebMessage）。 */
        void handleAiWebMessage(String json) {
            try {
                JSONObject o = new JSONObject(json == null ? "{}" : json);
                String type = o.optString("type", "");
                if (type.equals("aiHello")) {
                    // JS 收到 port 后回握手 —— 证明这条路真的是通的
                    aiPortOk = true;
                } else if (type.equals("aiChatStream")) {
                    runAiStream(
                            o.optString("id"),
                            o.optString("url"),
                            o.optString("apiKey"),
                            o.optString("body"),
                            o.optInt("timeoutMs", 120000));
                } else if (type.equals("aiAbort")) {
                    aiAbort(o.optString("id"));
                } else if (type.equals("aiPing")) {
                    aiNotify("pong", o.optString("id"), null, 0);
                }
            } catch (Throwable t) {
                Log.e(TAG, "handleAiWebMessage", t);
            }
        }

        /** M32b：JS 探活（桥还活着返回 pong） */
        @JavascriptInterface
        public String aiPing() {
            return "pong";
        }

        /** M32c：发起对话（流式）—— 逻辑抽到 runAiStream，
         *  既给 @JavascriptInterface 旧桥用，也给 WebMessageListener（M32c）用 */
        void runAiStream(final String id, final String url, final String apiKey, final String bodyJson, final int timeoutMs) {
            if (id == null || url == null) return;
            if (!url.startsWith("https://") && !url.startsWith("http://")) {
                aiNotify("error", id, "接口地址必须以 http(s):// 开头", 0);
                return;
            }
            Thread t = new Thread(new Runnable() {
                @Override
                public void run() {
                    java.net.HttpURLConnection conn = null;
                    int status = 0;
                    try {
                        conn = (java.net.HttpURLConnection) new java.net.URL(url).openConnection();
                        aiConns.put(id, conn);
                        conn.setRequestMethod("POST");
                        conn.setConnectTimeout(15000);
                        conn.setReadTimeout(Math.max(20000, timeoutMs));
                        conn.setDoOutput(true);
                        conn.setRequestProperty("Content-Type", "application/json; charset=utf-8");
                        conn.setRequestProperty("Accept", "text/event-stream, application/json");
                        if (apiKey != null && !apiKey.isEmpty()) {
                            conn.setRequestProperty("Authorization", "Bearer " + apiKey);
                        }
                        byte[] out = bodyJson.getBytes("UTF-8");
                        conn.setFixedLengthStreamingMode(out.length);
                        java.io.OutputStream os = conn.getOutputStream();
                        os.write(out);
                        os.flush();
                        os.close();

                        status = conn.getResponseCode();
                        if (status >= 400) {
                            String detail = readAll(conn.getErrorStream());
                            aiNotify("error", id, String.valueOf(status) + " " + detail, 0);
                            return;
                        }

                        java.io.BufferedReader br = new java.io.BufferedReader(
                                new java.io.InputStreamReader(conn.getInputStream(), "UTF-8"));
                        String line;
                        boolean any = false;
                        while ((line = br.readLine()) != null) {
                            if (aiConns.get(id) == null) break; // 被 aiAbort 拿掉就停
                            String s = line.trim();
                            if (s.isEmpty() || s.startsWith(":")) continue;
                            String payload = s;
                            if (s.startsWith("data:")) payload = s.substring(5).trim();
                            if (payload.equals("[DONE]")) break;
                            String delta = deltaOf(payload);
                            if (delta != null && !delta.isEmpty()) {
                                any = true;
                                aiEmitChunk(id, delta);
                            } else if (payload.startsWith("{") && payload.contains("\"tool_calls\"")) {
                                // M73（D1）：tool_calls 原样转发给 JS，Java 不解析（保持协议中立）
                                any = true;
                                aiNotify("raw", id, payload, 0);
                            } else if (payload.startsWith("{") && !any) {
                                // 非流式（服务端直接回完整 JSON）：把正文当一整块吐出去
                                String whole = wholeContentOf(payload);
                                if (whole != null && !whole.isEmpty()) {
                                    any = true;
                                    aiEmitChunk(id, whole);
                                }
                            }
                        }
                        br.close();
                        aiNotify("done", id, null, status);
                    } catch (Throwable e) {
                        String msg = e.getClass().getSimpleName() + ": " + String.valueOf(e.getMessage());
                        aiNotify("error", id, msg, 0);
                    } finally {
                        aiConns.remove(id);
                        aiJobs.remove(id);
                        try {
                            if (conn != null) conn.disconnect();
                        } catch (Throwable ignored) {
                        }
                    }
                }
            }, "axv-ai-" + id);
            t.setDaemon(true);
            aiJobs.put(id, t);
            t.start();
        }

        /** M32b/c：发起对话（旧 JS 桥路径，WebMessage 注册成功后自动降级为兼容层） */
        @JavascriptInterface
        public void aiChatStream(String id, String url, String apiKey, String bodyJson, int timeoutMs) {
            runAiStream(id, url, apiKey, bodyJson, timeoutMs);
        }

        /** M32c：取消某个对话（面板关闭 / 用户点停止） */
        @JavascriptInterface
        public void aiAbort(String id) {
            aiConns.remove(id);
            Thread t = aiJobs.remove(id);
            if (t != null) t.interrupt();
        }

        private String readAll(java.io.InputStream in) {
            if (in == null) return "";
            try {
                java.io.ByteArrayOutputStream bos = new java.io.ByteArrayOutputStream();
                byte[] buf = new byte[4096];
                int n;
                while ((n = in.read(buf)) > 0) bos.write(buf, 0, n);
                String s = new String(bos.toByteArray(), "UTF-8");
                return s.length() > 400 ? s.substring(0, 400) : s;
            } catch (Throwable t) {
                return "";
            } finally {
                try {
                    in.close();
                } catch (Throwable ignored) {
                }
            }
        }

        /** 从 SSE 的 data 行里取 choices[0].delta.content */
        private String deltaOf(String payload) {
            try {
                if (!payload.startsWith("{")) return null;
                JSONObject o = new JSONObject(payload);
                JSONArray ch = o.optJSONArray("choices");
                if (ch == null || ch.length() == 0) return null;
                JSONObject c = ch.optJSONObject(0);
                if (c == null) return null;
                JSONObject d = c.optJSONObject("delta");
                if (d != null) {
                    String s = d.optString("content", "");
                    if (s != null && !s.isEmpty()) return s;
                    return null;
                }
                JSONObject m = c.optJSONObject("message");
                if (m != null) return m.optString("content", "");
                return null;
            } catch (Throwable t) {
                return null;
            }
        }

        private String wholeContentOf(String payload) {
            try {
                JSONObject o = new JSONObject(payload);
                JSONArray ch = o.optJSONArray("choices");
                if (ch == null || ch.length() == 0) return null;
                JSONObject c = ch.optJSONObject(0);
                if (c == null) return null;
                JSONObject m = c.optJSONObject("message");
                if (m != null) return m.optString("content", "");
                return null;
            } catch (Throwable t) {
                return null;
            }
        }
    }

    /* ================= M16i：工作目录 ================= */

    /** 默认工作目录：外存根目录下的 /AndroidUIIDE/Project */
    private File defaultDir() {
        File d = new File(Environment.getExternalStorageDirectory(), "AndroidUIIDE/Project");
        if (!d.exists()) d.mkdirs();
        return d;
    }

    /** M337：允许访问的根目录集合 —— 项目工作目录 + 同级本地库目录（/AndroidUIIDE/libs）+ 应用私有回退库目录。
     *  本地库目录在 Project 的**同级**（/AndroidUIIDE/libs），不在 Project 之下，旧护栏只认 Project 子树 →
     *  listDir/libs 目录被判「超出工作目录」→ 本地库列表永远空。这里放开到「工作目录 + 其父目录/libs + 私有回退目录」。 */
    private String[] allowedRoots() {
        java.util.ArrayList<String> out = new java.util.ArrayList<>();
        try {
            File proj = defaultDir();
            out.add(proj.getCanonicalPath());
            File parent = proj.getParentFile();
            if (parent != null) out.add(new File(parent, "libs").getCanonicalPath());
        } catch (Throwable ignore) { }
        try {
            File fb = new File(getExternalFilesDir(null), "axv-libs");
            out.add(fb.getCanonicalPath());
        } catch (Throwable ignore) { }
        return out.toArray(new String[0]);
    }

    /** M337：canon 是否落在允许的根目录内（根自身或子树） */
    private boolean underAllowedRoots(String canon) {
        if (canon == null) return false;
        for (String r : allowedRoots()) {
            if (canon.equals(r) || canon.startsWith(r + File.separator)) return true;
        }
        return false;
    }

    /** M385：下载类桥（downloadLib / systemDownload）的目标路径守卫。
     *  这两条链路故意不限制在 allowedRoots（M332：项目 libs 可能在 SAF 任意位置），
     *  但“任意位置”不该包括系统目录 / 其它应用私有目录 / 本应用私有目录。
     *  项目内容（build.gradle 的 dir、坐标名）可被替换 → 路径校验是最后一道防线。 */
    private boolean isForbiddenWriteTarget(String canon) {
        if (canon == null || canon.isEmpty()) return true;
        if (canon.contains("..")) return true;
        String[] bad = {
                "/system", "/vendor", "/apex", "/proc", "/sys", "/dev",
                "/data/data", "/data/user", "/data/misc", "/data/system",
        };
        for (String b : bad) {
            if (canon.equals(b) || canon.startsWith(b + File.separator)) return true;
        }
        try {
            String own = getApplicationInfo().dataDir;
            if (own != null && (canon.equals(own) || canon.startsWith(own + File.separator))) return true;
        } catch (Throwable ignored) { }
        return false;
    }

    /** M385：文件哈希（sha1/sha256）——库下载后校验用。返回 "ok:<hex>" / "err:<原因>" */
    @JavascriptInterface
    public String fileHash(String path, String algo) {
        try {
            if (path == null || path.isEmpty()) return "err:路径为空";
            File f = new File(path);
            if (!f.isFile()) return "err:文件不存在";
            java.security.MessageDigest md = java.security.MessageDigest.getInstance(
                    "sha1".equalsIgnoreCase(algo == null ? "sha1" : algo.trim()) ? "SHA-1" : "SHA-256");
            try (java.io.InputStream in = new java.io.FileInputStream(f)) {
                byte[] b = new byte[8192];
                int n;
                while ((n = in.read(b)) > 0) md.update(b, 0, n);
            }
            StringBuilder sb = new StringBuilder();
            for (byte x : md.digest()) sb.append(String.format("%02x", x));
            return "ok:" + sb;
        } catch (Throwable t) {
            return "err:" + (t.getMessage() == null ? t.getClass().getSimpleName() : t.getMessage());
        }
    }

    private String effectiveLabel() {
        return treeUri != null ? workspaceLabel() : "AndroidUIIDE/Project";
    }

    /** M356：启动/回到前台时，缺 All-files-access（共享库 /AndroidUIIDE/libs 读写必需）就引导授权；
     *  点「暂不」本会话不再反复弹（共享库相关操作时 LibsPanel 会再各自提示）。 */
    private boolean permNagOff = false;

    /** M356：启动/回前台检查读写权限（All-files-access + 安装未知应用），缺了引导获取。 */
    private void maybeGuidePermissions() {
        if (permNagOff) return;
        if (hasAllFiles()) { permNagOff = false; return; } // 授权了就恢复不再弹
        runOnUiThread(() -> {
            try {
                StringBuilder msg = new StringBuilder("下载/使用共享库（/AndroidUIIDE/libs）需要「所有文件访问」权限。未授权的话，库下载不到、共享库也用不了。\n\n是否现在去授权？");
                boolean installOk = Build.VERSION.SDK_INT < 26 || getPackageManager().canRequestPackageInstalls();
                if (!installOk) msg.append("\n\n另外「安装应用」权限未开，打包后点安装会被拦（需允许本应用安装未知应用）。");
                new AlertDialog.Builder(MainActivity.this)
                        .setTitle("需要读写权限")
                        .setMessage(msg.toString())
                        .setCancelable(false)
                        .setPositiveButton("去授权", (d, w) -> {
                            askAllFiles();
                            if (!installOk) {
                                try {
                                    startActivity(new Intent(android.provider.Settings.ACTION_MANAGE_UNKNOWN_APP_SOURCES,
                                            Uri.parse("package:" + getPackageName())));
                                } catch (Throwable t) { /* 安装权限引导失败不阻断 */ }
                            }
                            d.dismiss();
                        })
                        .setNegativeButton("暂不", (d, w) -> { permNagOff = true; d.dismiss(); })
                        .show();
            } catch (Throwable t) { Log.e(TAG, "guide permissions", t); }
        });
    }

    private boolean hasAllFiles() {
        if (Build.VERSION.SDK_INT >= 30) {
            try {
                return Environment.isExternalStorageManager();
            } catch (Throwable t) {
                return false;
            }
        }
        return checkSelfPermission(Manifest.permission.WRITE_EXTERNAL_STORAGE) == PackageManager.PERMISSION_GRANTED;
    }

    private void askAllFiles() {
        try {
            if (Build.VERSION.SDK_INT >= 30) {
                Intent i = new Intent(Settings.ACTION_MANAGE_APP_ALL_FILES_ACCESS_PERMISSION,
                        Uri.parse("package:" + getPackageName()));
                startActivity(i);
            } else {
                requestPermissions(new String[]{Manifest.permission.WRITE_EXTERNAL_STORAGE,
                        Manifest.permission.READ_EXTERNAL_STORAGE}, 1003);
            }
        } catch (Throwable t) {
            toast("打不开权限设置：" + t.getMessage());
        }
    }

    /** 目录里 xml 的浅层数量（有 layout/ 就数 layout 里的） */
    private int countXml(File dir) {
        File layout = new File(dir, "layout");
        File scan = layout.isDirectory() ? layout : dir;
        File[] fs = scan.listFiles();
        if (fs == null) return 0;
        int n = 0;
        for (File f : fs) if (f.isFile() && f.getName().toLowerCase(Locale.ROOT).endsWith(".xml")) n++;
        return n;
    }

    private String listProjectsJson() throws Exception {
        JSONObject out = new JSONObject();
        JSONArray items = new JSONArray();
        out.put("ok", true);
        out.put("allFiles", hasAllFiles());

        if (treeUri != null) {
            out.put("dir", workspaceLabel());
            out.put("kind", "tree");
            String rootId = DocumentsContract.getTreeDocumentId(treeUri);
            // M20n：递归列出（同 File 模式）
            collectTree(rootId, "", 0, items);
            out.put("items", items);
            return out.toString();
        }

        File d = defaultDir();
        out.put("dir", "AndroidUIIDE/Project");
        out.put("path", d.getAbsolutePath());
        out.put("kind", "file");
        // M20n：递归列出（安卓工程是 app/src/main/res/layout/xxx.xml 多层结构）
        collectFileTree(d, d, items, 0);
        out.put("items", items);
        return out.toString();
    }

    /* ================= M20n：工作目录多级列表 ================= */

    /** M30：只扫顶层（项目卡片用）——File 与 SAF 两种模式都只列一层 */
    private String listTopProjectsJson() throws Exception {
        JSONObject out = new JSONObject();
        JSONArray items = new JSONArray();
        out.put("ok", true);
        out.put("allFiles", hasAllFiles());

        if (treeUri != null) {
            out.put("dir", workspaceLabel());
            out.put("kind", "tree");
            String rootId = DocumentsContract.getTreeDocumentId(treeUri);
            collectTreeTop(rootId, items, 0);
            out.put("items", items);
            return out.toString();
        }

        File d = defaultDir();
        out.put("dir", "AndroidUIIDE/Project");
        out.put("path", d.getAbsolutePath());
        out.put("kind", "file");
        File[] fs = d.listFiles();
        if (fs != null) {
            java.util.Arrays.sort(fs, (a, b) -> {
                if (a.isDirectory() != b.isDirectory()) return a.isDirectory() ? -1 : 1;
                return a.getName().compareToIgnoreCase(b.getName());
            });
            for (File f : fs) {
                String nm = f.getName().toLowerCase(Locale.ROOT);
                if (f.isHidden() || SKIP_DIRS.contains(nm)) continue;
                if (f.isDirectory()) {
                    // M60：先 quick（毫秒级）——有 res 或任何 xml 就当项目，卡片立刻能出
                    // M62b：quick 判不出来时**不能直接跳过**（曾导致 app/src/main/res 结构的项目全部消失），走完整探测兜底
                    int[] quick = probeProjectQuick(f);
                    Object[] probe = probeProject(f);
                    int cnt = ((Integer) probe[0]).intValue();
                    if (cnt == 0 && quick[0] == 0) continue;
                    JSONObject it = new JSONObject();
                    it.put("name", f.getName());
                    it.put("kind", "dir");
                    it.put("rel", f.getName());
                    it.put("layoutCount", cnt);
                    it.put("xmlCount", quick[0]);
                    it.put("depth", 0);
                    it.put("path", f.getAbsolutePath());
                    if (probe[1] != null) it.put("mainPath", (String) probe[1]);
                    items.put(it);
                } else if (nm.endsWith(".xml")) {
                    JSONObject it = new JSONObject();
                    it.put("name", f.getName());
                    it.put("kind", "file");
                    it.put("rel", f.getName());
                    it.put("layoutCount", 1);
                    it.put("depth", 0);
                    it.put("path", f.getAbsolutePath());
                    items.put(it);
                }
            }
        }
        out.put("items", items);
        return out.toString();
    }

    /** M60：顶层项目快速列表（只数一层 xml，不深扫；SAF 模式返回空让 JS 走完整路径） */
    private String listTopProjectsQuickJson() throws Exception {
        JSONObject out = new JSONObject();
        JSONArray items = new JSONArray();
        out.put("ok", true);
        out.put("quick", true);
        if (treeUri != null) {
            out.put("items", items);
            return out.toString();
        }
        File d = defaultDir();
        out.put("dir", "AndroidUIIDE/Project");
        out.put("path", d.getAbsolutePath());
        out.put("kind", "file");
        File[] fs = d.listFiles();
        if (fs != null) {
            java.util.Arrays.sort(fs, (a, b) -> {
                if (a.isDirectory() != b.isDirectory()) return a.isDirectory() ? -1 : 1;
                return a.getName().compareToIgnoreCase(b.getName());
            });
            for (File f : fs) {
                String nm = f.getName().toLowerCase(Locale.ROOT);
                if (f.isHidden() || SKIP_DIRS.contains(nm)) continue;
                if (!f.isDirectory()) continue;
                int[] quick = probeProjectQuick(f);
                if (quick[0] == 0 && quick[1] == 0) continue;
                JSONObject it = new JSONObject();
                it.put("name", f.getName());
                it.put("kind", "dir");
                it.put("rel", f.getName());
                it.put("layoutCount", quick[0]);
                it.put("xmlCount", quick[0]);
                it.put("depth", 0);
                it.put("path", f.getAbsolutePath());
                it.put("quick", true);
                items.put(it);
            }
        }
        out.put("items", items);
        return out.toString();
    }

    /** SAF：只列根目录的直接子项 */
    private void collectTreeTop(String rootDocId, JSONArray out, int depth) throws Exception {
        Uri children = DocumentsContract.buildChildDocumentsUriUsingTree(treeUri, rootDocId);
        java.util.List<String[]> rows = new java.util.ArrayList<>();
        try (android.database.Cursor c = getContentResolver().query(children,
                new String[]{DocumentsContract.Document.COLUMN_DOCUMENT_ID,
                        DocumentsContract.Document.COLUMN_DISPLAY_NAME,
                        DocumentsContract.Document.COLUMN_MIME_TYPE}, null, null, null)) {
            if (c == null) return;
            while (c.moveToNext()) rows.add(new String[]{c.getString(0), c.getString(1), c.getString(2)});
        }
        rows.sort((a, b) -> {
            boolean da = DocumentsContract.Document.MIME_TYPE_DIR.equals(a[2]);
            boolean db = DocumentsContract.Document.MIME_TYPE_DIR.equals(b[2]);
            if (da != db) return da ? -1 : 1;
            return (a[1] == null ? "" : a[1]).compareToIgnoreCase(b[1] == null ? "" : b[1]);
        });
        for (String[] row : rows) {
            String id = row[0];
            String name = row[1];
            String mime = row[2];
            if (name == null) continue;
            String lower = name.toLowerCase(Locale.ROOT);
            if (SKIP_DIRS.contains(lower)) continue;
            boolean isDir = DocumentsContract.Document.MIME_TYPE_DIR.equals(mime);
            if (isDir) {
                Object[] probe = probeTreeCached(id);
                int cnt = ((Integer) probe[0]).intValue();
                if (cnt == 0) continue;
                JSONObject it = new JSONObject();
                it.put("name", name);
                it.put("kind", "dir");
                it.put("rel", name);
                it.put("layoutCount", cnt);
                it.put("depth", depth);
                it.put("docId", id);
                String mainDoc = (String) probe[1];
                if (mainDoc != null) {
                    it.put("docUri", DocumentsContract.buildDocumentUriUsingTree(treeUri, mainDoc).toString());
                }
                out.put(it);
            } else if (lower.endsWith(".xml")) {
                JSONObject it = new JSONObject();
                it.put("name", name);
                it.put("kind", "file");
                it.put("rel", name);
                it.put("layoutCount", 1);
                it.put("depth", depth);
                it.put("docId", id);
                it.put("docUri", DocumentsContract.buildDocumentUriUsingTree(treeUri, id).toString());
                out.put(it);
            }
            // M58：顶层列表到此结束（原来这里没有 continue，会接着往下走）
        }
    }
    /** 递归扫描时跳过的噪声目录 */
    private static final java.util.Set<String> SKIP_DIRS = new java.util.HashSet<>(java.util.Arrays.asList(
            ".git", ".gradle", ".idea", "build", "node_modules", ".svn", "__pycache__"));
    private static final int MAX_TREE_DEPTH = 6;

    /** 递归数 xml（含子目录） */
    private int countXmlDeep(File dir, int depth) {
        if (depth > MAX_TREE_DEPTH) return 0;
        File[] fs = dir.listFiles();
        if (fs == null) return 0;
        int n = 0;
        for (File f : fs) {
            String nm = f.getName().toLowerCase(Locale.ROOT);
            if (f.isHidden() || SKIP_DIRS.contains(nm)) continue;
            if (f.isDirectory()) n += countXmlDeep(f, depth + 1);
            else if (nm.endsWith(".xml")) n++;
        }
        return n;
    }

    /* ===== M58：项目列表的「轻量探测」=====
     * 旧做法：列一个项目就 countXmlDeep + firstXmlDeep 各走一遍全树，30 个项目 = 60 次深扫，
     * 手机上转圈几秒。新做法：
     *  - 一趟遍历同时拿到「有没有布局 + 主布局路径 + 计数（封顶）」，不再走两遍；
     *  - 预算法：最多访问 PROBE_MAX_VISITS 个条目，超了就用当前结果返回（够判断“是不是项目”）；
     *  - mtime 缓存：同一目录上次修改时间没变就直接用缓存（轮询/切 tab 都是免费）。 */
    private static final int PROBE_MAX_VISITS = 600;
    /** M60 quick 阶段：只扫到第一层 xml，预算更小（~40ms/项目） */
    private static final int PROBE_QUICK_VISITS = 60;
    private static final int PROBE_MAX_DEPTH = 8;
    private static final int PROBE_COUNT_CAP = 99;

    private static final class Probe {
        int count = 0;
        String mainPath = null;
        int visits = 0;
        boolean budgetOut = false;
        /** M60：XML 总数（封顶 99），quick 阶段给 JS 先显示 */
        int xmlCount = 0;
        boolean sawRes = false;
    }

    private static long probeLastMtime(File dir) {
        long m = dir.lastModified();
        // 只取两层子目录的 mtime（够用了：新建/删除文件会改父目录 mtime）
        File[] fs = dir.listFiles();
        if (fs != null) {
            int seen = 0;
            for (File f : fs) {
                if (seen++ > 40) break;
                if (f.isDirectory()) m = Math.max(m, f.lastModified());
            }
        }
        return m;
    }

    /** 一趟遍历：计数（封顶）+ 找主布局 + 预算法 */
    private void probeDir(File dir, int depth, Probe p) {
        if (depth > PROBE_MAX_DEPTH || p.budgetOut) return;
        File[] fs = dir.listFiles();
        if (fs == null) return;
        java.util.Arrays.sort(fs, (a, b) -> {
            if (a.isDirectory() != b.isDirectory()) return a.isDirectory() ? -1 : 1;
            return a.getName().compareToIgnoreCase(b.getName());
        });
        for (File f : fs) {
            if (p.budgetOut) return;
            if (++p.visits > PROBE_MAX_VISITS) {
                p.budgetOut = true;
                return;
            }
            String nm = f.getName().toLowerCase(Locale.ROOT);
            if (f.isHidden() || SKIP_DIRS.contains(nm)) continue;
            if (f.isDirectory()) {
                if (nm.equals("res")) p.sawRes = true;
                probeDir(f, depth + 1, p);
            } else if (nm.endsWith(".xml")) {
                if (p.xmlCount < PROBE_COUNT_CAP) p.xmlCount++;
                if (p.count < PROBE_COUNT_CAP) p.count++;
                // 主布局优先 activity_main / main，其次第一个遇到的
                if (p.mainPath == null) p.mainPath = f.getAbsolutePath();
                if (nm.equals("activity_main.xml") || nm.equals("main.xml")) {
                    p.mainPath = f.getAbsolutePath();
                }
            }
        }
    }

    private final java.util.HashMap<String, Object[]> probeCache = new java.util.HashMap<>();

    /** M60 quick 探测：只看「标准 Android 工程的 res 目录」+ 根层 xml，不递归全树
     *  （每个项目几次 listFiles，几十 ms 以内）。
     *  返回 [xmlCount:Integer, sawRes:Boolean]。
     *  ⚠ M62b 修正：真实工程是 app/src/main/res，旧版只看根层 res → 全部项目被当非项目跳过，列表空白。 */
    private int[] probeProjectQuick(File dir) {
        int xml = 0;
        boolean sawRes = false;
        // 常见 res 位置：app/src/main/res（gradle）、src/main/res（旧结构）、res（扁平）
        String[] candidates = {
            "app/src/main/res",
            "src/main/res",
            "app/src/main",
            "res",
            "app/res",
        };
        for (String rel : candidates) {
            File res = new File(dir, rel.replace('/', File.separatorChar));
            if (!res.isDirectory()) continue;
            boolean isResDir = rel.endsWith("res");
            if (isResDir) sawRes = true;
            File[] fs = res.listFiles();
            if (fs == null) continue;
            for (File f : fs) {
                String nm = f.getName().toLowerCase(Locale.ROOT);
                if (f.isDirectory()) {
                    // res/layout* 里的 xml 才是布局；其它子目录（values/drawable）不计数
                    if (isResDir && nm.startsWith("layout")) {
                        File[] ls = f.listFiles();
                        if (ls != null) xml += ls.length;
                    }
                } else if (nm.endsWith(".xml")) {
                    xml++;
                }
            }
            if (xml > 0) break;
        }
        // 根层直接放的 xml 也算（用户把单个布局丢进来的场景）
        if (xml == 0) {
            File[] fs = dir.listFiles();
            if (fs != null) {
                for (File f : fs) {
                    if (!f.isDirectory() && f.getName().toLowerCase(Locale.ROOT).endsWith(".xml")) xml++;
                }
            }
        }
        return new int[] { Math.min(xml, PROBE_COUNT_CAP), sawRes ? 1 : 0 };
    }

    /** 带缓存的探测（返回 [count:Integer, mainPath:String]） */
    private Object[] probeProject(File dir) {
        String key = dir.getAbsolutePath();
        long mtime = probeLastMtime(dir);
        Object[] hit = probeCache.get(key);
        if (hit != null && ((Long) hit[0]) == mtime) {
            return new Object[] { hit[1], hit[2] };
        }
        Probe p = new Probe();
        probeDir(dir, 0, p);
        Object[] val = new Object[] { Integer.valueOf(p.count), p.mainPath };
        if (probeCache.size() > 200) probeCache.clear();
        probeCache.put(key, new Object[] { Long.valueOf(mtime), val[0], val[1] });
        return val;
    }

    /** 递归找「最像主布局」的 xml */
    private File firstXmlDeep(File dir, int depth) {
        if (depth > MAX_TREE_DEPTH) return null;
        File[] fs = dir.listFiles();
        if (fs == null) return null;
        File best = null;
        java.util.Arrays.sort(fs, (a, b) -> {
            if (a.isDirectory() != b.isDirectory()) return a.isDirectory() ? -1 : 1;
            return a.getName().compareToIgnoreCase(b.getName());
        });
        for (File f : fs) {
            String nm = f.getName().toLowerCase(Locale.ROOT);
            if (f.isHidden() || SKIP_DIRS.contains(nm)) continue;
            if (f.isDirectory()) {
                File sub = firstXmlDeep(f, depth + 1);
                if (sub != null) return sub;
            } else if (nm.endsWith(".xml")) {
                if (best == null) best = f;
                if (nm.equals("activity_main.xml") || nm.equals("main.xml")) return f;
            }
        }
        return best;
    }

    private String relOf(File root, File f) {
        return root.toURI().relativize(f.toURI()).getPath();
    }

    private void collectFileTree(File root, File dir, JSONArray out, int depth) throws Exception {
        if (depth > MAX_TREE_DEPTH) return;
        File[] fs = dir.listFiles();
        if (fs == null) return;
        java.util.Arrays.sort(fs, (a, b) -> {
            if (a.isDirectory() != b.isDirectory()) return a.isDirectory() ? -1 : 1;
            return a.getName().compareToIgnoreCase(b.getName());
        });
        for (File f : fs) {
            String nm = f.getName().toLowerCase(Locale.ROOT);
            if (f.isHidden() || SKIP_DIRS.contains(nm)) continue;
            if (f.isDirectory()) {
                int cnt = countXmlDeep(f, 0);
                if (cnt == 0) continue;
                JSONObject it = new JSONObject();
                it.put("name", f.getName());
                it.put("kind", "dir");
                it.put("rel", relOf(root, f));
                it.put("layoutCount", cnt);
                it.put("depth", depth);
                it.put("path", f.getAbsolutePath());
                File main = firstXmlDeep(f, 0);
                if (main != null) it.put("mainPath", main.getAbsolutePath());
                out.put(it);
                collectFileTree(root, f, out, depth + 1);
            } else if (nm.endsWith(".xml")) {
                JSONObject it = new JSONObject();
                it.put("name", f.getName());
                it.put("kind", "file");
                it.put("rel", relOf(root, f));
                it.put("layoutCount", 1);
                it.put("depth", depth);
                it.put("path", f.getAbsolutePath());
                out.put(it);
            }
        }
    }

    /** SAF tree 模式：递归数 xml */
    /* ===== M58：SAF 侧的轻量探测（一趟遍历 + 预算 + 缓存）=====
     * 旧：countXmlDeepTree 走一遍 + firstXmlDocIdInTree 再走一遍，两层嵌套下每个项目 2 次全树。 */
    private static final class TreeProbe {
        int count = 0;
        String mainDocId = null;
        String mainName = null;
        int visits = 0;
        boolean budgetOut = false;
    }

    private void probeTree(String dirDocId, int depth, TreeProbe p) {
        if (depth > PROBE_MAX_DEPTH || p.budgetOut) return;
        try {
            Uri children = DocumentsContract.buildChildDocumentsUriUsingTree(treeUri, dirDocId);
            java.util.List<String[]> rows = new java.util.ArrayList<>();
            try (android.database.Cursor c = getContentResolver().query(children,
                    new String[]{DocumentsContract.Document.COLUMN_DOCUMENT_ID,
                            DocumentsContract.Document.COLUMN_DISPLAY_NAME,
                            DocumentsContract.Document.COLUMN_MIME_TYPE}, null, null, null)) {
                if (c == null) return;
                while (c.moveToNext()) rows.add(new String[]{c.getString(0), c.getString(1), c.getString(2)});
            }
            for (String[] row : rows) {
                if (p.budgetOut) return;
                if (++p.visits > PROBE_MAX_VISITS) {
                    p.budgetOut = true;
                    return;
                }
                String id = row[0];
                String name = row[1] == null ? "" : row[1];
                String mime = row[2];
                String lower = name.toLowerCase(Locale.ROOT);
                if (SKIP_DIRS.contains(lower)) continue;
                if (DocumentsContract.Document.MIME_TYPE_DIR.equals(mime)) {
                    probeTree(id, depth + 1, p);
                } else if (lower.endsWith(".xml")) {
                    if (p.count < PROBE_COUNT_CAP) p.count++;
                    if (p.mainName == null) {
                        p.mainName = lower;
                        p.mainDocId = id;
                    }
                    if (lower.equals("activity_main.xml") || lower.equals("main.xml")) {
                        p.mainName = lower;
                        p.mainDocId = id;
                    }
                }
            }
        } catch (Throwable ignored) {
            /* 单个目录读失败不影响整体 */
        }
    }

    private final java.util.HashMap<String, Object[]> treeProbeCache = new java.util.HashMap<>();

    /** 带缓存（12 秒）的 SAF 探测 → [count:Integer, mainDocId:String] */
    private Object[] probeTreeCached(String dirDocId) {
        Object[] hit = treeProbeCache.get(dirDocId);
        long now = System.currentTimeMillis();
        if (hit != null && now - ((Long) hit[0]) < 12000L) {
            return new Object[] { hit[1], hit[2] };
        }
        TreeProbe p = new TreeProbe();
        probeTree(dirDocId, 0, p);
        Object[] val = new Object[] { Integer.valueOf(p.count), p.mainDocId };
        if (treeProbeCache.size() > 200) treeProbeCache.clear();
        treeProbeCache.put(dirDocId, new Object[] { Long.valueOf(now), val[0], val[1] });
        return val;
    }

    private int countXmlDeepTree(String dirDocId, int depth) {
        if (depth > MAX_TREE_DEPTH) return 0;
        try {
            Uri children = DocumentsContract.buildChildDocumentsUriUsingTree(treeUri, dirDocId);
            int n = 0;
            java.util.List<String[]> dirs = new java.util.ArrayList<>();
            try (android.database.Cursor c = getContentResolver().query(children,
                    new String[]{DocumentsContract.Document.COLUMN_DOCUMENT_ID,
                            DocumentsContract.Document.COLUMN_DISPLAY_NAME,
                            DocumentsContract.Document.COLUMN_MIME_TYPE}, null, null, null)) {
                if (c == null) return 0;
                while (c.moveToNext()) {
                    String id = c.getString(0);
                    String name = c.getString(1);
                    String mime = c.getString(2);
                    boolean isDir = DocumentsContract.Document.MIME_TYPE_DIR.equals(mime);
                    String lower = name == null ? "" : name.toLowerCase(Locale.ROOT);
                    if (SKIP_DIRS.contains(lower)) continue;
                    if (isDir) dirs.add(new String[]{id});
                    else if (lower.endsWith(".xml")) n++;
                }
            }
            for (String[] dId : dirs) n += countXmlDeepTree(dId[0], depth + 1);
            return n;
        } catch (Throwable t) {
            return 0;
        }
    }

    private void collectTree(String parentDocId, String prefix, int depth, JSONArray out) throws Exception {
        if (depth > MAX_TREE_DEPTH) return;
        Uri children = DocumentsContract.buildChildDocumentsUriUsingTree(treeUri, parentDocId);
        java.util.List<String[]> rows = new java.util.ArrayList<>();
        try (android.database.Cursor c = getContentResolver().query(children,
                new String[]{DocumentsContract.Document.COLUMN_DOCUMENT_ID,
                        DocumentsContract.Document.COLUMN_DISPLAY_NAME,
                        DocumentsContract.Document.COLUMN_MIME_TYPE}, null, null, null)) {
            if (c == null) return;
            while (c.moveToNext()) rows.add(new String[]{c.getString(0), c.getString(1), c.getString(2)});
        }
        rows.sort((a, b) -> {
            boolean da = DocumentsContract.Document.MIME_TYPE_DIR.equals(a[2]);
            boolean db = DocumentsContract.Document.MIME_TYPE_DIR.equals(b[2]);
            if (da != db) return da ? -1 : 1;
            return (a[1] == null ? "" : a[1]).compareToIgnoreCase(b[1] == null ? "" : b[1]);
        });
        for (String[] row : rows) {
            String id = row[0];
            String name = row[1];
            String mime = row[2];
            if (name == null) continue;
            String lower = name.toLowerCase(Locale.ROOT);
            if (SKIP_DIRS.contains(lower)) continue;
            boolean isDir = DocumentsContract.Document.MIME_TYPE_DIR.equals(mime);
            if (isDir) {
                int cnt = countXmlDeepTree(id, 0);
                if (cnt == 0) continue;
                JSONObject it = new JSONObject();
                it.put("name", name);
                it.put("kind", "dir");
                it.put("rel", prefix + name);
                it.put("layoutCount", cnt);
                it.put("depth", depth);
                it.put("docId", id);
                String mainDoc = firstXmlDocIdInTree(id);
                if (mainDoc != null) {
                    it.put("docUri", DocumentsContract.buildDocumentUriUsingTree(treeUri, mainDoc).toString());
                }
                out.put(it);
                collectTree(id, prefix + name + "/", depth + 1, out);
            } else if (lower.endsWith(".xml")) {
                JSONObject it = new JSONObject();
                it.put("name", name);
                it.put("kind", "file");
                it.put("rel", prefix + name);
                it.put("layoutCount", 1);
                it.put("depth", depth);
                it.put("docId", id);
                it.put("docUri", DocumentsContract.buildDocumentUriUsingTree(treeUri, id).toString());
                out.put(it);
            }
        }
    }

    /** tree 模式下一个子目录里的 xml 数（尽力而为，失败就是 0） */
    private int countXmlInTree(String dirDocId) {
        try {
            Uri children = DocumentsContract.buildChildDocumentsUriUsingTree(treeUri, dirDocId);
            int n = 0;
            try (android.database.Cursor c = getContentResolver().query(children,
                    new String[]{DocumentsContract.Document.COLUMN_DISPLAY_NAME,
                            DocumentsContract.Document.COLUMN_MIME_TYPE}, null, null, null)) {
                if (c != null) {
                    while (c.moveToNext()) {
                        String name = c.getString(0);
                        String mime = c.getString(1);
                        if (!DocumentsContract.Document.MIME_TYPE_DIR.equals(mime)
                                && name != null && name.toLowerCase(Locale.ROOT).endsWith(".xml")) n++;
                    }
                }
            }
            return n;
        } catch (Throwable t) {
            return 0;
        }
    }

    /** 目录里第一个 xml（优先 layout/ 子目录，优先 activity_main） */
    private File firstXmlIn(File dir) {
        File layout = new File(dir, "layout");
        File scan = layout.isDirectory() ? layout : dir;
        File[] fs = scan.listFiles();
        if (fs == null) return null;
        File best = null;
        for (File f : fs) {
            if (!f.isFile() || !f.getName().toLowerCase(Locale.ROOT).endsWith(".xml")) continue;
            if (best == null) best = f;
            String n = f.getName().toLowerCase(Locale.ROOT);
            if (n.equals("activity_main.xml") || n.equals("main.xml")) return f;
        }
        return best;
    }

    /** tree 模式下第一个 xml 的 documentId（dir 或其 layout/ 子目录） */
    private String firstXmlDocIdInTree(String dirDocId) {
        String direct = firstChildXml(dirDocId);
        if (direct != null) return direct;
        try {
            Uri children = DocumentsContract.buildChildDocumentsUriUsingTree(treeUri, dirDocId);
            try (android.database.Cursor c = getContentResolver().query(children,
                    new String[]{DocumentsContract.Document.COLUMN_DOCUMENT_ID,
                            DocumentsContract.Document.COLUMN_DISPLAY_NAME,
                            DocumentsContract.Document.COLUMN_MIME_TYPE}, null, null, null)) {
                if (c != null) {
                    while (c.moveToNext()) {
                        if (!DocumentsContract.Document.MIME_TYPE_DIR.equals(c.getString(2))) continue;
                        String name = c.getString(1);
                        if (name != null && name.equalsIgnoreCase("layout")) return firstChildXml(c.getString(0));
                    }
                }
            }
        } catch (Throwable ignored) {
        }
        return null;
    }

    private String firstChildXml(String dirDocId) {
        try {
            Uri children = DocumentsContract.buildChildDocumentsUriUsingTree(treeUri, dirDocId);
            String best = null;
            try (android.database.Cursor c = getContentResolver().query(children,
                    new String[]{DocumentsContract.Document.COLUMN_DOCUMENT_ID,
                            DocumentsContract.Document.COLUMN_DISPLAY_NAME,
                            DocumentsContract.Document.COLUMN_MIME_TYPE}, null, null, null)) {
                if (c != null) {
                    while (c.moveToNext()) {
                        if (DocumentsContract.Document.MIME_TYPE_DIR.equals(c.getString(2))) continue;
                        String name = c.getString(1);
                        if (name == null || !name.toLowerCase(Locale.ROOT).endsWith(".xml")) continue;
                        if (best == null) best = c.getString(0);
                        String n = name.toLowerCase(Locale.ROOT);
                        if (n.equals("activity_main.xml") || n.equals("main.xml")) return c.getString(0);
                    }
                }
            }
            return best;
        } catch (Throwable t) {
            return null;
        }
    }

    private String readTextTarget(String target) throws IOException {
        byte[] bytes = readBytesTarget(target);
        return bytes == null ? null : new String(bytes, "UTF-8");
    }

    /** M31：读任意文件/URI 的字节（大小限 8MB，避免误读大文件卡死 WebView 桥） */
    private byte[] readBytesTarget(String target) throws IOException {
        if (target == null) return null;
        if (target.startsWith("content://")) {
            try (InputStream in = getContentResolver().openInputStream(Uri.parse(target))) {
                if (in == null) return null;
                return readAll(in);
            }
        }
        File f = new File(target);
        String canon = f.getCanonicalPath();
        // M337：放开到 allowedRoots（含本地库目录，回退拷贝时读本地库要走这里）
        if (!underAllowedRoots(canon)) return null;
        if (!f.isFile()) return null;
        try (InputStream in = new java.io.FileInputStream(f)) {
            return readAll(in);
        }
    }

    private byte[] readAll(InputStream in) throws IOException {
        java.io.ByteArrayOutputStream bo = new java.io.ByteArrayOutputStream();
        byte[] buf = new byte[8192];
        int n;
        while ((n = in.read(buf)) > 0) {
            bo.write(buf, 0, n);
            if (bo.size() > 8 * 1024 * 1024) return null;
        }
        return bo.toByteArray();
    }

    /** M31h：列一层目录 → {"ok":true,"items":[{name,kind,path}]}；限默认目录，越界或非目录返回 ok:false */
    /* ===== M59：目录列表缓存（mtime 键 + LRU 256）=====
     * 结构树每展开一层都要 listFiles + 建 JSON，手机上深工程来回点很容易卡。
     * 缓存键 = 规范化绝对路径，校验项 = 目录 lastModified（子项增删改名都会变）。
     * 文件内容修改不影响目录列表，所以不需要更细的失效。 */
    private final java.util.LinkedHashMap<String, Object[]> dirCache =
            new java.util.LinkedHashMap<String, Object[]>(64, 0.75f, true) {
                @Override
                protected boolean removeEldestEntry(java.util.Map.Entry<String, Object[]> eldest) {
                    return size() > 256;
                }
            };

    private void invalidateDirCache() {
        synchronized (dirCache) {
            dirCache.clear();
        }
    }



    private String listDirJson(String path) throws Exception {
        if (path == null) return "{\"ok\":false}";
        File d = new File(path);
        String canon = d.getCanonicalPath();
        // M337：放开到 allowedRoots（含 /AndroidUIIDE/libs 本地库目录，否则本地库列表 listDir 永远空）
        if (!underAllowedRoots(canon)) return "{\"ok\":false}";
        if (!d.isDirectory()) return "{\"ok\":false}";
        long mt = d.lastModified();
        synchronized (dirCache) {
            Object[] hit = dirCache.get(canon);
            if (hit != null && ((Long) hit[0]) == mt) return (String) hit[1];
        }
        JSONObject out = new JSONObject();
        out.put("ok", true);
        JSONArray items = new JSONArray();
        File[] fs = d.listFiles();
        if (fs != null) {
            for (File f : fs) {
                JSONObject it = new JSONObject();
                it.put("name", f.getName());
                it.put("kind", f.isDirectory() ? "dir" : "file");
                it.put("path", f.getAbsolutePath());
                // M368：带文件大小（库管理面板显示 MB/KB；老 JS 不读此字段也兼容）
                it.put("size", f.length());
                items.put(it);
            }
        }
        out.put("items", items);
        String json = out.toString();
        synchronized (dirCache) {
            dirCache.put(canon, new Object[]{mt, json});
        }
        return json;
    }

    /* ---------- M154：设备端 aapt2 渲染管线 ---------- */

    private static String quote(String s) {
        return JSONObject.quote(s == null ? "" : s);
    }

    private static void deleteTree(File f) {
        if (f == null || !f.exists()) return;
        if (f.isDirectory()) {
            File[] kids = f.listFiles();
            if (kids != null) for (File k : kids) deleteTree(k);
        }
        //noinspection ResultOfMethodCallIgnored
        f.delete();
    }

    private static void writeUtf8(File f, String text) throws IOException {
        File parent = f.getParentFile();
        if (parent != null && !parent.exists() && !parent.mkdirs()) throw new IOException("mkdirs 失败: " + parent);
        try (FileOutputStream fo = new FileOutputStream(f)) {
            fo.write(text.getBytes("UTF-8"));
        }
    }

    /** M159：二进制文件（图片），目录同上 */
    private static void writeBytes(File f, byte[] data) throws IOException {
        File parent = f.getParentFile();
        if (parent != null && !parent.exists() && !parent.mkdirs()) throw new IOException("mkdirs 失败: " + parent);
        try (FileOutputStream fo = new FileOutputStream(f)) {
            fo.write(data);
        }
    }

    /** M192e：compile 失败时把 layout 文件开头几行抓进日志，看得到到底是哪里写坏了 */
    private static void dumpLayoutHeads(File resDir, StringBuilder log) {
        try {
            File[] dirs = resDir.listFiles();
            if (dirs == null) return;
            int shown = 0;
            for (File d : dirs) {
                if (!d.isDirectory() || !d.getName().startsWith("layout")) continue;
                File[] xs = d.listFiles();
                if (xs == null) continue;
                for (File x : xs) {
                    if (shown >= 4) return;
                    String text = new String(java.nio.file.Files.readAllBytes(x.toPath()), "UTF-8");
                    String head = text.length() > 400 ? text.substring(0, 400) : text;
                    log.append("--- ").append(d.getName()).append('/').append(x.getName())
                            .append(" (").append(text.length()).append(" 字符) ---\n")
                            .append(head.replace("\r", "\\r")).append("\n");
                    if (text.startsWith("\uFEFF")) log.append("⚠ 文件带 BOM\n");
                    shown++;
                }
            }
        } catch (Throwable t) {
            log.append("读 layout 失败: ").append(t.getMessage()).append('\n');
        }
    }

    /** 跑一次 aapt2，输出全部收进 log；返回 exit code */
    private static int runAapt2(File bin, File cwd, String[] args, StringBuilder log) throws Exception {
        String[] cmd = new String[args.length + 1];
        cmd[0] = bin.getAbsolutePath();
        System.arraycopy(args, 0, cmd, 1, args.length);
        ProcessBuilder pb = new ProcessBuilder(cmd).directory(cwd).redirectErrorStream(true);
        pb.environment().put("TMPDIR", cwd.getAbsolutePath());
        Process p = pb.start();
        ByteArrayOutputStream buf = new ByteArrayOutputStream();
        byte[] b = new byte[8192];
        int n;
        while ((n = p.getInputStream().read(b)) > 0) buf.write(b, 0, n);
        int code = p.waitFor();
        if (log != null) {
            log.append("$ aapt2 ").append(args[0]).append(" exit=").append(code).append('\n')
                    .append(buf.toString("UTF-8")).append('\n');
        }
        return code;
    }

    /** 把 payload 写成 res 树 → aapt2 compile/link → 启 PreviewActivity 真渲染 */
    private String buildRenderApk(String payloadJson) throws Exception {
        long t0 = System.currentTimeMillis();
        JSONObject p = new JSONObject(payloadJson);
        String pkg = p.optString("pkg", "com.axv.render");
        String layout = p.optString("layout", "activity_main");
        // M317：主题（预设 style 名，如 Theme.MyApp）→ 传给 PreviewActivity 应用主题
        String theme = p.optString("theme", "");
        JSONArray files = p.optJSONArray("files");
        if (files == null || files.length() == 0) throw new IOException("payload 里没有文件");

        File root = new File(getCacheDir(), "render");
        deleteTree(root);
        File resDir = new File(root, "res");
        if (!resDir.mkdirs()) throw new IOException("mkdirs 失败: " + resDir);

        int written = 0;
        for (int i = 0; i < files.length(); i++) {
            JSONObject f = files.getJSONObject(i);
            String path = f.optString("path", "");
            String text = f.optString("text", "");
            String b64 = f.optString("base64", "");
            if (path.isEmpty()) continue;
            if (path.startsWith("/") || path.contains("..")) continue; // 只收 res 内相对路径
            if (!b64.isEmpty()) {
                // M159：图片等二进制资源（aapt2 直接读字节，不能当 UTF-8 文本写）
                // M161：base64 脏数据（空白串 / 非法字符）不要写出 0 字节文件，直接跳过并记日志
                byte[] data;
                try {
                    data = Base64.decode(b64, Base64.NO_WRAP);
                } catch (IllegalArgumentException bad) {
                    Log.w("AXV", "跳过非法 base64: " + path);
                    continue;
                }
                if (data == null || data.length == 0) {
                    Log.w("AXV", "跳过空内容资源: " + path);
                    continue;
                }
                writeBytes(new File(resDir, path), data);
                written++;
                continue;
            }
            if (text.isEmpty()) continue;
            writeUtf8(new File(resDir, path), text);
            written++;
        }

        File man = new File(root, "AndroidManifest.xml");
        writeUtf8(man, "<?xml version=\"1.0\" encoding=\"utf-8\"?>\n"
                + "<manifest xmlns:android=\"http://schemas.android.com/apk/res/android\" package=\"" + pkg + "\">\n"
                + "  <uses-sdk android:minSdkVersion=\"24\" android:targetSdkVersion=\"34\" />\n"
                + "  <application android:hasCode=\"false\" />\n"
                + "</manifest>\n");

        File bin = new File(getApplicationInfo().nativeLibraryDir, "libaapt2.so");
        if (!bin.isFile()) throw new IOException("找不到 aapt2：" + bin);

        StringBuilder log = new StringBuilder();
        File fw = frameworkResForLink(root, log);
        // 诊断：先看 aapt2 能不能把框架包当普通 apk 读出来（读不出 = 文件/mmap 问题，
        // 读得出但 link 还报 include path = 另一类问题），日志里留一行好定位
        StringBuilder probe = new StringBuilder();
        int cP = runAapt2(bin, root, new String[] { "dump", "packagename", fw.getAbsolutePath() }, probe);
        log.append("probe(dump packagename) exit=").append(cP).append(' ').append(probe.toString().trim()).append('\n');
        File compiled = new File(root, "compiled.zip");
        int c1 = runAapt2(bin, root, new String[] { "compile", "--dir", resDir.getAbsolutePath(),
                "-o", compiled.getAbsolutePath() }, log);
        if (c1 != 0) {
            return failJson("compile", written, log, payloadJson);
        }

        final File outApk = new File(root, "render.apk");
        int c2 = runAapt2(bin, root, new String[] { "link", "-o", outApk.getAbsolutePath(),
                "-I", fw.getAbsolutePath(),
                "--manifest", man.getAbsolutePath(),
                "--package-id", "0x80",
                "--min-sdk-version", "24",
                "--auto-add-overlay",
                compiled.getAbsolutePath() }, log);
        if (c2 != 0) {
            return failJson("link", written, log, payloadJson);
        }

        String logPath = writeRenderLog("render-ok", payloadJson, written, log, null);

        final String fpkg = pkg;
        final String flayout = layout;
        final String ftheme = theme;
        runOnUiThread(() -> {
            try {
                Intent it = new Intent(MainActivity.this, PreviewActivity.class);
                it.putExtra("apk", outApk.getAbsolutePath());
                it.putExtra("pkg", fpkg);
                it.putExtra("layout", flayout);
                if (ftheme != null && !ftheme.isEmpty()) it.putExtra("theme", ftheme);
                startActivity(it);
            } catch (Throwable t) {
                Log.e(TAG, "open preview fail", t);
                toast("打开渲染页失败: " + t.getMessage());
            }
        });

        return "{\"ok\":true,\"files\":" + written + ",\"bytes\":" + outApk.length()
                + ",\"ms\":" + (System.currentTimeMillis() - t0)
                + ",\"logFile\":" + quote(logPath)
                + ",\"pkg\":" + quote(pkg) + ",\"layout\":" + quote(layout)
                + ",\"log\":" + quote(log.toString()) + "}";
    }

    /* ---------- M192：一键打包成可安装 APK ---------- */

    /** 读 assets 里的预编译 dex */
    private byte[] readAssetBytes(String name) throws IOException {
        java.io.InputStream in = getAssets().open(name);
        try {
            return ApkPack.readAll(in);
        } finally {
            in.close();
        }
    }

    /** M192c：assets 里的 dex 是 gzip 过的（避厂商安装扫描的 dex 检测）→ 读时解压 */
    private byte[] readAssetGz(String name) throws IOException {
        java.io.InputStream in = new java.util.zip.GZIPInputStream(getAssets().open(name));
        try {
            return ApkPack.readAll(in);
        } finally {
            in.close();
        }
    }

    /** 用 assets 里的 apksig（DexClassLoader 加载）签名；返回 "ok:..."/"err:..." */
    private String signWithApksig(File inApk, File outApk, String ksPath, String storePass, String alias,
            String keyPass) {
        try {
            File dir = new File(getCacheDir(), "apksig");
            if (!dir.isDirectory() && !dir.mkdirs()) throw new IOException("建不了缓存目录: " + dir);
            File dex = new File(dir, "signer.dex");
            // 注意：assets 里存的是 .bin（不是 .dex）——不少手机厂商的安装扫描会对
            // 「APK 里面的 dex 文件」敏感，改名后运行时装到 cache 再当 dex 用。
            byte[] want = readAssetGz("apksig/signer.bin.gz");
            if (!dex.isFile() || dex.length() != want.length) {
                writeBytes(dex, want);
            }
            // ⚠ Android 14（API 34）起禁止动态加载「可写」的 dex：
            //   Writable dex file '...' is not allowed
            // 解：写完立刻改成只读（0444）。之前写过但仍是可写的旧文件也要补一刀。
            if (dex.canWrite()) {
                if (!dex.setReadOnly()) {
                    try {
                        Runtime.getRuntime().exec(new String[] { "chmod", "444", dex.getAbsolutePath() }).waitFor();
                    } catch (Throwable ignored) {
                        // 下面 DexClassLoader 会报确切错误，交给上层展示
                    }
                }
            }
            if (dex.canWrite()) throw new IOException("dex 文件无法设为只读（Android 14+ 要求）: " + dex.getAbsolutePath());
            File oat = new File(dir, "oat");
            if (!oat.isDirectory()) oat.mkdirs();
            dalvik.system.DexClassLoader cl = new dalvik.system.DexClassLoader(
                    dex.getAbsolutePath(), oat.getAbsolutePath(), null, getClassLoader());
            Class<?> c = Class.forName("com.jiji.axv.sign.SigningBridge", true, cl);
            java.lang.reflect.Method m = c.getMethod("sign", String.class, String.class, String.class,
                    String.class, String.class, String.class, int.class);
            Object r = m.invoke(null, inApk.getAbsolutePath(), outApk.getAbsolutePath(), ksPath,
                    storePass, alias, keyPass, Integer.valueOf(16)); // M557：16 → 同时生成 v1，老系统（API16）才能装
            return String.valueOf(r);
        } catch (Throwable t) {
            Throwable cause = t.getCause() == null ? t : t.getCause();
            String msg = cause.getMessage();
            return "err:" + (msg == null ? cause.getClass().getSimpleName() : msg);
        }
    }

    /** 把 xml 文本里的 & < > " 转义，避免属性值把清单写坏 */
    /** M216：设备端真编译 —— 把项目 Java 源码编成 dex，塞进 extraDex（classes2.dex…）
    * @param javaSources  {path, code} 列表（path 相对项目根，形如 app/src/main/java/…/X.java）
    * @param genDir       aapt2 生成的 R.java 所在目录（可能没有 R.java，允许为空）
    * @param pkg          包名（R.java 的包 = pkg；与 --custom-package 一致）
    * @param extraDex     已收集的项目 dex（会追加编译产物）
    * @return "none"（项目无 Java 源码，打包布局壳）或 "java:<n>"（编译并注入了 n 个 dex）
    *          失败时直接抛 IOException，由上层中止打包（M216：不再静默退化成壳）
    */
   private String compileProjectJava(JSONArray javaSources, File root, File genDir,
            StringBuilder log, java.util.List<byte[]> extraDex, JSONArray resFiles) throws Exception {
        if (javaSources == null || javaSources.length() == 0) {
            log.append("项目无 Java 源码：本次打包为布局壳（不运行任何逻辑）\n");
            return "none";
        }
        // M221：编译缓存。指纹 = 全部 Java 源码(路径+内容, 排序) + 资源文件路径(排序)。
        // 二者都不变时 R.java 字段值不变，直接复用上次编译出的 dex，跳过 ECJ+D8。
        String fingerprint = compileFingerprint(javaSources, resFiles);
        File cacheDir = new File(getCacheDir(), "dxcache");
        if (!cacheDir.isDirectory() && !cacheDir.mkdirs()) { /* ignore */ }
        File cacheFile = new File(cacheDir, fingerprint + ".d");
        pruneDexCache(cacheDir, 24);
        java.util.List<byte[]> cachedDex = readDexCache(cacheFile);
        if (cachedDex != null && !cachedDex.isEmpty()) {
            // 命中时把文件时间刷新（下面 prune 按 mtime 留最近的），否则常用缓存会被当旧的删掉
            cacheFile.setLastModified(System.currentTimeMillis());
            extraDex.addAll(cachedDex);
            log.append("命中编译缓存（").append(cachedDex.size()).append(" 个 dex），跳过 ECJ+D8 编译\n");
            return "java:" + cachedDex.size();
        }
        pruneDexCache(cacheDir, 24);
        File compDir = ensureCompiler();
            File clsDir = new File(root, "cls");
            File srcDir = new File(root, "srcx");
            // 写源码
            java.util.List<File> files = new java.util.ArrayList<>();
            for (int i = 0; i < javaSources.length(); i++) {
                JSONObject j = javaSources.getJSONObject(i);
                String rel = j.optString("path", "");
                String code = j.optString("code", "");
                if (rel.isEmpty() || rel.contains("..")) continue;
                File dst = new File(srcDir, rel);
                dst.getParentFile().mkdirs();
                writeUtf8(dst, code);
                files.add(dst);
            }
            // R.java（aapt2 --java 生成在 genDir/pkg/…）
            java.util.List<String> rFiles = new java.util.ArrayList<>();
            if (genDir != null && genDir.isDirectory()) {
                walkJava(genDir, rFiles);
            }
            log.append("编译 ").append(files.size()).append(" 个 java + ").append(rFiles.size()).append(" 个 R.java\n");
            File androidJar = new File(compDir, "android.jar");
            if (!androidJar.isFile() || androidJar.length() < 1024 * 1024) {
                throw new IOException("缺 android.jar（编译器资源没装齐，无法编译 Java）");
            }
            // ECJ
            java.lang.ClassLoader cl = compilerLoader(compDir);
            Class<?> ecj = cl.loadClass("com.jiji.axv.compiler.EcjBridge");
            java.util.List<String> ecjLog = new java.util.ArrayList<>();
            String[] ecjArgs = new String[] {
                "-source", "11", "-target", "11", "-nowarn", "-encoding", "UTF-8",
                "-classpath", androidJar.getAbsolutePath(),
                "-d", clsDir.getAbsolutePath() };
            java.lang.reflect.Method ecjCompile = ecj.getMethod("compile", String[].class, java.util.List.class);
            boolean ecjOk = Boolean.valueOf((Boolean) ecjCompile.invoke(null, ecjArgs, ecjLog));
            if (!ecjOk || ecjLog.size() > 0) {
                log.append("ECJ: ").append(String.join("\n", ecjLog).substring(0, Math.min(2000, String.join("\n", ecjLog).length()))).append("\n");
            }
            if (!ecjOk) throw new IOException("Java 编译失败（看上面 ECJ 的报错行）—— 已中止打包，不会偷偷生成只显示布局的壳包");
            // D8：.class → dex
            File dexDir = new File(root, "jex");
            dexDir.mkdirs();
            java.util.List<String> classFiles = new java.util.ArrayList<>();
            walkClass(clsDir, classFiles);
            Class<?> d8 = cl.loadClass("com.jiji.axv.compiler.D8Bridge");
            java.util.List<String> d8Log = new java.util.ArrayList<>();
            java.util.List<String> d8Args = new java.util.ArrayList<>();
            d8Args.add("--release"); d8Args.add("--min-api"); d8Args.add("16"); // M558：16 → dex 035，老系统（API16）可装
            d8Args.add("--lib"); d8Args.add(androidJar.getAbsolutePath());
            d8Args.add("--output"); d8Args.add(dexDir.getAbsolutePath());
            for (String cf : classFiles) d8Args.add(cf);
            java.lang.reflect.Method d8Method = d8.getMethod("dex", String[].class, java.util.List.class);
            boolean d8Ok = Boolean.valueOf((Boolean) d8Method.invoke(null, d8Args.toArray(new String[0]), d8Log));
            if (!d8Ok) {
                log.append("D8: ").append(String.join("\n", d8Log)).append("\n");
                throw new IOException("dex 转换失败（见日志）");
            }
            // 读 dex → extraDex（护栏同 M211：≤12MB/个、总 ≤40MB、dex 魔数）
            File[] dexFiles = dexDir.listFiles();
            java.util.Arrays.sort(dexFiles, (a, b) -> a.getName().compareTo(b.getName()));
            long total = 0; int n = 0;
            if (dexFiles != null) {
                for (File df : dexFiles) {
                    if (!df.getName().matches("classes\\d*\\.dex")) continue;
                    byte[] data = readFile(df);
                    if (data == null || data.length < 8 || data.length > 12 * 1024 * 1024) continue;
                    if (data[0] != 'd' || data[1] != 'e' || data[2] != 'x') continue;
                    if (total + data.length > 40L * 1024 * 1024) break;
                    extraDex.add(data); total += data.length; n++;
                }
            }
            log.append("设备端编译成功，注入 ").append(n).append(" 个 dex（").append(total / 1024).append(" KB）\n");
            // M221：写回编译缓存，下次源码/资源没变就跳过 ECJ+D8
            if (n > 0) writeDexCache(cacheFile, dexFiles);
            return "java:" + n;
    }

    /** M221：编译缓存指纹。sha1(排序后的 java 源码 path+content + 排序后的资源文件 path)。
     * 资源只取路径：R.java 的字段由资源名/类型决定，内容字节不影响 id。 */
    private static String compileFingerprint(JSONArray javaSources, JSONArray resFiles) {
        try {
            java.security.MessageDigest md = java.security.MessageDigest.getInstance("SHA-1");
            java.util.List<String> js = new java.util.ArrayList<>();
            if (javaSources != null) {
                for (int i = 0; i < javaSources.length(); i++) {
                    JSONObject j = javaSources.getJSONObject(i);
                    js.add(j.optString("path", "") + "\u0001" + j.optString("code", ""));
                }
            }
            java.util.Collections.sort(js);
            for (String s : js) md.update(s.getBytes("UTF-8"));
            java.util.List<String> rs = new java.util.ArrayList<>();
            if (resFiles != null) {
                for (int i = 0; i < resFiles.length(); i++) {
                    JSONObject f = resFiles.getJSONObject(i);
                    rs.add(f.optString("path", ""));
                }
            }
            java.util.Collections.sort(rs);
            for (String s : rs) md.update(s.getBytes("UTF-8"));
            byte[] digest = md.digest();
            StringBuilder hex = new StringBuilder();
            for (byte b : digest) hex.append(String.format("%02x", b));
            return hex.toString();
        } catch (Throwable t) {
            // 算不了指纹就别缓存（保守），退化成全量编译
            return "nocache";
        }
    }

    /** M221b：缓存目录清理——只留 mtime 最新的 keep 个 .d（包括 .tmp 垃圾一并清）。
     *  指纹一变就多一个文件，不清会无限长，最终吃满 /data/data 配额。 */
    private static void pruneDexCache(File cacheDir, int keep) {
        File[] fs = cacheDir.listFiles();
        if (fs == null || fs.length <= keep) return;
        java.util.List<File> ds = new java.util.ArrayList<>();
        for (File f : fs) {
            String n = f.getName();
            if (n.endsWith(".tmp")) { f.delete(); continue; }
            if (n.endsWith(".d")) ds.add(f);
        }
        if (ds.size() <= keep) return;
        java.util.Collections.sort(ds, new java.util.Comparator<File>() {
            public int compare(File a, File b) { return Long.compare(b.lastModified(), a.lastModified()); }
        });
        for (int i = keep; i < ds.size(); i++) ds.get(i).delete();
    }

    /** M221：读编译缓存。文件格式：[int 数量] 后逐个 [int 长度 + 字节]。任何异常 → null（不用缓存）。
     *  每个 dex 按写入时的护栏逐条验（魔数 + 单文件 ≤12MB），防止缓存文件被写坏/截断后注入非法 dex。 */
    private static java.util.List<byte[]> readDexCache(File cacheFile) {
        if (cacheFile == null || !cacheFile.isFile()) return null;
        try (java.io.DataInputStream in = new java.io.DataInputStream(new FileInputStream(cacheFile))) {
            int count = in.readInt();
            if (count <= 0 || count > 16) return null;
            java.util.List<byte[]> out = new java.util.ArrayList<>();
            long total = 0;
            for (int i = 0; i < count; i++) {
                int len = in.readInt();
                if (len < 8 || len > 12 * 1024 * 1024) return null;
                total += len;
                if (total > 40L * 1024 * 1024) return null;
                byte[] data = new byte[len];
                in.readFully(data);
                if (data[0] != 'd' || data[1] != 'e' || data[2] != 'x') return null;
                out.add(data);
            }
            return out;
        } catch (Throwable t) {
            return null;
        }
    }

    /** M221：写编译缓存。只写通过护栏（魔数 + 单文件 ≤12MB + 总 ≤40MB）的 dex，与写入 extraDex 的口径一致。
     *  先读到内存再写，避免读一半失败时落出半截文件（下次 readDexCache 校验不过就全废，比没有还糟）。 */
    private static void writeDexCache(File cacheFile, File[] dexFiles) {
        if (cacheFile == null) return;
        java.util.List<byte[]> picked = new java.util.ArrayList<>();
        long total = 0;
        if (dexFiles != null) {
            for (File df : dexFiles) {
                if (df == null || !df.isFile()) continue;
                byte[] data = readFile(df);
                if (data == null || data.length < 8 || data.length > 12 * 1024 * 1024) continue;
                if (data[0] != 'd' || data[1] != 'e' || data[2] != 'x') continue;
                if (total + data.length > 40L * 1024 * 1024) break;
                picked.add(data);
                total += data.length;
            }
        }
        if (picked.isEmpty()) return;
        // 先写临时文件再改名（同目录，原子性最好），避免中途失败留下半截 .d
        File tmp = new File(cacheFile.getParentFile(), cacheFile.getName() + ".tmp");
        boolean wrote = false;
        try (java.io.DataOutputStream out = new java.io.DataOutputStream(new FileOutputStream(tmp))) {
            out.writeInt(picked.size());
            for (byte[] data : picked) {
                out.writeInt(data.length);
                out.write(data);
            }
            out.flush();
            wrote = true;
        } catch (Throwable t) {
            // 写不了缓存不影响本次打包
            tmp.delete();
            return;
        }
        if (wrote) {
            if (!tmp.renameTo(cacheFile)) {
                // rename 失败（罕见，跨文件系统/权限）：直接覆盖写，失败也不影响本次
                tmp.delete();
                try (java.io.DataOutputStream out = new java.io.DataOutputStream(new FileOutputStream(cacheFile))) {
                    out.writeInt(picked.size());
                    for (byte[] data : picked) {
                        out.writeInt(data.length);
                        out.write(data);
                    }
                } catch (Throwable t2) { /* 兜底，失败也不影响本次 */ }
            }
        }
    }

    /** 递归找 .java（R.java 等），绝对路径 */
    private static void walkJava(File dir, java.util.List<String> out) {
        File[] fs = dir.listFiles(); if (fs == null) return;
        for (File f : fs) if (f.isDirectory()) walkJava(f, out); else if (f.getName().endsWith(".java")) out.add(f.getAbsolutePath());
    }
    /** 递归找 .class，绝对路径 */
    private static void walkClass(File dir, java.util.List<String> out) {
        File[] fs = dir.listFiles(); if (fs == null) return;
        for (File f : fs) if (f.isDirectory()) walkClass(f, out); else if (f.getName().endsWith(".class")) out.add(f.getAbsolutePath());
    }
    private static byte[] readFile(File f) {
        try (java.io.FileInputStream in = new java.io.FileInputStream(f)) { return in.readAllBytes(); }
        catch (Throwable t) { return null; }
    }

    /** 把编译器 dex 解压到 cache/compiler，建好只读，返回该目录。缓存 4 个 tool + android.jar。 */
    private File ensureCompiler() throws IOException {
        File dir = new File(getCacheDir(), "compiler");
        if (!dir.isDirectory() && !dir.mkdirs()) throw new IOException("建不了 compiler 目录");
        // M229：每次强制清空重解。内置完整版 assets 里一定有全套编译器，清空能彻底
        // 甩掉历史残留（只读旧文件 / 半截下载 / 旧版 cache）导致的 writeBytes 写入失败。
        try { rmRec(dir); } catch (Throwable ignored) {}
        if (!dir.mkdirs()) throw new IOException("重建 compiler 目录失败");
        // android.jar.gz（M228 回退：编译器内置，离线可编译）
        File jar = new File(dir, "android.jar");
        byte[] jarBytes = readAssetGz("compiler/android.jar.gz"); // 已解压的 jar
        writeBytes(jar, jarBytes);
        if (jar.canWrite()) { jar.setReadOnly(); try { Runtime.getRuntime().exec(new String[]{"chmod","444",jar.getAbsolutePath()}).waitFor(); } catch (Throwable ignored) {} }
        // tool*.bin.gz（1..N，逐个）
        int i = 1;
        String toolBreakReason = null;
        while (true) {
            File bin = new File(dir, "tool" + i + ".bin");
            byte[] b;
            try { b = readAssetGz("compiler/tool" + i + ".bin.gz"); } catch (Throwable notFound) {
                // M279：tool dex 数量是变的（1..N）。探到第 i 个资产不存在 = **正常结束**，
                // 不是错误。只有 i==1（连 tool1 都没）才是真的资源缺失。
                if (i > 1) break;
                toolBreakReason = "读不到 compiler/tool1.bin.gz：" + notFound.getMessage();
                break;
            }
            if (bin.isFile() && bin.length() == b.length) { i++; continue; }
            writeBytes(bin, b);
            if (bin.canWrite()) { bin.setReadOnly(); try { Runtime.getRuntime().exec(new String[]{"chmod","444",bin.getAbsolutePath()}).waitFor(); } catch (Throwable ignored) {} }
            i++;
        }
        // M227：按内置 manifest.json 逐文件校验（大小 + sha256），缺哪个/坏哪个精确报出来。
        // 旧包没有 manifest.json 时退化为「至少要有 tool1.bin」。
        validateCompiler(dir, toolBreakReason, i - 1);
        // M219：ECJ 的诊断消息包（.properties，dex 里被丢光了）。读 compiler/msgs.bin.gz
        // （一个含 4 个 messages.properties 的 zip，外层再 gzip）解到 dir/res/…。
        // 读不到不致命：旧包没这个资源时退化成「没有中文诊断文案」，不影响编译。
        try {
            File resDir = new File(dir, "res");
            byte[] msgs = readAssetGz("compiler/msgs.bin.gz");
            if (resDir.isDirectory()) { File[] old = resDir.listFiles(); if (old != null) for (File x : old) rmRec(x); }
            resDir.mkdirs();
            unzipToDir(msgs, resDir);
        } catch (Throwable ignored) {
            // 资源缺失/解包失败：不阻断编译，只是 ECJ 报错过来的时候文案可能缺
        }
        return dir;
    }

    /** 递归删目录/文件 */
    private static void rmRec(File f) {
        try {
            File[] kids = f.isDirectory() ? f.listFiles() : null;
            if (kids != null) for (File k : kids) rmRec(k);
            f.delete();
        } catch (Throwable ignored) {}
    }

    /** M227：sha256（hex，小写）。文件读失败 → null（调用方按「无法校验」处理，不阻断）。 */
    private static String sha256Hex(File f) {
        try {
            byte[] data = readFile(f);
            if (data == null) return null;
            java.security.MessageDigest md = java.security.MessageDigest.getInstance("SHA-256");
            byte[] h = md.digest(data);
            StringBuilder sb = new StringBuilder(h.length * 2);
            for (byte x : h) sb.append(String.format("%02x", x));
            return sb.toString();
        } catch (Throwable t) { return null; }
    }

    /** 读 assets 里的 compiler/manifest.json（旧包可能没有）→ 返回解析出的期望文件列表，没有则 null。 */
    private java.util.List<String[]> readCompilerManifest() {
        try {
            byte[] raw = readAssetBytes("compiler/manifest.json");
            String text = new String(raw, "UTF-8");
            JSONObject o = new JSONObject(text);
            JSONArray fs = o.optJSONArray("files");
            if (fs == null) return null;
            java.util.List<String[]> out = new java.util.ArrayList<>();
            for (int i = 0; i < fs.length(); i++) {
                JSONObject f = fs.getJSONObject(i);
                out.add(new String[] { f.optString("path", ""), f.optString("sha256", ""), String.valueOf(f.optLong("size", 0)), f.optString("role", "") });
            }
            return out;
        } catch (Throwable t) { return null; }
    }

    /** M227：校验 cache/compiler 下解出的文件。manifest 里记录的是**解压后**路径+大小+sha256。
     *  有 manifest → 逐个比；没有 → 只查 tool1 存在。任一不对 → 抛带精确文件名的 IOException。 */
    private void validateCompiler(File dir, String toolBreakReason, int toolCountExtracted) throws IOException {
        java.util.List<String[]> manifest = readCompilerManifest();
        if (manifest != null) {
            java.util.List<String> problems = new java.util.ArrayList<>();
            for (String[] e : manifest) {
                String name = e[0], wantSha = e[1], wantSizeStr = e[2], role = e[3];
                File local = new File(dir, name);
                boolean optional = role.equals("i18n"); // msgs/res 缺失不致命（M219）
                if (!local.exists()) {
                    if (optional) continue;
                    problems.add(name + "（" + role + "）缺失");
                    continue;
                }
                if (local.isDirectory()) { if (optional) continue; problems.add(name + "（" + role + "）应为文件但是目录"); continue; }
                long wantSize;
                try { wantSize = Long.parseLong(wantSizeStr); } catch (Throwable t) { wantSize = -1; }
                if (wantSize > 0 && local.length() != wantSize) { problems.add(name + "（" + role + "）大小不符（期望 " + wantSize + " 实际 " + local.length() + "），可能截断"); continue; }
                if (wantSha.length() == 64) {
                    String got = sha256Hex(local);
                    if (got != null && !got.equals(wantSha.toLowerCase())) problems.add(name + "（" + role + "）sha256 不符，文件已损坏");
                }
            }
            if (!problems.isEmpty()) {
                throw new IOException("编译器资源不完整（" + problems.size() + " 处）：" + String.join("；", problems)
                        + (toolBreakReason != null ? "；" + toolBreakReason : ""));
            }
        } else {
            // 旧包没有 manifest：至少保证有 tool dex
            File t1 = new File(dir, "tool1.bin");
            if (!t1.isFile() || t1.length() == 0) {
                throw new IOException((toolBreakReason != null ? toolBreakReason : "没找到编译器 dex（tool1.bin）") + "（APK 缺 compiler 资源或旧版无 manifest，请装新版）");
            }
        }
    }

    /** 建编译器 classloader（多 dex 拼起来），父链上挂个能读 res 目录的 ResClassLoader（M219） */
    private java.lang.ClassLoader compilerLoader(File compDir) throws IOException {
        // 读 tool*.bin（解压后的 dex）拼成 byte[][]，内存里加载（不落盘、无需 oat）
        java.util.List<byte[]> els = new java.util.ArrayList<>();
        int i = 1; while (true) { File b = new File(compDir, "tool" + i + ".bin"); if (!b.isFile()) break; byte[] data = readFile(b); if (data == null) break; els.add(data); i++; }
        if (els.isEmpty()) throw new IOException("没找到编译器 dex（tool*.bin）");
        byte[][] arr = new byte[els.size()][];
        for (int k = 0; k < els.size(); k++) arr[k] = els.get(k);
        java.nio.ByteBuffer[] bb = new java.nio.ByteBuffer[arr.length];
        for (int k = 0; k < arr.length; k++) bb[k] = java.nio.ByteBuffer.wrap(arr[k]);
        // M219：把 res 目录（ECJ 的 .properties）挂在父链上，ECJ 的 ResourceBundle.getBundle 才能找到消息包
        File resDir = new File(compDir, "res");
        java.lang.ClassLoader resLoader = new ResClassLoader(resDir, getClassLoader());
        java.lang.ClassLoader cl = new dalvik.system.InMemoryDexClassLoader(bb, null, resLoader);
        // 顺带把 TCCL 指到它，避免 ECJ 内部用当前线程 classloader 找资源时绕过父链
        Thread.currentThread().setContextClassLoader(cl);
        return cl;
    }

    /**
     * M219：把 ECJ 的 .properties（诊断消息包）从缓存目录当资源提供给编译器 classloader。
     * 为什么需要它：tool*.bin 是 dex，只含 .class；D8 打包时会把 ECJ 的
     * batch/problem/compiler/antadapter 下的 messages.properties 全部丢光。ECJ 一初始化就
     * 调 ResourceBundle.getBundle，找不到 bundle 会抛 MissingResourceException（"Can't find bundle
     * for base name ...batch.messages, locale zh_CN"）。让 dex 加载器的父链上有个能从文件读资源的
     * ClassLoader，getBundle 走 getResourceAsStream 就能找到。只读、只服务 res 目录，不加载 .class。
     */
    private static final class ResClassLoader extends java.lang.ClassLoader {
        private final File root;
        ResClassLoader(File root, java.lang.ClassLoader parent) { super(parent); this.root = root; }
        @Override public java.net.URL findResource(String name) {
            java.io.File f = new java.io.File(root, name.replace('/', java.io.File.separatorChar));
            return f.isFile() ? safeUrl(f) : null;
        }
        @Override public java.io.InputStream getResourceAsStream(String name) {
            try {
                java.io.File f = new java.io.File(root, name.replace('/', java.io.File.separatorChar));
                return f.isFile() ? new java.io.FileInputStream(f) : null;
            } catch (Throwable t) { return null; }
        }
        @Override public java.net.URL getResource(String name) {
            java.net.URL u = findResource(name);
            if (u != null) return u;
            return super.getResource(name);
        }
        private static java.net.URL safeUrl(java.io.File f) {
            try { return f.toURI().toURL(); } catch (Throwable t) { return null; }
        }
    }

    /** 把 zip（可能是 gzip 过的 zip）解到目录，条目路径做 ../ 防护 */
    private static void unzipToDir(byte[] data, File destDir) throws IOException {
        byte[] zip = data;
        // 兼容两种入参：裸 zip 或 gzip(zip)。先看魔数。
        if (data.length >= 2 && data[0] == (byte) 0x1f && data[1] == (byte) 0x8b) zip = unGzip(data);
        java.util.zip.ZipInputStream zis = new java.util.zip.ZipInputStream(new java.io.ByteArrayInputStream(zip));
        try {
            java.util.zip.ZipEntry e;
            while ((e = zis.getNextEntry()) != null) {
                if (e.isDirectory()) continue;
                java.io.File out = new java.io.File(destDir, e.getName());
                String canon = out.getCanonicalPath();
                if (!canon.startsWith(destDir.getCanonicalPath() + java.io.File.separator) && !canon.equals(destDir.getCanonicalPath())) {
                    zis.closeEntry(); continue; // 跳过越界条目
                }
                out.getParentFile().mkdirs();
                try (java.io.FileOutputStream fos = new java.io.FileOutputStream(out)) {
                    byte[] buf = new byte[8192];
                    int n;
                    while ((n = zis.read(buf)) > 0) fos.write(buf, 0, n);
                }
                zis.closeEntry();
            }
        } finally { zis.close(); }
    }


    /** M192：一键打包"可安装 APK"。 */
    private static String xmlAttr(String s) {
        if (s == null) return "";
        return s.replace("&", "&amp;").replace("<", "&lt;").replace(">", "&gt;").replace("\"", "&quot;");
    }

    /**
     * M192：一键打包"可安装 APK"。
     * payload: {pkg, layout, appName, files:[{path,text|base64}], keystore, storePass, alias, keyPass, outName}
     * 返回 JSON: {ok, path, bytes, ms, log} 或 {ok:false, step, log}
     */
    private String buildInstallApk(String payloadJson) {
        // M239：打包逻辑全抽到 BuildApkHelper（工具类，传 context）
        return new BuildApkHelper(this).build(payloadJson);
    }

    /** M405：debug 运行·编译步 —— 把项目 Java 编成 dex 字节（不打包/不签名/不装包）。返回 JSON */
    private String debugCompileToDex(String payloadJson) {
        return new BuildApkHelper(this).compileToDex(payloadJson);
    }

    /** M405：debug 运行·执行步 —— 动态加载 dex 并跑 main/debug，捕获 System.out/err/异常。返回 JSON */
    private String debugRun(String payloadJson) {
        return new DebugRunHelper(this).run(payloadJson);
    }

    private static String jsonFail(String step, StringBuilder log) {
        return "{\"ok\":false,\"step\":" + quote(step) + ",\"log\":" + quote(log.toString()) + "}";
    }


    /** M192：调系统安装器装刚打出来的包 */
    /** M197：分享刚打出来的 APK（走 AxvApkProvider 的 content:// 授权，别用 file://） */
    private void shareApkFromProject(String path) {
        runOnUiThread(() -> {
            try {
                File f = new File(path);
                if (!f.isFile()) {
                    toast("找不到 APK：" + path);
                    return;
                }
                Uri uri = AxvApkProvider.uriFor(MainActivity.this, f);
                Intent it = new Intent(Intent.ACTION_SEND);
                it.setType("application/vnd.android.package-archive");
                it.putExtra(Intent.EXTRA_STREAM, uri);
                it.addFlags(Intent.FLAG_GRANT_READ_URI_PERMISSION);
                startActivity(Intent.createChooser(it, "分享 APK"));
            } catch (Throwable t) {
                Log.e(TAG, "share apk fail", t);
                toast("分享失败：" + t.getMessage());
            }
        });
    }

    /* ================= M212：导入 APK 换资源 + 重签名 ================= */

    /** 打开系统 APK 选择器（ACTION_OPEN_DOCUMENT，mime = apk） */
    private void pickApkFile() {
        runOnUiThread(() -> {
            try {
                Intent i = new Intent(Intent.ACTION_OPEN_DOCUMENT);
                i.addCategory(Intent.CATEGORY_OPENABLE);
                i.setType("application/vnd.android.package-archive");
                i.addFlags(Intent.FLAG_GRANT_READ_URI_PERMISSION);
                startActivityForResult(i, REQ_APK);
            } catch (Throwable t) {
                toast("打开 APK 选择器失败：" + t.getMessage());
            }
        });
    }

    /** 列出 APK 条目（不含目录）：[{name,size}]。路径必须是可存在的文件，返回 err: 前缀则失败。 */
    private String listApkEntries(String apkPath) {
        try {
            File f = new File(apkPath == null ? "" : apkPath);
            if (!f.isFile()) return "err:找不到 APK 文件";
            JSONArray arr = new JSONArray();
            ZipInputStream zis = new ZipInputStream(new FileInputStream(f));
            try {
                ZipEntry e;
                while ((e = zis.getNextEntry()) != null) {
                    if (e.isDirectory()) continue;
                    JSONObject o = new JSONObject();
                    o.put("name", e.getName().replace('\\', '/'));
                    o.put("size", (long) e.getSize());
                    arr.put(o);
                }
            } finally {
                zis.close();
            }
            return "ok:" + arr.toString();
        } catch (Throwable t) {
            return "err:" + t.getMessage();
        }
    }

    /** M192：调系统安装器装刚打出来的包 */
    /** M197：分享刚打出来的 APK（走 AxvApkProvider 的 content:// 授权，别用 file://） */
    /** M240：导入 APK 换资源 + 重签名，委托给 BuildApkHelper */
    private String repackApk(String payloadJson) {
        return new BuildApkHelper(this).repack(payloadJson);
    }

    private void installApkFromProject(String path) {
        runOnUiThread(() -> {
            try {
                File f = new File(path);
                if (!f.isFile()) {
                    toast("找不到 APK：" + path);
                    return;
                }
                // M192b：Android 8+ 要单独放行「安装未知来源应用」，否则安装器只给一句
                // 「为了安全，你的手机不允许……”——先把用户引到开关处
                if (Build.VERSION.SDK_INT >= 26 && !getPackageManager().canRequestPackageInstalls()) {
                    new AlertDialog.Builder(MainActivity.this)
                            .setTitle("需要允许安装应用")
                            .setMessage("系统拦下了安装：请允许本应用「安装未知应用」，然后再点一次「安装到本机」。")
                            .setPositiveButton("去设置", (dlg, w) -> {
                                try {
                                    startActivity(new Intent(android.provider.Settings.ACTION_MANAGE_UNKNOWN_APP_SOURCES,
                                            Uri.parse("package:" + getPackageName())));
                                } catch (Throwable t) {
                                    toast("打不开设置页：" + t.getMessage());
                                }
                            })
                            .setNegativeButton("取消", null)
                            .show();
                    return;
                }
                Uri uri = AxvApkProvider.uriFor(MainActivity.this, f);
                Intent it = new Intent(Intent.ACTION_VIEW);
                it.setDataAndType(uri, "application/vnd.android.package-archive");
                it.addFlags(Intent.FLAG_GRANT_READ_URI_PERMISSION | Intent.FLAG_ACTIVITY_NEW_TASK);
                startActivity(it);
            } catch (Throwable t) {
                Log.e(TAG, "install apk fail", t);
                toast("调不起安装器：" + t.getMessage());
            }
        });
    }

    /** M155：给 aapt2 link 找 framework 资源。
     *  优先用系统里能读到的 framework-res.apk（省得拷 4MB）；读不到就用 assets 里
     *  从 android.jar 抠出来的 resources.arsc 桩（make-fw-stub.mjs 生成）。 */
    private File frameworkResForLink(File root, StringBuilder log) {
        String[] candidates = new String[] {
                "/system/framework/framework-res.apk",
                "/system/framework/framework-res/framework-res.apk",
                "/system_ext/framework/framework-res.apk",
                "/apex/com.android.framework_res_overlay/framework/framework-res.apk",
        };
        // 自带资源桩（含全部 android 公开资源占位）：系统里的 framework-res.apk 常常读不到
        // （实测 canRead()=true 但 aapt2 子进程报 failed to load include path），所以优先用桩。
        byte[] gz = null;
        try {
            gz = readAssetBytes(getAssets().open("fw/framework-res-stub.apk.gz"));
        } catch (Throwable t) {
            if (log != null) log.append("framework 资源桩读取失败: ").append(t).append('\n');
        }
        // M212b：文件名带内容指纹（gz 字节数）。换了桩就换名，永远不会复用旧缓存——
        // 之前用固定名 v2，用户升级后仍读到旧的 attr-only 桩，link 一直报
        // resource android:drawable/xxx not found。
        String stamp = gz == null ? "v3" : ("s" + gz.length);
        String fileName = "framework-res-stub-" + stamp + ".apk";

        File dir = externalStubDir().isDirectory() ? externalStubDir() : getCacheDir();
        File cached = new File(dir, fileName);
        purgeOldStubs(dir, fileName);
        if (cached.isFile() && cached.length() > 50000L && cached.length() < 1500000L) {
            if (log != null) log.append("framework: 已解包的资源桩 ").append(cached.getAbsolutePath())
                    .append(" ").append(cached.length()).append(" 字节\n");
            return cached;
        }
        if (cached.isFile()) cached.delete();

        if (gz != null) {
            File[] targets = new File[] { cached, new File(getCacheDir(), fileName) };
            for (File target : targets) {
                if (target.equals(cached) && externalStubDir().isDirectory() != true) continue;
                try {
                    File parent = target.getParentFile();
                    if (parent != null && !parent.isDirectory()) parent.mkdirs();
                    FileOutputStream out = new FileOutputStream(target);
                    try {
                        byte[] unzipped = unGzip(gz); // 注意：这里 gz 是 .gz 原文，unGzip 是对的
                        java.io.ByteArrayInputStream bin = new java.io.ByteArrayInputStream(unzipped);
                        byte[] buf = new byte[131072];
                        int n;
                        while ((n = bin.read(buf)) > 0) out.write(buf, 0, n);
                    } finally {
                        out.close();
                    }
                    if (target.isFile() && target.length() > 50000L) {
                        if (log != null) log.append("framework: assets 资源桩 → ").append(target.getAbsolutePath())
                                .append(" ").append(target.length()).append(" 字节\n");
                        return target;
                    }
                } catch (Throwable t) {
                    if (log != null) log.append("framework 资源桩解包失败(").append(target.getAbsolutePath())
                            .append("): ").append(t).append('\n');
                }
            }
        }

        // 实在不行再试系统路径（真能 open 的才算）
        for (String c : candidates) {
            File f2 = new File(c);
            if (f2.isFile() && canReallyOpen(f2)) {
                if (log != null) log.append("framework: 系统 ").append(c).append('\n');
                return f2;
            }
        }
        return new File("/system/framework/framework-res.apk");
    }

    /** 删掉目录里其它版本的资源桩（旧 v1/v2 只有 attr，留着会被下次误用） */
    private void purgeOldStubs(File dir, String keepName) {
        try {
            File[] list = dir.listFiles();
            if (list == null) return;
            for (File f : list) {
                String n = f.getName();
                if (!n.startsWith("framework-res-stub")) continue;
                if (n.equals(keepName)) continue;
                if (n.equals("framework-res-stub.apk") || n.matches("framework-res-stub-[vs].*\\.apk")) {
                    f.delete();
                }
            }
        } catch (Throwable ignored) {
        }
    }

    /** 读整个流（Android 的 InputStream 没有可靠的 readAllBytes） */
    private static byte[] readAssetBytes(InputStream in) throws IOException {
        try {
            java.io.ByteArrayOutputStream bo = new java.io.ByteArrayOutputStream();
            byte[] buf = new byte[65536];
            int n;
            while ((n = in.read(buf)) > 0) bo.write(buf, 0, n);
            return bo.toByteArray();
        } finally {
            in.close();
        }
    }

    /** gzip 解压到字节数组 */
    private static byte[] unGzip(byte[] gz) throws IOException {
        java.util.zip.GZIPInputStream in = new java.util.zip.GZIPInputStream(new java.io.ByteArrayInputStream(gz));
        try {
            return readAssetBytes(in);
        } finally {
            in.close();
        }
    }

    /** access() 过了不代表真能读（SELinux 可能拦 open），这里实际打开读 4 字节验证 */
    private static boolean canReallyOpen(File f) {
        java.io.FileInputStream in = null;
        try {
            in = new java.io.FileInputStream(f);
            byte[] b = new byte[4];
            int n = in.read(b);
            return n == 4 && b[0] == 'P' && b[1] == 'K';
        } catch (Throwable t) {
            return false;
        } finally {
            if (in != null) {
                try {
                    in.close();
                } catch (Throwable ignored) {
                }
            }
        }
    }

    /** 外部存储 AndroidUIIDE/tmp（不存在就建；建不了返回不存在的 File，调用方退 cache） */
    private File externalStubDir() {
        File d = new File(new File(Environment.getExternalStorageDirectory(), "AndroidUIIDE"), "tmp");
        try {
            if (!d.isDirectory() && !d.mkdirs()) return new File("/nonexistent");
        } catch (Throwable t) {
            return new File("/nonexistent");
        }
        return d;
    }

    /** M155：真机渲染日志写进 AndroidUIIDE/log/（跟 perf-*.log 同一个目录，用户能直接导出）
     *  外部存储不可写就退到 cache/log。*/
    private File renderLogDir() {
        try {
            File base = new File(Environment.getExternalStorageDirectory(), "AndroidUIIDE");
            File d = new File(base, "log");
            if (!d.exists() && !d.mkdirs()) return new File(getCacheDir(), "log");
            return d;
        } catch (Throwable t) {
            return new File(getCacheDir(), "log");
        }
    }

    /** 写一份渲染日志，返回绝对路径（写失败返回空字符串，不影响主线） */
    private String writeRenderLog(String tag, String payloadJson, int written, StringBuilder aaptLog, String extra) {
        try {
            String ts = new java.text.SimpleDateFormat("yyyyMMdd-HHmmss", Locale.US).format(new java.util.Date());
            File dir = renderLogDir();
            File f = new File(dir, tag + "-" + ts + ".log");
            StringBuilder sb = new StringBuilder();
            sb.append("== AXV 真机渲染 ").append(ts).append(" ==\n");
            sb.append("SDK ").append(Build.VERSION.SDK_INT).append(" · ").append(Build.MODEL).append('\n');
            sb.append("写入 res 文件: ").append(written).append(" 个\n");
            if (extra != null) sb.append(extra).append('\n');
            try {
                JSONObject p = new JSONObject(payloadJson);
                sb.append("pkg=").append(p.optString("pkg")).append("  layout=").append(p.optString("layout")).append('\n');
                JSONArray arr = p.optJSONArray("files");
                if (arr != null) {
                    for (int i = 0; i < arr.length(); i++) {
                        JSONObject fo = arr.getJSONObject(i);
                        int tlen = fo.optString("text", "").length();
                        int blen = fo.optString("base64", "").length();
                        // M162：text 长度对二进制资源永远是 0，旧日志里“0 字节”把排查带偏了
                        sb.append("  - ").append(fo.optString("path"))
                                .append("  ").append(tlen > 0 ? tlen + " 字节" : (blen > 0 ? (blen / 4 * 3) + " 字节(b64)" : "0 字节"))
                                .append('\n');
                    }
                }
            } catch (Throwable ignored) {
            }
            sb.append("\n---- aapt2 ----\n").append(aaptLog == null ? "" : aaptLog.toString());
            writeUtf8(f, sb.toString());
            return f.getAbsolutePath();
        } catch (Throwable t) {
            Log.e(TAG, "writeRenderLog fail", t);
            return "";
        }
    }

    /** 失败统一出口：日志落盘 + 返回带 logFile 的 JSON（提示里就能直接看到路径） */
    private String failJson(String stage, int written, StringBuilder log, String payloadJson) {
        String path = writeRenderLog("render-fail-" + stage, payloadJson, written, log, "失败阶段: " + stage);
        return "{\"ok\":false,\"stage\":" + quote(stage) + ",\"files\":" + written
                + ",\"logFile\":" + quote(path)
                + ",\"log\":" + quote(log == null ? "" : log.toString()) + "}";
    }

    private void toast(String msg) {
        new Handler(Looper.getMainLooper()).post(() -> {
            try {
                Toast.makeText(this, msg, Toast.LENGTH_SHORT).show();
            } catch (Throwable ignored) {
            }
        });
    }

    /** 打开系统文件夹选择器（ACTION_OPEN_DOCUMENT_TREE） */
    private void chooseTree() {
        try {
            Intent i = new Intent(Intent.ACTION_OPEN_DOCUMENT_TREE);
            i.addFlags(Intent.FLAG_GRANT_READ_URI_PERMISSION
                    | Intent.FLAG_GRANT_WRITE_URI_PERMISSION
                    | Intent.FLAG_GRANT_PERSISTABLE_URI_PERMISSION);
            startActivityForResult(i, REQ_TREE);
        } catch (Throwable t) {
            toast("打开文件夹选择器失败：" + t.getMessage());
        }
    }

    private String workspaceLabel() {
        if (treeUri != null) {
            try {
                String id = DocumentsContract.getTreeDocumentId(treeUri);
                int slash = id.lastIndexOf(':');
                String tail = slash >= 0 ? id.substring(slash + 1) : id;
                return tail.isEmpty() ? "已选择的文件夹" : tail;
            } catch (Throwable ignored) {
                return "已选择的文件夹";
            }
        }
        return "AndroidUIIDE/Project";
    }

    /* ================= M21：另存为（选文件夹 + 一并写依赖） ================= */

    private void startSaveBundle(String name, String filesJson) {
        try {
            pendingBundleName = name;
            pendingBundleJson = filesJson;
            Intent i = new Intent(Intent.ACTION_OPEN_DOCUMENT_TREE);
            i.addFlags(Intent.FLAG_GRANT_READ_URI_PERMISSION
                    | Intent.FLAG_GRANT_WRITE_URI_PERMISSION
                    | Intent.FLAG_GRANT_PERSISTABLE_URI_PERMISSION);
            startActivityForResult(i, REQ_SAVE_TREE);
        } catch (Throwable t) {
            Log.e(TAG, "saveBundle picker fail", t);
            pendingBundleJson = null;
            pendingBundleName = null;
            notifySaved("{\"ok\":false,\"reason\":\"打不开文件夹选择器：" + esc(t.getMessage()) + "\"}");
        }
    }

    private static String esc(String s) {
        if (s == null) return "";
        return s.replace("\\", "/").replace("\"", "'").replace("\n", " ");
    }

    private void notifySaved(String json) {
        try {
            final String js = "window.AxvNativeSaved && window.AxvNativeSaved(" + json + ");";
            if (web != null) web.post(() -> web.evaluateJavascript(js, null));
        } catch (Throwable ignored) {
        }
    }

    /** 在 tree 里按相对路径（a/b/c.xml）建目录 + 写文件 */
    private void writeBundleToTree(Uri tree, org.json.JSONArray files, org.json.JSONArray saved) throws Exception {
        String rootId = DocumentsContract.getTreeDocumentId(tree);
        Uri rootDoc = DocumentsContract.buildDocumentUriUsingTree(tree, rootId);
        for (int i = 0; i < files.length(); i++) {
            org.json.JSONObject f = files.getJSONObject(i);
            String rel = f.getString("path");
            byte[] data = Base64.decode(f.getString("base64"), Base64.DEFAULT);
            String mime = f.optString("mime", "application/xml");
            String[] parts = rel.split("/");
            Uri dir = rootDoc;
            for (int k = 0; k < parts.length - 1; k++) dir = ensureChildDir(tree, dir, parts[k]);
            String fileName = parts[parts.length - 1];
            Uri out = ensureChildFile(tree, dir, parts[parts.length - 1], mime);
            if (out == null) throw new IOException("无法创建 " + fileName);
            try (OutputStream os = getContentResolver().openOutputStream(out, "wt")) {
                if (os == null) throw new IOException("无法写入 " + fileName);
                os.write(data);
            }
            saved.put(rel);
        }
    }

    private Uri ensureChildDir(Uri tree, Uri parentDoc, String name) throws Exception {
        Uri child = findChild(tree, parentDoc, name, true);
        if (child != null) return child;
        Uri created = DocumentsContract.createDocument(
                getContentResolver(), parentDoc, DocumentsContract.Document.MIME_TYPE_DIR, name);
        if (created == null) throw new IOException("建目录失败：" + name);
        return created;
    }

    private Uri ensureChildFile(Uri tree, Uri parentDoc, String name, String mime) throws Exception {
        Uri child = findChild(tree, parentDoc, name, false);
        if (child != null) return child;
        return DocumentsContract.createDocument(getContentResolver(), parentDoc, mime, name);
    }

    /** 在 parentDoc 下按名字找子项；wantDir 决定只要目录还是只要文件 */
    private Uri findChild(Uri tree, Uri parentDoc, String name, boolean wantDir) {
        try {
            String parentId = DocumentsContract.getDocumentId(parentDoc);
            Uri children = DocumentsContract.buildChildDocumentsUriUsingTree(tree, parentId);
            String[] proj = new String[]{
                    DocumentsContract.Document.COLUMN_DOCUMENT_ID,
                    DocumentsContract.Document.COLUMN_DISPLAY_NAME,
                    DocumentsContract.Document.COLUMN_MIME_TYPE};
            try (android.database.Cursor c = getContentResolver().query(children, proj, null, null, null)) {
                if (c == null) return null;
                while (c.moveToNext()) {
                    String nm = c.getString(1);
                    if (nm == null || !nm.equalsIgnoreCase(name)) continue;
                    boolean isDir = DocumentsContract.Document.MIME_TYPE_DIR.equals(c.getString(2));
                    if (isDir != wantDir) continue;
                    return DocumentsContract.buildDocumentUriUsingTree(tree, c.getString(0));
                }
            }
        } catch (Throwable ignored) {
        }
        return null;
    }

    /** 写文件：优先用户选的文件夹，否则存到「AndroidUIIDE/Project」 */
    private String writeToWorkspace(String name, String mime, byte[] data) throws IOException {
        String safe = sanitize(name);

        if (treeUri != null) {
            try {
                Uri docDir = DocumentsContract.buildDocumentUriUsingTree(
                        treeUri, DocumentsContract.getTreeDocumentId(treeUri));
                Uri created = DocumentsContract.createDocument(
                        getContentResolver(), docDir, mime, safe);
                if (created == null) throw new IOException("createDocument 返回空");
                try (OutputStream os = getContentResolver().openOutputStream(created)) {
                    if (os == null) throw new IOException("无法打开输出流");
                    os.write(data);
                }
                return workspaceLabel() + "/" + safe;
            } catch (Throwable t) {
                Log.w(TAG, "写自选文件夹失败，回退默认目录: " + t);
            }
        }

        // M16i：默认目录在存储根下，拿到「所有文件访问」就直接写文件（真实路径，文件管理器可见）
        if (hasAllFiles()) {
            try {
                File dir = defaultDir();
                if (!dir.exists()) dir.mkdirs();
                File out = new File(dir, safe);
                try (OutputStream os = new FileOutputStream(out)) {
                    os.write(data);
                }
                return "AndroidUIIDE/Project/" + safe;
            } catch (Throwable t) {
                Log.w(TAG, "写根目录失败，回退 MediaStore: " + t);
            }
        }

        if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.Q) {
            ContentValues v = new ContentValues();
            v.put(MediaStore.MediaColumns.DISPLAY_NAME, safe);
            v.put(MediaStore.MediaColumns.MIME_TYPE, mime);
            v.put(MediaStore.MediaColumns.RELATIVE_PATH, Environment.DIRECTORY_DOWNLOADS + "/" + DEFAULT_DIR);
            Uri uri = getContentResolver().insert(MediaStore.Downloads.EXTERNAL_CONTENT_URI, v);
            if (uri == null) throw new IOException("MediaStore 插入失败");
            try (OutputStream os = getContentResolver().openOutputStream(uri)) {
                if (os == null) throw new IOException("无法打开输出流");
                os.write(data);
            }
            return "下载/" + DEFAULT_DIR + "/" + safe;
        }

        // Android 9 及以下：直接写公共下载目录
        File dir = new File(Environment.getExternalStoragePublicDirectory(
                Environment.DIRECTORY_DOWNLOADS), DEFAULT_DIR);
        if (!dir.exists() && !dir.mkdirs()) throw new IOException("无法创建目录 " + dir);
        File out = new File(dir, safe);
        try (FileOutputStream fos = new FileOutputStream(out)) {
            fos.write(data);
        }
        return "下载/" + DEFAULT_DIR + "/" + safe;
    }

    /** 去掉路径分隔符等危险字符 */
    private static String sanitize(String name) {
        String s = name == null ? "export" : name;
        s = s.replaceAll("[\\\\/:*?\"<>|]", "_");
        if (s.length() > 120) s = s.substring(0, 120);
        return s.isEmpty() ? "export" : s;
    }

    /** 把请求 URL 映射到 assets/www 下的文件 */
    private WebResourceResponse serve(Uri url) {
        String host = url.getHost() == null ? "" : url.getHost();
        String path = url.getPath();
        if (path == null || path.isEmpty()) path = "/";

        // 外部域名（Google Fonts 之类）：返回空响应，别让它 404/悬挂
        if (!host.isEmpty() && !"axv.local".equals(host) && !HOST.endsWith(host)) {
            note("EXT " + host + path);
            String mime = path.endsWith(".css") || path.contains("css2") ? "text/css" : "text/plain";
            WebResourceResponse empty = new WebResourceResponse(mime, "utf-8",
                    new ByteArrayInputStream(new byte[0]));
            return empty;
        }

        String asset = resolveAsset(path);
        if (asset == null) {
            Log.w(TAG, "404 " + path);
            note("404 " + path);
            return new WebResourceResponse("text/plain", "utf-8",
                    new ByteArrayInputStream("404".getBytes()));
        }
        note("200 " + path);
        try {
            InputStream is = getAssets().open(ASSET_ROOT + "/" + asset);
            String mime = mimeOf(asset);
            String charset = isText(mime) ? "utf-8" : null;
            WebResourceResponse resp = new WebResourceResponse(mime, charset, is);
            Map<String, String> h = new HashMap<>();
            h.put("Cache-Control", "no-store");
            resp.setResponseHeaders(h);
            return resp;
        } catch (Throwable e) {
            note("read fail: " + asset + " " + e);
            return new WebResourceResponse("text/plain", "utf-8",
                    new ByteArrayInputStream(("500 " + asset).getBytes()));
        }
    }

    private String resolveAsset(String path) {
        String p = path.startsWith("/") ? path.substring(1) : path;
        if (p.contains("..")) return null;
        String[] candidates;
        if (p.isEmpty()) {
            candidates = new String[] { "index.html" };
        } else if (p.endsWith("/")) {
            candidates = new String[] { p + "index.html" };
        } else {
            candidates = new String[] { p, p + "/index.html", p + ".html" };
        }
        for (String c : candidates) {
            if (assetExists(c)) return c;
        }
        return null;
    }

    /** M212d：后台线程绝不能直接碰 WebView —— Android 会抛
     *  "A WebView method was called on thread 'Thread-N'" 把整个 App 干掉
     *  （用户实测：选完 APK 拷完文件回调时崩）。所有后台回调统一走这里。 */
    private void evalJsOnUi(final String js) {
        runOnUiThread(() -> {
            try {
                if (web != null) web.evaluateJavascript(js, null);
            } catch (Throwable t) {
                Log.e(TAG, "evaluateJavascript fail", t);
            }
        });
    }

    private static boolean isText(String mime) {
        return mime.startsWith("text/") || mime.contains("javascript") || mime.contains("json")
                || mime.contains("xml") || mime.contains("svg");
    }

    private static String mimeOf(String path) {
        int dot = path.lastIndexOf('.');
        if (dot < 0) return "application/octet-stream";
        String ext = path.substring(dot + 1).toLowerCase(Locale.ROOT);
        String m = MIME.get(ext);
        return m == null ? "application/octet-stream" : m;
    }

    /* ===== M549：原生 tap 转发 —— 光标/选区手柄是 Chromium 原生层画的，
     *  手指按在手柄上时页面收不到任何触摸事件（Chromium 手势层先截走）。
     *  壳在这里识别「快速单击」，把屏幕坐标换算成 WebView CSS 坐标转给 JS；
     *  页面侧 window.__axvNativeTap(x,y) 自行判断是否落在手柄热区（编辑器内才响应）。 */
    private float nTapDownX, nTapDownY;
    private boolean nTapTracking;

    @Override
    public boolean dispatchTouchEvent(MotionEvent ev) {
        if (web != null) {
            int action = ev.getActionMasked();
            if (action == MotionEvent.ACTION_DOWN) {
                nTapDownX = ev.getRawX();
                nTapDownY = ev.getRawY();
                nTapTracking = ev.getPointerCount() == 1;
            } else if (nTapTracking && action == MotionEvent.ACTION_UP) {
                nTapTracking = false;
                long dur = ev.getEventTime() - ev.getDownTime();
                float dx = ev.getRawX() - nTapDownX;
                float dy = ev.getRawY() - nTapDownY;
                float slop = ViewConfiguration.get(this).getScaledTouchSlop();
                // M550：手柄很小，按住稍久/抖动常见 → 时长放宽到 800ms、位移放宽到 2×slop
                if (dur < 800 && dx * dx + dy * dy <= (slop * 2) * (slop * 2)) {
                    try {
                        int[] loc = new int[2];
                        web.getLocationOnScreen(loc);
                        int ww = Math.max(1, web.getWidth());
                        int wh = Math.max(1, web.getHeight());
                        // M551：传「占 WebView 宽高的比例」而不是像素 —— density/viewport 缩放怎么变都对得上
                        //  （之前按 density 除，WebView 一旦有缩放/initial-scale 就偏了，表现为点击热区“偶尔失灵”）
                        float fx = (ev.getRawX() - loc[0]) / (float) ww;
                        float fy = (ev.getRawY() - loc[1]) / (float) wh;
                        if (fx < 0f || fx > 1f || fy < 0f || fy > 1f) {
                            return super.dispatchTouchEvent(ev);
                        }
                        web.evaluateJavascript(
                            "window.__axvNativeTap&&window.__axvNativeTap(" + fx + "," + fy + ",1)", null);
                    } catch (Throwable t) {
                        Log.e(TAG, "native tap fwd", t);
                    }
                }
            } else if (action == MotionEvent.ACTION_MOVE || action == MotionEvent.ACTION_CANCEL) {
                float dx = ev.getRawX() - nTapDownX;
                float dy = ev.getRawY() - nTapDownY;
                float slop = ViewConfiguration.get(this).getScaledTouchSlop() * 2;
                if (dx * dx + dy * dy > slop * slop) nTapTracking = false;
            }
        }
        return super.dispatchTouchEvent(ev);
    }

    /** M550：抑制 WebView 原生文本选择工具栏（ActionMode，带「网页搜索」那套）——
     *  编辑器自己弹菜单，两套工具栏同时出现就会「左耳弹系统菜单」这种怪象。
     *  JS 在代码编辑器聚焦时打开（走 Bridge.setSelectionToolbarSuppressed），失焦关闭，
     *  这样 App 里普通输入框的原生粘贴工具栏不受影响。 */
    private volatile boolean suppressActionMode;

    @Override
    public ActionMode onWindowStartingActionMode(ActionMode.Callback callback) {
        if (suppressActionMode) return null;
        return super.onWindowStartingActionMode(callback);
    }

    @Override
    public ActionMode onWindowStartingActionMode(ActionMode.Callback callback, int type) {
        if (suppressActionMode) return null;
        return super.onWindowStartingActionMode(callback, type);
    }

    @Override
    public void onBackPressed() {
        if (web == null) {
            super.onBackPressed();
            return;
        }
        /* M100：先问 JS 有没有浮层要关（面板/弹窗/图标编辑器），
         * 以前只判 canGoBack()，而 SPA 浮层不进历史栈 → 面板开着按返回直接退出 App。 */
        if (backAsking) return; // 防连按：等上一次回调
        backAsking = true;
        try {
            web.evaluateJavascript(
                "(function(){try{return window.__axvHandleBack?window.__axvHandleBack():'0'}catch(e){return '0'}})()",
                new ValueCallback<String>() {
                    @Override
                    public void onReceiveValue(String value) {
                        backAsking = false;
                        boolean handled = value != null && value.contains("1");
                        if (handled) return;
                        if (web != null && web.canGoBack()) {
                            web.goBack();
                            return;
                        }
                        finish();
                    }
                }
            );
        } catch (Throwable t) {
            backAsking = false;
            Log.e(TAG, "back via js", t);
            if (web.canGoBack()) web.goBack();
            else finish();
        }
    }

    /* ===== M32b：JS 桥自愈 =====
     * 现象：WebView 重载/渲染进程重启后，页面里 window.AxvNative 还在，但 Java 对象已从
     * 注册表掉丢，调用就报「Java bridge method can't be invoked on a non-injected object」。
     * 对策：① 强引用桥实例（防 GC）；② 每次 onResume 重新注入一遍；
     *      ③ JS 侧先 aiPing 探活，探不到就自动回退 fetch。 */
    @Override
    protected void onResume() {
        super.onResume();
        try {
            if (bridge == null) bridge = new Bridge();
            if (web != null) web.addJavascriptInterface(bridge, "AxvNative");
        } catch (Throwable t) {
            Log.e(TAG, "re-inject bridge", t);
        }
        // M356：启动/回前台时检查读写权限（All-files-access），缺了引导获取（maybeGuidePermissions 是 MainActivity 顶层方法，裸调）
        maybeGuidePermissions();
    }

    @Override
    protected void onDestroy() {
        if (web != null) {
            ViewGroup parent = (ViewGroup) web.getParent();
            if (parent != null) parent.removeView(web);
            web.destroy();
            web = null;
        }
        if (runtimeLogRx != null) {
            try {
                unregisterReceiver(runtimeLogRx);
            } catch (Throwable t) {
                /* 没注册成功 / 已注销 */
            }
            runtimeLogRx = null;
        }
        super.onDestroy();
    }
}
