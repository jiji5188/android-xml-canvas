import { describe, expect, it } from "vitest";
import { pkgDigitSegments } from "../lib/xml/project-info";

// M566：老设备（Android 4.x）包名段含数字检查
// 背景：i6200S / Android 4.1.2 实测 com.momo.ReturnSystem2 装不上（报"该数据包似乎已损坏"），
//       改成 com.momo.ReturnSystem 后一次成功。minSdk<21 且包名段含数字时提示改名。
describe("M566 pkgDigitSegments 老设备包名数字检查", () => {
  it("minSdk<21 且末段带数字 → 返回该段", () => {
    expect(pkgDigitSegments("com.momo.ReturnSystem2", 16)).toEqual(["ReturnSystem2"]);
  });

  it("多段含数字全部收集（含段中间的数字）", () => {
    expect(pkgDigitSegments("com.m2o.app3.v1", 16)).toEqual(["m2o", "app3", "v1"]);
  });

  it("纯字母包名 → 空数组", () => {
    expect(pkgDigitSegments("com.momo.ReturnSystem", 16)).toEqual([]);
  });

  it("minSdk >= 21 不提示（现代项目不误报）", () => {
    expect(pkgDigitSegments("com.momo.ReturnSystem2", 21)).toEqual([]);
    expect(pkgDigitSegments("com.momo.ReturnSystem2", 33)).toEqual([]);
  });

  it("minSdk 未知（null）不提示", () => {
    expect(pkgDigitSegments("com.momo.ReturnSystem2", null)).toEqual([]);
  });

  it("空包名 / 缺参安全", () => {
    expect(pkgDigitSegments("", 16)).toEqual([]);
    expect(pkgDigitSegments("   ", 16)).toEqual([]);
  });

  it("前后空白会 trim", () => {
    expect(pkgDigitSegments(" com.app2 ", 16)).toEqual(["app2"]);
  });
});
