// lib/xml/code-sel-menu.ts — M535：代码编辑区「复制/粘贴」菜单的弹出规则（纯逻辑，可单测）
//
// 演进：
//   M404 pointerdown 450ms 弹 → 拖选时菜单盖住正文（用户抱怨）
//   M470 改成「选完松手才弹」→ 靠 pointerdown/up 状态机 + 三种延迟（60/350/800ms）
//   M511/M513 又加了长按挂起、pointerup 兜底、鼠标/触摸分流
//   → 这些全是「选区状态」的代理，会误判：拖手柄、拖到编辑器外松手、个别 WebView 收不到 pointerup。
//
// M535 起：**选区是唯一真相**。
//   ① 选区变化只做两件事：隐藏旧菜单、记录「长按后等到的选区」；
//   ② 弹出只由两个显式动作触发：
//        a. 点选区内的文字（触摸设备；桌面是右键）
//        b. 右键 / 长按（contextmenu）
//   ③ 无选区时右键/长按 → 通用菜单（粘贴/全选/查找）；
//   ④ 程序自己改选区（全选/粘贴）→ 不触发任何弹出。
// 不再猜测「手指是否松开」，也不需要多套延迟。

export interface SelMenuGate {
  /** 当前选区是否为空（无选区） */
  selectionEmpty: boolean;
  /** 菜单是否已经打开 */
  menuOpen: boolean;
  /** 本次选区变化是否由程序自身触发（全选/粘贴等），需要跳过 */
  suppressed: boolean;
}

/** 是否允许弹出「复制/粘贴」菜单（选区非空、无菜单、非程序选区） */
export function shouldOpenSelMenu(g: SelMenuGate): boolean {
  if (g.selectionEmpty) return false;
  if (g.menuOpen) return false;
  if (g.suppressed) return false;
  return true;
}

/** 点击位置是否落在选区里（含端点，空选区恒 false） */
export function isPosInSelection(pos: number | null, from: number, to: number): boolean {
  if (pos == null) return false;
  if (from === to) return false;
  const lo = Math.min(from, to);
  const hi = Math.max(from, to);
  return pos >= lo && pos <= hi;
}

/** 触摸设备长按（contextmenu）后，等原生选区就绪的最长时间；超时按「无选区」给通用菜单 */
export const SEL_MENU_SELECTION_WAIT_MS = 260;

/** M511：选区变化过程中是否应该先把已打开的菜单藏起来（拖手柄/正改选区） */
export function shouldHideMenuOnSelChange(g: { menuOpen: boolean; suppressed: boolean }): boolean {
  if (g.suppressed) return false; // 程序自身改选区（全选/粘贴）不动菜单
  return g.menuOpen;
}
