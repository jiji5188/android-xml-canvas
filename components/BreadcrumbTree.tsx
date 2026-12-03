// components/BreadcrumbTree.tsx — M524：面包屑 + 单层浏览的项目文件面板（替代「全部」里的递归树）
//
// 手机上递归树缩进太深、点不准 → 改成：顶部面包屑（项目名 > 一级 > 二级 …），
// 下面只列当前目录的一层（目录在前、文件在后，不缩进）。点目录下行，点面包屑回上级。
// 文件不再按扩展名过滤（listChildrenAll：所有文件都列；目录只跳 .git/.gradle 等核心系统目录）。
// 长按/右键文件操作走 useTreeFileOps（与 LazyTree 同一套机制）。

import { memo, useCallback, useEffect, useRef, useState, type ReactNode } from "react";
import type { ProjectSource, BrowseEntry } from "@/lib/xml/project-browse";
import { isIconDirRel, isImageName, resDirDescription, describeFile } from "@/lib/xml/project-browse";
import { groupResDirs, resSearchMatches } from "@/lib/xml/res-search";
import type { ResourceExtras } from "@/lib/xml/resdir";
import type { FileOpsCtx } from "@/lib/xml/file-ops";
import { t as tt } from "@/lib/i18n-src";
import {
  useTreeFileOps,
  useProjectScan,
  openEntryRouted,
  resSymbolOf,
} from "@/components/tree-file-ops";
import type { TreeNodeRef } from "@/components/TreeFileMenu";
import { TreeRowIcon } from "@/components/TreeRowIcon";

export interface BreadcrumbTreeProps {
  source: ProjectSource;
  rev: number;
  /** 当前打开的文件名（高亮用） */
  currentFileName: string;
  /** 当前文件在项目内的相对路径（定位到所在目录用） */
  currentRel?: string | null;
  /** 面包屑第一段：项目名 */
  rootLabel: string;
  onOpenEntry: (e: BrowseEntry) => void;
  /** M30c：合并资源树的点击行为——drawable/mipmap 里的 xml 走绘制编辑器 / 图片预览 */
  extras: ResourceExtras | null;
  onOpenDrawable: (rel: string, name: string, xml: string) => void;
  onPreviewImage: (rel: string, name: string, url: string) => void;
  /** 文件操作（null = 不支持写，不绑长按） */
  fileOps?: FileOpsCtx | null;
  onFilesChanged?: () => void;
  checkDeleteImpact?: (
    symbol: string,
  ) => Promise<{ count: number; samples: { rel: string; line: number }[] } | null>;
  onRenameResource?: (oldRel: string, newName: string) => Promise<{ ok: boolean; msg: string }>;
  onFillIconAttr?: (attr: string, resourceName: string, vectorXml: string) => void;
}

type LoadState = BrowseEntry[] | "loading";

function parentOfRel(rel: string): string {
  return rel.includes("/") ? rel.slice(0, rel.lastIndexOf("/")) : "";
}

export function BreadcrumbTreeInner(props: BreadcrumbTreeProps) {
  const { source, rev, currentFileName, currentRel, rootLabel, extras, fileOps } = props;
  const [cwd, setCwd] = useState("");
  const [items, setItems] = useState<LoadState>("loading");
  const listRef = useRef<HTMLUListElement>(null);

  /** 不过滤列一层（旧源没有 listChildrenAll 时退回 listChildren） */
  const lister = useCallback(
    (rel: string) => (source.listChildrenAll ? source.listChildrenAll(rel) : source.listChildren(rel)),
    [source],
  );

  /** 换项目（source 引用变）→ 回根 */
  const lastSrcRef = useRef<unknown>(null);
  useEffect(() => {
    if (lastSrcRef.current !== source) {
      lastSrcRef.current = source;
      setCwd("");
    }
  }, [source]);

  const load = useCallback(
    async (rel: string) => {
      setItems((prev) => (prev === "loading" ? prev : "loading"));
      const its = await lister(rel);
      setItems(its);
    },
    [lister],
  );

  useEffect(() => {
    let alive = true;
    setItems("loading");
    lister(cwd).then((its) => {
      if (alive) setItems(its);
    });
    return () => {
      alive = false;
    };
  }, [cwd, rev, lister]);

  /** 当前文件在别的目录 → 自动进它的所在目录（让那一行看得见） */
  useEffect(() => {
    if (!currentRel) return;
    const p = parentOfRel(currentRel);
    setCwd((prev) => (prev === p ? prev : p));
  }, [currentRel, source]);

  /** 定位当前文件行（滚到可见位置，不抢焦点） */
  useEffect(() => {
    const ul = listRef.current;
    if (!ul || !currentRel) return;
    const rows = Array.from(ul.querySelectorAll("[data-treerel]"));
    const hit = rows.find((el) => el.getAttribute("data-treerel") === currentRel);
    if (!hit) return;
    // jsdom 没有 scrollIntoView（测试环境），有就滚
    if (typeof (hit as HTMLElement).scrollIntoView === "function") {
      (hit as HTMLElement).scrollIntoView({ block: "center" });
    }
  }, [currentRel, items]);

  /** 写操作完 → 刷当前层（删掉了当前目录本身 → 退回上级） */
  const refreshDirs = useCallback(
    async (rels: string[]) => {
      if (rels.includes(cwd)) {
        const back = parentOfRel(cwd);
        setItems("loading");
        const its = await lister(back);
        setItems(its);
        if (back !== cwd) setCwd((prev) => (prev === cwd ? back : prev));
        return;
      }
      const affected = rels.some((r) => cwd === r || cwd.startsWith(r ? r + "/" : ""));
      if (affected) {
        setItems("loading");
        const its = await lister(cwd);
        setItems(its);
      }
    },
    [cwd, lister],
  );

  /** 面包屑没有「展开态」：写操作影响的是当前层，refreshDirs 已经刷过；这里什么都不做 */
  const ensureOpen = useCallback((_rels: string[]) => {}, []);

  const namesRef = useRef<Set<string>>(new Set());
  useEffect(() => {
    namesRef.current = Array.isArray(items) ? new Set(items.map((x) => x.name)) : new Set();
  }, [items]);
  const takenNames = useCallback((parentRel: string) => {
    return parentRel === cwd ? namesRef.current : new Set<string>();
  }, [cwd]);

  /** M180 填图标：当前目录在 res/drawable*|mipmap* 下就找同层同名 xml，否则 ""（图片资源不带 xml 正文） */
  const findDrawableXml = useCallback(
    async (name: string) => {
      const its = Array.isArray(items) ? items : [];
      const hit = its.find((it) => it.kind === "file" && it.name.replace(/\.[^.]+$/, "") === name && /(^|\/)res\/(drawable|mipmap)/.test(it.rel));
      if (!hit) return "";
      return (await source.readText(hit.rel)) || "";
    },
    [items, source],
  );

  const ops = useTreeFileOps({
    source,
    fileOps: fileOps ?? null,
    onFilesChanged: props.onFilesChanged,
    checkDeleteImpact: props.checkDeleteImpact,
    onRenameResource: props.onRenameResource,
    onFillIconAttr: props.onFillIconAttr,
    refreshDirs,
    ensureOpen,
    takenNames,
    findDrawableXml,
  });

  /** M30c 点击分流 */
  const openEntry = useCallback(
    (e: BrowseEntry) => {
      void openEntryRouted(source, extras, props.onOpenDrawable, props.onPreviewImage, props.onOpenEntry, e);
    },
    [source, extras, props],
  );

  /* ---- M180：项目内搜索（扫全项目，命中列文件） ---- */
  const { resQuery, setResQuery, scanBusy, scanTree, searchHits } = useProjectScan(source, rev, (rel) =>
    source.listChildren(rel),
  );

  const descend = (rel: string) => {
    if (!rel || rel === cwd) return;
    setCwd(rel);
  };

  const crumbs: Array<{ rel: string; name: string; last: boolean }> = [];
  const parts = cwd.split("/").filter(Boolean);
  for (let i = 0; i < parts.length; i++) {
    crumbs.push({ rel: parts.slice(0, i + 1).join("/"), name: parts[i], last: i === parts.length - 1 });
  }

  const renderFileRow = (e: BrowseEntry): ReactNode => {
    const isCurrent = !!currentRel && e.rel === currentRel;
    const nodeRef: TreeNodeRef = { rel: e.rel, name: e.name, isDir: false };
    return (
      <li
        key={e.rel + ":file"}
        className={
          "axv-ws-row" +
          (ops.moving ? " axv-moving" : "") +
          (ops.moving && ops.moving.node.rel === e.rel ? " axv-move-src" : "") +
          (ops.dropHover === e.rel ? " axv-drop" : "") +
          (isCurrent ? " axv-ws-row-on" : "")
        }
        data-treerel={e.rel}
        data-treename={e.name}
        data-treedir="0"
        style={{ paddingLeft: 8 }}
        onClick={(ev) => {
          if (ops.moving) return;
          if (ops.consumeClickSuppression()) return;
          if ((ev.target as HTMLElement).closest(".axv-move-handle")) return;
          void openEntry(e);
        }}
        onPointerDown={(ev) => ops.beginPress(ev, nodeRef)}
        onPointerMove={ops.movePress}
        onContextMenu={(ev) => ops.onContextMenu(ev, nodeRef)}
      >
        <span className="axv-ws-caret" aria-hidden="true" />
        <button className="axv-ws-item" title={e.rel} type="button">
          <TreeRowIcon entry={e} isDir={false} isOpen={false} iconDir={isIconDirRel(e.rel)} source={source} extras={extras} />
          <span className="axv-ws-item-main">
            <span className="axv-ws-item-name">{e.name}</span>
            <span className="axv-ws-item-sub">
              {isCurrent ? tt("正在编辑") : tt(describeFile(e.rel, e.name))}
            </span>
          </span>
        </button>
        {ops.moving ? (
          <span
            className="axv-move-handle"
            title={tt("按住拖动到目标目录")}
            aria-label={tt("拖动移动")}
            onPointerDown={(ev) => ops.beginDrag(ev, nodeRef)}
            onClick={(ev) => ev.stopPropagation()}
          >
            <span className="msr" aria-hidden="true">drag_indicator</span>
          </span>
        ) : null}
      </li>
    );
  };

  const renderDirRow = (e: BrowseEntry): ReactNode => {
    const nodeRef: TreeNodeRef = { rel: e.rel, name: e.name, isDir: true };
    return (
      <li
        key={e.rel + ":dir"}
        className={
          "axv-ws-row" +
          (ops.moving ? " axv-moving" : "") +
          (ops.moving && ops.moving.node.rel === e.rel ? " axv-move-src" : "") +
          (ops.dropHover === e.rel ? " axv-drop" : "")
        }
        data-treerel={e.rel}
        data-treename={e.name}
        data-treedir="1"
        style={{ paddingLeft: 8 }}
        onClick={(ev) => {
          if (ops.moving) return;
          if (ops.consumeClickSuppression()) return;
          if ((ev.target as HTMLElement).closest(".axv-move-handle")) return;
          descend(e.rel);
        }}
        onPointerDown={(ev) => ops.beginPress(ev, nodeRef)}
        onPointerMove={ops.movePress}
        onContextMenu={(ev) => ops.onContextMenu(ev, nodeRef)}
      >
        <span className="axv-ws-caret" aria-hidden="true" />
        <button className="axv-ws-item" title={e.rel} type="button">
          <TreeRowIcon entry={e} isDir isOpen iconDir={isIconDirRel(e.rel)} source={source} extras={extras} />
          <span className="axv-ws-item-main">
            <span className="axv-ws-item-name">
              {e.name}/
            </span>
            <span className="axv-ws-item-sub">{resDirDescription(e.rel) ?? tt("文件夹")}</span>
          </span>
        </button>
        {ops.moving ? (
          <span
            className="axv-move-handle"
            title={tt("按住拖动到目标目录")}
            aria-label={tt("拖动移动")}
            onPointerDown={(ev) => ops.beginDrag(ev, nodeRef)}
            onClick={(ev) => ev.stopPropagation()}
          >
            <span className="msr" aria-hidden="true">drag_indicator</span>
          </span>
        ) : null}
      </li>
    );
  };

  const body = (() => {
    if (resQuery.trim()) {
      if (scanBusy) return <div className="axv-ws-hint">{tt("正在扫描项目…")}</div>;
      return (
        <ul className="axv-ws-list axv-proj-tree">
          {searchHits.length === 0 ? (
            <li>
              <div className="axv-ws-row axv-ws-row-loading" style={{ paddingLeft: 8 }}>
                <span className="axv-ws-item-sub">{tt("没找到匹配「{q}」的文件", { q: resQuery })}</span>
              </div>
            </li>
          ) : null}
          {searchHits.map((h) => {
            const entry: BrowseEntry = { rel: h.rel, name: h.name, kind: "file" };
            return (
              <li key={"s:" + h.rel} data-treerel={h.rel}>
                <div className="axv-ws-row" style={{ paddingLeft: 8 }}>
                  <span className="axv-ws-caret" aria-hidden="true" />
                  <button className="axv-ws-item" title={h.rel} type="button" onClick={() => void openEntry(entry)}>
                    <span className="msr axv-ws-item-icon" aria-hidden="true">description</span>
                    <span className="axv-ws-item-main">
                      <span className="axv-ws-item-name">{h.name}</span>
                      <span className="axv-ws-item-sub">{h.rel}</span>
                    </span>
                  </button>
                </div>
              </li>
            );
          })}
          {searchHits.length >= 200 ? (
            <li>
              <div className="axv-ws-hint">{tt("结果太多，只显示前 200 个，请输入更长的关键词")}</div>
            </li>
          ) : null}
        </ul>
      );
    }
    if (items === "loading") {
      return (
        <ul className="axv-ws-list axv-proj-tree">
          <li>
            <div className="axv-ws-row axv-ws-row-loading" style={{ paddingLeft: 8 }}>
              <span className="axv-ws-spin" aria-hidden="true" />
              <span className="axv-ws-item-sub">{tt("正在读取…")}</span>
            </div>
          </li>
        </ul>
      );
    }
    if (items.length === 0) {
      return (
        <ul className="axv-ws-list axv-proj-tree">
          <li>
            <div className="axv-ws-row axv-ws-row-loading" style={{ paddingLeft: 8 }}>
              <span className="axv-ws-item-sub">{tt("（空）")}</span>
            </div>
          </li>
        </ul>
      );
    }
    const dirs = items.filter((x) => x.kind === "dir");
    const files = items.filter((x) => x.kind === "file");
    return (
      <ul className="axv-ws-list axv-proj-tree" ref={listRef}>
        {dirs.map(renderDirRow)}
        {files.map(renderFileRow)}
      </ul>
    );
  })();

  return (
    <>
      {ops.moveBar}
      {/* 面包屑：项目名 > a > b …，点任一段回该层；最深段高亮不可点 */}
      <nav className="axv-crumb" aria-label={tt("当前目录")}>
        <button
          type="button"
          className={"axv-crumb-seg" + (cwd === "" ? " axv-crumb-here" : "")}
          onClick={() => setCwd("")}
          tabIndex={cwd === "" ? -1 : 0}
        >
          <span className="msr axv-crumb-icon" aria-hidden="true">{cwd === "" ? "home" : "folder_open"}</span>
          <span className="axv-crumb-name">{rootLabel}</span>
        </button>
        {crumbs.map((c) => (
          <span key={c.rel} className="axv-crumb-part">
            <span className="msr axv-crumb-sep" aria-hidden="true">chevron_right</span>
            <button
              type="button"
              className={"axv-crumb-seg" + (c.last ? " axv-crumb-here" : "")}
              onClick={() => !c.last && setCwd(c.rel)}
              tabIndex={c.last ? -1 : 0}
            >
              <span className="axv-crumb-name">{c.name}</span>
            </button>
          </span>
        ))}
      </nav>
      {/* M180：项目内搜索 */}
      <div className="axv-proj-filter">
        <span className="msr" aria-hidden="true">search</span>
        <input
          className="axv-proj-filter-input"
          value={resQuery}
          placeholder={tt("搜索项目文件…")}
          onChange={(e) => {
            setResQuery(e.target.value);
            if (e.target.value.trim()) void scanTree();
          }}
        />
        {resQuery ? (
          <button
            type="button"
            className="axv-proj-filter-clear"
            title={tt("清除搜索")}
            aria-label={tt("清除搜索")}
            onClick={() => setResQuery("")}
          >
            <span className="msr" aria-hidden="true">close</span>
          </button>
        ) : null}
      </div>
      {body}
      {ops.busyHint}
      {ops.overlays}
    </>
  );
}

/** 跟 LazyTree 同样的 memo 策略：只关心换项目/刷新/当前文件（onOpen* 是内联箭头，比较时跳过） */
export const BreadcrumbTree = memo(BreadcrumbTreeInner, (a, b) =>
  a.source === b.source &&
  a.rev === b.rev &&
  a.currentFileName === b.currentFileName &&
  a.currentRel === b.currentRel &&
  a.rootLabel === b.rootLabel &&
  a.fileOps === b.fileOps &&
  a.checkDeleteImpact === b.checkDeleteImpact &&
  a.onRenameResource === b.onRenameResource &&
  a.onFillIconAttr === b.onFillIconAttr,
);
