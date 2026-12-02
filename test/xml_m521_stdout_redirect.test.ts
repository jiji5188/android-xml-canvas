// M521：System.out / System.err 接管 —— println 也要进「运行日志」抽屉
import { describe, expect, it } from "vitest";
import { axvRuntimeSources, rewriteAndroidLog } from "../lib/xml/axv-runtime";

function runtimeCode(pkg = "com.demo.app"): string {
  const src = axvRuntimeSources(pkg).find((s) => s.path.endsWith("AxvRuntimeLog.java"));
  expect(src).toBeTruthy();
  return src!.code;
}

describe("M521 System.out 接管", () => {
  const code = runtimeCode();

  it("install 里装了 System.setOut / System.setErr", () => {
    expect(code).toContain("System.setOut(");
    expect(code).toContain("System.setErr(");
    expect(code).toContain("new java.io.PrintStream(");
  });

  it("有按行切分的 OutputStream 包装器（LineTap）", () => {
    expect(code).toContain("class LineTap extends java.io.OutputStream");
    // 换行时上报，级别前缀进说明行
    expect(code).toContain('"/stdout: "');
  });

  it("仍保留 logcat + 广播两条老通道（不回归 M286/M288）", () => {
    expect(code).toContain("Log.i(TAG, m)");
    expect(code).toContain("RUNTIME_LOG");
  });

  it("包装器不关闭原始流（避免第三方 System.out.close() 炸掉后续输出）", () => {
    // LineTap 不 override close → 默认 no-op；这里只断言没有把 orig.close() 写进包装器
    const tapBody = code.slice(code.indexOf("class LineTap"), code.indexOf("private static String name(Activity a)"));
    expect(tapBody).not.toContain("orig.close()");
  });
});

describe("M521 不影响 M518 的 Log 改写", () => {
  it("System.out 不会被源码改写（靠运行时接管，不改用户代码）", () => {
    const src = 'import android.util.Log;\nclass A { void f(){ Log.d("T","x"); System.out.println("hi"); } }';
    const r = rewriteAndroidLog(src, "com.demo.app");
    expect(r.changed).toBe(true);
    expect(r.code).toContain("System.out.println");
    expect(r.code).toContain("AxvLog.d(");
    expect(r.code).toContain("import com.demo.app.axvlog.AxvLog;");
  });
});
