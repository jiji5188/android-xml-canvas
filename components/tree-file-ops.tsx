// components/tree-file-ops.ts — M524：文件操作机制（长按菜单 + 新建/重命名/删除/复制/移动/填图标）
//
// 从 LazyTreeInner 原样抽出来的那一套（M46/M46b/M101/M493），给「面包屑单层浏览」
// （BreadcrumbTree）复用；LazyTreeInner 保留自己那份不动（jsdom 测试挂着它，不冒回归风险）。
// 树自己管的东西（目录缓存 kids / 展开态 open / res 分组）通过参数注入：
//   refreshDirs  —— 写操作完，重读受影响的层
//   ensureOpen   —— 写操作完，确保某目录展开（面包屑视图忽略）
//   takenNames   —— 某目录已用名字（新建/重命名查重，来自树自己的缓存）
//   findDrawableXml —— M180「填图标」找 res/drawable* 的 xml（树从自己缓存找）

import { useRef, useState, type ReactNode, type PointerEvent as RPointerEvent, type MouseEvent as RMouseEvent } from "react";
import { useEffect, useMemo } from "react";
import type { ProjectSource, BrowseEntry } from "@/lib/xml/project-browse";
import { isImageName, isIconDirRel, readEntryImageUrl } from "@/lib/xml/project-browse";
import { resOpenAction } from "@/lib/xml/resource-open";
import type { ResourceExtras } from "@/lib/xml/resdir";
import type { FileOpsCtx } from "@/lib/xml/file-ops";
import {
  checkNameExists,
  copyEntry,
  createEntry,
  deleteEntry,
  listNames,
  moveEntry,
  renameEntry,
  suggestUniqueName,
} from "@/lib/xml/file-ops";
import { entryTemplate } from "@/lib/xml/entry-template";
import {
  ConfirmDialog,
  MessageDialog,
  NewEntryDialog,
  Overlay,
  RenameDialog,
  TreeFileMenu,
  type MenuAction,
  type TreeNodeRef,
} from "@/components/TreeFileMenu";
import { t as tt } from "@/lib/i18n-src";
import { resSearchMatches } from "@/lib/xml/res-search";

/** M101：资源路径 → 引用符号（如 `res/drawable/bg_card.xml` → `drawable/bg_card`）。查不出返回 null。 */
export function resSymbolOf(rel: string): string | null {
  const m = /\/res\/(layout|drawable|mipmap|values|raw|font|anim|animator|menu|xml|color|interpolator|transition|navigation)[^/]*\/([^/]+)$/.exec(rel);
  if (!m) return null;
  const type = m[1];
  const name = m[2];
  if (type === "values") return null;
  return `${type}/${name.replace(/\.[^.]+$/, "")}`;
}

/** M30c：点击分流——drawable/mipmap 里的 xml 走绘制编辑器/图片预览，其余交给 onOpenEntry */
export async function openEntryRouted(
  source: ProjectSource,
  extras: ResourceExtras | null,
  onOpenDrawable: (rel: string, name: string, xml: string) => void,
  onPreviewImage: (rel: string, name: string, url: string) => void,
  onOpenEntry: (e: BrowseEntry) => void,
  e: BrowseEntry,
): Promise<void> {
  // M31h：图片（png/webp/jpg…）直接当图片预览，不去读成文本
  if (isImageName(e.name)) {
    const url = await readEntryImageUrl(e);
    if (url) {
      onPreviewImage(e.rel, e.name.replace(/\.[^.]+$/, ""), url);
      return;
    }
  }
  if (isIconDirRel(e.rel)) {
    const text = await source.readText(e.rel);
    if (text) {
      const action = resOpenAction(e.rel, text, extras);
      if (action.kind === "drawable") {
        onOpenDrawable(e.rel, action.name, action.xml);
        return;
      }
      if (action.kind === "image" || action.kind === "vector") {
        onPreviewImage(e.rel, action.name, action.url);
        return;
      }
    }
  }
  onOpenEntry(e);
}

export type TreeDlg =
  | { kind: "new"; target: TreeNodeRef }
  | { kind: "rename"; target: TreeNodeRef }
  | { kind: "delete"; target: TreeNodeRef }
  | {
      kind: "conflict";
      title: string;
      desc: string;
      initial: string;
      taken: Set<string>;
      node: TreeNodeRef;
      parentRel: string;
      action: "move" | "paste";
    }
  | { kind: "msg"; title: string; text: string }
  | null;

export interface TreeFileOpsArgs {
  source: ProjectSource;
  fileOps: FileOpsCtx | null;
  onFilesChanged?: () => void;
  checkDeleteImpact?: (
    symbol: string,
  ) => Promise<{ count: number; samples: { rel: string; line: number }[] } | null>;
  onRenameResource?: (oldRel: string, newName: string) => Promise<{ ok: boolean; msg: string }>;
  onFillIconAttr?: (attr: string, resourceName: string, vectorXml: string) => void;
  /** 写操作完 → 重读受影响层（树更新自己缓存；面包屑视图刷当前层） */
  refreshDirs: (rels: string[]) => Promise<void>;
  /** 写操作完 → 确保目录展开（面包屑视图忽略） */
  ensureOpen?: (rels: string[]) => void;
  /** 某目录已用名字（同步，来自树自己的缓存）；拿不准给空集（弹窗只做预筛，落地前还会 checkNameExists） */
  takenNames: (parentRel: string) => Set<string>;
  /** M180「填图标」：找 res/drawable*|mipmap* 里叫 name 的 xml；没有给 ""（图片资源不带 xml 正文） */
  findDrawableXml?: (name: string) => Promise<string>;
}

export interface TreeFileOps {
  menu: { x: number; y: number; target: TreeNodeRef } | null;
  dlg: TreeDlg;
  busy: boolean;
  moving: { node: TreeNodeRef; target: string | null } | null;
  dropHover: string | null;
  canMenu: boolean;
  beginPress: (e: RPointerEvent, node: TreeNodeRef) => void;
  movePress: (e: RPointerEvent) => void;
  onContextMenu: (e: RMouseEvent, node: TreeNodeRef) => void;
  /** 行 onClick 时调：返回 true = 这次点击是菜单补发的，要吞掉 */
  consumeClickSuppression: () => boolean;
  runAction: (a: MenuAction) => void;
  beginDrag: (e: RPointerEvent, node: TreeNodeRef) => void;
  confirmMove: () => Promise<void>;
  cancelMove: () => void;
  /** 挂到 Overlay 的菜单 + 全部弹窗（直接渲染返回值即可） */
  overlays: ReactNode;
  /** 移动模式的顶部操作条 */
  moveBar: ReactNode;
  /** busy 提示 */
  busyHint: ReactNode;
}

export function useTreeFileOps(args: TreeFileOpsArgs): TreeFileOps {
  const { source, fileOps } = args;

  const [menu, setMenu] = useState<{ x: number; y: number; target: TreeNodeRef } | null>(null);
  const [dlg, setDlg] = useState<TreeDlg>(null);
  const [busy, setBusy] = useState(false);
  /** 复制标记（M46） */
  const [clipboard, setClipboard] = useState<TreeNodeRef | null>(null);
  /** M46b：移动模式 —— target 为目标父目录（null = 还没选位置） */
  const [moving, setMoving] = useState<{ node: TreeNodeRef; target: string | null } | null>(null);
  const [dropHover, setDropHover] = useState<string | null>(null);
  /** M101：删除确认框里的“影响面”查询结果（null = 还在查/不适用） */
  const [deleteImpact, setDeleteImpact] = useState<{ count: number; samples: { rel: string; line: number }[] } | null>(null);
  const dragRef = useRef<{ id: number; node: TreeNodeRef; moved: boolean } | null>(null);

  const parentOfRel = (rel: string) => (rel.includes("/") ? rel.slice(0, rel.lastIndexOf("/")) : "");

  const canMenu = !!fileOps || !!args.onFillIconAttr;

  /* ---- 长按 / 右键 → 菜单（M492：补发 click 只屏蔽 500ms） ---- */
  const pressRef = useRef<{ timer: number | null; x: number; y: number; moved: boolean }>({
    timer: null,
    x: 0,
    y: 0,
    moved: false,
  });
  const suppressClick = useRef(false);

  const cancelPress = () => {
    const st = pressRef.current;
    if (st.timer != null) {
      window.clearTimeout(st.timer);
      st.timer = null;
    }
  };

  const beginPress = (e: RPointerEvent, node: TreeNodeRef) => {
    if (!canMenu || moving) return;
    if (e.button === 2) {
      e.preventDefault();
      suppressClick.current = true;
      window.setTimeout(() => {
        suppressClick.current = false;
      }, 500);
      setMenu({ x: e.clientX, y: e.clientY, target: node });
      return;
    }
    if (e.pointerType === "mouse" && e.button !== 0) return;
    const st = pressRef.current;
    cancelPress();
    st.x = e.clientX;
    st.y = e.clientY;
    st.moved = false;
    st.timer = window.setTimeout(() => {
      st.timer = null;
      if (st.moved) return;
      suppressClick.current = true;
      window.setTimeout(() => {
        suppressClick.current = false;
      }, 500);
      setMenu({ x: st.x, y: st.y, target: node });
    }, 450);
    // ⚠ 手机 WebView 长按后自身会派 pointercancel → 抬起/取消挂 window，cancel 不清定时器
    window.addEventListener("pointerup", cancelPress, { once: true });
  };

  const movePress = (e: RPointerEvent) => {
    const st = pressRef.current;
    if (st.timer == null) return;
    if (Math.abs(e.clientX - st.x) > 8 || Math.abs(e.clientY - st.y) > 8) {
      st.moved = true;
      cancelPress();
    }
  };

  const onContextMenu = (e: RMouseEvent, node: TreeNodeRef) => {
    if (!canMenu || moving) return;
    e.preventDefault();
    setMenu({ x: e.clientX, y: e.clientY, target: node });
  };

  const consumeClickSuppression = () => {
    if (suppressClick.current) {
      suppressClick.current = false;
      return true;
    }
    return false;
  };

  /* ---- M180：把选中的 drawable 直接填给当前选中控件的 src ---- */
  const doFill = async (symbol: string) => {
    if (!args.onFillIconAttr) return;
    const name = symbol.includes("/") ? symbol.slice(symbol.lastIndexOf("/") + 1) : symbol;
    let xml = "";
    try {
      xml = (await args.findDrawableXml?.(name)) ?? "";
    } catch {
      xml = "";
    }
    args.onFillIconAttr("src", name, xml);
    setDlg({
      kind: "msg",
      title: tt("已填入"),
      text: xml ? tt("已把 @drawable/{name} 填给选中控件的 src", { name }) : tt("已把 @drawable/{name} 填给选中控件的 src（图片资源不带 xml 正文）", { name }),
    });
  };

  const runAction = (a: MenuAction) => {
    const target = menu?.target;
    setMenu(null);
    if (!target) return;
    if (a === "new") return setDlg({ kind: "new", target });
    if (a === "rename") return setDlg({ kind: "rename", target });
    if (a === "delete") {
      setDlg({ kind: "delete", target });
      setDeleteImpact(null);
      const sym = resSymbolOf(target.rel);
      if (sym && args.checkDeleteImpact) {
        void args.checkDeleteImpact(sym).then((r) => setDeleteImpact(r)).catch(() => setDeleteImpact(null));
      }
      return;
    }
    if (a === "fill") void doFill(resSymbolOf(target.rel) || target.name.replace(/\.[^.]+$/, ""));
    if (a === "copy") {
      setClipboard(target);
      setDlg({ kind: "msg", title: tt("已复制"), text: tt("已复制「{name}」，到目标位置长按选「粘贴」。", { name: target.name }) });
      return;
    }
    if (a === "move") {
      setMoving({ node: target, target: null });
      return;
    }
    if (a === "paste") void doPaste(target);
  };

  /* ================= M46b：粘贴（含同名冲突引导改名） ================= */
  const parentTargetOf = (t: TreeNodeRef) => (t.isDir ? t.rel : parentOfRel(t.rel));

  const doPaste = async (target: TreeNodeRef) => {
    if (!fileOps || !clipboard) return;
    const parent = parentTargetOf(target);
    if (clipboard.isDir && (parent === clipboard.rel || parent.startsWith(clipboard.rel + "/"))) {
      setDlg({ kind: "msg", title: tt("不能粘贴"), text: tt("目标位置在源目录内部。") });
      return;
    }
    setBusy(true);
    const exists = await checkNameExists(fileOps, parent, clipboard.name);
    setBusy(false);
    if (exists) {
      const names = await listNames(fileOps, parent);
      setDlg({
        kind: "conflict",
        title: tt("同名冲突"),
        desc: tt("{parent} 下已有「{name}」，请改名后再粘贴", { parent: parent || tt("项目根"), name: clipboard.name }),
        initial: suggestUniqueName(clipboard.name, new Set(names)),
        taken: new Set(names),
        node: clipboard,
        parentRel: parent,
        action: "paste",
      });
      return;
    }
    const r = await copyEntry(fileOps, clipboard.rel, parent);
    if (!r.ok) {
      setDlg({ kind: "msg", title: tt("粘贴失败"), text: reasonText(r.reason) });
      return;
    }
    if (parent) args.ensureOpen?.([parent]);
    await args.refreshDirs([parent]);
    args.onFilesChanged?.();
    setClipboard(null);
    setDlg({ kind: "msg", title: tt("已粘贴"), text: tt("已复制到 {parent}/", { parent: parent || tt("项目根") }) });
  };

  const doConflict = async (newName: string) => {
    if (!fileOps || dlg?.kind !== "conflict") return;
    const d = dlg;
    setDlg(null);
    setBusy(true);
    const r =
      d.action === "move"
        ? await moveEntry(fileOps, d.node.rel, d.parentRel, newName)
        : await copyEntry(fileOps, d.node.rel, d.parentRel, newName);
    setBusy(false);
    if (!r.ok) {
      setDlg({ kind: "msg", title: tt(d.action === "move" ? "移动失败" : "粘贴失败"), text: reasonText(r.reason) });
      return;
    }
    args.ensureOpen?.(d.action === "move" ? [d.parentRel] : [d.parentRel]);
    await args.refreshDirs([d.parentRel]);
    args.onFilesChanged?.();
    if (d.action === "move") {
      await args.refreshDirs([parentOfRel(d.node.rel)]);
      args.onFilesChanged?.();
      setMoving(null);
    } else {
      setClipboard(null);
      setDlg({ kind: "msg", title: tt("已粘贴"), text: tt("已复制为 {name}", { name: newName }) });
    }
  };

  const reasonText = (r?: string) => (r === "web" ? tt("网页版不支持这个操作，请用 APK。") : r || tt("未知错误"));

  /* ================= M46b：移动（拖拽图标 → 选目标 → 确定） ================= */
  const beginDrag = (e: RPointerEvent, node: TreeNodeRef) => {
    if (!moving) return;
    e.stopPropagation();
    e.preventDefault();
    const id = e.pointerId;
    dragRef.current = { id, node, moved: false };
    const onMove = (ev: PointerEvent) => {
      if (ev.pointerId !== id) return;
      if (dragRef.current) dragRef.current.moved = true;
      const hit = rowAtPoint(ev.clientX, ev.clientY);
      setDropHover(hit ? (hit.isDir ? hit.rel : parentOfRel(hit.rel)) : "");
    };
    const onUp = (ev: PointerEvent) => {
      if (ev.pointerId !== id) return;
      window.removeEventListener("pointermove", onMove);
      window.removeEventListener("pointerup", onUp);
      window.removeEventListener("pointercancel", onUp);
      const hit = rowAtPoint(ev.clientX, ev.clientY);
      const parent = hit ? (hit.isDir ? hit.rel : parentOfRel(hit.rel)) : "";
      setDropHover(null);
      dragRef.current = null;
      setMoving((prev) => (prev ? { ...prev, target: parent } : prev));
    };
    window.addEventListener("pointermove", onMove);
    window.addEventListener("pointerup", onUp);
    window.addEventListener("pointercancel", onUp);
  };

  /** 找指针下的行 → {rel,isDir}；落在树容器空白 → 项目根("")；不在树里 → null */
  const rowAtPoint = (x: number, y: number): TreeNodeRef | null => {
    const el = document.elementFromPoint(x, y) as HTMLElement | null;
    const row = el?.closest?.("[data-treerel]") as HTMLElement | null;
    if (row) {
      return {
        rel: row.getAttribute("data-treerel") || "",
        name: row.getAttribute("data-treename") || "",
        isDir: row.getAttribute("data-treedir") === "1",
      };
    }
    const list = document.querySelector(".axv-proj-tree");
    if (list) {
      const r = list.getBoundingClientRect();
      if (x >= r.left && x <= r.right && y >= r.top && y <= r.bottom) {
        return { rel: "", name: "", isDir: true };
      }
    }
    return null;
  };

  const confirmMove = async () => {
    if (!fileOps || !moving || moving.target == null) return;
    const { node, target } = moving;
    const srcParent = parentOfRel(node.rel);
    if (target === srcParent) {
      setMoving(null);
      return;
    }
    if (node.isDir && (target === node.rel || target.startsWith(node.rel + "/"))) {
      setDlg({ kind: "msg", title: tt("不能移动"), text: tt("目标位置在该目录内部。") });
      return;
    }
    setBusy(true);
    const exists = await checkNameExists(fileOps, target, node.name);
    if (exists) {
      const names = await listNames(fileOps, target);
      setBusy(false);
      setDlg({
        kind: "conflict",
        title: tt("同名冲突"),
        desc: tt("{parent} 下已有「{name}」，请改名后再移动", { parent: target || tt("项目根"), name: node.name }),
        initial: suggestUniqueName(node.name, new Set(names)),
        taken: new Set(names),
        node,
        parentRel: target,
        action: "move",
      });
      return;
    }
    const r = await moveEntry(fileOps, node.rel, target);
    setBusy(false);
    if (!r.ok) {
      setDlg({ kind: "msg", title: tt("移动失败"), text: reasonText(r.reason) });
      return;
    }
    setMoving(null);
    args.ensureOpen?.([target]);
    await args.refreshDirs([target, srcParent]);
    args.onFilesChanged?.();
  };

  const cancelMove = () => {
    setMoving(null);
    setDropHover(null);
    dragRef.current = null;
  };

  const doCreate = async (o: { name: string; isDir: boolean; parentRel: string }) => {
    if (!fileOps) return;
    setDlg(null);
    setBusy(true);
    const content = o.isDir ? undefined : entryTemplate(o.name, o.parentRel) ?? undefined;
    const r = await createEntry(fileOps, { ...o, content });
    setBusy(false);
    if (!r.ok) {
      setDlg({ kind: "msg", title: tt("创建失败"), text: reasonText(r.reason) });
      return;
    }
    if (o.parentRel) args.ensureOpen?.([o.parentRel]);
    await args.refreshDirs([o.parentRel]);
    args.onFilesChanged?.();
  };

  const doRename = async (newName: string) => {
    const target = dlg?.kind === "rename" ? dlg.target : null;
    if (!fileOps || !target) return;
    setDlg(null);
    setBusy(true);
    const r = await renameEntry(fileOps, target.rel, newName);
    setBusy(false);
    if (!r.ok) {
      setDlg({ kind: "msg", title: tt("重命名失败"), text: reasonText(r.reason) });
      return;
    }
    if (args.onRenameResource && /(^|\/)res\//.test(target.rel)) {
      const rr = await args.onRenameResource(target.rel, newName);
      if (!rr.ok && rr.msg) {
        setDlg({ kind: "msg", title: tt("已重命名，但引用同步失败"), text: rr.msg });
        await args.refreshDirs([parentOfRel(target.rel)]);
        args.onFilesChanged?.();
        return;
      }
      if (rr.msg) setDlg({ kind: "msg", title: tt("已重命名"), text: rr.msg });
    }
    await args.refreshDirs([parentOfRel(target.rel)]);
    args.onFilesChanged?.();
  };

  const doDelete = async () => {
    const target = dlg?.kind === "delete" ? dlg.target : null;
    if (!fileOps || !target) return;
    setDlg(null);
    setDeleteImpact(null);
    setBusy(true);
    const r = await deleteEntry(fileOps, target.rel, target.isDir);
    setBusy(false);
    if (!r.ok) {
      setDlg({ kind: "msg", title: tt("删除失败"), text: reasonText(r.reason) });
      return;
    }
    await args.refreshDirs([parentOfRel(target.rel)]);
    args.onFilesChanged?.();
  };

  /* ---- 弹窗 + 菜单（M46c：挂到 .axv-main 下的 Overlay） ---- */
  const closeDlg = () => setDlg(null);
  const overlays = (
    <Overlay>
      <>
        {menu ? (
          <TreeFileMenu
            x={menu.x}
            y={menu.y}
            target={menu.target}
            canWrite={!!fileOps && fileOps.backend === "native"}
            hasClipboard={!!clipboard}
            canFill={!!args.onFillIconAttr && !menu.target.isDir && /(^|\/)res\/(drawable|mipmap)/.test(menu.target.rel)}
            onAction={runAction}
            onClose={() => setMenu(null)}
          />
        ) : null}

        {dlg?.kind === "new" ? (
          <NewEntryDialog
            target={dlg.target}
            takenNames={args.takenNames(dlg.target.isDir && dlg.target.rel ? dlg.target.rel : parentOfRel(dlg.target.rel))}
            onSubmit={(o) => void doCreate(o)}
            onClose={closeDlg}
          />
        ) : null}

        {dlg?.kind === "rename" ? (
          <RenameDialog
            target={dlg.target}
            takenNames={args.takenNames(parentOfRel(dlg.target.rel))}
            onSubmit={(n) => void doRename(n)}
            onClose={closeDlg}
          />
        ) : null}

        {dlg?.kind === "delete" ? (
          <ConfirmDialog
            title={tt("删除")}
            text={tt("确定删除「{name}」？{isDir}此操作不可撤销。", { name: dlg.target.name, isDir: dlg.target.isDir ? tt("目录及其内容将被递归删除，") : "" })}
            detail={
              deleteImpact === null
                ? undefined
                : deleteImpact.count > 0
                  ? tt("⚠ 被 {n} 处引用：{samples}", { n: deleteImpact.count, samples: deleteImpact.samples.map((s) => s.rel + (s.line > 1 ? ":" + s.line : "")).join("、") + (deleteImpact.count > deleteImpact.samples.length ? " …" : "") })
                  : tt("（项目里没找到引用）")
            }
            danger
            onOk={() => void doDelete()}
            onClose={closeDlg}
          />
        ) : null}

        {dlg?.kind === "msg" ? <MessageDialog title={dlg.title} text={dlg.text} onClose={closeDlg} /> : null}

        {dlg?.kind === "conflict" ? (
          <RenameDialog
            title={dlg.title}
            initial={dlg.initial}
            desc={dlg.desc}
            submitLabel={dlg.action === "move" ? tt("移动") : tt("粘贴")}
            takenNames={dlg.taken}
            onSubmit={(n) => void doConflict(n)}
            onClose={closeDlg}
          />
        ) : null}
      </>
    </Overlay>
  );

  const moveBar = moving ? (
    <div className="axv-move-bar">
      <span className="axv-move-tip">
        {moving.target == null
          ? tt("拖「{name}」到目标目录", { name: moving.node.name })
          : tt("将移动到：{target}/", { target: moving.target || tt("项目根") })}
      </span>
      <button className="axv-btn" onClick={() => void confirmMove()} disabled={moving.target == null}>
        {tt("确定")}
      </button>
      <button className="axv-btn axv-ghost" onClick={cancelMove}>
        {tt("取消")}
      </button>
    </div>
  ) : null;

  const busyHint = busy ? <div className="axv-ws-hint">{tt("正在处理…")}</div> : null;

  return {
    menu,
    dlg,
    busy,
    moving,
    dropHover,
    canMenu,
    beginPress,
    movePress,
    onContextMenu,
    consumeClickSuppression,
    runAction,
    beginDrag,
    confirmMove,
    cancelMove,
    overlays,
    moveBar,
    busyHint,
  };
}

/* ---------------- M180：项目内搜索（递归扫盘一次 + 本地过滤），两棵共用 ---------------- */

const MAX_SCAN = 900;

export function useProjectScan(source: ProjectSource, rev: number, lister: (rel: string) => Promise<BrowseEntry[]>) {
  const [resQuery, setResQuery] = useState("");
  const [scanAll, setScanAll] = useState<Array<{ rel: string; name: string; isDir: boolean }> | null>(null);
  const [scanBusy, setScanBusy] = useState(false);

  /** 刷新时代（rev 变）才让搜索缓存失效；不能看 source 对象引用，否则每帧都清空 */
  const scanRevRef = useRef(rev);
  useEffect(() => {
    if (scanRevRef.current !== rev) {
      scanRevRef.current = rev;
      setScanAll(null);
    }
  }, [rev]);

  const scanTree = async () => {
    if (scanBusy) return;
    if (scanAll) return;
    setScanBusy(true);
    const out: Array<{ rel: string; name: string; isDir: boolean }> = [];
    const walk = async (rel: string, depth: number): Promise<void> => {
      if (depth > 9 || out.length >= MAX_SCAN) return;
      const items = await lister(rel);
      for (const it of items) {
        if (out.length >= MAX_SCAN) return;
        out.push({ rel: it.rel, name: it.name, isDir: it.kind === "dir" });
        if (it.kind === "dir") await walk(it.rel, depth + 1);
      }
    };
    await walk("", 0);
    setScanAll(out);
    setScanBusy(false);
  };

  const searchHits = useMemo(
    () => (resQuery.trim() && scanAll ? resSearchMatches(scanAll, resQuery, 200) : []),
    [resQuery, scanAll],
  );

  return { resQuery, setResQuery, scanBusy, scanTree, searchHits };
}
