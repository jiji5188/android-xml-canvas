import fs from "node:fs";
const p = "D:/android-xml-canvas/repo/components/CodeEditor.tsx";
const lines = fs.readFileSync(p, "utf8").split("\n");
let s = -1, e = -1;
for (let i = 0; i < lines.length; i++) {
  if (lines[i].includes("M442") && lines[i].includes("双指") && lines[i].includes("/*")) { s = i; break; }
}
if (s >= 0) {
  for (let i = s; i < s + 8; i++) {
    if (lines[i].includes("*/")) { e = i; break; }
  }
}
if (s < 0 || e < 0) { console.error("comment block not found", s, e); process.exit(1); }
const NEW = [
  '  /* M442：双指捏合缩放代码编辑框（只缩放编辑器内文字 fontSize，不影响页面框架）',
  '   * M539：改用 touch 事件并与滚动手势解耦——滚动是原生行为，只能靠 touchmove 的',
  '   * preventDefault 拦（pointermove 拦不住）。两指先不判定，第一小段移动比「距离变化」',
  '   * 和「中点位移」：距离变化大 → 缩放（后续 preventDefault，滚不动）；中点位移大 → 滚动',
  '   * （全程不拦、不缩放）。 */',
].join("\n");
lines.splice(s, e - s + 1, NEW);
fs.writeFileSync(p, lines.join("\n"), "utf8");
console.log("replaced lines", s + 1, "-", e + 1);
