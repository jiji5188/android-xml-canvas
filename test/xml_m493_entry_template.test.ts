// @vitest-environment jsdom
// M493：新建文件自动写入默认模板（xml 声明 / java·kt 包名+类骨架）
import { describe, it, expect, afterEach } from "vitest";
import { entryTemplate, packageOfRel } from "@/lib/xml/entry-template";
import { createEntry } from "@/lib/xml/file-ops";

afterEach(() => {
  delete (window as unknown as Record<string, unknown>).AxvNative;
});

describe("M493 entryTemplate", () => {
  it("xml → 只写声明行", () => {
    expect(entryTemplate("activity_main.xml", "app/src/main/res/layout")).toBe(
      '<?xml version="1.0" encoding="utf-8"?>\n',
    );
  });

  it("java → 包名从父目录 java 段推导 + 类骨架", () => {
    expect(entryTemplate("MainActivity.java", "app/src/main/java/com/example/app")).toBe(
      "package com.example.app;\n\npublic class MainActivity {\n\n}\n",
    );
  });

  it("java 在 java/ 根下也能推包名", () => {
    expect(entryTemplate("Foo.java", "java/com/demo")).toBe(
      "package com.demo;\n\npublic class Foo {\n\n}\n",
    );
  });

  it("java 不在 java/kotlin 目录下 → 不写包名行", () => {
    expect(entryTemplate("Foo.java", "app/src/main")).toBe("public class Foo {\n\n}\n");
  });

  it("kt → 包名不带分号", () => {
    expect(entryTemplate("Helper.kt", "app/src/main/kotlin/com/x/y")).toBe(
      "package com.x.y\n\nclass Helper {\n\n}\n",
    );
  });

  it("非法类名字符转下划线、数字开头加前缀", () => {
    expect(entryTemplate("my-file.java", "")).toBe("public class my_file {\n\n}\n");
    expect(entryTemplate("1abc.kt", "")).toBe("class _1abc {\n\n}\n");
  });

  it("其它扩展名 → null（保持空文件）", () => {
    expect(entryTemplate("notes.txt", "")).toBeNull();
    expect(entryTemplate("readme.md", "")).toBeNull();
    expect(entryTemplate("noext", "")).toBeNull();
  });

  it("packageOfRel：非标识符路径段被过滤", () => {
    expect(packageOfRel("app/build/java/com/x")).toBe("com.x");
    expect(packageOfRel("res/layout")).toBeNull();
  });
});

describe("M493 createEntry 带 content", () => {
  it("native：创建成功后把模板内容写进文件", async () => {
    const calls: Array<{ target: string; text: string }> = [];
    (window as unknown as Record<string, unknown>).AxvNative = {
      saveFile: () => "ok:/tmp/x",
      createEntry: () => JSON.stringify({ ok: true }),
      writeText: (target: string, b64: string) => {
        calls.push({ target, text: Buffer.from(b64, "base64").toString("utf8") });
        return "ok:" + target;
      },
    };
    const r = await createEntry(
      { backend: "native", root: "/s/proj" },
      { parentRel: "app/src/main/java/com/demo", name: "Foo.java", isDir: false, content: entryTemplate("Foo.java", "app/src/main/java/com/demo")! },
    );
    expect(r.ok).toBe(true);
    expect(calls).toHaveLength(1);
    expect(calls[0].target).toBe("/s/proj/app/src/main/java/com/demo/Foo.java");
    expect(calls[0].text).toContain("package com.demo;");
    expect(calls[0].text).toContain("public class Foo {");
  });

  it("native：目录不写内容", async () => {
    let wrote = false;
    (window as unknown as Record<string, unknown>).AxvNative = {
      saveFile: () => "ok:/tmp/x",
      createEntry: () => JSON.stringify({ ok: true }),
      writeText: () => {
        wrote = true;
        return "ok:";
      },
    };
    const r = await createEntry(
      { backend: "native", root: "/s/proj" },
      { parentRel: "", name: "libs", isDir: true, content: "should-not-write" },
    );
    expect(r.ok).toBe(true);
    expect(wrote).toBe(false);
  });

  it("native：writeText 失败不影响创建结果（退回空文件）", async () => {
    (window as unknown as Record<string, unknown>).AxvNative = {
      saveFile: () => "ok:/tmp/x",
      createEntry: () => JSON.stringify({ ok: true }),
      writeText: () => "err:disk",
    };
    const r = await createEntry(
      { backend: "native", root: "/s/proj" },
      { parentRel: "", name: "a.xml", isDir: false, content: '<?xml version="1.0" encoding="utf-8"?>\n' },
    );
    expect(r.ok).toBe(true);
  });
});
