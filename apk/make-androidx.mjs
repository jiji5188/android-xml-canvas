// apk/make-androidx.mjs — M267：收集 androidx 库（jar/aar）到 apk/assets/androidx/
// 来源（按优先级）：
//   1) 已存在的 apk/assets/androidx/（上次收集的结果，增量补）
//   2) 本机 Gradle 缓存 transforms-3（classes.jar）
//   3) 本机 Gradle 缓存 modules-2（aar/jar 原件）
// 设备端 BuildApkHelper.ensureAndroidx() 会把这些文件解压（aar 取 classes.jar）到 cache，
// 自动拼进 ECJ/D8 classpath。依赖 androidx 的项目不用手动拷 aar。
//
// 用法：node apk/make-androidx.mjs [--full]
// 依赖：本机 Gradle 缓存（~/.gradle/caches）
import fs from "node:fs";
import path from "node:path";
import os from "node:os";
import { fileURLToPath } from "node:url";

const apkDir = path.dirname(fileURLToPath(import.meta.url));
// 输出到 apk/vendor/androidx/（build.mjs 再拷进 assets/androidx/，aapt2 link 打进去）
const outDir = path.join(apkDir, "vendor", "androidx");

// 常用 androidx 库（1.0.0 时代，编译兼容性最好）
const WANT = [
  "annotation-1.0.0",
  "annotation-experimental-1.0.0",
  "activity-1.0.0",
  "appcompat-1.0.0",
  "asynclayoutinflater-1.0.0",
  "cardview-1.0.0",
  "collection-1.0.0",
  "constraintlayout-1.0.0",
  "constraintlayout-core-1.0.4",
  "coordinatorlayout-1.0.0",
  // M552：core 必须 ≥1.1.0——RecyclerView 1.1.0 的父接口 NestedScrollingChild3 是 core 1.1.0
  //   才加的；1.0.0 时「项目里带 recyclerview 1.1.0」会让 ECJ 报 hierarchy inconsistent，
  //   连带所有 Adapter 子类全崩（notifyDataSetChanged 未定义等 108 条假错）。
  "core-1.1.0",
  "core-common-2.0.0",
  "core-runtime-2.0.0",
  "cursoradapter-1.0.0",
  "customview-1.0.0",
  "documentfile-1.0.0",
  "drawerlayout-1.0.0",
  "exifinterface-1.0.0",
  "fragment-1.0.0",
  "interpolator-1.0.0",
  "legacy-support-core-utils-1.0.0",
  "lifecycle-common-2.0.0",
  "lifecycle-livedata-2.0.0",
  "lifecycle-livedata-core-2.0.0",
  "lifecycle-runtime-2.0.0",
  "lifecycle-service-2.0.0",
  "lifecycle-viewmodel-2.0.0",
  "loader-1.0.0",
  "localbroadcastmanager-1.0.0",
  "percentlayout-1.0.0",
  "print-1.0.0",
  "recyclerview-1.0.0",
  "savedstate-1.0.0",
  "swiperefreshlayout-1.0.0",
  "transition-1.0.0",
  "vectordrawable-1.0.0",
  "viewpager-1.0.0",
  "viewpager2-1.0.0",
];

const full = process.argv.includes("--full");

// --- 来源 1：已有 outDir（非 full 时直接保留）---
if (full) fs.rmSync(outDir, { recursive: true, force: true });
fs.mkdirSync(outDir, { recursive: true });

// 已有文件清单
const have = new Map(); // name -> size
for (const f of fs.readdirSync(outDir)) {
  if (!/\.(jar|aar)$/.test(f)) continue;
  const name = f.replace(/\.(jar|aar)$/, "");
  have.set(name, fs.statSync(path.join(outDir, f)).size);
}

// --- 来源 2/3：Gradle 缓存 ---
const home = os.homedir();
const tsDir = path.join(home, ".gradle", "caches", "transforms-3");
const m2Dir = path.join(home, ".gradle", "caches", "modules-2", "files-2.1");

function findInTransforms(name) {
  if (!fs.existsSync(tsDir)) return null;
  for (const d of fs.readdirSync(tsDir)) {
    const jar = path.join(tsDir, d, "transformed", name, "jars", "classes.jar");
    if (fs.existsSync(jar)) return jar;
  }
  return null;
}

function findInModules(name) {
  if (!fs.existsSync(m2Dir)) return null;
  // 拆分「artifact[-version]」：version 形如 1.0.0 / 2.0.0（末尾是 数字.数字.数字 或数字），
  // artifact 名本身可含 '-'（如 annotation-experimental）。旧实现 name.split('-')[0]
  // 会把 annotation-experimental 错拆成 annotation，再去 androidx.annotation 组里随便抓第一个 jar
  // → 抓到 plain annotation，跟 annotation-1.0.0 重复（同一文件两个名字）→ D8 报 AnimRes defined multiple times。
  const m = /^(.+)-(\d+(?:\.\d+){1,3})(?:-\d+)?$/.exec(name); // artifact-version(-build)
  const art = m ? m[1] : name;
  const wantVer = m ? m[2] : "";
  const first = art.split("-")[0];
  // M506b：group 可能不止 androidx.<first>——arch 类制品在 androidx.arch.<first>（core-common/lifecycle-*）。
  //   候选组依次试：androidx.<first> → androidx.arch.<first> → com.google.android.material。
  const groupDirs = [
    "androidx." + first,
    "androidx.arch." + first,
    "com.google.android.material",
  ].map(g => path.join(m2Dir, g)).filter(g => fs.existsSync(g));
  for (const gdir of groupDirs) {
    // 只走「严格匹配 artifact 名」的子目录。旧逻辑 startDir=gdir（组目录）会让 core-common 在
    // androidx.core 组里 DFS 抓到 core/ 下的 core-1.0.0.aar（同组另一 artifact）→ 张冠李戴。
    const artDir = path.join(gdir, art);
    if (!fs.existsSync(artDir)) continue; // 这个组里没有该 artifact → 试下一个候选组
    const startDir = artDir;
    // M506：优先收 .aar（带 res/values，aapt2 才能出 styleable/attr 真 ID）；
    //   纯 java 库没有 .aar 时才落 .jar。同组下多个版本：优先匹配 WANT 里声明的版本，其次最高版。
    const cands = [];
    const walk = (dir, depth) => {
      if (depth > 6) return;
      let entries;
      try { entries = fs.readdirSync(dir, { withFileTypes: true }); } catch { return; }
      for (const e of entries) {
        const p = path.join(dir, e.name);
        if (e.isDirectory()) walk(p, depth + 1);
        else if (e.name.endsWith(".aar") || e.name.endsWith(".jar")) cands.push(p);
      }
    };
    walk(startDir, 0);
    const aars = cands.filter(p => p.endsWith(".aar"));
    const pick = (list) => {
      if (!list.length) return null;
      if (wantVer) {
        const same = list.filter(p => p.includes("-" + wantVer + "."));
        if (same.length) return same[0];
      }
      return list[0];
    };
    const chosen = pick(aars) || pick(cands.filter(p => p.endsWith(".jar")));
    if (chosen) return chosen;
  }
  return null;
}

let added = 0, skipped = 0, totalBytes = 0;
for (const name of WANT) {
  // 已有 → 跳过
  if (!full && have.has(name)) {
    totalBytes += have.get(name);
    skipped++;
    continue;
  }
  const src = findInModules(name) || findInTransforms(name);
  if (!src) {
    console.log("缺 " + name + "（缓存里没有，跳过）");
    continue;
  }
  const data = fs.readFileSync(src);
  const ext = src.endsWith(".aar") ? "aar" : "jar";
  fs.writeFileSync(path.join(outDir, name + "." + ext), data);
  totalBytes += data.length;
  added++;
  console.log("  + " + name + "." + ext + "  " + (data.length / 1024).toFixed(0) + "KB");
}

const files = fs.readdirSync(outDir).filter((f) => /\.(jar|aar)$/.test(f));
// M283：按内容 sha256 去重——同一个 jar 被以两个名字收集（如 annotation vs annotation-experimental
// 因缓存错位变成同一文件）会让 D8 报「Type X defined multiple times」。保留名字更长（更具体）的那个，删其余。
import crypto from "node:crypto";
const byHash = new Map(); // hash -> { name, size }
for (const f of [...files].sort((a, b) => b.length - a.length)) {
  const p = path.join(outDir, f);
  const h = crypto.createHash("sha256").update(fs.readFileSync(p)).digest("hex");
  if (!byHash.has(h)) { byHash.set(h, { name: f, size: fs.statSync(p).size }); continue; }
  const kept = byHash.get(h);
  if (f.length > kept.name.length) { byHash.set(h, { name: f, size: fs.statSync(p).size }); } // 更具体的名字胜出
  fs.rmSync(p);
  console.log("  去重删 " + f + "（与 " + kept.name + " 同内容，保留更长名）");
}
const files2 = fs.readdirSync(outDir).filter((f) => /\.(jar|aar)$/.test(f));
const allBytes = files2.reduce((s, f) => s + fs.statSync(path.join(outDir, f)).size, 0);
console.log(`\n收集完成：新增 ${added} / 跳过 ${skipped} / 去重后 ${files2.length} 个文件，${(allBytes / 1024).toFixed(0)}KB`);
console.log("输出目录：" + outDir);
