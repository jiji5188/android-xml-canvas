import fs from "node:fs";
const src = fs.readFileSync("D:/android-xml-canvas/repo/components/CodeEditor.tsx", "utf8").split("\n");
const pats = [/touchstart/, /touchend/, /touchmove/, /visualViewport/, /inputmode/, /contextmenu/, /longPress|longpress|LONG_PRESS/];
src.forEach((l, i) => {
  if (pats.some((p) => p.test(l))) console.log(`${i + 1}: ${l.trim().slice(0, 140)}`);
});
