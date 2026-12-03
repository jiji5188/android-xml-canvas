import { describe, expect, it } from "vitest";
import { readFileSync } from "node:fs";
import path from "node:path";

const SRC = readFileSync(path.join(process.cwd(), "components/CodeEditor.tsx"), "utf8");

describe("M546 输入法触发时机（源码护栏）", () => {
  it("长按屏蔽 IME：touchstart 后长按窗口内 inputmode=none", () => {
    expect(SRC).toContain('el.setAttribute("inputmode", "none")');
    expect(SRC).toContain("setImeOff(true); // 先屏蔽 IME：接下来若是长按，输入法不会弹");
    expect(SRC).toContain("lpFired = true;");
  });

  it("点击才放开：键盘未显示时移除 inputmode 并重新聚焦", () => {
    expect(SRC).toContain("el.removeAttribute(\"inputmode\")");
    expect(SRC).toContain("if (isKbOpen()) return; // 已显示 → 忽略");
    expect(SRC).toContain("setImeOff(false);");
  });

  it("键盘可见性用 visualViewport 高度基线判定", () => {
    expect(SRC).toContain("window.visualViewport");
    expect(SRC).toContain("kbBaseHRef.current - h > 120");
  });

  it("点选区内/菜单已开/滚动/长按都不开键盘", () => {
    expect(SRC).toContain("if (ctxMenuRef.current) return; // 点击弹出了菜单 → 不开键盘");
    expect(SRC).toContain("if (r && pointHitsSelRef.current?.(v, pt.clientX, pt.clientY, r)) return;");
    expect(SRC).toContain("if (lpFired || moved || dur > LONG_PRESS_MS) return;");
  });
});
