// @vitest-environment node
// M508：一键调试脚手架生成器（内存虚拟源 AxvDebugEntry.java）
import { describe, expect, it } from "vitest";
import { genDebugScaffoldText, debugScaffoldEntryFqn } from "@/lib/xml/debug-entry";

describe("M508 调试脚手架生成器", () => {
  it("静态方法：不 new、裸调用、开始/结束标记", () => {
    const r = genDebugScaffoldText({ pkg: "com.x", cls: "Calc", method: "add", args: ["1", "2"] });
    expect(r.path).toBe("__axv_debug__/AxvDebugEntry.java");
    expect(r.code).toContain("package com.x;");
    expect(r.code).toContain("public final class AxvDebugEntry");
    expect(r.code).toContain("public static void main(String[] a)");
    expect(r.code).toContain("Calc.add(1, 2);");
    expect(r.code).not.toContain("new Calc"); // 静态不 new
    expect(r.code).toContain("[scaffold] 开始调用");
    expect(r.code).toContain("[scaffold] 调用 Calc.add 结束");
  });

  it("实例方法：先 new 再调", () => {
    const r = genDebugScaffoldText({ pkg: "com.x", cls: "Calc", method: "add", instance: true });
    expect(r.code).toContain("Calc obj = new Calc();");
    expect(r.code).toContain("obj.add();");
  });

  it("captureReturn：返回值接进变量并打印", () => {
    const r = genDebugScaffoldText({ pkg: "p", cls: "C", method: "run", captureReturn: true });
    expect(r.code).toContain("Object r = C.run();");
    expect(r.code).toContain('"[scaffold] 返回值 r = " + r');
  });

  it("不 captureReturn 时不接变量（void 也能编译）", () => {
    const r = genDebugScaffoldText({ pkg: "p", cls: "C", method: "run" });
    expect(r.code).not.toContain("Object r =");
  });

  it("extraPrints 逐行注入", () => {
    const r = genDebugScaffoldText({ pkg: "p", cls: "C", method: "run", extraPrints: ["System.out.println(\"x\");"] });
    expect(r.code).toContain('System.out.println("x");');
  });

  it("入口全限定名", () => {
    expect(debugScaffoldEntryFqn("com.momo.ReturnSystem2")).toBe("com.momo.ReturnSystem2.AxvDebugEntry");
    expect(debugScaffoldEntryFqn("")).toBe("AxvDebugEntry");
  });

  it("生成的是合法 Java 结构（括号配平）", () => {
    const r = genDebugScaffoldText({ pkg: "p", cls: "C", method: "run", args: ["1", "2"], instance: true, captureReturn: true, extraPrints: ["System.out.println(1);"] });
    const open = (r.code.match(/{/g) || []).length;
    const close = (r.code.match(/}/g) || []).length;
    expect(open).toBe(close);
    // 以 ; 结尾的语句都能找到
    expect(r.code.trim().endsWith("}")).toBe(true);
  });
});
