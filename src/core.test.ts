import { expect, test } from "bun:test";
import { parseFigmaUrl } from "./fetch.ts";
import { buildTree, decodePath, type TreeNode } from "./tree.ts";

test("URL parsing", () => {
  expect(parseFigmaUrl("https://www.figma.com/design/AbC123/Name?node-id=1-2").key).toBe("AbC123");
  expect(parseFigmaUrl("https://figma.com/file/AbC123").key).toBe("AbC123");
  expect(parseFigmaUrl("https://www.figma.com/proto/AbC123/x").key).toBe("AbC123");
  expect(parseFigmaUrl("https://www.figma.com/design/AbC123/branch/BrAnCh9/x").key).toBe("BrAnCh9");
  expect(() => parseFigmaUrl("https://evil.com/design/AbC123")).toThrow();
  expect(() => parseFigmaUrl("https://www.figma.com/board/AbC123")).toThrow();
});

test("path blob decoding", () => {
  const blob = (...parts: [number, ...number[]][]) =>
    new Uint8Array(
      parts.flatMap(([command, ...coords]) => [command, ...new Uint8Array(new Float32Array(coords).buffer)]),
    );
  const bytes = blob([1, 0, 0], [2, 10, 0], [3, 10, 5, 5, 5], [4, 1, 2, 3, 4, 5, 6], [0]);
  expect(decodePath(bytes)).toBe("M0 0L10 0Q10 5 5 5C1 2 3 4 5 6Z");
  expect(decodePath(blob([1, 2, 3]), 2, 10)).toBe("M4 30");
});

const g = (localID: number) => ({ sessionID: 1, localID });
const node = (id: number, type: string, parent: number | null, position: string, extra: object = {}) => ({
  guid: g(id),
  type,
  name: `n${id}`,
  ...(parent === null ? {} : { parentIndex: { guid: g(parent), position } }),
  ...extra,
});
const path = (...ids: number[]) => ({ guids: ids.map(g) });
const text = (characters: string) => ({ textData: { characters } });

// Component 10 contains a nested instance (12) of component 20; component 30 is a swap target.
const doc = (instance: object) => [
  node(0, "DOCUMENT", null, ""),
  node(1, "CANVAS", 0, "!"),
  node(10, "SYMBOL", 1, "b"),
  node(11, "TEXT", 10, "a", { ...text("default"), overrideKey: g(111) }),
  node(12, "INSTANCE", 10, "B", {
    symbolData: { symbolID: g(20), symbolOverrides: [{ guidPath: path(21), ...text("from component") }] },
  }),
  node(20, "SYMBOL", 1, "c"),
  node(21, "TEXT", 20, "a", text("leaf")),
  node(30, "SYMBOL", 1, "d"),
  node(31, "TEXT", 30, "a", text("swapped")),
  node(40, "INSTANCE", 1, "a", { symbolData: { symbolID: g(10) }, ...instance }),
];
const expand = (instance: object) => buildTree(doc(instance), []).pages[0]!.children!;
const chars = (n: TreeNode) => n.textData.characters;

test("siblings are ordered by plain string comparison of position", () => {
  expect(expand({}).map((n) => n.id)).toEqual(["1:40", "1:10", "1:20", "1:30"]);
  // "B" < "a" by code unit (localeCompare would say otherwise)
  expect(expand({})[0]!.children!.map((n) => n.id)).toEqual(["I1:40;1:12", "I1:40;1:11"]);
});

test("nested instance expands with REST-style ids; inner overrides apply", () => {
  const [nested, label] = expand({})[0]!.children!;
  expect(nested!.children![0]!.id).toBe("I1:40;1:12;1:21");
  expect(chars(nested!.children![0]!)).toBe("from component");
  expect(chars(label!)).toBe("default");
});

test("outer overrides by guidPath (overrideKey) win, derived data applies", () => {
  const [instance] = expand({
    symbolData: {
      symbolID: g(10),
      symbolOverrides: [
        { guidPath: path(111), ...text("hello") },
        { guidPath: path(12, 21), ...text("outer") },
      ],
    },
    derivedSymbolData: [{ guidPath: path(12, 21), size: { x: 5, y: 6 } }],
  });
  const [nested, label] = instance!.children!;
  expect(chars(label!)).toBe("hello");
  expect(chars(nested!.children![0]!)).toBe("outer");
  expect(nested!.children![0]!.size).toEqual({ x: 5, y: 6 });
});

test("nested instance swap", () => {
  const [instance] = expand({
    symbolData: { symbolID: g(10), symbolOverrides: [{ guidPath: path(12), overriddenSymbolID: g(30) }] },
  });
  const nested = instance!.children![0]!;
  expect(nested.componentId).toBe("1:30");
  expect(nested.children!.map(chars)).toEqual(["swapped"]);
});

test("component properties: text and visibility", () => {
  const nodes = doc({
    componentPropAssignments: [
      { defID: g(900), value: { textValue: { characters: "from prop" } } },
      { defID: g(901), value: { boolValue: false } },
    ],
  });
  Object.assign(nodes[3]!, { componentPropRefs: [{ defID: g(900), componentPropNodeField: "TEXT_DATA" }] });
  Object.assign(nodes[4]!, { componentPropRefs: [{ defID: g(901), componentPropNodeField: "VISIBLE" }] });
  const [nested, label] = buildTree(nodes, []).pages[0]!.children![0]!.children!;
  expect(chars(label!)).toBe("from prop");
  expect(nested!.visible).toBe(false);
});

test("self-referencing component does not recurse forever", () => {
  const nodes = [...doc({}), node(13, "INSTANCE", 10, "z", { symbolData: { symbolID: g(10) } })];
  expect(() => buildTree(nodes, [])).not.toThrow();
});

test("references by guid survive serialisation", () => {
  const nodes = [...doc({}), node(50, "FRAME", 1, "z", { styleIdForFill: { guid: g(7) } })];
  const frame = buildTree(nodes, []).pages[0]!.children!.at(-1)!;
  expect(frame.styleIdForFill).toEqual({ guid: "1:7" });
  expect(frame).not.toHaveProperty("guid");
});
