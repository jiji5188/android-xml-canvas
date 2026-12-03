import fs from "node:fs";
const pats = [/查找/, /find_replace/, /text_search/, /manage_search/, /icon: "search"/, /icon: 'search'/, /"find"/];
for (const f of ["components/CodeEditor.tsx", "components/XmlEditor.tsx", "components/ProjectPanel.tsx", "components/ProblemsDrawer.tsx"]) {
  try {
    const t = fs.readFileSync("D:/android-xml-canvas/repo/" + f, "utf8").split("\n");
    t.forEach((l, i) => {
      if (pats.some((p) => p.test(l))) console.log(`${f}:${i + 1}: ${l.trim().slice(0, 150)}`);
    });
  } catch { /* skip */ }
}
