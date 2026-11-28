// @vitest-environment node
import { describe, it, expect } from "vitest";
import {
  buildResNameIndex,
  stubMissingRefs,
  missingResourceRefs,
} from "../lib/xml/resource-refs";

const rf = (path: string, text: string) => ({ path, text });

describe("M473 res-refs: 项目已定义纯 <array> 不被误判缺失（aapt2 撞值修复）", () => {
  it("buildResNameIndex 收录 <array name> 纯 array 类型", () => {
    const valuesXml = `<?xml version="1.0" encoding="utf-8"?>
<resources>
  <array name="scan_period_entries">
    <item>1分钟</item>
    <item>5分钟</item>
  </array>
  <string-array name="period_labels"><item>a</item></string-array>
</resources>`;
    const idx = buildResNameIndex(["values/arrays.xml"], { "values/arrays.xml": valuesXml });
    // 纯 array 名应被收录
    expect(idx.get("array")?.has("scan_period_entries")).toBe(true);
    expect(idx.get("string-array")?.has("period_labels")).toBe(true);
  });

  it("项目已定义 scan_period_entries → 不再误判缺失、不补桩", () => {
    const valuesXml = `<?xml version="1.0" encoding="utf-8"?>
<resources>
  <array name="scan_period_entries"><item>1</item></array>
</resources>`;
    const layoutXml = `<Spinner xmlns:android="http://schemas.android.com/apk/res/android"
        android:entries="@array/scan_period_entries"
        android:layout_width="match_parent"
        android:layout_height="wrap_content"/>`;
    const files = [rf("values/arrays.xml", valuesXml), rf("layout/main.xml", layoutXml)];
    const valuesTexts: Record<string, string> = {};
    for (const f of files) if (/\.xml$/i.test(f.path) && f.path.includes("values")) valuesTexts[f.path] = f.text;
    const code = ["int a = R.array.scan_period_entries;"];
    const idx = buildResNameIndex(files.map((f) => f.path), valuesTexts);
    const miss = missingResourceRefs(code, idx);
    // 项目已定义 → 不该在缺失列表里
    expect(miss.map((m) => m.type + "/" + m.name)).not.toContain("array/scan_period_entries");
  });

  it("M474 双保险：即使索引漏判（missing 里带 array）+ 项目 values 已有定义 → stubMissingRefs 不补桩", () => {
    const valuesXml = `<?xml version="1.0" encoding="utf-8"?>
<resources>
  <array name="scan_period_entries"><item>1</item></array>
</resources>`;
    const files = [rf("values/arrays.xml", valuesXml), rf("layout/main.xml", `<FrameLayout/>`)];
    // 强行把 array/scan_period_entries 当 missing 传进去（模拟索引漏判）
    const r = stubMissingRefs(files, [{ type: "array", name: "scan_period_entries" }]);
    // 项目 arrays.xml 已定义 → 应 skip，不生成 axv_stub_ids 里同名 array
    const stub = r.files.find((f) => f.path === "values/axv_stub_ids.xml");
    expect(stub?.text ?? "").not.toContain("scan_period_entries");
    expect(r.skipped).toContain("array/scan_period_entries");
  });
});
