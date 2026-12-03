// @vitest-environment node
// M513：Android 长按选中的是原生选区，CM 状态未同步 → 菜单缺「复制/剪切/颜色选择器」
// 修复要点：selectionText/gate/openCtxMenuAtSelection 都要认 window.getSelection；
// 触摸长按等选区就绪再弹；复制/剪切优先原生 ClipboardManager。
import { describe, expect, it } from "vitest";
import { readFileSync } from "node:fs";
import path from "node:path";

const SRC = readFileSync(path.join(process.cwd(), "components/CodeEditor.tsx"), "utf8");

describe("M513 原生选区识别（源码护栏）", () => {
  it("新增 nativeSelection：读 window.getSelection 且限定在 host 内", () => {
    expect(SRC).toContain("const nativeSelection = useCallback");
    expect(SRC).toContain("window.getSelection()");
    expect(SRC).toContain("host.contains(el)");
  });

  it("selectionText 在 CM 无选区时退回原生选区，再退选区记录（M545）", () => {
    expect(SRC).toContain("if (!sel.empty) return v.state.sliceDoc(sel.from, sel.head);");
    expect(SRC).toContain("return lastSelRangeRef.current?.text || \"\";");
  });

  it("gate 的 selectionEmpty 同时看 CM 与原生选区", () => {
    expect(SRC).toContain("function hasSelNow(): boolean");
  });

  it("openCtxMenuAtSelection 在 CM 无选区时用原生选区矩形定位，不再直接 return", () => {
    expect(SRC).toContain("// M513：CM 无选区但原生选区在（Android 长按）→ 用原生选区矩形定位");
    expect(SRC).toContain("if (r && (r.width > 0 || r.height > 0)) openCtxMenu(r.left, r.bottom + 2);");
  });

  it("M535：触摸长按等原生选区（SEL_MENU_SELECTION_WAIT_MS 有界等待），桌面右键不等待", () => {
    expect(SRC).toContain("SEL_MENU_SELECTION_WAIT_MS");
    expect(SRC).toContain("if (!coarsePointer) {");
  });

  it("M538：长按有选中文字才弹；等到超时仍无选区 → 不弹菜单", () => {
    expect(SRC).toContain("// M538：长按/右键只认「有选中文字」");
    expect(SRC).not.toContain("else openCtxMenu(p.x, p.y);");
    expect(SRC).toContain("ctxMenuOpenedAt");
    expect(SRC).toContain("ctxSelTextRef");
  });

  it("复制/剪切优先原生桥，剪切能处理纯原生选区", () => {
    expect(SRC).toContain("copyTextNative(text)");
    expect(SRC).toContain("v.posAtDOM(r.startContainer, r.startOffset)");
  });
});

describe("M513 库层：copyTextNative 导出", () => {
  const N = readFileSync(path.join(process.cwd(), "lib/xml/native-save.ts"), "utf8");
  it("native-save 暴露 copyTextNative 与 readClipboardNative", () => {
    expect(N).toContain("export function copyTextNative");
    expect(N).toContain("export function readClipboardNative");
    expect(N).toContain("copyText?(text: string): string;");
  });
});
