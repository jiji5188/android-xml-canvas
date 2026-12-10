// lib/xml/project-save.ts — M36：保存一律落进「当前打开的项目」的 res 目录
//
// 用户诉求：默认目录是全局配置（设置里可改），但真正存东西时要优先写到
//   <当前项目根>/app/src/main/res/<layout|drawable|values|menu|mipmap-xxx|xml|...>/
// 而不是散在工作目录根上。
//
// 这里只做「把 SaveFileSpec[] 写进某项目 res 根」这件事，纯路径计算可单测；
// native 走 bridge.writeText（内部 mkdirs），web 走目录句柄逐级 create。

import { nativeBridge, writeTextNative } from "./native-save";
import { readBase64Queued, readTextQueued } from "./native-async";
import type { SaveFileSpec } from "./save-as";
import { applyManifestVersionToGradle, applyGradleVersionToManifest, applyManifestPackageToGradle, applyGradlePackageToManifest } from "./project-info";

/** res 在 Android 工程里的固定前缀 */
export const RES_PREFIX = "app/src/main/res";

export type ProjectSaveRoot =
  | { kind: "native"; base: string }
  | { kind: "handle"; handle: unknown };

/** M37b：非布局文件（manifest / values / menu …）按工程内相对路径整文件写回
 *  —— 不走 res 拼接，也不生成任何依赖资源 */
export async function saveProjectFile(
  root: ProjectSaveRoot,
  rel: string,
  text: string,
  opts?: { skipVersionSync?: boolean },
): Promise<boolean> {
  const ok = await writeProjectText(root, rel, text);
  // M559b：编辑哪个文件就以哪个为准，实时把另一个的版本号同步过去
  if (ok && !opts?.skipVersionSync) await syncVersionCounterpart(root, rel, text);
  return ok;
}

/** 清单文件的候选路径（与 readProjectManifest 的候选保持一致） */
const MANIFEST_CANDIDATES = [
  "app/src/main/AndroidManifest.xml",
  "src/main/AndroidManifest.xml",
  "AndroidManifest.xml",
] as const;

/** M559b/c：保存 manifest / build.gradle 后，把版本号和包名单向同步到另一个文件（后编辑者为准）。
 *  失败静默（不能因为同步失败拖垮主保存）。 */
async function syncVersionCounterpart(root: ProjectSaveRoot, rel: string, text: string): Promise<void> {
  const clean = rel.replace(/\\/g, "/").replace(/^\/+/, "");
  const isManifest = /(^|\/)androidmanifest\.xml$/i.test(clean);
  const isGradle = /(^|\/)build\.gradle(\.kts)?$/i.test(clean);
  if (!isManifest && !isGradle) return;
  try {
    if (isManifest) {
      const g = await readAppGradle(root);
      if (!g) return;
      const kts = /\.kts$/i.test(g.rel);
      const rv = applyManifestVersionToGradle(g.text, text, kts);
      const rp = applyManifestPackageToGradle(rv.text, text, kts);
      if (rv.changed || rp.changed) await writeProjectText(root, g.rel, rp.text);
    } else {
      for (const cand of MANIFEST_CANDIDATES) {
        const m = await readProjectFile(root, cand);
        if (m != null) {
          const rv = applyGradleVersionToManifest(m, text);
          const rp = applyGradlePackageToManifest(rv.text, text);
          if (rv.changed || rp.changed) await writeProjectText(root, cand, rp.text);
          break;
        }
      }
    }
  } catch {
    /* 同步失败不影响主保存 */
  }
}

async function writeProjectText(root: ProjectSaveRoot, rel: string, text: string): Promise<boolean> {
  const clean = rel.replace(/\\/g, "/").replace(/^\/+/, "");
  try {
    if (root.kind === "native") {
      const base = root.base.replace(/[/\\]+$/, "");
      return writeTextNative(`${base}/${clean}`, text);
    }
    return await writeUnderHandle(root.handle, clean, text);
  } catch {
    return false;
  }
}

export interface ProjectSaveResult {
  ok: boolean;
  written: number;
  total: number;
  failed: string[];
  /** 写成功但落到的绝对目录（native 才有，用于提示） */
  base?: string;
}

/** 从「打开的项目」推出可写根；拿不到（没项目 / 没句柄 / 没路径）返回 null */
export function projectSaveRoot(p: {
  dirPath?: string;
  rootPath?: string;
  handle?: unknown;
} | null | undefined): ProjectSaveRoot | null {
  if (!p) return null;
  const base = p.rootPath || p.dirPath;
  if (base && base.startsWith("/")) return { kind: "native", base: base.replace(/\/+$/, "") };
  if (p.handle) return { kind: "handle", handle: p.handle };
  return null;
}

/** M188c：按工程内相对路径读一个文件（manifest / build.gradle / values …）
 *  —— 没这个文件（或读不到）返回 null，调用方自己决定怎么提示。
 *  之前 M188a 直接去摸 window.__axvBridge（拼错了，真实是 window.AxvNative），
 *  导致 APK 里永远读到 null，弹层就报「项目里没有 app/build.gradle」。 */
export async function readProjectFile(
  root: ProjectSaveRoot | null,
  rel: string,
): Promise<string | null> {
  if (!root) return null;
  const clean = rel.replace(/\\/g, "/").replace(/^\/+/, "");
  try {
    if (root.kind === "native") {
      const base = root.base.replace(/[/\\]+$/, "");
      const abs = `${base}/${clean}`;
      // 优先异步读（不堵 UI）；老 APK 没有 readTextAsync 时退回同步桥
      const txt = await readTextQueued(abs);
      if (typeof txt === "string" && txt.length > 0) return txt;
      try {
        const b = nativeBridge();
        const sync = b?.readText?.(abs);
        if (typeof sync === "string" && sync.length > 0) return sync;
      } catch {
        /* ignore */
      }
      return null;
    }
    return await readUnderHandle(root.handle, clean);
  } catch {
    return null;
  }
}

/** M220b：工程里 build.gradle 的候选路径（有 app/ 前缀优先，Groovy 优先于 KTS）。
 *  顺序与 ai-facts.ts 保持一致：app/build.gradle → app/build.gradle.kts → build.gradle → build.gradle.kts。
 *  这样 Android Studio 建出来的 KTS 工程、以及没有 app/ 前缀的老布局都能读到。 */
export const GRADLE_CANDIDATES = [
  "app/build.gradle",
  "app/build.gradle.kts",
  "build.gradle",
  "build.gradle.kts",
] as const;

/** M220b：读工程 build.gradle（可能是 KTS / 可能在根目录）。
 *  返回文本 + 实际命中的相对路径：写回时要用同一个文件，不能一律写 app/build.gradle
 *  （否则 KTS 工程会凭空多出一个新的 Groovy 文件，改的还不起作用）。 */
export async function readAppGradle(
  root: ProjectSaveRoot | null,
): Promise<{ text: string; rel: string } | null> {
  if (!root) return null;
  for (const rel of GRADLE_CANDIDATES) {
    const text = await readProjectFile(root, rel);
    if (text) return { text, rel };
  }
  return null;
}

/** M189：判断工程里某个文件存不存在（keystore 这种二进制也适用）。
 *  native 走 readBase64Async（能读字节就知道文件在），老壳退回同步 readText；
 *  handle 跟逐个 getFileHandle 看能不能拿到。 */
export async function projectFileExists(
  root: ProjectSaveRoot | null,
  rel: string,
): Promise<boolean | undefined> {
  if (!root) return undefined;
  const clean = rel.replace(/\\/g, "/").replace(/^\/+/, "");
  try {
    if (root.kind === "native") {
      const base = root.base.replace(/[/\\]+$/, "");
      const abs = `${base}/${clean}`;
      const b64 = await readBase64Queued(abs);
      if (typeof b64 === "string" && b64.length > 0) return true;
      const b = nativeBridge();
      const txt = b?.readText?.(abs);
      if (typeof txt === "string") return true;
      return false;
    }
    const txt = await readUnderHandle(root.handle, clean);
    return txt != null;
  } catch {
    return false;
  }
}

async function readUnderHandle(root: unknown, rel: string): Promise<string | null> {
  const segs = rel.split("/").filter(Boolean);
  const file = segs.pop();
  if (!file) return null;
  let dir = root as {
    getDirectoryHandle?(n: string, o?: { create?: boolean }): Promise<unknown>;
    getFileHandle?(n: string, o?: { create?: boolean }): Promise<unknown>;
  };
  for (const s of segs) {
    if (typeof dir.getDirectoryHandle !== "function") return null;
    dir = (await dir.getDirectoryHandle(s, { create: false })) as typeof dir;
  }
  if (typeof dir.getFileHandle !== "function") return null;
  const fh = (await dir.getFileHandle(file, { create: false })) as { getFile?(): Promise<File> };
  if (!fh || typeof fh.getFile !== "function") return null;
  const f = await fh.getFile();
  const txt = await f.text();
  return txt.length > 0 ? txt : null;
}

/** 拼出 native 绝对路径：<base>/app/src/main/res/<rel> */
export function resAbs(base: string, rel: string): string {
  const b = base.replace(/[/\\]+$/, "");
  return `${b}/${RES_PREFIX}/${resRel(rel)}`;
}

/** res 相对路径（去掉可能出现的 app/src/main/res 前缀，防止重复拼接） */
export function resRel(rel: string): string {
  const r = rel.replace(/^\/+/, "");
  return r.startsWith(`${RES_PREFIX}/`) ? r.slice(RES_PREFIX.length + 1) : r;
}

async function writeUnderHandle(root: unknown, rel: string, text: string): Promise<boolean> {
  const segs = rel.split("/").filter(Boolean);
  const file = segs.pop();
  if (!file) return false;
  let dir = root as {
    getDirectoryHandle?(n: string, o?: { create?: boolean }): Promise<unknown>;
    getFileHandle?(n: string, o?: { create?: boolean }): Promise<unknown>;
  };
  for (const s of segs) {
    if (typeof dir.getDirectoryHandle !== "function") return false;
    dir = (await dir.getDirectoryHandle(s, { create: true })) as typeof dir;
  }
  if (typeof dir.getFileHandle !== "function") return false;
  const fh = (await dir.getFileHandle(file, { create: true })) as {
    createWritable(): Promise<{ write(d: string): Promise<void>; close(): Promise<void> }>;
  };
  const w = await fh.createWritable();
  await w.write(text);
  await w.close();
  return true;
}

/** 把文件清单写进项目 res 根（native / 句柄两路） */
export async function saveResFiles(
  root: ProjectSaveRoot,
  files: SaveFileSpec[],
): Promise<ProjectSaveResult> {
  const failed: string[] = [];
  let written = 0;
  for (const f of files) {
    const rel = resRel(f.path);
    let ok = false;
    if (root.kind === "native") {
      try {
        ok = writeTextNative(resAbs(root.base, rel), f.text);
      } catch {
        ok = false;
      }
    } else {
      try {
        ok = await writeUnderHandle(root.handle, `${RES_PREFIX}/${rel}`, f.text);
      } catch {
        ok = false;
      }
    }
    if (ok) written++;
    else failed.push(rel);
  }
  return {
    ok: written > 0,
    written,
    total: files.length,
    failed,
    base: root.kind === "native" ? `${root.base}/${RES_PREFIX}` : undefined,
  };
}
