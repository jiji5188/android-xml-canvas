// @vitest-environment node
import { test, expect, describe } from "vitest";
import { missingResourceRefs, buildResNameIndex, stubMissingRefs } from "@/lib/xml/resource-refs";

// M476：打包路径 —— @array/x 引用 vs <string-array name="x"> 定义，类型必须归一（aapt2 里同为 array）
describe("M476 打包路径 array/string-array 类型归一", () => {
  test("missingResourceRefs：java R.array/x 定义是 <string-array> 时不误报缺失", () => {
    const arraysXml = `<resources>
    <string-array name="scan_period_entries"><item>一</item></string-array>
</resources>`;
    const idx = buildResNameIndex(["values/arrays.xml"], { "values/arrays.xml": arraysXml });
    const miss = missingResourceRefs(["int x = R.array.scan_period_entries;"], idx);
    expect(miss.map((m) => m.type + "/" + m.name)).not.toContain("array/scan_period_entries");
  });

  test("stubMissingRefs：已定义 <string-array> 不补 <array> 桩", () => {
    const arraysXml = `<resources>
    <string-array name="scan_period_entries"><item>一</item></string-array>
</resources>`;
    const files = [
      { path: "values/arrays.xml", text: arraysXml },
      { path: "layout/main.xml", text: `<Spinner android:entries="@array/scan_period_entries"/>` },
    ];
    const missing = [{ type: "array", name: "scan_period_entries" }];
    const res = stubMissingRefs(files, missing);
    expect(res.stubbed).not.toContain("array/scan_period_entries");
    const stub = res.files.find((f) => f.path === "values/axv_stub.xml");
    if (stub?.text) expect(stub.text).not.toContain("scan_period_entries");
  });
});
