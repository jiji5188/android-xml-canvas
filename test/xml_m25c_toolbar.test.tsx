// test/xml_m25c_toolbar.test.tsx — 顶部工具栏（纯展示组件）契约测试
// 目的：M25c 把工具栏从 XmlEditor 抽出来后，锁住「哪些按钮在什么条件下出现」以及回调是否接对。
// 做法：Toolbar 是无副作用函数组件，直接调用得到 React 元素树，遍历 children 找按钮，
//      不用 jsdom / RTL（本项目 React 19 生产构建下 RTL 的 act 探测会失败）。
import { describe, it, expect, vi } from "vitest";
import type { ReactNode } from "react";
import { isValidElement } from "react";
import { Toolbar, type ToolbarProps } from "../components/Toolbar";

function props(over: Partial<ToolbarProps> = {}): ToolbarProps {
  return {
    isMobile: false,
    leftOpen: true,
    rightOpen: true,
    onOpenLeft: vi.fn(),
    onOpenRight: vi.fn(),
    deviceId: "pixel_5",
    onChangeDevice: vi.fn(),
    scale: 1,
    onScale: vi.fn(),
    canUndo: false,
    canRedo: false,
    onUndo: vi.fn(),
    onRedo: vi.fn(),
    onSave: vi.fn(),
    showResZip: false,
    onExportRes: vi.fn(),
    onRun: vi.fn(),
    onFormat: vi.fn(),
    ...over,
  };
}

type El = { type: unknown; props: Record<string, unknown> };

type MenuIt = { key: string; label: string; title?: string; onClick: () => void; disabled?: boolean; icon?: string; disabledHint?: string };

function menuItems(node: ReactNode): MenuIt[] {
  let out: MenuIt[] = [];
  const found: MenuIt[][] = [];
  const walk = (n: ReactNode) => {
    if (Array.isArray(n)) return n.forEach((c) => walk(c as ReactNode));
    if (!isValidElement(n)) return;
    const el = n as unknown as El;
    const p = el.props as Record<string, unknown>;
    if (Array.isArray(p.items)) found.push(p.items as MenuIt[]);
    walk(p.children as ReactNode);
  };
  walk(node);
  // 「更多」菜单特征：M404 后「更多」的 items 只剩 reszip / exportproj（可能为空数组）；
  // 不再靠 open 项识别，改为找不含 run-preview 也不含 activity/java/layout 的那组
  const moreMenu = found.find((arr) => !arr.some((it) => it.key === "run-preview") && !arr.some((it) => it.key === "activity"));
  out = moreMenu ?? [];
  return out;
}

/** 深度遍历元素树，收集所有带 aria-label 的节点 */
function collect(node: ReactNode, out: El[] = []): El[] {
  if (Array.isArray(node)) {
    for (const n of node) collect(n as ReactNode, out);
    return out;
  }
  if (!isValidElement(node)) return out;
  const el = node as unknown as El;
  if (el.props && el.props["aria-label"]) out.push(el);
  collect(el.props?.children as ReactNode, out);
  return out;
}

function render(over: Partial<ToolbarProps> = {}) {
  const p = props(over);
  const tree = Toolbar(p) as unknown as El;
  const all = collect(tree as unknown as ReactNode);
  const by = (label: string) => all.find((e) => e.props["aria-label"] === label);
  const labels = all.map((e) => String(e.props["aria-label"]));
  const items = menuItems(tree as unknown as ReactNode);
  const item = (label: string) => items.find((it) => it.label === label);
  // M290：运行菜单（key 以 run- 开头）
  const allItemArrays = collectAllItems(tree as unknown as ReactNode);
  const runArr = allItemArrays.find((arr) => arr.some((it) => it.key === "run-preview")) ?? [];
  const runItem = (label: string) => runArr.find((it) => it.label === label);
  return { p, tree, all, by, labels, items, item, runArr, runItem };
}

function collectAllItems(node: ReactNode): MenuIt[][] {
  const out: MenuIt[][] = [];
  const walk = (n: ReactNode) => {
    if (Array.isArray(n)) return n.forEach((c) => walk(c as ReactNode));
    if (!isValidElement(n)) return;
    const el = n as unknown as El;
    const p = el.props as Record<string, unknown>;
    if (Array.isArray(p.items)) out.push(p.items as MenuIt[]);
    walk(p.children as ReactNode);
  };
  walk(node);
  return out;
}

describe("Toolbar — 侧栏按钮", () => {
  it("两侧面板都开着时不显示侧滑按钮", () => {
    const { by } = render();
    expect(by("展开左侧面板")).toBeUndefined();
    expect(by("右侧属性面板")).toBeUndefined();
  });

  it("左侧收起后出现「展开左侧面板」，点击触发 onOpenLeft", () => {
    const { by, p } = render({ leftOpen: false });
    const b = by("展开左侧面板");
    expect(b).toBeDefined();
    (b!.props.onClick as () => void)();
    expect(p.onOpenLeft).toHaveBeenCalledTimes(1);
  });

  it("右侧收起后出现「右侧属性面板」，点击触发 onOpenRight", () => {
    const { by, p } = render({ rightOpen: false });
    const b = by("右侧属性面板");
    expect(b).toBeDefined();
    (b!.props.onClick as () => void)();
    expect(p.onOpenRight).toHaveBeenCalledTimes(1);
  });

  it("撤销/重做按 canUndo / canRedo 置灰", () => {
    const a = render({ canUndo: true, canRedo: false });
    expect(a.by("撤销")!.props.disabled).toBe(false);
    expect(a.by("重做")!.props.disabled).toBe(true);

    const b = render({ canUndo: false, canRedo: true });
    expect(b.by("撤销")!.props.disabled).toBe(true);
    expect(b.by("重做")!.props.disabled).toBe(false);
  });
});

describe("Toolbar — 更多菜单 / 新建菜单的显隐（M404：删掉打开/复制/清除 res/更换保存位置）", () => {
  it("无 res 资源时更多菜单为空（只剩导出可编译项目也不传时）", () => {
    const { item, items } = render({ showResZip: false });
    expect(item("导出 res 包")).toBeUndefined();
    // M404：这些项已删除
    expect(item("打开 XML 文件")).toBeUndefined();
    expect(item("复制 XML")).toBeUndefined();
    expect(item("清除 res")).toBeUndefined();
    expect(item("更换保存位置")).toBeUndefined();
    expect(items).toEqual([]);
  });

  it("有 res 资源时只有导出 res 包，点击回调 onExportRes", () => {
    const { item, p } = render({ showResZip: true });
    item("导出 res 包")!.onClick();
    expect(p.onExportRes).toHaveBeenCalledTimes(1);
    expect(item("清除 res")).toBeUndefined();
  });

  it("传 canExportProject 时显示导出可编译项目", () => {
    const { item, p } = render({ showResZip: false, canExportProject: true, onExportProject: vi.fn() });
    item("导出可编译项目")!.onClick();
    expect(p.onExportProject).toHaveBeenCalledTimes(1);
  });
});

describe("Toolbar — ＋新建菜单（M404）", () => {
  it("不传 onNewItem 时不显示＋菜单", () => {
    const p = props({});
    const tree = Toolbar(p) as unknown as El;
    const arrs = collectAllItems(tree as unknown as ReactNode);
    expect(arrs.find((a) => a.some((it) => it.key === "activity"))).toBeUndefined();
  });

  it("传 onNewItem 时菜单含四个新建项并各自回调（M405b 加调试入口类）", () => {
    const p = props({ onNewItem: vi.fn() });
    const tree = Toolbar(p) as unknown as El;
    const arrs = collectAllItems(tree as unknown as ReactNode);
    const newArr = arrs.find((a) => a.some((it) => it.key === "activity")) ?? [];
    expect(newArr.map((it) => it.label)).toEqual([
      "新建 Activity 页面",
      "新建 Java 类",
      "新建调试入口类",
      "新建 XML 布局",
    ]);
    newArr.find((it) => it.key === "activity")!.onClick();
    newArr.find((it) => it.key === "java")!.onClick();
    newArr.find((it) => it.key === "debug")!.onClick();
    newArr.find((it) => it.key === "layout")!.onClick();
    const fn = p.onNewItem as ReturnType<typeof vi.fn>;
    expect(fn.mock.calls).toEqual([["activity"], ["java"], ["debug"], ["layout"]]);
  });
});

describe("Toolbar — 主要动作接线", () => {
  it("保存 / 运行 / 格式化 各自触发对应回调（M404：导出预览图按钮已删）", () => {
    const { by, p, runItem } = render();
    for (const label of ["保存", "格式化"]) {
      const b = by(label);
      expect(b, label).toBeDefined();
      (b!.props.onClick as () => void)();
    }
    expect(by("导出预览图")).toBeUndefined();
    // M316：运行菜单第一项（界面预览）——Web 端点选走 onRun（模拟界面）
    const runPreview = runItem("界面预览");
    expect(runPreview).toBeDefined();
    runPreview!.onClick();
    expect(p.onSave).toHaveBeenCalledTimes(1);
    expect(p.onRun).toHaveBeenCalledTimes(1);
    expect(p.onFormat).toHaveBeenCalledTimes(1);
  });

  it("可撤销时点击撤销/重做触发回调", () => {
    const { by, p } = render({ canUndo: true, canRedo: true });
    (by("撤销")!.props.onClick as () => void)();
    (by("重做")!.props.onClick as () => void)();
    expect(p.onUndo).toHaveBeenCalledTimes(1);
    expect(p.onRedo).toHaveBeenCalledTimes(1);
  });

  it("桌面端工具栏避让两侧面板（left/right 320）", () => {
    const { tree } = render({ leftOpen: true, rightOpen: true });
    const style = tree.props.style as Record<string, unknown>;
    expect(style.left).toBe(320);
    expect(style.right).toBe(320);
  });

  it("只有一侧开着时只避让那一侧", () => {
    const a = render({ leftOpen: true, rightOpen: false });
    expect((a.tree.props.style as Record<string, unknown>).left).toBe(320);
    expect((a.tree.props.style as Record<string, unknown>).right).toBe(0);
  });

  it("移动端不设左右偏移（style 为 undefined）", () => {
    const { tree } = render({ isMobile: true });
    expect(tree.props.style).toBeUndefined();
  });

  it("设备与缩放菜单始终在工具栏里（props 原样透传）", () => {
    const { tree } = render({ deviceId: "pixel_7", scale: 1.2 });
    // ViewSettingsMenu 没有 aria-label，改为在 children 里按 props 特征找它
    const found: Array<Record<string, unknown>> = [];
    const walk = (n: ReactNode) => {
      if (Array.isArray(n)) return n.forEach((c) => walk(c as ReactNode));
      if (!isValidElement(n)) return;
      const el = n as unknown as El;
      const p = el.props as Record<string, unknown>;
      if ("onDevice" in p && "onScale" in p) found.push(p);
      walk(p.children as ReactNode);
    };
    walk(tree as unknown as ReactNode);
    expect(found).toHaveLength(1);
    expect(found[0].deviceId).toBe("pixel_7");
    expect(found[0].scale).toBe(1.2);
  });
});

describe("Toolbar — M316 运行 ▾ 菜单（模拟+编译合并为「界面预览」）", () => {
  it("四项齐全且顺序固定（M491 加清理 build）", () => {
    const { runArr } = render();
    expect(runArr.map((i) => i.label)).toEqual(["界面预览", "打包并运行", "签名打包发布", "清理 build 输出"]);
  });

  it("Web 端（无 realRenderAvailable）：界面预览可用（走模拟 onRun），打包/签名/清理禁用", () => {
    const { p, runArr } = render({ realRenderAvailable: false, canBuildApk: false, canSign: false });
    const preview = runArr.find((i) => i.key === "run-preview");
    expect(preview?.disabled).toBeFalsy();
    preview!.onClick();
    // Web 端 → 模拟界面 → onRun（onRealRender 未提供也不会误调）
    expect(p.onRun).toHaveBeenCalledTimes(1);
    const build = runArr.find((i) => i.key === "run-build");
    const sign = runArr.find((i) => i.key === "run-sign");
    const clean = runArr.find((i) => i.key === "run-clean");
    expect(build?.disabled).toBe(true);
    expect(sign?.disabled).toBe(true);
    expect(clean?.disabled).toBe(true);
    expect(build?.disabledHint).toContain("APK");
  });

  it("APK 端：界面预览走真机编译 onRealRender；有签名配置时四项均可用", () => {
    const { p, runArr } = render({
      realRenderAvailable: true,
      onRealRender: vi.fn(),
      canBuildApk: true,
      onBuildRun: vi.fn(),
      canSign: true,
      onSign: vi.fn(),
      onCleanBuild: vi.fn(),
    });
    for (const it of runArr) expect(it.disabled, it.key).toBeFalsy();
    runArr.find((i) => i.key === "run-preview")!.onClick();
    runArr.find((i) => i.key === "run-build")!.onClick();
    runArr.find((i) => i.key === "run-sign")!.onClick();
    runArr.find((i) => i.key === "run-clean")!.onClick();
    // APK 端 → 真机编译预览 → onRealRender（onRun 不应被误调）
    expect(p.onRealRender).toHaveBeenCalledTimes(1);
    expect(p.onRun).toHaveBeenCalledTimes(0);
    expect(p.onBuildRun).toHaveBeenCalledTimes(1);
    expect(p.onSign).toHaveBeenCalledTimes(1);
    expect(p.onCleanBuild).toHaveBeenCalledTimes(1);
  });
});
