// nodeChanges (flat, as sent by Figma) -> resolved tree with instances expanded.
//
// Output node shape ("TreeNode"): every field of the Figma NodeChange under its original name, except:
//   + id            "session:local"; inside instances "I<instance>;<sublayer>[;<sublayer>]"
//   + children      TreeNode[] in z-order (first = bottom)
//   + componentId   INSTANCE only: id of the SYMBOL it was expanded from
//   + missingSymbol INSTANCE only: the component is not in the file, children are partial `stub` nodes
//   fillGeometry / strokeGeometry: [{ windingRule, path, styleID }] with `path` an SVG `d` in node-local coords
//   paint.image: { hash, name, file? } (`file` relative to the export root)
//   derivedTextData.glyphs[].blob: key into assets/glyphs.json (SVG path in em units, y up)
//   all GUIDs are "s:l" strings, byte arrays are hex, bigints are strings
//
// Instance expansion. An INSTANCE has no children: we clone its SYMBOL and apply "layers" of patches
// addressed by guidPath, innermost component first so that outer instances win:
//   [own symbolOverrides, own derivedSymbolData, ...same two for each enclosing instance]
// A path segment matches a layer's overrideKey (or guid) anywhere inside the current component;
// only nested instances consume a segment. Component properties are applied through componentPropRefs.
//
// Known limits:
//  - Components absent from the file (deleted library components) cannot be rebuilt: see missingSymbol.
//  - Variable bindings / modes are not evaluated; literal values are what Figma had baked in.
//  - Geometry Figma did not recompute after a resize is scaled linearly (strokes then are approximate).
//  - Slot contents and repeaters are not expanded.

export type TreeNode = { id: string; type: string; name?: string; children?: TreeNode[]; [k: string]: any };

type Raw = Record<string, any>;
type Entry = { path: string[]; fields: Raw; derived: boolean };
type Layers = Entry[];

const gid = (g: any): string => (g ? `${g.sessionID}:${g.localID}` : "");
const keyOf = (n: Raw) => gid(n.overrideKey ?? n.guid);
const NONE = "4294967295:4294967295";

/** Path command blob: u8 command followed by little-endian float32 coordinates. */
export function decodePath(bytes: Uint8Array, sx = 1, sy = 1): string {
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  const commands = [["Z", 0], ["M", 1], ["L", 1], ["Q", 2], ["C", 3]] as const;
  const num = (v: number) => Math.round(v * 1e4) / 1e4;
  let out = "";
  for (let i = 0; i < bytes.length; ) {
    const command = commands[bytes[i++]!];
    if (!command) throw new Error(`unknown path command ${bytes[i - 1]}`);
    const [letter, points] = command;
    const coords: number[] = [];
    for (let p = 0; p < points; p++, i += 8) coords.push(num(view.getFloat32(i, true) * sx), num(view.getFloat32(i + 4, true) * sy));
    out += letter + coords.join(" ");
  }
  return out;
}

/** Component/instance bookkeeping that must not leak from a SYMBOL onto its instances. */
const SYMBOL_ONLY = [
  "guid", "parentIndex", "type", "name", "overrideKey", "componentKey", "sourceLibraryKey", "publishID", "publishedVersion",
  "sharedSymbolVersion", "isSymbolPublishable", "componentPropDefs", "variantPropSpecs", "componentPropRefs",
  "sectionStatusInfo", "userFacingVersion", "ancestorPathBeforeDeletion", "detachedSymbolId", "transform",
];
/** Visual properties a swapped-in component brings with it, replacing those of the previous one. */
const SWAP_RESET = [
  "fillPaints", "strokePaints", "effects", "fillGeometry", "strokeGeometry", "cornerRadius", "styleIdForFill",
  "styleIdForStrokeFill", "stackMode", "stackSpacing", "stackHorizontalPadding", "stackVerticalPadding",
  "stackPaddingRight", "stackPaddingBottom",
];

interface Built {
  raw: Raw;
  id: string;
  children: Built[];
  /** size the current fill/stroke geometry was computed for */
  fillAt?: any;
  strokeAt?: any;
  componentId?: string;
  missingSymbol?: boolean;
  stub?: boolean;
}

export interface Tree {
  /** CANVAS nodes in document order */
  pages: TreeNode[];
  /** glyph blob index -> SVG path */
  glyphs: Record<number, string>;
  stats: { nodes: number; instances: number; missingSymbols: number; unmatchedOverrides: number; scaledGeometry: number };
}

export function buildTree(nodeChanges: any[], blobs: { bytes: Uint8Array }[], images = new Map<string, string>()): Tree {
  const byId = new Map<string, Raw>();
  const childrenOf = new Map<string, Raw[]>();
  for (const n of nodeChanges) if (n.phase !== "REMOVED") byId.set(gid(n.guid), n);
  for (const n of byId.values()) {
    const parent = gid(n.parentIndex?.guid);
    if (!parent) continue;
    let list = childrenOf.get(parent);
    if (!list) childrenOf.set(parent, (list = []));
    list.push(n);
  }
  // sibling order is a plain code-unit comparison, never localeCompare
  const position = (n: Raw): string => n.parentIndex.position;
  for (const list of childrenOf.values()) list.sort((a, b) => (position(a) < position(b) ? -1 : position(a) > position(b) ? 1 : 0));

  const stats = { nodes: 0, instances: 0, missingSymbols: 0, unmatchedOverrides: 0, scaledGeometry: 0 };
  const glyphs: Record<number, string> = {};
  const propAlias = new Map<string, string>(); // variant prop def -> the component set's def
  for (const n of byId.values())
    for (const def of n.componentPropDefs ?? []) if (def.parentPropDefId) propAlias.set(gid(def.id), gid(def.parentPropDefId));
  const prop = (defId: any) => propAlias.get(gid(defId)) ?? gid(defId);

  const entries = (list: any[] | undefined, derived: boolean): Entry[] =>
    (list ?? []).map(({ guidPath, overrideLevel, guid, overrideKey, ...fields }) => ({
      path: (guidPath?.guids ?? []).map(gid),
      fields,
      derived,
    }));

  function patch(node: Built, fields: Raw) {
    const before = node.raw.componentPropAssignments;
    Object.assign(node.raw, fields);
    if (before && fields.componentPropAssignments) {
      const merged = new Map<string, any>();
      for (const a of [...before, ...fields.componentPropAssignments]) merged.set(prop(a.defID), a);
      node.raw.componentPropAssignments = [...merged.values()];
    }
    if (fields.fillGeometry) node.fillAt = node.raw.size;
    if (fields.strokeGeometry) node.strokeAt = node.raw.size;
  }

  /** Apply component properties bound to this layer. */
  function applyProps(node: Built, props: Map<string, any>, hasDerivedText: boolean) {
    for (const ref of node.raw.componentPropRefs ?? []) {
      const a = props.get(prop(ref.defID));
      if (!a || ref.isDeleted) continue;
      const value = a.value ?? {};
      const variable = a.varValue?.value ?? {};
      switch (ref.componentPropNodeField) {
        case "VISIBLE": {
          const v = value.boolValue ?? variable.boolValue;
          if (v !== undefined) node.raw.visible = v;
          break;
        }
        case "TEXT_DATA": {
          const text = value.textValue ?? variable.textDataValue;
          if (!text || text.characters === node.raw.textData?.characters) break;
          node.raw.textData = text;
          if (!hasDerivedText) delete node.raw.derivedTextData; // laid out for the old string
          break;
        }
        case "OVERRIDDEN_SYMBOL_ID": {
          const symbol = value.guidValue ?? variable.symbolIdValue?.guid;
          if (symbol && gid(symbol) !== NONE) node.raw.overriddenSymbolID = symbol;
          break;
        }
      }
    }
  }

  /**
   * Build one node and its subtree.
   * `layers`: patches in scope (paths relative to the current component), `props`: assignments in scope.
   */
  function build(source: Raw, id: string, prefix: string | undefined, layers: Layers, props: Map<string, any>, stack: Set<string>): Built {
    const node: Built = { raw: { ...source }, id, children: [], fillAt: source.size, strokeAt: source.size };
    const key = keyOf(source);
    const guid = gid(source.guid);
    const here = (e: Entry) => e.path[0] === key || e.path[0] === guid;
    stats.nodes++;

    if (source.type !== "INSTANCE") {
      const mine = prefix === undefined ? [] : layers.filter((e) => e.path.length === 1 && here(e));
      for (const e of mine) patch(node, e.fields);
      applyProps(node, props, mine.some((e) => e.fields.derivedTextData));
      node.children = (childrenOf.get(guid) ?? []).map((child) =>
        build(child, prefix === undefined ? gid(child.guid) : `${prefix};${gid(child.guid)}`, prefix, layers, props, stack),
      );
      return node;
    }

    // --- instance: first settle what targets the instance layer itself, as it may swap the component
    stats.instances++;
    const outer: Layers = [];
    const deeper: Layers = [];
    if (prefix !== undefined)
      for (const e of layers) {
        if (!here(e)) continue;
        if (e.path.length === 1) outer.push(e);
        else deeper.push({ ...e, path: e.path.slice(1) });
      }
    const original = gid(source.overriddenSymbolID ?? source.symbolData?.symbolID);
    for (const e of outer) patch(node, e.fields);
    applyProps(node, props, false);
    const symbolId = gid(node.raw.overriddenSymbolID ?? source.symbolData?.symbolID);
    const swapped = symbolId !== original;
    node.componentId = symbolId;
    const symbol = byId.get(symbolId);
    const childPrefix = prefix === undefined ? `I${id}` : id;

    const own: Layers = [
      ...entries(source.symbolData?.symbolOverrides, false),
      ...(swapped ? [] : entries(source.derivedSymbolData, true)), // derived layout of the old component is stale
    ];
    const inner: Layers = [...own, ...deeper];

    if (!symbol) {
      node.missingSymbol = true;
      stats.missingSymbols++;
      node.children = stubs([...inner, ...outer.map((e) => ({ ...e, path: e.path.slice(1) }))].filter((e) => e.path.length), childPrefix);
      return node;
    }
    if (stack.has(symbolId)) return node; // cycle guard

    const rootKey = keyOf(symbol);
    const isRoot = (e: Entry) => e.path.length === 1 && (e.path[0] === rootKey || e.path[0] === gid(symbol.guid));
    const rootProps = { ...symbol };
    for (const k of SYMBOL_ONLY) delete rootProps[k];
    const base = { ...source };
    if (swapped) for (const k of SWAP_RESET) delete base[k];
    node.raw = { ...rootProps, ...base };
    node.fillAt = base.fillGeometry ? base.size : symbol.size;
    node.strokeAt = base.strokeGeometry ? base.size : symbol.size;
    // outer patches (targeting the instance or the component root) always beat the instance's own
    for (const e of own.filter(isRoot)) patch(node, e.fields);
    for (const e of deeper.filter(isRoot)) patch(node, e.fields);
    for (const e of outer) patch(node, e.fields);
    applyProps(node, props, false);

    const scope = new Map(props);
    for (const a of node.raw.componentPropAssignments ?? []) scope.set(prop(a.defID), a);
    const rootLayers = inner.filter((e) => !isRoot(e));
    stack.add(symbolId);
    node.children = (childrenOf.get(gid(symbol.guid)) ?? []).map((child) =>
      build(child, `${childPrefix};${gid(child.guid)}`, childPrefix, rootLayers, scope, stack),
    );
    stack.delete(symbolId);
    countUnmatched(node, rootLayers);
    return node;
  }

  /** Diagnostics: override paths (from any level) whose first segment matches no layer of the component. */
  function countUnmatched(instance: Built, layers: Layers) {
    if (!layers.length) return;
    const seen = new Set<string>();
    const visit = (b: Built) => {
      const source = byId.get(b.id.slice(b.id.lastIndexOf(";") + 1));
      if (source) seen.add(keyOf(source)).add(gid(source.guid));
      if (source?.type !== "INSTANCE") b.children.forEach(visit);
    };
    instance.children.forEach(visit);
    stats.unmatchedOverrides += layers.filter((e) => e.path.length && !seen.has(e.path[0]!)).length;
  }

  /** Best effort for a component that is not in the file: whatever the overrides and derived data tell us. */
  function stubs(layers: Layers, prefix: string): Built[] {
    const groups = new Map<string, Layers>();
    for (const e of layers) {
      let group = groups.get(e.path[0]!);
      if (!group) groups.set(e.path[0]!, (group = []));
      group.push(e);
    }
    const out: Built[] = [];
    for (const [key, group] of groups) {
      const raw: Raw = {};
      for (const e of group) if (e.path.length === 1) Object.assign(raw, e.fields);
      // the root entry of the missing component only repeats the instance's own values
      if (!raw.textData && !raw.derivedTextData && !raw.fillGeometry && !raw.strokeGeometry && group.every((e) => e.path.length === 1)) continue;
      raw.type = raw.textData || raw.derivedTextData ? "TEXT" : "FRAME";
      const id = `${prefix};${key}`;
      const nested = group.filter((e) => e.path.length > 1).map((e) => ({ ...e, path: e.path.slice(1) }));
      stats.nodes++;
      out.push({ raw, id, stub: true, fillAt: raw.size, strokeAt: raw.size, children: stubs(nested, id) });
    }
    return out;
  }

  // --- serialisation ----------------------------------------------------------------------------

  const DROP = new Set([
    "parentIndex", "phase", "symbolData", "derivedSymbolData", "derivedSymbolDataLayoutVersion", "editInfo",
    "userFacingVersion", "overrideKey", "imageThumbnail", "thumbHash", "thumbHashBase64", "vectorNetworkBlob", "dataBlob",
    "parameterConsumptionMap", // duplicate of variableConsumptionMap + componentPropRefs
    "logicalIndexToCharacterOffsetMap", "derivedLines", // editor caret bookkeeping
  ]);

  function clean(value: any, key = "", scale?: [number, number]): any {
    if (typeof value === "bigint") return String(value);
    if (typeof value === "number") return Math.round(value * 1e5) / 1e5;
    if (!value || typeof value !== "object") return value;
    if (value instanceof Uint8Array) return Buffer.from(value).toString("hex");
    if (Array.isArray(value)) return value.map((v) => clean(v, key, scale));
    if ("sessionID" in value && "localID" in value && Object.keys(value).length === 2) return gid(value);
    const out: Raw = {};
    for (const k in value) if (!DROP.has(k)) out[k] = clean(value[k], k, scale);
    if (value.commandsBlob !== undefined) {
      delete out.commandsBlob;
      const bytes = blobs[value.commandsBlob]?.bytes;
      if (key === "glyphs") {
        out.blob = value.commandsBlob;
        if (bytes) glyphs[value.commandsBlob] ??= decodePath(bytes);
      } else if (bytes) out.path = decodePath(bytes, scale?.[0], scale?.[1]);
    }
    if ((key === "image" || key === "animatedImage") && out.hash && images.has(out.hash)) out.file = `assets/images/${images.get(out.hash)}`;
    return out;
  }

  function stale(at: any, size: any): [number, number] | undefined {
    if (!at || !size || !at.x || !at.y || (Math.abs(at.x - size.x) < 0.01 && Math.abs(at.y - size.y) < 0.01)) return;
    return [size.x / at.x, size.y / at.y];
  }

  function emit(b: Built): TreeNode {
    const { guid, fillGeometry, strokeGeometry, ...rest } = b.raw; // guid is replaced by id; nested references stay
    const out: Raw = { id: b.id, ...clean(rest) };
    for (const [name, geometry, at] of [["fillGeometry", fillGeometry, b.fillAt], ["strokeGeometry", strokeGeometry, b.strokeAt]] as const) {
      if (!geometry) continue;
      const scale = stale(at, b.raw.size);
      if (scale) stats.scaledGeometry++;
      out[name] = clean(geometry, name, scale);
    }
    if (b.componentId) out.componentId = b.componentId;
    if (b.missingSymbol) out.missingSymbol = true;
    if (b.stub) out.stub = true;
    if (b.children.length) out.children = b.children.map(emit);
    return out as TreeNode;
  }

  const document = [...byId.values()].find((n) => n.type === "DOCUMENT");
  const pages = (childrenOf.get(gid(document?.guid)) ?? [])
    .filter((n) => n.type === "CANVAS")
    .map((page) => emit(build(page, gid(page.guid), undefined, [], new Map(), new Set())));
  return { pages, glyphs, stats };
}
