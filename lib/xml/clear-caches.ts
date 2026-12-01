// lib/xml/clear-caches.ts — M486：跨项目切换的统一清缓存入口
//
// 背景：工具里「很多数据」走缓存（res-index / R 表 / 资源树 / shape / 工作区列表 /
//  项目 meta / 图标缩略图……）。旧版只在 activateProject/openWsProject 清了一部分，
//  createNewProject 漏清 resExtras/generatedDrawables/sampleValues，各缓存也散落在不同模块、
//  没有统一入口 → 换项目后页面上还可能残留上一个项目的数据（"落下病根"）。
//
// 这里把**所有**模块级项目相关缓存收敛到一个函数里，切换/新建项目时一律调用，
//  保证"换项目 = 全量干净"。React 状态（resExtras 等）由各组件自己的 clearCrossProject 清，
//  这里只管 lib/ 下模块级 Map/Set。

import { clearResIndex } from "./res-index";
import { invalidateNativeProjectCache } from "./workspace";
import { resetLibIndexCache } from "./lib-index";
import { clearProjectBrowseCache } from "./project-browse";
import { clearShapeCache } from "./shape";

/** 清掉所有「跟项目内容相关」的模块级缓存。换项目 / 新建项目时调用。 */
export function clearAllProjectCaches(): void {
  clearResIndex();
  invalidateNativeProjectCache();
  resetLibIndexCache();
  clearProjectBrowseCache();
  clearShapeCache();
}
