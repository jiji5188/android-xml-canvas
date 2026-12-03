// M527：方法误报收敛——补齐真实 API 表 + @Override 跨行签名容忍
import { describe, it, expect } from "vitest";
import { lintJava } from "@/lib/xml/java-lint";
import { lintProject } from "@/lib/xml/project-lint";
import type { AiFileIo } from "@/lib/xml/ai-tools";

function methodIssues(src: string) {
  return lintJava(src, { sdkMethods: [] }).filter((i) => i.code === "method");
}

describe("M527 真实 API 不再误报成拼写错", () => {
  const src = [
    "class T {",
    "  void f(Context c, java.util.List<String> list, java.util.regex.Pattern p, View v) {",
    "    int a = c.getColor(1);",
    "    long t = System.currentTimeMillis();",
    "    java.lang.Runtime.getRuntime().exit(0);",
    "    list.removeIf((x) -> x.isEmpty());",
    "    View p2 = v.getParent() == null ? null : (View) v.getParent();",
    "    java.util.regex.Matcher m = p.matcher(\"x\");",
    "  }",
    "}",
  ].join("\n");

  it("getColor/exit/removeIf/getParent/matcher/compile 不再被当未知方法", () => {
    const issues = methodIssues(src);
    const names = issues.map((i) => i.msg);
    expect(names.some((m) => m.includes("没有 getColor"))).toBe(false);
    expect(names.some((m) => m.includes("没有 exit"))).toBe(false);
    expect(names.some((m) => m.includes("没有 removeIf"))).toBe(false);
    expect(names.some((m) => m.includes("没有 getParent"))).toBe(false);
    expect(names.some((m) => m.includes("没有 matcher"))).toBe(false);
  });
});

describe("M527 @Override 跨行签名容忍", () => {
  it("方法签名跨行（括号在下一行）不报「@Override 后面没有方法声明」", () => {
    const src = [
      "class T {",
      "  @Override",
      "  public int hash(int a,",
      "      int b) {",
      "    return a + b;",
      "  }",
      "}",
    ].join("\n");
    const issues = lintJava(src, { sdkMethods: [] }).filter((i) => i.code === "override");
    expect(issues.length).toBe(0);
  });

  it("真·多写 @Override（后面跟字段/空白）仍报", () => {
    const src = [
      "class T {",
      "  @Override",
      "  int bogusField = 3;",
      "}",
    ].join("\n");
    const issues = lintJava(src, { sdkMethods: [] }).filter((i) => i.code === "override");
    expect(issues.length).toBe(1);
  });
});
