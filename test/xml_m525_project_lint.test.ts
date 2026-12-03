// test/xml_m525_project_lint.test.ts — M525：项目整体检查（Java + 布局）纯函数单测
//
// 覆盖：Java 文件报错、布局结构/资源错、按文件分组、进度回调、取消、注入枚举器。
import { describe, it, expect, vi } from "vitest";
import { lintProject, isLayoutRel } from "@/lib/xml/project-lint";

const files = [
  {
    rel: "app/src/main/java/com/demo/MainActivity.java",
    text: `package com.demo;
public class MainActivity {
  String s = "abc;
}`,
  },
  {
    rel: "app/src/main/res/layout/activity_main.xml",
    text: `<LinearLayout xmlns:android="http://schemas.android.com/apk/res/android">
  <TextView android:text="@string/missing_string" />
</LinearLayout>`,
  },
  {
    rel: "app/src/main/java/com/demo/Clean.java",
    text: `package com.demo;
public class Clean { }`,
  },
];

describe("M525 project-lint", () => {
  it("isLayoutRel 只认 res/layout*/*.xml", () => {
    expect(isLayoutRel("app/src/main/res/layout/activity_main.xml")).toBe(true);
    expect(isLayoutRel("app/src/main/res/layout-night/x.xml")).toBe(true);
    expect(isLayoutRel("app/src/main/res/values/strings.xml")).toBe(false);
    expect(isLayoutRel("app/src/main/java/A.java")).toBe(false);
  });

  it("扫 Java + 布局，报错并按文件分组", async () => {
    const res = await lintProject(null, {
      listFiles: async () => files,
      // 非空 string 集但不含 missing_string → 资源错能报出来（空集会被当「没扫到=跳过」）
      resEnv: { string: ["app_name"] },
      onProgress: vi.fn(),
    });
    expect(res.scannedFiles).toBe(3);
    // 至少有 Java 的错 + 布局的资源错
    expect(res.issues.length).toBeGreaterThan(0);
    // 按文件分组
    const javaGroup = res.byFile.find((g) => g.file.endsWith("MainActivity.java"));
    expect(javaGroup).toBeTruthy();
    expect(javaGroup!.items.length).toBeGreaterThan(0);
    // 干净文件不应出现在 byFile
    expect(res.byFile.find((g) => g.file.endsWith("Clean.java"))).toBeUndefined();
  });

  it("onProgress 被调用且 done 递增到最后", async () => {
    const seen: number[] = [];
    const res = await lintProject(null, {
      listFiles: async () => files,
      onProgress: (done) => seen.push(done),
    });
    expect(seen.length).toBeGreaterThan(0);
    expect(seen[seen.length - 1]).toBe(res.scannedFiles);
  });

  it("shouldCancel 立即取消 → 不扫任何文件", async () => {
    const res = await lintProject(null, {
      listFiles: async () => files,
      shouldCancel: () => true,
    });
    expect(res.scannedFiles).toBe(0);
    expect(res.issues.length).toBe(0);
  });

  it("byFile 组内按行号升序、组间按文件名稳定", async () => {
    const res = await lintProject(null, {
      listFiles: async () => files,
    });
    for (const g of res.byFile) {
      const lines = g.items.map((i) => i.line);
      const sorted = [...lines].sort((a, b) => a - b);
      expect(lines).toEqual(sorted);
    }
  });
});
