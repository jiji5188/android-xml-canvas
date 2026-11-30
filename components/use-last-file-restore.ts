// components/use-last-file-restore.ts — M477a：启动时恢复上次打开的项目+文件（仅 native）
//
// 从 XmlEditor 拆出（M408 主组件行数护栏：主文件只留挂载）。
// 修复：带 initialProject 进入（项目页点开项目）时不跑恢复——
// 旧行为是全局 last-file 恢复 effect 与 openWsProject 竞态，导致 tab 栏残留上一个项目的文件。
import { useEffect, useRef } from "react";
import { LS_KEY_LAST_FILE, lsGetJson } from "@/lib/xml/storage";
import { nativeProjectSource } from "@/lib/xml/project-browse";
import type { OpenedProject } from "@/lib/xml/project";
import type { WsProject } from "@/lib/xml/workspace";

interface LastFileRec {
  dirPath?: string | null;
  rootPath?: string | null;
  project?: string;
  rel?: string;
}

/**
 * M144：启动时恢复上次打开的项目+文件（仅 native：有绝对路径才能不经用户手势直读）。
 * 网页端目录句柄拿不到，只能让用户重新选项目，这里静默跳过。
 */
export function useLastFileRestore(
  initialProject: WsProject | null,
  activateProject: (opened: OpenedProject, preferRel?: string | null) => Promise<void>,
): void {
  const done = useRef(false);
  useEffect(() => {
    if (done.current) return;
    done.current = true;
    // M477a：带项目进入走 openWsProject，不吃全局 last-file（否则 tab 残留上个项目的文件）
    if (initialProject) return;
    const rec = lsGetJson<LastFileRec>(LS_KEY_LAST_FILE);
    if (!rec?.rel || !rec.dirPath) return;
    const src = nativeProjectSource(rec.project || "", [], rec.dirPath);
    void activateProject(
      { name: rec.project || "", source: src, dirPath: rec.dirPath ?? undefined, rootPath: rec.rootPath ?? undefined },
      rec.rel,
    );
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [activateProject]);
}
