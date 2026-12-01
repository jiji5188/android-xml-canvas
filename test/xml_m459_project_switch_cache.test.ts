// M459 → M486：项目切换时清理跨项目缓存
// M486 把散落的 clearResIndex / invalidateNativeProjectCache 收敛成统一入口 clearAllProjectCaches()。
// 本测试改为验证：activateProject / openWsProject / createNewProject 都调用 clearAllProjectCaches()，
// 且该入口内部确实清掉了 res-index / workspace / lib-index / project-browse / shape 五处缓存。
import { describe, expect, it } from "vitest";
import fs from "node:fs";
import path from "node:path";

const root = path.join(__dirname, "..");

function bodyOf(file: string, startMarker: string, endMarker: string): string {
  const s = fs.readFileSync(path.join(root, file), "utf8");
  const a = s.indexOf(startMarker);
  const b = s.indexOf(endMarker, a);
  return a >= 0 && b > a ? s.slice(a, b) : "";
}

describe("M486 项目切换统一清缓存", () => {
  it("activateProject 调用 clearAllProjectCaches()", () => {
    const body = bodyOf("components/use-xml-project-fns.ts", "const activateProject", "\n  );");
    expect(body).toContain("clearAllProjectCaches()");
  });

  it("openWsProject 调用 clearAllProjectCaches()", () => {
    const body = bodyOf("components/use-xml-project-fns.ts", "const openWsProject", "\n  );");
    expect(body).toContain("clearAllProjectCaches()");
  });

  it("createNewProject 调用 clearAllProjectCaches() + clearCrossProject()", () => {
    const body = bodyOf("components/use-project-create.ts", "const createNewProject", "\n    [getDeps],");
    expect(body).toContain("clearAllProjectCaches()");
    // M486：新建项目也要清 React 侧的 resExtras / generatedDrawables / sampleValues
    expect(body).toContain("clearCrossProject");
  });

  it("clearAllProjectCaches 内部覆盖五处模块缓存", () => {
    const s = fs.readFileSync(path.join(root, "lib/xml/clear-caches.ts"), "utf8");
    expect(s).toContain("clearResIndex()");
    expect(s).toContain("invalidateNativeProjectCache()");
    expect(s).toContain("resetLibIndexCache()");
    expect(s).toContain("clearProjectBrowseCache()");
    expect(s).toContain("clearShapeCache()");
  });

  it("各模块确实导出了对应清除函数", () => {
    const expectExport = (file: string, marker: string) => {
      const s = fs.readFileSync(path.join(root, file), "utf8");
      expect(s).toContain(marker);
    };
    expectExport("lib/xml/res-index.ts", "export function clearResIndex");
    expectExport("lib/xml/workspace.ts", "export function invalidateNativeProjectCache");
    expectExport("lib/xml/lib-index.ts", "export function resetLibIndexCache");
    expectExport("lib/xml/project-browse.ts", "export function clearProjectBrowseCache");
    expectExport("lib/xml/shape.ts", "export function clearShapeCache");
  });
});
