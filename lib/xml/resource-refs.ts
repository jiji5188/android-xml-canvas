// lib/xml/resource-refs.ts — M278/P2：打包前预检查「代码用到的 R.xxx 资源在 res/ 里是否存在」
//
// 只做「读」：扫 Java 源码里 `R.(type).name` 的引用，跟 res/ 文件名/values 资源名比对，
// 缺的列出来提前告警（不阻断打包，因为资源可能来自 aar/内置插件）。

/** M476：aapt2 里 string-array / integer-array / array 同为 array 类型，key 必须归一。 */
function canonType(t: string): string {
  return t === "string-array" || t === "integer-array" ? "array" : t;
}

/** 从 res/ 文件路径 + values/*.xml 内容，建一张 {resType → Set<name>} 表 */
export function buildResNameIndex(
  resFileNames: string[], // 形如 "drawable/foo.png" / "values/strings.xml" / "layout/main.xml"
  valuesXmlTexts?: Record<string, string>, // rel → values xml 文本（解析 string/color/dimen/style/...）
): Map<string, Set<string>> {
  const idx = new Map<string, Set<string>>();
  const add = (t: string, n: string) => {
    let s = idx.get(t);
    if (!s) { s = new Set(); idx.set(t, s); }
    s.add(n);
    // M555：style 名含点号时同时登记扁平别名（AppTheme.Green → AppTheme_Green）——
    // aapt2 生成的 Java 字段名就是这个扁平形式，Java 里只能写 R.style.AppTheme_Green。
    if (t === "style" && n.includes(".")) s.add(n.replace(/\./g, "_"));
  };
  for (const p of resFileNames) {
    const norm = p.replace(/\\/g, "/");
    const m = norm.match(/^([a-z]+)(-[^/]+)?\/([^/]+)\./i);
    if (m) {
      const dir = m[1];
      const base = m[3];
      const t = dirResType(dir);
      if (t) add(t, base);
    }
  }
  // values xml：解析 <string name> / <color name> / <dimen name> / <style name> / <string-array name>
  // M284：另外收两种 id 声明：`<item type="id" name>` 和 布局里的 `@+id/name`
  if (valuesXmlTexts) {
    for (const [rel, text] of Object.entries(valuesXmlTexts)) {
      const base = rel.replace(/^.*\//, "").replace(/\.xml$/, "");
      // 跳过 strings/ids/colors 等子集里的，name 才是资源名
      const re = /<(array|string|color|dimen|style|string-array|integer-array|bool|integer|fraction|declare-styleable)\s+[^>]*name\s*=\s*"([^"]+)"/g;
      let mm;
      while ((mm = re.exec(text)) !== null) {
        const tag = canonType(mm[1]);
        add(tag, mm[2]);
      }
      // M284：`<item type="id" name="x" />` 也是合法 id 声明（属性顺序不固定）
      const itemRe = /<item\b([^>]*)>/g;
      let im: RegExpExecArray | null;
      while ((im = itemRe.exec(text)) !== null) {
        const attrs = im[1];
        if (!/\btype\s*=\s*"id"/.test(attrs)) continue;
        const nm = attrs.match(/\bname\s*=\s*"([^"]+)"/);
        if (nm) add("id", nm[1]);
      }
      // M284：布局文件里的 @+id/x 也算声明（调用方把 layout 文本也传进来时生效）
      const plusIdRe = /@\+id\/([A-Za-z0-9_]+)/g;
      let pm: RegExpExecArray | null;
      while ((pm = plusIdRe.exec(text)) !== null) add("id", pm[1]);
    }
  }
  return idx;
}

function dirResType(dir: string): string | null {
  const d = dir.toLowerCase();
  // drawable / drawable-xxx / mipmap / layout / raw / anim / color / menu / xml / font
  if (/^drawable/.test(d)) return "drawable";
  if (/^mipmap/.test(d)) return "mipmap";
  if (/^layout/.test(d)) return "layout";
  if (/^raw/.test(d)) return "raw";
  if (/^anim/.test(d)) return "anim";
  if (/^color/.test(d)) return "color";
  if (/^menu/.test(d)) return "menu";
  if (/^xml/.test(d)) return "xml";
  if (/^font/.test(d)) return "font";
  return null;
}

/** 扫一段 Java 源码里所有 R.<type>.<name> 引用，返回 {type, name} 列表 */
export function collectResourceRefs(code: string): { type: string; name: string }[] {
  const out: { type: string; name: string }[] = [];
  const re = /\bR\.\s*([a-zA-Z][\w]*)\s*\.\s*([a-zA-Z_$][\w$]*)/g;
  let m;
  while ((m = re.exec(code)) !== null) {
    const t = m[1];
    const n = m[2];
    // 过滤掉明显不是资源类型（R 类自身方法/字段）
    if (["class", "string", "int"].includes(t)) continue;
    out.push({ type: t, name: n });
  }
  return out;
}

/** 扫 Java 源码里的第三方 import（jxl / com.google / org.apache 等，非 android/androidx/java 开头）
 * @param ownPackages 项目自己的包前缀（如 ["com.momo", "com.jiji.axv"]），这些不算外部依赖 */
export function collectExternalImports(codes: string[], ownPackages: string[] = []): string[] {
  const set = new Set<string>();
  const re = /\bimport\s+(?:static\s+)?([a-z][\w.]*)/g;
  for (const c of codes) {
    let m;
    while ((m = re.exec(c)) !== null) {
      const full = m[1]; // 形如 jxl.Workbook / com.google.gson.Gson / android.os.Bundle
      const segs = full.split(".");
      // 顶层：jxl → "jxl"；com.google → "com.google"；android/androidx/java/javax/kotlin 过滤
      const top = segs[0];
      if (/^(android|androidx|java|javax|kotlin)$/.test(top)) continue;
      // org.json / org.w3c 是 Android 框架自带（android.jar 里有），不需第三方 jar
      if (full.startsWith("org.json.") || full.startsWith("org.w3c.")) continue;
      const pkg = top.match(/^(com|org|io|net|io)$/i) ? segs.slice(0, 2).join(".") : top;
      // 项目自己的包（import com.momo.xxx.R / com.momo.xxx.YourClass）不算外部依赖
      if (ownPackages.some((o) => pkg === o || pkg.startsWith(o + ".") || full.startsWith(o + "."))) continue;
      set.add(pkg);
    }
  }
  return [...set];
}

/** 预检查：第三方 import 的顶层包，是否能在 libs 的 jar/aar 名字里对上（粗匹配） */
export function missingLibPackages(imports: string[], libPaths: string[]): string[] {
  const libText = libPaths.join(" ").toLowerCase();
  const out: string[] = [];
  for (const imp of imports) {
    // 取前两段匹配（com.google → 看 libs 里有没有含 google 的）
    const segs = imp.split(".").slice(0, 2).join("_");
    const key = imp.split(".").slice(0, 2).join(".");
    // 常见映射：jxl→jxl, com.google→google, org.apache→apache
    const aliases: Record<string, string> = {
      "com.google": "google", "org.apache": "apache", "org.json": "json", "com.squareup": "squareup", "com.fasterxml": "jackson", "com.ibm": "icu4j", "jxl": "jxl", "org.jsoup": "jsoup",
    };
    const token = aliases[key] || key.split(".").pop() || key;
    if (!libText.includes(token)) out.push(imp);
  }
  return out;
}
export function missingResourceRefs(
  codes: string[], // 各 java 文件文本
  idx: Map<string, Set<string>>,
): { type: string; name: string; files: number }[] {
  const fileSeen = new Map<string, Set<number>>(); // key = type/name → 在哪些文件索引里引用过
  codes.forEach((c, i) => {
    for (const r of collectResourceRefs(c)) {
      const key = r.type + "/" + r.name;
      let s = fileSeen.get(key);
      if (!s) { s = new Set(); fileSeen.set(key, s); }
      s.add(i);
    }
  });
  const missing: { type: string; name: string; files: number }[] = [];
  for (const [key, s] of fileSeen.entries()) {
    const slash = key.indexOf("/");
    const t = key.slice(0, slash);
    const n = key.slice(slash + 1);
    const set = idx.get(t);
    if (set && set.has(n)) continue; // res/ 里存在
    missing.push({ type: t, name: n, files: s.size });
  }
  missing.sort((a, b) => b.files - a.files);
  return missing;
}

/** M284：为「代码引用但 res 里没有」的资源生成占位，让 ECJ/D8 能过。
 *  目的不是假装功能正常，而是把「编不过」变成「编得过 + 明确告诉你哪些是占位」。
 *  - 先扫 payload 里所有 xml 的 `@+id/x`，已声明的 id 不再补（否则 aapt2 报重复定义）
 *  - id/string/dimen/color/bool/integer/fraction/style → values 占位
 *  - drawable/mipmap → 透明 shape；layout → 空 FrameLayout；menu/anim/animator/xml/raw → 最小骨架
 *  返回新的 files（不修改入参）+ 实际补了哪些 key。 */
export function stubMissingRefs(
  files: { path: string; text: string; base64?: string }[],
  missing: { type: string; name: string }[],
): { files: { path: string; text: string; base64?: string }[]; stubbed: string[]; skipped: string[] } {
  type StubFile = { path: string; text: string; base64?: string };
  const out: StubFile[] = files.map((f) => ({ path: f.path, text: f.text, ...(f.base64 ? { base64: f.base64 } : {}) }));
  const have = new Set(out.map((f) => f.path));

  // v1.94-rc + M475：预扫项目 values xml 已定义资源名（含纯 <array>、变体目录 values-night/values-v21）
  // 已定义不补桩，否则 axv_stub.xml 和项目同名资源撞值，aapt2 link 报 "conflicting value"
  // key = type:name:qualifier（qualifier 取自 values 目录后缀，如 night/v21），同名不同配置互不冲突
  const definedInProject = new Set<string>();
  const definedRe = /<(array|string|color|dimen|style|string-array|integer-array|bool|integer|fraction|plurals|declare-styleable)\s+[^>]*name\s*=\s*"([^"]+)"/g;
  for (const f of out) {
    if (!f.text || !/\.xml$/i.test(f.path)) continue;
    // values/xxx.xml、values-night/xxx.xml、values-v21/xxx.xml
    const vm = f.path.match(/^(values(?:-\w+)?)[/\\][^/\\]+\.xml$/i);
    if (!vm) continue;
    const qualifier = (vm[1].replace(/^values/i, "").slice(1) || ""); // "" | "night" | "v21"
    let dm: RegExpExecArray | null;
    definedRe.lastIndex = 0;
    while ((dm = definedRe.exec(f.text)) !== null) definedInProject.add(canonType(dm[1]) + ":" + dm[2] + ":" + qualifier);
  }
  // M476b：目录型资源（color/x.xml、drawable/x.png、menu/x.xml…）文件名即资源名，也是"已定义"。
  // 不登记的话 @color/x 引用会被误判缺失 → 桩里再定义一份 → 和项目同名文件撞（aapt2 conflicting value）。
  const dirFileRe = /^([a-z]+)(?:-([\w]+))?[/\\]([^/\\]+)\.[A-Za-z0-9.]+$/;
  for (const f of out) {
    const dm2 = f.path.match(dirFileRe);
    if (!dm2) continue;
    const t = canonType(dirResType(dm2[1]) || "");
    if (!t) continue; // values 等目录上面已按内容收
    definedInProject.add(t + ":" + dm2[3] + ":" + (dm2[2] || ""));
  }

  // M555：点号 style 的扁平别名（AppTheme.Green → AppTheme_Green）。空桩绝不能与它们撞名：
  // aapt2 的 R 字段会把两个资源去重/串位，运行时 setTheme(R.style.AppTheme_Green) 指到本体或空桩
  // → 切主题无任何变化（退件系统2 实例）。
  const styleAlias = new Set<string>();
  for (const f of out) {
    if (!f.text || !/^values(-[^/]+)?[/\\][^/\\]+\.xml$/i.test(f.path)) continue;
    const re = /<style\s+[^>]*\bname\s*=\s*"([^"]+)"/g;
    let sm: RegExpExecArray | null;
    while ((sm = re.exec(f.text)) !== null) {
      if (sm[1].includes(".")) styleAlias.add(sm[1].replace(/\./g, "_"));
    }
  }

  // 布局/菜单里用 @+id/ 声明过的 id 已在 res 中，不能再补 <item type="id">
  const declaredIds = new Set<string>();
  for (const f of out) {
    if (!f.text) continue;
    const re = /@\+id\/([A-Za-z0-9_]+)/g;
    let m: RegExpExecArray | null;
    while ((m = re.exec(f.text)) !== null) declaredIds.add(m[1]);
  }

  const values: string[] = [];
  const stubbed: string[] = [];
  const skipped: string[] = [];
  const seen = new Set<string>();

  const addVal = (key: string, line: string) => {
    if (seen.has(key)) return;
    seen.add(key);
    values.push("    " + line);
    stubbed.push(key);
  };

  for (const r of missing) {
    const key = r.type + "/" + r.name;
    const name = r.name;
    if (!/^[A-Za-z_][A-Za-z0-9_]*$/.test(name)) continue; // R 里根本不可能有这种名字

    // M475/M476b 统一守卫：项目默认配置已定义就不补桩（防 axv_stub 撞值）。
    // M476b 起对【所有类型】生效：values 类按内容收录，目录型（color/drawable/menu…）按文件名收录。
    // drawable/menu/anim 等原来不走这个守卫，导致 res/color/chip_text.xml 和桩撞值（退件系统实报）。
    if (definedInProject.has(canonType(r.type) + ":" + name + ":")) { skipped.push(key); continue; }

    if (r.type === "id") {
      if (declaredIds.has(name)) { skipped.push(key); continue; }
      addVal(key, `<item type="id" name="${name}" />`);
      continue;
    }
    if (r.type === "string") { addVal(key, `<string name="${name}" />`); continue; }
    if (r.type === "color") { addVal(key, `<color name="${name}">#00000000</color>`); continue; }
    if (r.type === "dimen") { addVal(key, `<dimen name="${name}">0dp</dimen>`); continue; }
    if (r.type === "bool") { addVal(key, `<bool name="${name}">false</bool>`); continue; }
    if (r.type === "integer") { addVal(key, `<integer name="${name}">0</integer>`); continue; }
    if (r.type === "fraction") { addVal(key, `<fraction name="${name}">50%</fraction>`); continue; }
    if (r.type === "style") {
      // M555：与点号 style 扁平名相同的「缺样式」不补桩——那是 aapt2 已存在的 R 字段，补空桩会串位。
      if (styleAlias.has(name)) { skipped.push(key); continue; }
      addVal(key, `<style name="${name}" parent="" />`);
      continue;
    }
    if (r.type === "plurals") { addVal(key, `<plurals name="${name}"><item quantity="other">%s</item></plurals>`); continue; }
    if (r.type.endsWith("array")) {
      addVal(key, `<${r.type} name="${name}" />`); continue;
    }

    if (r.type === "drawable" || r.type === "mipmap") {
      const p = `drawable/${name}.xml`;
      if (have.has(p)) { skipped.push(key); continue; }
      have.add(p);
      out.push({
        path: p,
        text: `<?xml version="1.0" encoding="utf-8"?>\n<shape xmlns:android="http://schemas.android.com/apk/res/android">\n    <solid android:color="#00000000" />\n</shape>\n`,
      });
      stubbed.push(key);
      continue;
    }
    if (r.type === "layout") {
      const p = `layout/${name}.xml`;
      if (have.has(p)) { skipped.push(key); continue; }
      have.add(p);
      out.push({
        path: p,
        text: `<?xml version="1.0" encoding="utf-8"?>\n<!--axv-stub-->\n<FrameLayout xmlns:android="http://schemas.android.com/apk/res/android"\n    android:layout_width="match_parent" android:layout_height="match_parent" />\n`,
      });
      stubbed.push(key);
      continue;
    }
    if (r.type === "menu" || r.type === "anim" || r.type === "animator" || r.type === "xml") {
      const p = `${r.type}/${name}.xml`;
      if (have.has(p)) { skipped.push(key); continue; }
      have.add(p);
      const root = r.type === "menu" ? "menu" : r.type === "xml" ? "x" : "set";
      out.push({ path: p, text: `<?xml version="1.0" encoding="utf-8"?>\n<${root} xmlns:android="http://schemas.android.com/apk/res/android" />\n` });
      stubbed.push(key);
      continue;
    }
    if (r.type === "raw") {
      const p = `raw/${name}.txt`;
      if (have.has(p)) { skipped.push(key); continue; }
      have.add(p);
      out.push({ path: p, text: "placeholder" });
      stubbed.push(key);
      continue;
    }
    skipped.push(key);
  }

  if (values.length) {
    const p = "values/axv_stub_ids.xml";
    const existing = out.find((f) => f.path === p);
    const body = `<?xml version="1.0" encoding="utf-8"?>\n<resources>\n${values.join("\n")}\n</resources>\n`;
    if (existing) existing.text = (existing.text || "") + "\n" + values.join("\n");
    else if (!have.has(p)) out.push({ path: p, text: body });
  }
  return { files: out, stubbed, skipped };
}
