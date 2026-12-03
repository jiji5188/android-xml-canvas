// lib/xml/color-sel.ts - M512：长按菜单「颜色选择器」判定（纯逻辑，可单测）
//
// 用户 2026-12-02 10:33：「菜单中加入颜色选择器菜单项，如果选中的文字是颜色部分才显示」
// —— 选中的是 Android hex 颜色字面量（#RGB / #ARGB / #RRGGBB / #AARRGGBB）时，
// 长按菜单里多一项「颜色选择器」，点开调色板，确认后原位替换选中文本。

/** Android 支持的 hex 颜色位数：3(#RGB) / 4(#ARGB) / 6(#RRGGBB) / 8(#AARRGGBB) */
const HEX_LENS = [3, 4, 6, 8];

/**
 * 选中文本是否是一个 hex 颜色字面量。
 * 返回去掉首尾空白的颜色串（保留原大小写），不是颜色返回 null。
 * 只认 # 开头的 hex 字面量；@color/xxx 这类资源引用不弹（没有字面色可调）。
 */
export function matchHexColorText(t: string): string | null {
  const s = (t || "").trim();
  if (!s.startsWith("#")) return null;
  const hex = s.slice(1);
  if (!hex.length || !/^[0-9a-fA-F]+$/.test(hex)) return null;
  if (!HEX_LENS.includes(hex.length)) return null;
  return s;
}

/** M513b：Android 长按选词常把选区弄得「不纯」（少个 #、多上相邻标签字符）；
 * 在选中文本里找第一个 hex 颜色 token（带在选区内的偏移），命中即可弹「颜色选择器」，
 * 替换时只替换命中的 token，不碰选区里的其它内容。
 *
 * M537：安卓原生长按选区常把 `#` 留在选区外面（前一个字符），
 * 选区内找不到 `#` 开头 token 时回退：取选区前一个字符，若它是 `#` 且紧随的 hex 串
 * 落在选区内，则把 `#` 也纳入 token（from 前移 1），替换时一并覆盖 */
export function findHexColorInText(
  t: string,
  prevChar?: string,
): { value: string; from: number; to: number } | null {
  const s = t || "";
  const re = /#(?:[0-9A-Fa-f]{3}|[0-9A-Fa-f]{4}|[0-9A-Fa-f]{6}|[0-9A-Fa-f]{8})(?![0-9A-Fa-f])/g;
  const m = re.exec(s);
  if (m) return { value: m[0], from: m.index, to: m.index + m[0].length };
  // M537：选区内无 # 开头 token → 看前一个字符是不是 #
  if (prevChar !== "#" || !s) return null;
  const re2 = /^(?:[0-9A-Fa-f]{3}|[0-9A-Fa-f]{4}|[0-9A-Fa-f]{6}|[0-9A-Fa-f]{8})(?![0-9A-Fa-f])/;
  const m2 = re2.exec(s);
  if (!m2) return null;
  const tokenLen = m2[0].length + 1; // +1 for the #
  return { value: "#" + m2[0], from: -1, to: tokenLen }; // from=-1 表示含选区前 1 字符
}
