// lib/xml/java-typed-methods.ts — M528：按「接收者类型」判方法是否存在（取代全局白名单猜拼写错）
//
// 旧做法（findMethodTypos + KNOWN_METHODS 白名单）的根本问题：白名单永远补不完，
// 每用到一个新类/新方法就要再补一条。正确做法是「读这个类到底有哪些方法」：
//   recv.name()  → 解析 recv 的声明类型 T（变量声明 / 静态类名 / this→当前类）
//                → 查 T 的真实方法集（词库：项目类 + SDK 类，含继承链）
//                → name 不在该集里才报，且只在「该集里有个编辑距离≤2 的近似名」时给建议
//   类型解析不出来 / 该类型方法集查不到 → 一律跳过，不猜（宁漏报不误报）。
//
// 方法集来源由调用方通过 resolveMethodsFor(type) 注入（内部走 merged lexicon），
// 本模块只负责「定位调用点 + 解析接收者类型 + 判定」，纯函数、可单测。

import { extractDocSymbolTypes, type DocSymbolTypes } from "./doc-symbol-types";

export interface TypedMethodTypo {
  line: number;
  col: number;
  name: string;
  /** 接收者类型简名（报「T 里没有 name，是不是想写 X」用） */
  type: string;
  suggestion: string;
}

export interface FindTypedOpts {
  /** 解析某类型的全量方法名（含继承）；查不到该类型返回 undefined（→ 跳过不报） */
  resolveMethodsFor: (type: string) => Set<string> | undefined;
  /** 当前文件的主类简名（`this.` / 裸调用 归到它）；不传则裸调用跳过 */
  currentType?: string;
  /** isKotlin（.kt 的 this/变量解析略有差异） */
  isKotlin?: boolean;
  /** M529：全局方法名集合（任何类的真实方法）——名字在就绝不报（真方法就算类型解析/词库缺漏也放过） */
  hasAnywhere?: (name: string) => boolean;
}

/** 编辑距离 ≤ max 时返回最近的候选，否则 null（大小写不敏感 + 动词首字母不同不配） */
function nearestIn(set: Set<string>, name: string, max = 2): string | null {
  if (set.has(name)) return null;
  const lo = name.toLowerCase();
  let best: string | null = null;
  let bestD = max + 1;
  for (const cand of set) {
    if (cand === name) continue;
    const cl = cand.toLowerCase();
    if (cl.length < name.length - max || cl.length > name.length + max) continue;
    // 快筛：长度差太大直接跳
    let d = Math.abs(cl.length - lo.length);
    if (d > max) continue;
    // 精确编辑距离
    d = lev(lo, cl, max + 1);
    if (d > max) continue;
    // M353：只差开头动词（get↔set）且其余相同 → 是另一个方法，不配
    if (lo.length >= 2 && cl.length >= 2 && lo[0] !== cl[0] && lo.slice(1) === cl.slice(1)) continue;
    if (d < bestD || (d === bestD && (best === null || cand < best))) {
      best = cand;
      bestD = d;
    }
  }
  return best;
}

/** Levenshtein（带上限 early-exit，够判 ≤2 即可） */
function lev(a: string, b: string, cap: number): number {
  const m = a.length;
  const n = b.length;
  let prev = new Array(n + 1);
  let cur = new Array(n + 1);
  for (let j = 0; j <= n; j++) prev[j] = j;
  for (let i = 1; i <= m; i++) {
    cur[0] = i;
    let rowMin = i;
    for (let j = 1; j <= n; j++) {
      const cost = a[i - 1] === b[j - 1] ? 0 : 1;
      cur[j] = Math.min(prev[j] + 1, cur[j - 1] + 1, prev[j - 1] + cost);
      if (cur[j] < rowMin) rowMin = cur[j];
    }
    if (rowMin > cap) return cap + 1; // early exit
    const t = prev;
    prev = cur;
    cur = t;
  }
  return prev[n];
}

/** 从「方法名前的文本」抠接收者标识符（最后一个 `.ident` 的 ident；没有则裸调用） */
function receiverOf(before: string): string {
  // 往回找最近一个标识符（可能是变量/类名）
  const m = before.match(/([A-Za-z_$][\w$]*)\s*$/);
  return m ? m[1] : "";
}

export function findMethodTyposTyped(maskedCode: string, opts: FindTypedOpts): TypedMethodTypo[] {
  const { resolveMethodsFor, currentType, isKotlin, hasAnywhere } = opts;
  const docs: DocSymbolTypes = extractDocSymbolTypes(maskedCode, !!isKotlin);
  const out: TypedMethodTypo[] = [];
  const seen = new Set<string>(); // `${name}@${type}`
  const lines = maskedCode.split("\n");

  // 把某接收者名解析成「类型」：
  //   - this / super → currentType
  //   - 大写开头 → 静态类名 / 类本身
  //   - 小写 → 查文档符号表（变量声明类型）
  const typeOf = (recv: string): string | undefined => {
    if (!recv) return currentType || undefined;
    if (recv === "this" || recv === "super" || recv === "This" || recv === "Super") return currentType || undefined;
    if (/^[A-Z]/.test(recv)) return recv; // 类名直接当类型
    // 变量：取该名字最近的声明类型
    const decls = docs.vars.get(recv);
    if (!decls || !decls.length) return undefined;
    // 取最后一条（最靠近调用）的简单类型名
    const raw = decls[decls.length - 1].type || "";
    return rawTypeName(raw);
  };

  for (let i = 0; i < lines.length; i++) {
    const line = lines[i];
    // 接收者调用：recv.name(  —— 点前面是接收者，点后面是方法名
    for (const m of line.matchAll(/([A-Za-z_$][\w$]*)\s*\.\s*([a-z_][A-Za-z0-9_]*)\s*\(/g)) {
      const recv = m[1];
      const name = m[2];
      if (name.length <= 3) continue;
      // M529：`super.xxx(` 一律不判 —— 都是父类 override 调用，拼错根本编不过，报了只会误伤
      if (recv === "super") continue;
      // 方法名起点：整段匹配里第 2 个捕获（m[0].indexOf(name) 从匹配尾找名字）
      const nameStart = m.index + m[0].length - (name.length + (m[0].endsWith("(") ? 1 : 0));
      const type = typeOf(recv);
      const verdict = decide(name, type, resolveMethodsFor, hasAnywhere);
      if (verdict && !seen.has(name + "@" + type)) {
        seen.add(name + "@" + type);
        out.push({ line: i + 1, col: nameStart + 1, name, type: type || "?", suggestion: verdict });
      }
    }
    // 裸调用（this./当前类）：仅当 currentType 已知 且 动词开头
    if (currentType) {
      const BARE_VERB = /^(?:get|set|find|make|start|finish|show|add|remove|notify|post|run|is|has|on)/;
      for (const m of line.matchAll(/(?:^|[^.\w$])([a-z_][A-Za-z0-9_]*)\s*\(/g)) {
        const name = m[1];
        if (!BARE_VERB.test(name)) continue;
        if (name.length <= 3) continue;
        const nameStart = m.index === 0 ? 0 : m.index + 1;
        const verdict = decide(name, currentType, resolveMethodsFor, hasAnywhere);
        if (verdict && !seen.has(name + "@" + currentType)) {
          seen.add(name + "@" + currentType);
          out.push({ line: i + 1, col: nameStart + 1, name, type: currentType, suggestion: verdict });
        }
      }
    }
  }
  return out;
}

/** 判定：类型可解析 + name 不在该方法集 + 集里有近似名 → 返回近似名；否则 null（不报） */
function decide(
  name: string,
  type: string | undefined,
  resolveMethodsFor: (t: string) => Set<string> | undefined,
  hasAnywhere?: (name: string) => boolean,
): string | null {
  if (!type) return null;
  // M529：名字在任何类里都是真方法（项目自己声明的也算）→ 绝不报（防词库/类型解析缺漏导致误伤）
  if (hasAnywhere && hasAnywhere(name)) return null;
  const set = resolveMethodsFor(type);
  if (!set || set.size === 0) return null; // 该类型方法集查不到 → 不猜
  if (set.has(name)) return null;
  return nearestIn(set, name, 2);
}

/** `Context` / `List<String>` / `TextView[]` → 简单类名（去泛型/数组/包名） */
function rawTypeName(raw: string): string | undefined {
  if (!raw) return undefined;
  let t = raw.trim();
  const lt = t.indexOf("<");
  if (lt >= 0) t = t.slice(0, lt);
  t = t.replace(/\[\s*\]/g, "").trim();
  // 取最后一段（包名去掉）
  const seg = t.split(".").pop();
  return seg || undefined;
}

/** M528：当前文件的主类简名（class/object/interface/enum/record 的第一个），供 this./裸调用 归到它。
 *  单文件检查（use-lints）和项目扫描（project-lint）都用它。 */
export function primaryClassName(src: string): string | undefined {
  const m = /\b(?:class|object|interface|enum|record)\s+([A-Za-z_$][\w$]*)/.exec(src || "");
  return m ? m[1] : undefined;
}
