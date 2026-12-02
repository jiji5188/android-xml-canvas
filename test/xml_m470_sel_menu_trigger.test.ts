// M470：代码编辑区「复制/粘贴」菜单只在「选完文本 + 松手」后弹
//
// 用户 2026-11-21 22:51：以前长按 450ms 就弹，正选文本时菜单盖住正文。
// 这里锁住判定矩阵 + 源码层不再有 450ms 计时弹菜单的旧写法。
import { describe, expect, it } from "vitest";
import { readFileSync } from "node:fs";
import path from "node:path";
import {
  SEL_MENU_AFTER_UP_MS,
  SEL_MENU_SETTLE_MS,
  SEL_MENU_LONGPRESS_FALLBACK_MS,
  shouldOpenSelMenu,
  shouldHideMenuOnSelChange,
} from "@/lib/xml/code-sel-menu";

const ok = {
  selectionEmpty: false,
  pointerDown: false,
  menuOpen: false,
  suppressed: false,
};

describe("M470 shouldOpenSelMenu 判定矩阵", () => {
  it("选好文本 + 已松手 + 无菜单 + 非程序选区 → 弹", () => {
    expect(shouldOpenSelMenu(ok)).toBe(true);
  });

  it("没有选区 → 一律不弹（粘贴走系统原生菜单）", () => {
    expect(shouldOpenSelMenu({ ...ok, selectionEmpty: true })).toBe(false);
  });

  it("手指还按着（拖选中）→ 不弹", () => {
    expect(shouldOpenSelMenu({ ...ok, pointerDown: true })).toBe(false);
  });

  it("菜单已经开着 → 不重复弹", () => {
    expect(shouldOpenSelMenu({ ...ok, menuOpen: true })).toBe(false);
  });

  it("程序自己改的选区（全选等）→ 本次不弹", () => {
    expect(shouldOpenSelMenu({ ...ok, suppressed: true })).toBe(false);
  });

  it("延迟参数合理：松手后量坐标要短，选区稳定判定要充分", () => {
    expect(SEL_MENU_AFTER_UP_MS).toBeGreaterThan(0);
    expect(SEL_MENU_AFTER_UP_MS).toBeLessThan(SEL_MENU_SETTLE_MS);
    expect(SEL_MENU_SETTLE_MS).toBeGreaterThanOrEqual(300);
    expect(SEL_MENU_SETTLE_MS).toBeLessThanOrEqual(500);
  });
});

describe("M470 CodeEditor 触发逻辑（源码护栏）", () => {
  const SRC = readFileSync(path.join(process.cwd(), "components/CodeEditor.tsx"), "utf8");

  it("不再有「pointerdown 起 450ms 就弹菜单」的旧写法", () => {
    expect(SRC).not.toContain("longPressTimer");
    expect(SRC).not.toMatch(/\}, 450\);/);
  });

  it("走 selectionchange 兜底 + 抬起后判定", () => {
    expect(SRC).toContain('document.addEventListener("selectionchange"');
    expect(SRC).toContain("SEL_MENU_SETTLE_MS");
    expect(SRC).toContain("SEL_MENU_AFTER_UP_MS");
    expect(SRC).toContain("openCtxMenuAtSelection");
  });

  it("「全选」会抑制本次 selectionchange 触发的菜单", () => {
    expect(SRC).toContain("selMenuSuppressed.current = true");
  });
});

describe("M511 长按松手才弹 + 拖选隐藏 + 原生粘贴", () => {
  const SRC = readFileSync(path.join(process.cwd(), "components/CodeEditor.tsx"), "utf8");
  const NSRC = readFileSync(path.join(process.cwd(), "lib/xml/native-save.ts"), "utf8");

  it("shouldHideMenuOnSelChange：菜单开着且非程序选区 → 隐藏；程序选区 → 不隐藏", () => {
    expect(shouldHideMenuOnSelChange({ menuOpen: true, suppressed: false })).toBe(true);
    expect(shouldHideMenuOnSelChange({ menuOpen: true, suppressed: true })).toBe(false);
    expect(shouldHideMenuOnSelChange({ menuOpen: false, suppressed: false })).toBe(false);
  });

  it("长按兜底延迟存在且合理（收不到 pointerup 时才弹）", () => {
    expect(SEL_MENU_LONGPRESS_FALLBACK_MS).toBeGreaterThanOrEqual(500);
    expect(SEL_MENU_LONGPRESS_FALLBACK_MS).toBeLessThanOrEqual(2000);
  });

  it("contextmenu 不再直接弹：手指按着时走挂起 + 兜底；鼠标右键立即弹（M513 后结构）", () => {
    // 旧写法 onCtx 里无条件 openCtxMenu 被换成挂起
    expect(SRC).toContain("longPressPending.current = true");
    expect(SRC).toContain("SEL_MENU_LONGPRESS_FALLBACK_MS");
    // 桌面右键（鼠标）立即 settle；触摸走 waitSel 等选区
    expect(SRC).toContain('if (lastPtrType.current === "mouse")');
    expect(SRC).toContain("if (!selPointerDown.current) openCtxMenu(x, y);");
  });

  it("选区变化时若菜单已开 → 先隐藏", () => {
    expect(SRC).toContain("shouldHideMenuOnSelChange");
    expect(SRC).toContain("closeCtxMenuRef.current();");
  });

  it("隐藏后本次不被 menuOpen 误拦（只产生一次 selectionchange 也能弹回）", () => {
    expect(SRC).toContain("const hidMenu = shouldHideMenuOnSelChange");
    expect(SRC).toContain("if (!gate() && !hidMenu) return;");
  });

  it("粘贴优先走原生读剪贴板（APK 壳）", () => {
    expect(SRC).toContain("readClipboardNative");
    expect(NSRC).toContain("export function readClipboardNative");
    // 原生桥读不到时仍会降级到 Clipboard API / execCommand
    expect(SRC).toContain("navigator.clipboard.readText");
    expect(SRC).toContain("execCommand(\"paste\")");
  });
});
