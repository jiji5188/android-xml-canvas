"use client";

// M570：客户端异常兜底页（Next.js global-error）。
// 之前没有任何 error boundary —— 页面一旦在 hydration / 懒加载阶段抛异常，
// Next 会换成极简空白页（body 只剩几个字），用户只看到「编辑器没有渲染出来」。
// 这里把错误信息直接画到页面上（可截图、可复制），并写 console.error 进原生日志。
import { useEffect } from "react";
import { t as tt } from "@/lib/i18n-src";

const BTN: React.CSSProperties = {
  margin: "0 0 12px",
  padding: "8px 18px",
  fontSize: 13,
  borderRadius: 6,
  border: "1px solid #B3261E",
  background: "#B3261E",
  color: "#fff",
};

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

export default function GlobalError({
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
      console.error("AXVERR[global-error]: " + (stack || msg));
    } catch {
      /* ignore */
    }
  }, [msg, stack]);

  return (
    <html lang="zh-CN">
      <body
        style={{
          margin: 0,
          padding: 16,
          fontFamily: "Roboto, system-ui, -apple-system, sans-serif",
          background: "#FFF8F7",
          color: "#B3261E",
        }}
      >
        <h2 style={{ fontSize: 16, margin: "0 0 8px" }}>{tt("应用出错了（编辑器未能加载）")}</h2>
        <p style={{ fontSize: 13, margin: "0 0 12px", color: "#5F2120" }}>
          {tt("请截图这一页发给开发者；也可以先点下面按钮重试。")}
        </p>
        <button
          type="button"
          style={BTN}
          onClick={() => {
            try {
              reset();
            } catch {
              /* ignore */
            }
            try {
              location.reload();
            } catch {
              /* ignore */
            }
          }}
        >
          {tt("重新加载")}
        </button>
        <pre style={PRE}>{tt("错误： ") + msg}</pre>
        {stack ? <pre style={PRE}>{stack}</pre> : null}
      </body>
    </html>
  );
}
