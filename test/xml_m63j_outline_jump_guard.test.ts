// test/xml_m63j_outline_jump_guard.test.ts — 静态护栏（node 环境；jsdom 里 readFileSync 不可用）
// M63j：右侧函数列表跳行 → 移动端必须收起右侧面板
// M366 step20：jumpToCodeLine 已下沉到 components/use-code-nav.ts（deps 走 Proxy → D. 前缀）
import { describe, expect, it } from "vitest";
import { readFileSync } from "node:fs";

const src = readFileSync("components/use-code-nav.ts", "utf8");

// 允许可选的 D. 前缀（Proxy deps）
const D = "(?:D\\.)?";

describe("M63j 函数列表跳行的移动端收面板", () => {
  it("jumpToCodeLine 里有 isMobile → setRightOpen(false)", () => {
    const i = src.indexOf("const jumpToCodeLine");
    expect(i).toBeGreaterThan(-1);
    const body = src.slice(i, i + 600);
    expect(body).toMatch(new RegExp(`if\\s*\\(\\s*${D}isMobile\\s*\\)\\s*${D}setRightOpen\\(false\\)`));
  });

  it("M63j：手机端会收起右侧面板；M517b：任何端都先切到「代码」tab", () => {
    const body = src.slice(src.indexOf("const jumpToCodeLine"), src.indexOf("const jumpToCodeLine") + 600);
    // M517b：不再要求 mobileTab !== "xml" 的守卫 —— 桌面端也要无条件切（点构建错误后不用再手动切 tab）
    expect(body).toContain('setMobileTab("xml")');
    expect(body).not.toMatch(new RegExp(`if\\s*\\(\\s*${D}isMobile\\s*&&\\s*${D}mobileTab`));
  });

  it("跳行仍然走 requestAnimationFrame（等编辑器挂载）", () => {
    const body = src.slice(src.indexOf("const jumpToCodeLine"), src.indexOf("const jumpToCodeLine") + 600);
    expect(body).toContain("requestAnimationFrame");
  });
});
