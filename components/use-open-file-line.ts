// components/use-open-file-line.ts — M445：构建日志错误定位 → 打开文件并跳到行
//
// 从 XmlEditor.tsx 抽出（行数护栏 M408：主文件只留挂载）。
// 与 ResourcePanel.onOpenFile 同逻辑：native 项目用 rootPath 拼绝对路径，
// web 项目 loadEntry 按 rel 打开；已是当前文件则只跳行。
//
// M517：构建日志里只有**裸文件名**（如「● SettingsActivity.java」），不是 rel 路径。
// 旧版直接拿它当 rel 用 → 项目文件都在 app/src/main/java/<pkg>/ 子目录，路径对不上
// → 点了没反应。现在改为：先在项目文件列表里按文件名反查真实 rel，再打开+跳行。
"use client";

import type { ProjectSource, BrowseEntry } from "@/lib/xml/project-browse";
import type { AiFileEntry, AiFileIo } from "@/lib/xml/ai-tools";

export interface OpenFileLineDeps {
  /** 当前活跃项目的 source（null = 没打开项目目录） */
  activeProject: { source?: ProjectSource | null } | null | undefined;
  /** 当前打开的文件 rel */
  openRel: string | null;
  /** 打开项目内文件（同 useProjectOps.loadEntry） */
  loadEntry: (source: ProjectSource, entry: BrowseEntry) => Promise<void>;
  /** 跳到当前文件的指定行 */
  jumpToCodeLine: (line: number) => void;
  /** 底部提示 */
  setExportNote: (v: string) => void;
  /** 项目文件 IO（M517：用于按文件名反查 rel；缺省时退回旧行为） */
  aiFileIo?: AiFileIo | null;
  /** M517b：跳转后收起日志抽屉，不然代码被挡在底下还得手动切回去 */
  closeDrawer?: () => void;
  /** i18n */
  tt: (key: string, vars?: Record<string, string | number>) => string;
}

const SCAN_BUDGET = 800; // 文件数上限（预算护栏，手机上也安全）
const SCAN_DEPTH = 10;
const CACHE_TTL = 30_000; // 文件列表缓存 30s（连续点几条错误不重扫）

const baseName = (p: string): string => {
  const s = p.replace(/\\/g, "/");
  return s.slice(s.lastIndexOf("/") + 1) || s;
};

const listCache = new WeakMap<ProjectSource, { at: number; files: string[] }>();

/** 收集项目里所有文件 rel（预算内；带缓存）。list 失败返回空数组。 */
async function listProjectFiles(io: AiFileIo, src: ProjectSource): Promise<string[]> {
  const hit = listCache.get(src);
  if (hit && Date.now() - hit.at < CACHE_TTL) return hit.files;
  const out: string[] = [];
  const walk = async (dir: string, depth: number): Promise<void> => {
    if (depth > SCAN_DEPTH || out.length >= SCAN_BUDGET) return;
    let items: AiFileEntry[] = [];
    try {
      const r = await io.list(dir);
      items = r.ok && r.items ? r.items : [];
    } catch {
      return;
    }
    for (const it of items) {
      if (out.length >= SCAN_BUDGET) return;
      const p = dir ? `${dir}/${it.name}` : it.name;
      if (it.kind === "dir") {
        await walk(p, depth + 1);
        continue;
      }
      out.push(p);
    }
  };
  await walk("", 0);
  listCache.set(src, { at: Date.now(), files: out });
  return out;
}

/**
 * 构建日志的裸文件名 → 项目内真实 rel。
 * 规则：整段精确/后缀匹配优先；否则按 basename 找唯一命中；
 * 多处同名时优先 app/src/main/java/（安卓源码主目录），再退第一个。
 */
export async function resolveLocRel(
  io: AiFileIo | null | undefined,
  src: ProjectSource,
  loc: string,
): Promise<string> {
  const clean = loc.replace(/\\/g, "/").replace(/^\.\//, "").trim();
  if (!io) return clean;
  const files = await listProjectFiles(io, src);
  if (files.length === 0) return clean;
  const exact = files.find((f) => f === clean || f.endsWith("/" + clean));
  if (exact) return exact;
  const base = baseName(clean);
  const hits = files.filter((f) => baseName(f) === base);
  if (hits.length === 1) return hits[0];
  if (hits.length > 1) {
    return (
      hits.find((f) => /\/src\/main\/java\//.test(f)) ||
      hits.find((f) => /\/java\//.test(f)) ||
      hits[0]
    );
  }
  return clean;
}

/** 返回 (locFile, line) => Promise<void>：打开文件并跳到 line（line<=0 只打开不跳） */
export function makeOpenFileLine(D: OpenFileLineDeps): (locFile: string, line: number) => Promise<void> {
  return async (locFile, line) => {
    const src = D.activeProject?.source;
    if (!src) {
      D.setExportNote(D.tt("先打开一个项目目录，才能跳转到构建错误位置"));
      window.setTimeout(() => D.setExportNote(" "), 3000);
      return;
    }
    const locBase = baseName(locFile);
    // 当前打开的就是这个文件（构建日志只有裸文件名，按 basename 比）
    if (D.openRel && baseName(D.openRel) === locBase) {
      if (line > 0) {
        D.closeDrawer?.();
        D.jumpToCodeLine(line);
      }
      return;
    }
    const target = await resolveLocRel(D.aiFileIo, src, locFile);
    const rootPath = src.rootPath;
    const t = rootPath ? rootPath.replace(/[\\/]+$/, "") + "/" + target : undefined;
    const name = target.split("/").pop() || target;
    try {
      await D.loadEntry(src, { kind: "file", name, rel: target, target: t });
    } catch {
      D.setExportNote(D.tt("打开 {name} 失败（文件不存在？）", { name }));
      window.setTimeout(() => D.setExportNote(" "), 3000);
      return;
    }
    if (line > 0) {
      D.closeDrawer?.();
      D.jumpToCodeLine(line);
    }
  };
}
