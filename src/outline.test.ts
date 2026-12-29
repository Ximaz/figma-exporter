import { expect, test } from "bun:test";
import { mkdir, mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { lines, lookupNode, outline, split, variantDiff, type Block } from "./outline.ts";

const red = { r: 1, g: 0, b: 0, a: 1 };
const solid = (color: any, bound?: string) => [{ type: "SOLID", color, colorVar: bound && { value: { alias: { assetRef: { key: bound } } } } }];
const text = (id: string, characters: string, extra = {}) => ({
  id, type: "TEXT", name: id, size: { x: 50, y: 20 }, textData: { characters }, fillPaints: solid(red, "vk"), styleIdForText: { guid: "9:1" }, ...extra,
});

async function fixture() {
  const dir = await mkdtemp(join(tmpdir(), "outline-"));
  const put = (path: string, data: unknown) => Bun.write(join(dir, path), JSON.stringify(data));
  const button = {
    id: "1:1", type: "SYMBOL", name: "Button", size: { x: 100, y: 40 },
    componentPropDefs: [{ id: "5:0", name: "Label", type: "TEXT", initialValue: { textValue: { characters: "Go" } } }],
    children: [
      text("1:2", "Go", { componentPropRefs: [{ defID: "5:0", componentPropNodeField: "TEXT_DATA" }] }),
      text("1:3", "hint"),
    ],
  };
  const instance = {
    id: "2:2", type: "INSTANCE", name: "Button", size: { x: 100, y: 40 }, componentId: "1:1",
    componentPropAssignments: [{ defID: "5:0", value: { textValue: { characters: "Buy" } } }],
    children: [text("I2:2;1:2", "Buy"), text("I2:2;1:3", "changed", { fillPaints: solid(red) })],
  };
  const frame = { id: "2:1", type: "FRAME", name: "Page", size: { x: 400, y: 100 }, stackMode: "VERTICAL", stackSpacing: 8, children: [instance] };
  await mkdir(join(dir, "pages/p"), { recursive: true });
  await put("pages/p/button.json", button);
  await put("pages/p/page.json", frame);
  await put("tokens/variables.json", { collections: [{ name: "C", slug: "c", modes: [], variables: [{ id: "8:1", key: "vk", cssName: "--brand", type: "COLOR" }] }] });
  await put("tokens/styles.json", { styles: [{ id: "9:1", key: "sk", cssName: ".text-body", type: "TEXT" }] });
  await put("file.json", {
    name: "F", pages: [{ name: "P", slug: "p", frames: [{ id: "1:1", path: "pages/p/button.json" }, { id: "2:1", path: "pages/p/page.json" }] }],
  });
  return dir;
}

test("collapses an instance, substitutes token names and keeps non-property overrides", async () => {
  const dir = await fixture();
  expect((await outline(dir)).components).toBe(1);
  const out = await Bun.file(join(dir, "outlines/p/page.jsx")).text();
  expect(out).toContain('  <Button #2:2 label="Buy" | w=100 h=40>\n');
  expect(out).toContain('    ~ "I2:2;1:3" #I2:2;1:3: color=#ff0000 text="changed"');
  expect(out).not.toContain("I2:2;1:2"); // expressed by the property
  const component = await Bun.file(join(dir, "components/button.jsx")).text();
  expect(component).toContain("class=.text-body color=var(--brand)>Go");
  expect(component).toContain("text-prop=label");
  expect((await lookupNode(dir, "I2:2;1:3")).textData.characters).toBe("changed");
  await rm(dir, { recursive: true });
});

const leaf = (id: string, name = id): Block => ({ tag: "Frame", id, name, attrs: [["bg", "#000000"]], kids: [] });

test("splits an oversized outline, recursively, keeping small children inline", () => {
  const big: Block = { ...leaf("1:0", "Big"), kids: Array.from({ length: 450 }, (_, i) => leaf(`2:${i}`)) };
  const root: Block = { ...leaf("0:1", "Root"), kids: [big, leaf("3:0")] };
  const files = new Map<string, string>();
  split(root, "outlines/root", files);
  expect([...files.keys()]).toEqual(["outlines/root/01-big.jsx", "outlines/root.jsx"]);
  expect(files.get("outlines/root.jsx")).toContain("→ outlines/root/01-big.jsx (451 lines)");
  expect(files.get("outlines/root.jsx")).toContain("#3:0");
  expect(lines(big)).toHaveLength(451);
});

test("describes a variant as a diff by layer name", () => {
  const a: Block = { ...leaf("1:0", "A"), kids: [leaf("1:1", "Icon"), leaf("1:2", "Old")] };
  const b: Block = { ...leaf("2:0", "B"), kids: [{ ...leaf("2:1", "Icon"), attrs: [["bg", "#ffffff"]] }] };
  expect(variantDiff(a, b)).toEqual(["~ ./Icon #2:1: bg=#ffffff", "- ./Old"]);
});
