// @vitest-environment node
// M477b：项目 res 全量索引未就绪（resKnown=false）时，R 引用检查必须静默——
// 否则 quick 部分数据会导致「R.layout.xxx 不存在」满屏误报（用户 2026-11-30 报的候选不全/误报之二）。
import { test, expect, describe } from "vitest";
import { lintJava } from "@/lib/xml/java-lint";

const SRC = `package com.demo;
import android.app.Activity;
public class MainActivity extends Activity {
  void f() {
    setContentView(R.layout.activity_main);
    Object a = findViewById(R.id.btn_ok);
    Object b = findViewById(R.id.btn_not_loaded_yet);
    int s = R.string.some_str_not_in_partial;
    int l = R.layout.another_layout_not_in_partial;
  }
}`;

const partialRes = {
  layout: ["activity_main"],
  string: ["other_str"],
  drawable: [],
  color: [],
  dimen: [],
  mipmap: [],
  style: [],
};
const partialIds = ["btn_ok"];
const idTag = { btn_ok: "Button" };

describe("M477b resKnown 门控", () => {
  test("resKnown=false：R.id / R.<kind> 完全静默（部分数据不误报）", () => {
    const issues = lintJava(SRC, {
      ids: partialIds,
      res: partialRes,
      idTag,
      resKnown: false,
    });
    const resIssues = issues.filter((i) => i.code === "rid" || i.code === "rtype" || i.code === "ridtype");
    expect(resIssues).toEqual([]);
  });

  test("resKnown 缺省（就绪）：同样的引用照常报不存在", () => {
    const issues = lintJava(SRC, {
      ids: partialIds,
      res: partialRes,
      idTag,
    });
    const codes = issues.map((i) => i.code);
    expect(codes).toContain("rid");
    expect(codes).toContain("rtype");
  });

  test("resKnown=false 不影响其它检查（括号/语法照报）", () => {
    const bad = `package com.demo;
public class A { void f() { if (true) { } }`;
    const issues = lintJava(bad, { ids: [], res: {}, resKnown: false });
    expect(issues.some((i) => i.code === "brace")).toBe(true);
  });
});
