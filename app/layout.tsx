import type { Metadata, Viewport } from "next";
import "./globals.css";

const BASE = process.env.NEXT_PUBLIC_BASE_PATH ?? "";

export const metadata: Metadata = {
  metadataBase: new URL(process.env.NEXT_PUBLIC_SITE_ORIGIN ?? "https://jiji5188.github.io"),
  title: "Android 可视化 UI 编辑器",
  applicationName: "Android 可视化 UI 编辑器",
  alternates: { canonical: `${BASE}/` },
  description:
    "在浏览器里可视化编辑 Android 布局 XML：拖控件、改属性、实时近似真机预览，一键导出 res 资源。",
  openGraph: {
    title: "Android 可视化 UI 编辑器",
    description: "在浏览器里可视化编辑 Android 布局 XML：拖控件、改属性、实时近似真机预览，导出 res 资源与预览图。",
    images: [`${BASE}/og.png`],
    type: "website",
  },
  twitter: { card: "summary_large_image", images: [`${BASE}/og.png`] },
};

export const viewport: Viewport = {
  width: "device-width",
  initialScale: 1,
  viewportFit: "cover",
  themeColor: "#F5F4F7",
};

export default function RootLayout({
  children,
}: Readonly<{ children: React.ReactNode }>) {
  return (
    <html lang="zh-CN" suppressHydrationWarning>
      <head>
        {/* 图标字体改用本地 material-symbols-rounded.ttf（见 globals.css 的 @font-face）。
            Roboto 不再从 Google Fonts 拉：离线/APK 壳里外网被拦，直接落系统字体。 */}
        {/* M570：最早的脚本异常捕获——必须在所有 bundle 之前执行才能抓到 hydration 崩溃。
            抓到后：console.error（→原生日志）+ 页面底部红条直接显示错误（可截图）。 */}
        <script
          dangerouslySetInnerHTML={{
            __html:
              "(function(){var shown=false;" +
              "function report(kind,msg){var text='AXVERR['+kind+']: '+msg;" +
              "try{console.error(text);}catch(e){}" +
              "try{if(!shown){shown=true;" +
              "var d=document.createElement('pre');d.id='axv-js-err';" +
              "d.style.cssText='position:fixed;left:0;right:0;bottom:0;z-index:2147483647;max-height:45%;overflow:auto;margin:0;padding:10px;background:#FFF3F2;color:#B3261E;font:11px/1.45 monospace;white-space:pre-wrap;word-break:break-all;border-top:2px solid #B3261E';" +
              "d.textContent='\\u68c0\\u6d4b\\u5230\\u811a\\u672c\\u5f02\\u5e38\\uff08\\u8bf7\\u628a\\u8fd9\\u6bb5\\u53d1\\u7ed9\\u5f00\\u53d1\\u8005\\uff09\\n'+text;" +
              "(document.body||document.documentElement).appendChild(d);}}catch(e){}}" +
              "window.addEventListener('error',function(e){var x=e.error||{};" +
              "report('error',(e.message||'')+' @'+(e.filename||'')+':'+(e.lineno||0)+':'+(e.colno||0)+(x.stack?'\\n'+x.stack:''));},true);" +
              "window.addEventListener('unhandledrejection',function(e){var r=e.reason||{};" +
              "report('rejection',r.stack||r.message||String(r));});" +
              // M571：缓存自检——统计 localStorage 占用（主日志可见）+ 自动清除损坏的 JSON 键。
              // M572：再加两件事——① 全局捕获 setItem 的 QuotaExceededError（配额满时任何
              // 裸 setItem 抛出来都会把 React 树打塔 → 白屏）② 打出 TOP5 大键，定位谁吃满的。
              "try{var P=Storage.prototype,origSet=P.setItem;" +
              "P.setItem=function(kk,vv){try{return origSet.call(this,kk,vv);}catch(e){" +
              "try{console.error('AXVLS: \u5199\u5165\u5931\u8d25('+(e&&e.name)+') '+kk+' len='+(vv==null?0:String(vv).length));}catch(_){}}};" +
              "}catch(e){}" +
              "try{var tot=0,i,k,v,bad=[],sizes=[];" +
              "for(i=0;i<localStorage.length;i++){k=localStorage.key(i);v=localStorage.getItem(k)||'';var z=k.length+v.length;tot+=z;sizes.push([k,z]);" +
              "if(k==='axv.project.v1'||k==='axv.autosave.resources'||k==='axv.autosave.icons'||k==='axv.appicon.v1'){" +
              "try{JSON.parse(v);}catch(e){bad.push(k);localStorage.removeItem(k);console.error('AXVLS: \u7f13\u5b58\u635f\u574f\u5df2\u6e05\u9664 '+k);}}}" +
              "sizes.sort(function(a,b){return b[1]-a[1];});" +
              "var top=sizes.slice(0,5).map(function(x){return x[0]+'='+Math.round(x[1]/1024)+'K';}).join(' | ');" +
              "console.error('AXVLS: \u5360\u7528 '+Math.round(tot/1024)+'KB / '+localStorage.length+' \u9879  TOP5: '+top+(bad.length?'  \u5df2\u6e05 '+bad.join(','):''));" +
              "}catch(e){console.error('AXVLS: \u4e0d\u53ef\u7528 '+e.message);}" +
              "})();",
          }}
        />
      </head>
      <body style={{ fontFamily: "Roboto, system-ui, -apple-system, sans-serif" }}>{children}</body>
    </html>
  );
}
