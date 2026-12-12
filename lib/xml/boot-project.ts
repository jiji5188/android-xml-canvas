// lib/xml/boot-project.ts — M571：编辑器启动引导（从 localStorage 恢复项目），带缓存自愈。
// 之前这段逻辑内联在 XmlEditor 组件体里：存档数据结构异常时会把启动搞挂 → 整个编辑器白屏。
// 这里统一 try/catch：任何一步出问题就清掉自动存档，回落到示例项目，保证一定能进编辑器。
// 只动 axv 自动存档相关键，不碰签名草稿 / AI 配置等其它 localStorage 数据。

import {
  activeFile,
  createProject,
  guessFileName,
  parseProject,
  type Project,
} from "./multi-file";
import { LS_KEY_ICONS, LS_KEY_PROJECT, LS_KEY_RES, LS_KEY_XML, lsGet } from "./storage";
import { SAMPLES } from "./samples";

export interface BootState {
  project: Project;
  xml: string;
}

/** 无存档 / 存档挂掉时的兜底：示例项目 */
function fallbackBoot(): BootState {
  const raw = SAMPLES.list;
  return {
    project: createProject("我的项目", { name: guessFileName(raw), xml: raw }),
    xml: raw,
  };
}

export function bootProjectFromStorage(): BootState {
  try {
    const saved = parseProject(lsGet(LS_KEY_PROJECT));
    const raw = lsGet(LS_KEY_XML) ?? SAMPLES.list;
    if (saved) {
      const f = activeFile(saved);
      return { project: saved, xml: f?.xml ?? raw };
    }
    return {
      project: createProject("我的项目", { name: guessFileName(raw), xml: raw }),
      xml: raw,
    };
  } catch (e) {
    try {
      const ls = window.localStorage;
      for (const k of [LS_KEY_PROJECT, LS_KEY_XML, LS_KEY_RES, LS_KEY_ICONS]) ls.removeItem(k);
      console.error("AXVLS: 启动引导失败已清缓存 " + String((e as Error)?.message || e));
    } catch {
      /* ignore */
    }
    return fallbackBoot();
  }
}
