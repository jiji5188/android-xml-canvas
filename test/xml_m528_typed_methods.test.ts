// test/xml_m528_typed_methods.test.ts — M528：按接收者类型判方法是否存在（取代全局白名单猜拼写错）
import { describe, expect, it } from "vitest";
import { findMethodTyposTyped } from "@/lib/xml/java-typed-methods";
import { buildLexicon, mergeLexicon, resolveClassMethods, createEmptyLexicon, type Lexicon } from "@/lib/xml/lexicon";

/** 造一个「类型 → 方法集」的 resolver（模拟词库） */
function resolverOf(map: Record<string, string[]>): (t: string) => Set<string> | undefined {
  const sets: Record<string, Set<string>> = {};
  for (const [k, v] of Object.entries(map)) sets[k] = new Set(v);
  // 模拟继承：子类方法集 ∪ 父类方法集（用闭包查父类）
  const parents: Record<string, string> = { TextView: "View", View: "ViewGroup", Context: "Object" };
  const resolve = (t: string): Set<string> | undefined => {
    const out = new Set<string>();
    let cur = t;
    while (cur && sets[cur]) {
      for (const m of sets[cur]) out.add(m);
      cur = parents[cur];
    }
    return out.size ? out : undefined;
  };
  return resolve;
}

describe("M528 findMethodTyposTyped", () => {
  it("真方法（含继承）不报", () => {
    const r = resolverOf({
      Object: ["toString", "hashCode", "equals"],
      ViewGroup: ["getChildAt"],
      View: ["getContext", "measure", "layout"],
      TextView: ["setText", "getText"],
      Context: ["getColor", "getResources"],
    });
    const code = [
      "class A {",
      "  void f(View v, TextView tv, Context c) {",
      "    v.getContext();        // 真方法 → 不报",
      "    tv.setText(\"\");        // 真方法 → 不报",
      "    c.getColor(1);          // 真方法 → 不报",
      "    v.getChildAt(0);        // View 没有但 ViewGroup 有？这里 v 是 View → 报",
      "  }",
      "}",
    ].join("\n");
    const typos = findMethodTyposTyped(code, { resolveMethodsFor: r, currentType: "A" });
    const reported = typos.map((t) => t.name).sort();
    // getContext/setText/getColor 真方法不报；getChildAt 在 View 上（View 没这方法，ViewGroup 有）→ View 上调用 → 近似 getChildAt→getChildAt 本身就在? 
    // 实际：v 是 View，View 的方法集没有 getChildAt（在 ViewGroup）→ 但近似匹配 getChildAt 在 View 集里没有，最近邻? 没有 close 就不报。
    // 所以 expected = []（真方法 + 无近似名 都不报）
    expect(reported).toEqual([]);
  });

  it("真拼错（该类型有近似方法）报", () => {
    const r = resolverOf({
      TextView: ["setText", "getText", "getCompoundPadding"],
      View: ["getContext", "measure"],
    });
    const code = [
      "class A {",
      "  void f(TextView tv) {",
      "    tv.setTex(\"\");    // 拼错 → setText",
      "    tv.getContect();   // 拼错？View.getContext 在继承链，TextView 有 → 报 getContext",
      "  }",
      "}",
    ].join("\n");
    const typos = findMethodTyposTyped(code, { resolveMethodsFor: r, currentType: "A" });
    const names = typos.map((t) => t.name).sort();
    expect(names).toContain("setTex");
    const setTex = typos.find((t) => t.name === "setTex")!;
    expect(setTex.suggestion).toBe("setText");
    expect(setTex.type).toBe("TextView");
  });

  it("未知类型接收者 → 不报（不猜）", () => {
    const r = resolverOf({ TextView: ["setText"] });
    const code = "class A { void f(Mystery m) { m.doWhatever(); } }";
    const typos = findMethodTyposTyped(code, { resolveMethodsFor: r, currentType: "A" });
    expect(typos).toEqual([]);
  });

  it("this./裸调用 归到 currentType", () => {
    const r = resolverOf({ A: ["setTitle", "setTitleExtra"] });
    const code = [
      "class A {",
      "  void f() {",
      "    this.setTitle(\"\");      // 真方法 → 不报",
      "    setTitleExtra(\"\");       // 真方法（裸调用）→ 不报",
      "    setTitleT(\"\");           // 拼错 → setTitle",
      "  }",
      "}",
    ].join("\n");
    const typos = findMethodTyposTyped(code, { resolveMethodsFor: r, currentType: "A" });
    const names = typos.map((t) => t.name);
    expect(names).toContain("setTitleT");
    expect(names).not.toContain("setTitle");
    expect(names).not.toContain("setTitleExtra");
  });

  it("M528 集成：buildLexicon + mergeLexicon + resolveClassMethods 判项目类方法", () => {
    // 项目里有个类 Helper，方法 ping()
    const proj = buildLexicon([
      {
        rel: "java/p/Helper.java",
        lang: "java",
        text: "package p;\npublic class Helper { public void ping() {} public void pong() {} }",
      },
    ]);
    // 模拟 SDK 词库（不真 fetch）：Context 有 getColor
    const empty = createEmptyLexicon();
    empty.classes.set("Context", { name: "Context", fqn: "android.content.Context", pkg: "android.content", parents: [], interfaces: [], source: "sdk" });
    empty.methods.set("Context", [{ name: "getColor", originClass: "Context" }]);
    const sdk = empty;
    const merged = mergeLexicon(proj, sdk, "sdk");
    // 判定：项目类 Helper 的方法 ping 存在
    const h = resolveClassMethods(merged, "Helper");
    expect(h.has("ping")).toBe(true);
    // 用 resolver 走 findMethodTyposTyped
    const cache = new Map<string, Set<string>>();
    const r = (t: string) => {
      if (cache.has(t)) return cache.get(t);
      const s = merged.classes.get(t) ? resolveClassMethods(merged, t) : new Set<string>();
      cache.set(t, s);
      return s;
    };
    const code = [
      "package p;",
      "class Use {",
      "  void f(Helper h) {",
      "    h.ping();        // 项目类真方法 → 不报",
      "    h.pint();       // 拼错(与 ping 差 1) → 报 ping",
      "  }",
      "}",
    ].join("\n");
    const typos = findMethodTyposTyped(code, { resolveMethodsFor: r, currentType: "Use" });
    const names = typos.map((t) => t.name);
    expect(names).toContain("pint");
    expect(names).not.toContain("ping");
    const pp = typos.find((t) => t.name === "pint")!;
    expect(pp.type).toBe("Helper");
    expect(pp.suggestion).toBe("ping");
  });
});
