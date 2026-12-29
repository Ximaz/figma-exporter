import { expect, test } from "bun:test";
import { fixTextMetrics, linearGradient, paintCss, SvgStore, toSvg, transformCss, variableResolver } from "./render.ts";

const identity = { m00: 1, m01: 0, m02: 0, m10: 0, m11: 1, m12: 0 };
const red = { r: 1, g: 0, b: 0, a: 1 };

test("paint -> css", () => {
  expect(paintCss({ type: "SOLID", color: red, opacity: 0.5 }, 10, 10)).toBe("linear-gradient(rgba(255,0,0,0.5),rgba(255,0,0,0.5))");
  const stops = [{ position: 0, color: red }, { position: 1, color: red }];
  // Figma's default linear gradient runs left to right
  expect(paintCss({ type: "GRADIENT_LINEAR", transform: identity, stops }, 200, 100)).toBe("linear-gradient(90deg,rgba(255,0,0,1) 0%,rgba(255,0,0,1) 100%)");
});

test("gradient math: top to bottom, with an offset", () => {
  // u = y/h - 0.5: starts in the middle of the box
  const g = linearGradient({ m00: 0, m01: 1, m02: -0.5, m10: -1, m11: 0, m12: 1 }, 200, 100);
  expect(g.angle).toBe(180);
  expect(g.percent(0)).toBeCloseTo(50);
  expect(g.percent(1)).toBeCloseTo(150);
  expect(g.p0).toEqual([100, 50]);
  expect(g.p1).toEqual([100, 150]);
});

test("transform -> css", () => {
  expect(transformCss({ ...identity, m02: 4, m12: -2.5 })).toBe("left:4px;top:-2.5px;");
  expect(transformCss({ m00: 0, m01: -1, m02: 5, m10: 1, m11: 0, m12: 6 })).toContain("transform:matrix(0,1,-1,0,5,6)");
});

const vector = (id: string) => ({
  id, type: "VECTOR", name: "arrow", size: { x: 10, y: 10 }, strokeAlign: "INSIDE",
  fillPaints: [{ type: "SOLID", color: red }],
  strokePaints: [{ type: "SOLID", color: red }],
  fillGeometry: [{ windingRule: "ODD", path: "M0 0L10 0L10 10Z" }],
  strokeGeometry: [{ windingRule: "NONZERO", path: "M-1 -1L11 -1L11 11Z" }],
});

test("svg: inside stroke is clipped to the fill, identical content is stored once", () => {
  const a = toSvg(vector("1:1"))!;
  expect(a.box).toEqual([0, 0, 10, 10]);
  expect(a.svg).toContain('fill-rule="evenodd"');
  expect(a.svg).toContain('clip-path="url(#d0)"');
  const store = new SvgStore();
  expect(store.add(a.svg, "arrow", vector("1:1"))).toBe("arrow.svg");
  expect(store.add(toSvg(vector("1:2"))!.svg, "arrow", vector("1:2"))).toBe("arrow.svg");
  expect(store.add(a.svg + " ", "arrow", vector("1:3"))).toBe("arrow-2.svg");
  expect(store.index["arrow.svg"]).toMatchObject({ uses: 2, nodeIds: ["1:1", "1:2"] });
});

test("variable colours follow the mode selected by an ancestor", () => {
  const guid = (localID: number) => ({ sessionID: 1, localID });
  const value = (mode: number, r: number) => ({ modeID: guid(mode), variableData: { value: { colorValue: { r, g: 0, b: 0, a: 1 } } } });
  const apply = variableResolver([
    { type: "VARIABLE_SET", guid: guid(1), variableSetModes: [{ id: guid(10), sortPosition: "a" }, { id: guid(11), sortPosition: "b" }] },
    { type: "VARIABLE", guid: guid(2), variableSetID: { guid: guid(1) }, variableDataValues: { entries: [value(10, 0.1), value(11, 0.2)] } },
  ]);
  const paint = () => ({ color: red, colorVar: { value: { alias: { guid: guid(2) } } } });
  const tree: any = {
    fillPaints: [paint()],
    children: [{ variableModeBySetMap: { entries: [{ variableSetID: { guid: guid(1) }, variableModeID: "1:11" }] }, fillPaints: [paint()] }],
  };
  apply(tree);
  expect(tree.fillPaints[0].color.r).toBe(0.1);
  expect(tree.children[0].fillPaints[0].color.r).toBe(0.2);
});

test("stale text metrics come from the computed layout", () => {
  const node: any = {
    fontSize: 68,
    lineHeight: { value: 76, units: "PIXELS" },
    derivedTextData: { glyphs: [{ fontSize: 32, firstCharacter: 0 }], baselines: [{ lineHeight: 40 }] },
  };
  expect(fixTextMetrics(node)).toBe(true);
  expect([node.fontSize, node.lineHeight.value]).toEqual([32, 40]);
});
