// `make docs` (DESIGN 14): docs pull code from examples/ by
// reference, never by copy. Fails on: a fenced ts/tsx/js/python block in docs/; an <include> whose file is missing,
// outside examples/, has no lang, or names a region the file does not mark; an em dash in README.md or docs/;
// an .mdx page without title and description frontmatter; a broken relative link; a page missing from meta.json.
// README.md is held to the same rule, rendered for GitHub: each ts/js/python block there sits right under a
// `<!-- region: examples/<path>#<region>[,<region>] -->` marker and must equal those regions of the example, so the
// README never shows code that `make examples` does not run.
// Fences are found indented or not, with backticks or tildes. A region must open, then close, in that order.
// Adapted from viewportai/evals scripts/check-docs.mjs.
import { existsSync, readdirSync, readFileSync } from "node:fs";
import { dirname, join, relative, sep } from "node:path";

const root = join(import.meta.dirname, "..");
const files = ["README.md"];
const walk = (dir) => {
  for (const e of readdirSync(join(root, dir), { withFileTypes: true })) {
    if (e.isDirectory()) walk(join(dir, e.name));
    else if (e.name.endsWith(".mdx") || e.name.endsWith(".md") || e.name === "meta.json") files.push(join(dir, e.name));
  }
};
if (!existsSync(join(root, "docs"))) {
  console.log("FAIL docs/ is missing");
  process.exit(1);
}
walk("docs");

/** Whether `region` opens and a later `#endregion` closes it (nested regions closed in between are skipped). */
function regionClosed(src, region) {
  return regionText(src, region) !== undefined;
}

// `// #region name` (TS) and `# region name` (Python, as ruff formats it).
const OPEN = /^\s*(?:\/\/\s*#|#\s*)region\b\s*(\S*)\s*$/;
const CLOSE = /^\s*(?:\/\/\s*#|#\s*)endregion\b/;

/** The lines of `region` (nested markers dropped), dedented; undefined when it does not open and then close. */
function regionText(src, region) {
  const lines = src.split("\n");
  const start = lines.findIndex((l) => OPEN.exec(l)?.[1] === region);
  if (start < 0) return undefined;
  let depth = 0;
  const body = [];
  for (const l of lines.slice(start + 1)) {
    if (OPEN.test(l)) {
      depth++;
      continue;
    }
    if (CLOSE.test(l)) {
      if (depth === 0) {
        const indent = Math.min(...body.filter((b) => b.trim()).map((b) => b.match(/^ */)[0].length));
        return body.map((b) => b.slice(indent)).join("\n");
      }
      depth--;
      continue;
    }
    body.push(l);
  }
  return undefined;
}

let failed = 0;
let includes = 0;
let readmeBlocks = 0;
let pages = 0;
const fail = (msg) => {
  failed++;
  console.log(`FAIL ${msg}`);
};
// An opening fence (``` or ~~~, any indent up to a list's), its info string, its body, the matching close.
const fence = /^([ \t]*)(`{3,}|~{3,})[ \t]*([\w-]*)([^\n]*)\n([\s\S]*?)^[ \t]*\2[`~]*[ \t]*$/gm;
const meta = JSON.parse(readFileSync(join(root, "docs", "meta.json"), "utf8"));
const listed = new Set(meta.pages ?? []);

for (const file of files) {
  if (file.endsWith("meta.json")) continue;
  const text = readFileSync(join(root, file), "utf8");
  if (text.includes("—")) fail(`${file}: contains an em dash`);
  if (file.endsWith(".mdx")) {
    pages++;
    if (!/^---\ntitle: .+\ndescription: .+\n(?:[\s\S]*?\n)?---\n/.test(text))
      fail(`${file}: frontmatter needs title and description`);
    const slug = relative(join(root, "docs"), join(root, file))
      .replace(/\.mdx$/, "")
      .split(sep)
      .join("/");
    if (!listed.has(slug)) fail(`${file}: not listed in docs/meta.json pages`);
  }
  const prose = text.replace(fence, "").replace(/`[^`\n]*`/g, "");
  for (const m of prose.matchAll(/\]\((?!https?:|#|mailto:)([^)\s]+)\)/g)) {
    const target = m[1].split("#")[0];
    if (target === "") continue;
    const base = join(dirname(join(root, file)), target);
    if (![base, `${base}.mdx`, join(base, "index.mdx")].some((c) => existsSync(c)))
      fail(`${file}: broken link ${m[1]}`);
  }
  for (const m of text.matchAll(fence)) {
    if (!["python", "py", "ts", "tsx", "typescript", "js", "javascript", "jsx", "mjs"].includes(m[3].toLowerCase()))
      continue;
    if (file.startsWith("docs")) {
      fail(`${file}: fenced ${m[3]} block; include it from examples/ with <include> instead`);
      continue;
    }
    // README: the block must be the regions its marker names, verbatim.
    const before = text.slice(0, m.index).trimEnd().split("\n").at(-1) ?? "";
    const marker = /^<!-- region: (examples\/[^#\s]+)#([\w,-]+) -->$/.exec(before.trim());
    if (!marker) {
      fail(`${file}: fenced ${m[3]} block without a <!-- region: examples/...#name --> marker above it`);
      continue;
    }
    readmeBlocks++;
    const abs = join(root, marker[1]);
    if (!existsSync(abs)) {
      fail(`${file}: region marker names a missing file: ${marker[1]}`);
      continue;
    }
    const src = readFileSync(abs, "utf8");
    const parts = marker[2].split(",").map((r) => regionText(src, r));
    if (parts.some((p) => p === undefined)) {
      fail(`${file}: region "${marker[2]}" not found, or not closed, in ${marker[1]}`);
      continue;
    }
    const expected = parts.join("\n\n").trim();
    const shown = m[5].trimEnd();
    if (shown !== expected) fail(`${file}: the ${m[3]} block under ${marker[1]}#${marker[2]} differs from the example`);
  }
  if (!file.startsWith("docs")) continue;
  for (const m of prose.matchAll(/<include([^>]*)>([^<]+)<\/include>/g)) {
    includes++;
    const [target, region] = m[2].trim().split("#");
    const abs = join(dirname(join(root, file)), target);
    if (!abs.startsWith(join(root, "examples") + sep)) fail(`${file}: include outside examples/: ${m[2]}`);
    else if (!existsSync(abs)) fail(`${file}: include target missing: ${m[2]}`);
    else if (region) {
      const src = readFileSync(abs, "utf8");
      if (!regionClosed(src, region))
        fail(`${file}: region "${region}" not found, or not closed after it opens, in ${target}`);
    }
    if (!/\blang="[\w-]+"/.test(m[1])) fail(`${file}: include needs lang="...": ${m[2]}`);
  }
}
for (const slug of listed)
  if (!existsSync(join(root, "docs", `${slug}.mdx`))) fail(`docs/meta.json lists ${slug}, which has no page`);
console.log(
  `${pages} pages, ${includes} includes, ${readmeBlocks} README blocks checked${failed ? `, ${failed} problems` : ", no problems"}`,
);
process.exit(failed === 0 ? 0 : 1);
