// lib/xml/project-info.ts — M181：项目属性（包名 / 依赖）的纯文本读写
//
// 设计：gradle 文件是「用户数据」，不做 AST 解析，只认 Android 工程里最常见的
// 三种写法，改动都定位到具体行、外科手术式替换，保留原有内容：
//   · Groovy:  android { namespace 'x' / namespace "x" / applicationId "x" }
//   · KTS:     android { namespace = "x"; applicationId = "x" }
//   · 依赖：三种 DSL 混合解析
//       implementation("x")        KTS
//       implementation "x"         Groovy 空格
//       implementation('x')        Groovy 括号
// 解析失败返回 null / 空数组，UI 层提示「没找到」，不猜。

import { forceManifestPkg } from "./find-launcher";

/** 提取 namespace / applicationId（两者分开：AGP 7 后 namespace 在 gradle，
 *  applicationId 决定包名，改包名两个都要动）。没找到对应项就 null。
 *  Groovy 里 key 前面是缩进空格，所以匹配时允许前面是空白/行首，
 *  但 key 前面不能再粘着字母数字（避免 `my_namespace` 之类误命中）。 */
export function parseGradlePackage(text: string): { namespace: string | null; applicationId: string | null } {
  return { namespace: readKey(text, "namespace"), applicationId: readKey(text, "applicationId") };
}

/** M489：从 build.gradle 读 versionCode / versionName（设备端生成 BuildConfig 用）。
 *  认 defaultConfig 的常见写法：`versionCode 250` / `versionCode = 250`、
 *  `versionName "2.50"`（引号可省：`versionName 2.50`）。
 *  读不到返回 null（调用方兜底 1 / "1.0"）。 */
export function parseGradleVersion(text: string): { versionCode: number | null; versionName: string | null } {
  const codeM = /(?<![\w])versionCode[ \t]*=?[ \t]*(\d+)/.exec(text);
  const nameM =
    /(?<![\w])versionName[ \t]*=?[ \t]*["']([^"']+)["']/.exec(text) ??
    /(?<![\w])versionName[ \t]*=?[ \t]*(\d+(?:\.\d+){0,3})/.exec(text);
  return {
    versionCode: codeM ? parseInt(codeM[1], 10) : null,
    versionName: nameM ? nameM[1] : null,
  };
}

/** 读 `key "值"` / `key = "值"`。允许行内出现（`android { applicationId "x" }`），
 *  但 key 前面不能粘着 word char（避免 `my_namespace` 误命中） */
function readKey(text: string, key: string): string | null {
  const m = new RegExp(`(?<![\\w])${key}[ \\t]*=?[ \\t]*["']([^"']+)["']`).exec(text);
  return m ? m[1] : null;
}

/** 改包名：applicationId + namespace 一起换成新值（保持原有写法风格）。
 *  两个都找不到时报「没找到」，绝不新建 —— 建不出合法工程结构的话不如让用户看原文件。 */
export function setGradlePackage(text: string, pkg: string): { ok: boolean; text: string; msg?: string } {
  const cur = parseGradlePackage(text);
  if (!cur.namespace && !cur.applicationId) {
    return { ok: false, text, msg: "build.gradle 里没找到 namespace / applicationId" };
  }
  let next = text;
  for (const key of ["applicationId", "namespace"] as const) {
    const val = key === "applicationId" ? cur.applicationId : cur.namespace;
    if (!val) continue;
    next = next.replace(
      new RegExp(`((?<![\\w])${key}[ \\t]*=?[ \\t]*)(["'])[^"']+\\2`),
      `$1"${pkg}"`,
    );
  }
  if (next === text) return { ok: false, text, msg: "没改到任何一行（内容可能已被手动改过）" };
  return { ok: true, text: next };
}

/** M387：可编辑的 app/build.gradle 字段 */
export type AppConfigField =
  | "namespace"
  | "applicationId"
  | "compileSdk"
  | "minSdk"
  | "targetSdk"
  | "versionCode"
  | "versionName";

const QUOTED_FIELDS = new Set<string>(["namespace", "applicationId", "versionName"]);

/**
 * M387：改 app/build.gradle 里的单个配置字段（项目属性子页表单用）。
 * 认三种写法：key value / key = value / keyVersion value（SDK 旧写法）。
 * 字段不存在时的策略（宁缺毋滥，不猜工程结构）：
 *   - compileSdk/minSdk/targetSdk 缺 → 插到 android { 顶层的合法位置
 *   - versionCode/versionName/namespace/applicationId 缺 → 报错（这些该在 defaultConfig 里，乱插会出坏 gradle）
 */
export function setAppConfigField(
  text: string,
  field: AppConfigField,
  value: string,
  kts = false,
): { ok: boolean; text: string; msg?: string } {
  const v = value.trim();
  if (!v) return { ok: false, text, msg: "值不能为空" };
  if (field.endsWith("Sdk") && !/^\d+$/.test(v)) return { ok: false, text, msg: "SDK 值必须是数字" };
  if (field === "versionCode" && !/^\d+$/.test(v)) return { ok: false, text, msg: "versionCode 必须是数字" };
  const quoted = QUOTED_FIELDS.has(field);
  // SDK 字段同时认旧写法 compileSdkVersion / minSdkVersion / targetSdkVersion
  // 长 key（*SdkVersion）必须优先：否则 minSdk 的前缀正则会撞进 minSdkVersion，值部分把 "Version" 当数字吞掉
  const keys = field.endsWith("Sdk") ? [field.replace(/Sdk$/, "SdkVersion"), field] : [field];
  for (const key of keys) {
    const re = new RegExp(`((?<![\\w.$])${key}[ \\t]*=?[ \\t]*)(?:"[^"]*"|'[^']*'|[\\w.]+)`);
    if (re.test(text)) {
      const rep = quoted ? `$1"${v}"` : `$1${v}`;
      return { ok: true, text: text.replace(re, rep) };
    }
  }
  // 字段缺失：SDK 类可插 android { 顶层；version/namespace/applicationId 插 defaultConfig { }
  const m = /(^|\n)([ \t]*)android\s*\{/.exec(text);
  if (!m) return { ok: false, text, msg: "build.gradle 里没找到 android { } 块" };
  if (field.endsWith("Sdk")) {
    const lineEnd = text.indexOf("\n", m.index);
    if (lineEnd < 0) return { ok: false, text, msg: "android { 块格式异常" };
    const indent = m[2] + "    ";
    const line = kts ? `${indent}${field} = ${v}` : `${indent}${field} ${v}`;
    return { ok: true, text: text.slice(0, lineEnd + 1) + line + "\n" + text.slice(lineEnd + 1) };
  }
  // M461：versionCode/versionName/namespace/applicationId 缺失时插 defaultConfig { }（找不到就插 android 顶层）
  const dc = /(^|\n)([ \t]*)defaultConfig\s*\{/.exec(text);
  const anchor = dc ?? m;
  const anchorEnd = anchor.index + anchor[0].length - 1; // 指向「{」
  const lineEnd = text.indexOf("\n", anchorEnd);
  if (lineEnd < 0) return { ok: false, text, msg: "gradle 块格式异常，插不进" };
  const indent = (anchor[2] || m[2]) + "    ";
  const valStr = quoted ? `"${v}"` : v;
  const line = kts ? `${indent}${field} = ${valStr}` : `${indent}${field} ${valStr}`;
  return { ok: true, text: text.slice(0, lineEnd + 1) + line + "\n" + text.slice(lineEnd + 1) };
}

/** 列出 dependencies { } 里所有依赖坐标（implementation / api / compileOnly / ...） */
export function listGradleDeps(text: string): string[] {
  const m = /(^|\n)dependencies\s*\{([\s\S]*?)\n\}/.exec(text);
  if (!m) return [];
  const out = new Set<string>();
  for (const line of m[2].split(/\r?\n/)) {
    const t = line.trim();
    if (!t || t.startsWith("//")) continue;
    // 括号式：implementation("...") / implementation('...')
    const p = /^\s*(\w+)\(\s*["']([^"']+)["']\s*(,\s*(\w+))?\s*\)\s*(\/\/.*)?$/.exec(t);
    if (p) {
      out.add(p[2]);
      continue;
    }
    // 空格式：implementation "..."  /  implementation("...") 不带冒号的普通行
    const s = /^\s*(\w+)\s+["']([^"']+)["']\s*(\/\/.*)?$/.exec(t) ?? /^\s*(\w+)\(\s*["']([^"']+)["']\s*\)\s*(\/\/.*)?$/.exec(t);
    if (s) out.add(s[2]);
  }
  return [...out];
}

/** 往 dependencies { } 追加一条。没有 dependencies 块就报错（不猜工程结构）。 */
export function addGradleDep(text: string, coord: string): { ok: boolean; text: string; msg?: string } {
  const c = coord.trim();
  if (!/^[\w\.\-]+\s*:\s*[\w\.\-]+(\s*:\s*[\w\.\-*]+)?$/.test(c)) {
    return { ok: false, text, msg: "坐标格式不对（group:artifact[:version]）" };
  }
  const m = /(^|\n)dependencies\s*\{/.exec(text);
  if (!m) return { ok: false, text, msg: "没找到 dependencies 块" };
  const braceIdx = m.index + m[0].length - 1;
  const style = /dependencies\s*\{\s*\r?\n\s*implementation\(/.test(text) ? "paren" : "space";
  const line = style === "paren" ? `    implementation("${c}")` : `    implementation "${c}"`;
  return { ok: true, text: text.slice(0, braceIdx + 1) + "\n" + line + text.slice(braceIdx + 1) };
}

/** 删掉某条依赖（只删坐标完全匹配的那行，保留块内其它内容） */
export function removeGradleDep(text: string, coord: string): { ok: boolean; text: string; msg?: string } {
  const esc = coord.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
  const re = new RegExp(`^\\s*(\\w+)(\\(|\\s+)\\s*["']${esc}["']\\s*(\\))?\\s*(//.*)?$`, "m");
  if (!re.test(text)) return { ok: false, text, msg: "没找到这条依赖" };
  return { ok: true, text: text.replace(re, "") };
}

function esc(s: string): string {
  return s.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

/** M559：从 AndroidManifest.xml 的 <manifest> 开标签读 android:versionCode / versionName。
 *  只认 <manifest ...> 这一行的属性，避免把子元素里的同名属性当成清单版本。 */
export function parseManifestVersion(xml: string): { versionCode: number | null; versionName: string | null } {
  if (!xml) return { versionCode: null, versionName: null };
  const m = /<manifest\b[^>]*>/i.exec(xml);
  if (!m) return { versionCode: null, versionName: null };
  const head = m[0];
  const vc = /android:versionCode\s*=\s*"(\d+)"/i.exec(head);
  const vn = /android:versionName\s*=\s*"([^"]*)"/i.exec(head);
  return { versionCode: vc ? Number(vc[1]) : null, versionName: vn ? vn[1] : null };
}

/** M559：把 versionCode/versionName 写进 manifest 的 <manifest> 开标签（有则替换，无则插入）。 */
export function setManifestVersion(xml: string, versionCode: number, versionName: string): string {
  if (!xml) return xml;
  let out = xml;
  const setAttr = (src: string, name: "versionCode" | "versionName", val: string): string => {
    const re = new RegExp(`(android:${name}\\s*=\\s*)"[^"]*"`, "i");
    const hit = re.exec(src);
    if (hit) {
      const rep = `${hit[1]}"${val}"`;
      return src.slice(0, hit.index) + rep + src.slice(hit.index + hit[0].length);
    }
    const m = /<manifest\b[^>]*>/i.exec(src);
    if (!m) return src;
    const tag = m[0];
    const next = tag.endsWith("/>")
      ? tag.replace(/\s*\/>$/, ` android:${name}="${val}"/>`)
      : tag.replace(/>$/, ` android:${name}="${val}">`);
    return src.slice(0, m.index) + next + src.slice(m.index + tag.length);
  };
  out = setAttr(out, "versionCode", String(versionCode));
  out = setAttr(out, "versionName", String(versionName).replace(/"/g, ""));
  return out;
}

export interface VersionSyncResult {
  versionCode: number;
  versionName: string;
  gradleText: string;
  manifestText: string;
  /** 任一文件内容发生变化（需要写回磁盘） */
  changed: boolean;
  /** 同步说明，给构建日志用 */
  notes: string[];
}

/** M559：build.gradle 与 AndroidManifest.xml 的 versionCode/versionName 双向同步。
 *
 *  规则（用户 12-10 拍板）：
 *   · versionCode 取两边**较大值** —— 版本只能升不能降，否则系统会拒绝覆盖安装；
 *   · versionName 优先用清单里的非空值，其次 gradle，再兜底 "1.0"；
 *   · 某一边文件内容为空（项目里没有 / 没读到）就只同步另一边，不凭空造文件。
 *
 *  纯函数：只返回同步后的文本，落盘由调用方负责。
 */
export function syncVersionConfig(gradleText: string, manifestText: string, kts = false): VersionSyncResult {
  const notes: string[] = [];
  const gv = parseGradleVersion(gradleText || "");
  const mv = parseManifestVersion(manifestText || "");
  const codes = [gv.versionCode, mv.versionCode].filter((n): n is number => typeof n === "number" && n > 0);
  const versionCode = codes.length ? Math.max(...codes) : 1;
  const versionName =
    (mv.versionName && mv.versionName.trim()) || (gv.versionName && gv.versionName.trim()) || "1.0";

  if (gv.versionCode != null && mv.versionCode != null && gv.versionCode !== mv.versionCode) {
    notes.push(`versionCode 不一致：build.gradle=${gv.versionCode} / manifest=${mv.versionCode} → 统一为 ${versionCode}`);
  }
  if (gv.versionName && mv.versionName && gv.versionName !== mv.versionName) {
    notes.push(`versionName 不一致：build.gradle="${gv.versionName}" / manifest="${mv.versionName}" → 统一为 "${versionName}"`);
  }

  let gOut = gradleText || "";
  if (gradleText) {
    const r1 = setAppConfigField(gOut, "versionCode", String(versionCode), kts);
    if (r1.ok) gOut = r1.text;
    const r2 = setAppConfigField(gOut, "versionName", versionName, kts);
    if (r2.ok) gOut = r2.text;
    if (!r1.ok && !r2.ok) notes.push(`build.gradle 里没找到 versionCode/versionName 字段，未改动（${r1.msg || r2.msg || "?"}）`);
  }

  let mOut = manifestText || "";
  if (manifestText) {
    mOut = setManifestVersion(mOut, versionCode, versionName);
  }

  return {
    versionCode,
    versionName,
    gradleText: gOut,
    manifestText: mOut,
    changed: gOut !== (gradleText || "") || mOut !== (manifestText || ""),
    notes,
  };
}

export interface DirectionalSyncResult {
  text: string;
  changed: boolean;
  versionCode: number | null;
  versionName: string | null;
}

/** M559b：以「刚保存的 manifest」为准，把版本号写到 build.gradle（后编辑者为准）。 */
export function applyManifestVersionToGradle(
  gradleText: string,
  manifestText: string,
  kts = false,
): DirectionalSyncResult {
  const mv = parseManifestVersion(manifestText);
  if (!gradleText || (mv.versionCode == null && !mv.versionName)) {
    return { text: gradleText, changed: false, ...mv };
  }
  let out = gradleText;
  if (mv.versionCode != null) {
    const r = setAppConfigField(out, "versionCode", String(mv.versionCode), kts);
    if (r.ok) out = r.text;
  }
  if (mv.versionName) {
    const r = setAppConfigField(out, "versionName", mv.versionName, kts);
    if (r.ok) out = r.text;
  }
  return { text: out, changed: out !== gradleText, ...mv };
}

/** M559b：以「刚保存的 build.gradle」为准，把版本号写到 manifest（后编辑者为准）。 */
export function applyGradleVersionToManifest(
  manifestText: string,
  gradleText: string,
): DirectionalSyncResult {
  const gv = parseGradleVersion(gradleText || "");
  if (!manifestText || (gv.versionCode == null && !gv.versionName)) {
    return { text: manifestText, changed: false, ...gv };
  }
  const vc = gv.versionCode ?? 1;
  const vn = gv.versionName ?? "1.0";
  const out = setManifestVersion(manifestText, vc, vn);
  return { text: out, changed: out !== manifestText, versionCode: vc, versionName: vn };
}

export interface PackageSyncResult {
  text: string;
  changed: boolean;
  pkg: string | null;
}

/** 从 manifest 开标签上取 package="..."（不认子元素里的同名属性） */
export function parseManifestPackage(text: string): string | null {
  const open = text.match(/<manifest\b[^>]*>/i);
  const scope = open ? open[0] : text;
  const m = scope.match(/(?:android:)?package\s*=\s*["']([^"']+)["']/i);
  return m ? m[1] : null;
}

/** M559c：以「刚保存的 manifest」为准，把包名同步到 build.gradle。
 *  applicationId 总是跟着改；namespace 只在「原来 namespace == 旧 applicationId」时才改
 *  （否则 namespace 是源码包名，跟 applicationId 本来就不同，不能一概覆盖）。 */
export function applyManifestPackageToGradle(
  gradleText: string,
  manifestText: string,
  kts = false,
): PackageSyncResult {
  const pkg = parseManifestPackage(manifestText);
  if (!gradleText || !pkg) return { text: gradleText, changed: false, pkg };
  const cur = parseGradlePackage(gradleText);
  let out = gradleText;
  const r1 = setAppConfigField(out, "applicationId", pkg, kts);
  if (r1.ok) out = r1.text;
  if (cur.namespace && cur.applicationId && cur.namespace === cur.applicationId) {
    const r2 = setAppConfigField(out, "namespace", pkg, kts);
    if (r2.ok) out = r2.text;
  }
  return { text: out, changed: out !== gradleText, pkg };
}

/** M559c：以「刚保存的 build.gradle」为准，把 applicationId（没就 namespace）写成 manifest 的 package。 */
export function applyGradlePackageToManifest(
  manifestText: string,
  gradleText: string,
): PackageSyncResult {
  const gp = parseGradlePackage(gradleText || "");
  const pkg = gp.applicationId || gp.namespace || null;
  if (!manifestText || !pkg) return { text: manifestText, changed: false, pkg };
  const r = forceManifestPkg(manifestText, pkg);
  return { text: r.text, changed: r.changed, pkg };
}

/** M559：从 build.gradle 读 Java 语言级别（sourceCompatibility / targetCompatibility），默认 11。
 *  支持 `1.8` / `11` / `JavaVersion.VERSION_1_8` 写法；ECJ 上限是 11，超过 11 钳回 11，低于 8 钳到 8。 */
export function parseJavaLevel(text: string): number {
  const m = /(?:source|target)Compatibility\s*=?\s*(?:JavaVersion\.VERSION_)?["']?(\d+(?:\.\d+)?)["']?/i.exec(text || "");
  if (!m) return 11;
  const parts = m[1].split(".");
  const v = parts.length > 1 ? Number(parts[1]) : Number(parts[0]);
  if (!Number.isFinite(v) || v <= 0) return 11;
  if (v < 8) return 8;
  return v > 11 ? 11 : v;
}

/** M566：老设备（Android 4.x）包名兼容检查。
 *  实测（i6200S / Android 4.1.2）：包名段含数字时安装器报「该数据包似乎已损坏」——
 *  com.momo.ReturnSystem2 装不上，改成 com.momo.ReturnSystem 后一次成功。
 *  返回含数字的包名段列表；minSdk 未知或 >= 21 时返回空（现代项目不提示，避免误报）。 */
export function pkgDigitSegments(pkg: string, minSdk: number | null): string[] {
  const name = (pkg || "").trim();
  if (!name || minSdk === null || !(minSdk < 21)) return [];
  return name.split(".").filter((seg) => /\d/.test(seg));
}
