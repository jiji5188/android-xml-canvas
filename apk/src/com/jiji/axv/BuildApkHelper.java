package com.jiji.axv;

import android.content.Context;
import android.content.pm.ApplicationInfo;
import android.os.Build;
import android.util.Log;
import android.util.Base64;

import org.json.JSONArray;
import org.json.JSONObject;

import java.io.*;
import java.nio.charset.StandardCharsets;
import java.security.MessageDigest;
import java.util.*;
import java.util.zip.GZIPInputStream;

/**
 * M239：把「设备端打包 APK」整条管线从 MainActivity 里抽出来。
 * 之前 buildInstallApk / compileProjectJava / signWithApksig / ensureCompiler
 * 全塞在 3900 行的大 Activity 里，改一处要翻半天。
 *
 * 现在是纯工具类：new BuildApkHelper(context) → build(payloadJson) → JSON 字符串。
 * 不依赖 Activity 任何 state，只依赖 Context（cacheDir / assets / nativeLibraryDir）。
 */
public class BuildApkHelper {
    private static final String TAG = "BuildApkHelper";
    private final Context ctx;

    /** M557：项目 minSdkVersion（清单没写时按 16 处理）。
     *  apksig 只有在 minSdk<24 时才生成 v1(JAR) 签名；Android 7.0 以下系统不认 v2/v3 签名块，
     *  写死 24 会让 4.1/4.4 老 PDA 报「解析程序包时出现问题」装不上。 */
    private int minSdk = 16;
    /** M559：ECJ 语言级别（项目 compileOptions，默认 11，上限 11） */
    private int javaLevel = 11;
    /** M560：本次打包最终清单（compileProjectJava 注入 MultiDex 时读 Application 类名） */
    private String buildManifestText = "";

    /** M298：调试包默认签名（放在 /AndroidUIIDE/ 下，没有就自动生成） */
    private static final String DEBUG_KESTORE_NAME = "axv-debug.keystore";
    private static final String DEBUG_ALIAS = "androiddebugkey";
    private static final String DEBUG_STORE_PASS = "android";

    public BuildApkHelper(Context ctx) {
        this.ctx = ctx.getApplicationContext();
    }

    /** 入口：payload JSON 同 MainActivity.buildInstallApk 的协议 */
    public String build(String payloadJson) {
        long t0 = System.currentTimeMillis();
        StringBuilder log = new StringBuilder();
        String step = "init";
        try {
            JSONObject p = new JSONObject(payloadJson);
            String pkg = p.optString("pkg", "com.axv.app");
            String layout = p.optString("layout", "activity_main");
            String label = p.optString("appName", "AXV App");
            String outName = p.optString("outName", "");
            JSONArray javaSources = p.optJSONArray("javaSources");
            JSONArray libs = p.optJSONArray("libs");
            String launchActivity = p.optString("launchActivity", "");
            String manifestText = p.optString("manifestText", "");
            // M557：link 与签名都按项目真实 minSdkVersion 走（决定是否生成 v1 签名）
            int minSdkVersion = parseMinSdk(manifestText);
            this.minSdk = minSdkVersion;
            // M559：targetSdk 同样按项目清单走（上限 33，M506g 兼容性约束）；
            //   ECJ 语言级别按项目 compileOptions（上限 11，老设备/ECJ 都能吃）
            int targetSdkVersion = clampTargetSdkNum(parseTargetSdk(manifestText));
            int javaLevel = Math.max(8, Math.min(11, p.optInt("javaLevel", 11)));
            this.javaLevel = javaLevel;
            // M286：JS 侧已把 provider 节点插进项目清单；只有合成清单的分支才需要 Java 侧再插一次
            boolean axvLog = p.optBoolean("axvLog", false);
            // M464（方案 A）：发布模式 = 不注壳 dex、不注 ShellActivity、不注运行日志 → APK 与 gradle 等价
            boolean releaseMode = p.optBoolean("releaseMode", false);
            String ksPath = p.optString("keystore", "");
            String storePass = p.optString("storePass", "");
            String alias = p.optString("alias", "");
            String keyPass = p.optString("keyPass", "");
            JSONArray files = p.optJSONArray("files");

            if (!pkg.matches("[A-Za-z][A-Za-z0-9_]*(\\.[A-Za-z][A-Za-z0-9_]*)*")) {
                return "{\"ok\":false,\"step\":\"pkg\",\"log\":\"包名不合法: " + pkg.replace("\"", "") + "\"}";
            }
            if (ksPath.isEmpty() || !new File(ksPath).isFile()) {
                // M298：调试包不再要求用户先生成 keystore —— 自动用 /AndroidUIIDE/axv-debug.keystore
                // （没有就现场生成）。发布包（JS 侧传了 keystore）保持原校验。
                File dbg = ensureDebugKeystore(log);
                if (dbg == null) {
                    return "{\"ok\":false,\"step\":\"keystore\",\"log\":\"没有可用的调试签名，且自动生成失败（看构建日志）。请在签名弹层里指定 keystore\"}";
                }
                ksPath = dbg.getAbsolutePath();
                storePass = DEBUG_STORE_PASS;
                alias = DEBUG_ALIAS;
                keyPass = DEBUG_STORE_PASS;
                log.append("使用调试签名：").append(ksPath).append('\n');
            }
            if (files == null || files.length() == 0) {
                return "{\"ok\":false,\"step\":\"files\",\"log\":\"没有资源文件\"}";
            }

            step = "write";
            File root = new File(ctx.getCacheDir(), "buildapk");
            deleteTree(root);
            // M480：gradle 风格目录归整——产物按语义分子目录，出错一眼定位哪步坏的
            File interDir = new File(root, "intermediates");
            File outputsDir = new File(root, "outputs");
            File logsDir = new File(root, "logs");
            interDir.mkdirs();
            new File(outputsDir, "apk").mkdirs();
            logsDir.mkdirs();
            File resDir = new File(interDir, "res");
            if (!resDir.mkdirs()) throw new IOException("mkdirs 失败: " + resDir);
            // M480：aar 合并目录也进 intermediates
            File aarMergedDir = new File(interDir, "aar_merged");

            // M354：appcompat / material aar 自带全套 attr/style（colorAccent/Theme.AppCompat…），
            // 无条件生成的 axv_attrs.xml / axv_stub.xml 桩会与 aar overlay 撞名 → aapt2 link exit=1。
            // 检测到这类 aar 就跳过这两个桩文件（允许 aapt2 出一批 without-required-default 警告，不阻断）。
            boolean hasCompatLib = false;
            if (libs != null) {
                for (int k = 0; k < libs.length(); k++) {
                    JSONObject lj = libs.optJSONObject(k);
                    if (lj == null) continue;
                    String lp = lj.optString("path", "").toLowerCase();
                    if (lp.contains("appcompat") || lp.contains("material")) {
                        hasCompatLib = true;
                        break;
                    }
                }
            }
            if (hasCompatLib) {
                log.append("检测到 AppCompat/Material aar → 跳过 axv_attrs.xml/axv_stub.xml 桩（避免与 aar 撞名，允许无默认值警告）\n");
            }

            int written = 0;
            for (int i = 0; i < files.length(); i++) {
                JSONObject f = files.getJSONObject(i);
                String path = f.optString("path", "");
                String text = f.optString("text", "");
                String b64 = f.optString("base64", "");
                if (path.isEmpty()) continue;
                if (path.startsWith("/") || path.contains("..")) continue;
                if (hasCompatLib && (path.equals("values/axv_attrs.xml") || path.equals("values/axv_stub.xml"))) {
                    continue; // M354：有 appcompat 时不写这两个桩，让 aar 的权威定义生效
                }
                if (!b64.isEmpty()) {
                    byte[] data;
                    try {
                        data = Base64.decode(b64, android.util.Base64.NO_WRAP);
                    } catch (IllegalArgumentException bad) {
                        continue;
                    }
                    if (data.length == 0) continue;
                    writeBytes(new File(resDir, path), data);
                    written++;
                    continue;
                }
                if (text.isEmpty()) continue;
                writeUtf8(new File(resDir, path), text);
                written++;
            }
            log.append("资源 ").append(written).append(" 个文件\n");

            // M416：所有 aar 的 res 合并到同一目录树（values XML 拼接，其它覆盖），
            //  解决 aapt2 link「conflicting value for configuration」（两个 aar 都声明同名 styleable）。
            //  旧 M350 的独立 overlay 方案在 appcompat + material 同存时撞 styleable 结构冲突。
            // M506：先展开内置 androidx aar 到磁盘（ensureAndroidx，幂等），再把「项目没提供同名制品」的内置 aar
            //  补进 libs（res 参与下面的 mergeAarResTree → aapt2 出真 styleable/attr），
            //  否则库代码引用自身 R$styleable（如 RecyclerView）生成不出字段 → 运行崩。
            ensureAndroidx(root, log);
            injectBundledAndroidxAars(root, libs, log);

            File aarMerged = mergeAarResTree(libs, root, log, aarMergedDir);

            // M479：aar 资源与项目 res 撞值预检（values 同名不同值 → aapt2 link 报 conflicting value）
            // 只查 values 类资源（string/color/dimen/style/array 等）；drawable/layout 等目录型资源 aapt2 允许 overlay 覆盖不算撞
            if (aarMerged != null) {
                java.util.Set<String> aarKeys = collectValuesKeys(aarMerged);
                java.util.Set<String> projKeys = collectValuesKeys(resDir);
                java.util.List<String> conflicts = new java.util.ArrayList<>();
                for (String k : aarKeys) {
                    if (projKeys.contains(k)) conflicts.add(k);
                }
                if (!conflicts.isEmpty()) {
                    StringBuilder cb = new StringBuilder();
                    cb.append("aar 资源与项目 res 撞值（同名 values 资源）：");
                    for (int c = 0; c < conflicts.size(); c++) {
                        if (c > 0) cb.append("、");
                        cb.append(conflicts.get(c));
                    }
                    cb.append("\n→ 删项目里这些资源的定义，或换 aar 版本避开同名；");
                    cb.append("aar 里的是库默认值，项目里的是你自定义的，两边同名 aapt2 必报 conflicting value\n");
                    log.append(cb);
                    step = "link";
                    return jsonFail("aar_res_conflict", log);
                }
            }

            // M505：AppCompat 主题守卫——Activity 继承 AppCompatActivity 但 app 主题 parent 是系统主题（@android:Theme.Material/Holo/DeviceDefault）
            //  → 运行必崩「You need to use a Theme.AppCompat theme」。这里在 aapt2 link 前把该主题的 parent 改写成 AppCompat/MaterialComponents。
            guardAppCompatTheme(resDir, javaSources, manifestText, libs, log);

            File man = new File(root, "AndroidManifest.xml");
            // M262：优先用项目里的 AndroidManifest.xml 原文（aapt2 link 会直接读它，不再合成只含 ShellActivity 的清单）。
            // M263：项目清单缺 package 属性时自动补上（aapt2 正规清单必需，否则报 warning/error）。
            // 项目没清单 / 没把 manifestText 传过来 → 退回合成清单（老行为，布局壳还能跑）。
            String manContent;
            if (manifestText == null || manifestText.trim().isEmpty()) {
                manContent = "<?xml version=\"1.0\" encoding=\"utf-8\"?>\n"
                        + "<manifest xmlns:android=\"http://schemas.android.com/apk/res/android\" package=\"" + pkg + "\">\n"
                        + "  <uses-sdk android:minSdkVersion=\"" + minSdkVersion + "\" android:targetSdkVersion=\"" + targetSdkVersion + "\" />\n"
                        + "  <application android:label=\"" + xmlAttr(label) + "\">\n"
                        + "    <activity android:name=\"com.jiji.axv.shell.ShellActivity\" android:exported=\"true\">\n"
                        + "      <meta-data android:name=\"axv.layout\" android:value=\"" + xmlAttr(layout) + "\" />\n"
                        + "      <meta-data android:name=\"axv.launcher\" android:value=\"" + xmlAttr(launchActivity) + "\" />\n"
                        + "      <intent-filter>\n"
                        + "        <action android:name=\"android.intent.action.MAIN\" />\n"
                        + "        <category android:name=\"android.intent.category.LAUNCHER\" />\n"
                        + "      </intent-filter>\n"
                        + "    </activity>\n"
                        + "  </application>\n"
                        + "</manifest>\n";
                manContent = ensureManifestPkg(manContent, pkg, log);
                // M286：合成清单分支里把运行日志 provider 也挂上（JS 侧对已有清单已插过，不会重复）
                // M464：发布模式不注壳/不注日志
                if (axvLog && !releaseMode) {
                    String prov =
                            "    <provider\n"
                                    + "        android:name=\"" + pkg + ".axvlog.AxvLogProvider\"\n"
                                    + "        android:authorities=\"" + pkg + ".axvlog.provider\"\n"
                                    + "        android:exported=\"false\"\n"
                                    + "        android:initOrder=\"1000\" />\n";
                    int appEnd = manContent.lastIndexOf("</application>");
                    if (appEnd > 0) {
                        manContent = manContent.substring(0, appEnd) + prov + manContent.substring(appEnd);
                    }
                    log.append("已注入 AXV 运行日志抽屉（provider 挂到合成清单）\n");
                }
            } else {
                // M464（方案 A）：发布模式完全尊重项目清单——不注 ShellActivity（连没有 LAUNCHER 也不补）。
                // 调试模式保持老行为：项目清单没有 MAIN/LAUNCHER 时把 ShellActivity 注进去兜底，否则装完没有图标/打不开
                String content = manifestText;
                boolean hasLauncher =
                        content.contains("android.intent.action.MAIN") &&
                                content.contains("android.intent.category.LAUNCHER");
                if (!hasLauncher && !releaseMode) {
                    String shellBlock =
                            "    <activity android:name=\"com.jiji.axv.shell.ShellActivity\" android:exported=\"true\">\n"
                                    + "      <meta-data android:name=\"axv.layout\" android:value=\"" + xmlAttr(layout) + "\" />\n"
                                    + "      <meta-data android:name=\"axv.launcher\" android:value=\"" + xmlAttr(launchActivity) + "\" />\n"
                                    + "      <intent-filter>\n"
                                    + "        <action android:name=\"android.intent.action.MAIN\" />\n"
                                    + "        <category android:name=\"android.intent.category.LAUNCHER\" />\n"
                                    + "      </intent-filter>\n"
                                    + "    </activity>\n";
                    int appIdx = content.lastIndexOf("</application>");
                    if (appIdx > 0) {
                        content = content.substring(0, appIdx) + shellBlock + content.substring(appIdx);
                    } else {
                        int manIdx = content.lastIndexOf("</manifest>");
                        if (manIdx > 0) {
                            content = content.substring(0, manIdx) + shellBlock + content.substring(manIdx);
                        }
                    }
                }
                manContent = ensureManifestPkg(content, pkg, log);
            }
            // M498：AGP 清单占位符替换（真构建由 AGP 替 ${applicationId}；工具不替的话
            //  FileProvider 的 authorities="${applicationId}.fileprovider" 原样进包 → 运行期必崩）。合成清单无占位符，no-op
            manContent = substituteManifestPlaceholders(manContent, pkg, log);
            // M506g：把 targetSdkVersion 夹到 ≤ 33（Android 14+ 对 targetSdk≥34 强制 registerReceiver 必须带
            //  RECEIVER_EXPORTED/NOT_EXPORTED、前台服务类型等新约束，遗留代码大量 2 参 registerReceiver → 启动即崩）
            manContent = clampTargetSdk(manContent);
            writeUtf8(man, manContent);
            this.buildManifestText = manContent;
            log.append("使用 AndroidManifest.xml（").append(manContent.length()).append(" 字符）\n");

            step = "aapt2";
            File bin = new File(ctx.getApplicationInfo().nativeLibraryDir, "libaapt2.so");
            if (!bin.isFile()) throw new IOException("找不到 aapt2：" + bin);
            File fw = frameworkResForLink(root, log);
            File compiled = new File(interDir, "compiled.zip");
            File genDir = new File(interDir, "java");
            File customPkg = new File(interDir, ".pkg");
            writeUtf8(customPkg, pkg + "\n");
            logStage(log, "资源编译（aapt2 compile）");
            int c1 = runAapt2(bin, root, new String[] { "compile", "--dir", resDir.getAbsolutePath(),
                    "-o", compiled.getAbsolutePath() }, log);
            if (c1 != 0) {
                dumpLayoutHeads(resDir, log);
                return jsonFail("compile", log);
            }
            // M416：aar 合并目录单独 compile 成一个 overlay zip（不再各自独立）
            File aarCompiledZip = null;
            if (aarMerged != null) {
                aarCompiledZip = new File(root, "compiled_aar_mrg.zip");
                int ca = runAapt2(bin, root, new String[] { "compile", "--dir", aarMerged.getAbsolutePath(),
                        "-o", aarCompiledZip.getAbsolutePath() }, log);
                if (ca != 0) {
                    log.append("aar 合并资源编译失败（").append(ca).append("）\n");
                    return jsonFail("compile", log);
                }
            }
            logStage(log, "资源链接（aapt2 link）");
            File unsigned = new File(outputsDir, "apk/unsigned.apk");
            java.util.List<String> linkArgs = new java.util.ArrayList<>();
            linkArgs.add("link");
            linkArgs.add("-o"); linkArgs.add(unsigned.getAbsolutePath());
            linkArgs.add("-I"); linkArgs.add(fw.getAbsolutePath());
            linkArgs.add("--manifest"); linkArgs.add(man.getAbsolutePath());
            linkArgs.add("--min-sdk-version"); linkArgs.add(String.valueOf(minSdkVersion));
            linkArgs.add("--target-sdk-version"); linkArgs.add(String.valueOf(targetSdkVersion));
            // M565：minSdk<21 时 aapt2 会把含 API21+ 属性的 vector drawable 做 auto-versioning——
            //   完整版挪到 drawable-v21/，drawable/ 留一个属性被剥光的降级版。API16 设备只会看到降级版
            //   → VectorDrawableCompat 探针 abc_vector_test 读到 viewportWidth=0 → XmlPullParserException
            //   → checkVectorDrawableSetup 兆NotFoundException → 启动崩（2.64 实测）。AGP 的
            //   vectorDrawables.useSupportLibrary=true 等价物就是这个 --no-version-vectors：
            //   不拆 v21、保留完整属性，API<21 上由 VectorDrawableCompat 接管解析。
            linkArgs.add("--no-version-vectors");
            // M567：auto-versioning 还会把「含 API21+ 属性的 layout」拆成 layout-v21/，基础版被剥光——
            //   android:backgroundTint（API21+）在 API16 上整个消失 → 按属性回退规则落到主题里的同名
            //   item，表现为「组件写了颜色、真机却是主题色」（2.65 实测，aapt2 35 本地复现）。
            //   --no-auto-version 关闭全部自动拆版：基础 layout 保留全部属性，API<21 上不认识的属性
            //   由系统忽略（AppCompat 控件另有回填实现）。手工写的 values-v21 等限定符资源不受影响。
            linkArgs.add("--no-auto-version");
            linkArgs.add("--auto-add-overlay");
            linkArgs.add("--java"); linkArgs.add(genDir.getAbsolutePath());
            linkArgs.add("--custom-package"); linkArgs.add(pkg);
            // M506f：res/raw 等媒体资源必须 STORE（不压缩）。SoundPool/MediaPlayer/VideoView 走
            //  openRawResourceFd 需要真实文件描述符，被 DEFLATE 压缩后报「probably compressed」FileNotFoundException。
            //  -0 <suffix> = 该后缀文件不压缩（AGP 的 noCompress 等价物）。覆盖 res/raw 常见音视频 + txt。
            for (String suf : new String[]{"txt","mp3","ogg","wav","m4a","aac","flac","opus",
                    "mp4","3gp","3gpp","m4v","webm","mkv","amr","awb","mid","midi","wma","wmv"}) {
                linkArgs.add("-0"); linkArgs.add(suf);
            }
            // M496：把 versionCode/versionName 写进 APK 清单（AGP 等价物，否则 Android「应用信息」不显示版本号）。
            // 与 BuildConfig 同源（p.versionCode / p.versionName），缺省 1 / "1.0"
            int linkVc = p.optInt("versionCode", 1);
            if (linkVc <= 0) linkVc = 1;
            String linkVn = p.optString("versionName", "");
            if (linkVn.isEmpty()) linkVn = "1.0";
            linkArgs.add("--version-code"); linkArgs.add(String.valueOf(linkVc));
            linkArgs.add("--version-name"); linkArgs.add(linkVn);
            log.append("写入包版本：versionCode=").append(linkVc).append(", versionName=").append(linkVn).append("\n");
            linkArgs.add(compiled.getAbsolutePath());
            if (aarCompiledZip != null) linkArgs.add(aarCompiledZip.getAbsolutePath());
            int c2;
            StringBuilder linkOut = new StringBuilder();
            java.util.LinkedHashSet<String> stubbedAttrs = new java.util.LinkedHashSet<>();
            for (int attempt = 0; ; attempt++) {
                linkOut.setLength(0);
                c2 = runAapt2Capture(bin, root, linkArgs.toArray(new String[0]), log, linkOut);
                if (c2 == 0) break;
                if (attempt >= 3) break;
                // M483：主题/样式引用了不存在的 attr（典型：项目用 Material3 属性 colorOnPrimary，
                //  但共享库里是 material-1.0.0（M2 无这些 attr），又因检测到 Material aar 跳过了 axv_attrs 桩）
                //  → 自动补 <attr name="x"/> 桩后重编项目 res 再 link（最多 3 轮，只处理「新出现的」）
                java.util.List<String> miss = extractMissingAttrs(linkOut.toString());
                java.util.List<String> fresh = new java.util.ArrayList<>();
                for (String n : miss) if (!stubbedAttrs.contains(n)) fresh.add(n);
                if (fresh.isEmpty()) break;
                stubbedAttrs.addAll(fresh);
                File stubDir = new File(resDir, "values");
                stubDir.mkdirs();
                File stubFile = new File(stubDir, "axv_missing_attrs.xml");
                StringBuilder sb = new StringBuilder();
                sb.append("<?xml version=\"1.0\" encoding=\"utf-8\"?>\n<resources>\n");
                for (String n : stubbedAttrs) sb.append("    <attr name=\"").append(n).append("\" />\n");
                sb.append("</resources>\n");
                writeUtf8(stubFile, sb.toString());
                log.append("⚠ 主题/样式引用了不存在的 attr：").append(String.join(", ", fresh)).append("\n");
                log.append("  → 已自动补 attr 桩 values/axv_missing_attrs.xml（共 ")
                        .append(stubbedAttrs.size()).append(" 个），重试 link\n");
                log.append("  提示：这些属性在本包里只是占位（aapt2 能给 ID），实际样式效果取决于孡入的库版本；\n")
                        .append("        若项目依赖 Material3，请把 material 库换成 ≥ 1.5.0（当前库无这些属性）\n");
                int cc = runAapt2(bin, root, new String[] { "compile", "--dir", resDir.getAbsolutePath(),
                        "-o", compiled.getAbsolutePath() }, log);
                if (cc != 0) {
                    log.append("补桩后重新编译 res 失败（").append(cc).append("）\n");
                    break;
                }
            }
            if (c2 != 0) return jsonFail("link", log);
            if (!stubbedAttrs.isEmpty()) {
                log.append("已完成 link（自动补桩 ").append(stubbedAttrs.size()).append(" 个 attr）\n");
            }
            if (!unsigned.isFile()) return jsonFail("link", log);

            // M482：aapt2 dump resources → 真 ID 表（含 aar 资源，ID 与运行时一致），用于给各包 R.java 补全
            final java.util.Map<String, java.util.LinkedHashMap<String, String>> resTable =
                    dumpResourceTable(bin, root, unsigned, log);

            // M272：项目可能多个包都引用 R（改包名改一半 / 反编译工程多包共存）。
            // aapt2 只生成 --custom-package 对应的那一个 R.java → 其余包 import xxx.R 全报错。
            // 按客户端给的 rPackages，把生成的 R.java 复制到每个包（内容相同，只改 package 行）。
            JSONArray rPkgs = p.optJSONArray("rPackages");
            if (rPkgs != null && rPkgs.length() > 0) {
                java.util.List<String> genR = new java.util.ArrayList<>();
                walkJava(genDir, genR);
                String rText = null;
                for (String rp : genR) {
                    if (rp.endsWith("/R.java") || rp.endsWith("\\R.java")) {
                        rText = readUtf8(new File(rp));
                        break;
                    }
                }
                if (rText != null) {
                    int made = 0;
                    for (int i = 0; i < rPkgs.length(); i++) {
                        String ep = rPkgs.optString(i, "");
                        if (ep == null || ep.isEmpty() || ep.equals(pkg)) continue;
                        String body = rText.replaceFirst("(?m)^package\\s+[\\w.]+\\s*;", "package " + ep + ";");
                        File dst = new File(genDir, ep.replace('.', '/') + "/R.java");
                        File parent = dst.getParentFile();
                        if (parent != null) parent.mkdirs();
                        writeUtf8(dst, body);
                        made++;
                    }
                    if (made > 0) log.append("R.java 复制到 ").append(made).append(" 个额外包（多包引用 R）\n");
                }
            }
            // M482：所有 gen 目录下的 R.java 都补全（aapt2 出的只含项目 res 且部分类型为空；
            //  aar 资源名的真 ID 只能从 dump 表里拿）。已存在的名字跳过，不覆盖。
            java.util.List<String> allR = new java.util.ArrayList<>();
            walkJava(genDir, allR);
            int rPatched = 0;
            for (String rp : allR) {
                if (!(rp.endsWith("/R.java") || rp.endsWith("\\R.java"))) continue;
                File rf = new File(rp);
                String t = readUtf8(rf);
                if (t == null) continue;
                String t2 = t;
                for (java.util.Map.Entry<String, java.util.LinkedHashMap<String, String>> e : resTable.entrySet()) {
                    t2 = patchRText(t2, e.getKey(), e.getValue());
                }
                if (!t2.equals(t)) { writeUtf8(rf, t2); rPatched++; }
            }
            if (rPatched > 0) log.append("R.java 补全（真 ID）：").append(rPatched).append(" 份\n");

            // M503：库代码（appcompat/material 等 aar）在运行时会引用「自己的 R 类」（androidx.appcompat.R$drawable 等）。
            //  aapt2 只生成了 applicationId 那一个 R，库的 R 类不在包里 → NoClassDefFoundError: Landroidx/appcompat/R$drawable。
            //  这里复用已补全的 app R.java（真 ID、含全部资源类型/名），复制成各库 namespace 的 R.java 一起编进 dex。
            String appRText = null;
            java.io.File appRFile = new java.io.File(genDir, pkg.replace('.', '/') + "/R.java");
            if (appRFile.isFile()) appRText = readUtf8(appRFile);
            if (appRText == null) { // 没匹配上 appPkg 目录的 R，取 genDir 里任意一份 R.java
                java.util.List<String> anyR = new java.util.ArrayList<>();
                walkJava(genDir, anyR);
                for (String rp : anyR) {
                    if (rp.endsWith("/R.java") || rp.endsWith("\\R.java")) { appRText = readUtf8(new java.io.File(rp)); break; }
                }
            }
            generateLibraryRs(genDir, appRText, libs, pkg, log, root);

            // M504：诊断——把 app R 里 AppCompatTheme styleable 数组的前几值打出来，
            //  下次崩溃时对照 resources.arsc 的 attr 真 ID 就能判「R 值对不对得上」。
            if (appRText != null) {
                java.util.regex.Matcher m504 = java.util.regex.Pattern
                        .compile("public static final int\\[\\] AppCompatTheme\\s*=\\s*\\{([^}]*)\\}", java.util.regex.Pattern.DOTALL)
                        .matcher(appRText);
                if (m504.find()) {
                    String[] vals = m504.group(1).trim().split("[,\\s]+");
                    int show = Math.min(4, vals.length);
                    StringBuilder s504 = new StringBuilder();
                    for (int k = 0; k < show; k++) s504.append(k > 0 ? "," : "").append(vals[k]);
                    log.append("[诊断] app R$styleable.AppCompatTheme 数组 ").append(vals.length)
                            .append(" 项，前 ").append(show).append(" = [").append(s504).append("]\n");
                } else {
                    log.append("[诊断] app R.java 里没有 R$styleable.AppCompatTheme 数组（aar 资源可能没合进 res 树）\n");
                }
            } else {
                log.append("[诊断] 没拿到 app R.java 文本（库 R 未生成，AppCompatActivity 必崩）\n");
            }

            // M489：生成 BuildConfig.java（AGP 等价物：同包引用 BuildConfig.VERSION_NAME/VERSION_CODE 的类要能编过）。
            //  只写 applicationId（pkg）一份，跟 AGP「只有 applicationId 包有 BuildConfig」一致；
            //  其它包引用时自己 import <pkg>.BuildConfig。genDir 会被 compileProjectJava 的 walkJava 收进 ECJ 源码。
            int vc = p.optInt("versionCode", 1);
            if (vc <= 0) vc = 1;
            String vn = p.optString("versionName", "");
            if (vn.isEmpty()) vn = "1.0";
            File bcFile = new File(new File(genDir, pkg.replace('.', '/')), "BuildConfig.java");
            StringBuilder bc = new StringBuilder();
            bc.append("// M489：AXV 设备端生成（等价 AGP BuildConfig）\n");
            bc.append("package ").append(pkg).append(";\n\n");
            bc.append("public final class BuildConfig {\n");
            bc.append("    public static final boolean DEBUG = true;\n");
            bc.append("    public static final String APPLICATION_ID = \"").append(pkg.replace("\\", "\\\\").replace("\"", "\\\"")).append("\";\n");
            bc.append("    public static final String BUILD_TYPE = \"debug\";\n");
            bc.append("    public static final String FLAVOR = \"\";\n");
            bc.append("    public static final int VERSION_CODE = ").append(vc).append(";\n");
            bc.append("    public static final String VERSION_NAME = \"").append(vn.replace("\\", "\\\\").replace("\"", "\\\"")).append("\";\n");
            bc.append("}\n");
            writeUtf8(bcFile, bc.toString());
            log.append("BuildConfig.java 已生成（").append(pkg).append("，VERSION_CODE=").append(vc)
                    .append(", VERSION_NAME=").append(vn).append("）\n");

            // M516：BuildConfig 跟 R.java 一样，按「代码里真正引用 BuildConfig 的包」各复制一份。
            //  只写 applicationId 一份时，改包名改一半 / 反编译多包共存的项目会整片
            //  「BuildConfig cannot be resolved to a variable」——工具不能只服务一种项目布局。
            JSONArray bcPkgs = p.optJSONArray("bcPackages");
            if (bcPkgs != null && bcPkgs.length() > 0) {
                String bcText = bc.toString();
                int bcMade = 0;
                java.util.List<String> bcOwn = new java.util.ArrayList<>();
                for (int i = 0; i < bcPkgs.length(); i++) {
                    String ep = bcPkgs.optString(i, "").trim();
                    if (ep.isEmpty() || ep.equals(pkg)) continue;
                    if (hasOwnBuildConfig(javaSources, ep)) { bcOwn.add(ep); continue; }
                    String body = bcText.replaceFirst("(?m)^package\\s+[\\w.]+\\s*;", "package " + ep + ";");
                    File dst = new File(genDir, ep.replace('.', '/') + "/BuildConfig.java");
                    File parent = dst.getParentFile();
                    if (parent != null) parent.mkdirs();
                    writeUtf8(dst, body);
                    bcMade++;
                }
                if (bcMade > 0) {
                    log.append("BuildConfig.java 复制到 ").append(bcMade)
                            .append(" 个额外包（这些包里的代码直接引用 BuildConfig）\n");
                }
                if (!bcOwn.isEmpty()) {
                    log.append("BuildConfig.java 跳过 ").append(String.join(", ", bcOwn))
                            .append("（该包源码已自带 BuildConfig 类）\n");
                }
            }

            step = "pack";
            File packed = new File(outputsDir, "apk/packed.apk");
            java.util.List<byte[]> extraDex = new java.util.ArrayList<>();
            JSONArray dx = p.optJSONArray("extraDex");
            if (dx != null) {
                long dexTotal = 0;
                for (int i = 0; i < dx.length() && extraDex.size() < 8; i++) {
                    JSONObject d = dx.optJSONObject(i);
                    if (d == null) continue;
                    String b64 = d.optString("base64", "");
                    if (b64.isEmpty()) continue;
                    byte[] data;
                    try {
                        data = Base64.decode(b64, Base64.NO_WRAP);
                    } catch (IllegalArgumentException bad) {
                        continue;
                    }
                    if (data.length < 8 || data.length > 12 * 1024 * 1024) continue;
                    if (data[0] != 'd' || data[1] != 'e' || data[2] != 'x') continue;
                    if (dexTotal + data.length > 40L * 1024 * 1024) break;
                    dexTotal += data.length;
                    extraDex.add(data);
                }
            }
            step = "compile";
            // M267：androidx 插件包（assets/androidx/）→ 解压到 cache，拼进 ECJ classpath
            logStage(log, "androidx 插件包");
            List<String> androidxJars = ensureAndroidx(root, log);
            log.append("androidx 插件包 ").append(androidxJars.size()).append(" 个 class\n");
            String compileMode;
            try {
                compileMode = compileProjectJava(javaSources, root, genDir, log, extraDex, files, libs, androidxJars, pkg);
            } catch (IOException ce) {
                final String cm2 = ce.getMessage() == null ? "" : ce.getMessage();
                appendResMissLog(log);
                if (cm2.contains("编译器") || cm2.contains("android.jar") || cm2.contains("compiler")) {
                    log.append("⚠ 设备端 Java 编译器不可用（").append(ce.getMessage())
                            .append("），本次退化为布局壳（不运行 Java 逻辑）；重打包前请确认 APK 内含 compiler 资源\n");
                    compileMode = "shell-no-compiler";
                } else {
                    throw ce;
                }
            }
            step = "package";
            // M464（方案 A）：发布模式不注壳 dex → APK 里只有用户代码 + 库，与 gradle 构建等价
            byte[] shellDex = releaseMode ? null : readAssetGz("shell/shell.bin.gz");
            byte[] rtDex = readAssetGz("shell/axvrt.bin.gz");
            // M561：API<21 没有原生 multidex，Dalvik 只加载 classes.dex —— 壳 dex / multidex 引导类
            //   若单独占 classes.dex，项目 Application（清单 android:name，含 attachBaseContext）
            //   就落在 classes2+ 永远加载不到 → 启动即 ClassNotFoundException。
            //   这里把这些小 dex 全并进主 dex（两种模式都要，发布包的 Application 也调引导类）。
            if (minSdk < 21 && !extraDex.isEmpty() && (shellDex != null || rtDex != null)) {
                java.util.List<byte[]> parts = new java.util.ArrayList<>();
                if (shellDex != null) parts.add(shellDex);
                if (rtDex != null) parts.add(rtDex);
                parts.add(extraDex.get(0));
                byte[] merged = mergeDexes(root, parts, log);
                shellDex = null;
                extraDex.set(0, merged);
                log.append("minSdk=").append(minSdk).append("（<21）：壳/引导 dex 已并入主 dex（")
                        .append(parts.size()).append(" 份合成 classes.dex）\n");
            }
            if (releaseMode) {
                ApkPack.addDexAndAlign(unsigned, null, extraDex, packed);
                log.append("发布包模式：未注入壳 dex，仅打包 ").append(extraDex.size()).append(" 个项目 dex，打包后 ")
                        .append(packed.length()).append(" 字节\n");
            } else {
                ApkPack.addDexAndAlign(unsigned, shellDex, extraDex, packed);
                log.append("注入壳 dex + ").append(extraDex.size()).append(" 个项目 dex，打包后 ")
                        .append(packed.length()).append(" 字节\n");
            }
            // M507：打包前 dex 完整性预检——清单组件类（按 dex class_defs 真定义判定）+ 布局引用的
            //  自定义控件，缺了直接点名；硬缺失中止打包，把「装完一开就崩」提前到打包时暴露。
            {
                java.util.List<byte[]> dexAll = new java.util.ArrayList<>(extraDex);
                if (!releaseMode) {
                    byte[] sd = readAssetGz("shell/shell.bin.gz");
                    if (sd != null) dexAll.add(sd);
                }
                boolean realCode = compileMode != null && compileMode.startsWith("java:");
                if (!precheckDexCompleteness(manContent, pkg, dexAll, resDir, realCode, log)) {
                    return jsonFail("pack-verify", log);
                }
            }
            appendResMissLog(log);

            step = "sign";
            File signedTmp = new File(outputsDir, "apk/signed.apk");
            String sr = signWithApksig(packed, signedTmp, ksPath, storePass, alias, keyPass);
            if (!sr.startsWith("ok:")) {
                final String why = sr.startsWith("err:") ? sr.substring(4) : sr;
                return "{\"ok\":false,\"step\":\"sign\",\"log\":" + quote(why) + "}";
            }
            log.append("签名完成 v1/v2/v3（apksig） -> ").append(signedTmp.length()).append(" 字节\n");

            step = "output";
            File outDir = defaultOutDir();
            if (!outDir.isDirectory() && !outDir.mkdirs()) throw new IOException("建不了输出目录: " + outDir);
            String name = outName.isEmpty() ? (pkg + ".apk") : outName;
            if (!name.endsWith(".apk")) name = name + ".apk";
            File out = new File(outDir, name);
            try (FileOutputStream fos = new FileOutputStream(out);
                 FileInputStream fis = new FileInputStream(signedTmp)) {
                byte[] buf = new byte[64 * 1024];
                int r;
                while ((r = fis.read(buf)) > 0) fos.write(buf, 0, r);
            }

            return "{\"ok\":true,\"path\":" + quote(out.getAbsolutePath())
                    + ",\"name\":" + quote(out.getName())
                    + ",\"bytes\":" + out.length()
                    + ",\"ms\":" + (System.currentTimeMillis() - t0)
                    + ",\"pkg\":" + quote(pkg)
                    + ",\"layout\":" + quote(layout)
                    + ",\"compileMode\":" + quote(compileMode)
                    + ",\"log\":" + quote(log.toString()) + "}";
        } catch (Throwable t) {
            Log.e(TAG, "build fail", t);
            String m = t.getMessage();
            return "{\"ok\":false,\"step\":" + quote(step) + ",\"log\":"
                    + quote((m == null ? t.getClass().getSimpleName() : m) + "\n" + log) + "}";
        }
    }

    /** M240：导入 APK 换资源 + 重签名（委托自 MainActivity.repackApk）。
     *  payload: { apk, replacements: [{name, base64}], keystore, storePass, alias, keyPass, outName }
     *  返回 ok:<path> / err:<step>:<msg>
     */
    public String repack(String payloadJson) {
        StringBuilder log = new StringBuilder();
        String step = "init";
        try {
            JSONObject p = new JSONObject(payloadJson);
            String apk = p.optString("apk", "");
            String ksPath = p.optString("keystore", "");
            String storePass = p.optString("storePass", "");
            String alias = p.optString("alias", "");
            String keyPass = p.optString("keyPass", "");
            String outName = p.optString("outName", "");
            File src = new File(apk);
            if (!src.isFile()) return "err:src:找不到源 APK";
            if (ksPath.isEmpty() || !new File(ksPath).isFile()) {
                File dbg = ensureDebugKeystore(log);
                if (dbg == null) return "err:keystore:没有可用的调试签名，且自动生成失败";
                ksPath = dbg.getAbsolutePath();
                storePass = DEBUG_STORE_PASS;
                alias = DEBUG_ALIAS;
                keyPass = DEBUG_STORE_PASS;
            }

            java.util.Map<String, byte[]> reps = new java.util.HashMap<>();
            JSONArray rl = p.optJSONArray("replacements");
            if (rl != null) {
                for (int i = 0; i < rl.length(); i++) {
                    JSONObject r = rl.optJSONObject(i);
                    if (r == null) continue;
                    String nm = r.optString("name", "");
                    String b64 = r.optString("base64", "");
                    if (nm.isEmpty() || b64.isEmpty()) continue;
                    if (nm.contains("..")) continue;
                    try {
                        reps.put(nm, Base64.decode(b64, Base64.NO_WRAP));
                    } catch (IllegalArgumentException bad) {
                        // 跳过坏 base64，继续
                    }
                }
            }

            step = "pack";
            File work = new File(ctx.getCacheDir(), "repack");
            deleteTree(work);
            work.mkdirs();
            File packed = new File(work, "packed.apk");
            int n = ApkPack.repack(src, reps, packed);
            log.append("重打包 ").append(n).append(" 个条目（换了 ").append(reps.size()).append(" 个）\n");

            step = "sign";
            File signed = new File(work, "signed.apk");
            String sr = signWithApksig(packed, signed, ksPath, storePass, alias, keyPass);
            if (!sr.startsWith("ok:")) return "err:sign:" + (sr.startsWith("err:") ? sr.substring(4) : sr);

            step = "output";
            File outDir = defaultOutDir();
            if (!outDir.isDirectory() && !outDir.mkdirs()) throw new IOException("建不了输出目录");
            String name = outName.isEmpty() ? "repacked.apk" : outName;
            if (!name.endsWith(".apk")) name = name + ".apk";
            File out = new File(outDir, name);
            try (FileOutputStream fos = new FileOutputStream(out);
                 FileInputStream fis = new FileInputStream(signed)) {
                byte[] buf = new byte[64 * 1024];
                int r;
                while ((r = fis.read(buf)) > 0) fos.write(buf, 0, r);
            }
            log.append("输出 ").append(out.length()).append(" 字节\n");
            return "ok:" + out.getAbsolutePath();
        } catch (Throwable t) {
            return "err:" + step + ":" + (t.getMessage() == null ? t.getClass().getSimpleName() : t.getMessage());
        }
    }

    // ===== 编译 =====

    /** M405：debug 运行 —— 把项目 Java 编译成 dex 字节（不打包/不签名/不装包）。
     *  payload 与 buildInstallApk 同构（javaSources / libs / rPackages / pkg），但只走到「dex 字节」。
     *  返回 { ok, dex: [base64…], classes, log }；供 DebugRunHelper 动态加载后反射跑 main/debug。
     *  R.java 由调用方（JS）生成好塞进 javaSources（path 以 R.java 结尾），这里不再跑 aapt2。
     */
    public String compileToDex(String payloadJson) {
        StringBuilder log = new StringBuilder();
        String step = "init";
        try {
            JSONObject p = new JSONObject(payloadJson);
            String pkg = p.optString("pkg", "com.axv.app");
            JSONArray javaSources = p.optJSONArray("javaSources");
            JSONArray libs = p.optJSONArray("libs");
            if (javaSources == null || javaSources.length() == 0) {
                return "{\"ok\":false,\"step\":\"sources\",\"log\":\"没有 Java 源码可编译\"}";
            }
            step = "compile";
            File root = new File(ctx.getCacheDir(), "debugrun");
            deleteTree(root);
            // M480：同 build 的目录归整
            File interDir = new File(root, "intermediates");
            if (!root.mkdirs()) throw new IOException("建不了 debugrun 目录");
            interDir.mkdirs();
            // 同 build 的 androidx 插件包（assets/androidx/ → cache，拼 ECJ classpath）
            List<String> androidxJars = ensureAndroidx(root, log);
            log.append("debugrun: androidx 插件包 ").append(androidxJars.size()).append(" 个\n");
            java.util.List<byte[]> extraDex = new java.util.ArrayList<>();
            String cm = compileProjectJava(javaSources, root, null, log, extraDex, null, libs, androidxJars, pkg);
            if (!cm.startsWith("java:")) {
                return "{\"ok\":false,\"step\":\"compile\",\"log\":" + quote(cm) + "}";
            }
            // 把 dex 字节拼成一个 JSON（base64 数组）回给 JS，避免大 payload 走 JNI 同步返回超限
            JSONArray arr = new JSONArray();
            int total = 0;
            for (int i = 0; i < extraDex.size(); i++) {
                byte[] d = extraDex.get(i);
                if (d == null || d.length == 0) continue;
                arr.put(android.util.Base64.encodeToString(d, android.util.Base64.NO_WRAP));
                total += d.length;
            }
            if (arr.length() == 0) {
                return "{\"ok\":false,\"step\":\"dex\",\"log\":\"编译未产出 dex（" + log + "）\"}";
            }
            JSONObject out = new JSONObject();
            out.put("ok", true);
            out.put("step", "done");
            out.put("dex", arr);
            out.put("bytes", total);
            out.put("log", log.toString());
            return out.toString();
        } catch (Throwable t) {
            String m = t.getMessage() == null ? t.getClass().getSimpleName() : t.getMessage();
            Log.e(TAG, "compileToDex fail", t);
            return "{\"ok\":false,\"step\":" + quote(step) + ",\"log\":" + quote(m + "\n" + log) + "}";
        }
    }

    /** M505：AppCompat 主题守卫。Activity 继承 AppCompat 但 app 主题 parent 是系统主题 → 运行必崩，这里在 aapt2 link 前把 parent 改成 AppCompat/MaterialComponents。 */
    private void guardAppCompatTheme(File resDir, JSONArray javaSources, String manifestText, JSONArray libs, StringBuilder log) {
        try {
            // 1) 检测 AppCompat 使用
            boolean usesAppCompat = false;
            if (javaSources != null) {
                for (int i = 0; i < javaSources.length(); i++) {
                    JSONObject j = javaSources.optJSONObject(i);
                    if (j == null) continue;
                    String code = j.optString("code", "");
                    if (code.contains("AppCompatActivity") || code.contains("FragmentActivity")
                            || code.contains("AppCompatDelegate") || code.contains("AppCompatDialogFragment")) {
                        usesAppCompat = true;
                        break;
                    }
                }
            }
            if (!usesAppCompat) return; // 纯框架 Activity，系统主题合法，不动

            // 2) 取 app 主题名（manifest <application android:theme="@style/XXX">）
            String appTheme = extractAppThemeName(manifestText);

            // 3) 有无 material 依赖（决定改写成 MaterialComponents 还是 AppCompat）
            boolean hasMaterial = false;
            if (libs != null) {
                for (int k = 0; k < libs.length(); k++) {
                    JSONObject lj = libs.optJSONObject(k);
                    if (lj == null) continue;
                    if (lj.optString("path", "").toLowerCase().contains("material")) { hasMaterial = true; break; }
                }
            }
            String newParent = hasMaterial ? "Theme.MaterialComponents.Light.NoActionBar" : "Theme.AppCompat.Light.NoActionBar";

            // 4) 遍历 resDir/values*/*.xml，改 name=appTheme（或 AppTheme）且 parent 是系统主题的 <style> parent
            int fixed = 0;
            java.io.File[] vals = resDir.listFiles();
            if (vals == null) return;
            for (java.io.File v : vals) {
                if (!v.isDirectory()) continue;
                if (!v.getName().startsWith("values")) continue; // 只动 values / values-vXX
                java.io.File[] xmls = v.listFiles();
                if (xmls == null) continue;
                for (java.io.File xf : xmls) {
                    if (!xf.getName().endsWith(".xml")) continue;
                    String xml = readUtf8(xf);
                    if (xml == null || xml.isEmpty()) continue;
                    String target = (appTheme != null && !appTheme.isEmpty()) ? appTheme : "AppTheme";
                    String fixedXml = rewriteThemeParent(xml, target, newParent);
                    if (!fixedXml.equals(xml)) {
                        writeUtf8(xf, fixedXml);
                        fixed++;
                        log.append("[M505] ").append(xf.getName()).append(" 里主题 ").append(target)
                                .append(" 的 parent 原是系统主题（与 AppCompatActivity 冲突必崩），已改为 ").append(newParent).append('\n');
                    }
                }
            }
            if (fixed > 0) log.append("[M505] AppCompat 主题守卫：共修 ").append(fixed).append(" 处\n");

            // M523：AppCompat 主题下锁定按钮/状态栏，防止 material AAR overlay 盖成 MaterialButton 风格
            // 按实际 style 块的 parent 判断（不看 newParent），只有 parent 含 Theme.AppCompat 才锁
            if (true) {
                int pinned = 0;
                for (java.io.File v : vals) {
                    if (!v.isDirectory() || !v.getName().startsWith("values")) continue;
                    java.io.File[] xmls2 = v.listFiles();
                    if (xmls2 == null) continue;
                    for (java.io.File xf2 : xmls2) {
                        if (!xf2.getName().endsWith(".xml")) continue;
                        String xml2 = readUtf8(xf2);
                        if (xml2 == null || xml2.isEmpty()) continue;
                        String target2 = (appTheme != null && !appTheme.isEmpty()) ? appTheme : "AppTheme";
                        String fixed2 = pinAppCompatThemeItems(xml2, target2);
                        if (!fixed2.equals(xml2)) {
                            writeUtf8(xf2, fixed2);
                            pinned++;
                            log.append("[M523] ").append(xf2.getName()).append(" 里主题 ").append(target2)
                                    .append(" 注入 materialButtonStyle/statusBarColor 锁定（防 material aar overlay 盖成圆角蓝按钮）\n");
                        }
                    }
                }
                if (pinned > 0) log.append("[M523] AppCompat 样式锁定：共修 ").append(pinned).append(" 处\n");
            }
        } catch (Throwable t) {
            // 守卫失败不阻断打包，只记日志
            log.append("[M505] 主题守卫异常（忽略）：").append(t.getMessage()).append('\n');
        }
    }

    /** 从 manifest 文本取 <application android:theme="@style/XXX">，返 XXX；取不到返 null。 */
    /** M557：从项目清单解析 android:minSdkVersion（没写返回 16）。
     *  签名方案由它决定：<24 → apksig 启用 v1 兼容老系统；>=24 → 仅 v2/v3。 */
    private static int parseMinSdk(String manifestText) {
        if (manifestText != null) {
            java.util.regex.Matcher m = java.util.regex.Pattern
                    .compile("android:minSdkVersion\\s*=\\s*\"(\\d+)\"")
                    .matcher(manifestText);
            if (m.find()) {
                try {
                    return Integer.parseInt(m.group(1));
                } catch (NumberFormatException ignored) {
                    // 落到默认值
                }
            }
        }
        return 16;
    }

    /** M559：从项目清单解析 android:targetSdkVersion（没写返回 33）。 */
    private static int parseTargetSdk(String manifestText) {
        if (manifestText != null) {
            java.util.regex.Matcher m = java.util.regex.Pattern
                    .compile("android:targetSdkVersion\\s*=\\s*\"(\\d+)\"")
                    .matcher(manifestText);
            if (m.find()) {
                try {
                    return Integer.parseInt(m.group(1));
                } catch (NumberFormatException ignored) {
                    // 落到默认值
                }
            }
        }
        return 33;
    }

    /** M559：targetSdk 上限钳到 33（M506g：避开 API 34 的强制运行时约束），非法值回 33。 */
    private static int clampTargetSdkNum(int v) {
        if (v <= 0) return 33;
        return Math.min(v, 33);
    }

    private static String extractAppThemeName(String manifestText) {
        // M505：取 <application android:theme="@style/XXX"> 的 XXX；纯字符串，不用正则。
        if (manifestText == null) return null;
        int aStart = manifestText.indexOf("<application");
        if (aStart < 0) return null;
        // 只看 <application ...> 这一行/这一标签内的 android:theme（application 是单元素，attrs 在首个 > 前）
        int aEnd = manifestText.indexOf('>', aStart);
        if (aEnd < 0) aEnd = manifestText.length();
        String appTag = manifestText.substring(aStart, aEnd + 1);
        int tIdx = appTag.indexOf("android:theme=");
        if (tIdx < 0) return null;
        int q1 = appTag.indexOf('"', tIdx + "android:theme=".length());
        if (q1 < 0) return null;
        int q2 = appTag.indexOf('"', q1 + 1);
        if (q2 < 0) return null;
        String v = appTag.substring(q1 + 1, q2);
        int slash = v.lastIndexOf('/');
        int colon = v.lastIndexOf(':');
        int cut = Math.max(slash, colon);
        return (cut >= 0) ? v.substring(cut + 1) : v;
    }

    private static String rewriteThemeParent(String xml, String target, String newParent) {
        // M505：纯字符串处理改 <style name="target"> 的 parent，不用正则（避免转义坑）。
        //   ① parent 值以 @android: / android: 开头，或为空 → 换成 newParent
        //   ② 没有 parent 属性 → 在 name="target" 后插 parent="newParent"
        //   ③ 其它（AppCompat/Material 第三方）→ 原样
        String open = "<style";
        String nameKey = "name=\"" + target + "\"";
        int i = xml.indexOf(nameKey);
        // 往前找到该 style 的开标签 <style ...>
        int openStart = xml.lastIndexOf(open, i);
        if (openStart < 0) return xml;
        int tagEnd = xml.indexOf('>', i);
        if (tagEnd < 0) return xml;
        String tag = xml.substring(openStart, tagEnd + 1);

        String newTag;
        boolean changed = false;
        int pIdx = tag.indexOf("parent=");
        if (pIdx >= 0) {
            int qStart = tag.indexOf('"', pIdx + "parent=".length());
            if (qStart >= 0) {
                int qEnd = tag.indexOf('"', qStart + 1);
                if (qEnd > qStart) {
                    String val = tag.substring(qStart + 1, qEnd);
                    if (val.startsWith("@android:") || val.startsWith("android:") || val.isEmpty()) {
                        newTag = tag.substring(0, qStart + 1) + newParent + tag.substring(qEnd);
                        changed = true;
                    } else {
                        newTag = tag; // 第三方 AppCompat/Material parent，保留
                    }
                } else {
                    newTag = tag;
                }
            } else {
                newTag = tag;
            }
        } else {
            // 没有 parent：在 name="target" 之后插 parent="newParent"
            int afterName = openStart + tag.indexOf(nameKey) + nameKey.length();
            newTag = tag.substring(0, afterName) + " parent=\"" + newParent + "\"" + tag.substring(afterName);
            changed = true;
        }
        if (!changed) return xml;
        return xml.substring(0, openStart) + newTag + xml.substring(tagEnd + 1);
    }

    /**
     * M523：AppCompat 主题下锁定按钮/状态栏样式，防止 material AAR overlay 把 AppCompat 主题盖成
     * MaterialComponents 风格（圆角蓝按钮 + 状态栏 colorPrimary 而非 colorPrimaryDark）。
     * 往 <style name="target"> 块里注入缺失的 item（不覆盖已有）：
     *   <item name="materialButtonStyle">@style/Widget.AppCompat.Button</item>
     *   <item name="android:statusBarColor">?attr/colorPrimaryDark</item>
     * 仅在 parent 是 Theme.AppCompat.*（非 MaterialComponents）时调用。
     */
    private static String pinAppCompatThemeItems(String xml, String target) {
        String nameKey = "name=\"" + target + "\"";
        int i = xml.indexOf(nameKey);
        if (i < 0) return xml;
        int openStart = xml.lastIndexOf("<style", i);
        if (openStart < 0) return xml;
        int closeIdx = xml.indexOf("</style>", i);
        if (closeIdx < 0) return xml;
        String block = xml.substring(openStart, closeIdx + "</style>".length());
        // 只锁 AppCompat 主题；MaterialComponents 主题下 MaterialButton 就是正确默认
        if (!block.contains("Theme.AppCompat")) return xml;
        if (block.contains("Theme.MaterialComponents")) return xml;
        StringBuilder insert = new StringBuilder();
        if (!block.contains("materialButtonStyle")) {
            insert.append("        <item name=\"materialButtonStyle\">@style/Widget.AppCompat.Button</item>\n");
        }
        if (!block.contains("android:statusBarColor")) {
            insert.append("        <item name=\"android:statusBarColor\">?attr/colorPrimaryDark</item>\n");
        }
        if (insert.length() == 0) return xml;
        return xml.substring(0, closeIdx) + insert + xml.substring(closeIdx);
    }

    private String compileProjectJava(JSONArray javaSources, File root, File genDir,
                                      StringBuilder log, java.util.List<byte[]> extraDex, JSONArray resFiles,
                                      JSONArray libs, List<String> androidxJars, String appPkg) throws Exception {
        if (javaSources == null || javaSources.length() == 0) {
            log.append("项目无 Java 源码：本次打包为布局壳（不运行任何逻辑）\n");
            return "none";
        }
        String fingerprint = compileFingerprint(javaSources, resFiles, libs, androidxJars, genDir, minSdk);
        File cacheDir = new File(ctx.getCacheDir(), "intermediates/dxcache");
        if (!cacheDir.isDirectory() && !cacheDir.mkdirs()) { /* ignore */ }
        File cacheFile = new File(cacheDir, fingerprint + ".d");
        pruneDexCache(cacheDir, 24);
        java.util.List<byte[]> cachedDex = readDexCache(cacheFile);
        if (cachedDex != null && !cachedDex.isEmpty()) {
            cacheFile.setLastModified(System.currentTimeMillis());
            extraDex.addAll(cachedDex);
            log.append("命中编译缓存（").append(cachedDex.size()).append(" 个 dex），跳过 ECJ+D8 编译\n");
            // M254：格式 java:<classes>:<dex>——缓存命中时 class 数未知记 0（不是「没编译出东西」）
            return "java:0:" + cachedDex.size();
        }
        pruneDexCache(cacheDir, 24);
        File compDir = ensureCompiler();
        File clsDir = new File(root, "intermediates/cls");
        File srcDir = new File(root, "intermediates/srcx");
        java.util.List<File> files = new java.util.ArrayList<>();
        for (int i = 0; i < javaSources.length(); i++) {
            JSONObject j = javaSources.getJSONObject(i);
            String rel = j.optString("path", "");
            String code = j.optString("code", "");
            if (rel.isEmpty() || rel.contains("..")) continue;
            File dst = new File(srcDir, rel);
            dst.getParentFile().mkdirs();
            writeUtf8(dst, code);
            files.add(dst);
        }
        // M560：minSdk < 21（Android 5.0 以下）字段超 64K 时 D8 需 legacy multidex，
        // 运行时必须由 Application.attachBaseContext 调 MultiDex.install 才会加载 classes2+.dex。
        // 这里先注入（单 dex 够用时无任何影响；D8 失败时才走 multidex 重试）。
        String mdAppFqn = null;
        if (minSdk < 21) {
            mdAppFqn = injectMultidexIntoApplication(files, buildManifestText, appPkg, log);
            // M564：API<21 上 androidx.appcompat 的 vector 资源需显式开启。
            //   AppCompatDrawableManager.checkVectorDrawableSetup 探针会加载 abc_vector_test（vector XML），
            //   未开启时走平台 loadDrawable → API16 不认 <vector> → NotFoundException 启动即崩（2.63 实测）。
            //   开启后 AppCompatActivity.getResources() 会包 VectorEnabledTintResources，
            //   vector XML 交由 VectorDrawableCompat 解析（VdcInflateDelegate）。反射调，无 appcompat 也安全。
            injectVectorCompat(files, buildManifestText, appPkg, log);
        }
        java.util.List<String> rFiles = new java.util.ArrayList<>();
        if (genDir != null && genDir.isDirectory()) {
            walkJava(genDir, rFiles);
        }
        // M515：显式确保设备端生成的 BuildConfig.java 进 ECJ 源清单（不再只依赖 walkJava 的盲扫）。
        //  之前个别构建日志里 SettingsActivity 报「BuildConfig cannot be resolved to a variable」——
        //  根因是生成的 BuildConfig.java 没稳定进 ECJ 参数表。这里按 appPkg 精确定位、缺则补、并打日志。
        if (genDir != null && appPkg != null && appPkg.length() > 0) {
            File bc = new File(new File(genDir, appPkg.replace('.', '/')), "BuildConfig.java");
            String bcp = bc.getAbsolutePath();
            if (bc.isFile() && !rFiles.contains(bcp)) rFiles.add(bcp);
            log.append("BuildConfig.java（").append(bcp).append("）：")
                    .append(bc.isFile() ? "存在，已加入 ECJ 源清单" : "不存在！（源码会报 cannot be resolved）").append("\n");
        }
        log.append("编译 ").append(files.size()).append(" 个 java + ").append(rFiles.size()).append(" 个 R.java\n");
        // M278/P0-1：打印完整源码清单（文件名）+ 预检查（收到的 vs 实际落盘的），方便排查漏文件
        int written = files.size();
        int received = javaSources.length();
        if (written < received) {
            log.append("[预检查] 收到 ").append(received).append(" 个源码，实际落盘 ").append(written)
                    .append(" 个，").append(received - written).append(" 个被丢弃（路径含 .. 或为空），请核对项目源码\n");
        }
        StringBuilder fl = new StringBuilder();
        java.util.List<String> names = new java.util.ArrayList<>();
        for (File f : files) {
            String n = f.getName();
            if (!names.contains(n)) { names.add(n); if (fl.length() > 0) fl.append(' '); fl.append(n); }
        }
        log.append("  源码清单（").append(files.size()).append(" 个，去重 ").append(names.size()).append(" 名）：").append(fl.toString()).append("\n");
        File androidJar = new File(compDir, "android.jar");
        if (!androidJar.isFile() || androidJar.length() < 1024 * 1024) {
            throw new IOException("缺 android.jar（编译器资源没装齐，无法编译 Java）");
        }
        // M266：把项目自带的 libs/*.aar 里的 classes.jar 展开，加进 ECJ classpath（解决 androidx/jxl 等引用）
        java.util.List<String> libJars = new java.util.ArrayList<>();
        if (libs != null) {
            for (int i = 0; i < libs.length(); i++) {
                JSONObject lj = libs.optJSONObject(i);
                if (lj == null) continue;
                String libPath = lj.optString("path", "");
                byte[] libData = lj.optJSONArray("data") == null ? null : null;
                // 约定：libs 元素形如 {"path":"libs/bc.jar","base64":"..."} 或 {"path":"libs/androidx-core.aar"}
                String b64 = lj.optString("base64", "");
                if (libPath.isEmpty() || b64.isEmpty()) continue;
                try {
                    byte[] data = Base64.decode(b64, Base64.NO_WRAP);
                    if (data == null || data.length == 0) continue;
                    if (libPath.endsWith(".jar")) {
                        File jf = new File(root, "intermediates/libs");
                        jf.mkdirs();
                        File dst = new File(jf, libPath.replace('/', java.io.File.separatorChar));
                        dst.getParentFile().mkdirs();
                        writeBytes(dst, data);
                        libJars.add(dst.getAbsolutePath());
                    } else if (libPath.endsWith(".aar")) {
                        // aar 是 zip，取 classes.jar 再展开/当 jar 用
                        File af = new File(root, "intermediates/libs/aar");
                        af.mkdirs();
                        File dst = new File(af, libPath.substring(0, libPath.length() - 4) + ".aar");
                        writeBytes(dst, data);
                        File innerJar = extractClassesJar(dst, new File(af, libPath.substring(0, libPath.length() - 4) + "-classes.jar"));
                        if (innerJar != null) libJars.add(innerJar.getAbsolutePath());
                    }
                } catch (Throwable ignored) { }
            }
        }
        // 拼 classpath：android.jar + 项目 libs + androidx 插件包（M267）
        StringBuilder cp = new StringBuilder(androidJar.getAbsolutePath());
        for (String j : libJars) cp.append(File.pathSeparator).append(j);
        int androidxCount = 0;
        if (androidxJars != null) {
            for (String a : androidxJars) { cp.append(File.pathSeparator).append(a); androidxCount++; }
        }
        log.append("ECJ classpath：android.jar + ").append(libJars.size()).append(" 项目 libs + ")
                .append(androidxCount).append(" androidx\n");
        java.lang.ClassLoader cl = compilerLoader(compDir);
        Class<?> ecj = cl.loadClass("com.jiji.axv.compiler.EcjBridge");
        java.util.List<String> ecjLog = new java.util.ArrayList<>();
        // ⚠ M243（关键 bug）：以前这里只传选项、**没把源码文件加进去**！
        // ECJ 收到「无源码」→ 打印 usage 然后返回 true；D8 拿到 0 个 .class →
        // 最终显示「已编译 0 个 Java 类」并打出 31KB 的壳包。源码必须显式当参数传。
        java.util.List<String> ecjArgsList = new java.util.ArrayList<>();
        // M245：source/target 回到 11。真正的阻塞是 javax.lang.model.SourceVersion 在
        // Android 运行时缺失（M244 的降到 8 没绕开，ECJ 无条件 link 该类）；现在该桩类
        // 随 compiler dex 一起进 APK，11 可以正常用。
        java.util.Collections.addAll(ecjArgsList, "-source", String.valueOf(javaLevel), "-target", String.valueOf(javaLevel), "-nowarn",
                "-encoding", "UTF-8", "-classpath", cp.toString(),
                "-d", clsDir.getAbsolutePath());
        // M515：源码路径也纳入 -sourcepath（工程源码目录 + 生成目录）。即使个别设备上显式文件列表
        //  因故漏掉 BuildConfig.java/R.java，ECJ 也能从源码路径把同包类型解析出来，双保险。
        {
            StringBuilder spath = new StringBuilder(srcDir.getAbsolutePath());
            if (genDir != null) spath.append(File.pathSeparator).append(genDir.getAbsolutePath());
            ecjArgsList.add("-sourcepath");
            ecjArgsList.add(spath.toString());
        }
        // M251：-proc:none 关注解处理器（APT）。ECJ 的 initializeAnnotationProcessorManager 会
        // 加载 javax.annotation.processing.* / javax.tools.*（JDK java.compiler 模块，Android 没有），
        // 报 NoClassDefFoundError: ProcessingEnvironment。我们的 Java 是布局胶水不用 APT，
        // 关掉绕开整组依赖；R.java 是我们自己生成的，不依赖 ECJ APT。
        // 注意：必须是单个 token「-proc:none」（拆开成 -proc / none 两个参数 ECJ 报 Unrecognized）。
        ecjArgsList.add("-proc:none");
        for (File f : files) ecjArgsList.add(f.getAbsolutePath());
        ecjArgsList.addAll(rFiles);
        String[] ecjArgs = ecjArgsList.toArray(new String[0]);
        log.append("ECJ 参数：源码 ").append(files.size()).append(" + R.java ").append(rFiles.size())
                .append("（共 ").append(ecjArgs.length).append(" 个参数）\n");
        logStage(log, "Java 编译（ECJ）");
        java.lang.reflect.Method ecjCompile = ecj.getMethod("compile", String[].class, java.util.List.class);
        boolean ecjOk = Boolean.valueOf((Boolean) ecjCompile.invoke(null, ecjArgs, ecjLog));
        String ecjText = "";
        if (!ecjOk || ecjLog.size() > 0) {
            ecjText = fmtEcjLog(ecjLog, 60, androidxJars != null && !androidxJars.isEmpty(), appPkg);
            log.append(ecjText);
        }
        if (!ecjOk) {
            // M469：ECJ 报 0 个可解析错误但仍失败 → 多半是编译器内部异常 / 内存不足，给明确指引而不是「看上面」
            boolean noParsedError = ecjText.contains("0 个错误");
            throw new IOException(noParsedError
                    ? "Java 编译失败：ECJ 没有给出可定位的错误（常见原因是设备内存不足或编译器内部异常）。先把上方「ECJ 原始输出」发我；也可关掉其它 App 释放内存后重试"
                    : "Java 编译失败（看上面 ECJ 的报错行）—— 已中止打包，不会偷偷生成只显示布局的壳包");
        }
        logStage(log, "dex 链接（D8）");
        File dexDir = new File(root, "intermediates/dex");
        dexDir.mkdirs();
        java.util.List<String> classFiles = new java.util.ArrayList<>();
        walkClass(clsDir, classFiles);
        // ECJ 说成功但一个 class 都没出 → 参数/源码有问题，必须中止而不是静默出壳包
        if (classFiles.isEmpty()) {
            throw new IOException("ECJ 没产出任何 .class（源码进行了 " + files.size()
                    + " 个，请检查文件是否真的写到了 srcx/ 并带 .java 扩展名）");
        }
        log.append("ECJ 产出 ").append(classFiles.size()).append(" 个 .class\n");
        Class<?> d8 = cl.loadClass("com.jiji.axv.compiler.D8Bridge");
        java.util.List<String> d8Log = new java.util.ArrayList<>();
        // M560：D8 基础参数 + 程序输入分开存，便于「单 dex 失败 → legacy multidex 重试」
        java.util.List<String> d8Base = new java.util.ArrayList<>();
        d8Base.add("--release"); d8Base.add("--min-api"); d8Base.add(String.valueOf(minSdk)); // M558：按项目 minSdk 出 dex（16 → dex 035，API16 可装）
        // M281：--lib 只能给「单个平台 jar」（android.jar）。以前把 cp.toString()（冒号串）
        // 整条塞给 --lib，R8 当成一个不存在的文件 → NoSuchFileException。修正：
        //   --lib 只传 android.jar；依赖 jar（项目 libs + androidx）当 R8 的「程序输入」一起 dex（R8 直接吃 jar/dex）
        d8Base.add("--lib"); d8Base.add(androidJar.getAbsolutePath());
        d8Base.add("--output"); d8Base.add(dexDir.getAbsolutePath());
        java.util.List<String> progInputs = new java.util.ArrayList<>(classFiles);
        // M283：去重——同一个 jar 可能被以两个名字进 assets/androidx（历史缓存错位）或 libs/+androidx 重叠，
        // 两个不同路径同内容 → R8 报「Type X defined multiple times」。按「长度+前 64KB 摘要」去重（便宜，不读全文件）。
        java.util.List<String> jarSigs = new java.util.ArrayList<>();
        // M436：按「artifact 基名」去重——共享库/项目 libs 里已有 appcompat 时，内置 androidx 插件包里的
        //  旧 appcompat 必须跳过（不同版本内容 SHA 不同，content-dedup 不命中 → D8 duplicate type）。
        java.util.Set<String> libBases = new java.util.HashSet<>();
        for (String j : libJars) {
            String bn = jarBaseName(j);
            if (bn != null) libBases.add(bn);
        }
        for (String j : libJars) addDedupedJar(progInputs, j, jarSigs, log);
        if (androidxJars != null) {
            for (String a : androidxJars) {
                String bn = jarBaseName(a);
                if (bn != null && libBases.contains(bn)) {
                    // M495：基名相同 ≠ 同一制品（ZXing 的 core-3.5.3.jar 与 androidx 的 core-1.0.0.jar 基名都是 "core"）。
                    // 只有同名项目库与内置 jar 真有类内容撞车（共享 ≥1 个 .class）才跳过内置版；
                    // 内容零交集（不同制品）则两份都进 D8（类型不重叠，不会 duplicate type）
                    java.util.List<String> colliding = new java.util.ArrayList<>();
                    for (String j : libJars) {
                        if (bn.equals(jarBaseName(j))) colliding.add(j);
                    }
                    if (jarClassOverlap(a, colliding) > 0) {
                        log.append("  去重：跳过内置 androidx 的 ").append(new File(a).getName())
                             .append("（项目/共享库 ").append(colliding.isEmpty() ? "?" : new File(colliding.get(0)).getName())
                             .append(" 已含同名类）\n");
                        continue;
                    }
                    log.append("  去重：基名 '").append(bn).append("' 撞车但类内容不冲突（")
                         .append(colliding.isEmpty() ? "?" : new File(colliding.get(0)).getName())
                         .append(" 不提供该 androidx 包），保留内置版，两份都进 dex\n");
                }
                addDedupedJar(progInputs, a, jarSigs, log);
            }
        }
        java.lang.reflect.Method d8Method = d8.getMethod("dex", String[].class, java.util.List.class);
        java.util.List<String> d8Args = new java.util.ArrayList<>(d8Base);
        d8Args.addAll(progInputs);
        boolean d8Ok = Boolean.valueOf((Boolean) d8Method.invoke(null, d8Args.toArray(new String[0]), d8Log));
        if (!d8Ok) {
            logRaw(log, String.join("\n", d8Log), 40);
            String reason = String.join("\n", d8Log);
            boolean tooMany = reason.contains("Cannot fit") || reason.contains("65536") || reason.contains("fields:");
            if (minSdk < 21 && tooMany) {
                // M560：Android 5.0 以下没有原生 multidex，D8 需要 --multi-dex + main-dex-list（legacy multidex），
                //  运行时靠 Application.attachBaseContext 里的 MultiDex.install 把 classes2+.dex 加载进来。
                if (mdAppFqn == null) {
                    throw new IOException("项目字段数超过单 dex 上限（65536），需要 multidex，但清单里没有可注入的 Application 类"
                            + "（android:name 指向的类不在项目源码里）。请在项目里放一个 Application 并在清单 android:name 声明后重试。");
                }
                log.append("字段超单 dex 上限 → 改用 legacy multidex（MultiDex.install 已注入 ").append(mdAppFqn).append("）\n");
                // 清掉可能残留的半个 dex 输出，避免混入上次产物
                File[] stale = dexDir.listFiles();
                if (stale != null) for (File sf : stale) { if (sf.getName().matches("classes\\d*\\.dex")) sf.delete(); }
                // M562：legacy multidex 必须**全程 min-api 16**。
                //  教训（2.61 实包验证）：D8 在 --min-api 21 时做 API modeling，会把
                //  `if (SDK_INT >= 21) ctx.getDrawable(id)` 这类守卫**直接折叠掉**，
                //  第一阶出来的 dex 拿到 4.x 上就 NoSuchMethodError（ContextCompat 崩）。
                //  main-dex-list 又只接「DEX 输入」（8.x 已弃用 class 输入），所以改成：
                //  ①按输入单元分块、每块 min-api 16 单独 dex（某块仍超 64K 字段就二分重试）
                //  ②把这些 dex 当输入 + main-dex-list，再 min-api 16 重切成 legacy multidex 布局
                File chunkRoot = new File(root, "intermediates/dex_chunks");
                deleteRec(chunkRoot);
                chunkRoot.mkdirs();
                java.util.LinkedList<java.util.List<String>> queue = new java.util.LinkedList<>();
                queue.add(new java.util.ArrayList<>(progInputs));
                java.util.List<String> chunkDexList = new java.util.ArrayList<>();
                int chunkSeq = 0;
                boolean chunkOk = true;
                while (!queue.isEmpty()) {
                    java.util.List<String> units = queue.poll();
                    File outC = new File(chunkRoot, "c" + (chunkSeq++));
                    outC.mkdirs();
                    java.util.List<String> a = new java.util.ArrayList<>(d8Base);
                    for (int i = 0; i < a.size(); i++) {
                        if ("--output".equals(a.get(i)) && i + 1 < a.size()) { a.set(i + 1, outC.getAbsolutePath()); }
                    }
                    a.addAll(units);
                    java.util.List<String> lg = new java.util.ArrayList<>();
                    boolean okC = Boolean.valueOf((Boolean) d8Method.invoke(null, a.toArray(new String[0]), lg));
                    if (okC) {
                        File[] outs = outC.listFiles();
                        if (outs != null) {
                            java.util.Arrays.sort(outs, (x, y) -> x.getName().compareTo(y.getName()));
                            for (File f : outs) if (f.getName().endsWith(".dex")) chunkDexList.add(f.getAbsolutePath());
                        }
                        continue;
                    }
                    String chunkReason = String.join("\n", lg);
                    boolean chunkTooMany = chunkReason.contains("Cannot fit") || chunkReason.contains("65536") || chunkReason.contains("fields:");
                    if (chunkTooMany && units.size() > 1) {
                        // 按文件体积大致对半分，继续尝试
                        long totalBytes = 0;
                        for (String u : units) totalBytes += new File(u).length();
                        long acc = 0;
                        int cut = 1;
                        for (int i = 0; i < units.size() - 1; i++) {
                            acc += new File(units.get(i)).length();
                            if (acc * 2 >= totalBytes) { cut = i + 1; break; }
                            cut = i + 2;
                        }
                        if (cut < 1) cut = 1;
                        if (cut >= units.size()) cut = units.size() - 1;
                        queue.add(new java.util.ArrayList<>(units.subList(0, cut)));
                        queue.add(new java.util.ArrayList<>(units.subList(cut, units.size())));
                        continue;
                    }
                    logRaw(log, chunkReason, 40);
                    chunkOk = false;
                    break;
                }
                if (!chunkOk) {
                    throw new IOException("legacy multidex 分块 dex（min-api " + minSdk + "）失败，见上面 D8 日志");
                }
                log.append("分块 dex：").append(chunkDexList.size()).append(" 个（全程 min-api ")
                        .append(minSdk).append("，不做 API modeling）\n");
                File mainList = new File(root, "intermediates/main-dex-list.txt");
                int listed = writeMainDexList(mainList, mdAppFqn, androidxJars, classFiles, root);
                log.append("main-dex-list：").append(listed).append(" 个类（Application + MultiDex 运行时）\n");
                java.util.List<String> d8Args2 = new java.util.ArrayList<>(d8Base);
                d8Args2.add("--main-dex-list"); d8Args2.add(mainList.getAbsolutePath());
                d8Args2.addAll(chunkDexList);
                java.util.List<String> d8Log2 = new java.util.ArrayList<>();
                d8Ok = Boolean.valueOf((Boolean) d8Method.invoke(null, d8Args2.toArray(new String[0]), d8Log2));
                if (!d8Ok) logRaw(log, String.join("\n", d8Log2), 40);
                else if (!d8Log2.isEmpty()) logRaw(log, String.join("\n", d8Log2), 20);
            }
        } else if (!d8Log.isEmpty()) {
            logRaw(log, String.join("\n", d8Log), 20);
        }
        if (!d8Ok) throw new IOException("dex 转换失败（见上面 D8 日志）—— 已中止打包");
        File[] dexFiles = dexDir.listFiles();
        if (dexFiles == null) dexFiles = new File[0];
        java.util.Arrays.sort(dexFiles, (a, b) -> a.getName().compareTo(b.getName()));
        // M561：minSdk<21 时所有 dex 必须是 035（Dalvik 不认 037/038/039）。壳 dex 已由 build.mjs 改用
        //   --min-api 16 生成；这里再拓一道，出 037 宁可报错也不要发包（那种包在 4.x 上会说「安装包损坏」）
        if (minSdk < 21) {
            for (File df : dexFiles) {
                if (!df.getName().matches("classes\\d*\\.dex")) continue;
                byte[] head = new byte[8];
                try (java.io.FileInputStream fis = new java.io.FileInputStream(df)) {
                    if (fis.read(head) != 8) continue;
                }
                int ver = ((head[4] - '0') * 100) + ((head[5] - '0') * 10) + (head[6] - '0');
                if (head[0] == 'd' && ver > 35) {
                    throw new IOException("dex 版本 " + new String(head, 4, 3) + "（" + df.getName()
                            + "）与 minSdk=" + minSdk + " 不兼容（Dalvik 只认 035）—— 已中止打包");
                }
            }
        }
        // 护栏（同 M211）：≤ 12MB/个、总 ≤ 40MB、dex 魔数
        long total = 0;
        int n = 0;
        for (File df : dexFiles) {
            if (!df.getName().matches("classes\\d*\\.dex")) continue;
            byte[] data = readFile(df);
            if (data == null || data.length < 8 || data.length > 12 * 1024 * 1024) continue;
            if (data[0] != 'd' || data[1] != 'e' || data[2] != 'x') continue;
            if (total + data.length > 40L * 1024 * 1024) break;
            extraDex.add(data);
            total += data.length;
            n++;
        }
        log.append("设备端编译成功，注入 ").append(n).append(" 个 dex（").append(total / 1024).append(" KB）\n");
        if (n > 0) writeDexCache(cacheFile, dexFiles);
        // M254：java:<classes>:<dex>，UI 才能说「编译了 N 个类、注入 M 个 dex」
        return "java:" + classFiles.size() + ":" + n;
    }

    // ===== M561：带壳打包时把壳 dex / multidex 引导 dex 并进主 dex（API<21 必需） =====
    /** 把多份 dex 合并成一个（D8 dex 输入合并）。失败直接抛，避免产出「装得上但一开就崩」的包。 */
    private byte[] mergeDexes(File root, java.util.List<byte[]> parts, StringBuilder log) throws IOException {
        File compDir = ensureCompiler();
        File dir = new File(root, "intermediates/shell_merge");
        deleteRec(dir);
        File inD = new File(dir, "in"); inD.mkdirs();
        File outD = new File(dir, "out"); outD.mkdirs();
        java.util.List<String> inputs = new java.util.ArrayList<>();
        for (int i = 0; i < parts.size(); i++) {
            File f = new File(inD, "part" + i + ".dex");
            writeBytes(f, parts.get(i));
            inputs.add(f.getAbsolutePath());
        }
        try {
            // M561：壳/引导 dex 若是新版（037+）与 minSdk<16 不兼容，D8 会拒收；提前给可读的错
            if (minSdk < 21) {
                for (int i = 0; i < parts.size(); i++) {
                    byte[] p = parts.get(i);
                    if (p.length >= 7 && p[0] == 'd' && p[4] > '0' + 3) {
                        throw new IOException("内置 dex 版本 " + new String(p, 4, 3)
                                + " 与 minSdk=" + minSdk + " 不兼容（Dalvik 只认 035）—— 请更新 axv 到含 M561 的版本");
                    }
                }
            }
            java.lang.ClassLoader cl = compilerLoader(compDir);
            Class<?> d8 = cl.loadClass("com.jiji.axv.compiler.D8Bridge");
            java.lang.reflect.Method m = d8.getMethod("dex", String[].class, java.util.List.class);
            java.util.List<String> lg = new java.util.ArrayList<>();
            java.util.List<String> args = new java.util.ArrayList<>();
            args.add("--release");
            args.add("--min-api"); args.add(String.valueOf(minSdk));
            args.add("--lib"); args.add(new File(compDir, "android.jar").getAbsolutePath());
            args.add("--output"); args.add(outD.getAbsolutePath());
            args.addAll(inputs);
            boolean ok = Boolean.valueOf((Boolean) m.invoke(null, args.toArray(new String[0]), lg));
            if (!ok) {
                logRaw(log, String.join("\n", lg), 30);
                throw new IOException("壳/引导 dex 与主 dex 合并失败（见上方 D8 日志）");
            }
            File[] outs = outD.listFiles();
            File pick = null;
            if (outs != null) {
                for (File f : outs) if (f.getName().equals("classes.dex")) pick = f;
                if (pick == null && outs.length == 1 && outs[0].getName().endsWith(".dex")) pick = outs[0];
            }
            byte[] merged = pick == null ? null : readFile(pick);
            if (merged == null || merged.length < 8) throw new IOException("合并后没有产出 dex");
            return merged;
        } catch (IOException e) {
            throw e;
        } catch (Throwable t) {
            throw new IOException("dex 合并异常：" + t.getMessage(), t);
        }
    }

    // ===== 编译器管理 =====
    // M242：以下 ensureCompiler / compilerLoader / ResClassLoader / signWithApksig 都是
    // MainActivity 里的原实现逐字移植。之前那版是我按签名猜的简写，dex 根本没加载进去，
    // 真机上签名直接 NPE（Class 为 null）。别再手写，缺什么就从 MainActivity 抄。

    private File ensureCompiler() throws IOException {
        File dir = new File(ctx.getCacheDir(), "compiler");
        if (!dir.isDirectory() && !dir.mkdirs()) throw new IOException("建不了 compiler 目录");
        // M229：每次强制清空重解，甩掉历史残留（只读旧文件 / 半截下载 / 旧版 cache）
        try { deleteTree(dir); } catch (Throwable ignored) {}
        if (!dir.mkdirs()) throw new IOException("重建 compiler 目录失败");
        File jar = new File(dir, "android.jar");
        byte[] jarBytes = readAssetGz("compiler/android.jar.gz");
        if (jarBytes == null) throw new IOException("APK 内缺 compiler/android.jar.gz（先在设置里下载/内置编译器资源）");
        writeBytes(jar, jarBytes);
        if (jar.canWrite()) {
            jar.setReadOnly();
            try { Runtime.getRuntime().exec(new String[]{"chmod","444",jar.getAbsolutePath()}).waitFor(); } catch (Throwable ignored) {}
        }
        int i = 1;
        String toolBreakReason = null;
        while (true) {
            File binFile = new File(dir, "tool" + i + ".bin");
            byte[] b = readAssetGz("compiler/tool" + i + ".bin.gz");
            if (b == null) {
                toolBreakReason = (i == 1) ? "读不到 compiler/tool1.bin.gz" : ("compiler/tool" + i + ".bin.gz 读到一半中断");
                break;
            }
            writeBytes(binFile, b);
            if (binFile.canWrite()) {
                binFile.setReadOnly();
                try { Runtime.getRuntime().exec(new String[]{"chmod","444",binFile.getAbsolutePath()}).waitFor(); } catch (Throwable ignored) {}
            }
            i++;
        }
        validateCompiler(dir, toolBreakReason, i - 1);
        // M219：ECJ 诊断消息包（.properties 在 dex 里被丢光了）解到 dir/res/…
        try {
            File resDir = new File(dir, "res");
            byte[] msgs = readAssetGz("compiler/msgs.bin.gz");
            if (resDir.isDirectory()) { File[] old = resDir.listFiles(); if (old != null) for (File x : old) deleteTree(x); }
            resDir.mkdirs();
            unzipToDir(msgs, resDir);
        } catch (Throwable ignored) {
            // 资源缺失/解包失败：不阻断编译
        }
        return dir;
    }

    /** 建编译器 classloader（多 dex 内存加载），父链挂 ResClassLoader 供 ECJ 找消息包 */
    private java.lang.ClassLoader compilerLoader(File compDir) throws IOException {
        java.util.List<byte[]> els = new java.util.ArrayList<>();
        int i = 1;
        while (true) {
            File b = new File(compDir, "tool" + i + ".bin");
            if (!b.isFile()) break;
            byte[] data = readFile(b);
            if (data == null || data.length == 0) break;
            els.add(data);
            i++;
        }
        if (els.isEmpty()) throw new IOException("没找到编译器 dex（tool*.bin）");
        java.nio.ByteBuffer[] bb = new java.nio.ByteBuffer[els.size()];
        for (int k = 0; k < els.size(); k++) bb[k] = java.nio.ByteBuffer.wrap(els.get(k));
        File resDir = new File(compDir, "res");
        java.io.File missLog = new java.io.File(ctx.getCacheDir(), "ecj-res-miss.log");
        // M248：res 缺了/读不到时写这份日志，设备端能回读定位（不再盲猜）
        try { if (missLog.exists()) missLog.delete(); } catch (Throwable ignored) {}
        java.lang.ClassLoader resLoader = new ResClassLoader(resDir, ctx.getClassLoader(), missLog);
        java.lang.ClassLoader cl = new dalvik.system.InMemoryDexClassLoader(bb, null, resLoader);
        // 顺带把 TCCL 指到它，避免 ECJ 内部用线程 classloader 找资源时绕过父链
        Thread.currentThread().setContextClassLoader(cl);
        return cl;
    }

    /** 只服务 res 目录的资源 ClassLoader（ECJ 的 Parser 表 / 消息包都靠它）。
     *  M248：ECJ 请求资源名可能是「全限定路径」（org/eclipse/.../parser1.rsc）也可能是
     *  「裸文件名」（parser1.rsc，当 ECJ 用 classloader.getResourceAsStream 而非 class.getResource）。
     *  之前只做 exact(root/name) 匹配，裸文件名就 null → Parser 静态初始化 NPE（inStream null）。
     *  现在建索引：按 (全路径 / 后缀 / basename) 多级匹配，并记 miss 日志供定位。 */
    private static final class ResClassLoader extends java.lang.ClassLoader {
        private final File root;
        private volatile java.util.Map<String, File> index; // key: 全相对路径 & basename → 文件
        private final File missLog;
        ResClassLoader(File root, java.lang.ClassLoader parent, File logFile) { super(parent); this.root = root; this.missLog = logFile; }

        private void buildIndex() {
            java.util.HashMap<String, File> m = new java.util.HashMap<>();
            walk(root, "", m);
            this.index = m;
        }
        private void walk(File dir, String rel, java.util.Map<String, File> m) {
            File[] fs = dir.listFiles();
            if (fs == null) return;
            for (File f : fs) {
                String r = rel.isEmpty() ? f.getName() : (rel + "/" + f.getName());
                if (f.isDirectory()) walk(f, r, m);
                else {
                    m.put(r, f);                                   // 全路径（正斜杠）
                    m.putIfAbsent(f.getName(), f);                  // basename
                    int slash = r.lastIndexOf('/');
                    if (slash > 0) m.putIfAbsent(r.substring(slash + 1), f); // 包尾相对
                }
            }
        }
        private File resolve(String name) {
            if (name == null || name.isEmpty()) return null;
            // 去前导 /，统一正斜杠
            String n = name.startsWith("/") ? name.substring(1) : name;
            if (index == null) { buildIndex(); }
            File f = index.get(n);
            if (f == null) f = index.get(n.replace('/', java.io.File.separatorChar));
            if (f == null) f = index.get(n.substring(n.lastIndexOf('/') + 1)); // basename 兜底
            if (f == null) f = index.get(n.replace('/', java.io.File.separatorChar).substring(n.replace('/', java.io.File.separatorChar).lastIndexOf('/') + 1));
            if (f == null) logMiss(n);
            return f;
        }
        private void logMiss(String name) {
            try (java.io.FileWriter w = new java.io.FileWriter(missLog, true)) {
                w.write("res miss: " + name + "\n");
            } catch (Throwable ignored) { }
        }
        @Override public java.net.URL findResource(String name) {
            java.io.File f = resolve(name);
            return f != null ? safeUrl(f) : null;
        }
        @Override public java.io.InputStream getResourceAsStream(String name) {
            java.io.File f = resolve(name);
            if (f == null) return null;
            try { return new java.io.FileInputStream(f); } catch (Throwable t) { return null; }
        }
        @Override public java.net.URL getResource(String name) {
            java.net.URL u = findResource(name);
            if (u != null) return u;
            return super.getResource(name);
        }
        private static java.net.URL safeUrl(java.io.File f) {
            try { return f.toURI().toURL(); } catch (Throwable t) { return null; }
        }
    }

    // ===== 签名 =====

    /** apksig 签名（assets/apksig/signer.bin.gz → DexClassLoader → SigningBridge.sign 静态方法） */
    public String signWithApksig(File inApk, File outApk, String ksPath, String storePass, String alias, String keyPass) {
        try {
            File dir = new File(ctx.getCacheDir(), "apksig");
            if (!dir.isDirectory() && !dir.mkdirs()) throw new IOException("建不了缓存目录: " + dir);
            File dex = new File(dir, "signer.dex");
            // assets 里存的是 .bin（厂商安装扫描对 APK 内的 dex 文件敏感），运行时落到 cache 再当 dex 用
            byte[] want = readAssetGz("apksig/signer.bin.gz");
            if (want == null) throw new IOException("缺 assets/apksig/signer.bin.gz");
            if (!dex.isFile() || dex.length() != want.length) writeBytes(dex, want);
            // Android 14（API 34）起禁止动态加载可写 dex：写完立刻改只读（旧的可写文件也补一刀）
            if (dex.canWrite()) {
                if (!dex.setReadOnly()) {
                    try {
                        Runtime.getRuntime().exec(new String[] { "chmod", "444", dex.getAbsolutePath() }).waitFor();
                    } catch (Throwable ignored) {}
                }
            }
            if (dex.canWrite()) throw new IOException("dex 文件无法设为只读（Android 14+ 要求）: " + dex.getAbsolutePath());
            File oat = new File(dir, "oat");
            if (!oat.isDirectory()) oat.mkdirs();
            dalvik.system.DexClassLoader cl = new dalvik.system.DexClassLoader(
                    dex.getAbsolutePath(), oat.getAbsolutePath(), null, ctx.getClassLoader());
            Class<?> c = Class.forName("com.jiji.axv.sign.SigningBridge", true, cl);
            java.lang.reflect.Method m = c.getMethod("sign", String.class, String.class, String.class,
                    String.class, String.class, String.class, int.class);
            Object r = m.invoke(null, inApk.getAbsolutePath(), outApk.getAbsolutePath(), ksPath,
                    storePass, alias, keyPass, Integer.valueOf(minSdk));
            return String.valueOf(r);
        } catch (Throwable t) {
            Throwable cause = t.getCause() == null ? t : t.getCause();
            String msg = cause.getMessage();
            return "err:" + (msg == null ? cause.getClass().getSimpleName() : msg);
        }
    }
    // ===== 工具方法 =====

    /** 把设备端 ResClassLoader 的资源 miss 日志追加进构建日志（定位 ECJ 资源加载问题） */
    /** M263：构建日志分节标题 */
    private static void logStage(StringBuilder log, String title) {
        log.append("\n== ").append(title).append(" ==\n");
    }

    /** M263：格式化一行输出（截断超长行） */
    private static String fmtLine(String s) {
        if (s == null) return "";
        s = s.trim();
        if (s.length() > 180) s = s.substring(0, 177) + "...";
        return "  " + s;
    }

    /** M263：把外部工具输出按行格式化进 log（跳过空行/分隔行，截断到 capLines 行） */
    private static void logRaw(StringBuilder log, String raw, int capLines) {
        if (raw == null || raw.isEmpty()) return;
        String[] lines = raw.split("\n");
        int shown = 0;
        int total = 0;
        for (String line : lines) {
            String t = line.trim();
            if (t.isEmpty() || t.matches("^-{3,}$")) continue;
            total++;
            log.append(fmtLine(line)).append('\n');
            if (++shown >= capLines) break;
        }
        if (total > shown) {
            log.append("  …（已截断：只显示前 ").append(shown).append(" 行，共 ").append(total).append(" 行）\n");
        }
    }

    /** M266：把 ECJ 的批量编译输出压成「按文件归类的错误清单」。
     *  ECJ 原始一行一条（错误 + 源码行 + 箭头 + 消息），89 个文件能刷 5000 行，
     *  直接截断会把后面的错误吞掉。这里解析成结构化条目，同类消息去重，并给出缺依赖提示。 */
    private static String fmtEcjLog(java.util.List<String> raw, int maxEntries, boolean hasAndroidxBuiltIn, String appPkg) {
        if (raw == null || raw.isEmpty()) return "";
        java.util.List<String> lines = new java.util.ArrayList<>();
        for (String s : raw) {
            if (s == null) continue;
            for (String p : s.split("\n")) lines.add(p);
        }
        java.util.regex.Pattern head = java.util.regex.Pattern.compile(
                "^\\s*[0-9]+\\.\\s+(ERROR|WARNING)\\s+in\\s+(.+?)\\s+\\(at line ([0-9]+)\\)\\s*$");
        java.util.LinkedHashMap<String, java.util.LinkedHashMap<String, Integer>> byFile = new java.util.LinkedHashMap<>();
        java.util.LinkedHashSet<String> missingPkgsRaw = new java.util.LinkedHashSet<>();
        java.util.List<String> missingPkgs = new java.util.ArrayList<>();
        // M277：两类额外归集——缺资源（改 res/ 能修） vs 缺类（要补 jar）
        java.util.LinkedHashMap<String, Integer> missingRes = new java.util.LinkedHashMap<>();
        java.util.LinkedHashMap<String, Integer> missingTypes = new java.util.LinkedHashMap<>();
        // M552：间接引用缺失（aar 版本对不上）单独归集，给版本不匹配的明确提示
        java.util.LinkedHashSet<String> indirectRefs = new java.util.LinkedHashSet<>();
        java.util.List<String> orphans = new java.util.ArrayList<>();
        int errors = 0, warnings = 0;
        String curFile = null;
        int curLine = 0; // M445：当前诊断行号
        boolean curIsError = true;
        boolean msgTaken = false;
        for (String l : lines) {
            java.util.regex.Matcher m = head.matcher(l);
            if (m.find()) {
                curIsError = "ERROR".equals(m.group(1));
                if (curIsError) errors++; else warnings++;
                String full = m.group(2).replace('\\', '/');
                curFile = full.substring(full.lastIndexOf('/') + 1);
                curLine = Integer.parseInt(m.group(3)); // M445：记录当前诊断的行号，输出时带上便于精准定位
                java.util.LinkedHashMap<String, Integer> bucket = byFile.get(curFile);
                if (bucket == null) { bucket = new java.util.LinkedHashMap<>(); byFile.put(curFile, bucket); }
                msgTaken = false;
                continue;
            }
            if (curFile == null) {
                // M469：还没遇到任何「N. ERROR in ...」诊断头就出现的行 = 编译器自身输出（异常/内存/参数），
                // 以前这里直接 continue 丢掉 → 失败时只显示「0 个错误」，用户根本看不到真因
                String o = l.trim();
                if (o.length() > 0 && !o.startsWith("^") && !o.matches("^-{3,}$")) orphans.add(o);
                continue;
            }
            if (msgTaken) continue;
            String t = l.trim();
            if (t.isEmpty() || t.startsWith("^") || t.matches("^-{3,}$")) continue;
            if (l.startsWith("\t") || l.startsWith("    ")) continue; // 源码片段行
            // 到了消息行
            msgTaken = true;
            String msg = t;
            java.util.regex.Matcher imp = java.util.regex.Pattern
                    .compile("^The import ([A-Za-z0-9_.]+) cannot be resolved")
                    .matcher(msg);
            if (imp.find()) {
                String fq = imp.group(1);
                int dot = fq.lastIndexOf('.');
                String pkg = dot > 0 ? fq.substring(0, dot) : fq;
                String[] seg = pkg.split("\\.");
                String root = seg.length >= 2 ? seg[0] + "." + seg[1] : pkg;
                if (!root.startsWith("java.") && !root.startsWith("javax.") && !root.startsWith("android.")) {
                    missingPkgsRaw.add(root);
                }
            }
            // M277：`Xxx cannot be resolved or is not a field` → 缺资源（R.xxx 引用不到）
            java.util.regex.Matcher resm = java.util.regex.Pattern
                    .compile("^([A-Za-z_][A-Za-z0-9_]*)\\s+cannot be resolved or is not a field")
                    .matcher(msg);
            if (resm.find()) {
                String name = resm.group(1);
                Integer old = missingRes.get(name);
                missingRes.put(name, old == null ? 1 : old + 1);
            }
            // M277：`Xxx cannot be resolved to a type` → 缺类（多半是没引入的库）
            java.util.regex.Matcher tym = java.util.regex.Pattern
                    .compile("^([A-Za-z_][A-Za-z0-9_]*)\\s+cannot be resolved to a type")
                    .matcher(msg);
            if (tym.find()) {
                String name = tym.group(1);
                Integer old = missingTypes.get(name);
                missingTypes.put(name, old == null ? 1 : old + 1);
            }
            // M552：`The type X cannot be resolved. It is indirectly referenced from required type Y`
            //   = 某个 aar 的类层级引用了 classpath 里缺版本的类。典型：项目带 recyclerview 1.1.0，
            //   而内置 androidx 插件包只有 core 1.0.0（NestedScrollingChild3 是 core 1.1.0 才加的）→
            //   RecyclerView 层级断裂，连带所有 Adapter 子类报 notifyDataSetChanged 未定义等假错。
            java.util.regex.Matcher indm = java.util.regex.Pattern
                    .compile("^The type ([A-Za-z0-9_.$]+) cannot be resolved\\. It is indirectly referenced from required type ([A-Za-z0-9_.$]+)")
                    .matcher(msg);
            if (indm.find()) {
                indirectRefs.add(indm.group(1) + "  ←  " + indm.group(2));
            }
            // M277：`The type java.lang.invoke.X cannot be resolved` 类是编译器自身问题，别算到用户头上
            if (msg.startsWith("The type java.") || msg.startsWith("The type javax.")) {
                curFile = null;
                continue;
            }
            java.util.LinkedHashMap<String, Integer> bucket = byFile.get(curFile);
            if (bucket != null) {
                // M445：同文件同行同消息合并；不同行分开（带上行号便于定位）
                String key = curLine > 0 ? ("L" + curLine + "  " + msg) : msg;
                Integer old = bucket.get(key);
                bucket.put(key, old == null ? 1 : old + 1);
            }
        }
        StringBuilder sb = new StringBuilder();
        sb.append("ECJ 结果：").append(errors).append(" 个错误");
        if (warnings > 0) sb.append("、").append(warnings).append(" 个警告");
        sb.append("，涉及 ").append(byFile.size()).append(" 个文件（同类消息已合并）\n");
        int shown = 0;
        outer:
        for (java.util.Map.Entry<String, java.util.LinkedHashMap<String, Integer>> fe : byFile.entrySet()) {
            sb.append("● ").append(fe.getKey()).append('\n');
            int perFile = 0;
            for (java.util.Map.Entry<String, Integer> me : fe.getValue().entrySet()) {
                if (shown >= maxEntries) {
                    sb.append("  …（还有更多文件/错误未展示）\n");
                    break outer;
                }
                sb.append("    ").append(me.getKey());
                if (me.getValue() > 1) sb.append("（×").append(me.getValue()).append("）");
                sb.append('\n');
                shown++;
                if (++perFile >= 4) {
                    int rest = fe.getValue().size() - perFile;
                    if (rest > 0) sb.append("    …（本文件还有 ").append(rest).append(" 条）\n");
                    break;
                }
            }
        }
        // M469：无法归类的原始输出原样展示（否则 ECJ 非诊断失败时用户只看到「0 个错误」无从排查）
        if (!orphans.isEmpty()) {
            sb.append("ECJ 原始输出（未能归类为诊断，常见于编译器内部异常/内存不足/参数错误）：\n");
            int oc = 0;
            for (String o : orphans) {
                if (oc >= maxEntries) { sb.append("  …（已截断，共 ").append(orphans.size()).append(" 行）\n"); break; }
                sb.append("  ").append(o).append('\n');
                oc++;
            }
        }
        // M271：过滤掉「项目自己的包」——appPkg 的前缀/自身不该当缺依赖列出来
        if (!missingPkgsRaw.isEmpty()) {
            missingPkgs.addAll(missingPkgsRaw);
            if (appPkg != null && !appPkg.isEmpty()) {
                java.util.List<String> keep = new java.util.ArrayList<>();
                for (String p : missingPkgs) {
                    if (p.equals(appPkg)) continue;
                    if (appPkg.startsWith(p + ".")) continue;   // p 是 appPkg 的父前缀
                    if (p.startsWith(appPkg + ".")) continue;   // p 在 appPkg 下面
                    String[] seg = p.split("\\.");
                    if (seg.length < 2 && !p.startsWith("androidx.")) continue;
                    keep.add(p);
                }
                missingPkgs = keep;
            }
        }
        if (!missingPkgs.isEmpty()) {
            sb.append("缺依赖提示：以下第三方包不在编译 classpath —— ");
            int i = 0;
            for (String p : missingPkgs) {
                if (i++ > 0) sb.append("、");
                sb.append(p);
                if (i >= 8) break;
            }
            sb.append("\n");
            // M270：给用户明确的「下载什么、放哪里」引导
            sb.append("  需手动下载放进项目 libs/ 目录的包：\n");
            int j = 0;
            for (String p : missingPkgs) {
                if (j++ >= 6) { sb.append("    …（还有 ").append(missingPkgs.size() - 6).append(" 个未列）\n"); break; }
                sb.append("    - ").append(p).append("  →  ");
                if (p.startsWith("androidx.")) {
                    String art = p.substring("androidx.".length()).split("\\.")[0];
                    sb.append("androidx:").append(art).append("（Google Maven 下载 .aar/.jar）\n");
                } else {
                    sb.append("搜「").append(p).append("」的官方 jar，放到 libs/\n");
                }
            }
            sb.append("  放进 libs/ 后重新打包会自动加进 classpath（无需改代码）\n");
            if (hasAndroidxBuiltIn) {
                sb.append("  （内置 androidx 插件包已覆盖常用 1.0.0 基础库；上面列出的是插件包没含的库/版本）\n");
            }
        }
        // M277：缺类（cannot be resolved to a type）——不是资源问题，多半要补 jar
        if (!missingTypes.isEmpty()) {
            sb.append("缺类提示（这些类当前任何 jar 里都没有，多半是没引入的第三方库）：\n");
            int k = 0;
            for (java.util.Map.Entry<String, Integer> e : missingTypes.entrySet()) {
                if (k++ >= 8) { sb.append("    …（还有 ").append(missingTypes.size() - 8).append(" 个）\n"); break; }
                sb.append("    - ").append(e.getKey());
                if (e.getValue() > 1) sb.append("（×").append(e.getValue()).append("）");
                sb.append("\n");
            }
            sb.append("  提示：这些库本身可能还依赖其它库（传递依赖）——补上后若又报新的缺类，按同样方式继续把那个库放进 libs/ 即可。\n");
        }
        // M552：间接引用缺失 → 版本不匹配提示（比「缺类」更具体，用户拍的 aar 版本比内置包新）
        if (!indirectRefs.isEmpty()) {
            sb.append("依赖版本不匹配提示（某库的类层级引用了 classpath 缺失的类，多为 aar 版本对不上）：\n");
            int kr = 0;
            for (String s : indirectRefs) {
                if (kr++ >= 6) { sb.append("    …（还有 ").append(indirectRefs.size() - 6).append(" 个）\n"); break; }
                sb.append("    - ").append(s).append('\n');
            }
            sb.append("  常见原因：项目/shared 里的库比内置 androidx 插件包新（如 recyclerview 1.1.0 需要 core ≥1.1.0）。\n");
            sb.append("  处理：把同系列新版 .aar 放进 shared/ 或 libs/（基名相同会覆盖内置版），重新打包即可。\n");
        }
        // M277：缺资源（drawable/string/layout 等 R.xxx 引用不到）——要补 res/ 文件
        if (!missingRes.isEmpty()) {
            sb.append("缺资源提示（R.drawable/R.string/R.layout … 在项目 res/ 里找不到）：\n");
            int k = 0;
            for (java.util.Map.Entry<String, Integer> e : missingRes.entrySet()) {
                if (k++ >= 10) { sb.append("    …（还有 ").append(missingRes.size() - 10).append(" 个）\n"); break; }
                sb.append("    - ").append(e.getKey());
                if (e.getValue() > 1) sb.append("（×").append(e.getValue()).append("）");
                sb.append("\n");
            }
            sb.append("  这些是原工程的图标/布局/字符串没被反编译出来的，需要把对应文件补进 res/ 下的\n");
            sb.append("  drawable*/layout/values/raw 等目录（或改代码不用它们）。\n");
        }
        return sb.toString();
    }

    /** M263：项目 manifest 缺 package 属性时，在 <manifest> 开标签里补上（aapt2 正规清单必需） */
    private static String ensureManifestPkg(String text, String pkg, StringBuilder log) {
        if (text == null || pkg == null || pkg.isEmpty()) return text;
        java.util.regex.Matcher m = java.util.regex.Pattern
                .compile("<manifest\\b[^>]*>", java.util.regex.Pattern.CASE_INSENSITIVE)
                .matcher(text);
        if (!m.find()) return text;
        String openTag = m.group();
        if (java.util.regex.Pattern.compile("package\\s*=", java.util.regex.Pattern.CASE_INSENSITIVE)
                .matcher(openTag)
                .find()) {
            return text;
        }
        String newOpenTag = openTag.substring(0, openTag.length() - 1) + " package=\"" + pkg + "\">";
        String replaced = text.substring(0, m.start()) + newOpenTag + text.substring(m.end());
        log.append("项目清单缺 package，已补 package=\"").append(pkg).append("\"\n");
        return replaced;
    }

    /** M506：内置 androidx 插件包里是「真 aar」（带 res/values，aapt2 才能出 styleable/attr 真 ID）。
     *  但 ensureAndroidx 只把它们的 classes.jar 拼进 ECJ/D8 classpath，res 从不进 mergeAarResTree →
     *  库代码引用自身 R$styleable（如 androidx.recyclerview.R$styleable.RecyclerView）时生成不出字段 → 运行 NoSuchFieldError 崩。
     *  这里把「项目/共享库没提供同名制品」的内置 aar 补进 libs（path 指向 intermediates/androidx/ 磁盘文件，base64 留空），
     *  让 res 参与 aapt2 合并；类仍由 androidxJars 提供，M495 基名去重避免 duplicate type。
     *  返回补进去的个数（0 = 没补）。 */
    private int injectBundledAndroidxAars(File root, JSONArray libs, StringBuilder log) {
        try {
            File axDir = new File(root, "intermediates/androidx");
            File[] fs = axDir.listFiles();
            if (fs == null) return 0;
            // 已提供的制品基名（项目/共享库里的 aar/jar）
            java.util.Set<String> provided = new java.util.HashSet<>();
            if (libs != null) {
                for (int i = 0; i < libs.length(); i++) {
                    JSONObject lj = libs.optJSONObject(i);
                    if (lj == null) continue;
                    String b = artifactBase(lj.optString("path", ""));
                    if (b != null) provided.add(b);
                }
            }
            int injected = 0;
            for (File f : fs) {
                if (!f.getName().endsWith(".aar")) continue;
                String art = artifactBase(f.getName()); // e.g. recyclerview
                if (art == null) continue;
                if (provided.contains(art)) continue; // 项目/共享库已提供同名 → 用他们的（res 更权威）
                // 确认 aar 里确实有 res（否则合进去没用）
                boolean hasRes = false;
                try (java.util.zip.ZipFile zf = new java.util.zip.ZipFile(f)) {
                    hasRes = zf.getEntry("res/") != null || zf.stream().anyMatch(e -> e.getName().startsWith("res/values"));
                } catch (Throwable ignored) { hasRes = false; }
                if (!hasRes) continue;
                if (libs == null) libs = new JSONArray();
                JSONObject e = new JSONObject();
                e.put("path", "intermediates/androidx/" + f.getName());
                e.put("base64", ""); // 磁盘 aar，mergeAarResTree 见 base64 空就从 root 相对路径读
                e.put("axvBundled", true); // 标记：内置 aar（非用户项目库）
                libs.put(e);
                provided.add(art);
                injected++;
                log.append("  [M506] 内置 androidx 资源并入：").append(f.getName()).append('\n');
            }
            if (injected > 0) log.append("内置 androidx 资源并入 ").append(injected).append(" 个 aar（res 参与 aapt2 合并）\n");
            return injected;
        } catch (Throwable t) {
            log.append("[M506] 内置 androidx 资源并入失败：").append(t.getMessage()).append('\n');
            return 0;
        }
    }

    /** M267：把 assets/androidx/ 下的 jar/aar 落到 root/androidx/，aar 取 classes.jar，
     *  返回可用于 classpath 的 jar 列表。已存在则跳过（幂等）。 */
    private List<String> ensureAndroidx(File root, StringBuilder log) {
        List<String> out = new ArrayList<>();
        try {
            android.content.res.AssetManager am = ctx.getAssets();
            String[] entries;
            try {
                entries = am.list("androidx");
            } catch (Throwable e) {
                log.append("androidx 插件包不存在（APK 未内置），跳过\n");
                return out;
            }
            if (entries == null || entries.length == 0) {
                log.append("androidx 插件包为空，跳过\n");
                return out;
            }
            File outDir = new File(root, "intermediates/androidx");
            outDir.mkdirs();
            int added = 0;
            for (String name : entries) {
                try {
                    if (name.endsWith(".jar")) {
                        File dst = new File(outDir, name);
                        if (!dst.isFile() || dst.length() == 0) {
                            try (InputStream is = am.open("androidx/" + name);
                                 FileOutputStream fos = new FileOutputStream(dst)) {
                                copyStream(is, fos);
                            }
                        }
                        out.add(dst.getAbsolutePath());
                        added++;
                    } else if (name.endsWith(".aar")) {
                        File aarDst = new File(outDir, name);
                        if (!aarDst.isFile() || aarDst.length() == 0) {
                            try (InputStream is = am.open("androidx/" + name);
                                 FileOutputStream fos = new FileOutputStream(aarDst)) {
                                copyStream(is, fos);
                            }
                        }
                        String base = name.substring(0, name.length() - 4);
                        File classes = new File(outDir, base + "-classes.jar");
                        File extracted = extractClassesJar(aarDst, classes);
                        if (extracted != null) {
                            out.add(extracted.getAbsolutePath());
                            added++;
                        } else {
                            log.append("  ! ").append(name).append(" 无 classes.jar，跳过\n");
                        }
                    }
                } catch (Throwable ignored) { }
            }
            log.append("androidx 插件包解压 ").append(added).append("/ ").append(entries.length).append(" 个到 ").append(outDir).append("\n");
        } catch (Throwable t) {
            log.append("androidx 插件包处理失败：").append(t.getMessage()).append("\n");
        }
        return out;
    }

    /** M266：从 aar（zip）里抽出 classes.jar；失败返回 null */
    /** M278/P1-1：把 libs 里 aar 的 res/** 合并进 aapt2 资源目录（drawable/values 等）。
     *  同名资源：项目自己的优先（先写 aar，后写项目——这里在写完项目 res 之后调，
     *  所以 aar 的 res 不覆盖已有同名文件，只补缺的）。 */
    /**
     * M416：把所有 aar 的 res/ 合并进同一个目录树（aarres_merged），
     *  解决 aapt2 link「conflicting value for configuration」（两个不同 aar 都声明同名 styleable 时
     *  各自独立 overlay 会撞结构冲突；合并成一棵树后 aapt2 compile 只看到一套 values，不再冲突）。
     *  合并规则：
     *   - values/values-XX/values-land 等 XML 文件：拼接 <resources> 标签体内的内容（不丢默认值）
     *   - 其它文件（drawable/layout/anim）：后面 aar 覆盖前面
     *   - M414 同名 artifact 多版本去重保留（只收最高版）
     *  返回单个合并目录（无 aar 时返回 null）。
     */
    private File mergeAarResTree(JSONArray libs, File root, StringBuilder log, File mergedDir) {
        if (libs == null || libs.length() == 0) return null;
        File merged = (mergedDir != null) ? mergedDir : new File(root, "aarres_merged");
        deleteRec(merged);
        merged.mkdirs();

        // M414：同名 artifact 多版本去重（material-1.12.0 + material-1.0.0 只留 1.12.0）
        java.util.List<String> aarIdx = new java.util.ArrayList<>();
        for (int i = 0; i < libs.length(); i++) {
            JSONObject lj = libs.optJSONObject(i);
            if (lj == null) continue;
            if (!lj.optString("path", "").endsWith(".aar")) continue;
            aarIdx.add(String.valueOf(i));
        }
        java.util.Map<String, Integer> bestByBase = new java.util.LinkedHashMap<>();
        for (String idx : aarIdx) {
            JSONObject lj = libs.optJSONObject(Integer.parseInt(idx));
            String artBase = artifactBase(lj.optString("path", ""));
            Integer prev = bestByBase.get(artBase);
            if (prev == null || compareVer(verOf(lj.optString("path", "")),
                    verOf(libs.optJSONObject(prev).optString("path", ""))) > 0) {
                bestByBase.put(artBase, Integer.parseInt(idx));
            }
        }
        java.util.List<String> dropIdx = new java.util.ArrayList<>();
        for (String idx : aarIdx) {
            JSONObject lj = libs.optJSONObject(Integer.parseInt(idx));
            String artBase = artifactBase(lj.optString("path", ""));
            if (!String.valueOf(bestByBase.get(artBase)).equals(idx)) dropIdx.add(idx);
        }
        if (!dropIdx.isEmpty()) {
            StringBuilder sb = new StringBuilder();
            sb.append("aar 多版本去重：跳过 ").append(dropIdx.size()).append(" 个 → ");
            for (int k = 0; k < dropIdx.size(); k++) {
                if (k > 0) sb.append("；");
                sb.append(new File(libs.optJSONObject(Integer.parseInt(dropIdx.get(k))).optString("path", "")).getName());
            }
            log.append(sb).append('\n');
        }

        int total = 0;
        for (String idxStr : aarIdx) {
            int i = Integer.parseInt(idxStr);
            if (dropIdx.contains(idxStr)) continue;
            JSONObject lj = libs.optJSONObject(i);
            String libPath = lj.optString("path", "");
            String b64 = lj.optString("base64", "");
            if (!libPath.endsWith(".aar")) continue;
            byte[] data;
            if (!b64.isEmpty()) {
                data = Base64.decode(b64, Base64.NO_WRAP);
            } else {
                // M506：内置 androidx aar（base64 空）→ 从 root 相对路径的磁盘文件读
                File diskAar = new File(root, libPath);
                if (!diskAar.isFile()) continue;
                data = readFile(diskAar);
            }
            if (data == null || data.length == 0) continue;
            try {
                File aarTmp = new File(root, "intermediates/.aar" + i + ".tmp");
                writeBytes(aarTmp, data);
                int n = 0;
                try (java.util.zip.ZipFile zf = new java.util.zip.ZipFile(aarTmp)) {
                    java.util.Enumeration<? extends java.util.zip.ZipEntry> en = zf.entries();
                    while (en.hasMoreElements()) {
                        java.util.zip.ZipEntry ze = en.nextElement();
                        String name = ze.getName();
                        if (ze.isDirectory() || !name.startsWith("res/")) continue;
                        String rel = name.substring(4);
                        File dst = new File(merged, rel);
                        dst.getParentFile().mkdirs();
                        // M416：values 目录下的 XML 合并拼接（不覆盖）
                        boolean isValues = isValuesXml(rel);
                        if (isValues && dst.isFile()) {
                            String existing = readUtf8(dst);
                            byte[] inc = readAll(zf.getInputStream(ze));
                            String incoming = new String(inc, java.nio.charset.StandardCharsets.UTF_8);
                            writeUtf8(dst, mergeValuesXml(existing, incoming));
                        } else {
                            try (InputStream is = zf.getInputStream(ze)) {
                                writeBytes(dst, readAll(is));
                            }
                        }
                        n++;
                    }
                } finally {
                    aarTmp.delete();
                }
                if (n > 0) {
                    total += n;
                    log.append("aar 资源合并：").append(libPath).append(" → ").append(n).append(" 个\n");
                }
            } catch (Throwable ignored) {
                log.append("aar 资源展开失败（跳过）：").append(libPath).append("\n");
            }
        }
        if (total > 0) log.append("aar 资源共 ").append(total).append(" 个（合并到 ").append(merged.getName()).append("）\n");
        return total > 0 ? merged : null;
    }

    /** M416：是否 values 目录下的 XML（values/、values-v21/、values-land/ 等） */
    private static boolean isValuesXml(String rel) {
        String path = rel.toLowerCase();
        if (!path.endsWith(".xml")) return false;
        // 第一个路径段以 values 开头
        int slash = path.indexOf('/');
        if (slash < 0) return false;
        String dir = path.substring(0, slash);
        return dir.startsWith("values");
    }

    /**
     * M416/M417：合并两个 values XML。
     *  - 顶层条目按 (tag + name) 去重，先到先得（避免 aapt2 compile「duplicate value」）
     *  - 同名 declare-styleable 的子 attr 取并集（material 的扩展属性不丢）
     *  - 保留并集 xmlns:* 声明（appcompat 里有 name="android:xxx" 条目，必须绑定 android 前缀）
     */
    private static String mergeValuesXml(String existing, String incoming) {
        java.util.LinkedHashMap<String, String> entries = new java.util.LinkedHashMap<>();
        addEntries(existing, entries);
        addEntries(incoming, entries);
        // xmlns 并集（android 必备兜底）
        java.util.LinkedHashMap<String, String> ns = new java.util.LinkedHashMap<>();
        ns.put("xmlns:android", "http://schemas.android.com/apk/res/android");
        collectNs(extractOpenTag(existing), ns);
        collectNs(extractOpenTag(incoming), ns);
        StringBuilder open = new StringBuilder("<resources");
        for (java.util.Map.Entry<String, String> e : ns.entrySet()) {
            open.append(' ').append(e.getKey()).append("=\"").append(e.getValue()).append('"');
        }
        open.append('>');
        StringBuilder body = new StringBuilder();
        for (String e : entries.values()) body.append(e).append('\n');
        return "<?xml version=\"1.0\" encoding=\"utf-8\"?>\n" + open + "\n" + body + "</resources>\n";
    }

    /** 把一段 values XML 的顶层条目收进 entries（key = tag\0name） */
    private static void addEntries(String xml, java.util.LinkedHashMap<String, String> entries) {
        String body = stripResRoot(xml);
        int i = 0, n = body.length();
        while (i < n) {
            int lt = body.indexOf('<', i);
            if (lt < 0) break;
            if (body.startsWith("<!--", lt)) {
                int e = body.indexOf("-->", lt);
                if (e < 0) break;
                i = e + 3;
                continue;
            }
            int ne = lt + 1;
            while (ne < n && !Character.isWhitespace(body.charAt(ne)) && body.charAt(ne) != '>' && body.charAt(ne) != '/') ne++;
            if (ne <= lt + 1) { i = lt + 1; continue; }
            String tag = body.substring(lt + 1, ne);
            int gt = body.indexOf('>', lt);
            if (gt < 0) break;
            boolean self = body.charAt(gt - 1) == '/';
            int end;
            if (self) {
                end = gt + 1;
            } else {
                int close = body.indexOf("</" + tag + ">", gt);
                if (close < 0) { i = gt + 1; continue; }
                end = close + tag.length() + 3;
            }
            String elem = body.substring(lt, end);
            String nm = attrOf(elem, "name");
            String key = tag + '\u0000' + nm;
            String prev = entries.get(key);
            if (prev == null) entries.put(key, elem);
            else if ("declare-styleable".equals(tag)) entries.put(key, mergeStyleable(prev, elem));
            i = end;
        }
    }

    /** 合并两个同名 declare-styleable：子元素（attr 等）按 name 取并集 */
    private static String mergeStyleable(String a, String b) {
        java.util.LinkedHashMap<String, String> kids = new java.util.LinkedHashMap<>();
        for (String src : new String[] { a, b }) {
            int gt = src.indexOf('>');
            int close = src.lastIndexOf("</");
            if (gt < 0 || close <= gt) continue;
            String inner = src.substring(gt + 1, close);
            int i = 0, n = inner.length();
            while (i < n) {
                int lt = inner.indexOf('<', i);
                if (lt < 0) break;
                if (inner.startsWith("<!--", lt)) {
                    int e = inner.indexOf("-->", lt);
                    if (e < 0) break;
                    i = e + 3;
                    continue;
                }
                int ne = lt + 1;
                while (ne < n && !Character.isWhitespace(inner.charAt(ne)) && inner.charAt(ne) != '>' && inner.charAt(ne) != '/') ne++;
                if (ne <= lt + 1) { i = lt + 1; continue; }
                String tag = inner.substring(lt + 1, ne);
                int g = inner.indexOf('>', lt);
                if (g < 0) break;
                boolean self = inner.charAt(g - 1) == '/';
                int end;
                if (self) {
                    end = g + 1;
                } else {
                    int c = inner.indexOf("</" + tag + ">", g);
                    if (c < 0) { i = g + 1; continue; }
                    end = c + tag.length() + 3;
                }
                String el = inner.substring(lt, end);
                String key = tag + '\u0000' + attrOf(el, "name");
                if (!kids.containsKey(key)) kids.put(key, el);
                i = end;
            }
        }
        StringBuilder sb = new StringBuilder();
        sb.append("<declare-styleable name=\"").append(attrOf(a, "name")).append("\">");
        for (String el : kids.values()) sb.append('\n').append(el);
        sb.append("\n</declare-styleable>");
        return sb.toString();
    }

    /** 取元素上 attr="..." 的属性值 */
    private static String attrOf(String elem, String attr) {
        java.util.regex.Matcher m = java.util.regex.Pattern
                .compile("(?<![\\w:.-])" + java.util.regex.Pattern.quote(attr) + "\\s*=\\s*\"([^\"]*)\"")
                .matcher(elem);
        return m.find() ? m.group(1) : "";
    }

    /** 取 <resources ...> 开标签（含属性） */
    private static String extractOpenTag(String s) {
        String t = s.trim();
        int declEnd = t.indexOf("?>");
        if (declEnd >= 0) t = t.substring(declEnd + 2).trim();
        int start = t.indexOf("<resources");
        if (start < 0) return "";
        int openEnd = t.indexOf('>', start);
        if (openEnd < 0) return "";
        return t.substring(start, openEnd + 1);
    }

    /** 收集开标签里的 xmlns:* 声明（已有不覆盖） */
    private static void collectNs(String openTag, java.util.LinkedHashMap<String, String> out) {
        java.util.regex.Matcher m = java.util.regex.Pattern.compile("(xmlns:[\\w.-]+)\\s*=\\s*\"([^\"]*)\"").matcher(openTag);
        while (m.find()) {
            if (!out.containsKey(m.group(1))) out.put(m.group(1), m.group(2));
        }
    }

    /** 去掉 <?xml ...?> 声明和 <resources ...> 外层标签，只留体内内容 */
    private static String stripResRoot(String s) {
        String t = s.trim();
        // 去掉 XML 声明
        int declEnd = t.indexOf("?>");
        if (declEnd >= 0) t = t.substring(declEnd + 2).trim();
        // 去掉 <resources ...> 开标签
        int start = t.indexOf("<resources");
        if (start < 0) return t;
        int openEnd = t.indexOf('>', start);
        if (openEnd < 0) return t;
        t = t.substring(openEnd + 1);
        // 去掉 </resources> 闭标签
        int closeStart = t.lastIndexOf("</resources>");
        if (closeStart >= 0) t = t.substring(0, closeStart);
        return t.trim();
    }

    /** M414：aar 文件名的 artifact 基名（material-1.12.0.aar → material；无版本段 → 原名） */
    private static String artifactBase(String libPath) {
        String p = libPath.toLowerCase();
        int slash = p.lastIndexOf('/');
        String fname = slash >= 0 ? p.substring(slash + 1) : p;
        if (fname.endsWith(".aar")) fname = fname.substring(0, fname.length() - 4);
        java.util.regex.Matcher m = java.util.regex.Pattern.compile("^(.+?)-(\\d+(?:\\.\\d+)*(?:-[0-9a-z.]+)?)$").matcher(fname);
        return m.matches() ? m.group(1) : fname;
    }

    /** M414：从 aar 文件名取版本段（material-1.12.0.aar → 1.12.0；无版本段 → 0） */
    private static String verOf(String libPath) {
        String p = libPath.toLowerCase();
        int slash = p.lastIndexOf('/');
        String fname = slash >= 0 ? p.substring(slash + 1) : p;
        if (fname.endsWith(".aar")) fname = fname.substring(0, fname.length() - 4);
        java.util.regex.Matcher m = java.util.regex.Pattern.compile("^(.+?)-(\\d+(?:\\.\\d+)*(?:-[0-9a-z.]+)?)$").matcher(fname);
        if (m.matches()) return m.group(2).replaceAll("-[0-9a-z.]+$", "");
        return "0";
    }

    /** M414：版本号比较（逐段数字比，短段补 0） */
    private static int compareVer(String verA, String verB) {
        String[] pa = verA.split("\\.");
        String[] pb = verB.split("\\.");
        int n = Math.max(pa.length, pb.length);
        for (int i = 0; i < n; i++) {
            int a = i < pa.length ? parseIntSafe(pa[i]) : 0;
            int b = i < pb.length ? parseIntSafe(pb[i]) : 0;
            if (a != b) return Integer.compare(a, b);
        }
        return 0;
    }

    private static int parseIntSafe(String s) {
        try { return Integer.parseInt(s); } catch (Exception e) { return 0; }
    }

    /** 递归删目录（清 aarres 残留用，只删我们自己建的 cache 目录） */
    private void deleteRec(File f) {
        if (f == null || !f.exists()) return;
        File[] kids = f.listFiles();
        if (kids != null) for (File k : kids) deleteRec(k);
        f.delete();
    }

    private File extractClassesJar(File aar, File outJar) {
        try (java.util.zip.ZipFile zf = new java.util.zip.ZipFile(aar)) {
            java.util.zip.ZipEntry e = zf.getEntry("classes.jar");
            if (e == null) return null;
            try (InputStream is = zf.getInputStream(e)) {
                byte[] buf = readAll(is);
                writeBytes(outJar, buf);
            }
            return outJar;
        } catch (Throwable t) {
            return null;
        }
    }

    private void appendResMissLog(StringBuilder log) {
        try {
            File f = new File(ctx.getCacheDir(), "ecj-res-miss.log");
            if (f.isFile() && f.length() > 0) {
                byte[] data = readFile(f);
                if (data != null && data.length > 0) {
                    log.append("res-miss: ").append(new String(data, StandardCharsets.UTF_8)).append('\n');
                }
            }
        } catch (Throwable ignored) { }
    }

    private File defaultOutDir() {
        // 和 MainActivity.defaultDir() 保持一致：外部存储 /AndroidUIIDE/Project/build
        java.io.File ext = android.os.Environment.getExternalStorageDirectory();
        File d = new File(ext, "AndroidUIIDE/Project/build");
        return d;
    }

    /** M298：调试默认签名 /AndroidUIIDE/axv-debug.keystore，没有就自动生成 */
    private File ensureDebugKeystore(StringBuilder log) {
        java.io.File ext = android.os.Environment.getExternalStorageDirectory();
        File dir = new File(ext, "AndroidUIIDE");
        if (!dir.isDirectory() && !dir.mkdirs()) {
            log.append("建不了 ").append(dir).append("，调试签名自动生成失败\n");
            return null;
        }
        File ks = new File(dir, DEBUG_KESTORE_NAME);
        if (ks.isFile() && ks.length() > 0) return ks;
        try {
            KeystoreMaker.make(ks.getAbsolutePath(), DEBUG_ALIAS, DEBUG_STORE_PASS, "AXV Debug", "Android", 30);
            log.append("已自动生成调试签名：").append(ks.getAbsolutePath()).append('\n');
            return ks;
        } catch (Throwable t) {
            log.append("调试签名自动生成失败：").append(String.valueOf(t.getMessage())).append('\n');
            return null;
        }
    }

    private static int runAapt2(File bin, File cwd, String[] args, StringBuilder log) throws Exception {
        return runAapt2Capture(bin, cwd, args, log, null);
    }

    /** M483：同 runAapt2，额外把 aapt2 输出（stderr 已合并）拷到 capture（为解析报错自动补桩） */
    private static int runAapt2Capture(File bin, File cwd, String[] args, StringBuilder log,
                                       StringBuilder capture) throws Exception {
        ProcessBuilder pb = new ProcessBuilder();
        pb.command().add(bin.getAbsolutePath());
        for (String a : args) pb.command().add(a);
        pb.directory(cwd);
        pb.redirectErrorStream(true);
        Process pr = pb.start();
        byte[] out = readAll(pr.getInputStream());
        int code = pr.waitFor();
        log.append("$ aapt2 ").append(args[0]).append(" ").append(String.join(" ", java.util.Arrays.asList(args).subList(1, args.length))).append('\n');
        log.append("  exit=").append(code).append('\n');
        String text = new String(out, StandardCharsets.UTF_8);
        logRaw(log, text, 80);
        if (capture != null) capture.append(text);
        return code;
    }

    /** M483：从 aapt2 link 报错里提取缺失的 attr 名（只认本包 attr/，跳过 android:attr/ 和 pkg:attr/） */
    private static java.util.List<String> extractMissingAttrs(String out) {
        java.util.LinkedHashSet<String> set = new java.util.LinkedHashSet<>();
        if (out == null) return new java.util.ArrayList<>();
        // M483：resource attr/xxx not found（引用了不存在的 attr 资源）
        java.util.regex.Pattern p = java.util.regex.Pattern
                .compile("(?<![A-Za-z0-9_:])attr/([A-Za-z_][A-Za-z0-9_]*)");
        // M497：attribute xxx (aka pkg:xxx) not found（XML 里用了未声明的属性；
        //  典型：appcompat 的 color/*.xml 引用 app:alpha，而它自家 values 没声明 alpha）
        java.util.regex.Pattern p2 = java.util.regex.Pattern
                .compile("attribute\\s+([A-Za-z_][A-Za-z0-9_]*)\\s*\\(aka");
        for (String line : out.split("\n")) {
            if (!line.contains("error")) continue;
            if (!line.contains("not found") && !line.contains("not defined")) continue;
            java.util.regex.Matcher m = p.matcher(line);
            while (m.find()) set.add(m.group(1));
            java.util.regex.Matcher m2 = p2.matcher(line);
            while (m2.find()) set.add(m2.group(1));
        }
        return new java.util.ArrayList<>(set);
    }

    private File frameworkResForLink(File root, StringBuilder log) {
        // 优先用 APK 内的 framework-res-stub
        File stub = new File(ctx.getCacheDir(), "fw/framework-res-stub.apk");
        if (!stub.isFile()) {
            byte[] gz = readAssetGz("fw/framework-res-stub.apk.gz");
            if (gz != null) {
                File dir = new File(ctx.getCacheDir(), "fw");
                if (!dir.isDirectory() && !dir.mkdirs()) { /* ignore */ }
                try { writeBytes(stub, unGzip(gz)); } catch (IOException ignored) { }
            }
        }
        if (stub.isFile()) {
            log.append("framework-res：用 APK 内桩（").append(stub.length()).append(" 字节）\n");
            return stub;
        }
        log.append("framework-res：退回系统框架包\n");
        return new File("/system/framework/framework-res.apk");
    }

    private void dumpLayoutHeads(File resDir, StringBuilder log) {
        // 诊断：aapt2 compile 失败时打印 layout 文件头
    }

    /** M482：aapt2 dump resources → 类型 → 「资源名 = 真 ID」。含 aar 资源，ID 与运行时一致。
     *  格式：`type attr id=0x01` / `resource 0x7f010000 pkg:attr/alpha`（版本差异都兜住）。 */
    private static java.util.Map<String, java.util.LinkedHashMap<String, String>> dumpResourceTable(
            File bin, File cwd, File apk, StringBuilder log) {
        java.util.Map<String, java.util.LinkedHashMap<String, String>> out = new java.util.LinkedHashMap<>();
        try {
            ProcessBuilder pb = new ProcessBuilder();
            pb.command().add(bin.getAbsolutePath());
            pb.command().add("dump");
            pb.command().add("resources");
            pb.command().add(apk.getAbsolutePath());
            pb.directory(cwd);
            pb.redirectErrorStream(true);
            Process pr = pb.start();
            byte[] raw = readAll(pr.getInputStream());
            int code = pr.waitFor();
            if (code != 0) {
                log.append("aapt2 dump resources exit=").append(code).append("（跳过 R 补全）\n");
                return out;
            }
            String text = new String(raw, StandardCharsets.UTF_8);
            java.util.regex.Pattern tp = java.util.regex.Pattern.compile("^\\s*type\\s+(\\w+)\\s+id=");
            java.util.regex.Pattern rp = java.util.regex.Pattern.compile("^\\s*resource\\s+0x([0-9a-fA-F]+)\\s+(\\S+)");
            String cur = null;
            int total = 0;
            for (String line : text.split("\n")) {
                java.util.regex.Matcher tm = tp.matcher(line);
                if (tm.find()) { cur = tm.group(1); continue; }
                if (cur == null) continue;
                java.util.regex.Matcher rm = rp.matcher(line);
                if (!rm.find()) continue;
                String name = rm.group(2);
                int slash = name.lastIndexOf('/');
                if (slash >= 0) name = name.substring(slash + 1);
                if (!java.util.regex.Pattern.matches("[A-Za-z_$][A-Za-z0-9_]*", name)) continue;
                java.util.LinkedHashMap<String, String> m = out.get(cur);
                if (m == null) { m = new java.util.LinkedHashMap<>(); out.put(cur, m); }
                if (!m.containsKey(name)) { m.put(name, "0x" + rm.group(1)); total++; }
            }
            log.append("aapt2 dump resources：").append(out.size()).append(" 类 / ")
                    .append(total).append(" 个资源 ID\n");
        } catch (Throwable t) {
            log.append("aapt2 dump resources 失败（跳过 R 补全）：")
                    .append(t.getMessage() == null ? t.getClass().getSimpleName() : t.getMessage()).append("\n");
        }
        return out;
    }

    /**
     * M503：给「带资源且代码引用自身 R」的库包名各写一份 R.java（真 ID，内容同 app R 只换 package）。
     * 库代码（appcompat 的 AppCompatDrawableManager 等）在 <clinit> 里引用 androidx.appcompat.R$drawable，
     * 包里没这个类就 NoClassDefFoundError。这里把真 ID 表的每个资源类型/名字都写进各库 R（多余字段无害）。
     * 包名集合：app applicationId 之外的、当前 libs（aar/jar）里出现的库 namespace。
     */
    private void generateLibraryRs(File genDir, String appRText,
                                   JSONArray libs, String appPkg, StringBuilder log) {
        generateLibraryRs(genDir, appRText, libs, appPkg, log, null);
    }

    /** M506e：带 root 的重载——能从 root/intermediates/androidx/*.aar 读 AndroidManifest.xml 的
     *  package= 拿「每个库真正的 R namespace」（如 constraintlayout 的 R 在 androidx.constraintlayout.WIDGET，
     *  不是顶层 androidx.constraintlayout）。无 root 时退化成老逻辑（仅硬编码顶层包名）。 */
    private void generateLibraryRs(File genDir, String appRText,
                                   JSONArray libs, String appPkg, StringBuilder log, File root) {
        if (appRText == null || appRText.isEmpty()) {
            log.append("库 R.java 跳过：没拿到 app R.java 文本\n");
            return;
        }
        java.util.LinkedHashSet<String> namespaces = new java.util.LinkedHashSet<>();
        if (libs != null) {
            for (int i = 0; i < libs.length(); i++) {
                JSONObject lj = libs.optJSONObject(i);
                if (lj == null) continue;
                String path = lj.optString("path", "").toLowerCase();
                String base = path.substring(path.lastIndexOf('/') + 1);
                int dash = base.lastIndexOf('-');
                String art = (dash > 0) ? base.substring(0, dash) : base;
                String ns = libArtifactToRPackage(art);
                if (ns != null) namespaces.add(ns);
            }
        }
        // M506e：从内置 androidx aar 的 AndroidManifest.xml 读每个库真正的 R namespace（package= 属性）。
        // constraintlayout 的 package=androidx.constraintlayout.WIDGET；recyclerview=androidx.recyclerview；
        // 旧硬编码只给顶层包，constraintlayout 会缺 androidx.constraintlayout.WIDGET.R → 启动 CNFE。
        if (root != null) {
            File axDir = new File(root, "intermediates/androidx");
            File[] aars = axDir.isDirectory() ? axDir.listFiles((d, n) -> n.endsWith(".aar")) : null;
            if (aars != null) {
                for (File aar : aars) {
                    String pkg = aarPackage(aar);
                    if (pkg != null && !pkg.isEmpty()) namespaces.add(pkg);
                }
            }
        }
        // 兼容兼底：工具内置 androidx 插件包里带资源、会引用自身 R 的库（无论用户 libs 有没有列，都补上）
        for (String ns : new String[]{
                "androidx.appcompat", "com.google.android.material", "androidx.cardview",
                "androidx.coordinatorlayout", "androidx.constraintlayout", "androidx.recyclerview",
                "androidx.viewpager", "androidx.viewpager2", "androidx.transition", "androidx.drawerlayout",
                "androidx.customview", "androidx.cursoradapter", "androidx.documentfile", "androidx.print",
                "androidx.exifinterface", "androidx.swiperefreshlayout", "androidx.asynclayoutinflater",
                "androidx.vectordrawable", "androidx.legacy", "androidx.percentlayout"}) {
            namespaces.add(ns);
        }
        namespaces.remove(appPkg);
        if (namespaces.isEmpty()) return;
        int made = 0;
        for (String ns : namespaces) {
            try {
                // 复用已 M482 补全的 app R.java（真 ID、含全部资源类型/名），只改 package 行复制给各库。
                // appcompat 的 AppCompatDrawableManager.<clinit> 引用 androidx.appcompat.R$drawable，
                // 这个 inner class 一定在（app R 里 drawable 段就在）→ 库里同名类可解析。
                String body = appRText.replaceFirst("(?m)^package\\s+[\\w.]+\\s*;", "package " + ns + ";");
                File dst = new File(genDir, ns.replace('.', '/') + "/R.java");
                dst.getParentFile().mkdirs();
                writeUtf8(dst, "// M503：AXV 设备端为库 " + ns + " 复制的 R（真 ID，内容同 app R）\n" + body);
                made++;
            } catch (Throwable ignored) { /* 单个库 R 写失败不阻断，继续 */ }
        }
        log.append("库 R.java 生成（复制 app R）：").append(made).append(" 个库包（含 aar manifest 真 namespace）\n");
    }

    /** M560：从清单 <application android:name> 解出 Application 全限定名（支持 ".Foo" / "Foo" / 全名） */
    private static String extractApplicationClass(String manifestText, String appPkg) {
        if (manifestText == null) return null;
        int a = manifestText.indexOf("<application");
        if (a < 0) return null;
        int end = manifestText.indexOf('>', a);
        if (end < 0) return null;
        String tag = manifestText.substring(a, end + 1);
        java.util.regex.Matcher m = java.util.regex.Pattern
                .compile("android:name\\s*=\\s*[\"']([^\"']+)[\"']").matcher(tag);
        if (!m.find()) return null;
        String n = m.group(1).trim();
        if (n.isEmpty()) return null;
        if (n.startsWith(".")) return appPkg + n;
        if (n.indexOf('.') < 0) return appPkg + "." + n;
        return n;
    }

    /** M560：给 Application 源码插入 attachBaseContext(MultiDex.install)。
     *  已有 attachBaseContext → 在 super 调用后插；没有 → 新写一个方法（插在类体开头）。
     *  结构识别不了返回 null（调用方会在 multidex 重试时给明确报错）。 */
    private static String addMultidexInstall(String code) {
        // M561：先试自适配引导（ROM 的 makeDexElements 签名各异，androidx.multidex 只认一种）；
        //   反射调，避免 ECJ 编译期找不到该类。引导类由打包时合并进主 dex，两种模式都有。
        String call = "try { Class.forName(\"com.jiji.axv.rt.AxvMultiDex\")"
                + ".getMethod(\"install\", android.content.Context.class).invoke(null, this); }"
                + " catch (Throwable axvMdErr) { try { androidx.multidex.MultiDex.install(this); }"
                + " catch (Throwable axvMdErr2) { } }";
        int ab = code.indexOf("attachBaseContext");
        if (ab >= 0) {
            int sup = code.indexOf("super.attachBaseContext", ab);
            if (sup < 0) return null;
            int semi = code.indexOf(';', sup);
            if (semi < 0) return null;
            String ins = "\n        " + call;
            return code.substring(0, semi + 1) + ins + code.substring(semi + 1);
        }
        java.util.regex.Matcher m = java.util.regex.Pattern
                .compile("(class\\s+\\w+[^{]*\\{)").matcher(code);
        if (!m.find()) return null;
        int at = m.end();
        String method = "\n\n    // M560：legacy multidex——加载 classes2+.dex（Android 5.0 以下必需）\n"
                + "    @Override\n"
                + "    protected void attachBaseContext(android.content.Context base) {\n"
                + "        super.attachBaseContext(base);\n"
                + "        " + call + "\n"
                + "    }\n";
        return code.substring(0, at) + method + code.substring(at);
    }

    /** M560：给项目的 Application 源文件注入 MultiDex.install（minSdk<21 时先注入，单 dex 够用则无影响）。
     *  返回注入的 Application 全限定名；清单没有 Application 或源码里找不到时返回 null。 */
    private String injectMultidexIntoApplication(java.util.List<File> files, String manifestText,
                                                 String appPkg, StringBuilder log) {
        String fqn = extractApplicationClass(manifestText, appPkg);
        if (fqn == null) {
            log.append("minSdk<21：清单没有 android:name Application → 不注入 MultiDex（单 dex 够用时无影响）\n");
            return null;
        }
        int dot = fqn.lastIndexOf('.');
        String simple = dot >= 0 ? fqn.substring(dot + 1) : fqn;
        String pkg = dot >= 0 ? fqn.substring(0, dot) : "";
        java.util.regex.Pattern pkgPat = java.util.regex.Pattern
                .compile("(?m)^\\s*package\\s+" + java.util.regex.Pattern.quote(pkg) + "\\s*;");
        java.util.regex.Pattern clsPat = java.util.regex.Pattern
                .compile("\\bclass\\s+" + java.util.regex.Pattern.quote(simple) + "\\b");
        for (File f : files) {
            String p = f.getAbsolutePath().replace('\\', '/');
            if (!p.endsWith("/" + simple + ".java")) continue;
            try {
                String code = readUtf8(f);
                if (code == null) return null;
                if (!pkg.isEmpty() && !pkgPat.matcher(code).find()) continue;
                if (!clsPat.matcher(code).find()) continue;
                if (code.contains("MultiDex.install(")) {
                    // M563：旧版（M560）注入的是直调 androidx.multidex.MultiDex.install —— 部分 ROM 的
                    //   makeDexElements 签名不匹配会安装失败；换成自适配引导（AxvMultiDex 先试，失败再回退）。
                    //   已包含 AxvMultiDex 的才是新版注入，直接跳过。
                    if (code.contains("AxvMultiDex")) {
                        log.append("MultiDex.install 已存在（含自适配引导）：").append(fqn).append("\n");
                        return fqn;
                    }
                    String repl = "try { Class.forName(\"com.jiji.axv.rt.AxvMultiDex\")"
                            + ".getMethod(\"install\", android.content.Context.class).invoke(null, this); }"
                            + " catch (Throwable axvMdErr) { try { androidx.multidex.MultiDex.install(this); }"
                            + " catch (Throwable axvMdErr2) { } }";
                    String upgraded = code;
                    if (upgraded.contains("androidx.multidex.MultiDex.install(this);")) {
                        upgraded = upgraded.replace("androidx.multidex.MultiDex.install(this);", repl);
                    } else if (upgraded.contains("MultiDex.install(this);")) {
                        upgraded = upgraded.replace("MultiDex.install(this);", repl);
                    }
                    if (!upgraded.equals(code)) {
                        writeUtf8(f, upgraded);
                        log.append("旧版 MultiDex.install 已升级为自适配引导：").append(fqn).append("\n");
                    } else {
                        log.append("MultiDex.install 已存在但形式未识别（请检查）：").append(fqn).append("\n");
                    }
                    return fqn;
                }
                String patched = addMultidexInstall(code);
                if (patched == null) {
                    log.append("⚠ 无法给 ").append(fqn).append(" 注入 attachBaseContext（结构未识别）\n");
                    return fqn;
                }
                writeUtf8(f, patched);
                log.append("已给 Application 注入 MultiDex.install：").append(fqn).append("\n");
                return fqn;
            } catch (Throwable t) {
                log.append("注入 MultiDex 失败：").append(t).append("\n");
                return fqn;
            }
        }
        log.append("⚠ 清单声明的 Application 类 ").append(fqn).append(" 不在项目源码里（可能在 jar 中）→ 未注入 MultiDex\n");
        return null;
    }

    /** M564：给 Application 注入 vector 资源兼容开关（API<21 + appcompat 项目必需）。
     *  已有 attachBaseContext → 在 super 调用后插；没有 → 新写一个；识别不了仅告警不阻断。
     *  必须在 Multidex 注入之后跑（会复用它合成/识别出的 attachBaseContext）。 */
    private void injectVectorCompat(java.util.List<File> files, String manifestText,
                                    String appPkg, StringBuilder log) {
        String fqn = extractApplicationClass(manifestText, appPkg);
        if (fqn == null) {
            log.append("M564：清单没有 android:name Application → 未注入 vector 兼容开关（无 appcompat 或无向量场景不影响）\n");
            return;
        }
        int dot = fqn.lastIndexOf('.');
        String simple = dot >= 0 ? fqn.substring(dot + 1) : fqn;
        String pkg = dot >= 0 ? fqn.substring(0, dot) : "";
        java.util.regex.Pattern pkgPat = java.util.regex.Pattern
                .compile("(?m)^\\s*package\\s+" + java.util.regex.Pattern.quote(pkg) + "\\s*;");
        java.util.regex.Pattern clsPat = java.util.regex.Pattern
                .compile("\\bclass\\s+" + java.util.regex.Pattern.quote(simple) + "\\b");
        for (File f : files) {
            String p = f.getAbsolutePath().replace('\\', '/');
            if (!p.endsWith("/" + simple + ".java")) continue;
            try {
                String code = readUtf8(f);
                if (code == null) return;
                if (!pkg.isEmpty() && !pkgPat.matcher(code).find()) continue;
                if (!clsPat.matcher(code).find()) continue;
                if (code.contains("setCompatVectorFromResourcesEnabled")) {
                    log.append("M564：vector 兼容开关已存在：").append(fqn).append("\n");
                    return;
                }
                // 反射调：项目没引 appcompat 时编译期类型不存在，直调会 ECJ 报错；try/catch 兼运行期 NoClassDefFoundError
                String call = "try { Class.forName(\"androidx.appcompat.app.AppCompatDelegate\")"
                        + ".getMethod(\"setCompatVectorFromResourcesEnabled\", boolean.class)"
                        + ".invoke(null, Boolean.TRUE); } catch (Throwable axvVecErr) { }";
                String patched;
                int ab = code.indexOf("attachBaseContext");
                if (ab >= 0) {
                    int sup = code.indexOf("super.attachBaseContext", ab);
                    if (sup < 0) {
                        log.append("⚠ M564：").append(fqn).append(" 有 attachBaseContext 但无 super 调用，未注入\n");
                        return;
                    }
                    int semi = code.indexOf(';', sup);
                    if (semi < 0) {
                        log.append("⚠ M564：").append(fqn).append(" attachBaseContext 结构未识别，未注入\n");
                        return;
                    }
                    // M564：AppCompatDelegate 类在 secondary dex（main-dex-list 只收项目包 + multidex jar），
                    //   必须等 MultiDex.install 装完再反射。插到 multidex 调用语句之后：
                    //   ① 新版引导的完整尾部（含外层 }）；② 用户自己的 MultiDex.install(this);；③ 都没有则紧跟 super。
                    int ins = semi + 1;
                    String mdAnchor = "catch (Throwable axvMdErr2) { } }";
                    int mdEnd = code.indexOf(mdAnchor, semi);
                    if (mdEnd >= 0) {
                        ins = mdEnd + mdAnchor.length();
                    } else {
                        String simpleMd = "MultiDex.install(this);";
                        int mi = code.indexOf(simpleMd, semi);
                        if (mi >= 0) ins = mi + simpleMd.length();
                    }
                    patched = code.substring(0, ins) + "\n        " + call + code.substring(ins);
                } else {
                    java.util.regex.Matcher m = java.util.regex.Pattern
                            .compile("(class\\s+\\w+[^{]*\\{)").matcher(code);
                    if (!m.find()) {
                        log.append("⚠ M564：").append(fqn).append(" 类体未识别，未注入\n");
                        return;
                    }
                    int at = m.end();
                    String method = "\n\n    // M564：API<21 上让 appcompat 支持 vector 资源（探针 abc_vector_test 否则启动即崩）\n"
                            + "    @Override\n"
                            + "    protected void attachBaseContext(android.content.Context base) {\n"
                            + "        super.attachBaseContext(base);\n"
                            + "        " + call + "\n"
                            + "    }\n";
                    patched = code.substring(0, at) + method + code.substring(at);
                }
                writeUtf8(f, patched);
                log.append("M564：已注入 vector 资源兼容开关（API<21）：").append(fqn).append("\n");
                return;
            } catch (Throwable t) {
                log.append("⚠ M564 注入异常 ").append(fqn).append("：").append(t).append("\n");
                return;
            }
        }
        log.append("⚠ M564：找不到 Application 源文件 ").append(fqn).append("，未注入 vector 兼容开关\n");
    }

    /** M560/M563：写 main-dex-list。
     *  M563 关键修复：Dalvik 在 attachBaseContext 之前就校验 Application 类，引用到的内部类/同项目类
     *  若在 secondary dex → 校验期找不到 → new-instance 指令被替换成抛错桩，multidex 装完也救不回来
     *  （2.62 实测：NoClassDefFoundError GlobalApplication$1）。所以**整个项目包（含子包）的类都要进主 dex**。 */
    private static int writeMainDexList(File out, String appFqn, java.util.List<String> androidxJars,
                                        java.util.List<String> classFiles, File root) {
        java.util.LinkedHashSet<String> names = new java.util.LinkedHashSet<>();
        if (appFqn != null) names.add(appFqn.replace('.', '/') + ".class");
        // M563：项目包下所有类（含子包、内部类）都进主 dex
        if (appFqn != null && classFiles != null && root != null) {
            int dot = appFqn.lastIndexOf('.');
            String pkgPath = (dot > 0 ? appFqn.substring(0, dot) : "").replace('.', '/');
            if (!pkgPath.isEmpty()) {
                String clsDirPath = new File(root, "intermediates/cls").getAbsolutePath().replace('\\', '/');
                String sep = pkgPath + "/";
                for (String cf : classFiles) {
                    String p = cf.replace('\\', '/');
                    String rel = p.startsWith(clsDirPath + "/") ? p.substring(clsDirPath.length() + 1) : p;
                    if (rel.startsWith(sep) && rel.endsWith(".class")) {
                        names.add(rel);
                    }
                }
            }
        }
        if (androidxJars != null) {
            for (String j : androidxJars) {
                if (!new File(j).getName().toLowerCase().contains("multidex")) continue;
                try (java.util.zip.ZipFile zf = new java.util.zip.ZipFile(j)) {
                    java.util.Enumeration<? extends java.util.zip.ZipEntry> en = zf.entries();
                    while (en.hasMoreElements()) {
                        String n = en.nextElement().getName();
                        if (!n.endsWith(".class")) continue;
                        String cls = n.substring(0, n.length() - 6);
                        if (cls.indexOf('/') < 0) continue;
                        names.add(cls + ".class");
                    }
                } catch (Throwable ignored) { /* 单个 jar 读失败不阻断 */ }
            }
        }
        StringBuilder sb = new StringBuilder();
        for (String n : names) sb.append(n).append('\n');
        try {
            writeUtf8(out, sb.toString());
        } catch (Throwable t) {
            return 0;
        }
        return names.size();
    }

    /** M506g：把清单里 android:targetSdkVersion 夹到 ≤ 33。Android 14（API 34）对 targetSdk≥34 的应用
     *  强制一批新约束（Context.registerReceiver 必须带 RECEIVER_EXPORTED/NOT_EXPORTED、前台服务类型、
     *  exact alarm 等）。第三方/遗留代码大量用 2 参 registerReceiver → 扫頁启动即 SecurityException 崩。
     *  工具定位是「让任意项目能打包能跑」，统一夹到 33（不在 34 强制范围内），兼容性最好。
     *  纯字符串处理（不走正则，避免转义坑）。清单没写 targetSdkVersion 则不处理——交给 aapt2 的 --target-sdk-version（已设 33）。 */
    private static String clampTargetSdk(String m) {
        if (m == null) return m;
        String key = "android:targetSdkVersion=\"";
        int i = m.indexOf(key);
        if (i < 0) return m;
        int vStart = i + key.length();
        int vEnd = m.indexOf('"', vStart);
        if (vEnd < 0) return m;
        String num = m.substring(vStart, vEnd).trim();
        int v;
        try { v = Integer.parseInt(num); } catch (NumberFormatException e) { return m; }
        if (v <= 33) return m;
        return m.substring(0, vStart) + "33" + m.substring(vEnd);
    }

    /** M506e：读 aar 里 AndroidManifest.xml 的 package= 属性（=该库 R 类的真正 namespace）。解析失败返 null。 */
    private static String aarPackage(File aar) {
        try (java.util.zip.ZipFile zf = new java.util.zip.ZipFile(aar)) {
            java.util.zip.ZipEntry e = zf.getEntry("AndroidManifest.xml");
            if (e == null) return null;
            java.io.ByteArrayOutputStream bos = new java.io.ByteArrayOutputStream();
            try (java.io.InputStream is = zf.getInputStream(e)) {
                byte[] buf = new byte[4096]; int r;
                while ((r = is.read(buf)) > 0) bos.write(buf, 0, r);
            }
            String xml = new String(bos.toByteArray(), java.nio.charset.StandardCharsets.UTF_8);
            // 锚定根 <manifest 标签，只从它之后找 package="..."，避免注释/其他内容里的伪命中
            int mt = xml.indexOf("<manifest");
            int from = mt >= 0 ? mt : 0;
            int i = xml.indexOf("package=", from);
            if (i < 0) return null;
            int q1 = xml.indexOf('"', i);
            if (q1 < 0) return null;
            int q2 = xml.indexOf('"', q1 + 1);
            if (q2 < 0) return null;
            return xml.substring(q1 + 1, q2);
        } catch (Throwable t) { return null; }
    }


    /** M503：androidx 库 artifact 基名 → 该库 R 类所在的 namespace（只收带资源、会引用自身 R 的）。 */
    private static String libArtifactToRPackage(String art) {
        switch (art) {
            case "appcompat": return "androidx.appcompat";
            case "material": return "com.google.android.material";
            case "cardview": return "androidx.cardview";
            case "coordinatorlayout": return "androidx.coordinatorlayout";
            case "constraintlayout": return "androidx.constraintlayout";
            case "recyclerview": return "androidx.recyclerview";
            case "viewpager": return "androidx.viewpager";
            case "viewpager2": return "androidx.viewpager2";
            case "transition": return "androidx.transition";
            case "drawerlayout": return "androidx.drawerlayout";
            case "customview": return "androidx.customview";
            case "cursoradapter": return "androidx.cursoradapter";
            case "documentfile": return "androidx.documentfile";
            case "print": return "androidx.print";
            case "exifinterface": return "androidx.exifinterface";
            case "swiperefreshlayout": return "androidx.swiperefreshlayout";
            case "asynclayoutinflater": return "androidx.asynclayoutinflater";
            case "vectordrawable": return "androidx.vectordrawable";
            case "legacy-support-core-utils": return "androidx.legacy";
            case "percentlayout": return "androidx.percentlayout";
            default: return null; // 纯 Java 库（collection/lifecycle/arch/core…）不带资源，不需要自身 R
        }
    }


    private static String patchRText(String text, String type, java.util.Map<String, String> entries) {
        if (text == null || entries == null || entries.isEmpty()) return text;
        String marker = "public static final class " + type + " {";
        int at = text.indexOf(marker);
        if (at >= 0) {
            int open = at + marker.length() - 1;
            int close = matchBrace(text, open);
            if (close < 0) return text;
            String body = text.substring(open + 1, close);
            java.util.Set<String> existing = new java.util.HashSet<>();
            java.util.regex.Matcher em = java.util.regex.Pattern
                    .compile("\\bint\\s+([A-Za-z_$][A-Za-z0-9_$]*)\\s*=")
                    .matcher(body);
            while (em.find()) existing.add(em.group(1));
            StringBuilder add = new StringBuilder();
            for (java.util.Map.Entry<String, String> e : entries.entrySet()) {
                if (existing.contains(e.getKey())) continue;
                add.append("        public static final int ").append(e.getKey())
                        .append(" = ").append(e.getValue()).append(";\n");
            }
            if (add.length() == 0) return text;
            return text.substring(0, close) + add + text.substring(close);
        }
        int last = text.lastIndexOf('}');
        if (last < 0) return text;
        StringBuilder add = new StringBuilder();
        add.append("    public static final class ").append(type).append(" {\n");
        for (java.util.Map.Entry<String, String> e : entries.entrySet()) {
            add.append("        public static final int ").append(e.getKey())
                    .append(" = ").append(e.getValue()).append(";\n");
        }
        add.append("    }\n");
        return text.substring(0, last) + add + text.substring(last);
    }

    private static int matchBrace(String s, int openIdx) {
        int depth = 0;
        for (int i = openIdx; i < s.length(); i++) {
            char c = s.charAt(i);
            if (c == '{') depth++;
            else if (c == '}') {
                depth--;
                if (depth == 0) return i;
            }
        }
        return -1;
    }

    /** M479：扫 values 目录，收集所有 values 资源 key（type/name，跟 web 侧 definedValueKeys 同逻辑）。
     *  正则与 res-collect.ts 的 VALUE_ELEM_RE 对齐（长名在前防 string-array 被吞成 string）。 */
    private static java.util.Set<String> collectValuesKeys(File valuesRoot) {
        java.util.Set<String> out = new java.util.LinkedHashSet<>();
        if (valuesRoot == null || !valuesRoot.isDirectory()) return out;
        java.util.regex.Pattern p = java.util.regex.Pattern.compile(
                "<((?:string-array|integer-array|plurals|string|color|dimen|style|integer|bool|fraction|array))\\b[^>]*?name\\s*=\\s*\"([^\"]+)\"", java.util.regex.Pattern.CASE_INSENSITIVE);
        walkValuesFiles(valuesRoot, out, p);
        return out;
    }

    private static void walkValuesFiles(File dir, java.util.Set<String> out, java.util.regex.Pattern p) {
        File[] files = dir.listFiles();
        if (files == null) return;
        for (File f : files) {
            if (f.isDirectory()) {
                String name = f.getName().toLowerCase();
                if (name.startsWith("values")) walkValuesFiles(f, out, p);
            } else if (f.getName().toLowerCase().endsWith(".xml")) {
                try {
                    String text = new String(java.nio.file.Files.readAllBytes(f.toPath()), java.nio.charset.StandardCharsets.UTF_8);
                    java.util.regex.Matcher m = p.matcher(text);
                    while (m.find()) {
                        out.add(m.group(1).toLowerCase() + "/" + m.group(2));
                    }
                } catch (Throwable ignored) { /* 读不了就跳过，不误判 */ }
            }
        }
    }

    private static String jsonFail(String step, StringBuilder log) {
        return "{\"ok\":false,\"step\":" + JSONObject.quote(step) + ",\"log\":" + JSONObject.quote(log.toString()) + "}";
    }

    /** M221：编译缓存指纹。sha1(排序后的 java 源码 path+content + 排序后的资源文件 path)。
     *  资源只取路径：R.java 字段由资源名/类型决定，内容字节不影响 id。 */
    /** M480：旧指纹（不含 libs/androidx/res 内容）已废弃——换 aar 版本或 res 内容变会漏编译，全量走新算法 */

    /** M480：指纹补全——libs 内容（path+sha1）+ androidx 内置 jar（sha1）。旧指纹不含 aar/androidx，
     *  换 aar 版本/加内置 androidx 后 java 没动会命中旧 dex → 漏编译（用户 12-01 指出）。
     *  源码仍每次全量进指纹（不变），只有「依赖真没变」才跳过。缓存文件自动换新名，旧缓存自然淘汰。 */
    private static String compileFingerprint(JSONArray javaSources, JSONArray resFiles, JSONArray libs,
                                             java.util.List<String> androidxJars, File genDir, int minSdk) {
        try {
            MessageDigest md = MessageDigest.getInstance("SHA-1");
            java.util.List<String> js = new java.util.ArrayList<>();
            if (javaSources != null) {
                for (int i = 0; i < javaSources.length(); i++) {
                    JSONObject j = javaSources.getJSONObject(i);
                    js.add(j.optString("path", "") + "\u0001" + j.optString("code", ""));
                }
            }
            java.util.Collections.sort(js);
            for (String s : js) md.update(s.getBytes(StandardCharsets.UTF_8));
            java.util.List<String> rs = new java.util.ArrayList<>();
            if (resFiles != null) {
                for (int i = 0; i < resFiles.length(); i++) {
                    JSONObject rf = resFiles.getJSONObject(i);
                    String b64 = rf.optString("base64", "");
                    byte[] rb = b64.isEmpty() ? null
                            : android.util.Base64.decode(b64, android.util.Base64.NO_WRAP);
                    rs.add(rf.optString("path", "") + "\u0001"
                            + (rb != null ? hexSha1(rb) : rf.optString("text", ""))); // M480：res 内容进指纹
                }
            }
            java.util.Collections.sort(rs);
            for (String s : rs) md.update(s.getBytes(StandardCharsets.UTF_8));
            // M480：libs 内容（aar/jar 内容变 → 指纹变 → 强制重编，杜绝「换 aar 版本漏编译」）
            java.util.List<String> libsSig = new java.util.ArrayList<>();
            if (libs != null) {
                for (int i = 0; i < libs.length(); i++) {
                    JSONObject lj = libs.optJSONObject(i);
                    if (lj == null) continue;
                    String b64 = lj.optString("base64", "");
                    if (b64.isEmpty()) continue;
                    byte[] lb = Base64.decode(b64, Base64.NO_WRAP);
                    libsSig.add(lj.optString("path", "") + "\u0001" + hexSha1(lb));
                }
            }
            java.util.Collections.sort(libsSig);
            for (String s : libsSig) md.update(s.getBytes(StandardCharsets.UTF_8));
            // M480：内置 androidx 插件包（assets 固定，但进指纹防 APK 升级后缓存串味）
            if (androidxJars != null) {
                for (String a : androidxJars) {
                    byte[] ab = readFile(new File(a));
                    if (ab != null) md.update(hexSha1(ab).getBytes(StandardCharsets.UTF_8));
                }
            }
            md.update("m560".getBytes(StandardCharsets.UTF_8)); // 版本戳：M560 注入 MultiDex.install / minSdk 进指纹
            md.update(("md|" + minSdk).getBytes(StandardCharsets.UTF_8));
            // M504（根因修）：把生成的 R.java（app R + 20 个库 R）内容纳入指纹。
            //  之前 M482 把 R 标量补成真 ID、M503c 生成库 R，但指纹不看 genDir → 直接命中旧缓存 → 新 R 没编进 dex，
            //  dex 里 R$styleable.AppCompatTheme 数组还是旧 ID，跟新 resources.arsc 对不上 → 运行时报「not AppCompat theme」。
            if (genDir != null) {
                java.util.List<String> genRs = new java.util.ArrayList<>();
                walkJava(genDir, genRs);
                java.util.Collections.sort(genRs);
                for (String gp : genRs) {
                    String gt = readUtf8(new File(gp));
                    md.update((gp + "\u0001" + (gt == null ? "" : gt)).getBytes(StandardCharsets.UTF_8));
                }
            }
            StringBuilder hex = new StringBuilder();
            for (byte b : md.digest()) hex.append(String.format("%02x", b));
            return hex.toString();
        } catch (Throwable t) {
            return "nocache";
        }
    }

    /** M480：SHA-1 十六进制（缓存指纹用，非安全场景） */
    private static String hexSha1(byte[] data) {
        try {
            MessageDigest md = MessageDigest.getInstance("SHA-1");
            byte[] d = md.digest(data == null ? new byte[0] : data);
            StringBuilder hex = new StringBuilder();
            for (byte b : d) hex.append(String.format("%02x", b));
            return hex.toString();
        } catch (Throwable t) {
            return "noshare";
        }
    }

    /** M221b：只留 mtime 最新的 keep 个 .d（.tmp 垃圾一并清） */
    private static void pruneDexCache(File cacheDir, int keep) {
        File[] fs = cacheDir.listFiles();
        if (fs == null || fs.length <= keep) return;
        java.util.List<File> ds = new java.util.ArrayList<>();
        for (File f : fs) {
            String n = f.getName();
            if (n.endsWith(".tmp")) { f.delete(); continue; }
            if (n.endsWith(".d")) ds.add(f);
        }
        if (ds.size() <= keep) return;
        java.util.Collections.sort(ds, (a, b) -> Long.compare(b.lastModified(), a.lastModified()));
        for (int i = keep; i < ds.size(); i++) ds.get(i).delete();
    }

    private static java.util.List<byte[]> readDexCache(File cacheFile) {
        if (cacheFile == null || !cacheFile.isFile()) return null;
        try (DataInputStream in = new DataInputStream(new BufferedInputStream(new FileInputStream(cacheFile)))) {
            int n = in.readInt();
            if (n <= 0 || n > 16) return null;
            java.util.List<byte[]> out = new java.util.ArrayList<>();
            long total = 0;
            for (int i = 0; i < n; i++) {
                int len = in.readInt();
                if (len < 8 || len > 12 * 1024 * 1024) return null;
                total += len;
                if (total > 40L * 1024 * 1024) return null;
                byte[] data = new byte[len];
                in.readFully(data);
                if (data[0] != 'd' || data[1] != 'e' || data[2] != 'x') return null;
                out.add(data);
            }
            return out;
        } catch (Throwable t) {
            return null;
        }
    }

    /** M221：写编译缓存（护栏口径与注入 extraDex 一致；先写 .tmp 再改名，避免半截文件） */
    private static void writeDexCache(File cacheFile, File[] dexFiles) {
        if (cacheFile == null) return;
        java.util.List<byte[]> picked = new java.util.ArrayList<>();
        long total = 0;
        if (dexFiles != null) {
            for (File df : dexFiles) {
                if (df == null || !df.isFile()) continue;
                if (!df.getName().matches("classes\\d*\\.dex")) continue;
                byte[] data = readFile(df);
                if (data == null || data.length < 8 || data.length > 12 * 1024 * 1024) continue;
                if (data[0] != 'd' || data[1] != 'e' || data[2] != 'x') continue;
                if (total + data.length > 40L * 1024 * 1024) break;
                picked.add(data);
                total += data.length;
            }
        }
        if (picked.isEmpty()) return;
        File tmp = new File(cacheFile.getParentFile(), cacheFile.getName() + ".tmp");
        try (DataOutputStream out = new DataOutputStream(new BufferedOutputStream(new FileOutputStream(tmp)))) {
            out.writeInt(picked.size());
            for (byte[] data : picked) {
                out.writeInt(data.length);
                out.write(data);
            }
            out.flush();
        } catch (Throwable t) {
            tmp.delete();
            return;
        }
        if (!tmp.renameTo(cacheFile)) {
            tmp.delete();
            try (DataOutputStream out = new DataOutputStream(new BufferedOutputStream(new FileOutputStream(cacheFile)))) {
                out.writeInt(picked.size());
                for (byte[] data : picked) { out.writeInt(data.length); out.write(data); }
                out.flush();
            } catch (Throwable ignored) { }
        }
    }

    private static void walkJava(File dir, java.util.List<String> out) {
        File[] files = dir.listFiles();
        if (files == null) return;
        for (File f : files) {
            if (f.isDirectory()) walkJava(f, out);
            else if (f.getName().endsWith(".java")) out.add(f.getAbsolutePath());
        }
    }

    private static void walkClass(File dir, java.util.List<String> out) {
        File[] files = dir.listFiles();
        if (files == null) return;
        for (File f : files) {
            if (f.isDirectory()) walkClass(f, out);
            else if (f.getName().endsWith(".class")) out.add(f.getAbsolutePath());
        }
    }

    private static byte[] readFile(File f) {
        try (FileInputStream in = new FileInputStream(f)) {
            ByteArrayOutputStream bos = new ByteArrayOutputStream();
            byte[] buf = new byte[8192];
            int n;
            while ((n = in.read(buf)) > 0) bos.write(buf, 0, n);
            return bos.toByteArray();
        } catch (IOException e) {
            return new byte[0];
        }
    }

    private static void deleteTree(File f) {
        if (f == null || !f.exists()) return;
        if (f.isDirectory()) {
            File[] children = f.listFiles();
            if (children != null) for (File c : children) deleteTree(c);
        }
        f.delete();
    }

    /** M516：源码里某个包是否已自带 BuildConfig 类（避免重复生成同名类） */
    private static boolean hasOwnBuildConfig(JSONArray javaSources, String pkgName) {
        if (javaSources == null || pkgName == null || pkgName.isEmpty()) return false;
        for (int i = 0; i < javaSources.length(); i++) {
            JSONObject s = javaSources.optJSONObject(i);
            if (s == null) continue;
            String code = s.optString("code", "");
            if (code.isEmpty() || code.indexOf("class BuildConfig") < 0) continue;
            java.util.regex.Matcher m = java.util.regex.Pattern
                    .compile("(?m)^\\s*package\\s+([\\w.]+)\\s*;").matcher(code);
            if (m.find() && pkgName.equals(m.group(1))) return true;
        }
        return false;
    }

    private static void writeUtf8(File f, String text) throws IOException {
        f.getParentFile().mkdirs();
        try (FileOutputStream fos = new FileOutputStream(f);
             OutputStreamWriter osw = new OutputStreamWriter(fos, StandardCharsets.UTF_8)) {
            osw.write(text);
        }
    }

    /** M272：按 UTF-8 读文件全文（去 BOM） */
    private static String readUtf8(File f) throws IOException {
        byte[] buf = new byte[(int) f.length()];
        try (FileInputStream fis = new FileInputStream(f)) {
            int off = 0;
            while (off < buf.length) {
                int n = fis.read(buf, off, buf.length - off);
                if (n <= 0) break;
                off += n;
            }
        }
        String s = new String(buf, StandardCharsets.UTF_8);
        if (!s.isEmpty() && s.charAt(0) == '\uFEFF') s = s.substring(1);
        return s;
    }

    private static void writeBytes(File f, byte[] data) throws IOException {
        f.getParentFile().mkdirs();
        try (FileOutputStream fos = new FileOutputStream(f)) {
            fos.write(data);
        }
    }

    /** M267：流拷贝（assets → 文件） */
    private static void copyStream(InputStream in, OutputStream out) throws IOException {
        byte[] buf = new byte[64 * 1024];
        int n;
        while ((n = in.read(buf)) > 0) out.write(buf, 0, n);
    }

    private byte[] readAssetGz(String name) {
        try {
            byte[] gz = readAssetBytes(ctx.getAssets().open(name));
            return unGzip(gz);
        } catch (Exception e) {
            return null;
        }
    }

    private static byte[] readAssetBytes(InputStream in) throws IOException {
        ByteArrayOutputStream bos = new ByteArrayOutputStream();
        byte[] buf = new byte[8192];
        int n;
        while ((n = in.read(buf)) > 0) bos.write(buf, 0, n);
        in.close();
        return bos.toByteArray();
    }

    private static byte[] unGzip(byte[] gz) {
        if (gz == null || gz.length < 2) return gz;
        try {
            GZIPInputStream gis = new GZIPInputStream(new ByteArrayInputStream(gz));
            ByteArrayOutputStream bos = new ByteArrayOutputStream();
            byte[] buf = new byte[8192];
            int n;
            while ((n = gis.read(buf)) > 0) bos.write(buf, 0, n);
            gis.close();
            return bos.toByteArray();
        } catch (Exception e) {
            return gz;
        }
    }

    private static boolean canReallyOpen(File f) {
        return f != null && f.canRead();
    }

    private static String quote(String s) {
        return JSONObject.quote(s == null ? "" : s);
    }

    private static String xmlAttr(String s) {
        return (s == null ? "" : s).replace("\"", "&quot;").replace("<", "&lt;").replace(">", "&gt;");
    }

    /** M227：校验 cache/compiler 下的文件。manifest 记录的是**解压后**路径+大小+sha256。
     *  有 manifest → 逐个比；没有 → 只查 tool1。任一不对 → 抛带文件名的 IOException。 */
    private void validateCompiler(File dir, String toolBreakReason, int toolCountExtracted) throws IOException {
        java.util.List<String[]> manifest = readCompilerManifest();
        if (manifest != null) {
            java.util.List<String> problems = new java.util.ArrayList<>();
            for (String[] e : manifest) {
                String name = e[0], wantSha = e[1], wantSizeStr = e[2], role = e[3];
                File local = new File(dir, name);
                boolean optional = "i18n".equals(role); // msgs/res 缺失不致命（M219）
                if (!local.exists()) {
                    if (optional) continue;
                    problems.add(name + "（" + role + "）缺失");
                    continue;
                }
                if (local.isDirectory()) { if (optional) continue; problems.add(name + "（" + role + "）应为文件但是目录"); continue; }
                long wantSize;
                try { wantSize = Long.parseLong(wantSizeStr); } catch (Throwable t) { wantSize = -1; }
                if (wantSize > 0 && local.length() != wantSize) {
                    problems.add(name + "（" + role + "）大小不符（期望 " + wantSize + " 实际 " + local.length() + "），可能截断");
                    continue;
                }
                if (wantSha.length() == 64) {
                    String got = sha256Hex(local);
                    if (got != null && !got.equalsIgnoreCase(wantSha)) problems.add(name + "（" + role + "）sha256 不符，文件已损坏");
                }
            }
            if (!problems.isEmpty()) {
                throw new IOException("编译器资源不完整（" + problems.size() + " 处）：" + String.join("；", problems)
                        + (toolBreakReason != null ? "；" + toolBreakReason : ""));
            }
        } else {
            File t1 = new File(dir, "tool1.bin");
            if (!t1.isFile() || t1.length() == 0) {
                throw new IOException((toolBreakReason != null ? toolBreakReason : "没找到编译器 dex（tool1.bin）")
                        + "（APK 缺 compiler 资源或旧版无 manifest，请装新版）");
            }
        }
    }

    /** 读 assets/compiler/manifest.json → [[path, sha256, size, role], …]，没有则 null */
    private java.util.List<String[]> readCompilerManifest() {
        try (InputStream in = ctx.getAssets().open("compiler/manifest.json")) {
            String text = new String(readAssetBytes(in), StandardCharsets.UTF_8);
            JSONObject o = new JSONObject(text);
            JSONArray fs = o.optJSONArray("files");
            if (fs == null) return null;
            java.util.List<String[]> out = new java.util.ArrayList<>();
            for (int i = 0; i < fs.length(); i++) {
                JSONObject f = fs.getJSONObject(i);
                out.add(new String[] { f.optString("path", ""), f.optString("sha256", ""),
                        String.valueOf(f.optLong("size", 0)), f.optString("role", "") });
            }
            return out;
        } catch (Throwable t) {
            return null;
        }
    }

    /** M227：sha256（hex 小写），读失败 → null（调用方按「无法校验」处理） */
    private static String sha256Hex(File f) {
        try {
            byte[] data = readFile(f);
            if (data == null) return null;
            MessageDigest md = MessageDigest.getInstance("SHA-256");
            StringBuilder sb = new StringBuilder();
            for (byte x : md.digest(data)) sb.append(String.format("%02x", x));
            return sb.toString();
        } catch (Throwable t) {
            return null;
        }
    }

    /** M436：从 jar 路径取 artifact 基名（appcompat-1.7.0-classes.jar → appcompat；material-1.12.0.jar → material；core-ktx-1.13.1-classes.jar → core-ktx）。
     *  去 .jar/.aar/-classes.jar 后缀 + 尾部 -数字 版本段。无法解析返回 null。 */
    private static String jarBaseName(String path) {
        if (path == null) return null;
        String name = new File(path).getName();
        if (name.endsWith("-classes.jar")) name = name.substring(0, name.length() - 12);
        else if (name.endsWith("-classes.aar")) name = name.substring(0, name.length() - 12);
        else if (name.endsWith(".jar")) name = name.substring(0, name.length() - 4);
        else if (name.endsWith(".aar")) name = name.substring(0, name.length() - 4);
        // 去尾部 -x.y.z 版本段（material-1.12.0 → material；core-ktx-1.13.1 → core-ktx）
        java.util.regex.Matcher m = java.util.regex.Pattern.compile("^(.+?)-\\d+(\\.\\d+)*$").matcher(name);
        if (m.find()) name = m.group(1);
        if (name.isEmpty()) return null;
        return name.toLowerCase();
    }

    /** M495：内置 jar 与「同名基名」的项目库之间共享的 .class 条目数。
     *  0 = 不同制品（如 ZXing core vs androidx core，零类名交集）→ 两份都进 dex；
     *  >0 = 内容真撞车（同族/同制品）→ 跳过内置版，项目版胜出 */
    private static int jarClassOverlap(String builtIn, java.util.List<String> collidingLibs) {
        java.util.Set<String> mine = zipClassNames(builtIn);
        if (mine.isEmpty()) return 0;
        int n = 0;
        for (String j : collidingLibs) {
            for (String c : zipClassNames(j)) {
                if (mine.contains(c)) n++;
            }
        }
        return n;
    }

    /** M495：列出 jar/zip 内全部 .class 条目名（读失败返回空集 → 保守按「不同制品」处理，由 D8 与最终核对兜底） */
    private static java.util.Set<String> zipClassNames(String jarPath) {
        java.util.Set<String> out = new java.util.HashSet<>();
        try (java.util.zip.ZipFile zf = new java.util.zip.ZipFile(new File(jarPath))) {
            java.util.Enumeration<? extends java.util.zip.ZipEntry> es = zf.entries();
            while (es.hasMoreElements()) {
                String n = es.nextElement().getName();
                if (n.endsWith(".class")) out.add(n);
            }
        } catch (Throwable ignored) {
        }
        return out;
    }

    /** M495：清单声明的组件类 vs 最终 dex 内容核对。
     *  返回 [硬缺失, 软缺失]：provider/receiver/application 缺 = 装完必崩（硬，中止打包）；
     *  activity/service 缺 = 只影响对应页面（软，仅警告，保住纯布局壳可用）。
     *  在 dex 字符串区搜「L<斜杠类名>;」描述符（dex 原样存类名，字节搜索即可） */
    private static String[] findMissingComponentClasses(String manifest, String pkg, java.util.List<byte[]> dexes) {
        if (manifest == null || manifest.isEmpty()) return new String[] { null, null };
        java.util.List<String> hard = new java.util.ArrayList<>();
        java.util.List<String> soft = new java.util.ArrayList<>();
        collectManifestNames(manifest, "provider", hard);
        collectManifestNames(manifest, "receiver", hard);
        collectManifestNames(manifest, "application", hard); // Application 类启动期加载，算硬
        collectManifestNames(manifest, "activity", soft);
        collectManifestNames(manifest, "service", soft);
        return new String[] { missingInDex(hard, pkg, dexes), missingInDex(soft, pkg, dexes) };
    }

    private static void collectManifestNames(String manifest, String tag, java.util.List<String> out) {
        java.util.regex.Matcher m = java.util.regex.Pattern.compile(
                "<" + tag + "\\b[^>]*?\\sandroid:name=\"([^\"]+)\"", java.util.regex.Pattern.DOTALL).matcher(manifest);
        while (m.find()) out.add(m.group(1));
    }

    /** M507：清单声明的类 vs 已定义类集合核对（类名以 dex class_defs 真定义判断，不靠字节搜字符串）。 */
    private static String missingInDex(java.util.List<String> rawNames, String pkg, java.util.List<byte[]> dexes) {
        return missingInSet(rawNames, pkg, definedClassesOf(dexes));
    }

    private static String missingInSet(java.util.List<String> rawNames, String pkg, java.util.Set<String> defined) {
        if (rawNames.isEmpty() || defined == null || defined.isEmpty()) return null;
        StringBuilder missing = new StringBuilder();
        for (String raw : rawNames) {
            String nm = raw.startsWith(".") ? pkg + raw : raw;
            if (nm.startsWith("android.") || nm.startsWith("java.") || nm.startsWith("kotlin.")) continue; // 框架类，dex 里没有也正常
            String desc = "L" + nm.replace('.', '/') + ";";
            if (!defined.contains(desc)) {
                if (missing.length() > 0) missing.append("、");
                missing.append(nm);
            }
        }
        return missing.length() == 0 ? null : missing.toString();
    }

    private static int indexOf(byte[] hay, byte[] needle, int from) {
        int limit = hay.length - needle.length;
        for (int i = from; i <= limit; i++) {
            int j = 0;
            while (j < needle.length && hay[i + j] == needle[j]) j++;
            if (j == needle.length) return i;
        }
        return -1;
    }

    // ===================== M507：打包前 dex 完整性预检 =====================

    /** M507：解析 dex 的 class_defs 表，返回「已定义类」描述符集合（形如 "Lcom/foo/Bar;"）。
     *  比「字节搜字符串」更准——只认真正定义的类，不会把「仅被代码引用但未定义」的类误判为存在。
     *  解析失败（非 dex/过短/越界）返回空集，调用方据此跳过核对（不误报）。 */
    static java.util.Set<String> definedClassesOf(java.util.List<byte[]> dexes) {
        java.util.Set<String> out = new java.util.HashSet<>();
        if (dexes == null) return out;
        for (byte[] d : dexes) collectDefinedClasses(d, out);
        return out;
    }

    private static void collectDefinedClasses(byte[] dex, java.util.Set<String> out) {
        if (dex == null || dex.length < 0x70) return;
        if (!(dex[0] == 'd' && dex[1] == 'e' && dex[2] == 'x' && dex[3] == '\n')) return;
        long stringIdsSize = u32(dex, 0x38), stringIdsOff = u32(dex, 0x3C);
        long typeIdsSize = u32(dex, 0x40), typeIdsOff = u32(dex, 0x44);
        long classDefsSize = u32(dex, 0x60), classDefsOff = u32(dex, 0x64);
        if (!fits(dex, stringIdsOff, stringIdsSize, 4)) return;
        if (!fits(dex, typeIdsOff, typeIdsSize, 4)) return;
        if (!fits(dex, classDefsOff, classDefsSize, 32)) return;
        for (int i = 0; i < classDefsSize; i++) {
            long cd = classDefsOff + (long) i * 32;
            long classIdx = u32(dex, (int) cd);
            if (classIdx < 0 || classIdx >= typeIdsSize) continue;
            long typeStr = u32(dex, (int) (typeIdsOff + classIdx * 4));
            if (typeStr < 0 || typeStr >= stringIdsSize) continue;
            long strOff = u32(dex, (int) (stringIdsOff + typeStr * 4));
            String s = mutf8At(dex, (int) strOff);
            if (s != null && s.length() > 1 && s.charAt(0) == 'L' && s.charAt(s.length() - 1) == ';') out.add(s);
        }
    }

    private static boolean fits(byte[] d, long off, long count, int unit) {
        if (off < 0 || count < 0 || off > d.length) return false;
        long end = off + count * unit;
        return end >= off && end <= d.length;
    }

    private static long u32(byte[] d, int off) {
        if (off < 0 || off + 4 > d.length) return -1;
        return (d[off] & 0xffL) | ((d[off + 1] & 0xffL) << 8) | ((d[off + 2] & 0xffL) << 16) | ((d[off + 3] & 0xffL) << 24);
    }

    /** 读 dex string_ids 指向的 MUTF-8 串（跳过 uleb128 长度前缀，读到 0 结束）。ASCII 类名足够。 */
    private static String mutf8At(byte[] d, int off) {
        if (off <= 0 || off >= d.length) return null;
        int p = off;
        while (p < d.length && (d[p] & 0x80) != 0) p++;
        p++;
        if (p >= d.length) return null;
        int start = p;
        while (p < d.length && d[p] != 0) p++;
        try {
            return new String(d, start, p - start, java.nio.charset.StandardCharsets.UTF_8);
        } catch (Throwable t) {
            return null;
        }
    }

    /** M507：打包前完整性预检核心。真编码模式下 activity/service 也是硬约束（源码就该定义它们）；
     *  布局壳模式（无 java 编译）则降为警告（壳本来就跑不了自定义页面）。
     *  另扫布局 XML 引用到的自定义 View 类。返回 false = 硬缺失，应中止打包。 */
    private static boolean precheckDexCompleteness(String manifest, String pkg, java.util.List<byte[]> dexes,
                                                   File resDir, boolean realCode, StringBuilder log) {
        java.util.Set<String> defined = definedClassesOf(dexes);
        if (defined.isEmpty()) {
            log.append("预检：dex 没解析出 class_defs，跳过完整性核对\n");
            return true;
        }
        java.util.List<String> hard = new java.util.ArrayList<>();
        java.util.List<String> soft = new java.util.ArrayList<>();
        collectManifestNames(manifest, "provider", hard);
        collectManifestNames(manifest, "receiver", hard);
        collectManifestNames(manifest, "application", hard);
        java.util.List<String> acts = new java.util.ArrayList<>();
        collectManifestNames(manifest, "activity", acts);
        collectManifestNames(manifest, "service", acts);
        if (realCode) hard.addAll(acts); else soft.addAll(acts);

        String hardMissing = missingInSet(hard, pkg, defined);
        String softMissing = missingInSet(soft, pkg, defined);
        java.util.LinkedHashMap<String, String> viewMiss = collectMissingLayoutViews(resDir, defined);

        if (hardMissing != null) {
            log.append("预检未通过：清单声明的组件类没进 dex：").append(hardMissing).append("\n");
            log.append("已中止打包——这种包装完启动必崩。常见原因：同名共享库去重误跳 androidx / 源码没收集全 / 该库没带进 libs\n");
            return false;
        }
        boolean anySoft = false;
        if (softMissing != null) {
            anySoft = true;
            log.append("预检注意：清单声明的 activity/service 未进 dex：").append(softMissing)
               .append("（布局壳模式正常；跑对应页面需编译源码后重打）\n");
        }
        if (!viewMiss.isEmpty()) {
            anySoft = true;
            StringBuilder sb = new StringBuilder();
            int k = 0;
            for (java.util.Map.Entry<String, String> e : viewMiss.entrySet()) {
                if (k++ >= 8) { sb.append(" …共 ").append(viewMiss.size()).append(" 个"); break; }
                if (k > 1) sb.append("、");
                sb.append(e.getKey()).append("（").append(e.getValue()).append("）");
            }
            log.append("预检注意：布局里用到的自定义控件类未进 dex：").append(sb)
               .append("（打开用到它们的页面会 InflateException；编译源码或把库带进 libs 后重打）\n");
        }
        if (!anySoft) {
            log.append("预检通过：清单 ").append(hard.size() + soft.size())
               .append(" 个组件类 + 布局自定义控件均在 dex 内\n");
        }
        return true;
    }

    /** M507：扫 res/layout* 目录下的 xml，收集引用的自定义 View 类（全限定标签 / view 标签的 class 属性 / fragment 标签的 class 或 android:name），
     *  返回 缺失类 -> 出处文件名 的有序表。 */
    private static java.util.LinkedHashMap<String, String> collectMissingLayoutViews(File resDir, java.util.Set<String> defined) {
        java.util.LinkedHashMap<String, String> out = new java.util.LinkedHashMap<>();
        if (resDir == null || !resDir.isDirectory()) return out;
        java.util.List<File> layouts = new java.util.ArrayList<>();
        File[] subs = resDir.listFiles();
        if (subs == null) return out;
        for (File sub : subs) {
            if (sub.isDirectory() && sub.getName().startsWith("layout")) collectXmlRec(sub, layouts, 0);
        }
        int scanned = 0;
        for (File f : layouts) {
            if (scanned++ > 3000) break;
            String text;
            try { text = readUtf8(f); } catch (Throwable t) { continue; }
            if (text == null || text.isEmpty()) continue;
            for (String c : extractViewClasses(text)) {
                if (c.indexOf('.') < 0) continue;
                if (c.startsWith("android.") || c.startsWith("java.") || c.startsWith("kotlin.") || c.startsWith("com.android.")) continue;
                String desc = "L" + c.replace('.', '/') + ";";
                if (!defined.contains(desc) && !out.containsKey(c)) out.put(c, f.getName());
            }
        }
        return out;
    }

    private static void collectXmlRec(File dir, java.util.List<File> out, int depth) {
        if (depth > 4) return;
        File[] fs = dir.listFiles();
        if (fs == null) return;
        for (File f : fs) {
            if (f.isDirectory()) collectXmlRec(f, out, depth + 1);
            else if (f.getName().endsWith(".xml")) out.add(f);
        }
    }

    /** 从一段 XML 文本里抽取「可能是类名」的标签/属性值（全限定标签、<view class>、<fragment class/android:name>）。 */
    private static java.util.Set<String> extractViewClasses(String xml) {
        java.util.Set<String> out = new java.util.LinkedHashSet<>();
        int i = 0, n = xml.length();
        while (true) {
            int lt = xml.indexOf('<', i);
            if (lt < 0) break;
            int p = lt + 1;
            if (p < n && (xml.charAt(p) == '/' || xml.charAt(p) == '!' || xml.charAt(p) == '?')) { i = p; continue; }
            int s = p;
            while (p < n && (Character.isLetterOrDigit(xml.charAt(p)) || xml.charAt(p) == '_' || xml.charAt(p) == '.' || xml.charAt(p) == ':')) p++;
            if (p <= s) { i = lt + 1; continue; }
            String tag = xml.substring(s, p);
            int gt = xml.indexOf('>', p);
            String attrs = gt > 0 ? xml.substring(p, gt) : "";
            if (tag.indexOf(':') < 0) {
                if (tag.indexOf('.') >= 0) {
                    out.add(tag);
                } else if (tag.equals("view") || tag.equals("fragment")) {
                    String cls = attrValue(attrs, "class");
                    if (cls == null) cls = attrValue(attrs, "android:name");
                    if (cls != null && cls.indexOf('.') >= 0) out.add(cls);
                }
            }
            i = (gt > 0 ? gt + 1 : n);
        }
        return out;
    }

    private static String attrValue(String attrs, String name) {
        int i = attrs.indexOf(name + "=\"");
        if (i < 0) return null;
        int v = i + name.length() + 2;
        int e = attrs.indexOf('"', v);
        if (e < 0) return null;
        return attrs.substring(v, e).trim();
    }
    // ===================== /M507 =====================

    /** M498：把清单里的 ${applicationId} 替成真实包名（AGP manifestPlaceholders 等价物）。
     *  其它 ${...}（用户自定义 manifestPlaceholders）无法推断真值，只警告提醒。 */
    private static String substituteManifestPlaceholders(String manifest, String pkg, StringBuilder log) {
        String out = manifest.replace("${applicationId}", pkg);
        if (!out.equals(manifest)) {
            log.append("清单占位符替换：${applicationId} → ").append(pkg).append("\n");
        }
        // M499：Java 正则里 \$ 是非法转义（$ 是锚点，字面量得写 \Q$\E，1.18.99 在这崩过）——改纯字符串扫描
        java.util.LinkedHashSet<String> left = new java.util.LinkedHashSet<>();
        int i = out.indexOf("${");
        while (i >= 0) {
            int j = out.indexOf("}", i + 2);
            if (j < 0) break;
            String inner = out.substring(i + 2, j);
            if (inner.matches("[A-Za-z_]\\w*")) left.add(inner);
            i = out.indexOf("${", j);
        }
        for (String n : left) {
            if (n.equals("applicationId")) continue;
            log.append("注意：清单里还有未解析的占位符 ${").append(n)
                    .append("}（工具只替 applicationId；如影响运行请把它换成真值）\n");
        }
        return out;
    }

    /** M283：D8 程序输入去重。按「文件长度 + 前 64KB 的摘要」判同内容，避免同一 jar 被两个不同
     *  名字/路径重复喂进 D8（R8 报「Type X defined multiple times」）。
     *  返回 true=已加入 d8Args，false=与已加的同内容，跳过。 */
    private static boolean addDedupedJar(java.util.List<String> d8Args, String jarPath, java.util.List<String> sigs, StringBuilder log) {
        if (jarPath == null || jarPath.isEmpty()) return false;
        File f = new File(jarPath);
        if (!f.isFile()) return false;
        try {
            long len = f.length();
            byte[] head = new byte[(int) Math.min(65536, len)];
            int read = 0;
            try (java.io.FileInputStream fis = new java.io.FileInputStream(f)) {
                while (read < head.length) {
                    int r = fis.read(head, read, head.length - read);
                    if (r < 0) break;
                    read += r;
                }
            }
            java.security.MessageDigest md = java.security.MessageDigest.getInstance("SHA-1");
            md.update(head, 0, read);
            StringBuilder hex = new StringBuilder();
            for (byte b : md.digest()) hex.append(String.format("%02x", b));
            String sig = len + ":" + hex;
            synchronized (sigs) {
                if (sigs.contains(sig)) {
                    log.append("  去重：跳过与已加 jar 同内容的 ").append(new File(jarPath).getName()).append("\n");
                    return false;
                }
                sigs.add(sig);
            }
            d8Args.add(jarPath);
            return true;
        } catch (Throwable t) {
            // 读不到就原样加入（不阻断编译），靠 make-androidx 去重做主防线
            d8Args.add(jarPath);
            return true;
        }
    }

    /** 把 zip（可能是 gzip 过的 zip）解到目录，条目路径做 ../ 防护 */
    private static void unzipToDir(byte[] data, File destDir) throws IOException {
        if (data == null || data.length == 0) return;
        byte[] zip = data;
        if (data.length >= 2 && data[0] == (byte) 0x1f && data[1] == (byte) 0x8b) zip = unGzip(data);
        java.util.zip.ZipInputStream zis = new java.util.zip.ZipInputStream(new java.io.ByteArrayInputStream(zip));
        try {
            java.util.zip.ZipEntry e;
            while ((e = zis.getNextEntry()) != null) {
                if (e.isDirectory()) continue;
                File out = new File(destDir, e.getName());
                String canon = out.getCanonicalPath();
                if (!canon.startsWith(destDir.getCanonicalPath() + File.separator) && !canon.equals(destDir.getCanonicalPath())) {
                    zis.closeEntry();
                    continue;
                }
                out.getParentFile().mkdirs();
                try (FileOutputStream fos = new FileOutputStream(out)) {
                    byte[] buf = new byte[8192];
                    int n;
                    while ((n = zis.read(buf)) > 0) fos.write(buf, 0, n);
                }
                zis.closeEntry();
            }
        } finally {
            try { zis.close(); } catch (Throwable ignored) { }
        }
    }

    private static byte[] readAll(InputStream in) throws IOException {
        ByteArrayOutputStream bos = new ByteArrayOutputStream();
        byte[] buf = new byte[8192];
        int n;
        while ((n = in.read(buf)) > 0) bos.write(buf, 0, n);
        return bos.toByteArray();
    }
}
