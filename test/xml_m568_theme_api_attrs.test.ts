// test/xml_m568_theme_api_attrs.test.ts — M568：主题候选属性表补 API 级别说明
// 用户 2026-12-12 06:34：「API16 和其他版本的主题有哪些不一样的属性」→ 把这些属性和说明加进候选列表
import { describe, it, expect } from "vitest";
import {
  THEME_ITEM_DESCS,
  allItemDescs,
  themeItemDesc,
  themeItemType,
} from "@/lib/xml/theme-item-descs";

describe("M568 主题候选项补 API 级别说明", () => {
  it("主题表收录 40 条（系统窗口新增 API21+/23+/26+/29+/31+ 属性）", () => {
    expect(THEME_ITEM_DESCS).toHaveLength(40);
    for (const d of THEME_ITEM_DESCS) {
      expect(d.attr).toBeTruthy();
      expect(d.desc).toBeTruthy();
      expect(d.type).toMatch(/^(color|dimen|text|bool|other)$/);
    }
  });

  it("API21+ 系统属性都带「APIxx+」标注", () => {
    expect(themeItemDesc("android:statusBarColor")?.desc).toContain("API21+");
    expect(themeItemDesc("android:navigationBarColor")?.desc).toContain("API21+");
    expect(themeItemDesc("android:windowDrawsSystemBarBackgrounds")?.desc).toContain("API21+");
    expect(themeItemDesc("android:windowContentTransitions")?.desc).toContain("API21+");
    expect(themeItemDesc("android:windowLightStatusBar")?.desc).toContain("API23+");
    expect(themeItemDesc("android:windowLightNavigationBar")?.desc).toContain("API26+");
    expect(themeItemDesc("android:forceDarkAllowed")?.desc).toContain("API29+");
    expect(themeItemDesc("android:windowSplashScreenBackground")?.desc).toContain("API31+");
  });

  it("4.x 上无效的高危属性都标了「4.x 无效」", () => {
    expect(themeItemDesc("statusBarColor")?.desc).toContain("4.x 无效"); // 前缀回退也能查
    expect(themeItemDesc("android:backgroundTint")?.desc).toContain("4.x 无效");
    expect(themeItemDesc("android:elevation")?.desc).toContain("4.x 无效");
  });

  it("AppCompat 全版本属性进了候选表，说明注明 4.x 可用", () => {
    expect(themeItemDesc("colorControlHighlight")?.desc).toContain("4.x");
    expect(themeItemDesc("colorButtonNormal")?.desc).toContain("全版本");
    expect(themeItemType("colorSwitchThumbNormal")).toBe("color");
    expect(themeItemDesc("android:colorBackground")?.desc).toContain("全版本");
    expect(themeItemType("android:textColorHint")).toBe("color");
    expect(themeItemType("android:alertDialogTheme")).toBe("other");
  });

  it("allItemDescs（候选列表数据源）包含新属性且无重复", () => {
    const all = allItemDescs();
    const names = all.map((d) => d.attr);
    expect(new Set(names).size).toBe(names.length);
    for (const n of [
      "colorControlHighlight",
      "colorButtonNormal",
      "colorSwitchThumbNormal",
      "android:colorBackground",
      "android:textColorHint",
      "android:alertDialogTheme",
      "android:windowLightNavigationBar",
      "android:forceDarkAllowed",
      "android:windowSplashScreenBackground",
    ]) {
      expect(names).toContain(n);
    }
    expect(all.length).toBeGreaterThan(50);
  });

  it("窗口背景说明注明「全版本有效」", () => {
    expect(themeItemDesc("android:windowBackground")?.desc).toContain("全版本");
  });
});
