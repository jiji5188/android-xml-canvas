// M519：AI 快捷指令新增「分析类结构」（内部类/方法/字段 + 职责一句话）
import { describe, expect, it } from "vitest";
import { quickActionsFor, aiDocContextOf } from "@/lib/xml/ai-doc-context";

const JAVA_SRC = `package com.example.app;
public class MainActivity {
    class Inner {
        void run() {}
    }
    public static void main(String[] a) {}
}`;

describe("M519 代码类快捷指令包含「分析类结构」", () => {
  it("java/kotlin 指令里有 structure，且提示词要求列内部类/方法", () => {
    const acts = quickActionsFor(aiDocContextOf("MainActivity.java", JAVA_SRC));
    const st = acts.find((a) => a.id === "structure");
    expect(st).toBeDefined();
    expect(st!.label).toContain("类结构");
    expect(st!.prompt).toContain("内部类");
    expect(st!.prompt).toContain("方法");
    // 排在最前（最常用）
    expect(acts[0].id).toBe("structure");
  });

  it("布局/文件的指令不受影响", () => {
    const layout = quickActionsFor(
      aiDocContextOf("a.xml", '<?xml version="1.0" encoding="utf-8"?>\n<FrameLayout xmlns:android="http://schemas.android.com/apk/res/android" android:layout_width="match_parent" android:layout_height="match_parent" />'),
    );
    expect(layout.some((a) => a.id === "structure")).toBe(false);
    const file = quickActionsFor(aiDocContextOf("strings.xml", ""));
    expect(file.some((a) => a.id === "structure")).toBe(false);
  });
});
