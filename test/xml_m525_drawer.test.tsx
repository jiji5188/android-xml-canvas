// M525：项目整体检查——抽屉「问题」tab 的分组视图组件级测试
// @vitest-environment jsdom
import { describe, expect, it, vi, afterEach } from "vitest";
import { createRoot, type Root } from "react-dom/client";
import { ProblemsDrawer } from "../components/ProblemsDrawer";

const flush = async () => {
  for (let i = 0; i < 6; i++) await new Promise((r) => setTimeout(r, 5));
};

let root: Root | null = null;
let host: HTMLDivElement | null = null;

afterEach(async () => {
  if (root) {
    root.unmount();
    await flush();
  }
  host?.remove();
  root = null;
  host = null;
});

async function mount(el: React.ReactElement) {
  host = document.createElement("div");
  document.body.appendChild(host);
  root = createRoot(host);
  root.render(el);
  await flush();
  return host;
}

async function click(h: HTMLElement, sel: string, idx = 0) {
  const nodes = h.querySelectorAll<HTMLElement>(sel);
  if (!nodes.length) throw new Error("not found: " + sel);
  nodes[idx].dispatchEvent(new MouseEvent("click", { bubbles: true }));
  await flush();
}

/** 展开抽屉（默认收起，点把手才渲染 body） */
async function mountOpen(el: React.ReactElement) {
  const h = await mount(el);
  await click(h, ".axv-drawer-bar");
  return h;
}

// 模拟 makeT("zh-Hans")：中文 key（约定 B）原样返回，命名键（约定 A）回中文 fallback
const tr = (key: string, fallback: string) => (/[\u4e00-\u9fff]/.test(key) ? key : fallback);

const plData = {
  byFile: [
    { file: "app/src/main/java/com/demo/B.java", items: [{ line: 5, level: "warn" as const, message: "w-b" }] },
    { file: "app/src/main/java/com/demo/A.java", items: [{ line: 2, level: "error" as const, message: "e-a1" }, { line: 9, level: "error" as const, message: "e-a2" }] },
  ],
  scannedFiles: 12,
  scanned: 12,
  truncated: false,
  ms: 123,
  scanning: false,
};

describe("M525 项目检查进抽屉", () => {
  it("传 projectLints → 显示分组 + 统计条，当前文件组在前", async () => {
    const h = await mountOpen(
      <ProblemsDrawer problems={[]} onGotoLine={() => {}} projectLints={plData} currentFileRel="app/src/main/java/com/demo/A.java" tr={tr} />,
    );
    const text = h.textContent || "";
    expect(text).toContain("已扫 12 个文件");
    expect(text).toContain("2 个错误");
    // 当前文件 A.java 在 B.java 之前
    const aIdx = text.indexOf("A.java");
    const bIdx = text.indexOf("B.java");
    expect(aIdx).toBeGreaterThanOrEqual(0);
    expect(bIdx).toBeGreaterThanOrEqual(0);
    expect(aIdx).toBeLessThan(bIdx);
  });

  it("点某条问题 → onGotoFileLine(file, line)", async () => {
    const onGoto = vi.fn();
    const h = await mountOpen(
      <ProblemsDrawer problems={[]} onGotoLine={() => {}} projectLints={plData} onGotoFileLine={onGoto} tr={tr} />,
    );
    // 展开 A.java 组（details summary；没传 currentFileRel → 原序，第2组=A）
    const groups = h.querySelectorAll<HTMLElement>(".axv-plt-group");
    expect(groups.length).toBe(2);
    groups[1].querySelector("summary")!.dispatchEvent(new MouseEvent("click", { bubbles: true }));
    await flush();
    // jsdom 里关闭的 details 内容仍在 DOM，取 A 组内的条目而不是全文档
    const items = groups[1].querySelectorAll<HTMLElement>(".axv-drawer-item");
    expect(items.length).toBe(2);
    items[0].dispatchEvent(new MouseEvent("click", { bubbles: true }));
    await flush();
    expect(onGoto).toHaveBeenCalledWith("app/src/main/java/com/demo/A.java", 2);
  });

  it("scanning 且无结果 → 显示检查中 + 进度", async () => {
    const h = await mountOpen(
      <ProblemsDrawer problems={[]} onGotoLine={() => {}} projectLints={{ ...plData, byFile: [], scanning: true, scanned: 4 }} tr={tr} />,
    );
    expect(h.textContent || "").toContain("检查中");
    expect(h.textContent || "").toContain("4");
  });

  it("空结果 → 显示「当前没有检测到问题」", async () => {
    const h = await mountOpen(
      <ProblemsDrawer problems={[]} onGotoLine={() => {}} projectLints={{ ...plData, byFile: [] }} tr={tr} />,
    );
    expect(h.textContent || "").toContain("当前没有检测到问题");
  });

  it("重扫按钮 → onRescan", async () => {
    const onRescan = vi.fn();
    const h = await mountOpen(
      <ProblemsDrawer problems={[]} onGotoLine={() => {}} projectLints={plData} onRescan={onRescan} tr={tr} />,
    );
    const btn = h.querySelector<HTMLButtonElement>(".axv-drawer-locbtn");
    expect(btn).toBeTruthy();
    btn!.dispatchEvent(new MouseEvent("click", { bubbles: true }));
    await flush();
    expect(onRescan).toHaveBeenCalled();
  });
});
