// Builds the Excalidraw editor bundle into public/editor/.
// Output file names carry content hashes so they can be cached forever; draw.html (generated
// here) is the only entry point that references them and is served with no-store.
import { cp, mkdir, rm, readdir, writeFile } from "node:fs/promises";
import path from "node:path";

const ROOT = path.resolve(import.meta.dir, "..");
const OUT = path.join(ROOT, "public", "editor");
const EXCALIDRAW_DIST = path.join(ROOT, "node_modules", "@excalidraw", "excalidraw", "dist", "prod");

await rm(OUT, { recursive: true, force: true });
await mkdir(OUT, { recursive: true });

const result = await Bun.build({
  // The drawing editor (draw.html) and the Penpot design page (design.html).
  entrypoints: [path.join(ROOT, "src", "editor", "main.jsx"), path.join(ROOT, "src", "design", "design-page.jsx")],
  outdir: OUT,
  target: "browser",
  format: "esm",
  conditions: ["production"],
  splitting: true,
  minify: true,
  sourcemap: "none",
  naming: { entry: "[name]-[hash].[ext]", chunk: "chunk-[hash].[ext]", asset: "asset-[hash].[ext]" },
  define: { "process.env.NODE_ENV": JSON.stringify("production") },
});

if (!result.success) {
  for (const log of result.logs) console.error(log);
  process.exit(1);
}

// Excalidraw loads fonts from window.EXCALIDRAW_ASSET_PATH + "fonts/..." (see config.js).
await cp(path.join(EXCALIDRAW_DIST, "fonts"), path.join(OUT, "fonts"), { recursive: true });

// Excalidraw also lists https://esm.sh/... as a fallback source for every font. The editor CSP
// blocks it (nothing leaves the server), but Chrome logs one violation per font. Point the
// fallback at our own copy instead. Fail loudly if an Excalidraw upgrade changes this code.
{
  const marker = "`https://esm.sh/${";
  let patched = 0;
  for (const output of result.outputs.filter((o) => o.path.endsWith(".js"))) {
    let source = await Bun.file(output.path).text();
    let start = source.indexOf(marker);
    while (start !== -1) {
      const end = source.indexOf("/dist/prod/`", start);
      if (end === -1) throw new Error(`unterminated esm.sh fallback in ${output.path}`);
      source = `${source.slice(0, start)}(window.location.origin+"/editor/")${source.slice(end + "/dist/prod/`".length)}`;
      patched += 1;
      start = source.indexOf(marker);
    }
    if (patched) await Bun.write(output.path, source);
  }
  if (patched !== 1) throw new Error(`expected to patch exactly 1 esm.sh font fallback, patched ${patched}`);
  const leftovers = [];
  for (const output of result.outputs.filter((o) => o.path.endsWith(".js"))) {
    if ((await Bun.file(output.path).text()).includes("esm.sh")) leftovers.push(path.basename(output.path));
  }
  if (leftovers.length) throw new Error(`esm.sh still referenced in: ${leftovers.join(", ")}`);
}

const entryFor = (name) => {
  const entries = result.outputs.filter((output) => output.kind === "entry-point" && output.path.endsWith(".js") && path.basename(output.path).startsWith(`${name}-`));
  if (entries.length !== 1) throw new Error(`expected exactly one JS entry point for ${name}, got ${entries.length}`);
  return path.basename(entries[0].path);
};
// Each entry's CSS is emitted next to it with the same name prefix (e.g. main-<hash>.css).
const cssFor = async (name) => (await readdir(OUT)).filter((file) => file.startsWith(`${name}-`) && file.endsWith(".css"));

// No inline scripts: the editor page runs under a CSP without 'unsafe-inline' for scripts.
await writeFile(path.join(OUT, "config.js"), 'window.EXCALIDRAW_ASSET_PATH = "/editor/";\n');

const page = ({ title, js, css }) => `<!doctype html>
<html lang="en">
<head>
  <meta charset="utf-8">
  <meta name="viewport" content="width=device-width, initial-scale=1">
  <title>${title} · HTML Hub</title>
${css.map((file) => `  <link rel="stylesheet" href="/editor/${file}">`).join("\n")}
  <script src="/editor/config.js"></script>
  <script type="module" src="/editor/${js}"></script>
</head>
<body>
  <div id="root"></div>
</body>
</html>
`;
const js = entryFor("main");
await writeFile(path.join(OUT, "draw.html"), page({ title: "Drawing", js, css: await cssFor("main") }));
const designJs = entryFor("design-page");
await writeFile(path.join(OUT, "design.html"), page({ title: "Design", js: designJs, css: await cssFor("design-page") }));

// The Penpot plugin code: one classic script (Penpot evaluates it in its plugin sandbox).
{
  const PLUGIN_OUT = path.join(ROOT, "public", "penpot-plugin");
  await rm(PLUGIN_OUT, { recursive: true, force: true });
  const plugin = await Bun.build({
    entrypoints: [path.join(ROOT, "src", "penpot-plugin", "plugin.js")],
    outdir: PLUGIN_OUT,
    target: "browser",
    format: "iife",
    minify: false,
    sourcemap: "none",
    naming: { entry: "[name].[ext]" },
  });
  if (!plugin.success) {
    for (const log of plugin.logs) console.error(log);
    process.exit(1);
  }
}

const size = result.outputs.reduce((sum, output) => sum + output.size, 0);
console.log(`[build-editor] ${result.outputs.length} files, ${(size / 1024 / 1024).toFixed(1)} MB JS/CSS -> public/editor (entries ${js}, ${designJs})`);
