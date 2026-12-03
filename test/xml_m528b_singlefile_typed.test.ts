// test/xml_m528b_singlefile_typed.test.ts — M528b：编辑器单文件检查也走「按接收者类型」判定
import { describe, expect, it } from "vitest";
import { lintJava } from "@/lib/xml/java-lint";
import { buildLexicon, mergeLexicon, createEmptyLexicon } from "@/lib/xml/lexicon";
import { findMethodTyposTyped, primaryClassName } from "@/lib/xml/java-typed-methods";

/** 用 buildLexicon 造「项目类 + SDK 类」合并词库，模拟 XmlEditor lexRef.current */
function buildMergedLexicon() {
  const proj = buildLexicon([
    { rel: "java/p/Helper.java", lang: "java", text: "package p;\npublic class Helper { public void ping() {} }" },
  ]);
  const sdk = createEmptyLexicon();
  sdk.classes.set("TextView", { name: "TextView", fqn: "android.widget.TextView", pkg: "android.widget", parents: ["View"], interfaces: [], source: "sdk" });
  sdk.methods.set("TextView", [{ name: "setText", originClass: "TextView" }]);
  sdk.classes.set("View", { name: "View", fqn: "android.view.View", pkg: "android.view", parents: [], interfaces: [], source: "sdk" });
  sdk.methods.set("View", [{ name: "getContext", originClass: "View" }]);
  return mergeLexicon(proj, sdk, "sdk");
}

describe("M528b lintJava + methodResolver（单文件路径）", () => {
  it("有 resolver：真方法不报，类型真拼错报「T 里没有」", () => {
    const lex = buildMergedLexicon();
    const cache = new Map<string, Set<string>>();
    const resolver = (t: string) => {
      if (cache.has(t)) return cache.get(t)!;
      const set = lex.classes.has(t) ? (() => { const s = new Set<string>(); for (const m of lex.methods.get(t) ?? []) s.add(m.name); return s; })() : new Set<string>();
      cache.set(t, set);
      return set;
    };
    const code = [
      "class A {",
      "  void f(TextView tv) {",
      "    tv.setText(\"\");   // 真方法 → 不报",
      "    tv.setTxt(\"\");     // 拼错 → setText",
      "  }",
      "}",
    ].join("\n");
    const typos = findMethodTyposTyped(code, { resolveMethodsFor: resolver, currentType: primaryClassName(code) });
    const names = typos.map((t) => t.name);
    expect(names).toContain("setTxt");
    expect(names).not.toContain("setText");
  });

  it("primaryClassName 抽主类（java/kotlin）", () => {
    expect(primaryClassName("package p;\npublic class MainActivity extends Activity {}")).toBe("MainActivity");
    expect(primaryClassName("object Foo { val x = 1 }")).toBe("Foo");
    expect(primaryClassName("")).toBeUndefined();
  });
});
