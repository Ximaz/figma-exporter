// Variables, shared styles and fonts from a decoded Figma NODE_CHANGES message. Pure, no I/O.

type Obj = any;

const num = (n: Obj) => Math.round(Number(n ?? 0) * 10000) / 10000;
const hexBytes = (b: Obj) => (b instanceof Uint8Array ? Buffer.from(b).toString("hex") : b == null ? undefined : String(b));
const gid = (g: Obj) => (g ? `${g.sessionID}:${g.localID}` : "");
const toJson = (o: Obj) =>
  JSON.stringify(o, function (this: Obj, k, v) {
    const raw = this[k];
    if (raw instanceof Uint8Array) return hexBytes(raw);
    return typeof v === "bigint" ? String(v) : v;
  }, 2) + "\n";

/** CSS identifier part. Non-ASCII (accents, emoji) is legal in CSS identifiers, so it is kept. */
const slug = (s: string) =>
  String(s).toLowerCase().replace(/[^a-z0-9_\u00a1-\uffff]+/g, "-").replace(/^-+|-+$/g, "") || "unnamed";

function unique(base: string, used: Set<string>, sep = "-") {
  let name = base;
  for (let i = 2; used.has(name); i++) name = `${base}${sep}${i}`;
  used.add(name);
  return name;
}

const hex = (c: Obj, opacity = 1) => {
  const b = (x: number) => Math.round(Math.min(1, Math.max(0, x)) * 255).toString(16).padStart(2, "0");
  const a = b((c?.a ?? 1) * opacity);
  return `#${b(c?.r ?? 0)}${b(c?.g ?? 0)}${b(c?.b ?? 0)}${a === "ff" ? "" : a}`;
};

/** Lookup for Figma references: local `{guid}` or library `{assetRef:{key,version}}`. */
function index(nodes: Obj[]) {
  const map = new Map<string, Obj>();
  for (const n of nodes) {
    map.set(`g:${gid(n.guid)}`, n);
    if (!n.key) continue;
    map.set(`${n.key}@${n.version}`, n);
    // the same asset can be imported at several versions; a version-less hit is the fallback
    if (!map.has(n.key) || map.get(n.key).isSoftDeleted) map.set(n.key, n);
  }
  return (ref: Obj): Obj | undefined => {
    if (!ref) return;
    if (ref.guid) return map.get(`g:${gid(ref.guid)}`);
    const a = ref.assetRef;
    return a && (map.get(`${a.key}@${a.version}`) ?? map.get(a.key));
  };
}

// Scopes that mean a FLOAT is a length. FONT_WEIGHT, OPACITY, ALL_SCOPES and unscoped stay unitless,
// unless linked by alias to a length variable (var() would carry the unit over anyway).
const LENGTH_SCOPES = new Set([
  "WIDTH_HEIGHT", "GAP", "CORNER_RADIUS", "STROKE_FLOAT", "EFFECT_FLOAT", "FONT_SIZE",
  "LINE_HEIGHT", "LETTER_SPACING", "PARAGRAPH_SPACING", "PARAGRAPH_INDENT",
]);

function buildVariables(nodes: Obj[]) {
  const sets = nodes.filter((n) => n.type === "VARIABLE_SET");
  const vars = nodes.filter((n) => n.type === "VARIABLE");
  const findSet = index(sets);
  const findVar = index(vars);
  const order = (a: Obj, b: Obj) => ((a.sortPosition ?? "") < (b.sortPosition ?? "") ? -1 : a.sortPosition === b.sortPosition ? 0 : 1);

  const setSlugs = new Set<string>();
  const collections = sets.map((set) => ({
    set: set as Obj,
    name: String(set.name),
    slug: unique(slug(set.name), setSlugs),
    modes: [...(set.variableSetModes ?? [])].sort(order).map((m: Obj) => ({ id: gid(m.id), name: String(m.name), slug: "" })),
    vars: [] as Obj[],
  }));
  const bySet = new Map(collections.map((c) => [c.set, c]));
  const orphans = { set: undefined as Obj, name: "(missing collection)", slug: unique("orphaned", setSlugs), modes: [] as { id: string; name: string; slug: string }[], vars: [] as Obj[] };

  for (const v of vars) {
    const col = bySet.get(findSet(v.variableSetID)!) ?? orphans;
    col.vars.push(v);
    if (col === orphans)
      for (const e of v.variableDataValues?.entries ?? [])
        if (!col.modes.some((m) => m.id === gid(e.modeID))) col.modes.push({ id: gid(e.modeID), name: gid(e.modeID), slug: "" });
  }
  if (orphans.vars.length) collections.push(orphans);

  const colOf = new Map<Obj, (typeof collections)[number]>();
  const baseCount = new Map<string, number>();
  for (const c of collections) {
    const modeSlugs = new Set<string>();
    for (const m of c.modes) m.slug = unique(slug(m.name), modeSlugs);
    c.vars.sort(order);
    for (const v of c.vars) {
      colOf.set(v, c);
      baseCount.set(slug(v.name), (baseCount.get(slug(v.name)) ?? 0) + 1);
    }
  }
  const cssNames = new Map<Obj, string>();
  const usedCss = new Set<string>();
  for (const c of collections)
    for (const v of c.vars) {
      const base = slug(v.name);
      cssNames.set(v, "--" + unique(baseCount.get(base)! > 1 ? `${c.slug}-${base}` : base, usedCss));
    }

  const lengths = new Set<Obj>(vars.filter((v) => v.variableScopes?.some((s: string) => LENGTH_SCOPES.has(s))));
  const links: [Obj, Obj][] = [];
  for (const v of vars)
    for (const e of v.variableDataValues?.entries ?? []) {
      const t = findVar(e.variableData?.value?.alias);
      if (t) links.push([v, t]);
    }
  for (let grew = true; grew; ) {
    const before = lengths.size;
    for (const [a, b] of links) if (lengths.has(a) || lengths.has(b)) lengths.add(a).add(b);
    grew = lengths.size > before;
  }

  const literal = (v: Obj) => {
    if (!v) return null;
    if (v.colorValue) return hex(v.colorValue);
    if (v.floatValue !== undefined) return num(v.floatValue);
    if (v.textValue !== undefined) return String(v.textValue);
    if (v.boolValue !== undefined) return Boolean(v.boolValue);
    return null;
  };

  /** Value of `v` in mode `modeId`, following aliases. */
  function resolve(v: Obj, modeId: string, modeName: string, seen = new Set<Obj>()): { value: Obj; alias?: Obj } {
    const entries: Obj[] = v.variableDataValues?.entries ?? [];
    const entry = entries.find((e) => gid(e.modeID) === modeId) ?? entries[0];
    const data = entry?.variableData?.value;
    if (!data?.alias) return { value: literal(data) };
    const target = findVar(data.alias);
    const ref = data.alias.assetRef?.key ?? gid(data.alias.guid);
    if (!target) return { value: null, alias: { unresolved: true, key: ref } };
    const col = colOf.get(target)!;
    const alias = { name: String(target.name), collection: col.name, css: cssNames.get(target)! };
    if (seen.has(v)) return { value: null, alias: { ...alias, cycle: true } };
    seen.add(v);
    // a target in another collection has its own modes: match by name, else its default mode
    const mode = col.modes.find((m) => m.id === modeId) ?? col.modes.find((m) => m.name === modeName) ?? col.modes[0];
    return { value: resolve(target, mode?.id ?? "", modeName, seen).value, alias };
  }

  const json = collections.map((c) => ({
    name: c.name,
    slug: c.slug,
    key: c.set?.key,
    modes: c.modes.map((m) => ({ name: m.name, slug: m.slug })),
    defaultMode: c.modes[0]?.name,
    variables: c.vars.map((v) => ({
      name: String(v.name),
      id: gid(v.guid),
      key: v.key,
      type: v.variableResolvedType,
      cssName: cssNames.get(v)!,
      unit: v.variableResolvedType === "FLOAT" && lengths.has(v) ? "px" : undefined,
      deleted: v.isSoftDeleted || undefined,
      description: v.description || undefined,
      scopes: v.variableScopes ?? [],
      codeSyntax: v.codeSyntax?.entries?.length
        ? Object.fromEntries(v.codeSyntax.entries.map((e: Obj) => [e.platform, e.value]))
        : undefined,
      values: Object.fromEntries(c.modes.map((m) => [m.name, resolve(v, m.id, m.name)])),
    })),
  }));
  type Var = (typeof json)[number]["variables"][number];

  const cssValue = (v: Var, r: { value: Obj; alias?: Obj }) => {
    if (r.alias?.css && !r.alias.cycle) return `var(${r.alias.css})`;
    if (r.value === null) return null;
    if (v.type === "STRING") return JSON.stringify(r.value).replace(/\\n/g, "\\a ");
    return `${r.value}${v.unit ?? ""}`;
  };
  const block = (selector: string, vs: Var[], mode: string) => {
    const lines = vs.map((v) => {
      const r = v.values[mode]!;
      const value = cssValue(v, r);
      return value === null ? `  /* ${v.cssName}: unresolved ${r.alias?.key ?? ""} */` : `  ${v.cssName}: ${value};`;
    });
    return `${selector} {\n${lines.join("\n")}\n}\n`;
  };
  // All :root blocks first: [data-*] has the same specificity, so it must come later to win.
  const roots: string[] = [];
  const themed: string[] = [];
  for (const c of json)
    c.modes.forEach((m, i) => {
      if (!c.variables.length) return;
      if (i === 0) roots.push(`/* ${c.name.replaceAll("*/", "")} */\n` + block(":root", c.variables, m.name));
      else themed.push(block(`[data-${c.slug}="${m.slug}"]`, c.variables, m.name));
    });
  const css =
    "/* Put data-* mode attributes on <html>: aliases are var() references computed where they are declared. */\n" +
    [...roots, ...themed].join("\n");

  // W3C design tokens
  const clean = (s: string) => s.replace(/[.{}]/g, "-").replace(/^\$/, "-") || "unnamed";
  const groupNames = new Set<string>();
  const paths = new Map<string, string[]>(); // cssName -> DTCG path
  const tree: Obj = {};
  for (const c of json) {
    const root = unique(clean(c.name), groupNames);
    const prefixes = new Set<string>();
    const split = c.variables.map((v) => v.name.split("/").map(clean));
    for (const p of split) for (let i = 1; i < p.length; i++) prefixes.add(p.slice(0, i).join("/"));
    const used = new Set<string>(prefixes); // a token cannot also be a group
    c.variables.forEach((v, i) => paths.set(v.cssName, [root, ...unique(split[i]!.join("/"), used).split("/")]));
    tree[root] = {};
  }
  for (const c of json)
    for (const v of c.variables) {
      const type =
        v.type === "COLOR" ? "color"
        : v.type === "FLOAT" ? (v.unit ? "dimension" : "number")
        : v.type === "BOOLEAN" ? "boolean"
        : v.scopes.includes("FONT_FAMILY") ? "fontFamily" : "string";
      const value = (r: { value: Obj; alias?: Obj }) => {
        if (r.alias?.css && !r.alias.cycle) return `{${paths.get(r.alias.css)!.join(".")}}`;
        return r.value !== null && v.unit ? `${r.value}${v.unit}` : r.value;
      };
      const path = paths.get(v.cssName)!;
      let node = tree;
      for (const part of path.slice(0, -1)) node = node[part] ??= {};
      const others = c.modes.slice(1).map((m) => [m.name, value(v.values[m.name]!)]);
      const unresolved = Object.values(v.values).find((r) => r.alias?.unresolved)?.alias.key;
      const ext = {
        ...(others.length && { modes: Object.fromEntries(others) }),
        ...(unresolved && { unresolvedAlias: unresolved }),
      };
      node[path.at(-1)!] = {
        $type: type,
        $value: c.modes[0] ? value(v.values[c.modes[0].name]!) : null,
        ...(v.description && { $description: v.description }),
        ...(Object.keys(ext).length && { $extensions: { "com.figma": ext } }),
      };
    }

  return { json: { collections: json }, css, tokens: tree, cssNames, findVar };
}

/** Every style reference anywhere inside a node (including per-range and instance overrides). */
function walkStyleRefs(o: Obj, visit: (ref: Obj) => void) {
  if (!o || typeof o !== "object" || o instanceof Uint8Array) return;
  for (const k in o) {
    if (k.startsWith("styleIdFor") || k.startsWith("inheritFillStyleID")) visit(o[k]);
    else walkStyleRefs(o[k], visit);
  }
}

const WEIGHTS: [RegExp, number][] = [
  [/thin|hairline/, 100], [/(extra|ultra)[ -]?light/, 200], [/(semi|demi)[ -]?bold|halbfett/, 600], [/(extra|ultra)[ -]?bold/, 800],
  [/light|\blt\b/, 300], [/medium|\bmd\b/, 500], [/bold|\bbd\b/, 700], [/black|heavy/, 900], [/regular|roman|book|normal/, 400],
];
const isItalic = (style: string) => /italic|oblique|\bit\b/i.test(style);

/** Exact weights come from Figma's own layout metadata; the style name is only a fallback. */
function weightLookup(nodes: Obj[]) {
  const known = new Map<string, number>();
  for (const n of nodes)
    for (const m of n.derivedTextData?.fontMetaData ?? [])
      if (m.fontWeight) known.set(`${m.key?.family}|${m.key?.style}`, Number(m.fontWeight));
  return (family: string, style: string) =>
    known.get(`${family}|${style}`) ?? WEIGHTS.find(([re]) => re.test(style.toLowerCase()))?.[1];
}
type Weigh = ReturnType<typeof weightLookup>;

function paint(p: Obj) {
  return {
    type: p.type as string,
    visible: p.visible ?? true,
    opacity: num(p.opacity ?? 1),
    blendMode: p.blendMode,
    color: p.color ? hex(p.color, p.opacity ?? 1) : undefined,
    stops: p.stops?.map((s: Obj) => ({ position: num(s.position), color: hex(s.color, p.opacity ?? 1) })),
    transform: p.stops && p.transform ? Object.fromEntries(Object.entries(p.transform).map(([k, v]) => [k, num(v)])) : undefined,
    imageHash: hexBytes(p.image?.hash),
    imageName: p.image?.name,
    imageScaleMode: p.image ? p.imageScaleMode : undefined,
  };
}

function cssPaint(p: ReturnType<typeof paint>) {
  if (p.type === "SOLID") return p.color;
  if (!p.stops) return;
  const stops = p.stops.map((s: Obj) => `${s.color} ${num(s.position * 100)}%`).join(", ");
  if (p.type === "GRADIENT_ANGULAR") return `conic-gradient(${stops})`;
  if (p.type !== "GRADIENT_LINEAR") return `radial-gradient(${stops})`;
  // ponytail: angle only, from the inverse of the gradient transform; ignores handle offsets and aspect ratio.
  const t: Obj = p.transform ?? { m00: 1, m10: 0, m01: 0, m11: 1 };
  const sign = t.m00 * t.m11 - t.m01 * t.m10 < 0 ? -1 : 1;
  const deg = (Math.atan2(sign * t.m11, sign * t.m10) * 180) / Math.PI;
  return `linear-gradient(${num(Math.round(deg * 100) / 100)}deg, ${stops})`;
}

const unitValue = (v: Obj) => (v ? { value: num(v.value), units: v.units as string } : undefined);

function textValue(s: Obj, weigh: Weigh) {
  const { family, style, postscript } = s.fontName ?? {};
  return {
    fontFamily: family,
    fontStyle: style,
    postscript: postscript || undefined,
    fontWeight: family ? weigh(family, style) : undefined,
    italic: isItalic(style ?? ""),
    fontSize: s.fontSize === undefined ? undefined : num(s.fontSize),
    lineHeight: unitValue(s.lineHeight),
    letterSpacing: unitValue(s.letterSpacing),
    paragraphSpacing: s.paragraphSpacing,
    paragraphIndent: s.paragraphIndent,
    textCase: s.textCase ?? "ORIGINAL",
    textDecoration: s.textDecoration ?? "NONE",
    leadingTrim: s.leadingTrim,
  };
}

function textCss(t: ReturnType<typeof textValue>) {
  const lh = t.lineHeight;
  const ls = t.letterSpacing;
  const transform = { UPPER: "uppercase", LOWER: "lowercase", TITLE: "capitalize" }[t.textCase as string];
  return [
    t.fontFamily && `font-family: ${JSON.stringify(t.fontFamily)};`,
    t.fontSize !== undefined && `font-size: ${t.fontSize}px;`,
    t.fontWeight && `font-weight: ${t.fontWeight};`,
    t.italic && "font-style: italic;",
    // PERCENT 100 is Figma's "Auto"
    lh && `line-height: ${lh.units === "PIXELS" ? `${lh.value}px` : lh.units === "RAW" ? lh.value : lh.value === 100 ? "normal" : num(lh.value / 100)};`,
    ls && `letter-spacing: ${ls.units === "PERCENT" ? `${num(ls.value / 100)}em` : `${ls.value}px`};`,
    transform && `text-transform: ${transform};`,
    t.textCase.startsWith("SMALL_CAPS") && "font-variant-caps: small-caps;",
    t.textDecoration === "UNDERLINE" && "text-decoration: underline;",
    t.textDecoration === "STRIKETHROUGH" && "text-decoration: line-through;",
  ].filter(Boolean) as string[];
}

const effect = (e: Obj) => ({
  type: e.type as string,
  visible: e.visible ?? true,
  color: e.color ? hex(e.color) : undefined,
  offset: e.offset ? { x: num(e.offset.x), y: num(e.offset.y) } : undefined,
  radius: num(e.radius),
  spread: e.spread === undefined ? undefined : num(e.spread),
  blendMode: e.blendMode,
  showShadowBehindNode: e.showShadowBehindNode,
});

function buildStyles(nodes: Obj[], styleNodes: Obj[], vars: ReturnType<typeof buildVariables>, weigh: Weigh) {
  const find = index(styleNodes);
  const uses = new Map<Obj, number>();
  for (const n of nodes) {
    if (n.styleType) continue;
    walkStyleRefs(n, (ref) => {
      const s = find(ref);
      if (s) uses.set(s, (uses.get(s) ?? 0) + 1);
    });
  }

  /** Variables bound inside a style, as {path: cssName | key}. */
  const bindings = (o: Obj, path = "", out: Record<string, string> = {}) => {
    if (!o || typeof o !== "object" || o instanceof Uint8Array) return out;
    if (o.alias) {
      const t = vars.findVar(o.alias);
      out[path] = t ? vars.cssNames.get(t)! : `unresolved:${o.alias.assetRef?.key ?? gid(o.alias.guid)}`;
      return out;
    }
    for (const k in o) {
      const skip = ["value", "asString", "entries", "variableData", "fontStyleValue"].includes(k);
      bindings(o[k], skip ? path : o.variableField ? o.variableField : path ? `${path}.${k}` : k, out);
    }
    return out;
  };
  const bound = (s: Obj) => {
    const out: Record<string, string> = {};
    for (const e of s.variableConsumptionMap?.entries ?? []) bindings(e.variableData, e.variableField, out);
    for (const k of ["fillPaints", "effects", "layoutGrids"]) bindings(s[k], k, out);
    return Object.keys(out).length ? out : undefined;
  };

  // Soft-deleted styles nobody references are dead. Most used first, so it gets the unsuffixed CSS name.
  const live = styleNodes
    .filter((s) => !s.isSoftDeleted || uses.has(s))
    .sort((a, b) => (uses.get(b) ?? 0) - (uses.get(a) ?? 0));
  const used = new Set<string>();
  const css = { vars: [] as string[], rules: [] as string[] };
  const styles = live.map((s) => {
    const type = s.styleType as string;
    const id = slug(s.name);
    let value: Obj;
    let cssName: string | undefined;
    if (type === "TEXT") {
      const t = (value = textValue(s, weigh));
      cssName = ".text-" + unique(id, used);
      css.rules.push(`${cssName} {\n${textCss(t).map((l) => "  " + l).join("\n")}\n}`);
    } else if (type === "EFFECT") {
      const effects = (value = (s.effects ?? []).map(effect)) as ReturnType<typeof effect>[];
      const on = effects.filter((e) => e.visible);
      const shadows = on
        .filter((e) => e.type === "DROP_SHADOW" || e.type === "INNER_SHADOW")
        .map((e) => `${e.type === "INNER_SHADOW" ? "inset " : ""}${e.offset?.x ?? 0}px ${e.offset?.y ?? 0}px ${e.radius}px ${e.spread ?? 0}px ${e.color}`);
      const name = unique(id, used);
      if (shadows.length) {
        cssName = `--shadow-${name}`;
        css.vars.push(`  ${cssName}: ${shadows.join(", ")};`);
      }
      // Figma's blur radius is twice the CSS blur() standard deviation
      for (const [kind, prefix] of [["FOREGROUND_BLUR", "blur"], ["BACKGROUND_BLUR", "backdrop-blur"]]) {
        const e = on.find((x) => x.type === kind);
        if (!e) continue;
        cssName ??= `--${prefix}-${name}`;
        css.vars.push(`  --${prefix}-${name}: blur(${num(e.radius / 2)}px);`);
      }
    } else if (type === "GRID") {
      value = (s.layoutGrids ?? []).map((g: Obj) => ({
        type: g.type,
        pattern: g.pattern,
        axis: g.axis,
        visible: g.visible,
        count: g.numSections,
        offset: num(g.offset),
        sectionSize: num(g.sectionSize),
        gutterSize: num(g.gutterSize),
        color: g.color ? hex(g.color) : undefined,
      }));
    } else {
      // FILL and STROKE styles carry paints
      const paints = (value = (s.fillPaints ?? s.strokePaints ?? []).map(paint)) as ReturnType<typeof paint>[];
      const layers = paints.filter((p) => p.visible && cssPaint(p)).map((p) => cssPaint(p)!);
      if (layers.length) {
        cssName = "--" + unique("color-" + id, used);
        // Figma lists paints bottom-up, CSS backgrounds top-down; lower solids must be wrapped as images
        const stack = layers.reverse().map((l, i) => (l.startsWith("#") && i < layers.length - 1 ? `linear-gradient(${l}, ${l})` : l));
        css.vars.push(`  ${cssName}: ${stack.join(", ")};`);
      }
    }
    return {
      id: gid(s.guid),
      key: s.key,
      version: s.version,
      name: String(s.name),
      type,
      description: s.styleDescription || s.description || undefined,
      deleted: s.isSoftDeleted || undefined,
      uses: uses.get(s) ?? 0,
      cssName,
      variables: bound(s),
      value,
    };
  });

  const root = css.vars.length ? [`:root {\n${css.vars.join("\n")}\n}`] : [];
  return { json: { styles }, css: [...root, ...css.rules].join("\n\n") + "\n" };
}

function buildFonts(nodes: Obj[], styleNodes: Obj[], weigh: Weigh) {
  const find = index(styleNodes);
  const fonts = new Map<string, Obj>();
  const add = (font: Obj, field: "textNodes" | "overrides" | "textStyles") => {
    if (!font?.family) return;
    const k = `${font.family}|${font.style}`;
    let f = fonts.get(k);
    if (!f)
      fonts.set(k, (f = {
        family: font.family, style: font.style, weight: weigh(font.family, font.style), italic: isItalic(font.style ?? ""),
        postscript: undefined, textNodes: 0, overrides: 0, textStyles: 0,
      }));
    f.postscript ||= font.postscript || undefined;
    f[field]++;
  };
  // per-range overrides and instance text overrides, at any depth
  const overrides = (o: Obj) => {
    if (!o || typeof o !== "object" || o instanceof Uint8Array) return;
    for (const k in o) {
      if (k === "styleOverrideTable" || k === "symbolOverrides")
        for (const e of o[k] ?? []) add(e.fontName ?? find(e.styleIdForText)?.fontName, "overrides");
      if (k !== "derivedTextData" && k !== "derivedSymbolData") overrides(o[k]);
    }
  };
  for (const n of nodes) {
    if (n.styleType === "TEXT") {
      if (!n.isSoftDeleted) add(n.fontName, "textStyles");
      continue;
    }
    if (n.type === "TEXT") add(n.fontName, "textNodes");
    overrides(n);
  }
  const total = (f: Obj) => f.textNodes + f.overrides + f.textStyles;
  return { fonts: [...fonts.values()].sort((a, b) => total(b) - total(a) || `${a.family} ${a.style}`.localeCompare(`${b.family} ${b.style}`)) };
}

export function buildTokens(nodeChanges: any[]): Record<string, string> {
  const nodes = nodeChanges.filter((n) => n && n.phase !== "REMOVED");
  const styleNodes = nodes.filter((n) => n.styleType && n.styleType !== "NONE");
  const weigh = weightLookup(nodes);
  const vars = buildVariables(nodes);
  const styles = buildStyles(nodes, styleNodes, vars, weigh);
  return {
    "tokens/variables.json": toJson(vars.json),
    "tokens/variables.css": vars.css,
    "tokens/tokens.json": toJson(vars.tokens),
    "tokens/styles.json": toJson(styles.json),
    "tokens/styles.css": styles.css,
    "tokens/fonts.json": toJson(buildFonts(nodes, styleNodes, weigh)),
  };
}
