import fs from "node:fs";
import path from "node:path";
import { execFileSync } from "node:child_process";
import { fileURLToPath } from "node:url";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const ROOT = path.resolve(__dirname, "..");
const OUT_DIR = path.join(ROOT, "dist", "stagecraft-25d");

// Token-aware JS comment and whitespace compactor that preserves strings, template literals, and regexes.
function compactJs(source) {
  let out = "";
  let i = 0;
  const n = source.length;
  let prevNonWs = "";

  const canStartRegex = (ch) =>
    !ch || "(=,:[!&|?{};+-*%^~<>".includes(ch);

  while (i < n) {
    const ch = source[i];
    const next = source[i + 1];

    if (ch === "'" || ch === '"') {
      const quote = ch;
      out += ch;
      i++;
      while (i < n) {
        const c = source[i];
        out += c;
        i++;
        if (c === "\\" && i < n) {
          out += source[i++];
          continue;
        }
        if (c === quote) break;
      }
      prevNonWs = quote;
      continue;
    }

    if (ch === "`") {
      out += ch;
      i++;
      let exprDepth = 0;
      while (i < n) {
        const c = source[i];
        if (c === "\\" && i + 1 < n) {
          out += c + source[i + 1];
          i += 2;
          continue;
        }
        if (c === "$" && source[i + 1] === "{") {
          exprDepth++;
          out += "${";
          i += 2;
          continue;
        }
        if (c === "}" && exprDepth > 0) {
          exprDepth--;
          out += "}";
          i++;
          continue;
        }
        out += c;
        i++;
        if (c === "`" && exprDepth === 0) break;
      }
      prevNonWs = "`";
      continue;
    }

    if (ch === "/" && next === "/") {
      i += 2;
      while (i < n && source[i] !== "\n") i++;
      continue;
    }

    if (ch === "/" && next === "*") {
      i += 2;
      while (i < n && !(source[i] === "*" && source[i + 1] === "/")) i++;
      i += 2;
      continue;
    }

    if (ch === "/" && canStartRegex(prevNonWs)) {
      out += ch;
      i++;
      let inClass = false;
      while (i < n) {
        const c = source[i];
        out += c;
        i++;
        if (c === "\\" && i < n) {
          out += source[i++];
          continue;
        }
        if (c === "[") inClass = true;
        else if (c === "]") inClass = false;
        else if (c === "/" && !inClass) break;
      }
      while (i < n && /[a-z]/i.test(source[i])) out += source[i++];
      prevNonWs = "/";
      continue;
    }

    out += ch;
    if (!/\s/.test(ch)) prevNonWs = ch;
    i++;
  }

  return out
    .split(/\r?\n/)
    .map((line) => line.trim())
    .filter((line) => line.length > 0)
    .join("\n");
}

function compactCss(source) {
  return source
    .replace(/\/\*[\s\S]*?\*\//g, "")
    .replace(/\s+/g, " ")
    .replace(/\s*([{}:;,])\s*/g, "$1")
    .trim();
}

function copyTree(relDir) {
  const srcDir = path.join(ROOT, relDir);
  const dstDir = path.join(OUT_DIR, relDir);
  fs.mkdirSync(dstDir, { recursive: true });

  for (const entry of fs.readdirSync(srcDir, { withFileTypes: true })) {
    const srcPath = path.join(srcDir, entry.name);
    const dstPath = path.join(dstDir, entry.name);
    if (entry.isDirectory()) {
      copyTree(path.join(relDir, entry.name));
    } else if (entry.name.endsWith(".mjs")) {
      const compacted = compactJs(fs.readFileSync(srcPath, "utf8"));
      fs.writeFileSync(dstPath, compacted, "utf8");
      execFileSync(process.execPath, ["--check", dstPath], { stdio: "pipe" });
    } else if (entry.name.endsWith(".css")) {
      fs.writeFileSync(dstPath, compactCss(fs.readFileSync(srcPath, "utf8")), "utf8");
    } else {
      fs.copyFileSync(srcPath, dstPath);
    }
  }
}

fs.rmSync(OUT_DIR, { recursive: true, force: true });
fs.mkdirSync(OUT_DIR, { recursive: true });

for (const dir of ["scripts", "styles", "templates", "lang"]) {
  copyTree(dir);
}
for (const file of ["module.json", "README.md", "LICENSE"]) {
  const src = path.join(ROOT, file);
  if (fs.existsSync(src)) fs.copyFileSync(src, path.join(OUT_DIR, file));
}

console.log(`Built compact release package at ${OUT_DIR}`);
