// @vitest-environment node
import { test, expect, describe } from "vitest";
import { stubMissingRefs, buildResNameIndex, missingResourceRefs } from "@/lib/xml/resource-refs";

// M476b：目录型资源（color/chip_text.xml 等文件名即资源名）不得误判缺失补桩，
// 否则 aapt2 link 报 conflicting value（退件系统打包实报：res/color/chip_text.xml vs axv_stub_ids.xml:9）
describe("M476b 目录型资源不补桩", () => {
  test("项目有 color/chip_text.xml → missing 里的 color/chip_text 不补桩", () => {
    const files = [
      { path: "color/chip_text.xml", text: `<?xml version="1.0" encoding="utf-8"?>
<selector xmlns:android="http://schemas.android.com/apk/res/android">
    <item android:state_pressed="true" android:color="#FF0000"/>
    <item android:color="#000000"/>
</selector>` },
      { path: "layout/main.xml", text: `<TextView android:textColor="@color/chip_text"/>` },
    ];
    const missing = [{ type: "color", name: "chip_text" }];
    const res = stubMissingRefs(files, missing);
    expect(res.stubbed).not.toContain("color/chip_text");
    const stub = res.files.find((f) => f.path === "values/axv_stub_ids.xml");
    if (stub?.text) expect(stub.text).not.toContain(`<color name="chip_text"`);
  });

  test("buildResNameIndex 收录 color/menu/xml/font 目录资源", () => {
    const idx = buildResNameIndex(["color/chip_text.xml", "menu/main_menu.xml", "xml/backup_rules.xml"]);
    expect(idx.get("color")?.has("chip_text")).toBe(true);
    expect(idx.get("menu")?.has("main_menu")).toBe(true);
    expect(idx.get("xml")?.has("backup_rules")).toBe(true);
  });

  test("missingResourceRefs：R.color.chip_text 有 color/ 目录文件时不算缺失", () => {
    const idx = buildResNameIndex(["color/chip_text.xml"]);
    const miss = missingResourceRefs(["int c = R.color.chip_text;"], idx);
    expect(miss.map((m) => m.type + "/" + m.name)).not.toContain("color/chip_text");
  });

  test("限定符隔离：仅 drawable-night/bg.png 时默认补桩合法（不撞 night 配置）；默认 drawable/bg.png 时不补", () => {
    // 仅 night 配置有 → 默认确实缺，补桩不撞（aapt2 分配置存储）
    const nightOnly = stubMissingRefs([{ path: "drawable-night/bg.png", text: null as unknown as string }], [{ type: "drawable", name: "bg" }]);
    expect(nightOnly.stubbed).toContain("drawable/bg");
    // 默认目录有 → 必须不补（同配置撞值）
    const def = stubMissingRefs([{ path: "drawable/bg.png", text: null as unknown as string }], [{ type: "drawable", name: "bg" }]);
    expect(def.stubbed).not.toContain("drawable/bg");
  });
});
