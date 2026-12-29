#!/usr/bin/env bun
import { mkdir, rm } from "node:fs/promises";
import { dirname, join, resolve } from "node:path";
import { parseArgs } from "node:util";
import { decodeDocument, downloadDocument, downloadImages, fetchMeta, imageHashes, parseFigmaUrl, type Document } from "./fetch.ts";
import { outline, outlineCli } from "./outline.ts";
import { fixTextMetrics, render, variableResolver } from "./render.ts";
import { buildTokens } from "./tokens.ts";
import { buildTree, type TreeNode } from "./tree.ts";

const USAGE = `Usage: figma-export <figma-url> [-o <dir>] [options]
       figma-export node <export-dir> <node-id>     print the full JSON of one node

  -o, --out <dir>    output directory (default ./export)
      --cached       reuse raw/*.bin from a previous export instead of downloading the document
      --cookie <c>   Cookie header for private files (or env FIGMA_COOKIE)
      --no-images    skip image downloads
  -h, --help`;

export function slug(name: string): string {
  return (
    name.normalize("NFKD").replace(/\p{M}/gu, "").toLowerCase().replace(/[^\p{L}\p{N}]+/gu, "-").slice(0, 60).replace(/^-+|-+$/g, "") || "untitled"
  );
}

/** Unique within one directory: suffix with the node id on collision. */
function unique(used: Set<string>, name: string, id: string): string {
  let out = slug(name);
  if (used.has(out)) out += `-${id.replace(/[^0-9]+/g, "-")}`;
  used.add(out);
  return out;
}

const isFrame = (n: TreeNode) => ["FRAME", "SYMBOL", "INSTANCE"].includes(n.type);

async function findCached(out: string, key: string) {
  for await (const file of new Bun.Glob("*/file.json").scan({ cwd: out, onlyFiles: true })) {
    const info = await Bun.file(join(out, file)).json();
    if (info.key === key) return { dir: join(out, dirname(file)), info };
  }
  throw new Error(`--cached: no previous export of ${key} in ${out}`);
}

async function main() {
  if (process.argv[2] === "node") return outlineCli(process.argv.slice(2));
  const { values, positionals } = parseArgs({
    allowPositionals: true,
    options: {
      out: { type: "string", short: "o", default: "export" },
      cached: { type: "boolean" },
      cookie: { type: "string" },
      "no-images": { type: "boolean" },
      help: { type: "boolean", short: "h" },
    },
  });
  if (values.help || positionals.length !== 1) {
    console.log(USAGE);
    process.exit(values.help ? 0 : 1);
  }
  const source = positionals[0]!;
  const { key } = parseFigmaUrl(source);
  const cookie = values.cookie ?? process.env.FIGMA_COOKIE;
  const out = resolve(values.out!);
  const write = async (path: string, data: string | Uint8Array) => Bun.write(join(dir, path), data);

  let dir: string, name: string, updatedAt: string | undefined, doc: Document;
  if (values.cached) {
    const cached = await findCached(out, key);
    ({ dir } = cached);
    ({ name, updated_at: updatedAt } = cached.info);
    const raw = (f: string) => Bun.file(join(dir, "raw", f)).bytes();
    doc = { version: cached.info.version, schema: await raw("schema.bin"), message: await raw("message.bin") };
    console.log(`Using cached document: ${name}`);
  } else {
    const meta = await fetchMeta(key, cookie);
    ({ name, updated_at: updatedAt } = meta);
    dir = join(out, slug(name));
    console.log(`Downloading "${name}"...`);
    doc = await downloadDocument(key, cookie);
    await mkdir(join(dir, "raw"), { recursive: true });
    await write("raw/schema.bin", doc.schema);
    await write("raw/message.bin", doc.message);
  }
  const { nodeChanges, blobs } = decodeDocument(doc.schema, doc.message);
  console.log(`  ${nodeChanges.length} nodes, ${blobs.length} blobs`);

  for (const [path, content] of Object.entries(buildTokens(nodeChanges))) await write(path, content);

  const hashes = imageHashes(nodeChanges);
  let images = new Map<string, string>();
  let failed: { hash: string; error: string }[] = [];
  const wanted = values["no-images"] ? [] : hashes; // [] still picks up files already on disk
  if (wanted.length) console.log(`Fetching ${wanted.length} images...`);
  ({ files: images, failed } = await downloadImages(key, wanted, join(dir, "assets/images"), cookie, (done) => {
    if (done % 50 === 0 || done === wanted.length) console.log(`  ${done}/${wanted.length}`);
  }));

  console.log("Resolving tree...");
  const { pages, glyphs, stats } = buildTree(nodeChanges, blobs, images);
  await rm(join(dir, "pages"), { recursive: true, force: true });
  await write("assets/glyphs.json", JSON.stringify(glyphs));

  // Values baked on nodes can be stale where a variable mode applies (dark sections, mobile type scale):
  // re-resolve bound colours per mode and take text metrics from Figma's computed layout.
  const applyVariables = variableResolver(nodeChanges);
  const fixText = (n: TreeNode) => {
    if (n.type === "TEXT") fixTextMetrics(n);
    n.children?.forEach(fixText);
  };
  for (const page of pages) {
    applyVariables(page);
    fixText(page);
  }

  const pageSlugs = new Set<string>();
  const index: any[] = [];
  let frameCount = 0;
  for (const page of pages) {
    const pageSlug = unique(pageSlugs, page.name ?? "", page.id);
    const frames: any[] = [];
    const loose: TreeNode[] = [];
    const used = new Map<string, Set<string>>();
    const writeFrames = async (nodes: TreeNode[], sections: string[]) => {
      const folder = ["pages", pageSlug, ...sections].join("/");
      let names = used.get(folder);
      if (!names) used.set(folder, (names = new Set(["_loose"])));
      for (const node of nodes) {
        if (node.type === "SECTION") {
          const sub = unique(names, node.name ?? "", node.id);
          await writeFrames(node.children ?? [], [...sections, sub]);
        } else if (isFrame(node)) {
          const path = `${folder}/${unique(names, node.name ?? "", node.id)}.json`;
          await write(path, JSON.stringify(node));
          frames.push({ id: node.id, name: node.name, type: node.type, path, width: node.size?.x, height: node.size?.y });
        } else loose.push(node);
      }
    };
    await writeFrames(page.children ?? [], []);
    if (loose.length) await write(`pages/${pageSlug}/_loose.json`, JSON.stringify(loose));
    frameCount += frames.length;
    index.push({
      id: page.id,
      name: page.name,
      slug: pageSlug,
      internal: page.internalOnly || undefined,
      backgroundColor: page.backgroundColor,
      loose: loose.length ? `pages/${pageSlug}/_loose.json` : undefined,
      frames,
    });
  }

  const counts = {
    pages: index.length,
    frames: frameCount,
    nodes: nodeChanges.length,
    expandedNodes: stats.nodes,
    instances: stats.instances,
    instancesWithMissingComponent: stats.missingSymbols,
    images: images.size,
    imagesFailed: failed.length,
  };
  await write(
    "file.json",
    JSON.stringify(
      { name, key, version: doc.version, updated_at: updatedAt, source, exported_at: new Date().toISOString(), pages: index, counts, failedImages: failed },
      null,
      2,
    ),
  );

  console.log("Rendering HTML and SVG...");
  const rendered = await render(dir);
  console.log("Writing outlines, component catalogue and AGENTS.md...");
  const outlined = await outline(dir);
  const warnings = [...rendered.warnings, ...outlined.warnings];
  await write("warnings.txt", warnings.join("\n") + "\n");

  console.log(
    `\nDone: ${counts.pages} pages, ${counts.frames} frames, ${counts.nodes} nodes (${counts.expandedNodes} after expansion)\n` +
      `Images: ${values["no-images"] ? "skipped" : `${images.size} ok, ${failed.length} failed`}\n` +
      (stats.missingSymbols ? `Warning: ${stats.missingSymbols} instances use a component that is not in the file (partial content).\n` : "") +
      (stats.unmatchedOverrides ? `Note: ignored ${stats.unmatchedOverrides} stale overrides (their layer no longer exists); scaled ${stats.scaledGeometry} geometries.\n` : "") +
      `${rendered.html} HTML renders, ${rendered.svg} SVG assets, ${outlined.outlines} outlines, ${outlined.components} components\n` +
      `${warnings.length} kinds of approximation, listed in warnings.txt\n` +
      `Output: ${dir} (start with AGENTS.md)`,
  );
  for (const f of failed) console.error(`  failed image ${f.hash}: ${f.error}`);
}

if (import.meta.main)
  main().catch((e) => {
    console.error(`Error: ${e.message}`);
    process.exit(1);
  });
