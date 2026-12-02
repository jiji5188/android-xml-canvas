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
