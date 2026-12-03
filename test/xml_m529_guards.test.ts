// M529：误报三连修复的回归
//  ①`super.xxx(` 一律不判（父类 override 调用拼错编不过，报了只会误伤）
//  ②名字在全局方法名集合（任何类真实出现过）→ 绝不报「没有这个方法」
//  ③@Override 与方法声明之间夹注释 / 同行写法 不再误报
import { describe, expect, it } from "vitest";
import { lintJava } from "@/lib/xml/java-lint";
import { findMethodTyposTyped } from "@/lib/xml/java-typed-methods";

// SDK 词库只有 public 方法 → View 的 onMeasure/onDraw（protected）不在集里，但 measure/draw 在
const VIEW_SET = new Set(["measure", "draw", "isAttachedToWindow", "setVisibility", "setEnabled", "invalidate"]);
const GLOBAL = new Set([
  "onMeasure", "onDraw", "onAttachedToWindow", "measure", "draw", "isAttachedToWindow",
  "finish", "onCreate", "onResume", "toString",
]);

const resolver = (t: string) => (t === "View" ? VIEW_SET : t === "FlashlightToggleView" ? new Set(["onMeasure", "onDraw"]) : undefined);
const hasAnywhere = (n: string) => GLOBAL.has(n);

describe("M529 super 调用不判", () => {
  it("super.onMeasure 即使父类集里没有也不报", () => {
    const src = `public class FlashlightToggleView extends View {
  @Override
  protected void onMeasure(int w, int h) {
    super.onMeasure(w, h);
  }
  @Override
  protected void onDraw(Canvas c) { super.onDraw(c); }
}`;
    const out = findMethodTyposTyped(src, {
      resolveMethodsFor: (t) => (t === "FlashlightToggleView" ? new Set(["onMeasure", "onDraw"]) : undefined),
      currentType: "FlashlightToggleView",
    });
    expect(out).toHaveLength(0);
  });
});

describe("M529 全局真方法名保险", () => {
  it("finish 在全局集里（哪怕类型方法集缺它）不报", () => {
    const issues = lintJava("public class MainActivity extends Activity {\n  void go() { finish(); }\n}", {
      methodResolver: (t) => (t === "MainActivity" ? new Set(["onCreate"]) : undefined),
      currentType: "MainActivity",
      methodExistsAnywhere: hasAnywhere,
    });
    expect(issues.filter((i) => i.code === "method")).toHaveLength(0);
  });

  it("真拼错仍报（setTxt 不在任何类里）", () => {
    const issues = lintJava("public class A extends Activity {\n  void go(TextView tv) { tv.setTxt(\"x\"); }\n}", {
      methodResolver: (t) => (t === "TextView" ? new Set(["setText", "getText"]) : undefined),
      methodExistsAnywhere: hasAnywhere,
    });
    const m = issues.filter((i) => i.code === "method");
    expect(m).toHaveLength(1);
    expect(m[0].msg).toContain("setTxt");
  });

  it("类型解析不出仍走 hasAnywhere 保险（onMeasure 裸调用不报）", () => {
    const issues = lintJava("class FlashlightToggleView extends View {\n  void go() { onMeasure(0, 0); }\n}", {
      methodResolver: (t) => (t === "FlashlightToggleView" ? new Set(["onDraw"]) : undefined),
      currentType: "FlashlightToggleView",
      methodExistsAnywhere: hasAnywhere,
    });
    expect(issues.filter((i) => i.code === "method")).toHaveLength(0);
  });
});

describe("M529 @Override 误报修复", () => {
  it("注解和方法之间夹注释不报", () => {
    const src = `class A {
  @Override
  // 点击事件处理
  public void onClick(View v) { }
}`;
    const issues = lintJava(src, {});
    expect(issues.filter((i) => i.code === "override")).toHaveLength(0);
  });

  it("@Override 与方法声明同行不报（方法体首行无括号也不报）", () => {
    const src = `class A {
  @Override public String toString() {
    return "x";
  }
}`;
    const issues = lintJava(src, {});
    expect(issues.filter((i) => i.code === "override")).toHaveLength(0);
  });

  it("块注释夹在中间也不报", () => {
    const src = `class A {
  @Override
  /* 兼容旧版本 */
  protected void onResume() { }
}`;
    const issues = lintJava(src, {});
    expect(issues.filter((i) => i.code === "override")).toHaveLength(0);
  });

  it("真的孤立 @Override 仍报", () => {
    const src = `class A {
  @Override
  int count = 3;
}`;
    const issues = lintJava(src, {});
    expect(issues.filter((i) => i.code === "override")).toHaveLength(1);
  });
});
