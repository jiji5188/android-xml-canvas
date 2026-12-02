// M518：编译期把 android.util.Log 调用改走注入的 AxvLog 兼容层（方案 B，不依赖 logcat）
import { describe, expect, it } from "vitest";
import {
  axvLogShimSource,
  axvLogShimFqn,
  rewriteAndroidLog,
  rewriteLogCallsInSources,
} from "../lib/xml/axv-runtime";

const PKG = "com.momo.ReturnSystem";

describe("M518 AxvLog 兼容层源码", () => {
  it("路径与包名一致，签名覆盖 Log 常用方法", () => {
    const s = axvLogShimSource(PKG);
    expect(s.path).toBe("src/com/momo/ReturnSystem/axvlog/AxvLog.java");
    expect(s.code).toContain("package com.momo.ReturnSystem.axvlog;");
    expect(s.code).toContain("public final class AxvLog");
    expect(s.code).toContain("public static int d(String tag, String msg)");
    expect(s.code).toContain("public static int e(String tag, String msg, Throwable tr)");
    expect(s.code).toContain("public static int wtf(String tag, String msg)");
    expect(s.code).toContain("public static String getStackTraceString(Throwable tr)");
    expect(s.code).toContain("public static final int WARN = 5;");
    expect(s.code).toContain("AxvRuntimeLog.log(s);");
    expect(s.code).not.toContain("import androidx");
    expect(axvLogShimFqn(PKG)).toBe("com.momo.ReturnSystem.axvlog.AxvLog");
  });
});

describe("M518 rewriteAndroidLog", () => {
  it("import + Log.d 调用 → 改走 AxvLog", () => {
    const code = [
      "package com.momo.ReturnSystem;",
      "import android.util.Log;",
      "public class A {",
      "  void f() { Log.d(\"TAG\", \"hi\"); Log.e(\"TAG\", \"bad\", new RuntimeException()); }",
      "}",
    ].join("\n");
    const r = rewriteAndroidLog(code, PKG);
    expect(r.changed).toBe(true);
    expect(r.code).toContain("import com.momo.ReturnSystem.axvlog.AxvLog;");
    expect(r.code).not.toContain("import android.util.Log;");
    expect(r.code).toContain('AxvLog.d("TAG", "hi")');
    expect(r.code).toContain('AxvLog.e("TAG", "bad", new RuntimeException())');
  });

  it("全限定调用 android.util.Log.e(...) → AxvLog.e(...) 且补 import", () => {
    const code = ["package com.a;", "class B { void f() { android.util.Log.e(\"T\", \"x\"); } }"].join("\n");
    const r = rewriteAndroidLog(code, "com.a");
    expect(r.changed).toBe(true);
    expect(r.code).toContain('AxvLog.e("T", "x")');
    expect(r.code).toContain("import com.a.axvlog.AxvLog;");
    expect(r.code).not.toContain("android.util.Log");
  });

  it("静态导入 static Log.d 也改走 AxvLog", () => {
    const code = [
      "package com.a;",
      "import static android.util.Log.d;",
      "class C { void f() { d(\"T\", \"m\"); } }",
    ].join("\n");
    const r = rewriteAndroidLog(code, "com.a");
    expect(r.changed).toBe(true);
    expect(r.code).toContain("import static com.a.axvlog.AxvLog.d;");
    expect(r.code).not.toContain("android.util.Log");
  });

  it("常量 Log.WARN 一并改名（println 场景）", () => {
    const code = [
      "package com.a;",
      "import android.util.Log;",
      "class D { void f() { Log.println(Log.WARN, \"T\", \"m\"); } }",
    ].join("\n");
    const r = rewriteAndroidLog(code, "com.a");
    expect(r.code).toContain("AxvLog.println(AxvLog.WARN, \"T\", \"m\")");
  });

  it("字符串 / 注释里的 Log.d 不动", () => {
    const code = [
      "package com.a;",
      "class E {",
      "  // Log.d(\"T\", \"comment\")",
      "  String s = \"Log.d(1)\";",
      "  /* Log.e(x) */",
      "}",
    ].join("\n");
    const r = rewriteAndroidLog(code, "com.a");
    expect(r.changed).toBe(false);
    expect(r.code).toBe(code);
  });

  it("没引用 Log 的文件原样返回", () => {
    const code = "package com.a;\nclass F { int x = 1; }";
    const r = rewriteAndroidLog(code, "com.a");
    expect(r.changed).toBe(false);
    expect(r.code).toBe(code);
  });

  it("用户自己声明了 class Log → 整体跳过", () => {
    const code = [
      "package com.a;",
      "class Log { void d(String a, String b) {} }",
      "class G { void f() { Log.d(\"T\", \"m\"); } }",
    ].join("\n");
    const r = rewriteAndroidLog(code, "com.a");
    expect(r.changed).toBe(false);
    expect(r.code).toBe(code);
  });

  it("MyLog.d 之类不误伤", () => {
    const code = ["package com.a;", "import android.util.Log;", "class H { void f() { MyLog.d(\"T\", \"m\"); } }"].join("\n");
    const r = rewriteAndroidLog(code, "com.a");
    // import 本身仍会改（文件确实 import 了 Log），但 MyLog 调用保持原样
    expect(r.code).toContain('MyLog.d("T", "m")');
  });

  it("转义字符串里的引号不影响后续识别", () => {
    const code = [
      "package com.a;",
      "import android.util.Log;",
      "class I { void f() { String s = \"a\\\"b\"; Log.i(\"T\", s); } }",
    ].join("\n");
    const r = rewriteAndroidLog(code, "com.a");
    expect(r.code).toContain('AxvLog.i("T", s)');
    expect(r.code).toContain('String s = "a\\"b";');
  });
});

describe("M518 rewriteLogCallsInSources", () => {
  it("只统计真改了的文件数", () => {
    const sources = [
      { path: "A.java", code: "package com.a;\nimport android.util.Log;\nclass A { void f(){ Log.d(\"T\",\"m\"); } }" },
      { path: "B.java", code: "package com.a;\nclass B { int x; }" },
      { path: "C.java", code: "package com.a;\nclass C { void f(){ android.util.Log.w(\"T\",\"m\"); } }" },
    ];
    const r = rewriteLogCallsInSources(sources, "com.a");
    expect(r.changed).toBe(2);
    expect(r.sources[0].code).toContain("AxvLog.d(");
    expect(r.sources[1].code).toBe(sources[1].code);
    expect(r.sources[2].code).toContain("AxvLog.w(");
  });
});
