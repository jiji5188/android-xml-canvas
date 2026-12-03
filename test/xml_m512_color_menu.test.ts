// @vitest-environment node
// M512：长按菜单「颜色选择器」——选中文本是 hex 颜色字面量时才显示
// M513b：选区不纯（Android 长按多带相邻字符）→ findHexColorInText 在选区内找 token
import { describe, expect, it } from "vitest";
import { readFileSync } from "node:fs";
import path from "node:path";
import { matchHexColorText, findHexColorInText } from "@/lib/xml/color-sel";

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

describe("M513b findHexColorInText（选区内找颜色 token）", () => {
  it("整段就是颜色：偏移 0", () => {
    expect(findHexColorInText("#7AD0FF")).toEqual({ value: "#7AD0FF", from: 0, to: 7 });
  });

  it("选区不纯（Android 长按多带相邻字符）：找到内部 token 及其偏移", () => {
    expect(findHexColorInText("> #7AD0FF</color>")).toEqual({ value: "#7AD0FF", from: 2, to: 9 });
    expect(findHexColorInText("  #F00  ")).toEqual({ value: "#F00", from: 2, to: 6 });
  });

  it("8 位不被截成 6/3 位（尾后不能还跟着 hex 数字）", () => {
    expect(findHexColorInText("#80FF0000")).toEqual({ value: "#80FF0000", from: 0, to: 9 });
    expect(findHexColorInText("#12345")).toBeNull(); // 5 位不是合法 Android hex
  });

  it("非颜色返回 null", () => {
    expect(findHexColorInText("colorPrimary")).toBeNull();
    expect(findHexColorInText("@color/primary")).toBeNull();
    expect(findHexColorInText("")).toBeNull();
  });
});

describe("M537 选区前一个字符是 # 时的回退", () => {
  it("选区内只有 hex 段、# 在选区外 → 命中并把 # 纳入（from=-1）", () => {
    // 源文本 #7AD0FF, 用户只选中了 7AD0FF
    expect(findHexColorInText("7AD0FF", "#")).toEqual({ value: "#7AD0FF", from: -1, to: 7 });
    expect(findHexColorInText("F00", "#")).toEqual({ value: "#F00", from: -1, to: 4 });
    expect(findHexColorInText("80FF0000", "#")).toEqual({ value: "#80FF0000", from: -1, to: 9 });
  });

  it("前一个字符不是 # → 不回退", () => {
    expect(findHexColorInText("7AD0FF", "x")).toBeNull();
    expect(findHexColorInText("7AD0FF", " ")).toBeNull();
    expect(findHexColorInText("7AD0FF", "")).toBeNull();
    expect(findHexColorInText("7AD0FF")).toBeNull();
  });

  it("回退时 hex 段本身不合法 → 仍 null", () => {
    expect(findHexColorInText("GGGGGG", "#")).toBeNull();
    expect(findHexColorInText("12345", "#")).toBeNull(); // 5 位
    expect(findHexColorInText("", "#")).toBeNull();
  });

  it("选区内已有 # token 时优先用选区内的，不走回退", () => {
    expect(findHexColorInText("color=\"#F00\"", "#")).toEqual({ value: "#F00", from: 7, to: 11 });
  });

  it("回退分支要求 hex 段从选区第 0 位开始（前面不能有多余字符）", () => {
    expect(findHexColorInText(" 7AD0FF", "#")).toBeNull();
    expect(findHexColorInText(">7AD0FF", "#")).toBeNull();
  });
});

describe("M512 CodeEditor 接线（源码护栏）", () => {
  const SRC = readFileSync(path.join(process.cwd(), "components/CodeEditor.tsx"), "utf8");

  it("M513b：颜色项改用 findHexColorInText + 选区文档位置（CM 或原生 posAtDOM）", () => {
    expect(SRC).toContain("findHexColorInText(selText, prevCh)");
    expect(SRC).toContain("vv.posAtDOM(r.startContainer, r.startOffset)");
    expect(SRC).toContain("if (colorHit && selRange)");
    expect(SRC).toContain("tt(\"颜色选择器\")");
  });

  it("M537：取选区前一个字符做回退，替换起点夹到 >= 0", () => {
    expect(SRC).toContain("selRange.from > 0 ? value.slice(selRange.from - 1, selRange.from)");
    expect(SRC).toContain("Math.max(0, selRange.from + colorHit.from)");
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
