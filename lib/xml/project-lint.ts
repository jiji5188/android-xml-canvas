// lib/xml/project-lint.ts — M525：项目级整体代码检查（打开项目后台扫 Java + 布局）
//
// 背景（用户 2026-12-03 拍板）：像 AIDE 那样打开项目做一次整体检查，结果进底部「问题」抽屉
// 按文件分组展示、点一下跳文件+行。先扫 Java + 布局（用户指定），XML 资源检查后续补。
//
// 复用现有的单文件检查器（lintJava / lintXml / checkXmlResRefs）+ 现成的 R 表（javaResEnv），
// 加一个「枚举全项目文件」的批次循环。纯逻辑层，Node 可单测（文件枚举用注入的 listFiles）。

import { lintJava } from "./java-lint";
import { extractJavaSymbols } from "./java-symbols";
import type { JavaLintOpts } from "./java-lint";
import { lintXml, type LintIssue } from "./lint";
import { checkXmlResRefs } from "./xml-res-check";
import type { XmlResEnv } from "./xml-res-check";
import { loadProjectJavaFiles } from "./java-files";
import type { AiFileIo } from "./ai-tools";
import { buildLexicon, mergeLexicon, resolveClassMethods, type Lexicon } from "./lexicon";
import { loadSdkLexicon } from "./sdk-lexicon";
import { primaryClassName } from "./java-typed-methods";
import { collectIdsFromLayout, collectValuesNames } from "./java-res-env";

export type Severity = "error" | "warn";

/** 一条项目级诊断（跨文件） */
export interface ProjectLintIssue {
  /** 相对项目根的文件路径（Java 源 / 布局 xml） */
  file: string;
  /** 1 起行号（0 = 文件级） */
  line: number;
  level: Severity;
  message: string;
  /** 机器可读 code（同 LintIssue） */
  code?: string;
}

export interface ProjectLintFileGroup {
  file: string;
  items: ProjectLintIssue[];
}

export interface ProjectLintResult {
  issues: ProjectLintIssue[];
  /** 按文件分好的组（保留 issues 的顺序，只是套了壳，方便 UI 折叠） */
  byFile: ProjectLintFileGroup[];
  /** 扫到的文件数 / 跳过的文件数（UI 显示「扫了 N 个文件」） */
  scannedFiles: number;
  /** 是否触到预算上限（大项目截断，UI 提示「仅前 N 个文件」） */
  truncated: boolean;
  /** 检查耗时 ms（UI 可选显示） */
  ms: number;
}

export interface LintFileEntry {
  rel: string;
  text: string;
}

export interface ProjectLintOpts {
  /** Java 检查用的 R 表 / 已知方法（来自 use-lints 的 javaResEnv + projMethods） */
  javaOpts?: JavaLintOpts;
  /** 布局引用检查用的资源清单 */
  resEnv?: XmlResEnv;
  /** 项目里其它文件声明过的方法名（防「自己的方法」被当拼写错） */
  knownMethods?: string[];
  /** SDK 方法名池（M454） */
  sdkMethods?: string[];
  /** 项目词库里的类名（M352） */
  allowNames?: string[];
  /** 扫描深度 / 文件预算上限（默认 java-files 的 MAX_DEPTH=30 / MAX_FILES=2000） */
  maxDepth?: number;
  /** 布局 xml 匹配（默认 res/layout 及带限定符的目录下的 *.xml） */
  isLayout?: (rel: string) => boolean;
  /** 注入「列全项目文件」的枚举器（测试用）；不传 = 用 loadProjectJavaFiles 走 Java + 布局 */
  listFiles?: () => Promise<LintFileEntry[]>;
  /** 进度回调（每处理 N 个文件触发一次，UI 显示「检查中 n/m」） */
  onProgress?: (done: number, total: number | null) => void;
  /** 取消标志（轮询：返回 true 则停止） */
  shouldCancel?: () => boolean;
  /** M528 测试注入：直接给 SDK 词库（跳过 loadSdkLexicon 的网络 fetch） */
  injectSdkLex?: import("./lexicon").Lexicon;
  /** M528 测试注入：直接给方法解析器（完全跳过词库构建，纯测试用） */
  injectMethodResolver?: (t: string) => Set<string> | undefined;
}

const LAYOUT_RE = /(^|\/)res\/layout[\w-]*\/[\w.-]+\.xml$/i;

export function isLayoutRel(rel: string): boolean {
  return LAYOUT_RE.test(rel);
}

/**
 * 扫全项目 Java + 布局，跑单文件检查器，汇总成跨文件诊断。
 * Java 走 loadProjectJavaFiles（已含预算/深度/跳过目录）；布局另用 list 枚举（loadProjectJavaFiles 不收 xml）。
 * 分批 idle 执行 + 进度回调 + 可取消，避免大项目冻 UI。
 */
export async function lintProject(io: AiFileIo | null | undefined, opts: ProjectLintOpts = {}): Promise<ProjectLintResult> {
  const t0 = performance.now();
  const isLayout = opts.isLayout ?? isLayoutRel;
  const issues: ProjectLintIssue[] = [];
  let scannedFiles = 0;
  let truncated = false;

  const idle = () => new Promise<void>((r) => (typeof requestIdleCallback === "function" ? requestIdleCallback(() => r(), { timeout: 200 }) : setTimeout(r, 0)));

  // ---- Java 文件：复用 loadProjectJavaFiles（预算/跳过目录已做好）----
  let javaFiles: { rel: string; text: string }[] = [];
  if (!opts.listFiles && io) {
    const report = { skipped: [] as { rel: string; reason: string }[] };
    javaFiles = await loadProjectJavaFiles(io, opts.maxDepth ?? 30, undefined, (r) => {
      report.skipped = r.skipped;
    });
    truncated = (report as unknown as { truncated?: boolean }).truncated ?? false;
  }

  // ---- 布局文件：枚举 res/layout*/*.xml（listChildrenAll 风格的目录递归，只收布局）----
  const layouts: { rel: string; text: string }[] = [];
  if (io && !opts.listFiles) {
    const walkLayouts = async (rel: string, depth: number): Promise<void> => {
      if (depth > (opts.maxDepth ?? 30)) { truncated = true; return; }
      const r = await io.list(rel);
      if (!r.ok) return;
      for (const it of r.items ?? []) {
        if (it.kind === "dir") {
          await walkLayouts(it.rel, depth + 1);
        } else if (isLayout(it.rel)) {
          const t = await io.read(it.rel);
          if (t.ok && typeof t.text === "string") layouts.push({ rel: it.rel, text: t.text });
        }
      }
    };
    await walkLayouts("", 0);
  }

  // 注入的枚举器（测试用）：自己决定扫哪些
  if (opts.listFiles) {
    const files = await opts.listFiles();
    for (const f of files) {
      if (isLayout(f.rel)) layouts.push(f);
      else javaFiles.push(f);
    }
  }

  // ---- M533：自建全量资源索引 ----
  // UI 侧 loadProjectResIndex 有 limit(320)/MAX_READS 截断：values+layout+menu 先填满 items，
  // drawable 目录下的 selector/shape XML 整批被跳 → R.drawable 成批误报；布局读取被截断 → @+id 缺失。
  // 这里直接扫项目：id 从已收集的全部布局抽（零额外 IO）；drawable/mipmap 只列目录；values/menu 读文本。
  // 自扫完整且未触读上限才把 resKnown 置真；任何不确定 → resKnown=false（整类跳过，宁漏不误）。
  const uniqStr = (xs: (string | undefined)[]) => [...new Set(xs.filter((x): x is string => !!x))];
  const selfIds = new Set<string>();
  const selfIdTag: Record<string, string> = {};
  for (const f of layouts) {
    const got = collectIdsFromLayout(f.text);
    for (const id of got.ids) selfIds.add(id);
    for (const [k, v] of Object.entries(got.idTag)) if (!selfIdTag[k]) selfIdTag[k] = v;
  }
  const selfDrawables = new Set<string>();
  const selfMipmaps = new Set<string>();
  const selfMenuIds = new Set<string>();
  const selfValues: Partial<Record<"string" | "color" | "dimen" | "style", Set<string>>> = {};
  let selfScanOk = false;
  let selfCapHit = false;
  if (io && !opts.listFiles) {
    let resRoot = "";
    for (const f of layouts) {
      const parts = f.rel.split("/");
      const idx = parts.lastIndexOf("res");
      if (idx >= 0 && idx < parts.length - 2) { resRoot = parts.slice(0, idx + 1).join("/"); break; }
    }
    if (resRoot) {
      try {
        const rr = await io.list(resRoot);
        if (rr.ok) {
          const dirs = (rr.items ?? []).filter((x) => x.kind === "dir").map((x) => x.rel ?? `${resRoot}/${x.name}`);
          let reads = 0;
          const MAX_SELF_READS = 600;
          for (const d of dirs) {
            const base = d.slice(d.lastIndexOf("/") + 1);
            const lr = await io.list(d);
            if (!lr.ok) { selfCapHit = true; break; }
            const files = (lr.items ?? []).filter((x) => x.kind === "file");
            if (/^(drawable|mipmap)/.test(base)) {
              const into = /^mipmap/.test(base) ? selfMipmaps : selfDrawables;
              for (const it of files) into.add(it.name.replace(/\.[^.]+$/, ""));
              continue;
            }
            const isValues = /^values/.test(base);
            const isIdDir = /^(menu|navigation|xml)/.test(base);
            if (!isValues && !isIdDir) continue;
            for (const it of files) {
              if (!/\.xml$/i.test(it.name)) continue;
              if (reads >= MAX_SELF_READS) { selfCapHit = true; break; }
              reads++;
              const t = await io.read(it.rel ?? `${d}/${it.name}`);
              if (!t.ok || typeof t.text !== "string") continue;
              if (isValues) {
                const kind = /^(strings|colors|dimens|styles|themes|attrs)\.xml$/i.exec(it.name)?.[1]?.toLowerCase() as
                  | "strings" | "colors" | "dimens" | "styles" | "themes" | "attrs" | undefined;
                collectValuesNames(t.text, selfValues, kind);
              } else {
                for (const m of t.text.matchAll(/@\+id\/([A-Za-z_]\w*)/g)) selfMenuIds.add(m[1]);
              }
            }
            if (selfCapHit) break;
          }
          selfScanOk = true;
        }
      } catch {
        selfScanOk = false;
      }
    }
  }

  // ---- M526：全项目符号并集 ----
  // 单文件 lint 只认本类声明 → 父类字段、同包类成员、其他文件声明的字段/方法大量误报「用了 X 但本类没声明」。
  // 先把所有 Java 文件声明过的名字并起来嗂 allowNames，只报「全项目都没声明」的（真实拼错/垃圾代码）。
  const globalNames = new Set<string>(opts.allowNames ? Array.from(opts.allowNames) : []);
  for (const f of javaFiles) {
    const sy = extractJavaSymbols(f.text, /\.kts?$/i.test(f.rel));
    for (const n of sy.declared) globalNames.add(n);
    for (const n of sy.methods) globalNames.add(n);
  }

  // ---- M528：词库 = 项目类 + SDK 类（含继承链），方法检查按「接收者类型」判 ----
  // ①项目词库：buildLexicon 解析所有 Java/Kotlin 的类/方法/字段（顺便生成候选词表，编辑器建议直接受益）
  // ②SDK 词库：loadSdkLexicon（懒加载，sdk-api-index.json 含父类链 s 字段，resolveClassMethods 可跨到 SDK 祖先）
  // ③合并 → methodResolver(type) = resolveClassMethods(merged, type)；类型查不到 = undefined（不报）
  let methodResolver: ((t: string) => Set<string> | undefined) | undefined;
  let methodExistsAnywhere: ((name: string) => boolean) | undefined;
  const projLex: Lexicon = buildLexicon(
    javaFiles.map((f) => ({ rel: f.rel, text: f.text, lang: /\.kts?$/i.test(f.rel) ? "kotlin" as const : "java" as const })),
  );
  const sdkLex = opts.injectSdkLex ?? (await loadSdkLexicon());
  if (opts.injectMethodResolver) {
    methodResolver = opts.injectMethodResolver; // 纯测试：直接用注入的解析器
  } else if (sdkLex || projLex.classes.size > 0) {
    const merged = sdkLex ? mergeLexicon(projLex, sdkLex, "sdk") : projLex;
    const cache = new Map<string, Set<string>>();
    methodResolver = (t: string): Set<string> | undefined => {
      if (cache.has(t)) return cache.get(t);
      const c = merged.classes.get(t);
      const set = c ? resolveClassMethods(merged, t) : new Set<string>();
      cache.set(t, set);
      return set;
    };
    // M529：全局真方法名保险 —— 名字在任何类（含项目自己声明的）出现过就绝不报拼写错
    methodExistsAnywhere = (n: string) => merged.allMethodNames.has(n);
  }

  // ---- 跑检查（分批 idle + 进度 + 可取消）----
  const javaOpts: JavaLintOpts = {
    ...(opts.javaOpts ?? {}),
    knownMethods: opts.knownMethods ?? opts.javaOpts?.knownMethods,
    sdkMethods: opts.sdkMethods ?? opts.javaOpts?.sdkMethods,
    allowNames: globalNames,
  };
    // M534：单文件检查口径对齐 —— UI 侧传入的 resEnv/javaOpts.res 可能被 loadProjectResIndex 的 limit(320)/MAX_READS 截断，
  // 自扫表是项目全量：union 后「不存在」检查才有意义；没自扫到 → 维持传入（resKnown 由调用方控制）。
  const selfLayoutNames = layouts.map((f) => f.rel.slice(f.rel.lastIndexOf("/") + 1).replace(/\.[^.]+$/, ""));
  // 自扫表是项目全量：union 后「不存在」检查才有意义；没自扫到 → 维持传入（resKnown 由调用方控制）。
  if (selfIds.size || selfMenuIds.size) {
    javaOpts.ids = uniqStr([...(javaOpts.ids ?? []), ...selfIds, ...selfMenuIds]);
  }
  if (selfScanOk) {
    javaOpts.idTag = { ...selfIdTag, ...(javaOpts.idTag ?? {}) };
    const layoutNamesAll = uniqStr([...(javaOpts.res?.layout ?? []), ...selfLayoutNames]);
    const drawablesAll = uniqStr([...(javaOpts.res?.drawable ?? []), ...selfDrawables]);
    const mipmapsAll = uniqStr([...(javaOpts.res?.mipmap ?? []), ...selfMipmaps]);
    const stringsAll = uniqStr([...(javaOpts.res?.string ?? []), ...(selfValues.string ? [...selfValues.string] : [])]);
    const colorsAll = uniqStr([...(javaOpts.res?.color ?? []), ...(selfValues.color ? [...selfValues.color] : [])]);
    const dimensAll = uniqStr([...(javaOpts.res?.dimen ?? []), ...(selfValues.dimen ? [...selfValues.dimen] : [])]);
    const stylesAll = uniqStr([...(javaOpts.res?.style ?? []), ...(selfValues.style ? [...selfValues.style] : [])]);
    javaOpts.res = {
      layout: layoutNamesAll,
      string: stringsAll,
      drawable: drawablesAll,
      color: colorsAll,
      dimen: dimensAll,
      mipmap: mipmapsAll,
      style: stylesAll,
    };
    // 自扫未触读上限 = 表完整 → 可跑「不存在」检查；触上限 = 可能缺 → 跳过（宁漏不误）
    javaOpts.resKnown = !selfCapHit;
  }
  // 布局 XML 资源引用检查：与 Java 侧同一张合并表（单文件 / 项目检查口径一致）
  const mergedResEnv: XmlResEnv = selfScanOk && !selfCapHit
    ? {
        layout: uniqStr([...(opts.resEnv?.layout ?? []), ...selfLayoutNames]),
        drawable: uniqStr([...(opts.resEnv?.drawable ?? []), ...selfDrawables]),
        mipmap: uniqStr([...(opts.resEnv?.mipmap ?? []), ...selfMipmaps]),
        string: uniqStr([...(opts.resEnv?.string ?? []), ...(selfValues.string ? [...selfValues.string] : [])]),
        color: uniqStr([...(opts.resEnv?.color ?? []), ...(selfValues.color ? [...selfValues.color] : [])]),
        dimen: uniqStr([...(opts.resEnv?.dimen ?? []), ...(selfValues.dimen ? [...selfValues.dimen] : [])]),
        style: uniqStr([...(opts.resEnv?.style ?? []), ...(selfValues.style ? [...selfValues.style] : [])]),
        id: uniqStr([...(opts.resEnv?.id ?? []), ...selfIds, ...selfMenuIds]),
      }
    : (opts.resEnv ?? {});

  interface LintTarget {
    rel: string;
    text: string;
    kind: "java" | "layout";
  }
  const all: LintTarget[] = [
    ...javaFiles.map((f) => ({ ...f, kind: "java" as const })),
    ...layouts.map((f) => ({ ...f, kind: "layout" as const })),
  ];
  const total = all.length;

  for (let i = 0; i < all.length; i++) {
    if (opts.shouldCancel?.()) break;
    const f = all[i];
    scannedFiles++;
    if (f.kind === "java") {
      const isKt = /\.kts?$/i.test(f.rel);
      const j = lintJava(f.text, {
        ...javaOpts,
        isKotlin: isKt,
        ...(methodResolver ? { methodResolver, currentType: primaryClassName(f.text), methodExistsAnywhere } : {}),
      });
      for (const it of j) {
        if (it.sev === "error" || it.sev === "warn") {
          issues.push({ file: f.rel, line: it.line ?? 0, level: it.sev, message: it.msg, code: it.code });
        }
      }
    } else {
      // 布局：结构 lint + 资源引用检查（用现成 R 表，拼错的资源名报错）
      const out: LintIssue[] = [...lintXml(f.text), ...checkXmlResRefs(f.text, mergedResEnv)];
      for (const it of out) {
        issues.push({ file: f.rel, line: it.line ?? 0, level: it.level, message: it.message, code: it.code });
      }
    }
    // 每 12 个文件让一次出 + 报进度
    if ((i + 1) % 12 === 0 || i + 1 === total) {
      opts.onProgress?.(i + 1, total);
      await idle();
    }
  }

  // 按文件分组（稳定：先按 file 排，组内按 line 排）
  issues.sort((a, b) => (a.file === b.file ? a.line - b.line : a.file < b.file ? -1 : 1));
  const byFile: { file: string; items: ProjectLintIssue[] }[] = [];
  for (const it of issues) {
    let g = byFile[byFile.length - 1];
    if (!g || g.file !== it.file) { g = { file: it.file, items: [] }; byFile.push(g); }
    g.items.push(it);
  }

  return { issues, byFile, scannedFiles, truncated, ms: Math.round(performance.now() - t0) };
}
