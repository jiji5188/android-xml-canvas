// @vitest-environment node
// M477：出桩前「最终清单对账」——资源定义来自输入 files（resExtras/上传 res/真机渲染 bundle）时，
// 曾经不登记 defs → 误补桩 → 与清单内定义撞值（aapt2 'conflicting value'）。
import { test, expect, describe, beforeEach } from "vitest";
import { collectProjectRes } from "@/lib/xml/res-collect";
import { clearResIndex } from "@/lib/xml/res-index";

beforeEach(() => { clearResIndex(); });

const arraysXml = `<?xml version="1.0" encoding="utf-8"?>
<resources>
    <string-array name="scan_period_entries">
        <item>10秒</item>
        <item>30秒</item>
    </string-array>
    <string name="app_name">退件系统</string>
    <color name="brand">#FF3366</color>
</resources>`;

function mkIo(readable: Record<string, string>) {
  return {
    list: async (p: string) => {
      if (p === "res" || p.endsWith("/res"))
        return { ok: true, items: [{ kind: "dir", name: "values" }, { kind: "dir", name: "layout" }] };
      if (p.endsWith("/values"))
        return { ok: true, items: Object.keys(readable).filter((k) => k.startsWith("values/")).map((k) => ({ kind: "file", name: k.replace("values/", "") })) };
      return { ok: false, items: [] };
    },
    read: async (p: string) => {
      for (const [k, v] of Object.entries(readable)) if (p.endsWith("/" + k)) return { ok: true, text: v };
      return { ok: false };
    },
    rootLabel: () => "proj",
  } as any;
}

describe("M477 出桩前最终清单对账", () => {
  test("arrays 定义随 base files 进来 → 不补 array 桩", async () => {
    const layout = `<FrameLayout xmlns:android="http://schemas.android.com/apk/res/android">
    <Spinner android:entries="@array/scan_period_entries"
        android:layout_width="match_parent" android:layout_height="wrap_content"/>
</FrameLayout>`;
    const res = await collectProjectRes(
      mkIo({ "values/arrays.xml": arraysXml }),
      null,
      [
        { path: "layout/fragment_page_one.xml", text: layout },
        { path: "values/arrays.xml", text: arraysXml },
      ],
    );
    const stub = res.files.find((f) => f.path === "values/axv_stub.xml");
    expect(stub ? stub.text : "").not.toContain("scan_period_entries");
  });

  test("string/color 定义随 base files 进来 → 不补桩（全类型覆盖，不只 array）", async () => {
    const layout = `<FrameLayout xmlns:android="http://schemas.android.com/apk/res/android">
    <TextView android:text="@string/app_name" android:textColor="@color/brand"
        android:layout_width="wrap_content" android:layout_height="wrap_content"/>
</FrameLayout>`;
    const res = await collectProjectRes(
      mkIo({ "values/arrays.xml": arraysXml }),
      null,
      [
        { path: "layout/x.xml", text: layout },
        { path: "values/arrays.xml", text: arraysXml },
      ],
    );
    const stub = res.files.find((f) => f.path === "values/axv_stub.xml");
    const t = stub ? stub.text! : "";
    expect(t).not.toContain('name="app_name"');
    expect(t).not.toContain('name="brand"');
  });

  test("真缺失的资源仍要补桩（对账不能压过头）", async () => {
    const layout = `<FrameLayout xmlns:android="http://schemas.android.com/apk/res/android">
    <TextView android:text="@string/definitely_missing_str"
        android:layout_width="wrap_content" android:layout_height="wrap_content"/>
</FrameLayout>`;
    const res = await collectProjectRes(
      mkIo({ "values/arrays.xml": arraysXml }),
      null,
      [
        { path: "layout/x.xml", text: layout },
        { path: "values/arrays.xml", text: arraysXml },
      ],
    );
    const stub = res.files.find((f) => f.path === "values/axv_stub.xml");
    expect(stub).toBeTruthy();
    expect(stub!.text).toContain('name="definitely_missing_str"');
  });
});
