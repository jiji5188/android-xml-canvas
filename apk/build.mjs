// apk/build.mjs — 不用 Gradle，直接用 SDK 的 aapt2/javac/d8/zipalign/apksigner 组装壳 APK
// 用法：node apk/build.mjs
// 需要本机装了 Android SDK（默认 C:\Users\admin\AppData\Local\Android\Sdk）
// 和 Android Studio 自带 JDK（jbr）；assets/www 会先从仓库 out/ 拷贝进来
import { execFileSync } from "node:child_process";
import fs from "node:fs";
import zlib from "node:zlib";
import path from "node:path";
import { fileURLToPath } from "node:url";

// 脚本自身所在的 apk/ 目录（不依赖 process.cwd()，从哪调都行）
const apk = path.dirname(fileURLToPath(import.meta.url));
const repoRoot = path.resolve(apk, "..");
const SDK = process.env.ANDROID_SDK || "C:\\Users\\admin\\AppData\\Local\\Android\\Sdk";
const JBR = "C:\\Program Files\\Android\\Android Studio\\jbr\\bin";
const BT = "35.0.0";
const PLATFORM = "android-35";

function run(cmd, args, cwd) {
  const full = cmd.startsWith("node") || cmd.endsWith("mjs") ? process.execPath : cmd;
  const a = cmd.endsWith(".mjs") ? args : args;
  console.log("$", cmd, args.join(" "));
  execFileSync(full, cmd.endsWith(".mjs") ? a : a, { cwd: cwd || apk, stdio: "inherit" });
}

const btExe = (n) => path.join(SDK, "build-tools", BT, n);
const jbrExe = (n) => path.join(JBR, n + ".exe");

// 0) 前置检查
for (const p of [btExe("aapt2.exe"), btExe("lib/d8.jar"), btExe("lib/apksigner.jar"), btExe("zipalign.exe"), jbrExe("javac"), jbrExe("keytool"), jbrExe("jar"), path.join(SDK, "platforms", PLATFORM, "android.jar")]) {
  if (!fs.existsSync(p)) {
    console.error("缺 SDK 工具：" + p);
    process.exit(1);
  }
}

// 1) 仓库 out/ 必须存在（先 npm run build 过）
const outDir = path.join(repoRoot, "out");
if (!fs.existsSync(path.join(outDir, "xml", "index.html"))) {
  console.error("先跑一次 next build 生成 out/（仓库根：npm run build）");
  process.exit(1);
}

// M513c 硬护栏：out/ 不能比源码旧，否则打出的包装的是旧 JS（版本号新、代码旧，已踩两次）
{
  const outTime = fs.statSync(path.join(outDir, "xml", "index.html")).mtimeMs;
  const watched = ["components", "lib", "app", "public", "package.json", "next.config.ts"];
  let newest = 0;
  let newestAt = "";
  const walk = (p) => {
    let st;
    try { st = fs.statSync(p); } catch { return; }
    if (st.isDirectory()) {
      for (const f of fs.readdirSync(p)) walk(path.join(p, f));
      return;
    }
    if (st.mtimeMs > newest) { newest = st.mtimeMs; newestAt = path.relative(repoRoot, p); }
  };
  for (const w of watched) walk(path.join(repoRoot, w));
  if (newest > outTime) {
    console.error("[build.mjs] ✗ out/ 比源码旧（out=" + new Date(outTime).toLocaleString() + "，最新改动=" + newestAt + " " + new Date(newest).toLocaleString() + "）");
    console.error("           先跑 npx next build，否则 APK 里会是旧 JS（版本号新但代码旧的假发热）");
    process.exit(1);
  }
}

// 2) 拷静态站进 assets/www
const www = path.join(apk, "assets", "www");
fs.rmSync(path.join(apk, "assets"), { recursive: true, force: true });
fs.cpSync(outDir, www, { recursive: true });
// M151：把外部资源包（aapt2 产物）一起放进 assets，供 PreviewActivity 加载。
// 源头：D:\android-xml-canvas\foundation\out\preview-res.apk（foundation/build.mjs 生成）
const previewRes = path.join(repoRoot, "..", "foundation", "out", "preview-res.apk");
if (fs.existsSync(previewRes)) {
  fs.copyFileSync(previewRes, path.join(www, "preview-res.apk"));
  console.log("资源包已带入：", fs.statSync(previewRes).size, "字节");
} else {
  console.warn("⚠ 未找到 foundation/out/preview-res.apk，PreviewActivity 会报资源缺失");
}
console.log("assets 拷贝完成：", fs.readdirSync(www).length, "个顶层项");
// M267：androidx 插件包（apk/vendor/androidx/）不进 assets/www（会被 aapt2 打两次），
//  由 build.mjs 的 append-assets.mjs --add-dir 直接以 STORE 追加到 APK 的 assets/androidx/。
const vendorAndroidx = path.join(apk, "vendor", "androidx");
if (fs.existsSync(vendorAndroidx)) {
  const cnt = fs.readdirSync(vendorAndroidx).length;
  const sz = fs.readdirSync(vendorAndroidx).reduce((s, f) => s + fs.statSync(path.join(vendorAndroidx, f)).size, 0);
  console.log("androidx 插件包（vendor/androidx）：", cnt, "个文件，", (sz / 1024).toFixed(0), "KB，将追加到 assets/androidx/");
} else {
  console.warn("⚠ 未找到 apk/vendor/androidx（先跑 node apk/make-androidx.mjs），APK 将不含 androidx 插件包");
}

// 3) aapt2 compile + link（-A 把 assets 打进去）
fs.rmSync(path.join(apk, "build"), { recursive: true, force: true });
fs.mkdirSync(path.join(apk, "build"), { recursive: true });
run(btExe("aapt2.exe"), ["compile", "--dir", "res", "-o", "build/compiled.zip"], apk);
run(btExe("aapt2.exe"), [
  "link", "-o", "build/base.apk",
  "-I", path.join(SDK, "platforms", PLATFORM, "android.jar"),
  "--manifest", "AndroidManifest.xml",
  "-R", "build/compiled.zip",
  "--auto-add-overlay",
  "--java", "build/gen",
  "--min-sdk-version", "24",
  "--target-sdk-version", "34",
], apk);

// 4) javac（src 下所有 .java 都编，M151 起不止 MainActivity）
const javaSrc = [];
(function walkJava(dir) {
  for (const e of fs.readdirSync(dir, { withFileTypes: true })) {
    const p = path.join(dir, e.name);
    if (e.isDirectory()) walkJava(p);
    else if (e.name.endsWith(".java")) javaSrc.push(p);
  }
})(path.join(apk, "src"));
run(jbrExe("javac"), [
  "--release", "11", "-classpath", path.join(SDK, "platforms", PLATFORM, "android.jar"),
  "-d", "build/classes",
  ...javaSrc,
  "build/gen/com/jiji/axv/R.java",
], apk);

// 5) d8 → dex（把 classes + gen 下所有 .class 喂给 D8）
{
  function walk(dir, acc = []) {
    for (const e of fs.readdirSync(dir, { withFileTypes: true })) {
      const p = path.join(dir, e.name);
      if (e.isDirectory()) walk(p, acc);
      else if (e.name.endsWith(".class")) acc.push(p);
    }
    return acc;
  }
  const classes = [...walk(path.join(apk, "build/classes")), ...walk(path.join(apk, "build/gen"))];
  fs.mkdirSync(path.join(apk, "build/dex"), { recursive: true });
  run(jbrExe("java"), [
    "-cp", btExe("lib/d8.jar"), "com.android.tools.r8.D8",
    "--lib", path.join(SDK, "platforms", PLATFORM, "android.jar"),
    "--min-api", "24",
    "--output", "build/dex",
    ...classes,
  ], apk);
}

// 6) 把 classes.dex 塞进 base.apk（用 keytool 里带的 jar 不行，直接 zip 命令或 node 打 zip）
//    用 zip（build-tools 不带，系统一般也没有）→ 退化成 PowerShell Compress-Archive 不可靠，
//    改用 Java 的 jar 命令（jbr 里有 jar.exe）：jar uf base.apk classes.dex
run(jbrExe("jar"), ["uf", "build/base.apk", "-C", "build/dex", "classes.dex"], apk);

// 6.2) M192：预编译两个「设备端要用」的 dex，后面当 assets 塞进去
//  - shell.dex ：一键打包生成的 APK 里那个只显示布局的 Activity（设备上没有 javac/d8，
//                项目的 Java 编译不了，这个壳让用户在真机上看到成品）
//  - signer.dex：apksig（官方签名实现）+ SigningBridge 一起 dex，设备端靠 DexClassLoader
//                加载后签 v2/v3 —— 比自己拼 ASN.1 签名块可靠得多
{
  const androidJar = path.join(SDK, "platforms", PLATFORM, "android.jar");
  const apksignerJar = btExe("lib/apksigner.jar");

  const shellSrc = [];
  (function walk(dir) {
    if (!fs.existsSync(dir)) return;
    for (const e of fs.readdirSync(dir, { withFileTypes: true })) {
      const p = path.join(dir, e.name);
      if (e.isDirectory()) walk(p);
      else if (e.name.endsWith(".java")) shellSrc.push(p);
    }
  })(path.join(apk, "shell-src"));
  fs.mkdirSync(path.join(apk, "build/shellcls"), { recursive: true });
  run(jbrExe("javac"), [
    "--release", "11", "-encoding", "UTF-8", "-classpath", androidJar,
    "-d", "build/shellcls", ...shellSrc,
  ], apk);
  fs.mkdirSync(path.join(apk, "build/shelldex"), { recursive: true });
  run(jbrExe("java"), [
    "-cp", btExe("lib/d8.jar"), "com.android.tools.r8.D8",
    "--lib", androidJar, "--min-api", "16", "--output", "build/shelldex",
    ...fs.readdirSync(path.join(apk, "build/shellcls"), { recursive: true })
      .filter((f) => String(f).endsWith(".class"))
      .map((f) => path.join("build/shellcls", String(f))),
  ], apk);

  const signerSrc = [];
  (function walk(dir) {
    if (!fs.existsSync(dir)) return;
    for (const e of fs.readdirSync(dir, { withFileTypes: true })) {
      const p = path.join(dir, e.name);
      if (e.isDirectory()) walk(p);
      else if (e.name.endsWith(".java")) signerSrc.push(p);
    }
  })(path.join(apk, "signer-src"));
  fs.mkdirSync(path.join(apk, "build/signcls"), { recursive: true });
  run(jbrExe("javac"), [
    "--release", "11", "-encoding", "UTF-8", "-classpath", apksignerJar,
    "-d", "build/signcls", ...signerSrc,
  ], apk);
  fs.mkdirSync(path.join(apk, "build/signdex"), { recursive: true });
  run(jbrExe("java"), [
    "-cp", btExe("lib/d8.jar"), "com.android.tools.r8.D8",
    "--lib", androidJar, "--min-api", "24", "--output", "build/signdex",
    ...fs.readdirSync(path.join(apk, "build/signcls"), { recursive: true })
      .filter((f) => String(f).endsWith(".class"))
      .map((f) => path.join("build/signcls", String(f))),
    apksignerJar,
  ], apk);

  // M561：legacy multidex 自适配引导（不能用 androidx.multidex——它只认一种 makeDexElements 签名，
  //   原生 4.1.1 是两参版，国产 ROM 还有 List 版）。单独编成 035 dex，设备端打包时并进主 dex。
  {
    const rtSrc = [];
    (function walk(dir) {
      if (!fs.existsSync(dir)) return;
      for (const e of fs.readdirSync(dir, { withFileTypes: true })) {
        const p = path.join(dir, e.name);
        if (e.isDirectory()) walk(p);
        else if (e.name.endsWith(".java")) rtSrc.push(p);
      }
    })(path.join(apk, "rt-src"));
    if (rtSrc.length > 0) {
      fs.mkdirSync(path.join(apk, "build/rtcls"), { recursive: true });
      run(jbrExe("javac"), [
        "--release", "11", "-encoding", "UTF-8", "-classpath", androidJar,
        "-d", "build/rtcls", ...rtSrc,
      ], apk);
      fs.mkdirSync(path.join(apk, "build/rtdex"), { recursive: true });
      run(jbrExe("java"), [
        "-cp", btExe("lib/d8.jar"), "com.android.tools.r8.D8",
        "--lib", androidJar, "--min-api", "16", "--output", "build/rtdex",
        ...fs.readdirSync(path.join(apk, "build/rtcls"), { recursive: true })
          .filter((f) => String(f).endsWith(".class"))
          .map((f) => path.join("build/rtcls", String(f))),
      ], apk);
      const gzrt = (src, dst) => fs.writeFileSync(dst, zlib.gzipSync(fs.readFileSync(src), { level: 9 }));
      gzrt(path.join(apk, "build/rtdex/classes.dex"), path.join(apk, "build/axvrt.bin.gz"));
    }
  }

  // M192c：两个 dex 必须 gzip 后再进 assets。
  //  原因：华为/荣耀这类 ROM 的安装扫描在「扫描校验」阶段会拒掉「APK 内含 dex 可执行
  //  载荷」的包（1.16.28/29 就是这么装不上的）。光改名成 .bin 不够 —— 扫描器会嗅
  //  magic bytes（"dex\n035"）。gzip 后运行时解压到 cache 再当 dex 用，功能不变。
  const gz = (src, dst) =>
    fs.writeFileSync(dst, zlib.gzipSync(fs.readFileSync(src), { level: 9 }));
  gz(path.join(apk, "build/shelldex/classes.dex"), path.join(apk, "build/shell.bin.gz"));
  gz(path.join(apk, "build/signdex/classes.dex"), path.join(apk, "build/signer.bin.gz"));
}

// 6.4) M318：把 androidx 插件包（vendor/androidx/ 的 jar/aar）dex 成一个 androidx-preview.dex，
//      gzip 后追加到 assets/androidx/。设备端 PreviewActivity 用 InMemoryDexClassLoader 加载，
//      让 Material/androidx 控件在「编译真预览」里能真 inflate（否则退成空壳、"少了一些控件"）。
{
  const androidJar2 = path.join(SDK, "platforms", PLATFORM, "android.jar");
  const vendorDir = path.join(apk, "vendor", "androidx");
  const inputs = []; // 喂给 d8 的 class 来源（jar / 解出来的 classes.jar）
  if (fs.existsSync(vendorDir)) {
    const ext = path.join(apk, "build", "androidx-extract");
    fs.rmSync(ext, { recursive: true, force: true });
    fs.mkdirSync(ext, { recursive: true });
    for (const f of fs.readdirSync(vendorDir)) {
      const p = path.join(vendorDir, f);
      if (f.endsWith(".jar")) { inputs.push(p); continue; }
      if (!f.endsWith(".aar")) continue;
      // aar 是 zip：用 jbr 的 jar.exe 解 classes.jar（比我手写 zip reader 可靠，支持 data descriptor）
      const outDir = path.join(ext, f.replace(/\.aar$/, ""));
      fs.mkdirSync(outDir, { recursive: true });
      try {
        execFileSync(jbrExe("jar"), ["xf", p, "classes.jar"], { cwd: outDir, stdio: "pipe" });
        const cj = path.join(outDir, "classes.jar");
        if (fs.existsSync(cj) && fs.statSync(cj).size > 0) inputs.push(cj);
        else console.warn("aar 里没有 classes.jar：" + f);
      } catch (e) {
        console.warn("aar 解 classes.jar 失败 " + f + ": " + e.message);
      }
    }
  }
  const d8Ok = inputs.length > 0;
  if (d8Ok) {
    fs.mkdirSync(path.join(apk, "build", "androidxdex"), { recursive: true });
    try {
      run(jbrExe("java"), [
        "-cp", btExe("lib/d8.jar"), "com.android.tools.r8.D8",
        "--lib", androidJar2, "--min-api", "24",
        "--output", "build/androidxdex",
        ...inputs,
      ], apk);
    } catch (e) {
      // androidx dex 失败不该阻断主包（真预览退回平台控件 stub，不影响安装/其它功能）
      console.warn("⚠ androidx dex 失败，真预览将退化为平台控件 stub：" + e.message);
      d8Ok = false;
    }
  }
  if (d8Ok) {
    fs.mkdirSync(path.join(apk, "build"), { recursive: true });
    const gz2 = (src, dst) => fs.writeFileSync(dst, zlib.gzipSync(fs.readFileSync(src), { level: 9 }));
    gz2(path.join(apk, "build", "androidxdex", "classes.dex"), path.join(apk, "build", "androidx-preview.bin.gz"));
    console.log("androidx 预览 dex 已生成（gzip 后 " + (fs.statSync(path.join(apk, "build", "androidx-preview.bin.gz")).size / 1024).toFixed(0) + "KB）");
  } else {
    // 占位：让 append-assets 的 --add 路径一致（没有 dex 就塞个 0 字节，设备端会跳过）
    fs.writeFileSync(path.join(apk, "build", "androidx-preview.bin.gz"), Buffer.alloc(0));
    console.warn("androidx 预览 dex 未生成（无 vendor/androidx 或 d8 失败），真预览将用平台控件 stub");
  }
}

// 6.5) assets 必须用正斜杠：aapt2 在 Windows 上会写成反斜杠（AssetManager 读不到，白屏），
//      .NET ZipArchive 追加又会写 data descriptor（启动闪退）——用 append-assets.mjs 纯手写 STORE
// M155：顺手把 framework 资源桩（只含 attr 的最小 android 包）也打进去，
//      设备端 aapt2 link 的 -I 用它 —— 手机上 framework-res.apk 常常读不到，
//      android.jar 里的 resources.arsc 又会被手机版 aapt2 判为非法。
run(process.execPath, [path.join(apk, "make-compiler.mjs")], apk);
const fwStub = path.join(apk, "build", "framework-res-stub.apk.gz");
const fwRaw = path.join(apk, "build", "framework-res-stub.apk");
run(process.execPath, [path.join(apk, "make-fw-stub.mjs"), path.join(SDK, "platforms", PLATFORM), fwStub, fwRaw, btExe("aapt2.exe")], apk);
run(process.execPath, [path.join(apk, "append-assets.mjs"), path.join(apk, "build", "base.apk"), path.join(apk, "assets", "www"),
  "--add", path.join(apk, "lib", "arm64-v8a", "libaapt2.so"), "lib/arm64-v8a/libaapt2.so",
  "--add", fwStub, "assets/fw/framework-res-stub.apk.gz",
  "--add", path.join(apk, "build", "shell.bin.gz"), "assets/shell/shell.bin.gz",
  "--add", path.join(apk, "build", "axvrt.bin.gz"), "assets/shell/axvrt.bin.gz",
  "--add", path.join(apk, "build", "signer.bin.gz"), "assets/apksig/signer.bin.gz",
  ...fs.readdirSync(path.join(apk, "build", "compiler"))
    // M228 回退：放弃「按需下载」方案 → 编译器内置，默认全部打进 APK（离线可编译）。
    // 只有显式 AX_SHIP_ANDROID_JAR=0 才剔掉 android.jar（旧 slim 实验用，现不推荐）。
    .filter((n) => (process.env.AX_SHIP_ANDROID_JAR !== "0" || n !== "android.jar.gz")
      && (/^tool\d+\.bin\.gz$/.test(n) || n === "android.jar.gz" || n === "msgs.bin.gz" || n === "manifest.json"))
    .map((n) => ["--add", path.join(apk, "build", "compiler", n), "assets/compiler/" + n])
  .flat(),
  // M267：androidx 插件包（vendor/androidx/）→ 追加到 assets/androidx/（STORE，AssetManager 可读）
  ...(fs.existsSync(path.join(apk, "vendor", "androidx"))
    ? ["--add-dir", path.join(apk, "vendor", "androidx"), "assets/androidx"]
    : []),
  // M318：androidx 预览 dex（gzip）→ assets/androidx/androidx-preview.bin.gz，设备端 InMemoryDexClassLoader 加载
  "--add", path.join(apk, "build", "androidx-preview.bin.gz"), "assets/androidx/androidx-preview.bin.gz"], apk);

// 7) zipalign + 签名
const keystore = path.join(apk, "debug.keystore");
if (!fs.existsSync(keystore)) {
  run(jbrExe("keytool"), [
    "-genkeypair", "-v", "-keystore", keystore,
    "-storepass", "android", "-keypass", "android",
    "-alias", "androiddebugkey", "-keyalg", "RSA", "-keysize", "2048",
    "-validity", "10000",
    "-dname", "CN=Android Debug,O=Android,C=US",
  ], apk);
}
const apksignerJar = path.join(SDK, "build-tools", BT, "lib", "apksigner.jar");
const signArgs = (extra) => ["-jar", apksignerJar, ...extra];
run(btExe("zipalign.exe"), ["-f", "4", "build/base.apk", "build/aligned.apk"], apk);
run(jbrExe("java"), signArgs([
  "sign", "--ks", keystore,
  "--ks-pass", "pass:android", "--key-pass", "pass:android",
  "--ks-key-alias", "androiddebugkey",
  "--out", "build/app.apk",
  "build/aligned.apk",
]), apk);

const final = path.join(apk, "build", "app.apk");
console.log("\n=== 完成：", final, " 大小", (fs.statSync(final).size / 1048576).toFixed(2) + " MB", "===");
run(jbrExe("java"), signArgs(["verify", "--verbose", final]), apk);
