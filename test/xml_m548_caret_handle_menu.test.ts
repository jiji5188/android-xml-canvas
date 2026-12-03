import { describe, expect, it } from "vitest";
import { readFileSync } from "node:fs";
import path from "node:path";

const SRC = readFileSync(path.join(process.cwd(), "components/CodeEditor.tsx"), "utf8");

describe("M548 无选中时光标手柄点击 → 通用菜单（粘贴/全选/查找）", () => {
  it("caretHandleAt 判定：光标下方水滴带（M550 放宽到 x ±44，y bottom-10 ~ bottom+64）", () => {
    expect(SRC).toContain("const caretHandleAt = (view: EditorView, x: number, y: number): boolean =>");
    expect(SRC).toContain("y >= c.bottom - 10 && y <= c.bottom + 64");
  });

  it("mousedown：无选区且点光标手柄 → 通用菜单", () => {
    expect(SRC).toContain("if (!range && caretHandleAt(view, e.clientX, e.clientY)) {");
    expect(SRC).toContain("openMenuRef.current?.({ x: e.clientX, y: e.clientY });");
  });

  it("touchend：点光标手柄弹菜单并压掉合成 mousedown（不重复弹）", () => {
    expect(SRC).toContain("if (!r && caretHandleAt(v, pt.clientX, pt.clientY)) {");
    expect(SRC).toContain("openMenuRef.current?.({ x: pt.clientX, y: pt.clientY });");
  });

  it("长按等完仍无选区且点在光标手柄 → 通用菜单（不破坏长按选词）", () => {
    expect(SRC).toContain("if (v2 && caretHandleAt(v2, p.x, p.y)) openCtxMenu(p.x, p.y);");
  });

  it("openMenuRef 已挂载与清理", () => {
    expect(SRC).toContain("openMenuRef.current = (p) => openCtxMenu(p.x, p.y);");
    expect(SRC).toContain("openMenuRef.current = null;");
  });

  it("M549：壳层原生 tap 转发 —— 注册 window.__axvNativeTap，热区判定后弹对应菜单", () => {
    expect(SRC).toContain("w9.__axvNativeTap = (x: number, y: number, frac?: number) => {");
    expect(SRC).toContain("if (Date.now() - ctxMenuOpenedAt.current < 450) return;"); // 防双弹
    expect(SRC).toContain("pointHitsSelRef.current?.(v, px, py, range, 90)");
    expect(SRC).toContain("delete w10.__axvNativeTap;");
  });

  it("M551：坐标用比例传递（占 WebView 宽高的百分比，页面用 innerWidth 还原）", () => {
    expect(SRC).toContain("const px = frac ? x * window.innerWidth : x;");
    expect(SRC).toContain("const py = frac ? y * window.innerHeight : y;");
    const JAVA2 = readFileSync(path.join(process.cwd(), "apk/src/com/jiji/axv/MainActivity.java"), "utf8");
    expect(JAVA2).toContain("float fx = (ev.getRawX() - loc[0]) / (float) ww;");
    expect(JAVA2).toContain("window.__axvNativeTap(\" + fx + \",\" + fy + \",1)");
  });

  it("M549：壳 MainActivity.java 有 dispatchTouchEvent 转发（源码护栏）", () => {
    const JAVA = readFileSync(path.join(process.cwd(), "apk/src/com/jiji/axv/MainActivity.java"), "utf8");
    expect(JAVA).toContain("public boolean dispatchTouchEvent(MotionEvent ev)");
    expect(JAVA).toContain("window.__axvNativeTap&&window.__axvNativeTap(");
    expect(JAVA).toContain("getScaledTouchSlop()");
  });
});
