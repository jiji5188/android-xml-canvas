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
              "})();",
          }}
        />
      </head>
      <body style={{ fontFamily: "Roboto, system-ui, -apple-system, sans-serif" }}>{children}</body>
    </html>
  );
}
