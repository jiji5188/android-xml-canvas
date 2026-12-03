// components/TreeRowIcon.tsx — M524：从 ProjectPanel 抽出来的文件行图标（模块级缩略图缓存 + drawable xml 真渲染）
// 给递归树（ProjectPanel）和面包屑浏览（BreadcrumbTree）共用。

import { useEffect, useState, type CSSProperties } from "react";
import type { BrowseEntry, ProjectSource } from "@/lib/xml/project-browse";
import { isImageName, readEntryImageUrl } from "@/lib/xml/project-browse";
import { parseDrawable, flattenDrawable } from "@/lib/xml/drawable-node";
import { argbColorsForPreview, specToCss } from "@/lib/xml/shape-gen";
import { androidColorToCss } from "@/lib/xml/color-argb";
import type { ResourceExtras } from "@/lib/xml/resdir";
import { resOpenAction } from "@/lib/xml/resource-open";

/** M144：图标目录里的 xml / svg 也要真显示成图标 —— 模块级缓存（rel → 缩略图）避免每帧重读文件 */
export type IconThumb = { url?: string; css?: CSSProperties };
const iconThumbCache = new Map<string, IconThumb>();
const ICON_THUMB_MAX = 120;
function cacheThumb(key: string, v: IconThumb): IconThumb {
  iconThumbCache.delete(key);
  iconThumbCache.set(key, v);
  while (iconThumbCache.size > ICON_THUMB_MAX) {
    const oldest = iconThumbCache.keys().next().value as string | undefined;
    if (oldest === undefined) break;
    iconThumbCache.delete(oldest);
  }
  return v;
}

/** M144：把一份 drawable xml 变成能画的小图标（vector 转 dataURL，shape/selector 转 CSS） */
function thumbOfDrawableXml(rel: string, text: string, extras: ResourceExtras | null): IconThumb | null {
  const action = resOpenAction(rel, text, extras);
  if (action.kind === "vector" || action.kind === "image") {
    return action.url ? { url: action.url } : null;
  }
  if (action.kind !== "drawable") return null;
  const tree = parseDrawable(action.xml);
  if (!tree) return null;
  const layers = flattenDrawable(tree, {});
  // 从最上层往下找能画的（shape / color）；都没有就返回 null（保持通用图标）
  for (let i = layers.length - 1; i >= 0; i--) {
    const l = layers[i];
    if (l.kind === "shape" && l.spec) {
      const css = specToCss(argbColorsForPreview(l.spec));
      return {
        css: {
          background: css.background,
          borderRadius: css.borderRadius,
          border: css.border,
          boxShadow: css.boxShadow,
        },
      };
    }
    if (l.kind === "color") {
      return { css: { background: androidColorToCss(l.color ?? "#00000000") } };
    }
  }
  return null;
}

/** M31h + M144：文件行图标 —— 图片读文件当缩略图；图标目录里的 xml/svg 也真画出来 */
export function TreeRowIcon(props: {
  entry: BrowseEntry;
  isDir: boolean;
  isOpen?: boolean;
  iconDir: boolean;
  source?: ProjectSource;
  extras?: ResourceExtras | null;
}) {
  const { entry, isDir, isOpen, iconDir, source, extras } = props;
  const isImg = !isDir && isImageName(entry.name);
  const isSvg = !isDir && /\.svg$/i.test(entry.name);
  const isXml = !isDir && /\.xml$/i.test(entry.name);
  const wantThumb = !isDir && iconDir && (isImg || isSvg || isXml);
  const [thumb, setThumb] = useState<IconThumb | null>(null);

  useEffect(() => {
    if (!wantThumb) return;
    const key = entry.target || entry.rel;
    const cached = iconThumbCache.get(key);
    if (cached) {
      setThumb(cached);
      return;
    }
    let alive = true;
    void (async () => {
      let out: IconThumb | null = null;
      if (isImg) {
        const u = await readEntryImageUrl(entry);
        out = u ? { url: u } : null;
      } else if (isSvg) {
        // svg 本身就能当图片用，不用 base64
        const text = source ? await source.readText(entry.rel).catch(() => null) : null;
        out = text ? { url: `data:image/svg+xml;charset=utf-8,${encodeURIComponent(text)}` } : null;
      } else if (isXml) {
        const text = source ? await source.readText(entry.rel).catch(() => null) : null;
        out = text ? thumbOfDrawableXml(entry.rel, text, extras ?? null) : null;
      }
      if (alive) setThumb(out ? cacheThumb(key, out) : null);
    })();
    return () => {
      alive = false;
    };
  }, [wantThumb, isImg, isSvg, isXml, entry, source, extras]);

  if (isDir) {
    return (
      <span className="msr axv-ws-item-icon" aria-hidden="true">
        {isOpen ? "folder_open" : "folder"}
      </span>
    );
  }
  if (thumb?.url) {
    return (
      <span className="axv-ws-item-icon axv-ws-item-thumb" aria-hidden="true">
        <img src={thumb.url} alt="" />
      </span>
    );
  }
  if (thumb?.css) {
    return (
      <span className="axv-ws-item-icon axv-ws-item-thumb" aria-hidden="true">
        <span className="axv-ws-item-thumb-shape" style={thumb.css} />
      </span>
    );
  }
  return (
    <span className="msr axv-ws-item-icon" aria-hidden="true">
      {isImg || isSvg ? "image" : isXml && iconDir ? "palette" : "description"}
    </span>
  );
}
