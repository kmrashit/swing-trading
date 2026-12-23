import { existsSync, mkdirSync, readdirSync, readFileSync, statSync, writeFileSync } from "node:fs";
import { dirname, relative, resolve } from "node:path";
import { DATA_DIR, PROJECT_ROOT } from "./common.ts";

export interface CodeSymbol {
  name: string;
  kind: "function" | "class" | "interface" | "type" | "const" | "enum";
  file: string;
  line: number;
  exported: boolean;
}

export interface CodeFileNode {
  path: string;
  lines: number;
  bytes: number;
  imports: string[];
  importedBy: string[];
  exports: string[];
  symbolCount: number;
}

export interface CodeGraph {
  generatedAt: string;
  root: string;
  fileCount: number;
  symbolCount: number;
  edgeCount: number;
  files: Record<string, CodeFileNode>;
  symbols: CodeSymbol[];
}

export const DEFAULT_CODEGRAPH_PATH = resolve(DATA_DIR, "codegraph.json");

const INCLUDE_DIRS = ["scripts", "tests", ".agents/skills"];
const CODE_EXTS = new Set([".ts", ".tsx", ".js", ".mjs", ".cjs"]);
const SKIP_DIRS = new Set(["node_modules", ".git", "logs", "data", "dist", "coverage"]);

function collectFiles(dir: string, out: string[]): void {
  if (!existsSync(dir)) return;
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    if (SKIP_DIRS.has(entry.name)) continue;
    const full = resolve(dir, entry.name);
    if (entry.isDirectory()) {
      collectFiles(full, out);
    } else if (entry.isFile()) {
      const dot = entry.name.lastIndexOf(".");
      if (dot >= 0 && CODE_EXTS.has(entry.name.slice(dot))) {
        out.push(full);
      }
    }
  }
}

function resolveRelativeImport(fromFile: string, specifier: string, knownFiles: Set<string>): string | null {
  if (!specifier.startsWith(".")) return null;
  const base = resolve(dirname(fromFile), specifier);
  const candidates = [
    base,
    `${base}.ts`,
    `${base}.js`,
    `${base}.cjs`,
    resolve(base, "index.ts"),
    resolve(base, "index.js"),
  ];
  for (const cand of candidates) {
    const rel = relative(PROJECT_ROOT, cand).replace(/\\/g, "/");
    if (knownFiles.has(rel)) return rel;
  }
  return null;
}

const DECL_RE =
  /^\s*(export\s+)?(?:async\s+)?(function|class|interface|type|const|enum)\s+([A-Za-z_][A-Za-z0-9_]*)\b/;

export function buildCodeGraph(rootDir: string = PROJECT_ROOT): CodeGraph {
  const absFiles: string[] = [];
  for (const relDir of INCLUDE_DIRS) {
    collectFiles(resolve(rootDir, relDir), absFiles);
  }
  absFiles.sort();

  const relFiles = absFiles.map((f) => relative(rootDir, f).replace(/\\/g, "/"));
  const knownFiles = new Set(relFiles);
  const transpiler = new Bun.Transpiler({ loader: "ts" });

  const files: Record<string, CodeFileNode> = {};
  const symbols: CodeSymbol[] = [];

  for (let i = 0; i < absFiles.length; i++) {
    const abs = absFiles[i];
    const rel = relFiles[i];
    const src = readFileSync(abs, "utf8");
    const lines = src.split(/\r?\n/);
    const bytes = statSync(abs).size;

    const resolvedImports = new Set<string>();
    try {
      const scanned = transpiler.scanImports(src);
      for (const imp of scanned) {
        const hit = resolveRelativeImport(abs, imp.path, knownFiles);
        if (hit) resolvedImports.add(hit);
      }
    } catch {
      // Fallback regex scan for CommonJS / unusual syntax
      const re = /(?:from|require\()\s*["'](\.[^"']+)["']/g;
      for (const m of src.matchAll(re)) {
        const hit = resolveRelativeImport(abs, m[1], knownFiles);
        if (hit) resolvedImports.add(hit);
      }
    }

    const fileExports: string[] = [];
    let fileSymbolCount = 0;

    for (let li = 0; li < lines.length; li++) {
      const m = lines[li].match(DECL_RE);
      if (!m) continue;
      const exported = Boolean(m[1]);
      const kind = m[2] as CodeSymbol["kind"];
      const name = m[3];
      // Skip local throwaway consts inside indented blocks
      if (!exported && kind === "const" && /^\s{2,}/.test(lines[li])) continue;
      symbols.push({ name, kind, file: rel, line: li + 1, exported });
      fileSymbolCount++;
      if (exported) fileExports.push(name);
    }

    files[rel] = {
      path: rel,
      lines: lines.length,
      bytes,
      imports: Array.from(resolvedImports).sort(),
      importedBy: [],
      exports: fileExports,
      symbolCount: fileSymbolCount,
    };
  }

  let edgeCount = 0;
  for (const node of Object.values(files)) {
    for (const target of node.imports) {
      if (files[target]) {
        files[target].importedBy.push(node.path);
        edgeCount++;
      }
    }
  }
  for (const node of Object.values(files)) {
    node.importedBy.sort();
  }

  return {
    generatedAt: new Date().toISOString(),
    root: rootDir,
    fileCount: Object.keys(files).length,
    symbolCount: symbols.length,
    edgeCount,
    files,
    symbols,
  };
}

export function loadOrBuildCodeGraph(
  graphPath: string = DEFAULT_CODEGRAPH_PATH,
  forceRebuild = false
): CodeGraph {
  if (!forceRebuild && existsSync(graphPath)) {
    return JSON.parse(readFileSync(graphPath, "utf8")) as CodeGraph;
  }
  const graph = buildCodeGraph(PROJECT_ROOT);
  mkdirSync(dirname(graphPath), { recursive: true });
  writeFileSync(graphPath, JSON.stringify(graph, null, 2), "utf8");
  return graph;
}

export function findSymbols(graph: CodeGraph, query: string): CodeSymbol[] {
  const q = query.trim().toLowerCase();
  if (!q) return graph.symbols.filter((s) => s.exported).slice(0, 40);
  return graph.symbols
    .filter((s) => s.name.toLowerCase().includes(q) || s.file.toLowerCase().includes(q))
    .sort((a, b) => {
      const aExact = a.name.toLowerCase() === q ? 0 : 1;
      const bExact = b.name.toLowerCase() === q ? 0 : 1;
      if (aExact !== bExact) return aExact - bExact;
      if (a.exported !== b.exported) return a.exported ? -1 : 1;
      return a.file.localeCompare(b.file) || a.line - b.line;
    });
}

export function findReferences(graph: CodeGraph, symbol: string): Array<{ file: string; line: number; text: string }> {
  const esc = symbol.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
  const re = new RegExp(`\\b${esc}\\b`);
  const hits: Array<{ file: string; line: number; text: string }> = [];
  for (const rel of Object.keys(graph.files)) {
    const abs = resolve(graph.root, rel);
    if (!existsSync(abs)) continue;
    const lines = readFileSync(abs, "utf8").split(/\r?\n/);
    for (let i = 0; i < lines.length; i++) {
      if (re.test(lines[i])) {
        hits.push({ file: rel, line: i + 1, text: lines[i].trim().slice(0, 140) });
      }
    }
  }
  return hits;
}

if (import.meta.main) {
  const [cmd = "build", ...rest] = process.argv.slice(2);
  const arg = rest.join(" ").trim();

  if (cmd === "build" || cmd === "init") {
    const t0 = performance.now();
    const graph = loadOrBuildCodeGraph(DEFAULT_CODEGRAPH_PATH, true);
    const ms = (performance.now() - t0).toFixed(1);
    console.log(
      `[codegraph] Indexed ${graph.fileCount} files, ${graph.symbolCount} symbols, ${graph.edgeCount} import edges in ${ms}ms -> ${relative(PROJECT_ROOT, DEFAULT_CODEGRAPH_PATH)}`
    );
  } else if (cmd === "find" || cmd === "symbols") {
    const graph = loadOrBuildCodeGraph();
    const matches = findSymbols(graph, arg).slice(0, 30);
    if (matches.length === 0) {
      console.log(`No symbols matching '${arg}'.`);
    } else {
      for (const s of matches) {
        console.log(`${s.exported ? "export " : "       "}${s.kind.padEnd(9)} ${s.name.padEnd(32)} ${s.file}:${s.line}`);
      }
    }
  } else if (cmd === "deps" || cmd === "impact") {
    const graph = loadOrBuildCodeGraph();
    const key = Object.keys(graph.files).find((k) => k === arg || k.endsWith(arg));
    if (!key) {
      console.error(`File not found in graph: '${arg}'`);
      process.exit(1);
    }
    const node = graph.files[key];
    console.log(`File: ${node.path} (${node.lines} lines, ${node.exports.length} exports)`);
    console.log(`Imports (${node.imports.length}): ${node.imports.join(", ") || "none"}`);
    console.log(`Imported by (${node.importedBy.length}): ${node.importedBy.join(", ") || "none"}`);
    console.log(`Exports: ${node.exports.join(", ") || "none"}`);
  } else if (cmd === "refs") {
    if (!arg) {
      console.error("Usage: bun run scripts/codegraph.ts refs <symbol>");
      process.exit(1);
    }
    const graph = loadOrBuildCodeGraph();
    const hits = findReferences(graph, arg);
    console.log(`References to '${arg}' (${hits.length} hit(s)):`);
    for (const h of hits.slice(0, 40)) {
      console.log(`  ${h.file}:${h.line}  ${h.text}`);
    }
  } else {
    console.log("Usage: bun run scripts/codegraph.ts [build|find <q>|deps <file>|refs <symbol>]");
  }
}
