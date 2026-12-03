"use client";

// components/use-project-lints.ts — M525：项目整体检查 hook（打开项目后台扫 Java+布局）
//
// 打开项目（projectRev 变 / aiFileIo 换）→ 后台 lintProject（分批 idle 不冻 UI）；
// 结果喂 ProblemsDrawer「问题」tab。rescanNow() 强制重扫，cancel() 中途叫停。
// R 表（javaResEnv/xmlResEnv）随编辑抖 → 走 ref，只让 aiFileIo/projectRev 触发自动扫，
// 避免「边打字边重启全扫」。opts 在 hook 内组装（XmlEditor 调用点保持 3 行，M408 行数护栏）。

import { useCallback, useEffect, useRef, useState } from "react";
import { lintProject, type ProjectLintResult } from "@/lib/xml/project-lint";
import type { AiFileIo } from "@/lib/xml/ai-tools";
import type { JavaResEnv } from "@/lib/xml/java-res-env";
import type { XmlResEnv } from "@/lib/xml/xml-res-check";

export interface ProjectLintsState {
  result: ProjectLintResult | null;
  scanning: boolean;
  scanned: number;
}

export function useProjectLints(
  aiFileIo: AiFileIo | null,
  projectRev: number,
  deps: { javaResEnv: JavaResEnv; xmlResEnv: XmlResEnv; knownMethods: string[]; resFullReady?: boolean },
) {
  const [state, setState] = useState<ProjectLintsState>({ result: null, scanning: false, scanned: 0 });
  const cancelRef = useRef(false);
  const seqRef = useRef(0);
  const ioRef = useRef(aiFileIo);
  ioRef.current = aiFileIo;
  const depsRef = useRef(deps);
  depsRef.current = deps;

  const run = useCallback(async (force: boolean) => {
    const io = ioRef.current;
    if (!io) return;
    const d = depsRef.current;
    const seq = ++seqRef.current;
    cancelRef.current = false;
    setState((s) => ({ result: force ? null : s.result, scanning: true, scanned: 0 }));
    const res = await lintProject(io, {
      javaOpts: {
        ids: d.javaResEnv.ids,
        idTag: d.javaResEnv.idTag,
        res: {
          layout: d.javaResEnv.layout,
          string: d.javaResEnv.string,
          drawable: d.javaResEnv.drawable,
          color: d.javaResEnv.color,
          dimen: d.javaResEnv.dimen,
          mipmap: d.javaResEnv.mipmap,
          style: d.javaResEnv.style,
        },
        // M530：全量资源索引就绪才跑 R.id/R.drawable「不存在」检查（resFullReady 未传/未就绪 = 部分数据，一律跳过，防误报成百上千条）
        resKnown: d.resFullReady === true,
        knownMethods: d.knownMethods,
      },
      resEnv: d.xmlResEnv,
      onProgress: (done) => { if (seq === seqRef.current) setState((s) => ({ ...s, scanned: done })); },
      shouldCancel: () => cancelRef.current,
    });
    if (seq !== seqRef.current) return;
    setState({ result: res, scanning: false, scanned: res.scannedFiles });
  }, []);

  const runRef = useRef(run);
  runRef.current = run;

  useEffect(() => {
    if (!aiFileIo) return;
    cancelRef.current = false;
    const timer = window.setTimeout(() => void runRef.current(false), 600); // 等 res 索引先建好再扫
    return () => { window.clearTimeout(timer); };
  }, [aiFileIo, projectRev, deps.resFullReady]); // M530：全量索引就绪后重扫一次，启用 R 检查

  return { ...state, rescanNow: useCallback(() => void runRef.current(true), []), cancel: useCallback(() => { cancelRef.current = true; }, []) };
}

/** 把 hook 状态转成 ProblemsDrawer 的 projectLints 形状；无结果且无问题时返回 null（走旧视图） */
export function toDrawerPayload(s: ProjectLintsState) {
  const r = s.result;
  if (s.scanning && !r) return { byFile: [], scannedFiles: s.scanned, scanned: s.scanned, truncated: false, ms: 0, scanning: true };
  if (!r || (!s.scanning && r.issues.length === 0)) return null;
  return { byFile: r.byFile, scannedFiles: r.scannedFiles, scanned: s.scanned, truncated: r.truncated, ms: r.ms, scanning: s.scanning };
}
