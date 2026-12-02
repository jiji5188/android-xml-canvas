// @vitest-environment jsdom
import { describe, expect, it, vi, beforeEach } from "vitest";
import { renderHook, act } from "@testing-library/react";
import { makeOpenFileLine, resolveLocRel } from "../components/use-open-file-line";
import { useCodeNav, type CodeNavDeps } from "../components/use-code-nav";
import type { AiFileIo, AiFileEntry } from "../lib/xml/ai-tools";
import type { ProjectSource } from "../lib/xml/project-browse";

// M517：构建日志错误定位 —— 裸文件名反查项目 rel，文件未打开也能打开并跳行

function fakeIo(tree: Record<string, string[]>): AiFileIo {
  const io: AiFileIo = {
    rootLabel: () => "test",
    list: async (rel: string) => {
      const items: AiFileEntry[] = (tree[rel] || []).map((name) => ({
        name,
        kind: name.includes(".") && !name.endsWith("/") ? "file" : "dir",
        rel: rel ? `${rel}/${name}` : name,
      }));
      return { ok: true, items };
    },
    read: async () => ({ ok: false }),
    write: async () => ({ ok: false }),
  };
  return io;
}

const TREE: Record<string, string[]> = {
  "": ["app", "build.gradle"],
  app: ["src"],
  "app/src": ["main"],
  "app/src/main": ["java", "res"],
  "app/src/main/java": ["com"],
  "app/src/main/java/com": ["momo"],
  "app/src/main/java/com/momo": ["ReturnSystem", "ReturnSystem2"],
  "app/src/main/java/com/momo/ReturnSystem": ["SettingsActivity.java", "MainActivity.java"],
  "app/src/main/java/com/momo/ReturnSystem2": ["SettingsActivity.java"],
};

const SRC = { rootPath: "/storage/emulated/0/AndroidUIIDE/Project/demo" } as unknown as ProjectSource;

function makeDeps(over: Partial<Parameters<typeof makeOpenFileLine>[0]> = {}) {
  const loadEntry = vi.fn().mockResolvedValue(undefined);
  const jumpToCodeLine = vi.fn();
  const setExportNote = vi.fn();
  const closeDrawer = vi.fn();
  const deps = {
    activeProject: { source: SRC },
    openRel: null as string | null,
    loadEntry,
    jumpToCodeLine,
    setExportNote,
    closeDrawer,
    aiFileIo: fakeIo(TREE) as AiFileIo,
    tt: (k: string, vars?: Record<string, string | number>) =>
      vars && vars.name ? k.replace("{name}", String(vars.name)) : k,
    ...over,
  };
  return { deps, loadEntry, jumpToCodeLine, setExportNote, closeDrawer };
}

beforeEach(() => {
  vi.clearAllMocks();
});

describe("M517 resolveLocRel", () => {
  it("裸文件名 → 项目内唯一命中", async () => {
    const io = fakeIo(TREE);
    expect(await resolveLocRel(io, SRC, "MainActivity.java")).toBe(
      "app/src/main/java/com/momo/ReturnSystem/MainActivity.java",
    );
  });

  it("多处同名 → 优先 src/main/java 下的", async () => {
    const io = fakeIo(TREE);
    const rel = await resolveLocRel(io, SRC, "SettingsActivity.java");
    expect(rel).toBe("app/src/main/java/com/momo/ReturnSystem/SettingsActivity.java");
  });

  it("项目里没有 → 原样返回（退回旧行为）", async () => {
    const io = fakeIo(TREE);
    expect(await resolveLocRel(io, SRC, "NotFound.java")).toBe("NotFound.java");
  });

  it("没有 io → 原样返回（扁平项目兜底）", async () => {
    expect(await resolveLocRel(null, SRC, "A.java")).toBe("A.java");
  });
});

describe("M517 makeOpenFileLine", () => {
  it("文件未打开：反查 rel → loadEntry（真 rel + native 绝对路径）→ 关抽屉 → 跳行", async () => {
    const { deps, loadEntry, jumpToCodeLine, closeDrawer } = makeDeps();
    await makeOpenFileLine(deps)("SettingsActivity.java", 129);
    expect(loadEntry).toHaveBeenCalledTimes(1);
    const [, entry] = loadEntry.mock.calls[0];
    expect(entry.rel).toBe("app/src/main/java/com/momo/ReturnSystem/SettingsActivity.java");
    expect(entry.target).toBe("/storage/emulated/0/AndroidUIIDE/Project/demo/app/src/main/java/com/momo/ReturnSystem/SettingsActivity.java");
    expect(entry.name).toBe("SettingsActivity.java");
    expect(jumpToCodeLine).toHaveBeenCalledWith(129);
    expect(closeDrawer).toHaveBeenCalledTimes(1);
  });

  it("当前打开的就是它（按 basename 比）→ 关抽屉 + 只跳行，不重新 loadEntry", async () => {
    const { deps, loadEntry, jumpToCodeLine, closeDrawer } = makeDeps({
      openRel: "app/src/main/java/com/momo/ReturnSystem/SettingsActivity.java",
    });
    await makeOpenFileLine(deps)("SettingsActivity.java", 42);
    expect(loadEntry).not.toHaveBeenCalled();
    expect(jumpToCodeLine).toHaveBeenCalledWith(42);
    expect(closeDrawer).toHaveBeenCalledTimes(1);
  });

  it("line<=0 → 只打开不跳行", async () => {
    const { deps, jumpToCodeLine } = makeDeps();
    await makeOpenFileLine(deps)("MainActivity.java", 0);
    expect(jumpToCodeLine).not.toHaveBeenCalled();
  });

  it("没打开项目 → 提示，不动", async () => {
    const { deps, loadEntry, setExportNote } = makeDeps({ activeProject: { source: null } });
    await makeOpenFileLine(deps)("A.java", 1);
    expect(loadEntry).not.toHaveBeenCalled();
    expect(setExportNote).toHaveBeenCalledTimes(1);
  });

  it("loadEntry 失败 → 提示，不跳行", async () => {
    const loadEntry = vi.fn().mockRejectedValue(new Error("x"));
    const { deps, jumpToCodeLine, setExportNote } = makeDeps({ loadEntry });
    await makeOpenFileLine(deps)("SettingsActivity.java", 9);
    expect(setExportNote).toHaveBeenCalledTimes(1);
    expect(jumpToCodeLine).not.toHaveBeenCalled();
  });
});

describe("M517b jumpToCodeLine 无条件切代码页", () => {
  it("桌面（isMobile=false）跳行也会 setMobileTab('xml')", () => {
    const setMobileTab = vi.fn();
    const setRightOpen = vi.fn();
    const deps = {
      setMobileTab,
      setLeftOpen: vi.fn(),
      setRightOpen,
      isMobile: false,
      mobileTab: "preview",
      aiFileIo: null,
      openRel: null,
      tt: (k: string) => k,
      flashNote: vi.fn(),
      loadEntry: vi.fn(),
      activeProjectRef: { current: { source: null } },
      xml: "",
      setWsMsg: vi.fn(),
      setXmlAndTrack: vi.fn(),
      resExtras: null,
      generatedDrawables: {},
    } as unknown as CodeNavDeps;
    const { result } = renderHook(() => useCodeNav(() => deps));
    act(() => result.current.jumpToCodeLine(129));
    expect(setMobileTab).toHaveBeenCalledWith("xml");
    expect(setRightOpen).not.toHaveBeenCalled();
  });
});
