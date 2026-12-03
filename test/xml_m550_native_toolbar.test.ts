import { describe, expect, it } from "vitest";
import { readFileSync } from "node:fs";
import path from "node:path";

const SRC = readFileSync(path.join(process.cwd(), "components/CodeEditor.tsx"), "utf8");
const JAVA = readFileSync(path.join(process.cwd(), "apk/src/com/jiji/axv/MainActivity.java"), "utf8");

describe("M550 压掉 WebView 原生选择工具栏（左耳弹系统菜单的根因）", () => {
  it("壳：suppressActionMode 开关 + 两个 onWindowStartingActionMode 重载返回 null", () => {
    expect(JAVA).toContain("private volatile boolean suppressActionMode;");
    expect(JAVA).toContain("public ActionMode onWindowStartingActionMode(ActionMode.Callback callback) {");
    expect(JAVA).toContain("public ActionMode onWindowStartingActionMode(ActionMode.Callback callback, int type) {");
    expect(JAVA).toContain("if (suppressActionMode) return null;");
    expect(JAVA).toContain("import android.view.ActionMode;");
  });

  it("Bridge 暴露 setSelectionToolbarSuppressed（JS 可调）", () => {
    expect(JAVA).toContain("public void setSelectionToolbarSuppressed(boolean on) {");
    expect(JAVA).toContain("suppressActionMode = on;");
  });

  it("页面：编辑器 focus → 打开抑制；blur/卸载 → 关闭", () => {
    expect(SRC).toContain("setSelectionToolbarSuppressed?.(on);");
    expect(SRC).toContain("bridgeEl.addEventListener(\"focus\", onEditorFocus);");
    expect(SRC).toContain("bridgeEl.addEventListener(\"blur\", onEditorBlur);");
    expect(SRC).toContain("setNativeToolbarSuppressed(false);");
  });

  it("页面：光标手柄热区放宽到 ±44 / bottom-10~+64", () => {
    expect(SRC).toContain("const xl = c.left - 44;");
    expect(SRC).toContain("y >= c.bottom - 10 && y <= c.bottom + 64");
  });

  it("壳：tap 判定放宽（800ms / 2×slop）— 手柄小、按住久/抖动常见", () => {
    expect(JAVA).toContain("if (dur < 800 && dx * dx + dy * dy <= (slop * 2) * (slop * 2)) {");
  });
});
