import { describe, expect, it } from "vitest";
import { axvRuntimeSources } from "../lib/xml/axv-runtime";

// M490：取消注入「▤ 日志」页面手柄/抽屉 —— App 页面干净，日志只走广播上报工具
describe("M490 注入源码不再包含页面 UI", () => {
  const src = axvRuntimeSources("com.demo").map((s) => s.code).join("\n");

  it("没有任何 View/ decorView / 把手代码", () => {
    expect(src).not.toContain("android.view");
    expect(src).not.toContain("android.widget");
    expect(src).not.toContain("decorView");
    expect(src).not.toContain("▤ 日志");
    expect(src).not.toContain("TAG_ROOT");
    expect(src).not.toContain("ClipboardManager");
  });

  it("保留日志采集与上报：崩溃钩子 / 生命周期 / 广播", () => {
    expect(src).toContain("Thread.setDefaultUncaughtExceptionHandler");
    expect(src).toContain("registerActivityLifecycleCallbacks");
    expect(src).toContain("com.jiji.axv.RUNTIME_LOG");
    expect(src).toContain("sendBroadcast");
    expect(src).toContain("putExtra(\"level\"");
  });

  it("保留环形缓冲（工具侧悬浮展示未来可用 dump 取历史）", () => {
    expect(src).toContain("public static String dump(int max)");
    expect(src).toContain("ArrayDeque<String>");
  });

  it("生成的 Java 花括号配平（防止模板改动引入语法残缺）", () => {
    const java = axvRuntimeSources("com.demo")[0].code;
    const open = (java.match(/\{/g) || []).length;
    const close = (java.match(/\}/g) || []).length;
    expect(open).toBe(close);
  });
});
