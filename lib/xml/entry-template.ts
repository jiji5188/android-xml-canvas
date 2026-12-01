// lib/xml/entry-template.ts
// M493：项目管理面板「新建文件」自动写入默认模板内容。
// 背景：新建出来的是 0 字节空文件，打开后一片空白没有任何引导；
//       xml 至少要有声明行，java/kt 至少要有包名和类骨架（包名从父目录的 java/kotlin 路径推导）。
//
// 为什么放在 lib：纯函数可单测；ProjectPanel doCreate 只负责把结果传给 createEntry。

/** 父目录 rel → java 包名（取 /java/ 或 /kotlin/ 之后的部分，段必须都是合法标识符）；推不出来返回 null */
export function packageOfRel(rel: string): string | null {
  const p = rel.replace(/\\/g, "/").replace(/\/+$/, "");
  const m = /(?:^|\/)(?:java|kotlin)\/(.+)$/.exec(p);
  if (!m) return null;
  const segs = m[1].split("/").filter((s) => s && /^[A-Za-z_][A-Za-z0-9_]*$/.test(s));
  return segs.length ? segs.join(".") : null;
}

/** 文件名 → 合法 Java 类名（非法字符转 _，数字开头加前缀） */
function toJavaIdent(raw: string): string {
  const s = raw.replace(/[^A-Za-z0-9_]/g, "_");
  return /^[A-Za-z_]/.test(s) ? s : "_" + s;
}

/**
 * 新建文件的默认内容。不认识的扩展名返回 null（保持空文件）。
 * - .xml → <?xml version="1.0" encoding="utf-8"?>
 * - .java → package xxx; + public class 文件名 { }
 * - .kt   → package xxx + class 文件名 { }
 */
export function entryTemplate(name: string, parentRel: string): string | null {
  const n = name.toLowerCase();
  if (n.endsWith(".xml")) {
    return '<?xml version="1.0" encoding="utf-8"?>\n';
  }
  if (n.endsWith(".java")) {
    const cls = toJavaIdent(name.slice(0, name.length - 5));
    const pkg = packageOfRel(parentRel);
    return (pkg ? `package ${pkg};\n\n` : "") + `public class ${cls} {\n\n}\n`;
  }
  if (n.endsWith(".kt")) {
    const cls = toJavaIdent(name.slice(0, name.length - 3));
    const pkg = packageOfRel(parentRel);
    return (pkg ? `package ${pkg}\n\n` : "") + `class ${cls} {\n\n}\n`;
  }
  return null;
}
