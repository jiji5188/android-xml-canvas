import { describe, it, expect } from "vitest";
import {
  androidThemeById,
  removeThemeFromValues,
  themeToItems,
  writeThemeIntoValues,
} from "@/lib/xml/android-theme-presets";

describe("M484 主题属性按家族裁剪 + 恢复系统默认", () => {
  it("material3 预设仍写 on* 属性（material 库支持）", () => {
    const items = themeToItems(androidThemeById("material3-light"));
    const names = items.map((i) => i.item);
    expect(names).toContain("colorPrimary");
    expect(names).toContain("colorOnPrimary");
    expect(names).toContain("colorOnSurface");
    expect(names).toContain("colorOnSurfaceVariant");
    expect(names).toContain("android:windowBackground");
  });

  it("appcompat 预设不写 on* 属性（appcompat 库无这些 attr）", () => {
    const items = themeToItems(androidThemeById("appcompat-light"));
    const names = items.map((i) => i.item);
    expect(names).toContain("colorPrimary");
    expect(names).toContain("colorAccent");
    expect(names).not.toContain("colorOnPrimary");
    expect(names).not.toContain("colorOnSurface");
    expect(names).toContain("android:windowBackground");
  });

  it("系统主题（@android: 前缀）只写 android: 前缀属性，不写任何库属性", () => {
    const items = themeToItems(androidThemeById("system-material"));
    const names = items.map((i) => i.item);
    expect(names).toContain("android:colorPrimary");
    expect(names).toContain("android:colorAccent");
    expect(names).toContain("android:windowBackground");
    expect(names.some((n) => !n.startsWith("android:"))).toBe(false);
  });

  it("Holo 系统主题不写 colorPrimary（Holo 早于该属性）", () => {
    const items = themeToItems(androidThemeById("system-holo"));
    const names = items.map((i) => i.item);
    expect(names).not.toContain("android:colorPrimary");
    expect(names).toContain("android:colorBackground");
    expect(names).toContain("android:windowBackground");
  });

  it("dialog 主题不写 windowBackground（弹窗背景系统自带）", () => {
    const items = themeToItems(androidThemeById("material3-light-dialog"));
    const names = items.map((i) => i.item);
    expect(names).not.toContain("android:windowBackground");
    expect(names).not.toContain("android:colorBackground");
  });

  it("removeThemeFromValues 删掉指定 style 块、保留其它内容", () => {
    const xml =
      '<?xml version="1.0" encoding="utf-8"?>\n<resources>\n' +
      '    <style name="UserTheme" parent="android:Theme.Material">\n' +
      '        <item name="android:colorPrimary">#FF0000</item>\n' +
      "    </style>\n" +
      '    <style name="Theme.MyApp" parent="Theme.Material3.Light">\n' +
      '        <item name="colorOnPrimary">#FFFFFFFF</item>\n' +
      "    </style>\n" +
      "</resources>\n";
    const { text, removed } = removeThemeFromValues(xml, ["Theme.MyApp", "Theme.MyDialog"]);
    expect(removed).toEqual(["Theme.MyApp"]);
    expect(text).not.toContain("colorOnPrimary");
    expect(text).toContain("UserTheme");
    expect(text).toContain("android:colorPrimary");
  });

  it("removeThemeFromValues 没找到时不动原文", () => {
    const xml = '<?xml version="1.0" encoding="utf-8"?>\n<resources>\n</resources>\n';
    const { text, removed } = removeThemeFromValues(xml, ["Theme.MyApp"]);
    expect(removed).toEqual([]);
    expect(text).toBe(xml);
  });

  it("写主题后再清除 = 回到只有骨架的 themes.xml", () => {
    const preset = androidThemeById("material3-light");
    const written = writeThemeIntoValues("", preset);
    expect(written).toContain("Theme.MyApp");
    const { text } = removeThemeFromValues(written, ["Theme.MyApp", "Theme.MyDialog"]);
    expect(text).not.toContain("Theme.MyApp");
    expect(text).toMatch(/<resources>[\s\S]*<\/resources>/);
  });
});
