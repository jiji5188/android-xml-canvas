// M533：项目整体检查自建全量资源索引
//   UI 侧 loadProjectResIndex 有 limit(320)/MAX_READS 截断 → drawable selector/shape 与部分布局 id 缺失
//   → R.id / R.drawable / @drawable 成批误报。这里验证 project-lint 自己直接扫项目后不再误报。
import { describe, it, expect } from "vitest";
import { lintProject } from "@/lib/xml/project-lint";
import type { AiFileIo } from "@/lib/xml/ai-tools";

const FILES: Record<string, string> = {
  "app/src/main/java/com/momo/Main.java": [
    "package com.momo;",
    "public class Main extends Activity {",
    "  void go() {",
    "    findViewById(R.id.item_icon);",
    "    findViewById(R.id.toolbarTitleView);",
    "    findViewById(R.id.nope_missing_id);",
    "    setBackgroundResource(R.drawable.ic_search);",
    "    setBackgroundResource(R.drawable.missing_drawable_z);",
    "  }",
    "}",
  ].join("\n"),
  "app/src/main/res/layout/activity_main.xml": [
    '<?xml version="1.0" encoding="utf-8"?>',
    '<LinearLayout xmlns:android="http://schemas.android.com/apk/res/android"',
    '  android:layout_width="match_parent" android:layout_height="match_parent">',
    '  <ImageView android:id="@+id/item_icon" android:layout_width="24dp" android:layout_height="24dp" />',
    '  <TextView android:id="@+id/toolbarTitleView" android:layout_width="wrap_content" android:layout_height="wrap_content" />',
    "</LinearLayout>",
  ].join("\n"),
  "app/src/main/res/layout/fragment_other.xml": [
    '<FrameLayout xmlns:android="http://schemas.android.com/apk/res/android"',
    '  android:layout_width="match_parent" android:layout_height="match_parent">',
    '  <TextView android:id="@+id/item_text" android:layout_width="wrap_content" android:layout_height="wrap_content" />',
    "</FrameLayout>",
  ].join("\n"),
  "app/src/main/res/drawable/ic_search.xml":
    '<selector xmlns:android="http://schemas.android.com/apk/res/android"><item android:drawable="#FFF"/></selector>',
  "app/src/main/res/drawable-hdpi/bg_card.xml":
    '<shape xmlns:android="http://schemas.android.com/apk/res/android"><solid android:color="#FFF"/></shape>',
  "app/src/main/res/values/strings.xml":
    '<resources><string name="app_name">Demo</string></resources>',
  // 布局里引用真实存在的 drawable → 不该报「没找到」
  "app/src/main/res/layout/uses_res.xml": [
    '<ImageView xmlns:android="http://schemas.android.com/apk/res/android"',
    '  android:layout_width="24dp" android:layout_height="24dp"',
    '  android:src="@drawable/ic_search" />',
  ].join("\n"),
};

function makeIo(): AiFileIo {
  const all = Object.keys(FILES);
  const list = async (rel: string) => {
    const prefix = rel === "" ? "" : rel.replace(/\/+$/, "") + "/";
    const dirs = new Set<string>();
    const files: { name: string; kind: "file"; rel: string }[] = [];
    for (const p of all) {
      if (!p.startsWith(prefix)) continue;
      const rest = p.slice(prefix.length);
      const slash = rest.indexOf("/");
      if (slash === -1) files.push({ name: rest, kind: "file", rel: p });
      else dirs.add(rest.slice(0, slash));
    }
    const items = [
      ...[...dirs].sort().map((d) => ({ name: d, kind: "dir" as const, rel: prefix + d })),
      ...files.sort((a, b) => (a.name < b.name ? -1 : 1)),
    ];
    return { ok: true as const, items };
  };
  const read = async (rel: string) =>
    rel in FILES ? { ok: true as const, text: FILES[rel] } : { ok: false as const, text: "" };
  return { list, read } as unknown as AiFileIo;
}

describe("M533 自建全量资源索引", () => {
  it("真存在的 R.id / R.drawable 不报；真缺的仍报", async () => {
    const res = await lintProject(makeIo(), {});
    const msgs = res.issues.map((i) => i.message);
    // 布局里声明的 id（含别的布局里的 item_text）
    expect(msgs.some((m) => m.includes("item_icon"))).toBe(false);
    expect(msgs.some((m) => m.includes("toolbarTitleView"))).toBe(false);
    // drawable 目录里的 selector xml
    expect(msgs.some((m) => m.includes("ic_search"))).toBe(false);
    // 真缺失的要报
    expect(msgs.some((m) => m.includes("nope_missing_id"))).toBe(true);
    expect(msgs.some((m) => m.includes("missing_drawable_z"))).toBe(true);
  });

  it("布局里 @drawable 引用真存在的 drawable 不报「没找到」", async () => {
    const res = await lintProject(makeIo(), {});
    const bad = res.issues.filter((i) => i.file.endsWith("uses_res.xml") && /ic_search/.test(i.message));
    expect(bad).toHaveLength(0);
  });
});
