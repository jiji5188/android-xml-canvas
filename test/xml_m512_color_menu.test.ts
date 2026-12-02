// @vitest-environment node
// M512：长按菜单「颜色选择器」——选中文本是 hex 颜色字面量时才显示
import { describe, expect, it } from "vitest";
import { readFileSync } from "node:fs";
import path from "node:path";
import { matchHexColorText } from "@/lib/xml/color-sel";

describe("M512 matchHexColorText 判定", () => {
  it("标准 6 位 #RRGGBB → 命中（保留原大小写）", () => {
    expect(matchHexColorText("#FF0000")).toBe("#FF0000");
    expect(matchHexColorText("#ff0000")).toBe("#ff0000");
    expect(matchHexColorText("  #1D1B20  ")).toBe("#1D1B20");
  });

  it("3/4/8 位也命中（Android 全部合法形态）", () => {
    expect(matchHexColorText("#FFF")).toBe("#FFF");
    expect(matchHexColorText("#8FFF")).toBe("#8FFF");
    expect(matchHexColorText("#80FF0000")).toBe("#80FF0000");
  });

  it("非颜色 → null", () => {
    expect(matchHexColorText("hello")).toBe(null);
    expect(matchHexColorText("@color/primary")).toBe(null); // 资源引用不弹
    expect(matchHexColorText("FF0000")).toBe(null); // 少了 #
    expect(matchHexColorText("#GGGGGG")).toBe(null); // 非法字符
    expect(matchHexColorText("#12345")).toBe(null); // 位数不对
    expect(matchHexColorText("#1234567")).toBe(null); // 位数不对
    expect(matchHexColorText("")).toBe(null);
    expect(matchHexColorText("#")).toBe(null);
  });
});

describe("M512 CodeEditor 接线（源码护栏）", () => {
  const SRC = readFileSync(path.join(process.cwd(), "components/CodeEditor.tsx"), "utf8");

  it("菜单项只在颜色命中时添加 + 点开捕获选区范围", () => {
    expect(SRC).toContain("matchHexColorText(selText)");
    expect(SRC).toContain('"颜色选择器"');
    expect(SRC).toContain("setColorPickerSel({ value: colorSel, from: s.from, to: s.to })");
  });

  it("确认后原位替换捕获的选区（不是当前光标）", () => {
    expect(SRC).toContain("replaceSelWithColor");
    expect(SRC).toContain("insert: next");
  });

  it("复用已有 ColorPicker 组件（portal 弹窗，abovePage）", () => {
    expect(SRC).toContain('import { ColorPicker } from "./ColorPicker"');
    expect(SRC).toMatch(/<ColorPicker[\s\S]{0,200}abovePage/);
  });
});
