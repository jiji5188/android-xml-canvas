// @vitest-environment node
import { test, expect, describe, beforeEach } from "vitest";
import { collectProjectRes } from "@/lib/xml/res-collect";
import { clearResIndex } from "@/lib/xml/res-index";

beforeEach(() => { clearResIndex(); });

// M476：复现退件系统真机渲染白屏 —— values/arrays.xml 已定义 <array name="scan_period_entries">，
// fragment_page_one.xml 引用 @array/scan_period_entries，collectProjectRes 不得再往 axv_stub.xml 补同名桩
describe("M476 collectProjectRes 复现退件系统撞值", () => {
  test("项目 arrays.xml 已定义 array + 布局引用 → axv_stub.xml 不补同名桩", async () => {
    const arraysXml = `<?xml version="1.0" encoding="utf-8"?>
<resources>
    <string-array name="scan_period_entries">
        <item>10秒</item>
        <item>30秒</item>
        <item>1分钟</item>
    </string-array>
</resources>`;
    // 注：退件系统实际用的标签——先测纯 <array>，再测 <string-array>（用户日志里 aapt2 报的是 array/）
    const layout = `<FrameLayout xmlns:android="http://schemas.android.com/apk/res/android">
    <Spinner android:id="@+id/sp_period"
        android:layout_width="match_parent"
        android:layout_height="wrap_content"
        android:entries="@array/scan_period_entries"/>
</FrameLayout>`;

    const io = {
      list: async (p: string) => {
        if (p === "res" || p.endsWith("/res")) return { ok: true, items: [{ kind: "dir", name: "values" }, { kind: "dir", name: "layout" }] };
        if (p.endsWith("/values")) return { ok: true, items: [{ kind: "file", name: "arrays.xml" }] };
        if (p.endsWith("/layout")) return { ok: true, items: [{ kind: "file", name: "fragment_page_one.xml" }] };
        return { ok: false, items: [] };
      },
      read: async (p: string) => {
        if (p.endsWith("/values/arrays.xml")) return { ok: true, text: arraysXml };
        return { ok: false };
      },
      rootLabel: () => "tuijian",
    } as any;

    const res = await collectProjectRes(
      io,
      null,
      [{ path: "res/layout/fragment_page_one.xml", text: layout }],
    );

    const stub = res.files.find((f) => f.path === "values/axv_stub.xml");
    // arrays.xml 被带进包
    const arrays = res.files.find((f) => f.path === "values/arrays.xml");
    expect(arrays).toBeTruthy();
    // 关键断言：axv_stub.xml 不存在（或存在但不含 scan_period_entries）
    if (stub) {
      expect(stub.text).not.toContain("scan_period_entries");
    }
    // 项目 arrays.xml 里的定义原样保留
    expect(arrays!.text).toContain("scan_period_entries");
  });

  test("纯 <array> 标签（非 string-array）也一样不补桩", async () => {
    const arraysXml = `<?xml version="1.0" encoding="utf-8"?>
<resources>
    <array name="scan_period_entries">
        <item>10秒</item>
    </array>
</resources>`;
    const layout = `<FrameLayout xmlns:android="http://schemas.android.com/apk/res/android">
    <Spinner android:entries="@array/scan_period_entries"
        android:layout_width="match_parent" android:layout_height="wrap_content"/>
</FrameLayout>`;
    const io = {
      list: async (p: string) => {
        if (p === "res" || p.endsWith("/res")) return { ok: true, items: [{ kind: "dir", name: "values" }, { kind: "dir", name: "layout" }] };
        if (p.endsWith("/values")) return { ok: true, items: [{ kind: "file", name: "arrays.xml" }] };
        return { ok: false, items: [] };
      },
      read: async (p: string) => {
        if (p.endsWith("/values/arrays.xml")) return { ok: true, text: arraysXml };
        return { ok: false };
      },
      rootLabel: () => "tuijian",
    } as any;

    const res = await collectProjectRes(io, null, [
      { path: "res/layout/fragment_page_one.xml", text: layout },
    ]);
    const stub = res.files.find((f) => f.path === "values/axv_stub.xml");
    if (stub) expect(stub.text).not.toContain("scan_period_entries");
    expect(res.files.find((f) => f.path === "values/arrays.xml")).toBeTruthy();
  });
});
