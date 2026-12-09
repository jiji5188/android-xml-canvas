// @vitest-environment node
// M554：applyPreviewTheme（M317b「框架等价主题」改写）曾无条件跑在 prepareFiles 里，
// 打包 APK 也被改写 → 用户 AppTheme 被剥成只含框架属性的空主题（原 style 块被 strip），
// 自定义 ?attr 在主题里没有值 → MaterialButton 背景 InflateException 启动即崩。
// （实例：退件系统2 2.60，attr 0x7f0400e2 无法解析。）
// 规则：打包链路（默认）绝不动用户主题；只有 renderReal（preview:true）才做预览改写。
import { test, expect, describe, beforeEach } from "vitest";
import { prepareFiles } from "@/lib/xml/native-render";
import { clearResIndex } from "@/lib/xml/res-index";

beforeEach(() => { clearResIndex(); });

const themesXml = `<?xml version="1.0" encoding="utf-8"?>
<resources>
    <style name="AppTheme" parent="Theme.AppCompat.Light.NoActionBar">
        <item name="colorPrimary">@color/brand</item>
        <item name="themeColor">@color/brand</item>
        <item name="android:windowBackground">@color/brand</item>
    </style>
    <style name="AppTheme.Blue" parent="AppTheme">
        <item name="themeColor">@color/blue</item>
    </style>
</resources>`;

const colorsXml = `<?xml version="1.0" encoding="utf-8"?>
<resources>
    <color name="brand">#FF3366</color>
    <color name="blue">#3366FF</color>
</resources>`;

const layout = `<LinearLayout xmlns:android="http://schemas.android.com/apk/res/android"
    android:layout_width="match_parent" android:layout_height="match_parent">
    <Button android:id="@+id/btn" android:text="提交"
        android:background="?attr/themeColor"
        android:layout_width="match_parent" android:layout_height="wrap_content"/>
</LinearLayout>`;

function baseFiles() {
  return [
    { path: "layout/activity_main.xml", text: layout },
    { path: "values/themes.xml", text: themesXml },
    { path: "values/colors.xml", text: colorsXml },
  ];
}

describe("M554 打包链路不改写用户主题", () => {
  test("默认（打包）：AppTheme 原样保留（自定义 item 不丢），不生成 preview_theme.xml", () => {
    const res = prepareFiles("activity_main", baseFiles());
    expect(res.blocked).toBeUndefined();
    const themes = res.files.find((f) => f.path === "values/themes.xml");
    expect(themes).toBeDefined();
    expect(themes!.text || "").toContain(`name="AppTheme"`);
    expect(themes!.text || "").toContain(`item name="themeColor"`);
    expect(themes!.text || "").toContain(`name="AppTheme.Blue"`);
    expect(res.files.some((f) => f.path === "values/preview_theme.xml")).toBe(false);
  });

  test("preview:true：预览改写照常工作（剥原主题 + 生成 preview_theme.xml）", () => {
    const res = prepareFiles("activity_main", baseFiles(), { preview: true });
    const themes = res.files.find((f) => f.path === "values/themes.xml");
    // 原 AppTheme 块被剥（M317b 行为保留）
    expect(themes ? themes.text : "").not.toContain(`name="AppTheme"`);
    expect(res.files.some((f) => f.path === "values/preview_theme.xml")).toBe(true);
  });

  test("打包链路下布局里 ?attr/themeColor 不触发补桩/占位（attr 引用不算缺资源）", () => {
    const res = prepareFiles("activity_main", baseFiles());
    for (const f of res.files) {
      if (f.path.startsWith("values/axv_") && f.text) {
        expect(f.text).not.toContain(`"themeColor"`);
      }
    }
  });
});
