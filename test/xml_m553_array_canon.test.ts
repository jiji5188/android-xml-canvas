// @vitest-environment node
// M553：unresolvedRefs 的 defs 没 canonResType 归一（string-array/integer-array → array），
// <string-array name="x"> 存成 string-array/x，而引用是 array/x → 误判缺失 →
// withPlaceholders 补空数组桩 → 跟真实定义撞值（aapt2 conflicting value，打包失败）。
// 实例：退件系统2 打包，values/axv_auto.xml 撞 values/arrays.xml 的 scan_period_entries。
import { test, expect, describe, beforeEach } from "vitest";
import { unresolvedRefs, withPlaceholders, prepareFiles } from "@/lib/xml/native-render";
import { clearResIndex } from "@/lib/xml/res-index";

beforeEach(() => { clearResIndex(); });

const arraysXml = `<?xml version="1.0" encoding="utf-8"?>
<resources>
    <string-array name="scan_period_entries">
        <item>10秒</item>
        <item>30秒</item>
    </string-array>
</resources>`;

const layout = `<FrameLayout xmlns:android="http://schemas.android.com/apk/res/android">
    <Spinner android:entries="@array/scan_period_entries"
        android:layout_width="match_parent" android:layout_height="wrap_content"/>
</FrameLayout>`;

function baseFiles() {
  return [
    { path: "layout/fragment_page_one.xml", text: layout },
    { path: "values/arrays.xml", text: arraysXml },
  ];
}

describe("M553 array 引用与 string-array 定义的归一对账", () => {
  test("unresolvedRefs：<string-array> 定义能接住 @array 引用（不误报缺失）", () => {
    expect(unresolvedRefs(baseFiles(), "fragment_page_one")).toEqual([]);
  });

  test("integer-array 定义同样接得住 @array 引用", () => {
    const files = [
      { path: "layout/main.xml", text: layout.replace("scan_period_entries", "nums") },
      {
        path: "values/arrays.xml",
        text: `<?xml version="1.0" encoding="utf-8"?>\n<resources>\n    <integer-array name="nums"><item>1</item><item>2</item></integer-array>\n</resources>`,
      },
    ];
    expect(unresolvedRefs(files, "main")).toEqual([]);
  });

  test("withPlaceholders：missing 里混进已定义的 array → 不生成 axv_auto.xml 桩", () => {
    const out = withPlaceholders(baseFiles(), ["array/scan_period_entries"]);
    const auto = out.find((f) => f.path === "values/axv_auto.xml");
    expect(auto).toBeUndefined();
    expect(out.some((f) => f.path === "values/arrays.xml")).toBe(true);
  });

  test("prepareFiles 端到端：不产出撞值的 axv_auto.xml，arrays.xml 保留", () => {
    const res = prepareFiles("fragment_page_one", baseFiles());
    expect(res.blocked).toBeUndefined();
    const auto = res.files.find((f) => f.path === "values/axv_auto.xml");
    expect(auto ? auto.text : "").not.toContain("scan_period_entries");
    expect(res.files.some((f) => f.path === "values/arrays.xml")).toBe(true);
  });

  test("真缺失的 array 仍然补桩（不能把占位功能修没了）", () => {
    const files = [
      { path: "layout/main.xml", text: layout.replace("scan_period_entries", "nowhere") },
    ];
    expect(unresolvedRefs(files, "main")).toEqual(["array/nowhere"]);
    const out = withPlaceholders(files, ["array/nowhere"]);
    const auto = out.find((f) => f.path === "values/axv_auto.xml");
    expect(auto ? auto.text : "").toContain('array name="nowhere"');
  });
});
