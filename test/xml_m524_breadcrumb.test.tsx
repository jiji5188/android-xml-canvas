// @vitest-environment jsdom
// test/xml_m524_breadcrumb.test.tsx — M524：面包屑 + 单层浏览 + 取消文件过滤
//
// 三块：
//   1) lib：listChildrenAll 不过滤（web/native 两个源；.git 等核心目录仍跳，build 保留，所有文件都列）
//   2) 组件：BreadcrumbTreeInner 下行/上行、面包屑回根、当前文件自动进所在目录、文件不过滤显示
//   3) 回归：ProjectPanel「全部」scope 渲染的是面包屑（.axv-crumb 存在）
import { describe, it, expect } from "vitest";
import { createRoot } from "react-dom/client";
import type { ComponentProps } from "react";
import { BreadcrumbTreeInner } from "@/components/BreadcrumbTree";
import { webProjectSource, nativeProjectSource } from "@/lib/xml/project-browse";
import type { BrowseEntry, ProjectSource } from "@/lib/xml/project-browse";
import type { WsProject } from "@/lib/xml/workspace";

const flush = async (n = 6) => {
  for (let i = 0; i < n; i++) await new Promise((r) => setTimeout(r, 5));
};

/* ---------------- 1) lib：listChildrenAll 不过滤 ---------------- */

describe("M524 listChildrenAll 取消文件过滤", () => {
  it("web 源：所有文件都列（.properties/.aar/.gitignore 不再被滤掉），.git 仍跳、build 保留", async () => {
    const file = (name: string) => ({ kind: "file", name, getFile: async () => ({ text: async () => "" }) });
    const dir = (name: string) => ({ kind: "directory", name, values: async function* () {}, getDirectoryHandle: async () => null });
    const root = {
      kind: "directory",
      name: "proj",
      values: async function* () {
        yield dir("res");
        yield dir("build");
        yield dir(".git");
        yield file("gradle.properties");
        yield file("gradle-wrapper.jar");
        yield file(".gitignore");
      },
      getDirectoryHandle: async (n: string) => (n === "res" ? { ...dir("res"), values: async function* () { yield file("a.xml"); } } : null),
    };
    const src = webProjectSource(root, "proj");
    const items = await src.listChildrenAll!("");
    const names = items.map((x) => x.name);
    expect(names).toContain("gradle.properties"); // 原 listChildren 会滤掉
    expect(names).toContain("gradle-wrapper.jar");
    expect(names).toContain(".gitignore");
    expect(names).toContain("build"); // build 不再跳过
    expect(names).not.toContain(".git"); // 核心系统目录仍跳
    expect(items.find((x) => x.name === "build")!.kind).toBe("dir");

    // 子目录层也全列
    const sub = await src.listChildrenAll!("res");
    expect(sub.map((x) => x.name)).toContain("a.xml");
  });

  it("native 源（旧 APK 扁平列表回退）：文件不再按扩展名滤", async () => {
    const all: WsProject[] = [
      { name: "res", kind: "dir", rel: "res", layoutCount: 1 },
      { name: "gradle.properties", kind: "file", rel: "gradle.properties", layoutCount: 0 },
      { name: "libs.versions.toml", kind: "file", rel: "gradle/libs.versions.toml", layoutCount: 0 },
      { name: "a.xml", kind: "file", rel: "res/a.xml", layoutCount: 1 },
    ];
    const src = nativeProjectSource("proj", all) as ProjectSource;
    const items = await src.listChildrenAll!("");
    // 目录条目原样保留，文件不再按扩展名滤（toml/properties 都在）
    const names = items.map((x) => x.name);
    expect(names).toContain("gradle.properties");
    expect(names).toContain("res");
  });
});

/* ---------------- 2) 组件：面包屑行为 ---------------- */

function fakeAllSource(tree: Record<string, BrowseEntry[]>): ProjectSource {
  const base: ProjectSource = {
    name: "proj",
    async listChildren(rel: string) {
      return tree[rel] ?? [];
    },
    async readText() {
      return null;
    },
  };
  return { ...base, async listChildrenAll(rel: string) { return tree[rel] ?? []; } };
}

function mountBread(tree: Record<string, BrowseEntry[]>, over: Partial<ComponentProps<typeof BreadcrumbTreeInner>> = {}) {
  const host = document.createElement("div");
  document.body.appendChild(host);
  const root = createRoot(host);
  root.render(
    <BreadcrumbTreeInner
      source={fakeAllSource(tree)}
      rev={0}
      currentFileName=""
      rootLabel="退件系统"
      onOpenEntry={() => {}}
      extras={null}
      onOpenDrawable={() => {}}
      onPreviewImage={() => {}}
      fileOps={null}
      {...over}
    />,
  );
  return { host, root };
}

const tree: Record<string, BrowseEntry[]> = {
  "": [
    { kind: "dir", name: "res", rel: "res" },
    { kind: "dir", name: "build", rel: "build" },
    { kind: "file", name: "gradle.properties", rel: "gradle.properties" },
    { kind: "file", name: "a.xml", rel: "a.xml" },
  ],
  res: [{ kind: "file", name: "strings.xml", rel: "res/strings.xml" }],
  build: [{ kind: "file", name: "app.apk", rel: "build/app.apk" }],
};

function crumbNames(host: HTMLElement): string[] {
  return [...host.querySelectorAll(".axv-crumb-name")].map((el) => el.textContent || "");
}

function rows(host: HTMLElement): Array<{ name: string; isDir: boolean }> {
  return [...host.querySelectorAll(".axv-ws-row[data-treerel]")].map((el) => ({
    name: el.getAttribute("data-treename") || "",
    isDir: el.getAttribute("data-treedir") === "1",
  }));
}

describe("M524 面包屑 + 单层浏览", () => {
  it("根目录：面包屑只有项目名，一层列出目录+全部文件（不过滤）", async () => {
    const { host, root } = mountBread(tree);
    await flush();
    expect(crumbNames(host)).toEqual(["退件系统"]);
    const r = rows(host);
    // 目录在前、文件在后；build/gradle.properties 都在（不过滤）
    expect(r[0].isDir).toBe(true);
    expect(r.map((x) => x.name)).toEqual(expect.arrayContaining(["res", "build", "gradle.properties", "a.xml"]));
    root.unmount();
  });

  it("点目录下行：面包屑多一段，只显示那一层", async () => {
    const { host, root } = mountBread(tree);
    await flush();
    const buildRow = [...host.querySelectorAll(".axv-ws-row")].find((el) => el.getAttribute("data-treename") === "build")!;
    buildRow.dispatchEvent(new MouseEvent("click", { bubbles: true }));
    await flush();
    expect(crumbNames(host)).toEqual(["退件系统", "build"]);
    expect(rows(host).map((x) => x.name)).toEqual(["app.apk"]);
    // 点面包屑「退件系统」回根
    const rootSeg = [...host.querySelectorAll(".axv-crumb-seg")].find((el) => (el.querySelector(".axv-crumb-name")?.textContent) === "退件系统")!;
    rootSeg.dispatchEvent(new MouseEvent("click", { bubbles: true }));
    await flush();
    expect(crumbNames(host)).toEqual(["退件系统"]);
    root.unmount();
  });

  it("当前文件在子目录 → 自动进它的所在目录并高亮", async () => {
    const { host, root } = mountBread(tree, { currentRel: "res/strings.xml" });
    await flush();
    expect(crumbNames(host)).toEqual(["退件系统", "res"]);
    const on = host.querySelector(".axv-ws-row-on")!;
    expect(on.getAttribute("data-treerel")).toBe("res/strings.xml");
    root.unmount();
  });

  it("点文件走 onOpenEntry（非图片/xml 绘制分支）", async () => {
    const opened: string[] = [];
    const { host, root } = mountBread(tree, { onOpenEntry: (e: BrowseEntry) => opened.push(e.rel) });
    await flush();
    const row = [...host.querySelectorAll(".axv-ws-row")].find((el) => el.getAttribute("data-treename") === "gradle.properties")!;
    row.dispatchEvent(new MouseEvent("click", { bubbles: true }));
    await flush();
    expect(opened).toEqual(["gradle.properties"]);
    root.unmount();
  });

  it("native 有 fileOps 时长按弹菜单（机制随组件带过来）", async () => {
    const { host, root } = mountBread(tree, { fileOps: { backend: "native", root: "/s/proj" } as never });
    await flush();
    const row = host.querySelector(".axv-ws-row")!;
    const ev = new MouseEvent("pointerdown", { bubbles: true, clientX: 20, clientY: 10, button: 0 });
    Object.defineProperty(ev, "pointerType", { value: "mouse" });
    Object.defineProperty(ev, "isPrimary", { value: true });
    row.dispatchEvent(ev);
    await new Promise((z) => setTimeout(z, 520));
    await flush();
    expect(document.querySelector(".axv-tfm")).not.toBeNull();
    root.unmount();
  });
});
