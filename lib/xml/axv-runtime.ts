// lib/xml/axv-runtime.ts — M286：打包时把「运行日志上报」注入生成的 APK；M490 起不再注入页面 UI
//
// 目标：用户在手机上跑自己打出来的 App 时，运行期日志（生命周期 / 崩溃 / 手动 log）能回到工具里看，
// 不用连电脑、不用 adb、不需要任何权限：
//   · 一个 ContentProvider 在 Application.onCreate 之后、任何 Activity 之前被系统实例化
//     （androidx.startup 同款套路），在 onCreate 里注册 ActivityLifecycleCallbacks + 崩溃钩子
//   · M288：所有日志通过广播（setPackage 限定 AXV 编辑器）发给工具 → 灌进工具下方「运行日志」抽屉
//   · M490：不再往 App 页面挂把手/抽屉（用户要求 App 页面干净）；工具侧以后可以用悬浮窗展示
//
// 为什么用 provider 而不是 android:name=".AxvApp"：不能覆盖用户自己的 Application 类。
//
// 纯字符串生成 + 纯函数，方便单测；不依赖任何 androidx，只吃 android.jar。

/** 注入类所在子包（相对项目包名） */
export const AXV_LOG_SUBPKG = "axvlog";

/** 注入的两个类名 */
export const AXV_LOG_CLASS = "AxvRuntimeLog";
export const AXV_PROVIDER_CLASS = "AxvLogProvider";
/** M518：android.util.Log 的兼容层类名（编译期把用户代码里的 Log 调用改走它） */
export const AXV_LOG_SHIM_CLASS = "AxvLog";

/** 生成 provider 的 authorities（同包唯一即可，不需要真的能访问） */
export function axvLogAuthorities(pkg: string): string {
  return `${pkg}.${AXV_LOG_SUBPKG}.provider`;
}

/** 注入类的全限定名 */
export function axvLogProviderFqn(pkg: string): string {
  return `${pkg}.${AXV_LOG_SUBPKG}.${AXV_PROVIDER_CLASS}`;
}

function runtimeJava(pkg: string): string {
  const sp = `${pkg}.${AXV_LOG_SUBPKG}`;
  return `package ${sp};

import android.app.Activity;
import android.app.Application;
import android.content.Context;
import android.content.Intent;
import android.os.Bundle;
import android.util.Log;
import java.text.SimpleDateFormat;
import java.util.ArrayDeque;
import java.util.Date;
import java.util.Locale;

/**
 * AXV 运行日志（M286，由 AXV 打包器自动注入）
 * 用法：AxvRuntimeLog.log("自定义日志");
 * 界面：无——M490 起不再注入任何页面元素；日志走 logcat(tag AXV) + 广播到 AXV 工具「运行日志」抽屉。
 * M521：install 时接管 System.out / System.err，按行转发到运行日志（解决 App 里 println 看不到的问题）。
 */
public final class ${AXV_LOG_CLASS} {
    private static final String TAG = "AXV";
    private static final int MAX = 800;
    private static final ArrayDeque<String> LINES = new ArrayDeque<String>();
    private static final SimpleDateFormat FMT = new SimpleDateFormat("HH:mm:ss.SSS", Locale.US);
    private static boolean installed;
    private static Thread.UncaughtExceptionHandler prevHandler;

    /** M288：广播给 AXV 编辑器（真机同机装机时，日志直接进编辑器抽屉的「运行日志」tab） */
    private static final String AXV_EDITOR_PKG = "com.jiji.axv";
    private static final String AXV_LOG_ACTION = "com.jiji.axv.RUNTIME_LOG";
    private static Context sAppCtx;

    /** M289：设备语言不是中文时抽屉/日志文案走英文（Locale 在类加载时定一次） */
    private static final boolean EN_UI = !"zh".equalsIgnoreCase(Locale.getDefault().getLanguage());
    static String L(String zh, String en) {
        return EN_UI ? en : zh;
    }

    private ${AXV_LOG_CLASS}() {
    }

    /** 记一条日志（线程安全）。
     *  M286：进内存环形缓冲 + logcat（tag AXV）
     *  M288：同时广播给 AXV 编辑器 → 编辑器抽屉「运行日志」tab 直接看
     *  异常里也别调，避免递归。 */
    public static void log(String msg) {
        String m = msg == null ? "null" : msg;
        String line = FMT.format(new Date()) + "  " + m;
        synchronized (LINES) {
            LINES.addLast(line);
            while (LINES.size() > MAX) {
                LINES.removeFirst();
            }
        }
        Log.i(TAG, m);
        broadcastToEditor(m);
    }

    /** M288：广播一条日志给编辑器（失败静默，绝不影响用户 App） */
    private static void broadcastToEditor(final String m) {
        final Context c = sAppCtx;
        if (c == null) {
            return;
        }
        try {
            Intent it = new Intent(AXV_LOG_ACTION);
            // setPackage 限定了唯一收件人，别的 App 收不到（也不需要任何权限）
            it.setPackage(AXV_EDITOR_PKG);
            it.putExtra("appPkg", c.getPackageName());
            it.putExtra("line", m);
            it.putExtra("level", m.startsWith("E/") ? "crash" : "log");
            it.putExtra("ts", System.currentTimeMillis());
            c.sendBroadcast(it);
        } catch (Throwable t) {
            /* 广播不被允许 / 编辑器没装 → 静默，不影响 App */
        }
    }

    /** 由 AxvLogProvider.onCreate 调用；重复调用无副作用。 */
    public static void install(Context ctx) {
        if (installed) {
            return;
        }
        installed = true;
        if (ctx == null) {
            return;
        }
        final Context appCtx = ctx.getApplicationContext();
        sAppCtx = appCtx;
        // M521：接管标准输出/错误流 —— App 里 System.out.println(...) 也进「运行日志」抽屉
        //   （Android 上 stdout 默认丢到 /dev/null，不接管的话 println 完全看不见）
        try {
            java.io.PrintStream oldOut = System.out;
            java.io.PrintStream oldErr = System.err;
            System.setOut(new java.io.PrintStream(new LineTap(oldOut, "I"), true));
            System.setErr(new java.io.PrintStream(new LineTap(oldErr, "W"), true));
        } catch (Throwable ignore) {
        }
        prevHandler = Thread.getDefaultUncaughtExceptionHandler();
        Thread.setDefaultUncaughtExceptionHandler(new Thread.UncaughtExceptionHandler() {
            @Override
            public void uncaughtException(Thread t, Throwable e) {
                try {
                    log(L("E/未捕获异常 ", "E/Uncaught ") + e);
                    StackTraceElement[] st = e.getStackTrace();
                    int n = st.length < 14 ? st.length : 14;
                    for (int i = 0; i < n; i++) {
                        log("E/    at " + st[i].toString());
                    }
                    Throwable c = e.getCause();
                    int guard = 0;
                    while (c != null && guard++ < 5) {
                        log(L("E/原因 ", "E/Caused by ") + c);
                        c = c.getCause();
                    }
                } catch (Throwable ignore) {
                }
                if (prevHandler != null) {
                    prevHandler.uncaughtException(t, e);
                }
            }
        });
        if (appCtx instanceof Application) {
            ((Application) appCtx).registerActivityLifecycleCallbacks(new Application.ActivityLifecycleCallbacks() {
                @Override
                public void onActivityCreated(Activity a, Bundle b) {
                    log(L("生命周期 onCreate → ", "onCreate → ") + name(a));
                }

                @Override
                public void onActivityStarted(Activity a) {
                    log(L("生命周期 onStart → ", "onStart → ") + name(a));
                }

                @Override
                public void onActivityResumed(Activity a) {
                    log(L("生命周期 onResume → ", "onResume → ") + name(a));
                }

                @Override
                public void onActivityPaused(Activity a) {
                    log(L("生命周期 onPause → ", "onPause → ") + name(a));
                }

                @Override
                public void onActivityStopped(Activity a) {
                    log(L("生命周期 onStop → ", "onStop → ") + name(a));
                }

                @Override
                public void onActivitySaveInstanceState(Activity a, Bundle b) {
                }

                @Override
                public void onActivityDestroyed(Activity a) {
                    log(L("生命周期 onDestroy → ", "onDestroy → ") + name(a));
                }
            });
        }
        log(L("AXV 运行日志已启用：日志上报工具「运行日志」抽屉（App 内无界面元素）", "AXV runtime log enabled: logs are reported to the AXV tool's run-log drawer (no UI in this app)"));
    }

    /** 日志条数 */
    public static int size() {
        synchronized (LINES) {
            return LINES.size();
        }
    }

    public static void clear() {
        synchronized (LINES) {
            LINES.clear();
        }
    }

    /** 导出最后 max 行（给抽屉/复制用） */
    public static String dump(int max) {
        StringBuilder sb = new StringBuilder();
        synchronized (LINES) {
            int skip = LINES.size() - max;
            int i = 0;
            for (String s : LINES) {
                if (i++ < skip) {
                    continue;
                }
                sb.append(s).append('\\n');
            }
        }
        return sb.toString();
    }

    /** M521：OutputStream 包装器 —— 透传写原始流，同时按行转发到运行日志 */
    private static final class LineTap extends java.io.OutputStream {
        private final java.io.OutputStream orig;
        private final java.io.ByteArrayOutputStream buf = new java.io.ByteArrayOutputStream();
        private final String level;

        LineTap(java.io.OutputStream orig, String level) {
            this.orig = orig;
            this.level = level;
        }

        @Override
        public synchronized void write(int b) {
            try {
                if (orig != null) {
                    orig.write(b);
                }
            } catch (Throwable ignore) {
            }
            feed(new byte[] { (byte) b }, 0, 1);
        }

        @Override
        public synchronized void write(byte[] b, int off, int len) {
            try {
                if (orig != null) {
                    orig.write(b, off, len);
                }
            } catch (Throwable ignore) {
            }
            feed(b, off, len);
        }

        private void feed(byte[] b, int off, int len) {
            for (int i = off; i < off + len; i++) {
                byte c = b[i];
                if (c == '\\n') {
                    String s;
                    try {
                        s = buf.toString("UTF-8");
                    } catch (Throwable t) {
                        s = buf.toString();
                    }
                    buf.reset();
                    if (s.length() > 0 && s.charAt(s.length() - 1) == '\\r') {
                        s = s.substring(0, s.length() - 1);
                    }
                    log(level + "/stdout: " + s);
                } else {
                    buf.write(c);
                }
            }
        }

        @Override
        public synchronized void flush() {
            try {
                if (orig != null) {
                    orig.flush();
                }
            } catch (Throwable ignore) {
            }
        }
    }

    private static String name(Activity a) {
        if (a == null) {
            return "?";
        }
        String s = a.getClass().getName();
        int i = s.lastIndexOf('.');
        return i >= 0 ? s.substring(i + 1) : s;
    }

}
`;
}

function providerJava(pkg: string): string {
  const sp = `${pkg}.${AXV_LOG_SUBPKG}`;
  return `package ${sp};

import android.content.ContentProvider;
import android.content.ContentValues;
import android.database.Cursor;
import android.net.Uri;

/**
 * AXV 运行日志安装器（M286，由 AXV 打包器自动注入）
 * 系统会在 Application.onCreate 之后、第一个 Activity 之前实例化本 provider，
 * 借这个时机装上生命周期/崩溃钩子与日志抽屉（androidx.startup 同款套路）。
 */
public class ${AXV_PROVIDER_CLASS} extends ContentProvider {
    @Override
    public boolean onCreate() {
        ${AXV_LOG_CLASS}.install(getContext());
        return true;
    }

    @Override
    public Cursor query(Uri uri, String[] projection, String selection, String[] selectionArgs, String sortOrder) {
        return null;
    }

    @Override
    public String getType(Uri uri) {
        return null;
    }

    @Override
    public Uri insert(Uri uri, ContentValues values) {
        return null;
    }

    @Override
    public int delete(Uri uri, String selection, String[] selectionArgs) {
        return 0;
    }

    @Override
    public int update(Uri uri, ContentValues values, String selection, String[] selectionArgs) {
        return 0;
    }
}
`;
}

/** 源文件相对路径（放到 src/<pkg 路径>/axvlog/ 下，包声明与路径一致） */
export function axvRuntimeSources(pkg: string): { path: string; code: string }[] {
  const dir = `src/${pkg.replace(/\./g, "/")}/${AXV_LOG_SUBPKG}`;
  return [
    { path: `${dir}/${AXV_LOG_CLASS}.java`, code: runtimeJava(pkg) },
    { path: `${dir}/${AXV_PROVIDER_CLASS}.java`, code: providerJava(pkg) },
  ];
}

/** M518：android.util.Log 兼容层全限定名 */
export function axvLogShimFqn(pkg: string): string {
  return `${pkg}.${AXV_LOG_SUBPKG}.${AXV_LOG_SHIM_CLASS}`;
}

/** M518：兼容层源码 —— 与 android.util.Log 常用静态方法同签名，内部转发到 AxvRuntimeLog。 */
function shimJava(pkg: string): string {
  const sp = `${pkg}.${AXV_LOG_SUBPKG}`;
  return `package ${sp};

/**
 * AXV 日志兼容层（M518，由 AXV 打包器自动注入）
 * 打包时会把用户源码里的 android.util.Log 调用改走本类（同签名），
 * 日志因此能回传到 AXV 工具的「运行日志」抽屉，不依赖 logcat。
 */
public final class ${AXV_LOG_SHIM_CLASS} {
    public static final int VERBOSE = 2;
    public static final int DEBUG = 3;
    public static final int INFO = 4;
    public static final int WARN = 5;
    public static final int ERROR = 6;
    public static final int ASSERT = 7;

    private ${AXV_LOG_SHIM_CLASS}() {
    }

    private static int put(String lv, String tag, String msg, Throwable tr) {
        String s = lv + "/" + (tag == null ? "null" : tag) + ": " + (msg == null ? "null" : msg);
        if (tr != null) {
            s = s + "\\n" + getStackTraceString(tr);
        }
        ${AXV_LOG_CLASS}.log(s);
        return msg == null ? 0 : msg.length();
    }

    public static int v(String tag, String msg) { return put("V", tag, msg, null); }
    public static int v(String tag, String msg, Throwable tr) { return put("V", tag, msg, tr); }
    public static int d(String tag, String msg) { return put("D", tag, msg, null); }
    public static int d(String tag, String msg, Throwable tr) { return put("D", tag, msg, tr); }
    public static int i(String tag, String msg) { return put("I", tag, msg, null); }
    public static int i(String tag, String msg, Throwable tr) { return put("I", tag, msg, tr); }
    public static int w(String tag, String msg) { return put("W", tag, msg, null); }
    public static int w(String tag, String msg, Throwable tr) { return put("W", tag, msg, tr); }
    public static int w(String tag, Throwable tr) { return put("W", tag, "", tr); }
    public static int e(String tag, String msg) { return put("E", tag, msg, null); }
    public static int e(String tag, String msg, Throwable tr) { return put("E", tag, msg, tr); }
    public static int wtf(String tag, String msg) { return put("A", tag, msg, null); }
    public static int wtf(String tag, String msg, Throwable tr) { return put("A", tag, msg, tr); }
    public static int wtf(String tag, Throwable tr) { return put("A", tag, "", tr); }
    public static int println(int priority, String tag, String msg) {
        return put(String.valueOf(priority), tag, msg, null);
    }
    public static boolean isLoggable(String tag, int level) { return true; }
    public static String getStackTraceString(Throwable tr) {
        if (tr == null) {
            return "";
        }
        java.io.StringWriter sw = new java.io.StringWriter();
        tr.printStackTrace(new java.io.PrintWriter(sw));
        return sw.toString();
    }
}
`;
}

/** M518：兼容层源文件（只在使用日志替换时追加进编译集） */
export function axvLogShimSource(pkg: string): { path: string; code: string } {
  const dir = `src/${pkg.replace(/\./g, "/")}/${AXV_LOG_SUBPKG}`;
  return { path: `${dir}/${AXV_LOG_SHIM_CLASS}.java`, code: shimJava(pkg) };
}

export interface LogRewriteResult {
  code: string;
  changed: boolean;
}

/** 占位：禁止扫描器在字符串/注释里误改（M518） */
function scanRewrite(code: string, shimSimple: string): LogRewriteResult {
  let changed = false;
  let out = "";
  const n = code.length;
  let i = 0;
  // 0 代码 / 1 行注释 / 2 块注释 / 3 字符串 / 4 字符
  let st = 0;
  const FQ = "android.util.Log";
  while (i < n) {
    const c = code[i];
    if (st === 0) {
      if (c === '"') { st = 3; out += c; i++; continue; }
      if (c === "'") { st = 4; out += c; i++; continue; }
      if (c === "/" && code[i + 1] === "/") { st = 1; out += "//"; i += 2; continue; }
      if (c === "/" && code[i + 1] === "*") { st = 2; out += "/*"; i += 2; continue; }
      if (/[A-Za-z_$]/.test(c)) {
        let j = i;
        while (j < n && /[A-Za-z0-9_$]/.test(code[j])) j++;
        const word = code.slice(i, j);
        const prev = out.length ? out[out.length - 1] : "";
        const isMember = prev === ".";
        // android.util.Log.x(...) 全限定调用
        if (!isMember && code.startsWith(FQ, i)) {
          const after = code[i + FQ.length];
          if (after === ".") {
            out += shimSimple;
            changed = true;
            i += FQ.length;
            continue;
          }
        }
        // Log.x(...) 简单名调用
        if (word === "Log" && !isMember) {
          let k = j;
          while (k < n && (code[k] === " " || code[k] === "\t")) k++;
          if (code[k] === ".") {
            out += shimSimple;
            changed = true;
            i = j;
            continue;
          }
        }
        out += word;
        i = j;
        continue;
      }
      out += c;
      i++;
      continue;
    }
    if (st === 1) {
      out += c;
      i++;
      if (c === "\n") st = 0;
      continue;
    }
    if (st === 2) {
      if (c === "*" && code[i + 1] === "/") { out += "*/"; i += 2; st = 0; continue; }
      out += c;
      i++;
      continue;
    }
    // 字符串 / 字符：跳过转义
    if (c === "\\") {
      out += c + (code[i + 1] || "");
      i += 2;
      continue;
    }
    out += c;
    i++;
    if (st === 3 && c === '"') st = 0;
    else if (st === 4 && c === "'") st = 0;
  }
  return { code: out, changed };
}

/**
 * M518：把一段 Java 源码里的 android.util.Log 调用改走兼容层。
 * - import android.util.Log; → import <pkg>.axvlog.AxvLog;
 * - import static android.util.Log.d; → import static <pkg>.axvlog.AxvLog.d;
 * - Log.d(...) / android.util.Log.e(...) → AxvLog.d(...)
 * - 字符串/注释里的内容不动；用户自己声明了 class Log 的文件整体跳过。
 */
export function rewriteAndroidLog(code: string, pkg: string): LogRewriteResult {
  const shim = axvLogShimFqn(pkg);
  // 自身（兼容层/运行日志类）不处理
  if (code.includes(`package ${pkg}.${AXV_LOG_SUBPKG};`)) return { code, changed: false };
  // 文本块（Java 15+ """）里可能有假代码，加重风险 → 整体跳过
  if (code.includes('"""')) return { code, changed: false };
  // 用户自定义了类 Log → 不能改名，跳过
  if (/\b(class|interface|enum)\s+Log\b/.test(code)) return { code, changed: false };

  let changed = false;
  let text = code;
  const staticRe = /^([ \t]*)import\s+static\s+android\.util\.Log\s*\.\s*([A-Za-z_$][\w$]*|\*)\s*;[ \t]*$/gm;
  text = text.replace(staticRe, (_m, ind: string, member: string) => {
    changed = true;
    return `${ind}import static ${shim}.${member};`;
  });
  const plainRe = /^([ \t]*)import\s+android\.util\.Log\s*;[ \t]*$/gm;
  text = text.replace(plainRe, (_m, ind: string) => {
    changed = true;
    return `${ind}import ${shim};`;
  });
  const sc = scanRewrite(text, AXV_LOG_SHIM_CLASS);
  text = sc.code;
  if (sc.changed) changed = true;
  if (!changed) return { code, changed: false };
  // 确保有普通 import（全限定调用 / wildcard import 的情况）
  if (!new RegExp(`^[ \\t]*import\\s+${shim.replace(/\./g, "\\.")}\\s*;`, "m").test(text)) {
    const pm = /^([ \t]*)package\s+[\w.]+\s*;[ \t]*$/m.exec(text);
    if (pm) {
      const at = pm.index + pm[0].length;
      text = text.slice(0, at) + `\n\nimport ${shim};` + text.slice(at);
    } else {
      text = `import ${shim};\n` + text;
    }
  }
  return { code: text, changed: true };
}

/** M518：批量版本（只改真引用了 Log 的文件） */
export function rewriteLogCallsInSources(
  sources: { path: string; code: string }[],
  pkg: string,
): { sources: { path: string; code: string }[]; changed: number } {
  let changed = 0;
  const out = sources.map((s) => {
    const r = rewriteAndroidLog(s.code, pkg);
    if (r.changed) {
      changed++;
      return { path: s.path, code: r.code };
    }
    return s;
  });
  return { sources: out, changed };
}

export interface InjectResult {
  text: string;
  /** 是否真的插入了（false = 已有 / 找不到 <application>） */
  injected: boolean;
  /** 失败原因（没注入时给日志用） */
  reason?: "already" | "no-application" | "empty";
}

const PROVIDER_MARK = "axvlog.AxvLogProvider";

/**
 * 往 manifest 里注入日志 provider。
 * 注意：只有「注入的类真的会被编译进包」时才该调用，否则启动时 ClassNotFound。
 */
export function injectAxvLogProvider(manifestText: string, pkg: string): InjectResult {
  const text = manifestText || "";
  if (!text.trim()) return { text, injected: false, reason: "empty" };
  if (text.includes(PROVIDER_MARK)) return { text, injected: false, reason: "already" };
  const idx = text.lastIndexOf("</application>");
  if (idx < 0) return { text, injected: false, reason: "no-application" };
  const block =
    `        <provider\n` +
    `            android:name="${axvLogProviderFqn(pkg)}"\n` +
    `            android:authorities="${axvLogAuthorities(pkg)}"\n` +
    `            android:exported="false"\n` +
    `            android:initOrder="1000" />\n`;
  return { text: text.slice(0, idx) + block + text.slice(idx), injected: true };
}
