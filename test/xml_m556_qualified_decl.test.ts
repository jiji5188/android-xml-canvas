// @vitest-environment node
// M556：全限定类型 + 多变量声明（android.widget.Button btnPrevPage, btnNextPage;）
// 以前 TYPE 只认「首字母大写类名」，带包名的类型整行漏收 → 误报「用了 btnNextPage 但本类没声明」。
import { test, expect } from "vitest";
import { extractJavaSymbols } from "@/lib/xml/java-symbols";
import { lintJava } from "@/lib/xml/java-lint";

const src = `package p;
import android.widget.Button;

class T {
    private android.widget.Button btnPrevPage, btnNextPage;
    private java.util.List<String> items;

    void initViews() {
        btnPrevPage = findViewById(1);
        btnNextPage = findViewById(2);
        if (btnNextPage != null) btnNextPage.setOnClickListener(v -> g());
        items.add("x");
    }
    void g() {}
    Object findViewById(int i) { return null; }
}`;

test("全限定类型多变量声明：两个名字都算已声明", () => {
  const sym = extractJavaSymbols(src);
  expect(sym.declared.has("btnPrevPage")).toBe(true);
  expect(sym.declared.has("btnNextPage")).toBe(true);
  expect(sym.declared.has("items")).toBe(true);
});

test("lintJava 不再报 btnNextPage 未声明", () => {
  const out = lintJava(src);
  const hit = out.filter((i) => i.msg.includes("btnNextPage"));
  expect(hit.map((i) => `L${i.line}:${i.msg}`)).toEqual([]);
});

test("初始化器夹在中间的多变量声明", () => {
  const s2 = `package p;\nclass U { private android.widget.Button a = null, b; void f(){ b = null; } }`;
  const sym2 = extractJavaSymbols(s2);
  expect(sym2.declared.has("a")).toBe(true);
  expect(sym2.declared.has("b")).toBe(true);
});
