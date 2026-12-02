// M520：点号候选优化 —— System.ou 列 System 的 out 字段；System.out.pri 列 PrintStream 的方法
import { describe, expect, it } from "vitest";
import { computeJavaSuggest, chainFieldReceiverType, fieldsForType, fieldTypeOf } from "../lib/xml/java-vocab";

/** 光标在最后一行末尾（最后一行不含 |） */
function tail(doc: string) {
  const lines = doc.split("\n");
  return { line: lines.length, col: lines[lines.length - 1].length + 1 };
}

describe("M520 chainFieldReceiverType", () => {
  it("System.out → PrintStream / System.err → PrintStream / System.in → InputStream", () => {
    expect(chainFieldReceiverType("System.out")).toBe("PrintStream");
    expect(chainFieldReceiverType("System.err")).toBe("PrintStream");
    expect(chainFieldReceiverType("System.in")).toBe("InputStream");
  });

  it("三段链 / 单段 / this → null（不做过度推断）", () => {
    expect(chainFieldReceiverType("System.out.println")).toBeNull();
    expect(chainFieldReceiverType("System")).toBeNull();
    expect(chainFieldReceiverType("this")).toBeNull();
  });

  it("fieldsForType / fieldTypeOf 查表", () => {
    expect(fieldsForType("System").sort()).toEqual(["err", "in", "out"]);
    expect(fieldTypeOf("System", "out")).toBe("PrintStream");
    expect(fieldTypeOf("Nope", "x")).toBeUndefined();
  });
});

describe("M520 System. 点号候选", () => {
  it("System.ou → 列 System 的 out 字段（类型 PrintStream）", () => {
    const doc = "public class A {\n  void f() {\n    System.ou";
    const res = computeJavaSuggest(doc, tail(doc));
    expect(res).not.toBeNull();
    expect(res!.items).toEqual(["out"]);
  });

  it("System.out.pri → 按 PrintStream 列方法（前缀 println/print/printf 在最前）", () => {
    const doc = "public class A {\n  void f() {\n    System.out.pri";
    const res = computeJavaSuggest(doc, tail(doc));
    expect(res).not.toBeNull();
    // 前缀档在前（println/print/printf），包含档（newPrintWriter）后置
    expect(res!.items.slice(0, 3)).toEqual(["println", "print", "printf"]);
  });

  it("System.（点号后空）→ 全成员：currentTimeMillis… + out/err/in 字段", () => {
    const doc = "public class A {\n  void f() {\n    System.";
    const res = computeJavaSuggest(doc, tail(doc));
    expect(res).not.toBeNull();
    const items = res!.items;
    expect(items).toContain("currentTimeMillis");
    expect(items).toContain("out");
    expect(items).toContain("err");
    expect(items).toContain("in");
  });

  it("System.out.（点号后空）→ PrintStream 全成员（println/flush/close…）", () => {
    const doc = "public class A {\n  void f() {\n    System.out.";
    const res = computeJavaSuggest(doc, tail(doc));
    expect(res).not.toBeNull();
    expect(res!.items).toContain("println");
    expect(res!.items).toContain("flush");
    expect(res!.items).toContain("close");
  });
});

describe("M520 R 表回归（点号链解析不破坏 R. / R.layout.）", () => {
  const rIndex: any = { layout: ["activity_main", "item_scan"], string: ["app_name"] };

  it("R. → table 模式列资源类型", () => {
    const doc = "public class A {\n  void f() {\n    R.";
    const res = computeJavaSuggest(doc, tail(doc), undefined, undefined, rIndex);
    expect(res!.items).toEqual(["layout", "string"]);
  });

  it("R.layout. → names 模式列该类型资源名", () => {
    const doc = "public class A {\n  void f() {\n    R.layout.";
    const res = computeJavaSuggest(doc, tail(doc), undefined, undefined, rIndex);
    expect(res!.items).toEqual(["activity_main", "item_scan"]);
  });

  it("R.string.ap → 前缀过滤资源名（names 模式）", () => {
    const doc = "public class A {\n  void f() {\n    R.string.ap";
    const res = computeJavaSuggest(doc, tail(doc), undefined, undefined, rIndex);
    expect(res!.items).toEqual(["app_name"]);
  });

  it("未知链 abc.def. → 不弹候选（不猜）", () => {
    const doc = "public class A {\n  void f() {\n    abc.def.";
    expect(computeJavaSuggest(doc, tail(doc))).toBeNull();
  });
});
