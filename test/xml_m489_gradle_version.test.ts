import { describe, expect, it } from "vitest";
import { parseGradleVersion } from "@/lib/xml/project-info";

// M489：从 build.gradle 读 versionCode / versionName（设备端生成 BuildConfig 用）
describe("M489 parseGradleVersion", () => {
  it("标准 defaultConfig（数字裸写 + 引号 versionName）", () => {
    const g = `android {
  defaultConfig {
    versionCode 250
    versionName "2.50"
  }
}`;
    expect(parseGradleVersion(g)).toEqual({ versionCode: 250, versionName: "2.50" });
  });

  it("等号写法 + 无前缀引号省略的 versionName", () => {
    const g = `defaultConfig {
    versionCode = 12
    versionName 3.14
}`;
    const r = parseGradleVersion(g);
    expect(r.versionCode).toBe(12);
    expect(r.versionName).toBe("3.14");
  });

  it("读不到 → 两个 null（调用方兜底 1 / \"1.0\"）", () => {
    const g = `android { compileSdk 34 }`;
    expect(parseGradleVersion(g)).toEqual({ versionCode: null, versionName: null });
  });

  it("不误命中 my_versionCode / minSdkVersion 之类带前缀的 key", () => {
    const g = `my_versionCode 99\nminSdkVersion 24\ntargetSdkVersion 34\n`;
    expect(parseGradleVersion(g).versionCode).toBeNull();
  });

  it("versionNameSuffix 不误命中 versionName", () => {
    const g = `versionName "1.0"\nversionNameSuffix "-debug"\n`;
    expect(parseGradleVersion(g).versionName).toBe("1.0");
  });
});
