import { useCallback } from "react";
import { deleteEntry } from "@/lib/xml/file-ops";
import { nativeBridge } from "@/lib/xml/native-save";

/**
 * M491：运行菜单「清理 build 输出」。
 * 删除共享输出目录 /AndroidUIIDE/Project/build 里的历史 APK。
 * 构建过程不读该目录（中间产物在 App 私有缓存且每次构建先清场），删了不影响编译，下次打包自动重建。
 */
export function useCleanBuild(opts: {
  canBuild: () => boolean;
  tr: (key: string, fallback: string, vars?: Record<string, string | number>) => string;
  flashNote: (msg: string, ms?: number) => void;
}) {
  const { canBuild, tr, flashNote } = opts;
  return useCallback(() => {
    if (!canBuild()) return;
    if (!window.confirm(tr("确定清空 build 输出目录？里面是历史打包生成的 APK；不影响项目源码，下次打包会自动重建。", "Clear the build output directory? It only holds APKs from past builds. Project sources are not affected; the directory is recreated on the next build."))) return;
    const b = nativeBridge();
    const root = b?.getDefaultWorkspace?.() || "/storage/emulated/0/AndroidUIIDE/Project";
    void deleteEntry({ backend: "native", root }, "build", true).then((r) => {
      if (r.ok) flashNote(tr("已清空 build 输出目录", "Build output directory cleared"));
      else flashNote(tr("清理失败：{msg}", "Clean failed: {msg}", { msg: r.reason || tr("未知错误", "Unknown error") }));
    });
  }, [canBuild, tr, flashNote]);
}
