// test/xml_m522_nested_class.test.ts — M522：内部类识别（DownloadManager.Query）+ 候选词补内部类
//
// 用户报的两个点：
//   1) `DownloadManager.Query query = new DownloadManager.Query();` 被误报「大小写写错了：Query → query」
//      —— 根因：java-case 的方法调用检查把 `.Query(` 当成方法名大小写错（KNOWN_METHODS 里有 SQLiteDatabase.query）。
//         Java 方法名一律小写开头（camelCase），`.大写开头(` 只会是嵌套类构造 → 方法检查跳过大写开头的名字。
//   2) 候选词列表没有类的内部类 —— `DownloadManager.` 后应补出 Query（以及 View. → OnClickListener 等常用内部类）。
//      System.out/err/in 属于 System 的静态字段（M520 已有 JAVA_TYPE_FIELDS），概念同源：都是「外层类型的成员」。
import { describe, it, expect } from "vitest";
import { findCaseMismatches } from "@/lib/xml/java-case";
import { lintJava } from "@/lib/xml/java-lint";
import { computeJavaSuggest, nestedClassesForType } from "@/lib/xml/java-vocab";

describe("M522 内部类不误报大小写", () => {
  it(".Query( 大写开头不当方法大小写误报", () => {
    const r = findCaseMismatches(`class A { void f() { DownloadManager.Query q = new DownloadManager.Query(); } }`);
    expect(r.filter((x) => x.written === "Query")).toHaveLength(0);
  });

  it("真实小写方法名大小写错仍要报（.settext( → setText）", () => {
    const r = findCaseMismatches(`class A { void f() { tv.settext("x"); } }`);
    const hit = r.find((x) => x.written === "settext");
    expect(hit).toBeTruthy();
    expect(hit!.correct).toBe("setText");
  });

  it("lintJava 全片段 0 误报（用户原话场景）", () => {
    const src = [
      "import android.app.DownloadManager;",
      "class A {",
      "  void start(long downloadId) {",
      "    DownloadManager.Query query = new DownloadManager.Query();",
      "    query.setFilterById(downloadId);",
      "  }",
      "}",
    ].join("\n");
    const iss = lintJava(src).filter((i) => /Query|query/.test(i.msg));
    expect(iss).toHaveLength(0);
  });
});

describe("M522 内部类候选词", () => {
  it("nestedClassesForType 表", () => {
    expect(nestedClassesForType("DownloadManager")).toContain("Query");
    expect(nestedClassesForType("SharedPreferences")).toContain("Editor");
    expect(nestedClassesForType("NoSuchType")).toEqual([]);
  });

  it("DownloadManager. 空前缀列出 Query（kind=class，说明行给外层.内部类）", () => {
    const doc = "import android.app.DownloadManager;\nclass A { void f(){\n        DownloadManager.\n} }";
    const sug = computeJavaSuggest(doc, { line: 3, col: "        DownloadManager.".length + 1 });
    expect(sug).toBeTruthy();
    expect(sug!.items).toContain("Query");
    const qi = sug!.items.indexOf("Query");
    expect(sug!.kinds[qi]).toBe("class");
  });

  it("DownloadManager.Qu 前缀过滤仍出 Query", () => {
    const doc = "import android.app.DownloadManager;\nclass A { void f(){\n        DownloadManager.Qu\n} }";
    const sug = computeJavaSuggest(doc, { line: 3, col: "        DownloadManager.Qu".length + 1 });
    expect(sug).toBeTruthy();
    expect(sug!.items).toContain("Query");
  });

  it("SharedPreferences. 列出 Editor", () => {
    const doc = "import android.content.SharedPreferences;\nclass A { void f(){\n        SharedPreferences.\n} }";
    const sug = computeJavaSuggest(doc, { line: 3, col: "        SharedPreferences.".length + 1 });
    expect(sug).toBeTruthy();
    expect(sug!.items).toContain("Editor");
  });
});
