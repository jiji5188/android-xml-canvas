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
