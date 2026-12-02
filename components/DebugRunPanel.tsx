// components/DebugRunPanel.tsx — M405：编辑器下方「调试日志」面板
// 显示调试运行的 stdout / stderr / 返回值 / 异常，可清空、可点「再跑一次」。

import { memo, useState } from "react";
import type { DebugRunResult } from "@/lib/xml/debug-run";
import { t as tt } from "@/lib/i18n-src";

interface Props {
  result: DebugRunResult | null;
  busy: boolean;
  canDebug: boolean;
  entryClass?: string;
  entryMethod?: string;
  onRerun?: () => void;
  onClose?: () => void;
  /** M508：一键脚手架——生成内存 AxvDebugEntry 并运行（不落盘/不进打包） */
  onScaffoldRun?: (s: {
    cls: string;
    method: string;
    args?: string[];
    instance?: boolean;
    captureReturn?: boolean;
    extraPrints?: string[];
  }) => void;
  /** 当前打开文件推断出的默认目标类（预填脚手架表单） */
  scaffoldPrefillCls?: string;
}

function DebugRunPanelInner({ result, busy, canDebug, onRerun, onClose, onScaffoldRun, scaffoldPrefillCls }: Props) {
  const [tab, setTab] = useState<"out" | "ret" | "err">("out");
  // M508：脚手架表单状态
  const [scl, setScl] = useState<{ open: boolean; cls: string; method: string; args: string; instance: boolean; captureReturn: boolean; extra: string }>({
    open: false,
    cls: scaffoldPrefillCls || "",
    method: "",
    args: "",
    instance: true,
    captureReturn: false,
    extra: "",
  });
  const runScaffold = () => {
    if (!onScaffoldRun || !scl.cls.trim()) return;
    onScaffoldRun({
      cls: scl.cls.trim(),
      method: scl.method.trim() || "run",
      args: scl.args ? scl.args.split(",").map((s) => s.trim()).filter(Boolean) : undefined,
      instance: scl.instance,
      captureReturn: scl.captureReturn,
      extraPrints: scl.extra ? scl.extra.split("\n").map((s) => s.trim()).filter(Boolean) : undefined,
    });
    setScl((s) => ({ ...s, open: false }));
  };

  const lines = (s?: string) => (s ? s.replace(/\r\n/g, "\n") : "");

  const renderBlock = (text: string, color?: string) => (
    <pre
      style={{
        margin: 0,
        padding: 10,
        whiteSpace: "pre-wrap",
        wordBreak: "break-word",
        fontFamily: "ui-monospace, 'Cascadia Mono', Consolas, monospace",
        fontSize: 12.5,
        lineHeight: 1.5,
        color: color || "var(--ink)",
        minHeight: 60,
      }}
    >
      {text || <span style={{ opacity: 0.45 }}>{tt("（无输出）")}</span>}
    </pre>
  );

  return (
    <div
      style={{
        borderTop: "1px solid var(--line)",
        background: "var(--panel, #fff)",
        display: "flex",
        flexDirection: "column",
        maxHeight: 320,
      }}
    >
      <div
        style={{
          display: "flex",
          alignItems: "center",
          gap: 8,
          padding: "6px 10px",
          borderBottom: "1px solid var(--line)",
          fontSize: 12.5,
          fontWeight: 600,
        }}
      >
        <span style={{ color: "var(--accent, #2563eb)" }}>▶</span>
        <span>{tt("调试日志")}</span>
        {busy && <span style={{ opacity: 0.5, fontWeight: 400 }}>{tt("运行中…")}</span>}
        {result && !busy && (
          <span style={{ opacity: 0.6, fontWeight: 400 }}>
            {result.ok ? tt("成功") : tt("失败")} · {result.ms ?? 0}ms
          </span>
        )}
        <span style={{ flex: 1 }} />
        {canDebug && onScaffoldRun && (
          <button
            className="axv-btn axv-btn-ghost"
            style={{ fontSize: 11.5, padding: "2px 8px" }}
            onClick={() => setScl((s) => ({ ...s, open: !s.open, cls: s.cls || scaffoldPrefillCls || "" }))}
            disabled={busy}
          >
            {tt("一键脚手架")}
          </button>
        )}
        {canDebug && (
          <button
            className="axv-btn axv-btn-ghost"
            style={{ fontSize: 11.5, padding: "2px 8px" }}
            onClick={onRerun}
            disabled={busy}
          >
            {tt("再跑一次")}
          </button>
        )}
        <button
          className="axv-btn axv-btn-ghost"
          style={{ fontSize: 11.5, padding: "2px 8px" }}
          onClick={onClose}
        >
          ×
        </button>
      </div>

      {/* M508：一键脚手架表单（内存虚拟源，不落盘/不进打包） */}
      {scl.open && (
        <div
          style={{
            display: "flex",
            flexDirection: "column",
            gap: 6,
            padding: "8px 10px",
            borderBottom: "1px solid var(--line)",
            fontSize: 12,
          }}
        >
          <div style={{ opacity: 0.7, fontWeight: 600 }}>{tt("脚手架目标（内存生成，不写进你的项目文件）")}</div>
          <div style={{ display: "flex", gap: 6, flexWrap: "wrap" }}>
            <input
              className="axv-inp"
              style={{ flex: "1 1 120px", fontSize: 12, padding: "3px 6px" }}
              placeholder={tt("类名")}
              value={scl.cls}
              onChange={(e) => setScl((s) => ({ ...s, cls: e.target.value }))}
            />
            <input
              className="axv-inp"
              style={{ flex: "1 1 90px", fontSize: 12, padding: "3px 6px" }}
              placeholder={tt("方法名")}
              value={scl.method}
              onChange={(e) => setScl((s) => ({ ...s, method: e.target.value }))}
            />
            <input
              className="axv-inp"
              style={{ flex: "1 1 160px", fontSize: 12, padding: "3px 6px" }}
              placeholder={tt("实参，逗号分隔，如 1, \"abc\"")}
              value={scl.args}
              onChange={(e) => setScl((s) => ({ ...s, args: e.target.value }))}
            />
          </div>
          <div style={{ display: "flex", gap: 12, opacity: 0.85 }}>
            <label style={{ display: "inline-flex", gap: 4, alignItems: "center" }}>
              <input type="checkbox" checked={scl.instance} onChange={(e) => setScl((s) => ({ ...s, instance: e.target.checked }))} />
              {tt("先 new 对象（非静态方法）")}
            </label>
            <label style={{ display: "inline-flex", gap: 4, alignItems: "center" }}>
              <input type="checkbox" checked={scl.captureReturn} onChange={(e) => setScl((s) => ({ ...s, captureReturn: e.target.checked }))} />
              {tt("捕获返回值（void 方法别勾）")}
            </label>
          </div>
          <textarea
            className="axv-inp"
            rows={2}
            style={{ fontSize: 12, padding: "3px 6px", fontFamily: "ui-monospace, Consolas, monospace" }}
            placeholder={tt("额外打印行（可选），每行一条 System.out.println(…)")}
            value={scl.extra}
            onChange={(e) => setScl((s) => ({ ...s, extra: e.target.value }))}
          />
          <div style={{ display: "flex", gap: 6 }}>
            <button
              className="axv-btn axv-btn-primary"
              style={{ fontSize: 11.5, padding: "3px 10px" }}
              onClick={runScaffold}
              disabled={busy || !scl.cls.trim()}
            >
              {tt("生成并运行")}
            </button>
            <button
              className="axv-btn axv-btn-ghost"
              style={{ fontSize: 11.5, padding: "3px 10px" }}
              onClick={() => setScl((s) => ({ ...s, open: false }))}
            >
              {tt("取消")}
            </button>
          </div>
        </div>
      )}

      {/* tab：输出 / 返回值 / 报错 */}
      <div style={{ display: "flex", gap: 4, padding: "6px 10px 0" }}>
        {(
          [
            ["out", tt("输出")],
            ["ret", tt("返回值")],
            ["err", tt("报错")],
          ] as const
        ).map(([k, label]) => (
          <button
            key={k}
            className="axv-btn axv-btn-ghost"
            style={{
              fontSize: 11.5,
              padding: "2px 8px",
              border: "none",
              background: tab === k ? "var(--accent-soft, #e8f0fe)" : "transparent",
              color: tab === k ? "var(--accent, #2563eb)" : "var(--ink)",
            }}
            onClick={() => setTab(k)}
          >
            {label}
          </button>
        ))}
      </div>

      <div style={{ flex: 1, overflow: "auto" }}>
        {!result && !busy && <div style={{ padding: 12, opacity: 0.5, fontSize: 12.5 }}>{tt("点「运行」执行 main/debug，结果会显示在这里。")}</div>}
        {busy && <div style={{ padding: 12, opacity: 0.5, fontSize: 12.5 }}>{tt("正在设备端编译 + 动态加载执行…")}</div>}
        {result && !busy && tab === "out" && (
          <>
            {result.stdout !== undefined && renderBlock(lines(result.stdout))}
            {result.stderr && <div style={{ borderTop: "1px dashed var(--line)" }}>{renderBlock(lines(result.stderr), "#b91c1c")}</div>}
          </>
        )}
        {result && !busy && tab === "ret" && renderBlock(lines(result.returnValue) || (result.ok ? tt("void / null") : ""), result.ok ? "inherit" : "#b91c1c")}
        {result && !busy && tab === "err" && (
          <div>
            {result.exception ? renderBlock(result.exception, "#b91c1c") : <div style={{ padding: 10, opacity: 0.45 }}>{tt("没有异常")}</div>}
            {result.stackTrace && <div style={{ borderTop: "1px dashed var(--line)" }}>{renderBlock(lines(result.stackTrace), "#6b7280")}</div>}
          </div>
        )}
      </div>

      {/* 编译日志（折叠） */}
      {result?.log && (
        <details style={{ borderTop: "1px solid var(--line)", padding: "6px 10px", fontSize: 12, opacity: 0.75 }}>
          <summary style={{ cursor: "pointer", userSelect: "none" }}>{tt("编译日志")}</summary>
          {renderBlock(lines(result.log), "#6b7280")}
        </details>
      )}
    </div>
  );
}

export const DebugRunPanel = memo(DebugRunPanelInner);
