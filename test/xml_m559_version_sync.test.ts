// @vitest-environment node
// M559：build.gradle 与 AndroidManifest.xml 的 versionCode/versionName 双向同步
//   规则：versionCode 取两边较大值（版本只能升）；versionName 清单优先、其次 gradle、兜底 1.0
import { test, expect } from "vitest";
import {
  parseManifestVersion,
  setManifestVersion,
  syncVersionConfig,
  parseJavaLevel,
} from "@/lib/xml/project-info";

const GRADLE = `android {
    defaultConfig {
        applicationId "com.momo.ReturnSystem2"
        minSdkVersion 16
        targetSdkVersion 33
        versionCode 260
        versionName "2.61"
    }
}
`;

const MANIFEST = `<?xml version="1.0" encoding="utf-8"?>
<manifest xmlns:android="http://schemas.android.com/apk/res/android"
    package="com.momo.ReturnSystem2" android:versionCode="261" android:versionName="2.61">

    <!-- 查看网络连接 -->
    <uses-sdk android:minSdkVersion="16" android:targetSdkVersion="33" />
    <uses-permission android:name="android.permission.ACCESS_NETWORK_STATE"/>
</manifest>
`;

test("parseManifestVersion 只认 <manifest> 开标签上的版本", () => {
  const v = parseManifestVersion(MANIFEST);
  expect(v.versionCode).toBe(261);
  expect(v.versionName).toBe("2.61");

  // 子元素里的同名属性不能被当成清单版本
  const tricky = `<manifest xmlns:android="x" package="a">
  <meta-data android:versionCode="999" android:versionName="9.99" />
</manifest>`;
  expect(parseManifestVersion(tricky).versionCode).toBeNull();
  expect(parseManifestVersion(tricky).versionName).toBeNull();

  expect(parseManifestVersion("")).toEqual({ versionCode: null, versionName: null });
});

test("setManifestVersion 替换已有属性", () => {
  const out = setManifestVersion(MANIFEST, 300, "3.0");
  expect(out).toContain('android:versionCode="300"');
  expect(out).toContain('android:versionName="3.0"');
  expect(out).not.toContain('android:versionCode="261"');
  // 其他内容不被动
  expect(out).toContain('package="com.momo.ReturnSystem2"');
  expect(out).toContain('android:minSdkVersion="16"');
});

test("setManifestVersion 缺失属性时插进 <manifest> 开标签", () => {
  const plain = `<manifest xmlns:android="http://schemas.android.com/apk/res/android" package="com.a">\n  <application/>\n</manifest>`;
  const out = setManifestVersion(plain, 7, "0.7");
  expect(out).toMatch(/<manifest\b[^>]*android:versionCode="7"[^>]*>/);
  expect(out).toMatch(/<manifest\b[^>]*android:versionName="0\.7"[^>]*>/);
  expect(out).toContain("<application/>");
});

test("syncVersionConfig：260 vs 261 → 两边都统一成 261", () => {
  const r = syncVersionConfig(GRADLE, MANIFEST);
  expect(r.versionCode).toBe(261);
  expect(r.versionName).toBe("2.61");
  expect(r.changed).toBe(true);
  // build.gradle 被改
  expect(r.gradleText).toContain("versionCode 261");
  expect(r.gradleText).not.toContain("versionCode 260");
  // manifest 保持 261
  expect(r.manifestText).toContain('android:versionCode="261"');
  // 说明里指出不一致
  expect(r.notes.join("\n")).toMatch(/versionCode 不一致/);
});

test("syncVersionConfig：versionName 以清单为准（gradle 旧值被覆盖）", () => {
  const gradle = GRADLE.replace('versionName "2.61"', 'versionName "2.5"');
  const r = syncVersionConfig(gradle, MANIFEST);
  expect(r.versionName).toBe("2.61");
  expect(r.gradleText).toContain('versionName "2.61"');
});

test("syncVersionConfig：已是同步状态时 changed=false（幂等）", () => {
  const g = GRADLE.replace("versionCode 260", "versionCode 261");
  const r = syncVersionConfig(g, MANIFEST);
  expect(r.versionCode).toBe(261);
  expect(r.changed).toBe(false);
});

test("syncVersionConfig：只有 gradle 没有 manifest 时不动 gradle 之外的逻辑", () => {
  const r = syncVersionConfig(GRADLE, "");
  expect(r.versionCode).toBe(260);
  expect(r.versionName).toBe("2.61");
  expect(r.manifestText).toBe("");
  expect(r.gradleText).toContain("versionCode 260");
});

test("parseJavaLevel：1.8 → 8，11 → 11，17 钳到 11，无配置默认 11", () => {
  expect(parseJavaLevel("compileOptions {\n sourceCompatibility JavaVersion.VERSION_1_8\n}")).toBe(8);
  expect(parseJavaLevel("compileOptions {\n sourceCompatibility = JavaVersion.VERSION_11\n}")).toBe(11);
  expect(parseJavaLevel("compileOptions {\n targetCompatibility = JavaVersion.VERSION_17\n}")).toBe(11);
  expect(parseJavaLevel(GRADLE)).toBe(11);
  expect(parseJavaLevel("")).toBe(11);
});
