package com.jiji.axv.rt;

import android.content.Context;
import android.content.pm.ApplicationInfo;
import android.os.Build;

import java.io.File;
import java.io.FileOutputStream;
import java.io.IOException;
import java.io.InputStream;
import java.io.OutputStream;
import java.lang.reflect.Array;
import java.lang.reflect.Field;
import java.lang.reflect.Method;
import java.util.ArrayList;
import java.util.List;
import java.util.zip.ZipEntry;
import java.util.zip.ZipFile;

/**
 * M561：自适配 legacy multidex 引导（Android 5.0 以下）。
 *
 * 为什么不用 androidx.multidex：
 *   androidx 的 V14 实现只认 DexPathList.makeDexElements(ArrayList, File, ArrayList) 一种签名。
 *   原生 4.1.1 的签名是 (ArrayList, File)（两参，没有 IOException 收集表），
 *   4.2+ 才是三参；个别国产 ROM 还会用 List 版。
 *   签名不匹配时 androidx 直接抛 "MultiDex installation failed (...)" → 应用起不来。
 *   这里按 ROM 逐个试，哪种在就用哪种。
 */
public final class AxvMultiDex {

    private AxvMultiDex() {
    }

    public static void install(Context context) {
        if (Build.VERSION.SDK_INT >= 21) {
            return; // 5.0+ 自带原生 multidex，不需要也不该再打补丁
        }
        try {
            installLegacy(context);
        } catch (Throwable t) {
            throw new RuntimeException("AxvMultiDex 安装失败: " + t, t);
        }
    }

    private static void installLegacy(Context context) throws Exception {
        ApplicationInfo ai = context.getApplicationInfo();
        String apkPath = ai.sourceDir;
        File dexDir = new File(context.getCacheDir(), "axv-secondary-dex");
        if (!dexDir.isDirectory() && !dexDir.mkdirs()) {
            throw new IOException("无法创建目录 " + dexDir);
        }
        // odex 输出必须与源 dex 分目录：同目录同名会让 dalvik 把 odex 直接写到源文件上，
        // dexopt 失败时源 dex 被写成 40 字节垃圾（实测 4.1.2）。
        File optDir = new File(context.getCacheDir(), "axv-odex");
        if (!optDir.isDirectory() && !optDir.mkdirs()) {
            throw new IOException("无法创建目录 " + optDir);
        }

        ArrayList<File> secondary = extractSecondaryDex(apkPath, dexDir);
        if (secondary.isEmpty()) {
            return; // 单 dex 包，没什么可加载的
        }
        for (File f : secondary) {
            android.util.Log.i("AxvMultiDex", "dex=" + f + " len=" + f.length() + " readable=" + f.canRead());
        }

        ClassLoader loader = context.getClassLoader();
        Field pathListField = field(loader.getClass(), "pathList");
        Object pathList = pathListField.get(loader);
        Field elementsField = field(pathList.getClass(), "dexElements");
        Object[] oldElements = (Object[]) elementsField.get(pathList);

        Object[] added = makeElements(pathList, secondary, optDir);
        if (added == null || added.length == 0) {
            throw new IOException("DexPathList 无法生成 Element（未知 ROM 签名）");
        }

        Object[] merged = (Object[]) Array.newInstance(
                oldElements.getClass().getComponentType(), oldElements.length + added.length);
        System.arraycopy(oldElements, 0, merged, 0, oldElements.length);
        System.arraycopy(added, 0, merged, oldElements.length, added.length);
        elementsField.set(pathList, merged);
    }

    /** 从 APK 里解出 classes2.dex、classes3.dex… 到缓存目录（Dalvik 只能按文件路径加载）。 */
    private static ArrayList<File> extractSecondaryDex(String apkPath, File dir) throws IOException {
        ArrayList<File> out = new ArrayList<>();
        ZipFile zf = new ZipFile(apkPath);
        try {
            for (int i = 2; i <= 32; i++) {
                ZipEntry e = zf.getEntry("classes" + i + ".dex");
                if (e == null) {
                    if (i > 2) {
                        break;
                    }
                    continue;
                }
                File dst = new File(dir, "classes" + i + ".dex");
                if (!dst.isFile() || dst.length() != e.getSize()) {
                    InputStream in = zf.getInputStream(e);
                    try {
                        OutputStream os = new FileOutputStream(dst);
                        try {
                            copy(in, os);
                        } finally {
                            os.close();
                        }
                    } finally {
                        in.close();
                    }
                }
                out.add(dst);
            }
        } finally {
            zf.close();
        }
        return out;
    }

    /**
     * 各 ROM 的 DexPathList 差异很大：4.1.x 是两参 makeDexElements(ArrayList, File)，
     * 4.2+ 是三参（多一个异常收集表），个别 ROM 用 List 版。
     * 另外写 odex 到 cache 在部分 ROM 上会报 "unable to open DEX file"，
     * 所以优先传 optimizedDirectory=null（直接映射 dex，不落 odex），全部都失败再用 Element 构造。
     */
    private static Object[] makeElements(Object pathList, ArrayList<File> files, File optDir) {
        Class<?> c = pathList.getClass();
        // 先试「带优化目录」的签名：Dalvik 要先把 dex 优化成 odex，默认落 /data/dalvik-cache（普通 App 没写权限），
        // 必须传 App 自己可写的目录（cache/files 下），走 loadDex(source, odex, 0)。
        // 1) 两参 + optDir（4.1.x）
        try {
            Method m = c.getDeclaredMethod("makeDexElements", ArrayList.class, File.class);
            m.setAccessible(true);
            Object r = m.invoke(null, files, optDir);
            android.util.Log.i("AxvMultiDex", "try1(2p+dir) -> " + (r == null ? "null" : ((Object[]) r).length));
            if (r instanceof Object[] && ((Object[]) r).length > 0) {
                return (Object[]) r;
            }
        } catch (Throwable t) {
            android.util.Log.e("AxvMultiDex", "try1 fail: " + t, t);
        }
        // 2) 三参 + optDir（4.2 ~ 4.4）
        try {
            Method m = c.getDeclaredMethod("makeDexElements", ArrayList.class, File.class, ArrayList.class);
            m.setAccessible(true);
            Object r = m.invoke(null, files, optDir, new ArrayList<IOException>());
            if (r instanceof Object[] && ((Object[]) r).length > 0) {
                return (Object[]) r;
            }
        } catch (Throwable ignored) {
        }
        // 3) List 版 + optDir（个别 ROM）
        try {
            Method m = c.getDeclaredMethod("makeDexElements", List.class, File.class, List.class);
            m.setAccessible(true);
            Object r = m.invoke(null, files, optDir, new ArrayList<IOException>());
            if (r instanceof Object[] && ((Object[]) r).length > 0) {
                return (Object[]) r;
            }
        } catch (Throwable ignored) {
        }
        // 4) 两参 + null（只有 /data/dalvik-cache 可写时才成，如 root 环境）
        try {
            Method m = c.getDeclaredMethod("makeDexElements", ArrayList.class, File.class);
            m.setAccessible(true);
            Object r = m.invoke(null, files, null);
            if (r instanceof Object[] && ((Object[]) r).length > 0) {
                return (Object[]) r;
            }
        } catch (Throwable ignored) {
        }
        // 5) 兜底：自己构造 DexPathList.Element（4.1.x 构造器是 (DexFile, String)，4.4 是 (DexFile, File)）
        try {
            Class<?> elementClass = Class.forName("dalvik.system.DexPathList$Element");
            java.lang.reflect.Constructor<?> ctor = null;
            try {
                ctor = elementClass.getDeclaredConstructor(dalvik.system.DexFile.class, String.class);
            } catch (NoSuchMethodException e) {
                ctor = elementClass.getDeclaredConstructor(dalvik.system.DexFile.class, File.class);
            }
            ctor.setAccessible(true);
            Object[] array = (Object[]) Array.newInstance(elementClass, files.size());
            for (int i = 0; i < files.size(); i++) {
                File f = files.get(i);
                dalvik.system.DexFile df = new dalvik.system.DexFile(f);
                array[i] = ctor.getParameterTypes()[1] == String.class
                        ? ctor.newInstance(df, f.getPath())
                        : ctor.newInstance(df, f);
            }
            return array;
        } catch (Throwable ignored) {
        }
        return null;
    }

    private static Field field(Class<?> c, String name) throws NoSuchFieldException {
        Class<?> k = c;
        while (k != null) {
            try {
                Field f = k.getDeclaredField(name);
                f.setAccessible(true);
                return f;
            } catch (NoSuchFieldException e) {
                k = k.getSuperclass();
            }
        }
        throw new NoSuchFieldException(name + " in " + c.getName());
    }

    private static void copy(InputStream in, OutputStream out) throws IOException {
        byte[] buf = new byte[8192];
        int n;
        while ((n = in.read(buf)) > 0) {
            out.write(buf, 0, n);
        }
    }
}
