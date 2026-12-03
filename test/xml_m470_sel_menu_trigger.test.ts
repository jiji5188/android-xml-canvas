// M535：代码编辑区菜单触发收敛为「选区是唯一真相」
//
// 用户 2026-12-04：复制粘贴菜单触发「不适应」——旧 M470/M511/M513 用 pointerdown/up
// 状态机 + 三种延迟（60/350/800ms）当「选区是否稳定」的代理，在拖手柄、拖出编辑器
// 松手、个别 WebView 收不到 pointerup 时误判。
// 新规则（lib/xml/code-sel-menu.ts）：
//   ① 选区变化：选区清空 → 关菜单；选区在「长按等待」期间出现 → 立刻弹
//   ② 弹出只有两个显式动作：点选区内的文字（触摸设备）/ 右键与长按（contextmenu）
//   ③ 无选区时右键/长按 → 通用菜单（粘贴/全选/查找）
//   ④ 程序自己改选区（全选/粘贴）→ 不弹
// 源码护栏：不再有 pointerdown/up 状态机、800ms 兜底、三种延迟。
import { describe, expect, it } from "vitest";
import { readFileSync } from "node:fs";
import path from "node:path";
import {
  SEL_MENU_SELECTION_WAIT_MS,
  shouldOpenSelMenu,
  shouldHideMenuOnSelChange,
  isPosInSelection,
} from "@/lib/xml/code-sel-menu";

const ok = {
  selectionEmpty: false,
  menuOpen: false,
  suppressed: false,
};

describe("M535 shouldOpenSelMenu 判定（不再有 pointerDown 条件）", () => {
  it("选好文本 + 无菜单 + 非程序选区 → 允许弹", () => {
    expect(shouldOpenSelMenu(ok)).toBe(true);
  });

  it("没有选区 → 不弹（走通用菜单入口，不是这条规则）", () => {
    expect(shouldOpenSelMenu({ ...ok, selectionEmpty: true })).toBe(false);
  });

  it("菜单已经开着 → 不重复弹", () => {
    expect(shouldOpenSelMenu({ ...ok, menuOpen: true })).toBe(false);
  });

  it("程序自己改的选区（全选等）→ 不弹", () => {
    expect(shouldOpenSelMenu({ ...ok, suppressed: true })).toBe(false);
  });
});

describe("M535 isPosInSelection", () => {
  it("端点与内部都算在选区内（head/anchor 任意方向）", () => {
    expect(isPosInSelection(5, 3, 9)).toBe(true);
    expect(isPosInSelection(3, 9, 3)).toBe(true);
    expect(isPosInSelection(9, 9, 3)).toBe(true);
  });

  it("选区外/空选区/null 位置 → false", () => {
    expect(isPosInSelection(2, 3, 9)).toBe(false);
    expect(isPosInSelection(10, 3, 9)).toBe(false);
    expect(isPosInSelection(5, 4, 4)).toBe(false);
    expect(isPosInSelection(null, 3, 9)).toBe(false);
  });
});

describe("M535 源码护栏：不再有指针状态机", () => {
  const SRC = readFileSync(path.join(process.cwd(), "components/CodeEditor.tsx"), "utf8");

  it("旧指针状态机与三种延迟全部删除", () => {
    expect(SRC).not.toContain("selPointerDown");
    expect(SRC).not.toContain("longPressPending");
    expect(SRC).not.toContain("lastPtrType");
    expect(SRC).not.toContain("SEL_MENU_AFTER_UP_MS");
    expect(SRC).not.toContain("SEL_MENU_SETTLE_MS");
    expect(SRC).not.toContain("SEL_MENU_LONGPRESS_FALLBACK_MS");
    expect(SRC).not.toContain("SEL_MENU_LONGPRESS_FALLBACK");
  });

  it("window 捕获阶段的 pointerdown/up 兜底监听已删", () => {
    expect(SRC).not.toContain('window.addEventListener("pointerdown", onWinDown, true)');
    expect(SRC).not.toContain('window.addEventListener("pointerup", onWinUp, true)');
  });

  it("新触发路径：contextmenu + selectionchange + mousedown 点选区", () => {
    expect(SRC).toContain('host.addEventListener("contextmenu", onCtx)');
    expect(SRC).toContain('document.addEventListener("selectionchange", onSelChange)');
    expect(SRC).toContain("openSelMenuRef");
    expect(SRC).toContain("isPosInSelection");
  });

  it("触摸设备长按等原生选区（有界等待，不再 800ms 兜底）", () => {
    expect(SRC).toContain("SEL_MENU_SELECTION_WAIT_MS");
    expect(SEL_MENU_SELECTION_WAIT_MS).toBeGreaterThanOrEqual(200);
    expect(SEL_MENU_SELECTION_WAIT_MS).toBeLessThanOrEqual(400);
  });

  it("程序改选区（全选）仍会被抑制", () => {
    expect(SRC).toContain("selMenuSuppressed.current = true");
  });

  it("选区变化时若菜单已开 → 先隐藏", () => {
    expect(SRC).toContain("shouldHideMenuOnSelChange");
    expect(SRC).toContain("closeCtxMenuRef.current();");
  });
});

describe("M540 拖动选择手柄后的选区记忆", () => {
  const SRC = readFileSync(path.join(process.cwd(), "components/CodeEditor.tsx"), "utf8");

  it("selectionchange 时把有效选区换算成文档位置记住", () => {
    expect(SRC).toContain("lastSelRangeRef");
    expect(SRC).toContain("v0.posAtDOM(r0.startContainer, r0.startOffset)");
  });

  it("点按判断的选区优先级：CM → 原生 → 记忆（M542 统一 resolver）", () => {
    expect(SRC).toContain("resolveSelRangeRef.current?.(view)");
    expect(SRC).toContain("mem.to <= view.state.doc.length");
  });

  it("文档变更后记忆作废（位置会漂）", () => {
    expect(SRC).toContain("lastSelRangeRef.current = null;");
  });
});

describe("M545 选区记录生命周期（用户定义）", () => {
  const SRC = readFileSync(path.join(process.cwd(), "components/CodeEditor.tsx"), "utf8");

  it("记录带文本（复制/剪切在原生选区被清后仍可用）", () => {
    expect(SRC).toContain("text: u.state.sliceDoc(m.from, m.to)");
    expect(SRC).toContain("return lastSelRangeRef.current?.text || \"\";");
  });

  it("点/长按选区外 → 清除记录", () => {
    const clears = SRC.split("lastSelRangeRef.current = null;").length - 1;
    expect(clears).toBeGreaterThanOrEqual(3); // docChanged + mousedown 外 + onCtx 外
  });

  it("剪切在 CM/原生都空时按记录位置删", () => {
    expect(SRC).toContain("v.dispatch({ changes: { from: mem.from, to: mem.to } });");
  });

  it("解析不再按 60s 过期（只靠点选区外清除）", () => {
    expect(SRC).not.toContain("Date.now() - mem.at < 60000");
  });
});

describe("M543 左耳/右耳手柄热区", () => {
  const SRC = readFileSync(path.join(process.cwd(), "components/CodeEditor.tsx"), "utf8");

  it("命中判断含两端手柄热区（左耳在起点左下方，坐标常落在选区外）", () => {
    expect(SRC).toContain("pointHitsSelRef");
    expect(SRC).toContain("coordsAtPos(r.from)");
    expect(SRC).toContain("coordsAtPos(r.to)");
  });

  it("长按/点按两条触发点都走统一命中判断", () => {
    expect(SRC).toContain("pointHitsSelRef.current?.(view, e.clientX, e.clientY, range, 40)");
    expect(SRC).toContain("pointHitsSelRef.current?.(v, x, y, r)");
  });
});

describe("M511 shouldHideMenuOnSelChange（保留）", () => {
  it("菜单开着且非程序选区 → 隐藏；程序选区 → 不隐藏", () => {
    expect(shouldHideMenuOnSelChange({ menuOpen: true, suppressed: false })).toBe(true);
    expect(shouldHideMenuOnSelChange({ menuOpen: true, suppressed: true })).toBe(false);
    expect(shouldHideMenuOnSelChange({ menuOpen: false, suppressed: false })).toBe(false);
  });
});
