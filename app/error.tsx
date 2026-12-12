"use client";

// M570：路由段级异常兜底页（Next.js error.tsx）。
// 编辑器主页面在 /xml 路由；这里捕获该段内渲染异常，把错误信息直接画出来，
// 而不是让 Next 换成空白页。错误同时写 console.error → 原生 onConsoleMessage → 诊断日志。
import { useEffect } from "react";
import { t as tt } from "@/lib/i18n-src";

const PRE: React.CSSProperties = {
  margin: "0 0 10px",
  padding: 10,
  fontSize: 11,
  lineHeight: 1.5,
  background: "#fff",
  border: "1px solid #F2C6C2",
  borderRadius: 6,
  whiteSpace: "pre-wrap",
  wordBreak: "break-all",
  maxHeight: "40vh",
  overflow: "auto",
  userSelect: "text",
};

export default function RouteError({
  error,
  reset,
}: {
  error: Error & { digest?: string };
  reset: () => void;
}) {
  const msg = String((error && (error.message || error)) || "未知错误");
  const stack = String((error && error.stack) || "");

  useEffect(() => {
    try {
      console.error("AXVERR[route-error]: " + (stack || msg));
    } catch {
      /* ignore */
    }
  }, [msg, stack]);

  return (
    <div
      style={{
        padding: 16,
        fontFamily: "Roboto, system-ui, -apple-system, sans-serif",
        background: "#FFF8F7",
        color: "#B3261E",
        minHeight: "100vh",
      }}
    >
      <h2 style={{ fontSize: 16, margin: "0 0 8px" }}>{tt("编辑器出错了")}</h2>
      <p style={{ fontSize: 13, margin: "0 0 12px", color: "#5F2120" }}>
        {tt("请截图这一页发给开发者；也可以先点下面按钮重试。")}
      </p>
      <button
        type="button"
        style={{
          margin: "0 0 12px",
          padding: "8px 18px",
          fontSize: 13,
          borderRadius: 6,
          border: "1px solid #B3261E",
          background: "#B3261E",
          color: "#fff",
        }}
        onClick={() => {
          try {
            reset();
          } catch {
            /* ignore */
          }
        }}
      >
        {tt("重试")}
      </button>
      <pre style={PRE}>{tt("错误： ") + msg}</pre>
      {stack ? <pre style={PRE}>{stack}</pre> : null}
    </div>
  );
}
