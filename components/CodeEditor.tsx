// components/CodeEditor.tsx - M38:CodeMirror 6 版代码编辑器(替换 textarea 蹭高亮层的老实现)
//
// 为什么要换:老实现每次按键都全量 highlightXml + innerHTML 替换 + React 全量重渲,
// 5000 行 XML 单次按键 20-40ms,手机上直接掉字。CM6 是视口虚拟化(只渲染可见行)+
// 增量解析,几万行也稳,还顺带送括号匹配、自动缩进、折叠、多光标、原生撤销栈。
//
// 对外接口与 XmlCodeEditor 保持一致(value / onChange / errors / focusLine / focusTick /
// onCursorLine / onFormat),外加 lang(xml | java)。外观仍然全部吃 CSS 变量
// (--axv-code-* / --axv-x-*),设置面板里调颜色不用改这里。

"use client";

import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { t as tt } from "@/lib/i18n-src";
import { diagRanges as calcDiagRanges, type DiagInfo } from "@/lib/xml/diag-deco";
import { symbolDoc } from "@/lib/xml/java-doc";
import { readClipboardNative, copyTextNative } from "@/lib/xml/native-save";
import { matchHexColorText, findHexColorInText } from "@/lib/xml/color-sel";
import { ColorPicker } from "./ColorPicker";
import { SEL_MENU_SELECTION_WAIT_MS, shouldHideMenuOnSelChange, isPosInSelection } from "@/lib/xml/code-sel-menu";
import { codeHint } from "@/lib/xml/diag-hints";
import { useOutsidePointerdown } from "./use-outside-pointerdown";
import { Compartment, EditorState, Prec, Range, RangeSet, SelectionRange, StateEffect, StateField } from "@codemirror/state";
import {
  Decoration,
  EditorView,
  ViewPlugin,
  drawSelection,
  dropCursor,
  highlightActiveLine,
  highlightActiveLineGutter,
  highlightSpecialChars,
  highlightWhitespace,
  highlightTrailingWhitespace,
  hoverTooltip,
  keymap,
  gutter,
  GutterMarker,
  lineNumbers,
  rectangularSelection,
  crosshairCursor,
  type DecorationSet,
  type ViewUpdate,
} from "@codemirror/view";

import {
  defaultKeymap,
  indentWithTab,
  insertNewlineAndIndent,
} from "@codemirror/commands";
import {
  HighlightStyle,
  bracketMatching,
  foldGutter,
  foldKeymap,
  indentOnInput,
  indentUnit,
  syntaxHighlighting,
} from "@codemirror/language";
import { highlightSelectionMatches } from "@codemirror/search";
import { closeBrackets, closeBracketsKeymap } from "@codemirror/autocomplete";
import { tags } from "@lezer/highlight";
import { autoCloseTags, xml } from "@codemirror/lang-xml";
import { java } from "@codemirror/lang-java";
import type { LintIssue } from "@/lib/xml/lint";
import type { EditorLang } from "@/lib/xml/editor-lang";
import { computeSuggest } from "@/lib/xml/keyword-suggest";
import { computeJavaSuggest, JAVA_SYMBOLS, importForType, buildImportInsertMany } from "@/lib/xml/java-vocab";
import { placeCtxMenu, estimateCtxMenuHeight } from "@/lib/xml/ctx-menu-position";
import { computeBlockGuides, pickRenderedGuides } from "@/lib/xml/block-guides";
import { zoomFromPinch, CODE_ZOOM_INIT } from "@/lib/xml/code-zoom";
import { buildJavaAcceptTemplate, LISTENER_SETTERS } from "@/lib/xml/java-templates";
import { loadRecency, recordUsage } from "@/lib/xml/lex-recency";
import { getLexStore, type Lexicon } from "@/lib/xml/lexicon";
import { KIND_LABEL, KIND_NAME, type SuggestKind } from "@/lib/xml/suggest-kind";
import { estimateSuggestSize, placeSuggest, type Placement } from "@/lib/xml/suggest-position";
import { tokenAt } from "@/lib/xml/ref-token";
import { SYMBOLS } from "./XmlCodeEditor";

export interface CodeEditorProps {
  value: string;
  onChange: (v: string) => void;
  errors?: LintIssue[];
  className?: string;
  focusLine?: number;
  focusTick?: number;
  onCursorLine?: (line: number) => void;
  onFormat?: () => void;
  /** M179:一键修复(把 errors 里带 fix 的替换掉) */
  onFixAll?: () => void;
  /** M202：修某一条（点问题卡片里的「应用此修复」） */
  onFixOne?: (iss: LintIssue) => void;
  /** M38:语法(默认 xml) */
  lang?: EditorLang;
  /** M40:缩进宽度(空格数,默认 4) */
  indent?: number;
  /** M45:资源名候选(@drawable/xxx 补全用),不传就只用文档里的 token */
  resNames?: string[];
  /** M465：R 表索引（R. / R.layout. 候选列出项目资源引用） */
  rIndex?: Record<string, string[]>;
  /** M101:Ctrl/Cmd + 点击资源引用时回调(raw 如 `@string/app_name` / `R.id.btn`) */
  onRefClick?: (raw: string) => void;
  /** M352：项目词库 ref（XmlEditor 建好塞进来；没有就走 getLexStore / 旧行为） */
  lexRef?: React.MutableRefObject<Lexicon | null>;
  /** M209:悬停提示——父层把光标下的 token（如 R.id.btn / @drawable/ic / 变量名）解析成提示文本，非 null 就弹 tooltip */
  hoverTip?: (raw: string) => string | null;
  /** M405:运行调试（Java 页）—— 设备端 ECJ+D8 编 dex 动态执行 main/debug，结果打到编辑器下方调试日志 */
  onDebugRun?: () => void;
  /** M438b：软键盘弹出（APK）—— 隐藏悬浮的错误说明面板（hover 提示 / 问题卡片 / 长按菜单 / 文档浮层），
   *  避免键盘把浮层顶到屏幕中间挡视线。父层（XmlEditor）用 useSoftKeyboard(nativeAvailable()) 检测。 */
  hideOnKeyboard?: boolean;
}

/** M76:在一份文本里找全部匹配(大小写不敏感,上限 500 条,空 query 返回空) */
export function findAllIn(doc: string, query: string): { from: number; to: number }[] {
  const q = query.trim().toLowerCase();
  if (!q) return [];
  const low = doc.toLowerCase();
  const out: { from: number; to: number }[] = [];
  let i = 0;
  while (out.length < 500) {
    const p = low.indexOf(q, i);
    if (p < 0) break;
    out.push({ from: p, to: p + q.length });
    i = p + Math.max(1, q.length);
  }
  return out;
}

/** M45:弹窗当前状态 */
interface SugState {
  items: string[];
  sel: number;
  kind: SuggestKind;
  /** M99:与 items 对应的分类(逐条不同) */
  kinds?: SuggestKind[];
  /** M352 M3:与 items 对应的第二行（方法签名/重载/归属类） */
  subs?: (string | undefined)[];
  /** M453:与 items 对应的主行参数（`name(参数)`；无签名信息为 undefined） */
  sigs?: (string | undefined)[];
  prefix: string;
  placement: Placement;
  width: number;
}

/* ===== 错误行装饰:行底色 + 左侧红条 + 悬停看原因 ===== */
const setErrLines = StateEffect.define<Map<number, string>>();

function buildErrDeco(doc: { lines: number; line(n: number): { from: number } }, m: Map<number, string>) {
  const ranges: ReturnType<Decoration["range"]>[] = [];
  for (const ln of m.keys()) {
    if (ln < 1 || ln > doc.lines) continue;
    ranges.push(
      Decoration.line({
        class: "cm-errline",
        attributes: { title: m.get(ln) || tt("结构问题") },
      }).range(doc.line(ln).from),
    );
  }
  return Decoration.set(ranges, true);
}

const errLineField = StateField.define<DecorationSet>({
  create: () => Decoration.none,
  update(deco, tr) {
    let next = deco.map(tr.changes);
    for (const e of tr.effects) {
      if (e.is(setErrLines)) next = buildErrDeco(tr.state.doc, e.value);
    }
    return next;
  },
  provide: (f) => EditorView.decorations.from(f),
});

/* ===== M442/M446/M448/M449/M450：代码块花括号的「纵向标记线」（begin > end）=====
 *  多行 {…} 块 → 在「块的起始行」放一个 line 装饰（.axv-bgl），
 *  CSS ::before 画一条 1px 竖线，高度 = 中间行数 × 行高（跳过 { 行和 } 行，M449），
 *  一条元素贯穿整块，不会在行边界断开（M448 旧版每行一段有亚像素缝隙 = 「断线」）。
 *  竖线横向位置 = 缩进列 × 字宽。
 *  M450（用户要求）：只要 2 种颜色，不随嵌套深度淡化：
 *    ① 普通色（所有块统一，--axv-code-bgl）；② 高亮色（光标所在的最内层块，
 *       --axv-code-bgl-active）—— 编辑哪个块就高亮哪个块，方便看清边界。
 *  Java 文件启用（XML 无花括号块语义，不会画线）；渲染条数按深度 + 总数截断，避免满屏。 */

/** 把跨行花括号块算成 CodeMirror 装饰：每个块只在「起始行」放一个 line 装饰
 *  （class axv-bgl，带 CSS 变量 --bgl-c 列号 / --bgl-t 顶部偏移行数 / --bgl-l 中间行数）
 *  ⚠️ line 装饰必须用单点 .range(L.from)（零长度），传 (from,to) 会抛
 *     "Line decoration ranges must be zero-length" → 每次输入事务失败 → 输不了文字（M442 踩过）
 *  M450：activeIndex = 光标所在最内层块在 picked 里的下标，该块加 axv-bgl-active
 *  class（CSS 高亮色）；其余块统一普通色（不随深度淡化） */
export function buildBlockGuidesDeco(doc: { lines: number; line(n: number): { from: number; to: number }; toString(): string }, activeIndex?: number | null): DecorationSet {
  const all = computeBlockGuides(doc.toString());
  const picked = pickRenderedGuides(all, 8, 60);
  if (picked.length === 0) return Decoration.none;
  const ranges: Range<Decoration>[] = [];
  for (let i = 0; i < picked.length; i++) {
    const g = picked[i];
    if (g.startLine > doc.lines) continue;
    // M449：跳过 { 行和 } 行 —— 只画中间那几行
    const n = Math.min(g.endLine, doc.lines) - g.startLine - 1;
    if (n < 1) continue;
    const L = doc.line(g.startLine);
    ranges.push(
      Decoration.line({
        class: i === activeIndex ? "axv-bgl axv-bgl-active" : "axv-bgl",
        attributes: {
          "style": `--bgl-c:${g.col};--bgl-t:1;--bgl-l:${n};`,
        },
      }).range(L.from),
    );
  }
  return Decoration.set(ranges, true);
}

/** M450：找光标行所在的最内层花括号块在 picked 里的下标（= 当前编辑的块 → 高亮）
 *  光标在块「中间行」范围内才算（跳过 { 行和 } 行本身，与 M449 一致） */
export function guideIndexAt(picked: { startLine: number; endLine: number }[], lineNo: number): number | null {
  for (let i = picked.length - 1; i >= 0; i--) {
    const g = picked[i];
    if (lineNo > g.startLine && lineNo < g.endLine) return i;
  }
  return null;
}

const blockGuidesField = StateField.define<DecorationSet>({
  create: () => Decoration.none,
  update(deco, tr) {
    // M450：光标高亮要跟随选区，所以 doc 变化或选区变化都要重算（高亮跟随光标所在块）。
    // 重算是 O(文档行数) 的轻量操作（computeBlockGuides + pickRenderedGuides），
    // 5000 行 <1ms；选区没变时 CM 会 diff 装饰集（相同则不重绘），可接受。
    const picked = pickRenderedGuides(computeBlockGuides(tr.state.doc.toString()), 8, 60);
    const headLine = tr.state.doc.lineAt(tr.state.selection.main.head).number;
    return buildBlockGuidesDeco(tr.state.doc, guideIndexAt(picked, headLine));
  },
  provide: (f) => EditorView.decorations.from(f),
});

/* ===== M202：AIDE 式精确错误引导 =====
 *  1. 波浪下划线（range mark）圈住出问题的这一段，不再整行飘红
 *  2. 行号槽红/黄点 + 悬停看原因
 *  3. 点一下跳到那一行，底部错误条加「上一条 / 下一条」导航
 *  4. 点错误区域弹问题卡片，带「应用此修复」按钮 */

const setDiags = StateEffect.define<Map<number, DiagInfo>>();

/** M202：把 diags 算成 CodeMirror 装饰（整行标色 / 精确波浪下划线） */
function buildDiagDeco(
  doc: { lines: number; line(n: number): { from: number; to: number } },
  m: Map<number, DiagInfo>,
) {
  const ranges: ReturnType<Decoration["range"]>[] = [];
  for (const r of calcDiagRanges(doc, m)) {
    if (r.from === r.to) continue; // 空范围不画
    if (r.full) {
      // 整行 → 行底色（老行为）
      ranges.push(
        Decoration.line({
          class: r.sev === "error" ? "cm-errline" : "cm-warnline",
          attributes: { title: r.msg },
        }).range(r.from),
      );
    } else {
      // 精确范围 → 波浪下划线
      ranges.push(
        Decoration.mark({
          class: r.sev === "error" ? "cm-diag-err" : "cm-diag-warn",
          attributes: { title: r.msg },
        }).range(r.from, r.to),
      );
    }
  }
  return Decoration.set(ranges, true);
}

const diagField = StateField.define<DecorationSet>({
  create: () => Decoration.none,
  update(deco, tr) {
    let next = deco.map(tr.changes);
    for (const e of tr.effects) {
      if (e.is(setDiags)) next = buildDiagDeco(tr.state.doc, e.value);
    }
    return next;
  },
  provide: (f) => EditorView.decorations.from(f),
});

/* ===== M209：可修复行的行号槽灯泡（视觉提示）=====
 *  在行号 gutter 左边多一列，凡是带 fix 的行都画一个小灯泡。
 *  点它仍走底部问题卡片的「应用此修复」，这里只做醒目提示。 */
class FixMarker extends GutterMarker {
  elementClass = "cm-fix-slot";
  constructor(public readonly fixable: boolean) {
    super();
  }
  toDOM() {
    const wrap = document.createElement("span");
    wrap.className = "cm-fix-slot";
    if (this.fixable) {
      const b = document.createElement("span");
      b.className = "cm-fix-bulb";
      b.textContent = "💡";
      b.title = tt("此行有可自动修复的问题");
      wrap.appendChild(b);
    }
    return wrap;
  }
  eq(other: FixMarker) {
    return other.fixable === this.fixable;
  }
}

/** M209：给行号 gutter 左边加一列「可修复」槽；哪行可修就画灯泡 */
const fixGutter = gutter({
  class: "cm-fix-gutter",
  markers: (view) => {
    const doc = view.state.doc;
    const ranges: Range<GutterMarker>[] = [];
    for (const [lineNo, iss] of fixIssuesByLineRef.current) {
      if (!iss.fix) continue;
      if (lineNo < 1 || lineNo > doc.lines) continue; // 行号越界（文档刚变）跳过
      ranges.push(new FixMarker(true).range(doc.line(lineNo).from));
    }
    if (!ranges.length) return RangeSet.empty;
    return RangeSet.of(ranges, true);
  },
});

/** M209：行号 → 该行的可修问题（供 fixGutter 的 markers 读） */
const fixIssuesByLineRef = { current: new Map<number, LintIssue>() };

/** M259：折叠箭头改用内联 SVG（Material Symbols 的 keyboard_arrow_down / right 形状）
 *  不依赖任何图标字体，WebView 离线也能画。 */
function foldChevronSvg(open: boolean) {
  const ns = "http://www.w3.org/2000/svg";
  const svg = document.createElementNS(ns, "svg");
  svg.setAttribute("viewBox", "0 0 24 24");
  svg.setAttribute("width", "16");
  svg.setAttribute("height", "16");
  svg.setAttribute("fill", "currentColor");
  svg.setAttribute("aria-hidden", "true");
  const path = document.createElementNS(ns, "path");
  path.setAttribute(
    "d",
    open
      ? "M12.53 16.28a0.75 0.75 0 0 1-1.06 0l-7.5-7.5a0.75 0.75 0 0 1 1.06-1.06L12 14.69l6.97-6.97a0.75 0.75 0 1 1 1.06 1.06l-7.5 7.5Z"
      : "M16.28 11.47a0.75 0.75 0 0 1 0 1.06l-7.5 7.5a0.75 0.75 0 0 1-1.06-1.06L14.69 12 7.72 5.03a0.75 0.75 0 0 1 1.06-1.06l7.5 7.5Z",
  );
  svg.appendChild(path);
  return svg;
}

/** M259：用 foldGutter 的 markerDOM 钩子换成 SVG 图标 */
const svgFoldGutter = foldGutter({
  markerDOM: (open) => {
    const span = document.createElement("span");
    span.className = "cm-axv-fold-marker";
    span.title = open ? tt("折叠此行") : tt("展开此行");
    span.appendChild(foldChevronSvg(open));
    return span;
  },
});

/* ===== 主题:全吃 CSS 变量,设置面板改色即时生效 ===== */
const cmTheme = EditorView.theme({
  "&": {
    height: "100%",
    fontSize: "var(--axv-code-font-size, 13px)",
    backgroundColor: "var(--axv-code-bg, var(--axv-surface))",
    color: "var(--axv-code-fg, var(--axv-on-surface))",
    // M442：纵向标记线尺寸基准（字宽/行高）—— widget 用 calc(列×chw)、高=行×lh
    "--axv-code-chw": "calc(var(--axv-code-font-size, 13px) * 0.6)",
    "--axv-code-lh": "calc(var(--axv-code-font-size, 13px) * 1.6154)",
  },
  ".cm-scroller": {
    fontFamily: '"Cascadia Code", "JetBrains Mono", Consolas, monospace',
    lineHeight: "calc(var(--axv-code-font-size, 13px) * 1.6154)",
    overflow: "auto",
    fontVariantLigatures: "none",
    fontFeatureSettings: '"liga" 0, "calt" 0',
  },
  ".cm-content": {
    padding: "12px 0",
    caretColor: "var(--axv-code-cursor, #24292F)",
  },
  ".cm-line": { paddingLeft: "14px", paddingRight: "14px" },
  ".cm-gutters": {
    backgroundColor: "var(--axv-code-bg, var(--axv-surface-head))",
    color: "var(--axv-on-surface-variant)",
    border: "none",
    borderRight: "1px solid rgba(0, 0, 0, 0.06)",
    fontSize: "calc(var(--axv-code-font-size, 13px) - 1px)",
  },
  ".cm-lineNumbers .cm-gutterElement": {
    padding: "0 8px 0 10px",
    minWidth: "30px",
    textAlign: "right",
  },
  // M259：折叠 gutter 的展开/收起箭头图标（CM 给可折叠行加 data-folded 属性）
  ".cm-foldGutter .cm-gutterElement": {
    cursor: "pointer",
    display: "inline-flex",
    alignItems: "center",
    justifyContent: "center",
    minWidth: "20px",
    padding: "0 2px",
  },
  ".cm-foldGutter .cm-axv-fold-marker": {
    display: "inline-flex",
    alignItems: "center",
    justifyContent: "center",
    color: "var(--axv-on-surface-variant, rgba(0, 0, 0, 0.45))",
    transition: "color 0.15s ease",
  },
  ".cm-foldGutter .cm-gutterElement:hover .cm-axv-fold-marker": {
    color: "var(--axv-on-surface, rgba(0, 0, 0, 0.78))",
  },
  ".cm-fix-gutter .cm-gutterElement": {
    cursor: "default",
    display: "inline-flex",
    alignItems: "center",
    justifyContent: "center",
    minWidth: "18px",
  },
  ".cm-activeLine": {
    // M50:背景改由 cmCurLineBg(独立负层)画。
    // 这里必须留透明:内容层背景会盖住选区层(z-index:-2),
    // 用户看到的就是「选了文字但看不见选中颜色」。
    backgroundColor: "transparent",
  },
  ".cm-activeLineGutter": {
    backgroundColor: "var(--axv-code-cur-bg, rgba(11, 95, 165, 0.08))",
    color: "var(--axv-on-surface)",
  },
  // M41:选区颜色。注意 CodeMirror 自带主题里有更高优先级的规则:
  //   .cm-focused > .cm-scroller > .cm-selectionLayer .cm-selectionBackground { background: #D7D4F0 }
  // 所以光写 &.cm-focused .cm-selectionBackground 会被它压住(用户看到的淡紫就是它)。
  // 这里用相同/更高优先级的选择器覆盖,并用 background 简写(对方也是简写)。
  ".cm-selectionLayer .cm-selectionBackground": {
    background: "var(--axv-code-sel-bg, rgba(4, 64, 159, 0.18))",
  },
  "&.cm-focused > .cm-scroller > .cm-selectionLayer .cm-selectionBackground": {
    background: "var(--axv-code-sel-bg, rgba(4, 64, 159, 0.18))",
  },
  "::selection": {
    backgroundColor: "transparent !important",
  },
  "&.cm-focused ::selection": {
    backgroundColor: "transparent !important",
  },
  ".cm-cursor, .cm-dropCursor": {
    borderLeftColor: "var(--axv-code-cursor, #24292F)",
    borderLeftWidth: "1.6px",
  },
  ".cm-errline": {
    backgroundColor: "rgba(220, 38, 38, 0.07)",
    boxShadow: "inset 3px 0 0 rgba(220, 38, 38, 0.55)",
  },
  // M202：精确范围的波浪下划线（AIDE 风格）
  ".cm-diag-err": {
    textDecoration: "underline wavy rgba(220, 38, 38, 0.9)",
    textDecorationSkipInk: "none",
    textUnderlineOffset: "3px",
    cursor: "pointer",
  },
  ".cm-diag-warn": {
    textDecoration: "underline wavy rgba(217, 119, 6, 0.9)",
    textDecorationSkipInk: "none",
    textUnderlineOffset: "3px",
    cursor: "pointer",
  },
  ".cm-warnline": {
    backgroundColor: "rgba(217, 119, 6, 0.07)",
    boxShadow: "inset 3px 0 0 rgba(217, 119, 6, 0.55)",
  },
  ".cm-matchingBracket, &.cm-focused .cm-matchingBracket": {
    backgroundColor: "var(--axv-code-sel-bg, rgba(4, 64, 159, 0.18))",
    outline: "1px solid var(--axv-primary)",
  },
  "&.cm-focused": { outline: "none" },
  // M442/M446/M449/M450：代码块纵向标记线（花括号块内的缩进参考线）
  // M446：旧写法 box-shadow inset 会把整块填色（宽色带）→ 改 ::before + width:1px。
  // M448：装饰从「块内每行一段」改成「每块一段、在起始行画高度=中间行数×行高的一条线」。
  // M449：跳过 { 行和 } 行（top 偏移 1 行、高度 = 中间行数），不压到 { } 的文字。
  // M450：只要 2 种颜色（用户要求，不随嵌套深度淡化）：
  //       ① 普通色 --axv-code-bgl（所有块统一，默认蓝 alpha 0.55）
  //       ② 高亮色 --axv-code-bgl-active（光标所在最内层块 .axv-bgl-active，默认绿 alpha 0.9）
  ".axv-bgl": {
    position: "relative",
    "&::before": {
      content: '""',
      position: "absolute",
      top: "calc(var(--bgl-t, 1) * var(--axv-code-lh, 21px))",
      height: "calc(var(--bgl-l, 1) * var(--axv-code-lh, 21px))",
      width: "1px",
      left: "calc(14px + var(--bgl-c, 0) * var(--axv-code-chw, 0.6em))",
      background: "var(--axv-code-bgl, rgb(11 95 165 / 0.55))",
      pointerEvents: "none",
      zIndex: "1",
    },
  },
  ".axv-bgl.axv-bgl-active": {
    "&::before": {
      background: "var(--axv-code-bgl-active, rgb(16 185 129 / 0.9))",
    },
  },
});

const cmHl = HighlightStyle.define([
  { tag: tags.tagName, color: "var(--axv-x-tag, var(--axv-primary))" },
  { tag: tags.attributeName, color: "var(--axv-x-attr, #953800)" },
  { tag: [tags.string, tags.special(tags.string)], color: "var(--axv-x-str, var(--axv-ok))" },
  {
    tag: [tags.comment, tags.lineComment, tags.blockComment, tags.docComment],
    color: "var(--axv-x-comm, var(--axv-on-surface-variant))",
    fontStyle: "italic",
  },
  { tag: [tags.processingInstruction, tags.meta], color: "var(--axv-x-decl, #8250DF)" },
  // Java
  { tag: tags.keyword, color: "var(--axv-x-decl, #8250DF)" },
  { tag: [tags.typeName, tags.className, tags.namespace], color: "var(--axv-x-tag, #0B5FA5)" },
  { tag: [tags.number, tags.bool, tags.null], color: "var(--axv-x-str, #1A7F37)" },
  { tag: tags.function(tags.variableName), color: "var(--axv-x-attr, #953800)" },
  { tag: [tags.definition(tags.variableName), tags.propertyName], color: "var(--axv-code-fg, inherit)" },
  { tag: tags.operator, color: "var(--axv-code-fg, inherit)" },
  { tag: tags.annotation, color: "var(--axv-x-comm, #6E7781)" },
]);

const fontTheme = EditorView.theme({ "&": { fontSize: "var(--axv-code-font-size, 13px)" } });

/* ===== M50:当前行背景独立成层 =====
 * 用户要的三层叠放(自下而上):当前行背景 > 选区背景 > 正文文字。
 * CM6 的选区层是 z-index:-2,而 .cm-activeLine 的 background 属于**内容层**,
 * 内容层永远压在负值层之上 → 行背景必定盖住选区。
 * 解法:行背景不再用行元素的 background,改成 scroller 里的一个绝对定位 div
 * (z-index:-4),文字留在内容层 → 三层自然成立,不需要牺牲文字可读性。
 */
const cmCurLineBg = ViewPlugin.fromClass(
  class {
    dom: HTMLElement;
    view: EditorView;
    key = {};
    constructor(view: EditorView) {
      this.view = view;
      this.dom = document.createElement("div");
      this.dom.className = "cm-curline-hl";
      this.dom.setAttribute("aria-hidden", "true");
      view.scrollDOM.insertBefore(this.dom, view.scrollDOM.firstChild);
      this.sync();
    }
    update(u: ViewUpdate) {
      if (u.selectionSet || u.docChanged || u.viewportChanged || u.geometryChanged) this.sync();
    }
    /** 用 requestMeasure:行块坐标是异步测量的,直接读会拿到旧值(滚动/换行时跳位) */
    sync() {
      this.view.requestMeasure({
        key: this.key,
        read: (v) => {
          const b = v.lineBlockAt(v.state.selection.main.head);
          // 行块坐标是相对内容盒的,但 .cm-content 自己有 padding-top(本项目 12px),
          // 我们的层挂在 scroller 上 → 必须补上这段,否则整块背景会往上偏一行。
          const padTop = parseFloat(getComputedStyle(v.contentDOM).paddingTop) || 0;
          // M90:宽度按「最长行」填(contentDOM 实际宽度 = 最长行),
          // 而不是按可视区宽度(scroller clientWidth)--长行滚动时高亮不能中途断掉。
          // 同时至少铺满可视区(max),否则短文件时右边会缺一截。
          const contentEl = v.contentDOM;
          const contentW = contentEl.offsetLeft + contentEl.offsetWidth;
          const viewW = v.scrollDOM.clientWidth;
          return { top: b.top + padTop, height: b.height, width: Math.max(viewW, contentW) };
        },
        write: (m) => {
          this.dom.style.transform = `translateY(${m.top}px)`;
          this.dom.style.height = `${m.height}px`;
          this.dom.style.width = `${m.width}px`;
        },
      });
    }
    destroy() {
      this.dom.remove();
    }
  },
);

function langExt(l: EditorLang) {
  return l === "java" ? java() : xml();
}

export function CodeEditor({
  value,
  onChange,
  errors,
  className,
  focusLine,
  focusTick,
  onCursorLine,
  onFormat,
  onFixAll,
  onFixOne,
  lang = "xml",
  indent = 4,
  resNames,
  rIndex,
  onRefClick,
  lexRef,
  hoverTip,
  onDebugRun,
  hideOnKeyboard,
}: CodeEditorProps) {
  const hostRef = useRef<HTMLDivElement | null>(null);
  const bodyRef = useRef<HTMLDivElement | null>(null);
  const viewRef = useRef<EditorView | null>(null);
  const langComp = useRef(new Compartment());
  /** M96:候选列表按语言分流(xml 走标签/属性,java 走关键字/类/方法) */
  const langRef = useRef(lang);
  langRef.current = lang;
  /** M40:缩进宽度(indentUnit + tabSize)单独一个 compartment,改设置即时生效 */
  const indentComp = useRef(new Compartment());
  // M209：显示空白字符开关
  const wsComp = useRef(new Compartment());
  const [showWs, setShowWs] = useState(false);
  /** 回调放进 ref:view 只建一次,避免每次 render 重建 */
  const onChangeRef = useRef(onChange);
  const onCursorLineRef = useRef(onCursorLine);
  const onRefClickRef = useRef(onRefClick);
  const hoverTipRef = useRef(hoverTip);
  /** M438b：软键盘弹起中（hideOnKeyboard）—— hover tooltip 回调读它，避免重建 CM extensions */
  const hideOnKeyboardRef = useRef(!!hideOnKeyboard);
  hideOnKeyboardRef.current = !!hideOnKeyboard;
  onChangeRef.current = onChange;
  /** M202：ref 包装，供 view 创建 effect 使用 */
  const diagClickRef = useRef<((e: MouseEvent) => void) | null>(null);
  onCursorLineRef.current = onCursorLine;
  onRefClickRef.current = onRefClick;
  hoverTipRef.current = hoverTip;
  /** M57:最后一次由编辑器自身发出的文本--父层防抖回灌同一个值时据此跳过,避免"冲掉刚输入的字" */
  const lastEmittedRef = useRef<string | null>(null);

  const [findOpen, setFindOpen] = useState(false);
  const [query, setQuery] = useState("");
  const [hitIdx, setHitIdx] = useState(0);
  // M209：替换（展开第二行输入 + 替换/全部替换）
  const [replaceOpen, setReplaceOpen] = useState(false);
  const [replaceText, setReplaceText] = useState("");
  const findRef = useRef<HTMLInputElement | null>(null);

  /* ===== M45:输入关键词检索弹窗 ===== */
  const [sug, setSug] = useState<SugState | null>(null);
  const sugRef = useRef<SugState | null>(null);
  const setSugBoth = useCallback((v: SugState | null) => {
    sugRef.current = v;
    setSug(v);
  }, []);
  /** 刚接受过一次(此时不要再弹,否则回车确认后立刻又弹出来) */
  const lastAcceptRef = useRef(0);
  const sugTimer = useRef<number | null>(null);
  /**
   * M98:候选弹窗的「按下→抬起」追踪。
   * 以前 pointerdown 直接确认,结果:
   *   1 手机上想滑列表,一按就把第一个词填进去了;
   *   2 pointerdown 里 preventDefault 把 touch 滚动也一起拦了,列表根本滑不动。
   * 现在:按下只记位置,抬起时「同一项 + 没怎么动 + 没滚动过」才算点击。
   */
  const pressRef = useRef<{ i: number; x: number; y: number; top: number } | null>(null);
  const resNamesRef = useRef<string[] | undefined>(resNames);
  resNamesRef.current = resNames;
  // M465：R 表索引 ref（R. / R.layout. 候选）
  const rIndexRef = useRef<Record<string, string[]> | undefined>(rIndex);
  rIndexRef.current = rIndex;

  const errLines = useMemo(() => {
    const m = new Map<number, string>();
    for (const e of errors || []) {
      if (e.level !== "error") continue;
      if (!m.has(e.line)) m.set(e.line, e.message);
    }
    return m;
  }, [errors]);

  /* M202：把 errors 转成 Map<line, DiagInfo>（保留 col/len/sev/fix，供精确下划线 + 行号槽 + 问题卡片） */
  const diagMap = useMemo(() => {
    const m = new Map<number, DiagInfo>();
    for (const e of errors || []) {
      const d: DiagInfo = {
        line: e.line,
        sev: e.level,
        msg: e.message,
      };
      if (e.col !== undefined) d.col = e.col;
      if (e.len !== undefined) d.len = e.len;
      if (e.fix) d.fix = e.fix;
      if (e.code) d.code = e.code;
      // 同一行多条：error 优先，其次取第一条
      const prev = m.get(e.line);
      if (!prev || (prev.sev === "warn" && e.level === "error")) {
        m.set(e.line, d);
      }
    }
    return m;
  }, [errors]);

  /* M209：把「哪行可修」喂给行号槽灯泡（fixGutter 的 markers 读它） */
  useEffect(() => {
    const m = new Map<number, LintIssue>();
    for (const e of errors || []) {
      if (e.fix && !m.has(e.line)) m.set(e.line, e);
    }
    fixIssuesByLineRef.current = m;
  }, [errors]);

  const insertSnippet = useCallback((insert: string, back = 0) => {
    const v = viewRef.current;
    if (!v) return;
    const sel = v.state.selection.main;
    const pos = sel.from + insert.length - back;
    const docStr = v.state.doc.toString();
    // M273：Java 片段里用到已知类型（View/Toast/Intent/Handler…）且文件没 import → 顺手补上
    const changes: { from: number; to?: number; insert: string }[] = [];
    let anchor = pos;
    if (langRef.current === "java") {
      const names = new Set<string>();
      for (const m of insert.matchAll(/\b([A-Z][A-Za-z0-9_$]*)\b/g)) names.add(m[1]);
      const fqns: string[] = [];
      for (const n of names) {
        const fqn = importForType(n);
        if (fqn) fqns.push(fqn);
      }
      const imp = buildImportInsertMany(docStr, fqns);
      if (imp && imp.pos <= sel.from) {
        changes.push({ from: imp.pos, insert: imp.text });
        anchor += imp.text.length;
      }
    }
    changes.push({ from: sel.from, to: sel.to, insert });
    // M76:一次 dispatch 完成(两次会变成两步撤销)
    v.dispatch({
      changes,
      selection: { anchor },
      userEvent: "input",
    });
    v.focus();
  }, []);

  /** M76:输入法是否在组合中(此时按键/候选一律让路) */
  const composing = useCallback(() => !!viewRef.current?.composing, []);

  /* ===== M404:长按弹出菜单（复制 / 粘贴 / 剪切 / 全选 / 查找 / 文档）=====
   * 复制/粘贴/剪切/全选/查找/文档。M470 起改为「选完文本松手才弹」（见 lib/xml/code-sel-menu.ts），
   * 右键（桌面）直接弹；无选区不弹。
   * 位置限制在 .axv-code-body 里（相对定位）。 */
  const [ctxMenu, setCtxMenu] = useState<{
    x: number;
    y: number;
    items: { key: string; icon: string; label: string; run: () => void }[];
  } | null>(null);
  /** M404:文档浮层（选中类/方法的 Javadoc/KDoc + 签名，或资源引用说明），非 null 时渲染 */
  const [ctxDocShow, setCtxDocShow] = useState<{ title: string; body: string } | null>(null);
  /** M512：颜色选择器（选中文本是 hex 颜色时，长按菜单里出现；确认后原位替换选区） */
  const [colorPickerSel, setColorPickerSel] = useState<{ value: string; from: number; to: number } | null>(null);
  /** M535：程序自己改选区（全选/粘贴）时抑制一次 selectionchange（不弹菜单） */
  const selMenuSuppressed = useRef(false);
  /** M535：触摸设备才有「点选区弹菜单」与「长按等原生选区」（按能力判断，不猜手势类型）
   *  M547：APK WebView 里 matchMedia 可能报 pointer:fine（长按就出通用菜单了），
   *  加上 maxTouchPoints 判断，触摸设备必识别 */
  const coarsePointer =
    (typeof window !== "undefined" && !!window.matchMedia?.("(pointer: coarse)")?.matches) ||
    (typeof navigator !== "undefined" && (navigator.maxTouchPoints ?? 0) > 0);
  /** M535：点选区弹菜单（domEventHandlers 只建一次，走 ref 拿最新实现） */
  const openSelMenuRef = useRef<((p: { x: number; y: number }) => void) | null>(null);
  /** M548：通用菜单（无选中：粘贴/全选/查找）入口 ref——光标手柄点击用 */
  const openMenuRef = useRef<((p: { x: number; y: number }) => void) | null>(null);
  /** M471：粘贴失败提示（拿不到剪贴板内容时，不静默） */
  const [pasteNote, setPasteNote] = useState<string | null>(null);
  const pasteNoteTimer = useRef<number | null>(null);
  const showPasteNote = useCallback((msg: string) => {
    setPasteNote(msg);
    if (pasteNoteTimer.current !== null) window.clearTimeout(pasteNoteTimer.current);
    pasteNoteTimer.current = window.setTimeout(() => {
      setPasteNote(null);
      pasteNoteTimer.current = null;
    }, 2400);
  }, []);
  useEffect(() => () => {
    if (pasteNoteTimer.current !== null) window.clearTimeout(pasteNoteTimer.current);
  }, []);
  /** M437：菜单面板 DOM，用于判断点击是否在面板外（点外面要关掉菜单） */
  const ctxMenuRef = useRef<HTMLDivElement | null>(null);
  /** M538：菜单刚弹出的时间——长按后 selectionchange 会再发几次，不能立刻把自己关掉（闪一下问题） */
  const ctxMenuOpenedAt = useRef(0);
  /** M538：菜单弹出时拍的选区快照（安卓长按后 WebView 可能把原生选区清掉，复制/剪切靠它保底） */
  const ctxSelTextRef = useRef("");
  /** M540/M545：选区记录（用户定义的行为：长按有选中→记录起止；拖手柄→实时更新；点选区外→清除）
   *  text 也一并记录，菜单动作（复制/剪切）在 WebView 把原生选区重置后仍能拿到原文 */
  const lastSelRangeRef = useRef<{ from: number; to: number; text: string } | null>(null);
  /** M542：统一解析「当前选区」（CM → 原生 → 记忆）——长按/点按判断都走它 */
  const resolveSelRangeRef = useRef<((view: EditorView) => { from: number; to: number } | null) | null>(null);
  /** M543：点/长按是否落在「这段选区」上——含两端手柄热区。
   *  左耳（sta）手柄在选区起点的左下角，坐标换算常常落到选区外（pos = from-1 或下一行），
   *  而右耳（end）在旁边刚好算进选区 → 用户看到的「左耳走无选中路线、右耳正常」。 */
  const pointHitsSelRef = useRef<
    ((view: EditorView, x: number, y: number, r: { from: number; to: number }, bandBelow?: number) => boolean) | null
  >(null);
  useEffect(() => {
    if (ctxMenu) ctxMenuOpenedAt.current = Date.now();
  }, [ctxMenu]);
  /** M535：CM 无选区时取「原生选区」在文档里的范围（安卓长按），换算失败返回 null */
  const visibleNativeSelRange = (view: EditorView): { from: number; to: number } | null => {
    const g = typeof window !== "undefined" ? window.getSelection() : null;
    if (!g || g.rangeCount === 0 || g.isCollapsed) return null;
    const r = g.getRangeAt(0);
    if (!view.dom.contains(r.commonAncestorContainer)) return null;
    try {
      const from = view.posAtDOM(r.startContainer, r.startOffset);
      const to = view.posAtDOM(r.endContainer, r.endOffset);
      if (from >= 0 && to >= 0 && from !== to) return { from, to };
    } catch {
      /* 选区边界超出编辑器范围 */
    }
    return null;
  };
  // M542/M545：统一解析当前选区（CM → 原生 → 选区记录）——记录的清除时机是「点选区外」，不按时间过期
  resolveSelRangeRef.current = (view) => {
    const cmSel = view.state.selection.main;
    if (!cmSel.empty) return { from: cmSel.from, to: cmSel.to };
    const nv = visibleNativeSelRange(view);
    if (nv) return nv;
    const mem = lastSelRangeRef.current;
    if (mem && mem.to <= view.state.doc.length && mem.from < mem.to) {
      return { from: mem.from, to: mem.to };
    }
    return null;
  };
  pointHitsSelRef.current = (view, x, y, r, bandBelow = 90) => {
    // 1) 文档位置命中（选区内部，或刚好压在两端）
    const pos = view.posAtCoords({ x, y });
    if (pos != null && isPosInSelection(pos, r.from, r.to)) return true;
    if (pos != null && (pos === r.from || pos === r.to)) return true;
    // 2) M547：选区带包围盒——手柄悬在选区下方一截（左耳/右耳都是），
    //  左耳 tap 的 posAtCoords 常落到下一行/选区前，单靠文档位置判不出；
    //  按「选区覆盖的行块」算包围盒，水平放宽 80，下方放宽 bandBelow（tap 用 40、长按用 90，手柄圆 ~48px）
    try {
      const c0 = view.coordsAtPos(r.from);
      const c1 = view.coordsAtPos(r.to);
      if (c0 && c1) {
        const xL = Math.min(c0.left, c1.left) - 80;
        const xR = Math.max(c0.right, c1.right) + 80;
        const yT = Math.min(c0.top, c1.top) - 8;
        const yB = Math.max(c0.bottom, c1.bottom) + bandBelow;
        if (x >= xL && x <= xR && y >= yT && y <= yB) return true;
      }
    } catch {
      /* 选区端点换算失败（滚出可视区）→ 不命中 */
    }
    return false;
  };

  /** M546：APK 端长按会先弹输入法（视口缩小 → 选区手柄/菜单错位）→ 长按时屏蔽 IME，
   *  短按（点击）时才放开让输入法弹出（用户定义：点击触发输入法，已显示则忽略）。 */
  const kbBaseHRef = useRef(0);
  const isKbOpen = useCallback((): boolean => {
    const vv = typeof window !== "undefined" ? window.visualViewport : null;
    const h = Math.round(vv ? vv.height : window.innerHeight);
    if (h > kbBaseHRef.current) kbBaseHRef.current = h; // 键盘收起/首帧 → 更新基线
    return kbBaseHRef.current - h > 120;
  }, []);
  const setImeOff = useCallback((off: boolean) => {
    const el = viewRef.current?.contentDOM;
    if (!el) return;
    try {
      if (off) el.setAttribute("inputmode", "none");
      else el.removeAttribute("inputmode");
    } catch {
      /* 老 WebView 不支持就退化为原行为 */
    }
  }, []);
  /** M548：无选中时，点是否落在「光标手柄」上——Android 光标下方的水滴形手柄（~48px），
   *  点击它应当弹通用菜单（粘贴/全选/查找），而不是只移光标 */
  const caretHandleAt = (view: EditorView, x: number, y: number): boolean => {
    try {
      const head = view.state.selection.main.head;
      const c = view.coordsAtPos(head);
      if (!c) return false;
      const xl = c.left - 44;
      const xr = Math.max(c.right, c.left) + 44;
      return x >= xl && x <= xr && y >= c.bottom - 10 && y <= c.bottom + 64;
    } catch {
      return false;
    }
  };

  const closeCtxMenu = useCallback(() => {
    setCtxMenu(null);
    setCtxDocShow(null);
  }, []);
  /** M441：updateListener 里要用（那处在建 editor 时只捕获一次闭包）→ 走 ref 拿最新引用 */
  const closeCtxMenuRef = useRef(closeCtxMenu);
  closeCtxMenuRef.current = closeCtxMenu;

  /* M437：菜单打开时，点面板外任何地方（编辑器任意位置 / 工具栏 / 页面空白）都关闭菜单。
   * 关键点（用户明确要求「不影响输入」）：只关闭、不 preventDefault → 点击照常落到目标上，
   * 光标该移到哪就移到哪。实现抽到 useOutsidePointerdown（M437 可独立单测）。 */
  useOutsidePointerdown(ctxMenu !== null, ctxMenuRef, closeCtxMenu);

  /* M438b：软键盘弹出（APK）→ 销毁所有悬浮面板（长按菜单/文档浮层/问题卡片），
   * 键盘收起不自动恢复（用户重新长按/点错误条再打开）。 */
  const [wasHideKb, setWasHideKb] = useState(false);
  useEffect(() => {
    if (hideOnKeyboard) {
      setWasHideKb(true);
      closeCtxMenu();
      setDiagIdx(-1);
    } else if (wasHideKb) {
      setWasHideKb(false); // 键盘已收，解除「被强制收起」记录
    }
  }, [hideOnKeyboard, closeCtxMenu, wasHideKb]);

  /** M513：Android 长按选中的是「原生选区」（window.getSelection），CodeMirror 状态可能还没同步；
   * 统一取「当前可见选区」：CM 优先，退回 host 内的原生选区（带矩形用于定位菜单） */
  const nativeSelection = useCallback((): { text: string; rect: DOMRect | null } => {
    const host = hostRef.current;
    if (!host) return { text: "", rect: null };
    const s = window.getSelection();
    if (!s || s.rangeCount === 0 || s.isCollapsed) return { text: "", rect: null };
    const range = s.getRangeAt(0);
    const node = range.commonAncestorContainer;
    const el = node.nodeType === 1 ? (node as Element) : node.parentElement;
    if (!el || !host.contains(el)) return { text: "", rect: null };
    return { text: s.toString(), rect: range.getBoundingClientRect() };
  }, []);

  /** 当前选区文本（长按时捕获，避免菜单打开后选区变化）
   *  M545：CM/原生都拿不到时退到「选区记录」里的文本（拖手柄后 WebView 重置选区也能复制/剪切） */
  const selectionText = useCallback((): string => {
    const v = viewRef.current;
    if (v) {
      const sel = v.state.selection.main;
      if (!sel.empty) return v.state.sliceDoc(sel.from, sel.head);
    }
    const native = nativeSelection().text;
    if (native) return native;
    return lastSelRangeRef.current?.text || "";
  }, [nativeSelection]);

  /** 光标下的 token（无选区时查文档项用）：取光标所在行当前列起的单词 */
  const cursorToken = useCallback((): string => {
    const v = viewRef.current;
    if (!v) return "";
    const sel = v.state.selection.main;
    if (!sel.empty) {
      const t = v.state.sliceDoc(sel.from, sel.head).trim();
      // 只认单词（类名/方法名），多行/带空白不查文档
      if (t && /^[A-Za-z0-9_]+$/.test(t)) return t;
      return "";
    }
    const line = v.state.doc.lineAt(sel.head);
    const rest = line.text.slice(sel.head - line.from);
    const m = rest.match(/^[A-Za-z_][A-Za-z0-9_]*/);
    return m ? m[0] : "";
  }, []);

  const ctxCopy = useCallback(async () => {
    const text = selectionText() || ctxSelTextRef.current;
    if (!text) {
      closeCtxMenu();
      return;
    }
    // M513：APK 壳里 navigator.clipboard.writeText 不可靠，优先原生 ClipboardManager
    if (!copyTextNative(text)) {
      try {
        await navigator.clipboard.writeText(text);
      } catch {
        /* 剪贴板不可用时静默（非 https / 旧 WebView） */
      }
    }
    closeCtxMenu();
  }, [selectionText, closeCtxMenu]);

  const ctxCut = useCallback(async () => {
    const text = selectionText() || ctxSelTextRef.current;
    const v = viewRef.current;
    if (!text || !v) {
      closeCtxMenu();
      return;
    }
    if (!copyTextNative(text)) {
      try {
        await navigator.clipboard.writeText(text);
      } catch {
        /* ignore */
      }
    }
    const sel = v.state.selection.main;
    if (!sel.empty) {
      v.dispatch({ changes: { from: sel.from, to: sel.head } });
    } else {
      // M513：只有原生选区（Android 长按）→ 用 posAtDOM 换算成文档位置再删
      let deleted = false;
      try {
        const s = window.getSelection();
        if (s && s.rangeCount) {
          const r = s.getRangeAt(0);
          const from = v.posAtDOM(r.startContainer, r.startOffset);
          const to = v.posAtDOM(r.endContainer, r.endOffset);
          if (from < to) {
            v.dispatch({ changes: { from, to } });
            deleted = true;
          }
        }
      } catch {
        /* 换算失败只复制不删 */
      }
      // M545：CM/原生都没有 → 用选区记录删（WebView 把原生选区重置后，按记录的位置删）
      if (!deleted) {
        const mem = lastSelRangeRef.current;
        if (mem && mem.from < mem.to && mem.to <= v.state.doc.length) {
          v.dispatch({ changes: { from: mem.from, to: mem.to } });
          lastSelRangeRef.current = null;
        }
      }
    }
    closeCtxMenu();
  }, [selectionText, closeCtxMenu]);

  /* M471：粘贴取内容三级降级（Android WebView 默认没有 clipboard-read 权限，旧实现
     只走 ① 且失败静默 → 永远粘不进来）：
     ① Clipboard API；② 临时 <textarea> + execCommand("paste")（系统剪贴板）；
     ③ 全失败 → 提示「粘贴失败」（i18n 已有该键），不再静默。 */
  const pasteFallbackRef = useRef<HTMLTextAreaElement | null>(null);
  const ctxPaste = useCallback(async () => {
    const v = viewRef.current;
    if (!v) {
      closeCtxMenu();
      return;
    }
    // ① 原生桥（APK 壳）：WebView 里 navigator.clipboard.readText 拿不到，必须走 ClipboardManager
    let text = readClipboardNative() || "";
    // ② Clipboard API（浏览器 https / 已授权环境）
    if (!text) {
      try {
        text = await navigator.clipboard.readText();
      } catch {
        text = "";
      }
    }
    // ③ 系统剪贴板：焦点必须真正落在临时 textarea 上才触发（否则贴到别处）
    if (!text) {
      let fa = pasteFallbackRef.current;
      if (!fa) {
        fa = document.createElement("textarea");
        fa.setAttribute("autocapitalize", "off");
        fa.setAttribute("autocorrect", "off");
        fa.setAttribute("spellcheck", "false");
        fa.style.cssText =
          "position:fixed;right:0;bottom:0;width:1px;height:1px;opacity:0;pointer-events:none;";
        document.body.appendChild(fa);
        pasteFallbackRef.current = fa;
      }
      try {
        fa.focus({ preventScroll: true });
        if (document.activeElement === fa && document.execCommand("paste")) {
          text = fa.value;
        }
      } catch {
        /* 个别旧 WebView 会直接抛，进 ③ */
      }
    }
    if (!text) {
      // ③ 拿不到内容（权限被挡 / 剪贴板为空）
      showPasteNote(tt("粘贴失败"));
      closeCtxMenu();
      return;
    }
    const sel = v.state.selection.main;
    v.dispatch({ changes: { from: sel.from, to: sel.head, insert: text } });
    closeCtxMenu();
    v.focus();
  }, [closeCtxMenu, showPasteNote, tt]);

  const ctxSelectAll = useCallback(() => {
    const v = viewRef.current;
    if (!v) {
      closeCtxMenu();
      return;
    }
    const len = v.state.doc.length;
    // M470：「全选」是程序改选区，别让 selectionchange 兜底逻辑把菜单又弹回来
    selMenuSuppressed.current = true;
    v.dispatch({ selection: { anchor: 0, head: len }, effects: EditorView.scrollIntoView(0) });
    closeCtxMenu();
    v.focus();
  }, [closeCtxMenu]);

  const ctxFind = useCallback(() => {
    setFindOpen(true);
    setReplaceOpen(false);
    closeCtxMenu();
    // 用选区内容预填查找框
    const sel = selectionText();
    if (sel && /^[\w@./-]{1,120}$/.test(sel)) setQuery(sel);
    window.setTimeout(() => findRef.current?.focus(), 30);
  }, [closeCtxMenu, selectionText]);

  /** M512：颜色选择器确认 → 原位替换捕获的选区 */
  const replaceSelWithColor = useCallback(
    (next: string) => {
      const v = viewRef.current;
      setColorPickerSel(null);
      if (!v || !colorPickerSel) return;
      v.dispatch({ changes: { from: colorPickerSel.from, to: colorPickerSel.to, insert: next } });
      v.focus();
    },
    [colorPickerSel],
  );

  /** M404:长按/右键 触发点：构建菜单项 */
  const openCtxMenu = useCallback(
    (clientX: number, clientY: number) => {
      const body = bodyRef.current;
      if (!body) return;
      const selText = selectionText();
      const hasSel = !!selText;
      // M538：拍快照——菜单开着期间若安卓把原生选区清掉，复制/剪切仍能拿到原文
      if (hasSel) ctxSelTextRef.current = selText;
      const items: { key: string; icon: string; label: string; run: () => void }[] = [];
      if (hasSel) items.push({ key: "copy", icon: "content_copy", label: tt("复制"), run: ctxCopy });
      if (hasSel) items.push({ key: "cut", icon: "content_cut", label: tt("剪切"), run: ctxCut });
      items.push({ key: "paste", icon: "content_paste", label: tt("粘贴"), run: ctxPaste });
      items.push({ key: "selectall", icon: "select_all", label: tt("全选"), run: ctxSelectAll });
      items.push({ key: "find", icon: "search", label: tt("查找"), run: ctxFind });
      // 文档项：选中类/方法时，用 symbolDoc 取 Javadoc/KDoc；资源引用走 hoverTip
      const token = selText.trim() || cursorToken();
      let doc: { title: string; body: string } | null = null;
      let resourceDoc: string | null = null;
      if (token) {
        // Java/Kotlin 文件：查当前文件的类/方法文档
        if (langRef.current === "java") {
          const isKt = /\bfun\b/.test(value) || /\bval\s/.test(value) || /\.kts?$/.test(value);
          doc = symbolDoc(value, isKt, token);
        }
        // 资源引用（R.id / @drawable 等）走 hoverTip
        if (!doc && hoverTipRef.current) {
          resourceDoc = hoverTipRef.current(token);
        }
      }
      if (doc || resourceDoc) {
        const docContent = doc ? doc.body : (resourceDoc as string);
        const docTitle = doc ? doc.title : token;
        items.push({
          key: "doc", icon: "article", label: tt("查看文档"),
          run: () => {
            setCtxDocShow({ title: docTitle, body: docContent });
            setCtxMenu(null);
          },
        });
      }
      // M512/M513b：选中文本里含 hex 颜色 token（#RGB/#ARGB/#RRGGBB/#AARRGGBB）→ 多一项「颜色选择器」；
      // Android 长按的原生选区常不纯（少 # 或多相邻字符），所以用 findHexColorInText 在选区内找 token，
      // 替换时也只换命中的 token。定位需要选区在文档里的位置（CM 或原生 posAtDOM）
      const selRange = (() => {
        const vv = viewRef.current;
        if (!vv) return null;
        const s = vv.state.selection.main;
        if (!s.empty) return { from: s.from, to: s.head };
        const n = nativeSelection();
        if (!n.text) return null;
        try {
          const g = window.getSelection();
          if (!g || g.rangeCount === 0) return null;
          const r = g.getRangeAt(0);
          const from = vv.posAtDOM(r.startContainer, r.startOffset);
          const to = vv.posAtDOM(r.endContainer, r.endOffset);
          if (from >= 0 && to > from) return { from, to };
        } catch {
          /* 换算失败当无选区 */
        }
        return null;
      })();
      // M537：选区内无 # 开头 token 时，取选区前一个字符喂给 findHexColorInText 做回退
      const prevCh =
        selRange && selRange.from > 0 ? value.slice(selRange.from - 1, selRange.from) : "";
      const colorHit = hasSel ? findHexColorInText(selText, prevCh) : null;
      if (colorHit && selRange) {
        items.push({
          key: "color", icon: "palette", label: tt("颜色选择器"),
          run: () => {
            // M537：colorHit.from 可能是 -1（# 在选区外前 1 位）→ 夹到 >= 0
            const f = Math.max(0, selRange.from + colorHit.from);
            const t2 = selRange.from + colorHit.to;
            setColorPickerSel({ value: colorHit.value, from: f, to: t2 });
            setCtxMenu(null);
          },
        });
      }
      // 转相对 .axv-code-body 坐标
      const br = body.getBoundingClientRect();
      // M536：菜单改一行横排图标 → 宽度随项数（每项 ~48px + 容器 padding 12）
      const menuW = 12 + items.length * 48;
      const x = Math.max(4, Math.min(clientX - br.left, br.width - menuW));
      // M441：菜单整体避开「当前行」——按当前行的视觉矩形，放到行上方或行下方，
      //   顶部/底部空间不够时才镀回可视区内（允许压边，但不再盖住光标那一行）
      let lineTop = clientY - br.top;
      let lineBottom = clientY - br.top;
      const v = viewRef.current;
      if (v) {
        const pos = v.posAtCoords({ x: clientX, y: clientY });
        if (pos != null) {
          const ln = v.state.doc.lineAt(pos);
          const cTop = v.coordsAtPos(ln.from);
          const cBot = v.coordsAtPos(ln.to);
          if (cTop) lineTop = Math.min(lineTop, cTop.top - br.top);
          if (cBot) lineBottom = Math.max(lineBottom, cBot.bottom - br.top);
          else if (cTop) lineBottom = Math.max(lineBottom, cTop.bottom - br.top);
        }
      }
      // 菜单高度估算：项目 padding 8+8 / 每个 item 8+8+行高 ~33 / gap 2
      const menuH = estimateCtxMenuHeight(items.length);
      const placed = placeCtxMenu({ top: lineTop, bottom: lineBottom }, menuH, br.height);
      setCtxMenu({ x, y: placed.top, items });
    },
    [selectionText, cursorToken, ctxCopy, ctxCut, ctxPaste, ctxSelectAll, ctxFind, value, langRef, tt],
  );

  /* M535：在「选区末端一行」弹菜单（选区在 CM 或原生选区；定位逻辑不变）。
   * 触发入口已收敛为两个：点选区内的文字（触摸）/ 右键与长按（contextmenu）——
   * 不再有任何「选完自动弹」，见 lib/xml/code-sel-menu.ts */
  const openCtxMenuAtSelection = useCallback(
    (fallback?: { x: number; y: number }) => {
      const v = viewRef.current;
      if (!v) return;
      const sel = v.state.selection.main;
      if (!sel.empty) {
        const c = v.coordsAtPos(sel.head);
        if (c) openCtxMenu(c.left, c.bottom + 2);
        else if (fallback) openCtxMenu(fallback.x, fallback.y);
        return;
      }
      // M513：CM 无选区但原生选区在（Android 长按）→ 用原生选区矩形定位
      const n = nativeSelection();
      if (n.text) {
        const r = n.rect;
        if (r && (r.width > 0 || r.height > 0)) openCtxMenu(r.left, r.bottom + 2);
        else if (fallback) openCtxMenu(fallback.x, fallback.y);
        return;
      }
      // 完全无选区（桌面右键空白处）→ 保持通用菜单（粘贴/全选/查找）
      if (fallback) openCtxMenu(fallback.x, fallback.y);
    },
    [openCtxMenu, nativeSelection],
  );

  /* M535：菜单触发只认「选区」这一真相源（lib/xml/code-sel-menu.ts）。
   * 删掉 M470/M511/M513 的 pointerdown/up 状态机、800ms 兜底与三种延迟——
   * 它们都是选区状态的代理，会在拖手柄 / 拖出编辑器松手 / 个别 WebView 收不到 pointerup 时误判。
   * 现在：
   *   ① selectionchange：选区清空 → 关菜单；选区在「长按等待」期间出现 → 立刻弹；
   *   ② contextmenu（桌面右键/安卓长按）：有选区立刻弹；无选区且触摸设备 → 等
   *      SEL_MENU_SELECTION_WAIT_MS 让原生选区就绪，到时还空就给通用菜单（粘贴/全选/查找）。
   *   ③ 点选区内的文字（触摸设备）→ 弹（在 EditorView.domEventHandlers 的 mousedown 里做）。 */
  useEffect(() => {
    const host = hostRef.current;
    if (!host) return;
    /** M535：长按（contextmenu）发出但选区还没就绪时挂起，等 selectionchange 补弹 */
    let pendingCtx: { x: number; y: number; memoryFallback?: boolean } | null = null;
    let waitTimer: number | null = null;
    const clearWait = () => {
      pendingCtx = null;
      if (waitTimer !== null) {
        window.clearTimeout(waitTimer);
        waitTimer = null;
      }
    };
    /** M513：有没有选区要同时看 CM 与原生选区（Android 长按只有后者）
     *  M542：加上「选区记忆」——拖动左/右耳后 WebView 重置原生选区也还能判断有选中 */
    function hasSelNow(): boolean {
      const v = viewRef.current;
      if (!v) return !!nativeSelection().text;
      return resolveSelRangeRef.current?.(v) !== null;
    }
    /** M542：在当前触发点（x,y）是否应该走「已选中文字」路线：
     *   有活选区（CM/原生）→ 是；只有记忆 → 要求这个点落在记忆的选区内（避免长按远处误弹） */
    function selRangeAtPoint(x: number, y: number): boolean {
      if (!hasSelNow()) return false;
      const v = viewRef.current;
      if (!v) return false;
      if (!v.state.selection.main.empty || nativeSelection().text) return true;
      const r = resolveSelRangeRef.current?.(v);
      if (!r) return false;
      return pointHitsSelRef.current?.(v, x, y, r) ?? false;
    }
    const onSelChange = () => {
      if (selMenuSuppressed.current) {
        selMenuSuppressed.current = false;
        return;
      }
      const s = window.getSelection();
      if (!s || s.rangeCount === 0 || s.isCollapsed) {
        // 选区清空（点空白/移动光标）→ 收起菜单，长按挂起一并作废
        // M538：刚弹出的 500ms 内不关——安卓长按后 WebView 会重置原生选区（isCollapsed）把菜单闪没
        if (Date.now() - ctxMenuOpenedAt.current > 500 && ctxMenuRef.current) {
          closeCtxMenuRef.current();
        }
        clearWait();
        return;
      }
      const node = s.getRangeAt(0).commonAncestorContainer;
      const el = node.nodeType === 1 ? (node as Element) : node.parentElement;
      if (!el || !host.contains(el)) return; // 选区在别处，不管
      // M540：把这次有效选区换算成文档位置记下（拖选择手柄后 WebView 重置选区也能靠它）
      const v0 = viewRef.current;
      if (v0) {
        try {
          const r0 = s.getRangeAt(0);
          const f0 = v0.posAtDOM(r0.startContainer, r0.startOffset);
          const t0 = v0.posAtDOM(r0.endContainer, r0.endOffset);
          if (f0 !== t0) {
            lastSelRangeRef.current = {
              from: Math.min(f0, t0),
              to: Math.max(f0, t0),
              text: v0.state.sliceDoc(Math.min(f0, t0), Math.max(f0, t0)),
            };
          }
        } catch {
          /* 选区边界落在编辑器外，忽略 */
        }
      }
      // 选区变了 → 已打开的菜单先隐藏（拖手柄/改选区时别挡视线）
      // M538：刚弹出的 500ms 内不关——安卓长按后选区会再变几次，会把刚弹的菜单闪没
      if (Date.now() - ctxMenuOpenedAt.current > 500 &&
        shouldHideMenuOnSelChange({ menuOpen: ctxMenuRef.current !== null, suppressed: false })) {
        closeCtxMenuRef.current();
      }
      // 长按时选区晚到 → 此刻补弹（选区一出现就弹，不再等稳定）
      if (pendingCtx) {
        const p = pendingCtx;
        clearWait();
        openCtxMenuAtSelection({ x: p.x, y: p.y });
      }
    };
    const onCtx = (e: MouseEvent) => {
      e.preventDefault();
      const x = e.clientX;
      const y = e.clientY;
      // M547：先分「活选区 / 只有记录 / 没有」三条路（WebView 长按时 contextmenu 早于 selectionchange，
      //  点手柄那一刻原生选区常被重置成 collapsed → 只能靠记录判）
      const v0 = viewRef.current;
      const liveSel = !!(
        v0 &&
        (!v0.state.selection.main.empty || nativeSelection().text)
      );
      if (liveSel) {
        openCtxMenuAtSelection({ x, y });
        return;
      }
      const mem = lastSelRangeRef.current;
      const inBand = !!(mem && v0 && pointHitsSelRef.current?.(v0, x, y, mem));
      if (inBand && v0) {
        // 点在选区带内（手柄/选区内）但活选区没了 → 等一小会：
        // 新长按产生新选区 → 弹新选区菜单；没产生 → 弹记录的菜单
        clearWait();
        pendingCtx = { x, y, memoryFallback: true };
        waitTimer = window.setTimeout(() => {
          waitTimer = null;
          const p = pendingCtx;
          pendingCtx = null;
          if (!p) return;
          const v1 = viewRef.current;
          if (v1 && (!v1.state.selection.main.empty || nativeSelection().text)) {
            openCtxMenuAtSelection({ x: p.x, y: p.y });
          } else if (lastSelRangeRef.current) {
            openCtxMenuAtSelection({ x: p.x, y: p.y }); // 记录还在 → 已选中路线
          }
        }, SEL_MENU_SELECTION_WAIT_MS);
        return;
      }
      // 点在选区外（或完全没有记录）→ 清除选区记录（用户定义：点选区外=清除）
      lastSelRangeRef.current = null;
      // 桌面右键且无选区 → 通用菜单（粘贴/全选/查找），不等待
      if (!coarsePointer) {
        openCtxMenu(x, y);
        return;
      }
      // 触摸长按：原生选区可能晚一两帧 → 有界等待；等到还没有 → 不显示菜单（M538 规矩）
      clearWait();
      pendingCtx = { x, y };
      waitTimer = window.setTimeout(() => {
        waitTimer = null;
        const p = pendingCtx;
        pendingCtx = null;
        if (!p) return;
        if (selRangeAtPoint(p.x, p.y)) openCtxMenuAtSelection({ x: p.x, y: p.y });
        // M548：等完仍无选区，但点落在光标手柄上 → 弹通用菜单（粘贴/全选/查找）
        else {
          const v2 = viewRef.current;
          if (v2 && caretHandleAt(v2, p.x, p.y)) openCtxMenu(p.x, p.y);
        }
        // 仍无选区 → 不弹（M538：用户要求只有选中文字才显示菜单）
      }, SEL_MENU_SELECTION_WAIT_MS);
    };
    openSelMenuRef.current = (p) => openCtxMenuAtSelection(p);
    openMenuRef.current = (p) => openCtxMenu(p.x, p.y);
    // M550：编辑器聚焦时让壳把 WebView 原生选择工具栏（带「网页搜索」那套 ActionMode）压掉——
    //  不压的话左耳 tap 会同时弹系统工具栏（粘贴/全选/搜索），跟我们自己的菜单打架
    const bridgeEl = viewRef.current?.contentDOM ?? null;
    const setNativeToolbarSuppressed = (on: boolean) => {
      try {
        const nat = (window as unknown as { AxvNative?: { setSelectionToolbarSuppressed?: (v: boolean) => void } })
          .AxvNative;
        nat?.setSelectionToolbarSuppressed?.(on);
      } catch {
        /* 浏览器/非壳环境没有这个桥 */
      }
    };
    const onEditorFocus = () => setNativeToolbarSuppressed(true);
    const onEditorBlur = () => setNativeToolbarSuppressed(false);
    if (bridgeEl) {
      bridgeEl.addEventListener("focus", onEditorFocus);
      bridgeEl.addEventListener("blur", onEditorBlur);
      if (document.activeElement === bridgeEl) setNativeToolbarSuppressed(true);
    }
    // M549：壳层原生 tap 转发（光标/选区手柄是 Chromium 原生层，按在手柄上页面收不到触摸事件）
    // 壳 dispatchTouchEvent 识别单击后调 window.__axvNativeTap(cssX, cssY)；这里判手柄热区后弹对应菜单
    const w9 = window as unknown as { __axvNativeTap?: (x: number, y: number, frac?: number) => void };
    w9.__axvNativeTap = (x: number, y: number, frac?: number) => {
      const h = hostRef.current;
      const v = viewRef.current;
      if (!h || !v) return;
      // M551：壳发的是「占 WebView 宽高的比例」→ 用自己视口宽度还原成 CSS 坐标
      const px = frac ? x * window.innerWidth : x;
      const py = frac ? y * window.innerHeight : y;
      const rc = h.getBoundingClientRect();
      if (px < rc.left || px > rc.right || py < rc.top || py > rc.bottom) return; // 不在编辑器内，忽略
      // 页面自己的触摸路径刚弹过菜单（touchend/mousedown 已处理）→ 忽略转发，防双弹
      if (Date.now() - ctxMenuOpenedAt.current < 450) return;
      const range = resolveSelRangeRef.current?.(v) ?? null;
      if (range && pointHitsSelRef.current?.(v, px, py, range, 90)) {
        openSelMenuRef.current?.({ x: px, y: py });
        return;
      }
      if (!range && caretHandleAt(v, px, py)) {
        openMenuRef.current?.({ x: px, y: py });
      }
    };
    host.addEventListener("contextmenu", onCtx);
    document.addEventListener("selectionchange", onSelChange);
    return () => {
      host.removeEventListener("contextmenu", onCtx);
      document.removeEventListener("selectionchange", onSelChange);
      const w10 = window as unknown as { __axvNativeTap?: (x: number, y: number, frac?: number) => void };
      delete w10.__axvNativeTap;
      if (bridgeEl) {
        bridgeEl.removeEventListener("focus", onEditorFocus);
        bridgeEl.removeEventListener("blur", onEditorBlur);
      }
      setNativeToolbarSuppressed(false);
      openSelMenuRef.current = null;
      openMenuRef.current = null;
      clearWait();
    };
  }, [openCtxMenu, openCtxMenuAtSelection, nativeSelection, coarsePointer]);

  /* M442：双指捏合缩放代码编辑框（只缩放编辑器内文字 fontSize，不影响页面框架）
   * M539：改用 touch 事件并与滚动手势解耦——滚动是原生行为，只能靠 touchmove 的
   * preventDefault 拦（pointermove 拦不住）。两指先不判定，第一小段移动比「距离变化」
   * 和「中点位移」：距离变化大 → 缩放（后续 preventDefault，滚不动）；中点位移大 → 滚动
   * （全程不拦、不缩放）。 */
  useEffect(() => {
    const host = hostRef.current;
    if (!host) return;
    type Mode = "none" | "undecided" | "zoom" | "scroll";
    let mode: Mode = "none";
    let startDist = 0;
    let startFont = CODE_ZOOM_INIT;
    let startMid = { x: 0, y: 0 };

    const dist = (a: Touch, b: Touch) => Math.hypot(a.clientX - b.clientX, a.clientY - b.clientY);
    const mid = (a: Touch, b: Touch) => ({ x: (a.clientX + b.clientX) / 2, y: (a.clientY + b.clientY) / 2 });

    const curFont = (): number => {
      const cs = getComputedStyle(host);
      const v = parseFloat(cs.getPropertyValue("--axv-code-font-size"));
      return v > 0 ? v : CODE_ZOOM_INIT;
    };
    let raf = 0;
    const setFont = (px: number) => {
      host.style.setProperty("--axv-code-font-size", px + "px");
      // 字号变了 CM 要重新测量（合并到一帧，避免每个 move 都测）
      if (raf) cancelAnimationFrame(raf);
      raf = requestAnimationFrame(() => {
        raf = 0;
        viewRef.current?.requestMeasure();
      });
    };

    const onStart = (e: TouchEvent) => {
      if (e.touches.length !== 2) {
        if (e.touches.length < 2) mode = "none";
        return;
      }
      const [a, b] = [e.touches[0], e.touches[1]];
      startDist = dist(a, b);
      startMid = mid(a, b);
      startFont = curFont();
      // 两指太近不算搵合（避免误触）
      mode = startDist > 24 ? "undecided" : "none";
      // M541: 2-finger touch must cancel default now, or the browser starts its own
      // page pinch-zoom / 2-finger scroll first and swallows our gesture.
      if (mode === "undecided" && e.cancelable) e.preventDefault();
    };
    const onMove = (e: TouchEvent) => {
      if (mode !== "undecided" && mode !== "zoom") return;
      if (e.touches.length !== 2) return;
      const [a, b] = [e.touches[0], e.touches[1]];
      const nd = dist(a, b);
      const m = mid(a, b);
      const dDist = Math.abs(nd - startDist);
      const dMid = Math.hypot(m.x - startMid.x, m.y - startMid.y);
      if (mode === "undecided") {
        // 动得太少继续等（避免一碰就定桩）
        if (dDist < 6 && dMid < 6) return;
        mode = dDist >= dMid ? "zoom" : "scroll";
        if (mode === "scroll") return; // 判定为滚动 → 后续一律不拦
      }
      setFont(zoomFromPinch(startFont, startDist, nd));
      if (e.cancelable) e.preventDefault(); // 缩放中禁止同时滚动
    };
    const onEnd = () => {
      if (mode === "zoom") {
        // 缩放结束：告知父层当前字号（后续落盘用）
        host.dispatchEvent(new CustomEvent("axv-code-zoom", { detail: { fontSize: curFont() } }));
      }
      mode = "none";
    };
    host.addEventListener("touchstart", onStart, { passive: true });
    host.addEventListener("touchmove", onMove, { passive: false });
    host.addEventListener("touchend", onEnd);
    host.addEventListener("touchcancel", onEnd);
    return () => {
      host.removeEventListener("touchstart", onStart);
      host.removeEventListener("touchmove", onMove);
      host.removeEventListener("touchend", onEnd);
      host.removeEventListener("touchcancel", onEnd);
      if (raf) cancelAnimationFrame(raf);
    };
  }, []);

  /* ===== M546：输入法触发时机——长按不弹（不干扰选区），点击才弹（已显示则忽略） ===== */
  useEffect(() => {
    const host = hostRef.current;
    if (!host || !coarsePointer) return;
    const LONG_PRESS_MS = 380;
    const MOVE_TOL = 12;
    let startX = 0;
    let startY = 0;
    let startT = 0;
    let lpFired = false;
    let moved = false;
    let lpTimer: number | null = null;
    const clearLp = () => {
      if (lpTimer !== null) {
        window.clearTimeout(lpTimer);
        lpTimer = null;
      }
    };
    const onTs = (e: TouchEvent) => {
      clearLp();
      if (e.touches.length !== 1) {
        // 多指（搵合/双指）与输入法无关
        return;
      }
      const t = e.touches[0];
      startX = t.clientX;
      startY = t.clientY;
      startT = Date.now();
      lpFired = false;
      moved = false;
      if (isKbOpen()) return; // 键盘已显示 → 不碰
      setImeOff(true); // 先屏蔽 IME：接下来若是长按，输入法不会弹
      lpTimer = window.setTimeout(() => {
        lpTimer = null;
        lpFired = true;
      }, LONG_PRESS_MS);
    };
    const onTm = (e: TouchEvent) => {
      if (e.touches.length !== 1) return;
      const t = e.touches[0];
      if (Math.hypot(t.clientX - startX, t.clientY - startY) > MOVE_TOL) {
        moved = true;
        clearLp();
      }
    };
    const onTe = (e: TouchEvent) => {
      const dur = Date.now() - startT;
      clearLp();
      // 长按 / 滚动 / 长拖 → 不是点击，不弹输入法
      if (lpFired || moved || dur > LONG_PRESS_MS) return;
      if (ctxMenuRef.current) return; // 点击弹出了菜单 → 不开键盘
      const v = viewRef.current;
      const pt = e.changedTouches[0];
      if (v && pt) {
        const r = resolveSelRangeRef.current?.(v);
        if (r && pointHitsSelRef.current?.(v, pt.clientX, pt.clientY, r, 40)) return; // 点选区/手柄内 → 走菜单，不弹键盘
        // M548：点光标手柄 → 弹通用菜单（粘贴/全选/查找），不弹键盘
        //  preventDefault 同时压掉随后的合成 mousedown，避免菜单弹两次
        if (!r && caretHandleAt(v, pt.clientX, pt.clientY)) {
          if (e.cancelable) e.preventDefault();
          openMenuRef.current?.({ x: pt.clientX, y: pt.clientY });
          return;
        }
      }
      if (isKbOpen()) return; // 已显示 → 忽略
      setImeOff(false);
      // 已聚焦但要重新触发 IME → 先 blur 再 focus（同一 tick，选区仍在 CM 状态里）
      if (v) {
        if (document.activeElement === v.contentDOM) {
          try {
            v.contentDOM.blur();
          } catch {
            /* ignore */
          }
        }
        v.focus();
      }
    };
    host.addEventListener("touchstart", onTs, { passive: true });
    host.addEventListener("touchmove", onTm, { passive: true });
    host.addEventListener("touchend", onTe);
    host.addEventListener("touchcancel", onTe);
    return () => {
      host.removeEventListener("touchstart", onTs);
      host.removeEventListener("touchmove", onTm);
      host.removeEventListener("touchend", onTe);
      host.removeEventListener("touchcancel", onTe);
      clearLp();
    };
  }, [coarsePointer, isKbOpen, setImeOff]);

  /* ===== M45:算候选 + 算光标坐标 → 定位弹窗 ===== */
  const refreshSuggest = useCallback(() => {
    const v = viewRef.current;
    const body = bodyRef.current;
    if (!v || !body) return;
    // 刚接受过:不再弹(否则回车确认后马上又弹一个)
    if (Date.now() - lastAcceptRef.current < 160) return;

    // M76:组合中不弹(拼音还没落字,弹出来挡住输入法候选条)
    if (v.composing) {
      setSugBoth(null);
      return;
    }
    const sel = v.state.selection.main;
    if (!sel.empty) {
      setSugBoth(null);
      return;
    }
    const head = sel.head;
    const line = v.state.doc.lineAt(head);
    const col = head - line.from + 1;
    // M352：项目词库（有内容才用；空库走旧行为）
    const lex = lexRef?.current ?? getLexStore().current;
    const ctx =
      langRef.current === "java"
        ? computeJavaSuggest(v.state.doc.toString(), { line: line.number, col }, lex && lex.allMethodNames.size > 0 ? lex : undefined, loadRecency(), rIndexRef.current)
        : computeSuggest(v.state.doc.toString(), { line: line.number, col }, resNamesRef.current);
    if (!ctx) {
      setSugBoth(null);
      return;
    }
    // 光标后面还有词字符 → 不弹(免得替掉后面的字)
    const rest = line.text.slice(col - 1);
    if (/^[A-Za-z0-9_.:@#+\/-]/.test(rest)) {
      setSugBoth(null);
      return;
    }

    const coords = v.coordsAtPos(head);
    if (!coords) {
      setSugBoth(null);
      return;
    }
    const rect = body.getBoundingClientRect();
    // M453：宽度估算要用「名 + (参数)」的显示串
    const sigsOf = "sigs" in ctx ? (ctx as { sigs?: (string | undefined)[] }).sigs : undefined;
    const display = ctx.items.map((t, i) =>
      sigsOf?.[i] !== undefined ? t + "(" + sigsOf[i] + ")" : t,
    );
    const size = estimateSuggestSize(display);
    const placement = placeSuggest(
      {
        left: coords.left - rect.left,
        right: coords.right - rect.left,
        top: coords.top - rect.top,
        bottom: coords.bottom - rect.top,
      },
      size,
      { width: rect.width, height: rect.height },
    );
    setSugBoth({
      items: ctx.items,
      sel: 0,
      kind: ctx.kind,
      kinds: ctx.kinds,
      subs: "subs" in ctx ? (ctx as { subs?: (string | undefined)[] }).subs : undefined,
      // M453：主行 `name(参数)` 的参数（与 items 对齐；无签名信息为 undefined）
      sigs: "sigs" in ctx ? (ctx as { sigs?: (string | undefined)[] }).sigs : undefined,
      prefix: ctx.prefix,
      placement,
      // M453：宽度按「名 + (参数)」估算，并夹到容器宽（不超过编辑器）
      width: Math.min(
        size.width,
        Math.max(estimateSuggestSize([]).width, rect.width - 8),
      ),
    });
  }, [setSugBoth]);

  /** 防抖:连续打字时不要每个键都算一遍 */
  const scheduleSuggest = useCallback(() => {
    if (sugTimer.current !== null) window.clearTimeout(sugTimer.current);
    sugTimer.current = window.setTimeout(() => {
      sugTimer.current = null;
      refreshSuggest();
    }, 90);
  }, [refreshSuggest]);

  /* ===== M45:接受候选(用 item 替掉光标左边的 prefix) ===== */
  const acceptSuggest = useCallback(
    (idx: number) => {
      const v = viewRef.current;
      const s = sugRef.current;
      if (!v || !s) return;
      const item = s.items[idx];
      if (item === undefined) return;
      // M352 M3：使用记忆落盘（下次同前缀排更前）
      if (langRef.current === "java") recordUsage(item);
      const head = v.state.selection.main.head;
      const from = Math.max(0, head - s.prefix.length);
      lastAcceptRef.current = Date.now();
      setSugBoth(null);
      const docStr = v.state.doc.toString();
      const changes: { from: number; to?: number; insert: string }[] = [];
      // M397：语句块关键字 / 事件回调方法 → 插入整个代码块（光标落到该填的位置）
      //   只在「前面不是点号」时生效：`x.onClick` 是调用，不该展开方法体
      let insertText = item;
      let cursorOffset = item.length;
      let toPos = head;
      // M455：监听器 setter 例外 —— `btn.setOnClickListener` 正是最常用的展开场景，
      //   不受「前面是点号不展开」限制；其它模板仍维持 M397 的点号守卫
      const isListenerSetter = langRef.current === "java" && LISTENER_SETTERS[item] !== undefined;
      if (langRef.current === "java" && (isListenerSetter || !(from > 0 && docStr[from - 1] === "."))) {
        const line = v.state.doc.lineAt(from);
        const indent = (line.text.match(/^[ \t]*/) ?? [""])[0];
        const tpl = buildJavaAcceptTemplate(item, s.kinds?.[idx] ?? "plain", indent);
        if (tpl) {
          insertText = tpl.text;
          cursorOffset = tpl.cursor;
          // M455：模板自带调用括号；用户已打了 "(" 就一起替换掉，避免 "((" 叠罗汉
          if (tpl.consumeTrailingParen && docStr[head] === "(") toPos = head + 1;
        }
      }
      let anchor = from + cursorOffset;
      // M273：选中一个类（如 TextView）且文件没 import → 自动补 import 声明
      if (langRef.current === "java") {
        const fqns: string[] = [];
        const fqn = importForType(item);
        if (fqn) fqns.push(fqn);
        // M455：监听器模板展开时，接口外部类（View / AdapterView / CompoundButton…）也一并补 import
        if (isListenerSetter) {
          const outer = LISTENER_SETTERS[item].iface.split(".")[0];
          const outerFqn = importForType(outer);
          if (outerFqn && outerFqn !== fqn) fqns.push(outerFqn);
        }
        if (fqns.length > 0) {
          const imp = buildImportInsertMany(docStr, fqns);
          if (imp && imp.pos <= from) {
            changes.push({ from: imp.pos, insert: imp.text });
            anchor += imp.text.length;
          }
        }
      }
      changes.push({ from, to: toPos, insert: insertText });
      v.dispatch({
        changes,
        selection: { anchor },
        userEvent: "input.complete",
      });
      v.focus();
    },
    [setSugBoth],
  );

  /** 弹窗内上下移动 / 关闭 */
  const moveSel = useCallback(
    (delta: number) => {
      const s = sugRef.current;
      if (!s || s.items.length === 0) return false;
      const n = (s.sel + delta + s.items.length) % s.items.length;
      setSugBoth({ ...s, sel: n });
      return true;
    },
    [setSugBoth],
  );

  /** M98:按下:只记录,不确认
   *  * 保留焦点:不对指针事件 preventDefault -- 一 preventDefault,触屏滑动就被吃掉了
   *  * 用 pressRef 告诉 blur 处理器「现在是在弹窗上按,先别关」
   */
  const onSugDown = useCallback(
    (i: number, e: React.PointerEvent<HTMLDivElement>) => {
      // 鼠标:拦掉默认行为,保住编辑器焦点(鼠标不需要滑列表,滚轮不受影响)
      // 触屏 / 手写笔:不能拦,一拦手势滑动就被吃掉
      if (e.pointerType === "mouse") e.preventDefault();
      const list = (e.currentTarget.parentElement as HTMLElement | null) ?? e.currentTarget;
      pressRef.current = { i, x: e.clientX, y: e.clientY, top: list.scrollTop };
      if (sugRef.current && sugRef.current.sel !== i) setSugBoth({ ...sugRef.current, sel: i });
    },
    [setSugBoth],
  );

  /** M98:抬起:同一项 + 位移 < 10px + 没滚动过 → 才算点击 */
  const onSugUp = useCallback(
    (i: number, e: React.PointerEvent<HTMLDivElement>) => {
      const press = pressRef.current;
      pressRef.current = null;
      if (!press || press.i !== i) return;
      const moved = Math.abs(e.clientX - press.x) + Math.abs(e.clientY - press.y);
      const list = (e.currentTarget.parentElement as HTMLElement | null) ?? e.currentTarget;
      const scrolled = Math.abs(list.scrollTop - press.top) > 2;
      if (moved > 10 || scrolled) return; // 是在滑列表,不是选词
      acceptSuggest(i);
    },
    [acceptSuggest],
  );

  /** M98:取消 / 滑动 / 滚出屏幕 → 丢弃这次按下 */
  const cancelPress = useCallback(() => {
    pressRef.current = null;
  }, []);

  /* ===== 建视图(只一次) ===== */
  useEffect(() => {
    const host = hostRef.current;
    if (!host) return;

    const state = EditorState.create({
      doc: value,
      extensions: [
        lineNumbers(),
        // M209：行号左边多一列「可修复」灯泡槽
        fixGutter,
        highlightActiveLineGutter(),
        highlightSpecialChars(),
        // M209：代码折叠（XML 嵌套 / Java 方法体）
        svgFoldGutter,
        // M209：选中一个词，全文件同名出现处高亮
        highlightSelectionMatches({ minSelectionLength: 2, highlightWordAroundCursor: false }),
        // M209：显示空白字符开关
        wsComp.current.of(
          showWs
            ? [highlightWhitespace(), highlightTrailingWhitespace()]
            : [],
        ),
        // M209：悬停提示——光标落在已知 token（资源/方法/变量）上，父层给提示就弹
        // M438b：软键盘弹出（APK）期间不弹 hover tooltip（键盘会把它顶到屏幕中间挡视线）
        hoverTooltip((view) => {
          if (hideOnKeyboardRef.current) return null; // 键盘弹起中 → 悬浮提示全关
          const fn = hoverTipRef.current;
          if (!fn) return null;
          const { state } = view;
          const head = state.selection.main.head;
          const line = state.doc.lineAt(head);
          const text = line.text;
          const col = head - line.from;
          // 资源引用：@drawable/xxx | R.type.xxx
          const atRef = text.match(/@\w+\s*\/\s*\w+/g);
          let raw: string | null = null;
          if (atRef) {
            for (const m of atRef) {
              const i = text.indexOf(m);
              if (i <= col && col < i + m.length) {
                raw = m;
                break;
              }
            }
          }
          // R.type.name
          if (!raw) {
            const rRef = text.match(/R\.\w+\.\w+/g);
            if (rRef) {
              for (const m of rRef) {
                const i = text.indexOf(m);
                if (i <= col && col < i + m.length) {
                  raw = m;
                  break;
                }
              }
            }
          }
          // 裸标识符（方法名 / 变量名）
          if (!raw) {
            const idm = /[A-Za-z_]\w*/.exec(text.slice(col).trimStart())?.[0];
            if (idm && idm.length >= 3) raw = idm;
          }
          if (!raw) return null;
          const tip = fn(raw);
          if (!tip) return null;
          return {
            pos: head,
            above: true,
            create() {
              const dom = document.createElement("div");
              dom.className = "axv-hover-tip";
              dom.textContent = tip;
              return { dom };
            },
          };
        }, {hoverTime: 400}),
        // M139:不装 CM6 自带的 history -- 撤销栈统一由 XmlEditor 的 diffHistory 管
        // (原因:外部回灌 value 时 CM6 会把「整篇替换」也当作一步撤销,
        //   和工具栏/画布的撤销互相覆盖,表现为按一次 Ctrl+Z 倒退两步)
        drawSelection(),
        dropCursor(),
        rectangularSelection(),
        crosshairCursor(),
        highlightActiveLine(),
        cmCurLineBg,
        indentOnInput(),
        bracketMatching(),
        // M76:引号/括号自动配对(之前没有,XML 里写属性得自己敲两遍引号)
        closeBrackets(),
        // M76:打 <TextView 回车时自动补 </TextView>(只对 XML 生效,java 文件里是空操作)
        autoCloseTags,
        indentComp.current.of([
          indentUnit.of(" ".repeat(indent)),
          EditorState.tabSize.of(indent),
        ]),
        syntaxHighlighting(cmHl),
        cmTheme,
        fontTheme,
        errLineField,
        // M442：代码块花括号的纵向标记线（begin > end，多行 {…} 块画一条缩进参考线）
        blockGuidesField,
        // M202：精确错误装饰（波浪下划线，整行无列号时退回行标色）
        diagField,
        // M45:候选列表开着时抢下方向键/回车/取消,未开时完全透明
        Prec.highest(
          keymap.of([
            {
              key: "ArrowDown",
              run: () => (composing() ? false : moveSel(1)),
            },
            {
              key: "ArrowUp",
              run: () => (composing() ? false : moveSel(-1)),
            },
            {
              key: "Enter",
              run: () => {
                // M76:中文/日文输入法组合中,回车是「确认候选词」,不能拿来接受建议
                if (composing()) return false;
                const s = sugRef.current;
                if (!s) return false;
                acceptSuggest(s.sel);
                return true;
              },
            },
            {
              key: "Tab",
              run: () => {
                if (composing()) return false;
                const s = sugRef.current;
                if (!s) return false;
                acceptSuggest(s.sel);
                return true;
              },
            },
            {
              key: "Escape",
              run: () => {
                if (composing()) return false;
                if (!sugRef.current) return false;
                setSugBoth(null);
                return true;
              },
            },
          ]),
        ),
        keymap.of([
          // M209：折叠快捷键（Mod-Alt-[ / ]）
          ...foldKeymap,
          {
            key: "Mod-f",
            run: () => {
              setFindOpen(true);
              window.setTimeout(() => findRef.current?.focus(), 0);
              return true;
            },
          },
          // M40:回车 = 换行 + 按语法自动缩进(放在 defaultKeymap 前,保证优先)
          { key: "Enter", run: insertNewlineAndIndent },
          // 配对的右括号/右引号要能被 Backspace 一次吃掉
          ...closeBracketsKeymap,
          ...defaultKeymap,
          // M139:historyKeymap 一并去掉,Ctrl+Z / Ctrl+Shift+Z 冒泡到 window 交给 app 撤销栈
          indentWithTab,
        ]),
        EditorView.contentAttributes.of({
          autocapitalize: "off",
          autocorrect: "off",
          spellcheck: "false",
        }),
        langComp.current.of(langExt(lang)),
        EditorView.updateListener.of((u) => {
          if (u.docChanged) {
            const s = u.state.doc.toString();
            // M57:记下「本次变更是我自己发出的」,父层回灌同一个 value 时不要回写
            lastEmittedRef.current = s;
            onChangeRef.current(s);
            // M540：文档变了位置就会漂，旧的选区记忆作废
            lastSelRangeRef.current = null;
            // M441：一输入文字就销毁长按/右键菜单（菜单开着时按键盘输入，菜单会挡着看结果）
            closeCtxMenuRef.current?.();
          }
          if (u.selectionSet || u.docChanged) {
            const head = u.state.selection.main.head;
            onCursorLineRef.current?.(u.state.doc.lineAt(head).number);
            // M540/M545：CM 选区有内容就记下范围；无选区→清除（点选区外=清记录）
            const m = u.state.selection.main;
            lastSelRangeRef.current = m.empty
              ? null
              : { from: m.from, to: m.to, text: u.state.sliceDoc(m.from, m.to) };
          }
          // M45:光标/内容变了重算候选(防抖)
          if (u.docChanged || u.selectionSet) scheduleSuggest();
        }),
        // M45:失焦就关(M98:在弹窗上按住时不关,等 pointerup 再决定)
        EditorView.domEventHandlers({
          // M101:Ctrl/Cmd + 点击资源引用 → 跳定义 / 查引用(画布以外最快的一条导航路线)
          mousedown: (e, view) => {
            // M114:刚点过候选词(弹窗已消失)→ 吞掉这次 mousedown,
            // 否则触屏的兼容鼠标事件会落到下面的代码区,把光标跳到点击位置(表现为「选了 a 却跳到 12 行」)
            if (Date.now() - lastAcceptRef.current < 350) {
              e.preventDefault();
              return true;
            }
            // M535：触摸设备点「已选中的文字」→ 弹菜单（选区是 CM 的或原生选区；点选区内是显式动作，
            // 不是自动弹——平时选完不弹，只有用户再点一次选区才弹）
            if (coarsePointer && e.button === 0 && !e.ctrlKey && !e.metaKey && openSelMenuRef.current) {
              // M542/M545：CM → 原生 → 选区记录，统一解析；tap 用手柄带（下方 40px，避免误伤下一行）
              const range = resolveSelRangeRef.current?.(view) ?? null;
              if (range && pointHitsSelRef.current?.(view, e.clientX, e.clientY, range, 40)) {
                e.preventDefault();
                view.focus();
                openSelMenuRef.current({ x: e.clientX, y: e.clientY });
                return true;
              }
              // M545：点在选区外 → 清除选区记录（用户定义：点选区外=清除）
              lastSelRangeRef.current = null;
              // M548：无选中时点「光标手柄」（光标下方的水滴处）→ 通用菜单（粘贴/全选/查找）
              if (!range && caretHandleAt(view, e.clientX, e.clientY)) {
                e.preventDefault();
                view.focus();
                openMenuRef.current?.({ x: e.clientX, y: e.clientY });
                return true;
              }
            }
            if (e.button !== 0 || !(e.ctrlKey || e.metaKey)) return false;
            const pos = view.posAtCoords({ x: e.clientX, y: e.clientY });
            if (pos == null) return false;
            const t = tokenAt(view.state.doc.toString(), pos);
            if (!t) return false;
            e.preventDefault();
            onRefClickRef.current?.(t.raw);
            return true;
          },
          blur: () => {
            if (pressRef.current) return false;
            setSugBoth(null);
            return false;
          },
        }),
      ],
    });

    const view = new EditorView({ state, parent: host });
    viewRef.current = view;
    // M45:滚动就关(光标坐标靠的是当前视口,滚走了就对不上了)
    const onScroll = () => setSugBoth(null);
    view.scrollDOM.addEventListener("scroll", onScroll, { passive: true });
    // M202：点错误区域（cm-diag-err / cm-diag-warn）→ 弹问题卡片（用 ref 避免 hoisting 问题）
    const onClick = (e: MouseEvent) => diagClickRef.current?.(e);
    view.contentDOM.addEventListener("click", onClick);
    return () => {
      view.scrollDOM.removeEventListener("scroll", onScroll);
      view.contentDOM.removeEventListener("click", onClick);
      view.destroy();
      viewRef.current = null;
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  /* ===== 外部 value 变化(撤销/重做/格式化/切文件)→ 写进编辑器 ===== */
  useEffect(() => {
    const v = viewRef.current;
    if (!v) return;
    // M57:父层现在防抖回灌(打字时 value 可能暂时比文档旧)--
    // 只要是「我自己刚发出去的」就一律跳过,否则会把用户刚输入的字符冲掉
    if (value === lastEmittedRef.current) return;
    const cur = v.state.doc.toString();
    if (cur === value) return;
    // M456：全文档替换时保留原光标（行号夹到范围、列号夹到行长）。
    // 之前不带 selection：CM6 全文档 replace 会把光标重置到位置 0（第 1 行第 0 列），
    // 表现为「输入过程中光标偶尔跳回开头」（格式化/外部改动/撤销重做后父层回灌触发）。
    const head = v.state.selection.main.head;
    const ln = v.state.doc.lineAt(head);
    const newLines = value.split("\n");
    const clampedLine = Math.min(ln.number, newLines.length);
    // 目标行的起点 = 前面各行（不含本行）长度 + 各自的换行符
    const newHead =
      newLines.slice(0, Math.max(0, clampedLine - 1)).reduce((n, l) => n + l.length + 1, 0) +
      Math.min(ln.text.length - (head - ln.from), newLines[clampedLine - 1]?.length ?? 0);
    v.dispatch({
      changes: { from: 0, to: cur.length, insert: value },
      selection: { anchor: newHead },
    });
  }, [value]);

  /* ===== 语法切换 ===== */
  useEffect(() => {
    const v = viewRef.current;
    if (!v) return;
    v.dispatch({ effects: langComp.current.reconfigure(langExt(lang)) });
  }, [lang]);

  /* ===== M209：显示空白开关 ===== */
  useEffect(() => {
    const v = viewRef.current;
    if (!v) return;
    v.dispatch({
      effects: wsComp.current.reconfigure(
        showWs
          ? [highlightWhitespace(), highlightTrailingWhitespace()]
          : [],
      ),
    });
  }, [showWs]);

  /* ===== M40:缩进宽度变化(设置面板里改) ===== */
  useEffect(() => {
    const v = viewRef.current;
    if (!v) return;
    v.dispatch({
      effects: indentComp.current.reconfigure([
        indentUnit.of(" ".repeat(indent)),
        EditorState.tabSize.of(indent),
      ]),
    });
  }, [indent]);

  /* ===== M202：精确错误装饰（波浪下划线 + 行号槽红/黄点 + 问题卡片） ===== */
  useEffect(() => {
    const v = viewRef.current;
    if (!v) return;
    v.dispatch({ effects: [setErrLines.of(errLines), setDiags.of(diagMap)] });
  }, [errLines, diagMap]);

  /* ===== 跳转行(画布点选 / 报错定位) ===== */
  useEffect(() => {
    const v = viewRef.current;
    if (!v || !focusLine) return;
    const n = Math.min(Math.max(1, focusLine), v.state.doc.lines);
    const line = v.state.doc.line(n);
    v.dispatch({
      selection: { anchor: line.from, head: line.to },
      effects: EditorView.scrollIntoView(line.from, { y: "center" }),
    });
    v.focus();
    // focusTick 变化才重新跳(同一行二次点击也要生效)
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [focusTick]);

  /* ===== 查找(自带一套,不引 @codemirror/search 面板) ===== */
  const hits = useMemo(() => {
    const v = viewRef.current;
    // M76:优先用编辑器里的实时文本 -- 父层 value 有 250ms 防抖,
    // 拿旧文本算出来的偏移去 dispatch,会跳到错的位置(甚至越界)
    return findAllIn(v ? v.state.doc.toString() : value, query);
  }, [query, value]);

  const gotoHit = useCallback(
    (idx: number, focusEditor = false) => {
      const v = viewRef.current;
      if (!v) return;
      const list = findAllIn(v.state.doc.toString(), query);
      if (list.length === 0) {
        setHitIdx(0);
        return;
      }
      const n = ((idx % list.length) + list.length) % list.length;
      setHitIdx(n);
      const h = list[n];
      v.dispatch({
        selection: { anchor: h.from, head: h.to },
        effects: EditorView.scrollIntoView(h.from, { y: "center" }),
      });
      // M76:从查找框/按钮点进来时不要把焦点抢回编辑器 --
      // 抢了之后焦点离开输入框,再按 Enter 就变成正文里换行,而且手机上会弹键盘
      if (focusEditor) v.focus();
    },
    [query],
  );

  const firstErr = useMemo(() => {
    const list = (errors || []).filter((e) => e.level === "error");
    return list[0] || null;
  }, [errors]);

  // M209：替换当前命中（从后往前改偏移才不会错）
  const replaceCurrent = useCallback(() => {
    const v = viewRef.current;
    if (!v || !query.trim()) return;
    const list = findAllIn(v.state.doc.toString(), query);
    if (!list.length) return;
    const n = ((hitIdx % list.length) + list.length) % list.length;
    const h = list[n];
    v.dispatch({
      changes: { from: h.from, to: h.to, insert: replaceText },
      selection: { anchor: h.from + replaceText.length },
      scrollIntoView: true,
    });
    // 替换后重新定位到同一位置的下一个命中
    setHitIdx(n);
  }, [query, replaceText, hitIdx]);

  // M209：全部替换
  const replaceAll = useCallback(() => {
    const v = viewRef.current;
    if (!v || !query.trim()) return;
    const list = findAllIn(v.state.doc.toString(), query);
    if (!list.length) return;
    // 一次 dispatch（单个事务、可一次撤销）
    v.dispatch({
      changes: list.map((h) => ({ from: h.from, to: h.to, insert: replaceText })),
    });
    setHitIdx(0);
  }, [query, replaceText]);

  /** M185b:点错误条跳到对应行(编辑器内部定位) */
  const jumpToLine = useCallback((n: number) => {
    const v = viewRef.current;
    if (!v || !n || n < 1) return;
    const line = v.state.doc.line(Math.min(n, v.state.doc.lines));
    v.dispatch({
      selection: { anchor: line.from, head: line.to },
      effects: EditorView.scrollIntoView(line.from, { y: "center" }),
    });
    v.focus();
  }, []);

  /** M179:可自动修复的问题数量(带 fix 的) */
  const fixCount = useMemo(() => (errors || []).filter((e) => e.fix).length, [errors]);
  const fixTitle = useMemo(() => {
    const list = (errors || []).filter((e) => e.fix).slice(0, 4);
    const head = list.map((e) => e.fix!.label).join("  |  ");
    return fixCount > 4 ? `${head}  ...+${fixCount - 4}` : head;
  }, [errors, fixCount]);

  /* M202：问题卡片 + 上/下一条导航 */
  const [diagIdx, setDiagIdx] = useState(-1); // 当前选中的问题（-1 = 没选，不弹卡片）
  /* M207：只看错误 —— 把 warn 级（风格建议）从错误条/卡片里隐藏，降低误报感知 */
  const [onlyErr, setOnlyErr] = useState(false);
  const shownErrors = useMemo(
    () => (onlyErr ? (errors || []).filter((e) => e.level === "error") : errors || []),
    [errors, onlyErr],
  );
  const curDiag = diagIdx >= 0 && diagIdx < shownErrors.length ? shownErrors[diagIdx] : null;

  /** M202：跳到某条问题（设 diagIdx + 滚到那一行） */
  const gotoDiag = useCallback(
    (idx: number) => {
      if (!errors || !errors.length) return;
      const len = errors.length;
      // 负数（含从 -1 往前）→ 最后一条；否则取模循环
      const n = idx < 0 ? len - 1 : ((idx % len) + len) % len;
      setDiagIdx(n);
      const e = errors[n];
      if (e && e.line) jumpToLine(e.line);
    },
    [errors, jumpToLine],
  );

  /** M202：点错误区域 → 弹问题卡片 */
  const handleDiagClick = useCallback(
    (e: MouseEvent) => {
      // 只有点在 cm-diag-err / cm-diag-warn 上才算
      const target = e.target as HTMLElement;
      const cls = target.className || "";
      if (!cls.includes("cm-diag-err") && !cls.includes("cm-diag-warn")) return;
      // 找对应的 line：从标题或 data 属性读
      const title = target.getAttribute("title") || "";
      const idx = (errors || []).findIndex((x) => x.message === title);
      if (idx >= 0) setDiagIdx(idx);
    },
    [errors],
  );
  /** M202：ref 包装（已在上方声明） */
  diagClickRef.current = (e: MouseEvent) => handleDiagClick(e);

  return (
    <div className={"axv-code" + (className ? " " + className : "")}>
      <div className="axv-code-body" ref={bodyRef}>
        <div className="axv-cm" ref={hostRef} />
        {sug ? (
          <div
            className="axv-sug"
            role="listbox"
            aria-label={tt("关键词提示")}
            style={{
              left: sug.placement.left,
              top: sug.placement.top,
              width: sug.width,
              maxHeight: sug.placement.maxHeight,
            }}
            data-placement={sug.placement.placement}
            // M114:栏住兼容鼠标事件,避免点击透传到下面的代码区
            onMouseDown={(e) => {
              e.preventDefault();
              e.stopPropagation();
            }}
            // M98:列表自己滚动(手指滑列表不能选中);滚过就不再算点击
            onScroll={cancelPress}
            onPointerCancel={cancelPress}
            onPointerLeave={cancelPress}
          >
            {sug.items.map((it, i) => {
              // M99:每条自带分类,角标单字(声/类/方/变/常/引/属)
              const k = sug.kinds?.[i] ?? sug.kind;
              return (
              <div
                key={it}
                className={"axv-sug-item" + (i === sug.sel ? " sel" : "")}
                role="option"
                aria-selected={i === sug.sel}
                title={it}
                onPointerDown={(e) => onSugDown(i, e)}
                onPointerUp={(e) => onSugUp(i, e)}
                onPointerCancel={cancelPress}
                onMouseEnter={() => {
                  // 触屏按下时也会派 mouseenter,别让它抢掉滚动
                  if (pressRef.current) return;
                  if (sugRef.current && sugRef.current.sel !== i) {
                    setSugBoth({ ...sugRef.current, sel: i });
                  }
                }}
              >
                <span className="axv-sug-text">
                  {/* M453：主行 = 方法名 + (参数)，参数淡色不抢主词 */}
                  <span className="axv-sug-main">
                    {it}
                    {k === "method" && sug.sigs?.[i] !== undefined ? (
                      <span className="axv-sug-args">({sug.sigs[i] as string})</span>
                    ) : null}
                  </span>
                  {sug.subs?.[i] ? (
                    <span className="axv-sug-sub" title={sug.subs[i] as string}>
                      {sug.subs[i] as string}
                    </span>
                  ) : null}
                </span>
                <span className={("axv-sug-kind is-" + k)} title={KIND_NAME[k]}>
                  {KIND_LABEL[k]}
                </span>
              </div>
              );
            })}
          </div>
        ) : null}
        {findOpen ? (
          <div className="axv-find" role="search">
            <input
              ref={findRef}
              className="axv-find-input"
              value={query}
              placeholder={tt("在当前文件里查找")}
              aria-label={tt("查找")}
              onChange={(e) => {
                setQuery(e.target.value);
                setHitIdx(0);
              }}
              onKeyDown={(e) => {
                if (e.key === "Enter") {
                  e.preventDefault();
                  gotoHit(hitIdx + (e.shiftKey ? -1 : 1));
                } else if (e.key === "Escape") {
                  e.preventDefault();
                  setFindOpen(false);
                  viewRef.current?.focus();
                }
              }}
            />
            <span className="axv-find-count">
              {hits.length === 0
                ? query.trim()
                  ? tt("无匹配")
                  : ""
                : `${Math.min(hitIdx + 1, hits.length)}/${hits.length}`}
            </span>
            <button
              type="button"
              className="axv-find-btn"
              title={tt("上一个(Shift+Enter)")}
              aria-label={tt("上一个")}
              disabled={hits.length === 0}
              onClick={() => gotoHit(hitIdx - 1)}
            >
              <span className="msr" aria-hidden="true">keyboard_arrow_up</span>
            </button>
            <button
              type="button"
              className="axv-find-btn"
              title={tt("下一个(Enter)")}
              aria-label={tt("下一个")}
              disabled={hits.length === 0}
              onClick={() => gotoHit(hitIdx + 1)}
            >
              <span className="msr" aria-hidden="true">keyboard_arrow_down</span>
            </button>
            <button
              type="button"
              className={"axv-find-btn" + (replaceOpen ? " is-on" : "")}
              title={tt("替换")}
              aria-label={tt("替换")}
              aria-pressed={replaceOpen}
              onClick={() => {
                setReplaceOpen((o) => !o);
                setFindOpen(true);
              }}
            >
              <span className="msr" aria-hidden="true">find_replace</span>
            </button>
            <button
              type="button"
              className={"axv-find-btn" + (showWs ? " is-on" : "")}
              title={tt("显示/隐藏空白字符")}
              aria-label={tt("显示/隐藏空白字符")}
              aria-pressed={showWs}
              onClick={() => setShowWs((w) => !w)}
            >
              <span className="msr" aria-hidden="true">format_indent_increase</span>
            </button>
            <button
              type="button"
              className="axv-find-btn"
              title={tt("关闭(Esc)")}
              aria-label={tt("关闭查找")}
              onClick={() => {
                setFindOpen(false);
                setReplaceOpen(false);
                viewRef.current?.focus();
              }}
            >
              <span className="msr" aria-hidden="true">close</span>
            </button>
          </div>
        ) : null}
        {findOpen && replaceOpen ? (
          <div className="axv-find axv-find-rep" role="group" aria-label={tt("替换")}>
            <input
              className="axv-find-input"
              value={replaceText}
              placeholder={tt("替换为")}
              aria-label={tt("替换为")}
              onChange={(e) => setReplaceText(e.target.value)}
              onKeyDown={(e) => {
                if (e.key === "Enter") {
                  e.preventDefault();
                  replaceCurrent();
                } else if (e.key === "Escape") {
                  e.preventDefault();
                  setReplaceOpen(false);
                  viewRef.current?.focus();
                }
              }}
            />
            <button
              type="button"
              className="axv-find-btn axv-find-repbtn"
              title={tt("替换当前")}
              aria-label={tt("替换当前")}
              disabled={hits.length === 0}
              onClick={replaceCurrent}
            >
              {tt("替换")}
            </button>
            <button
              type="button"
              className="axv-find-btn axv-find-repbtn"
              title={tt("全部替换")}
              aria-label={tt("全部替换")}
              disabled={hits.length === 0}
              onClick={replaceAll}
            >
              {tt("全部")}
            </button>
          </div>
        ) : null}

        {/* M404：长按/右键弹出菜单（复制/粘贴/剪切/全选/查找/查看文档） */}
        {ctxMenu ? (
          <div
            ref={ctxMenuRef}
            className="axv-code-ctx"
            role="menu"
            style={{ left: ctxMenu.x, top: ctxMenu.y }}
            onClick={(e) => e.stopPropagation()}
            onPointerDown={(e) => e.stopPropagation()}
          >
            {ctxMenu.items.map((it) => (
              <button
                key={it.key}
                type="button"
                className="axv-code-ctx-item"
                role="menuitem"
                aria-label={it.label}
                title={it.label}
                onClick={() => it.run()}
              >
                <span className="msr" aria-hidden="true" style={{ fontSize: 18 }}>{it.icon}</span>
                <span className="axv-ctx-cap">{it.label}</span>
              </button>
            ))}
          </div>
        ) : null}
        {/* M471：粘贴失败提示（拿不到剪贴板内容时不再静默） */}
        {pasteNote ? (
          <div className="axv-code-pastenote" role="status">
            {pasteNote}
          </div>
        ) : null}
        {ctxDocShow ? (
          <div
            className="axv-code-ctxdoc"
            role="dialog"
            aria-label={tt("文档")}
            onClick={closeCtxMenu}
          >
            <div className="axv-code-ctxdoc-head">
              <span className="msr" aria-hidden="true" style={{ fontSize: 16 }}>article</span>
              {ctxDocShow.title}
              <button type="button" className="axv-code-ctxdoc-close" aria-label={tt("关闭")} onClick={(e) => { e.stopPropagation(); closeCtxMenu(); }}>
                <span className="msr" aria-hidden="true" style={{ fontSize: 15 }}>close</span>
              </button>
            </div>
            <div className="axv-code-ctxdoc-body">{ctxDocShow.body}</div>
          </div>
        ) : null}
        {/* M512：颜色选择器（选中文本是 hex 颜色时从长按菜单进入；确认后替换选区文本） */}
        {colorPickerSel ? (
          <ColorPicker
            value={colorPickerSel.value}
            label={tt("颜色选择器")}
            abovePage
            onConfirm={replaceSelWithColor}
            onClose={() => setColorPickerSel(null)}
          />
        ) : null}
      </div>

      {(firstErr || fixCount > 0 || (shownErrors && shownErrors.length > 0)) && (
        <div className="axv-diagbar-wrap">
          <div
            className={"axv-code-errbar" + (firstErr ? " axv-errbar-jump" : "")}
            onClick={() => {
              // M202：点错误条 → 打开问题卡片（优先第一条 error，否则第一条）
              if (!shownErrors.length) return;
              const i = firstErr ? shownErrors.findIndex((e) => e === firstErr) : 0;
              gotoDiag(i < 0 ? 0 : i);
            }}
            title={tt("点击查看问题详情")}
            role="button"
            style={
              firstErr
                ? undefined
                : {
                    background: "color-mix(in srgb, var(--axv-warn, #d97706) 14%, var(--axv-surface))",
                    borderTopColor: "var(--axv-warn, #d97706)",
                    color: "var(--axv-on-surface)",
                  }
            }
          >
            <span className="axv-err-dot" aria-hidden="true" style={firstErr ? undefined : { background: "var(--axv-warn, #d97706)" }} />
            <span className="axv-err-text">
              {curDiag
                ? tt("第 {n} 行 · {msg}", { n: curDiag.line, msg: curDiag.message })
                : firstErr
                  ? tt("第 {n} 行 · {msg}", { n: firstErr.line, msg: firstErr.message })
                  : fixCount > 0
                    ? tt("有 {n} 处可自动修复", { n: fixCount })
                    : tt("共 {n} 处问题", { n: shownErrors.length })}
              {shownErrors.length > 1 ? tt(" (共 {n} 处)", { n: shownErrors.length }) : ""}
            </span>
            {/* M202：上/下一条导航 */}
            {shownErrors.length > 1 ? (
              <span className="axv-diag-nav" onClick={(e) => e.stopPropagation()}>
                <button
                  type="button"
                  className="axv-diag-navbtn"
                  title={tt("上一处")}
                  onMouseDown={(e) => e.preventDefault()}
                  onTouchStart={(e) => e.preventDefault()}
                  onClick={() => gotoDiag(diagIdx - 1)}
                >
                  <span className="msr" aria-hidden="true">keyboard_arrow_up</span>
                </button>
                <span className="axv-diag-count">
                  {diagIdx < 0 ? "—" : Math.min(diagIdx + 1, shownErrors.length)}/{shownErrors.length}
                </span>
                <button
                  type="button"
                  className="axv-diag-navbtn"
                  title={tt("下一处")}
                  onMouseDown={(e) => e.preventDefault()}
                  onTouchStart={(e) => e.preventDefault()}
                  onClick={() => gotoDiag(diagIdx + 1)}
                >
                  <span className="msr" aria-hidden="true">keyboard_arrow_down</span>
                </button>
              </span>
            ) : null}
            {onFixAll && fixCount > 0 ? (
              <button
                type="button"
                className="axv-err-fix"
                onMouseDown={(e) => e.preventDefault()}
                onTouchStart={(e) => e.preventDefault()}
                onClick={onFixAll}
                title={fixTitle}
              >
                <span className="msr" aria-hidden="true">build</span>
                {tt("修复 {n} 处", { n: fixCount })}
              </button>
            ) : null}
            {/* M207：只看错误（从错误条/卡片里隐藏 warn 级风格建议） */}
            {errors && errors.some((e) => e.level === "warn") ? (
              <button
                type="button"
                className={"axv-errbar-only" + (onlyErr ? " axv-errbar-only-on" : "")}
                title={tt("隐藏「注意」级提示，只看「错误」")}
                onMouseDown={(e) => e.preventDefault()}
                onTouchStart={(e) => e.preventDefault()}
                onClick={() => setOnlyErr((v) => !v)}
              >
                <span className="msr" aria-hidden="true">{onlyErr ? "visibility" : "visibility_off"}</span>
                {tt("只看错误")}
              </button>
            ) : null}
          </div>

          {/* M202：问题卡片（点错误区域或行号槽弹出） */}
          {curDiag ? (() => {
            const hint = codeHint(curDiag.code, curDiag.message);
            // 合并修复：卡片自带 fix 优先，否则用 hint.fix 拼一个
            const mergedFix =
              curDiag.fix ??
              (hint?.fix
                ? { from: hint.fix.from, to: hint.fix.to, label: `${hint.fix.from} → ${hint.fix.to}` }
                : undefined);
            const diagForFix = mergedFix ? { ...curDiag, fix: mergedFix } : curDiag;
            return (
            <div className="axv-diagcard" role="dialog" aria-label={tt("问题详情")}>
              <div className="axv-diagcard-head">
                <span className={"axv-diagcard-sev axv-diagcard-sev-" + (curDiag.level === "error" ? "err" : "warn")}>
                  {curDiag.level === "error" ? tt("错误") : tt("注意")}
                </span>
                <span className="axv-diagcard-title">{curDiag.message}</span>
              </div>
              {hint ? (
                <div className="axv-diagcard-why">
                  <div className="axv-diagcard-whyrow">
                    <span className="axv-diagcard-label">{tt("为什么报")}</span>
                    <span className="axv-diagcard-body">{hint.why}</span>
                  </div>
                  <div className="axv-diagcard-whyrow">
                    <span className="axv-diagcard-label">{tt("怎么改")}</span>
                    <span className="axv-diagcard-body">{hint.how}</span>
                  </div>
                </div>
              ) : null}
              {mergedFix && onFixOne ? (
                <div className="axv-diagcard-actions">
                  <button
                    type="button"
                    className="axv-diagcard-fix"
                    onClick={() => onFixOne(diagForFix)}
                  >
                    <span className="msr" aria-hidden="true">build</span>
                    {tt("应用此修复")}
                  </button>
                </div>
              ) : null}
              <button
                type="button"
                className="axv-diagcard-close"
                onClick={() => setDiagIdx(-1)}
                title={tt("关闭")}
              >
                <span className="msr" aria-hidden="true">close</span>
              </button>
            </div>
            );
          })() : null}
        </div>
      )}

      <div className="axv-sym-bar" role="toolbar" aria-label={tt("常用符号")}>
        {onFormat ? (
          <button
            type="button"
            className="axv-sym-btn axv-sym-action"
            title={tt("重排缩进(保留注释)")}
            onMouseDown={(e) => e.preventDefault()}
            onTouchStart={(e) => e.preventDefault()}
            onClick={onFormat}
          >
            <span className="msr" aria-hidden="true">format_align_left</span>
          </button>
        ) : null}
        {lang === "java" && onDebugRun ? (
          <button
            type="button"
            className="axv-sym-btn axv-sym-action"
            title={tt("运行调试（设备端编译+动态执行，结果看下方调试日志）")}
            onMouseDown={(e) => e.preventDefault()}
            onTouchStart={(e) => e.preventDefault()}
            onClick={onDebugRun}
          >
            ▶ {tt("调试")}
          </button>
        ) : null}
        {(lang === "java" ? JAVA_SYMBOLS : SYMBOLS).map((s) => (
          <button
            key={s.label}
            type="button"
            className="axv-sym-btn"
            title={s.title || s.label}
            onMouseDown={(e) => e.preventDefault()}
            onTouchStart={(e) => e.preventDefault()}
            onClick={() => insertSnippet(s.insert, s.back || 0)}
          >
            {s.label}
          </button>
        ))}
      </div>
    </div>
  );
}
