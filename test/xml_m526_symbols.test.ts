// M526：项目检查误报收敛——①全项目符号并集（父类字段/跨类成员不再报「本类没声明」）
// ②Java 补声明形式（var/instanceof 模式/record 组件/switch 模式）③Kotlin 关键字不报
import { describe, it, expect } from "vitest";
import { extractJavaSymbols } from "@/lib/xml/java-symbols";
import { lintProject } from "@/lib/xml/project-lint";
import type { AiFileIo } from "@/lib/xml/ai-tools";

function sym(src: string, isKotlin = false) {
  return extractJavaSymbols(src, isKotlin);
}

describe("M526 java-symbols 补声明形式", () => {
  it("var 声明的变量收进 declared，var 本身不再被当未知符号", () => {
    const sy = sym("void f() { var in = ctx.getAssets(); in.read(); }");
    expect(sy.declared.has("in")).toBe(true);
  });

  it("instanceof 模式变量（Java 16+）", () => {
    const sy = sym("if (o instanceof Foo bar) { bar.go(); }");
    expect(sy.declared.has("bar")).toBe(true);
  });

  it("record 组件即字段", () => {
    const sy = sym("record Point(String name, int px) {}");
    expect(sy.declared.has("name")).toBe(true);
    expect(sy.declared.has("px")).toBe(true);
  });

  it("switch 模式变量 case Foo f ->", () => {
    const sy = sym("switch (s) { case Foo item -> item.run(); default -> {} }");
    expect(sy.declared.has("item")).toBe(true);
  });
});

describe("M526 Kotlin 文件不误报", () => {
  it("for (x in list) 的 x 收进声明，in/when/is 等关键字不算未知", () => {
    const sy = sym("fun go() { for (x in items) { println(x) } }", true);
    expect(sy.declared.has("x")).toBe(true);
  });
});

describe("M526 项目级符号并集", () => {
  const fileA = {
    rel: "app/src/main/java/com/momo/BaseActivity.java",
    text:
      "package com.momo;\n" +
      "public abstract class BaseActivity extends android.app.Activity {\n" +
      "  protected java.io.InputStream in;\n" +
      "  protected void setup() {}\n" +
      "}\n",
  };
  // 子类用父类字段 in / 父类方法 setup → 不该报；zzz 全项目没声明 → 该报
  const fileB = {
    rel: "app/src/main/java/com/momo/ReturnSystem.java",
    text:
      "package com.momo;\n" +
      "public class ReturnSystem extends BaseActivity {\n" +
      "  void go() {\n" +
      "    in = null;\n" +
      "    setup();\n" +
      "    zzz = 1;\n" +
      "  }\n" +
      "}\n",
  };
  const io = {
    list: async () => ({ ok: true as const, items: [] }),
    read: async (rel: string) =>
      rel === fileA.rel ? { ok: true as const, text: fileA.text } : { ok: true as const, text: fileB.text },
  } as unknown as AiFileIo;

  it("父类字段/方法在全项目并集里 → 子类使用不报；真未声明仍报", async () => {
    const res = await lintProject(io, { listFiles: async () => [fileA, fileB] });
    const javaIssues = res.issues.filter((i) => i.file === fileB.rel && /sym/.test(i.code ?? "") === false ? false : i.file === fileB.rel);
    // fileB 里不应再报 in / setup（父类声明），zzz 仍要报（全项目没声明）
    const msgs = res.issues.filter((i) => i.file === fileB.rel).map((i) => i.message);
    expect(msgs.some((m) => m.includes("用了 in "))).toBe(false);
    expect(msgs.some((m) => m.includes("用了 setup"))).toBe(false);
    expect(msgs.some((m) => m.includes("用了 zzz"))).toBe(true);
    void javaIssues;
  });
});
