import { expect, test } from "bun:test";
import { buildTokens } from "./tokens";

const g = (localID: number) => ({ sessionID: 1, localID });
const variable = (id: number, name: string, type: string, values: [number, object][], extra = {}) => ({
  guid: g(id), type: "VARIABLE", name, key: `k${id}`, version: "1:1", variableSetID: { guid: g(1) }, variableResolvedType: type,
  variableDataValues: { entries: values.map(([m, value]) => ({ modeID: g(m), variableData: { value } })) },
  ...extra,
});

const out = buildTokens([
  { guid: g(1), type: "VARIABLE_SET", name: "Theme", variableSetModes: [{ id: g(10), name: "Light", sortPosition: "!" }, { id: g(11), name: "Dark", sortPosition: '"' }] },
  variable(2, "Color/Base White", "COLOR", [[10, { colorValue: { r: 1, g: 1, b: 1, a: 1 } }], [11, { colorValue: { r: 0, g: 0, b: 0, a: 0.5 } }]]),
  variable(3, "Color/Bg", "COLOR", [[10, { alias: { assetRef: { key: "k2", version: "1:1" } } }], [11, { alias: { guid: g(2) } }]]),
  variable(4, "color-bg", "FLOAT", [[10, { floatValue: 8 }], [11, { floatValue: 8 }]], { variableScopes: ["GAP"] }),
  variable(5, "Lost", "COLOR", [[10, { alias: { assetRef: { key: "gone" } } }]]),
  variable(6, "Removed", "COLOR", [], { phase: "REMOVED" }),
  { guid: g(20), type: "TEXT", styleType: "TEXT", name: "Heading/H1", key: "s", version: "1:1", fontSize: 32n, fontName: { family: "Inter", style: "Semi Bold" },
    lineHeight: { value: 40, units: "PIXELS" }, letterSpacing: { value: -2, units: "PERCENT" }, textCase: "UPPER" },
]);

test("variables: modes, aliases, CSS collisions", () => {
  const css = out["tokens/variables.css"]!;
  expect(css).toContain("--color-base-white: #ffffff;");
  expect(css).toMatch(/\[data-theme="dark"\] \{\n  --color-base-white: #00000080;/);
  expect(css).toContain("--theme-color-bg: var(--color-base-white);");
  expect(css).toContain("--theme-color-bg-2: 8px;");
  expect(css).not.toContain("removed");
  const vars = JSON.parse(out["tokens/variables.json"]!).collections[0].variables;
  expect(vars).toHaveLength(4);
  const bg = vars.find((v: any) => v.name === "Color/Bg");
  expect(bg.values.Dark).toEqual({ value: "#00000080", alias: { name: "Color/Base White", collection: "Theme", css: "--color-base-white" } });
  expect(vars.find((v: any) => v.name === "Lost").values.Light.alias).toEqual({ unresolved: true, key: "gone" });
  const dtcg = JSON.parse(out["tokens/tokens.json"]!).Theme;
  expect(dtcg.Color.Bg.$value).toBe("{Theme.Color.Base White}");
});

test("text style and fonts", () => {
  const css = out["tokens/styles.css"]!;
  expect(css).toContain(".text-heading-h1 {");
  for (const line of ['font-family: "Inter";', "font-size: 32px;", "font-weight: 600;", "line-height: 40px;", "letter-spacing: -0.02em;", "text-transform: uppercase;"])
    expect(css).toContain(line);
  expect(JSON.parse(out["tokens/fonts.json"]!).fonts[0]).toMatchObject({ family: "Inter", style: "Semi Bold", textStyles: 1 });
});
