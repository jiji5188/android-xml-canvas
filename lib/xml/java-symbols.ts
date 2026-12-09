// lib/xml/java-symbols.ts - M203：Java 类的轻量"符号表"
//
// 目标：不编译、纯文本，给 lint 提供"这个类自己声明了什么"，
// 让"用了未声明的标识符"这条检查有依据（而不是猜）。
//
// 读五类符号：
//   1. 类字段：`private int x;` / `public String title;` / `static final int N = 3;`
//   2. 构造器参数：`SubmitData(String title, String action, List<String> data, boolean isRt)`
//   3. 方法参数：`void f(int a, String b)`
//   4. 局部变量：方法体内 `int a = 0;` / `for (int i=0; ...)` / `String s = ...`
//   5. 本类方法名：`void doX() {}` / `int getFoo() {`
//
// 返回一个 Set，调用方（lint）用它判断"标识符 X 是否本类已知"。
// Kotlin 差异：`val x = 0` / `var y: Int = 0` / 无参数类型标注（`fun f(a: Int)`）
// 这里先做 Java；Kotlin 用 `isKotlin` 标志走宽松路径。

export interface JavaSymbols {
  /** 所有已声明标识符（字段+参数+局部变量+方法名+构造参数），用于"未声明"判断 */
  declared: Set<string>;
  /** 本类方法名（`this.method()` 调用不算未知） */
  methods: Set<string>;
}

const JAVA_KEYWORDS = new Set(
  (
    "abstract assert boolean break byte case catch char class const continue default do double else " +
    "enum extends final finally float for goto if implements import instanceof int interface long " +
    "native new package private protected public return short static strictfp super switch " +
    "synchronized this throw throws transient try void volatile while " +
    // M526：Java 10+ 上下文关键字（var 当类型/修饰时不该被当未声明；record/sealed/yield 同理）
    "var record sealed permits yield non-sealed " +
    // M205d：字面量不是标识符（之前报「用了 null/true/false 但没声明」）
    "null true false"
  ).split(/\s+/),
);

/** M526：Kotlin 关键字/软关键字——.kt 文件里这些不是未声明变量（for(x in ..) 的 in、when/is/as/object 等） */
const KOTLIN_KEYWORDS = new Set(
  (
    "as break class continue do else false for fun if in interface is null object package return super this throw true try " +
    "typealias typeof val var when while by catch constructor delegate dynamic field file finally get import init param " +
    "property receiver set setparam where actual abstract annotation companion const crossinline data enum expect external " +
    "final infix inline inner internal lateinit noinline open operator out override private protected public reified sealed " +
    "suspend tailrec vararg it"
  )
    .split(/\s+/)
    .filter(Boolean),
);

/** 类型名（含泛型/数组）—— 用来从声明里抠出"被声明的变量名" */
const TYPE_RE =
  // 类型：可带泛型 <...>、数组 []、嵌套点号；变量名：下划线/数字
  /(?:[A-Z]\w*(?:\s*<[^>()]*>)?(?:\s*\[\s*\])*\s+|[A-Za-z_]\w*(?:\s*<[^>()]*>)?(?:\s*\[\s*\])*\s+)?([a-z_]\w*)/;

function collectDeclaredFromParams(paramText: string, out: Set<string>, isKotlin = false) {
  const parts = splitTopLevel(paramText, ",");
  for (let p of parts) {
    p = p.trim();
    if (!p) continue;
    if (isKotlin) {
      // Kotlin: name: Type → 取冒号前最后词
      const colon = p.indexOf(":");
      const left = (colon >= 0 ? p.slice(0, colon) : p).trim();
      const m2 = left.match(/([a-zA-Z_$]\w*)\s*$/);
      if (m2) out.add(m2[1]);
    } else {
      // Java: Type name → 取最后词（跳过类型）
      p = p.replace(/^final\s+/, "");
      const m = p.match(/([a-zA-Z_$]\w*)\s*$/);
      if (m) out.add(m[1]);
    }
  }
}

/** 按顶层逗号切分（<>/[]/() 里的逗号不当切割点） */
function splitTopLevel(s: string, sep: string): string[] {
  const out: string[] = [];
  let depth = 0;
  let cur = "";
  for (const ch of s) {
    if (ch === "<" || ch === "[" || ch === "(") depth++;
    else if (ch === ">" || ch === "]" || ch === ")") depth = Math.max(0, depth - 1);
    if (ch === sep && depth === 0) {
      out.push(cur);
      cur = "";
    } else cur += ch;
  }
  if (cur.trim()) out.push(cur);
  return out;
}

export function extractJavaSymbols(src: string, isKotlin = false): JavaSymbols {
  const declared = new Set<string>();
  const methods = new Set<string>();
  if (!src || !src.trim()) return { declared, methods };

  if (isKotlin) {
    // Kotlin：val/var 属性 + fun 参数 + 方法名
    for (const m of src.matchAll(/\b(?:val|var)\s+([a-z_]\w*)/g)) declared.add(m[1]);
    for (const m of src.matchAll(/\bfun\s+(?:\w+\s+)?([a-zA-Z_$]\w*)\s*\(([^)]*)\)/g)) {
      methods.add(m[1]);
      collectDeclaredFromParams(m[2] || "", declared, true);
    }
    // M207：Kotlin lambda 隐式参数 `it`（forEach { it } 最常见），否则必误报
    if (/\bit\b/.test(src)) declared.add("it");
    // M526：Kotlin `for (x in list)` / `for ((a, b) in pairs)` 的循环变量
    for (const m of src.matchAll(/\bfor\s*\(\s*\(?\s*([a-z_$]\w*)/g)) declared.add(m[1]);
    // M526：Kotlin 解构声明 `val (a, b) = ...`
    for (const m of src.matchAll(/\b(?:val|var)\s*\(([^)]*)\)/g)) {
      for (const p of (m[1] || "").split(",")) {
        const t = p.trim();
        if (/^[a-z_$]\w*$/.test(t)) declared.add(t);
      }
    }
    // `{ x -> ... }` / `{ a, b -> ... }` 显式 lambda 参数
    for (const m of src.matchAll(/\{\s*([a-z_]\w*(?:\s*,\s*[a-z_]\w*)*)\s*->/g)) {
      for (const p of (m[1] || "").split(",")) {
        const t = p.trim();
        if (t) declared.add(t);
      }
    }
    return { declared, methods };
  }

  // ===== Java 路径 =====

  // 1) 字段声明（类体里、方法外的 `修饰 类型 名;`）。用正则抓行首修饰 + 分号结尾的整行。
  // M208：类型允许嵌套泛型（Map<String, List<String>>）与注解，否则 cache / jsonString 这类名字会漏收 → 误报未声明
  //   只认「首字母大写类型」或基本类型，避免把 return / new / else 当类型名
  const PRIM =
    "int|long|double|float|char|boolean|byte|short|void|var";
  // M210b：`[]` 必须对基本类型也生效 —— `int[] attrsArray = {...}` 以前整行不匹配
  //   → attrsArray 漏收 → 误报「用了 attrsArray 但本类没声明」（真实案例：AutoFitRecyclerView）
  // M556：类型允许全限定名（android.widget.Button / java.util.List<...> / 外部类$内部类）——
  // 退件系统 `private android.widget.Button btnPrevPage, btnNextPage;` 整行漏收 → 误报「本类没声明」。
  const QTYPE = `(?:[a-z_]\\w*\\.)+[A-Z]\\w*(?:\\$\\w+)?`;
  const TYPE = `(?:${QTYPE}(?:\\s*<[^;=(){}]*>)?|[A-Z]\\w*(?:\\s*<[^;=(){}]*>)?|(?:${PRIM}))(?:\\s*\\[\\s*\\])*`;
  const fieldRe = new RegExp(
    `^\\s*(?:@\\w+(?:\\([^)]*\\))?\\s*)*(?:(?:public|private|protected|static|final|transient|volatile)\\s+)*${TYPE}\\s+([A-Za-z_]\\w*)\\s*(?:=|;)`,
    "gm",
  );
  for (const m of src.matchAll(fieldRe)) {
    const line = m[0];
    if (/^\s*(?:public|private|protected|static|final|transient|volatile)\s*$/.test(line)) continue;
    declared.add(m[1]);
  }

  // 1b) M210 多变量单语句：`private TextView tv_key, tv_value, right_ImageView;`
  //   以前只收第一个名字 → tv_value / right_ImageView 全报「本类没声明」。
  //   策略：先找回「类型 + 首个变量」的位置，再从那里往后吃逗号分隔的后续名字，遇到 ; 停。
  const declHeadRe = new RegExp(
    `(?:^|;|\\{|\\})\\s*(?:@\\w+(?:\\([^)]*\\))?\\s*)*(?:(?:public|private|protected|static|final|transient|volatile)\\s+)*${TYPE}\\s+([A-Za-z_]\\w*)`,
    "gm",
  );
  for (const m of src.matchAll(declHeadRe)) {
    declared.add(m[1]);
    const after = m.index! + m[0].length;
    let rest = src.slice(after, after + 400);
    // 只在「本语句」范围里找：到 ; 或 { 为止
    const stop = rest.search(/[;{}]/);
    if (stop >= 0) rest = rest.slice(0, stop);
    // M556：逐段判定——每段开头是标识符、后面跟 = / [ / 结尾 才算声明符。
    // 旧 lookahead 在 `btnPrevPage = null, btnNextPage;` 第二段遇到 ; 就放弃，多变量只剩第一个。
    for (const part of rest.split(",")) {
      const pm = part.match(/^\s*([A-Za-z_]\w*)\s*(?:=|\[|$)/);
      if (pm) declared.add(pm[1]);
    }
  }

  // 2) 构造器 / 方法参数
  // M208：一个类可能有好几个构造器，以前只用 exec 取第一个 → 第二个构造器的参数全被当成"未声明"
  //（真实报错：public DataManager(..., int pagesize) 里的 pagesize 被报未声明）
  const classNames = new Set<string>();
  for (const m of src.matchAll(/\b(?:class|enum|interface)\s+([A-Z]\w*)/g)) classNames.add(m[1]);
  for (const cn of classNames) {
    for (const m of src.matchAll(new RegExp(`\\b${cn}\\s*\\(([^)]*)\\)`, "g"))) {
      collectDeclaredFromParams(m[1] || "", declared);
    }
  }
  if (classNames.size === 0) {
    // 只有代码片段（没有 class 声明）时，退回首个首字母大写的 `Name(...)`
    const ctorM = /^\s*(?:public|private|protected)?\s*([A-Z]\w*)\s*\(([^)]*)\)/m.exec(src);
    if (ctorM) collectDeclaredFromParams(ctorM[2], declared);
  }

  // 方法参数：`returnType name(params) {` 或 `abstract ... name(params);`
  const methodSigRe =
    /^\s*(?:(?:public|private|protected|static|final|abstract|synchronized|native)\s+)*(?:[\w.<>\[\],\s]+?\s)?([a-z_]\w*)\s*\(([^)]*)\)\s*[{;]/gm;
  for (const m of src.matchAll(methodSigRe)) {
    methods.add(m[1]);
    collectDeclaredFromParams(m[2] || "", declared);
  }

  // 3b) M208 全局参数兜底：签名跨行 / 方法名在下一行 / 匿名类等方法，methodSigRe 会漏
  //      对所有 `(...) ` 括号组，逐段判断是否为「类型+参数名」形式，是就收参数名。
  //      宁可多收（只造成误报变漏报），不可漏收（造成误报）
  const PARAM_ITEM = new RegExp(
    `^(?:(?:public|private|protected|static|final|transient|volatile|@\\w+\\s*)*${TYPE}\\s+([a-z_]\\w*))$`,
  );
  for (const g of src.matchAll(/\(([^()]*)\)/g)) {
    for (const part of splitTopLevel(g[1], ",")) {
      const p = part.replace(/^\s*final\s+/, "").trim();
      if (!p) continue;
      const pm = PARAM_ITEM.exec(p);
      if (pm) declared.add(pm[1]);
    }
  }

  // 4) 局部变量（方法体内 `int a = 0;` / `for (int i=0; ...)`）
  // M208：同样允许嵌套泛型与 final / 注解
  const localRe = new RegExp(
    `(?<!\\w)(?:final\\s+)?${TYPE}\\s+([a-z_]\\w*)\\s*(?:=|[;,(])`,
    "g",
  );
  for (const m of src.matchAll(localRe)) declared.add(m[1]);

  // 4a) M210 局部多变量：`int a = 0, b = 1;` —— 同样把逗号后面的名字收进来
  for (const m of src.matchAll(declHeadRe)) {
    const after = m.index! + m[0].length;
    let rest = src.slice(after, after + 400);
    const stop = rest.search(/[;{}]/);
    if (stop >= 0) rest = rest.slice(0, stop);
    for (const mm of rest.matchAll(/,\s*([A-Za-z_]\w*)\s*(?=[,=]|$)/g)) declared.add(mm[1]);
  }

  // 4b) M203b: catch (Exception e) → e
  for (const m of src.matchAll(/\bcatch\s*\(([^)]*)\)/g)) collectDeclaredFromParams(m[1] || "", declared);

  // 4c) M203b: 增强 for `for (String s : list)` → s
  for (const m of src.matchAll(/\bfor\s*\(\s*(?:final\s+)?[A-Za-z_][\w.<>\[\]]*\s+([a-z_]\w*)\s*:/g)) {
    declared.add(m[1]);
  }

  // 4d) M203b: lambda 参数 `v -> ...` / `(a, b) -> ...`
  for (const m of src.matchAll(/\(\s*([a-z_]\w*(?:\s*,\s*[a-z_]\w*)*)\s*\)\s*->/g)) {
    for (const p of (m[1] || "").split(",")) {
      const t = p.trim();
      if (t) declared.add(t);
    }
  }
  for (const m of src.matchAll(/(?:^|[^\w.])([a-z_]\w*)\s*->/g)) declared.add(m[1]);

  // 4e) M203b: 泛型类型变量 `<T>` / `<T, R>`
  for (const m of src.matchAll(/<\s*([A-Z]\w*(?:\s*,\s*[A-Z]\w*)*)\s*>/g)) {
    for (const p of (m[1] || "").split(",")) {
      const t = p.trim();
      if (t) declared.add(t);
    }
  }

  // `this.xxx` / `super.xxx` 字段（补全 this 引用的字段名）
  for (const m of src.matchAll(/(?:this|super)\.([a-z_]\w*)/g)) declared.add(m[1]);

  // 4f) M526：instanceof 模式变量 `x instanceof Foo f` → f（Java 16+）
  for (const m of src.matchAll(/\binstanceof\s+[A-Z][\w.$]*(?:\s*<[^<>;(){}]*>)?(?:\s*\[\s*\])*\s+([a-z_$]\w*)/g)) {
    declared.add(m[1]);
  }

  // 4g) M526：switch 模式变量 `case Foo f ->` / `case Foo f:`（Java 21 模式匹配）
  for (const m of src.matchAll(/\bcase\s+[A-Z][\w.$<>,\[\]\s()]*?\s([a-z_$]\w*)\s*(?:->|:)/g)) {
    declared.add(m[1]);
  }

  // 4h) M526：record 组件 `record Foo(String a, int b)` → a, b（构造器参数即是字段）
  for (const m of src.matchAll(/\brecord\s+[A-Z]\w*\s*\(([^()]*)\)/g)) {
    collectDeclaredFromParams(m[1] || "", declared);
  }

  // 5) 把关键字排除掉（字段正则可能误抓 `int` 当变量名等）
  for (const k of JAVA_KEYWORDS) declared.delete(k);

  return { declared, methods };
}

/**
 * 在"已知符号表"前提下，找出语句里出现但**未声明、不是关键字、不是方法名、不是 import 的类名**的标识符。
 * 返回 [{ name, line, col }] 供 lint 精确下划线。
 *
 * 规则（保守，优先避免误报）：
 *   - 只在"表达式语句"行里查（`x==y;` / `x=y;` / 裸 `x;`）
 *   - 跳过 `new Type(...)` / `Type name = ...` 里的类型名（类型不算"用的变量"）
 *   - 跳过方法调用 `obj.method()` 里的 obj（可能是参数/字段传进来的，宽松）
 *   - 字符串/注释已被 mask，不会进来
 */
export interface UnknownSymbol {
  name: string;
  line: number;
  /** 1 起列号 */
  col: number;
  /** 长度 */
  len: number;
}

export function findUnknownSymbols(
  maskedCode: string,
  symbols: JavaSymbols,
  knownTypes: Set<string>,
  starts: number[],
  isKotlin = false,
): UnknownSymbol[] {
  const out: UnknownSymbol[] = [];
  const lines = maskedCode.split("\n");

  const prevMeaningful = (idx: number): string => {
    for (let j = idx - 1; j >= 0; j--) {
      const t = lines[j].trim();
      if (t) return t;
    }
    return "";
  };
  const nextMeaningful = (idx: number): string => {
    for (let j = idx + 1; j < lines.length; j++) {
      const t = lines[j].trim();
      if (t) return t;
    }
    return "";
  };

  for (let i = 0; i < lines.length; i++) {
    const ln = lines[i];
    // 只考虑"表达式语句"——末尾是 ; 且整行不是控制流/注解/声明
    const trimmed = ln.trim();
    if (!/;/.test(trimmed)) {
      // M215：整行只有一个裸标识符（如 `spy`）——Java 里没有任何合法语句长这样，
      // 以前因为「必须以 ; 结尾」直接跳过，导致明显的垃圾代码零报警。
      // 只有「上一行没写完 / 下一行是续行」时才放过（链式调用、数组初始化被拆行）。
      const bare = /^([a-z_$][\w$]*)$/.exec(trimmed);
      if (bare && !isKotlin) {
        const name = bare[1];
        const prev = prevMeaningful(i);
        const next = nextMeaningful(i);
        const continues =
          /[.(\[,=+\-*/&|?:<>]$/.test(prev) ||
          /^(\.|\(|,|\+|\-|\*|\/|&&|\|\||\?|:|->)/.test(next) ||
          /\b(return|new|throw|case|else|instanceof|extends|implements)$/.test(prev);
        if (
          !continues &&
          !symbols.declared.has(name) &&
          !symbols.methods.has(name) &&
          !knownTypes.has(name) &&
          !JAVA_KEYWORDS.has(name) &&
          !(isKotlin && KOTLIN_KEYWORDS.has(name))
        ) {
          out.push({ name, line: i + 1, col: ln.indexOf(name) + 1, len: name.length });
        }
      }
      continue;
    }
    // 跳过 import / package / 注解 / 控制流 / 方法签名 / 字段声明
    if (/^\s*(import|package|@|public\s|private\s|protected\s|static\s|final\s|class\s|interface\s|enum\s|void\s|\w+\s+\w+\s*\()/m.test(
      trimmed,
    ))
      continue;
    // 跳过 new Type() 的构造行
    const rowTokens = /(^|[^\w$])([A-Za-z_$][\w$]*)/g;
    let tm: RegExpExecArray | null;
    while ((tm = rowTokens.exec(ln))) {
      const name = tm[2];
      const prefix = tm[1];
      const col = (tm.index || 0) + (prefix ? prefix.length : 0) + 1;
      const before = ln.slice(0, tm.index + (prefix ? prefix.length : 0));
      const afterIdx = tm.index + (prefix ? prefix.length : 0) + name.length;
      // 跳过 new 后面的类型
      if (prefix?.trimEnd().endsWith("new")) continue;
      // M203b：成员访问（前面是 .）不算变量——`Build.VERSION.SDK_INT` 的 VERSION/SDK_INT
      if (before.trimEnd().endsWith(".")) continue;
      // M203b：大写开头按 Java 习惯是类型/常量，不当变量报（dsdxvbb/lhh4 是小写，仍会抓）
      if (/^[A-Z]/.test(name)) continue;
      if (symbols.declared.has(name)) continue;
      if (symbols.methods.has(name)) continue;
      if (knownTypes.has(name)) continue;
      if (JAVA_KEYWORDS.has(name)) continue;
      if (isKotlin && KOTLIN_KEYWORDS.has(name)) continue; // M526：Kotlin 关键字（in/is/as/when/object…）不是未声明变量
      // 跳过方法调用接收者：`name(` 或 `name.` 后面跟 ( / .
      const rest = ln.slice(afterIdx);
      if (/^\s*\(/.test(rest) || /^\s*\./.test(rest)) {
        // 方法调用/属性访问的接收者——宽松跳过（避免误报）
        continue;
      }
      // M203b：`name:` 是标签/case，`name[])` 等跳过
      if (/^\s*:/.test(rest)) continue;
      // M203b：注解 @name
      if (before.trimEnd().endsWith("@")) continue;
      // 跳过赋值左边 `x =`（x 没声明才报，但赋值左边的裸标识符基本就是 bug，保留报）
      out.push({ name, line: i + 1, col, len: name.length });
    }
  }
  return out;
}
