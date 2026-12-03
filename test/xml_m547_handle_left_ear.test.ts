import { describe, expect, it } from "vitest";
import { readFileSync } from "node:fs";
import path from "node:path";

const SRC = readFileSync(path.join(process.cwd(), "components/CodeEditor.tsx"), "utf8");

describe("M547 左耳长按仍走无选中路线（源码护栏）", () => {
  it("触摸判定加 maxTouchPoints（APK WebView matchMedia 报 fine）", () => {
    expect(SRC).toContain("(navigator.maxTouchPoints ?? 0) > 0");
  });

  it("手柄带判定改成包围盒（下方 bandBelow，tap=40 长按=90）", () => {
    expect(SRC).toContain("pointHitsSelRef.current = (view, x, y, r, bandBelow = 90)");
    expect(SRC).toContain("pointHitsSelRef.current?.(view, e.clientX, e.clientY, range, 40)");
    expect(SRC).toContain("pointHitsSelRef.current?.(v, pt.clientX, pt.clientY, r, 40)");
  });

  it("长按分三条路：活选区立刻弹；只有记录+带内→等一会弹记录菜单；选区外→清记录", () => {
    expect(SRC).toContain("memoryFallback: true");
    expect(SRC).toContain("if (liveSel) {");
    expect(SRC).toContain("else if (lastSelRangeRef.current) {");
  });
});
