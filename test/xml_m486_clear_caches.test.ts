import { describe, it, expect } from "vitest";
import { clearAllProjectCaches } from "@/lib/xml/clear-caches";
import { clearShapeCache } from "@/lib/xml/shape";

// M486：跨项目统一清缓存入口存在且可调用（各模块缓存器已收敛到这里）
describe("M486 clearAllProjectCaches", () => {
  it("入口可调用不抛", () => {
    expect(() => clearAllProjectCaches()).not.toThrow();
    // 顺带确认 shape 缓存器也导出了（被 clearAllProjectCaches 内部调用）
    expect(typeof clearShapeCache).toBe("function");
  });
});
