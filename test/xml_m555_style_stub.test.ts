// @vitest-environment node
// M555：aapt2 把点号 style 名（AppTheme.Green）压成 Java 字段 AppTheme_Green。
// 若索引/补桩只认原始点号名，R.style.AppTheme_Green 会被判「缺失」并补空桩，
// 与真 style 撞名 → aapt2 的 R 字段串位（2.60 实包：R.style.AppTheme_Green=0x7f110006=AppTheme 蓝色本体），
// setTheme() 切换主题无任何变化。以下锁住四个环节：索引别名 / 不误报 / 不补桩 / 清落盘空桩。
import { test, expect, describe, beforeEach } from "vitest";
import { definedValueKeys } from "@/lib/xml/res-collect";
import { buildResNameIndex, missingResourceRefs, stubMissingRefs } from "@/lib/xml/resource-refs";
import { dropShadowStyleStubs, prepareFiles } from "@/lib/xml/native-render";
import { lintJava } from "@/lib/xml/java-lint";
import { clearResIndex } from "@/lib/xml/res-index";

beforeEach(() => { clearResIndex(); });

const stylesXml = `<?xml version="1.0" encoding="utf-8"?>
<resources>
    <style name="AppTheme" parent="Theme.AppCompat.Light.NoActionBar">
        <item name="colorPrimary">#3366FF</item>
    </style>
    <style name="AppTheme.Green" parent="AppTheme">
        <item name="colorPrimary">#22AA55</item>
    </style>
</resources>`;

describe("M555 点号 style 的扁平别名", () => {
  test("definedValueKeys 同时登记 AppTheme.Green 与 AppTheme_Green", () => {
    const keys = definedValueKeys(stylesXml);
    expect(keys.has("style/AppTheme.Green")).toBe(true);
    expect(keys.has("style/AppTheme_Green")).toBe(true);
  });

  test("buildResNameIndex + missingResourceRefs：R.style.AppTheme_Green 不再判缺失", () => {
    const idx = buildResNameIndex(["values/styles.xml"], { "values/styles.xml": stylesXml });
    const missing = missingResourceRefs(["int g = R.style.AppTheme_Green;"], idx);
    expect(missing.some((m) => m.type === "style" && m.name === "AppTheme_Green")).toBe(false);
  });

  test("真拼错仍报告", () => {
    const idx = buildResNameIndex(["values/styles.xml"], { "values/styles.xml": stylesXml });
    const missing = missingResourceRefs(["int x = R.style.AppTheme_Greenn;"], idx);
    expect(missing.some((m) => m.name === "AppTheme_Greenn")).toBe(true);
  });

  test("stubMissingRefs：点号 style 已有扁平别名时不补空桩", () => {
    const files = [{ path: "values/styles.xml", text: stylesXml }];
    const r = stubMissingRefs(files, [{ type: "style", name: "AppTheme_Green" }]);
    expect(r.stubbed).toEqual([]);
    expect(r.skipped).toContain("style/AppTheme_Green");
    expect(r.files.some((f) => f.path === "values/axv_stub.xml")).toBe(false);
  });

  test("dropShadowStyleStubs：清掉落盘的空桩，保留真 style", () => {
    const withStub = stylesXml.replace("</resources>", '    <style name="AppTheme_Green" />\n</resources>');
    const r = dropShadowStyleStubs([{ path: "values/styles.xml", text: withStub }]);
    const text = r.files[0].text || "";
    expect(text.includes('<style name="AppTheme_Green"')).toBe(false);
    expect(text.includes('<style name="AppTheme.Green"')).toBe(true);
    expect(r.dropped).toContain("AppTheme_Green");
  });

  test("prepareFiles 整链路：styles 里的空桩被清掉", () => {
    const files = [
      { path: "layout/activity_main.xml", text: `<?xml version="1.0" encoding="utf-8"?>\n<LinearLayout xmlns:android="http://schemas.android.com/apk/res/android" android:layout_width="match_parent" android:layout_height="match_parent" />` },
      { path: "values/styles.xml", text: stylesXml.replace("</resources>", '    <style name="AppTheme_Green" />\n</resources>') },
    ];
    const r = prepareFiles("activity_main", files);
    expect(r.blocked).toBeUndefined();
    const styles = r.files.find((f) => f.path === "values/styles.xml");
    expect(styles?.text?.includes('<style name="AppTheme_Green"')).toBe(false);
    expect(r.droppedStyles).toContain("AppTheme_Green");
  });

  test("lintJava：R.style.AppTheme_Green 不再误报 rtype，真拼错仍报", () => {
    const src = `package a;\nclass T { void f() { int a = R.style.AppTheme_Green; } }`;
    const out = lintJava(src, { res: { style: ["AppTheme", "AppTheme.Green"] } });
    expect(out.some((i) => i.code === "rtype")).toBe(false);
    const bad = lintJava(
      `package a;\nclass T { void f() { int a = R.style.AppTheme_Greenn; } }`,
      { res: { style: ["AppTheme", "AppTheme.Green"] } },
    );
    expect(bad.some((i) => i.code === "rtype")).toBe(true);
  });
});
