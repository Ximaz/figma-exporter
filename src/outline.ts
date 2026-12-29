// Agent-facing reading layer over an export directory: outlines/, components/, AGENTS.md, node lookup.
//
//   bun run src/outline.ts <exportDir>
//   bun run src/outline.ts node <exportDir> <nodeId>
//
// The syntax written here is documented for the consumer in `agentsMd` below: keep the two in step.

import { mkdir, rm } from "node:fs/promises";
import { dirname, join } from "node:path";
import type { TreeNode as N } from "./tree.ts";

const SPLIT_AT = 400; // lines per outline file
const INLINE = 30; // a child this small stays in its parent's file when splitting

export interface Block {
  tag: string;
  id: string;
  name: string;
  attrs: [string, string][];
  text?: string;
  kids: (Block | string)[];
}

// --- small formatting helpers -------------------------------------------------------------------

const num = (v: number) => String(Math.round(v * 100) / 100);
const hex = (c: any, opacity = 1) => {
  const b = (x: number) => Math.round(Math.min(1, Math.max(0, x)) * 255).toString(16).padStart(2, "0");
  const a = b((c?.a ?? 1) * opacity);
  return `#${b(c?.r ?? 0)}${b(c?.g ?? 0)}${b(c?.b ?? 0)}${a === "ff" ? "" : a}`;
};
const quote = (s: string) => JSON.stringify(s);
const value = (v: string) => (/^[^\s"<>]+$/.test(v) || /^var\([^)]*\)$/.test(v) ? v : quote(v));
const words = (s: string) => s.normalize("NFKD").replace(/\p{M}/gu, "").split(/[^\p{L}\p{N}]+/u).filter(Boolean);
const pascal = (s: string) => words(s).map((w) => w[0]!.toUpperCase() + w.slice(1)).join("") || "Unnamed";
const camel = (s: string) => pascal(s).replace(/^./, (c) => c.toLowerCase());
const slug = (s: string) => words(s).join("-").toLowerCase().slice(0, 60).replace(/-+$/, "") || "untitled";
const sorted = (entries: any[] = []) => [...entries].sort((a, b) => (a.position < b.position ? -1 : 1));
const shown = (n: N) => n.visible !== false;
const instancePrefix = (n: N) => `${n.id.startsWith("I") ? n.id : "I" + n.id};`;

const BUILTIN = ["Frame", "Group", "Text", "Img", "Icon", "Vector", "Rect", "Ellipse", "Line", "Section", "Component", "Shape", "ComponentSet"];
const VECTORS = new Set(["VECTOR", "BOOLEAN_OPERATION", "STAR", "REGULAR_POLYGON"]);
const SHAPES = new Set([...VECTORS, "LINE", "ELLIPSE", "ROUNDED_RECTANGLE", "RECTANGLE"]);
const CONTAINERS = new Set(["FRAME", "INSTANCE", "SYMBOL", "GROUP"]);
const NOT_LAYERS = new Set(["VARIABLE", "VARIABLE_SET", "BRUSH"]);

const hasImage = (n: N) => n.fillPaints?.some((p: any) => p.type === "IMAGE" && p.visible !== false);
function pure(n: N): boolean {
  if (hasImage(n)) return false;
  if (SHAPES.has(n.type) && !(n.type === "BOOLEAN_OPERATION" && n.children)) return true;
  if (!CONTAINERS.has(n.type) && n.type !== "BOOLEAN_OPERATION") return false;
  return !!n.children?.length && n.children.filter(shown).every(pure);
}
const hasVector = (n: N): boolean => VECTORS.has(n.type) || !!n.children?.some((c) => shown(c) && hasVector(c));
export const isIcon = (n: N) => hasVector(n) && pure(n);

// --- context ------------------------------------------------------------------------------------

export interface Component {
  id: string;
  node: N;
  set?: Component;
  variants: Component[];
  name: string;
  tag: string;
  slug: string;
  page: string;
  internal: boolean;
  uses: number;
}

export interface Ctx {
  /** variable / style reference -> CSS name */
  vars: Map<string, { css: string; unit?: string; type?: string }>;
  styles: Map<string, string>;
  components: Map<string, Component>;
  modes: Map<string, string>;
  svg: Map<string, string>;
  unresolved: Set<string>;
  baselines: Map<string, Map<string, N>>;
}

export const emptyCtx = (): Ctx => ({
  vars: new Map(), styles: new Map(), components: new Map(), modes: new Map(), svg: new Map(), unresolved: new Set(), baselines: new Map(),
});

function lookup<T>(map: Map<string, T>, ref: any): T | undefined {
  if (!ref) return;
  if (ref.guid) return map.get(typeof ref.guid === "string" ? ref.guid : `${ref.guid.sessionID}:${ref.guid.localID}`);
  const a = ref.assetRef;
  return a && (map.get(`${a.key}@${a.version}`) ?? map.get(a.key));
}

function varRef(ctx: Ctx, alias: any, length = false): string | undefined {
  if (!alias) return;
  const v = lookup(ctx.vars, alias);
  if (!v) return void ctx.unresolved.add(alias.assetRef?.key ?? String(alias.guid));
  return length && v.type === "FLOAT" && !v.unit ? `calc(var(${v.css})*1px)` : `var(${v.css})`;
}

/** A numeric property: the bound variable if there is one, else the raw px value. */
function dim(ctx: Ctx, n: N, field: string, raw: number | undefined): string {
  const e = n.variableConsumptionMap?.entries?.find((x: any) => x.variableField === field);
  return varRef(ctx, e?.variableData?.value?.alias, true) ?? num(raw ?? 0);
}

// --- attributes ---------------------------------------------------------------------------------

function gradient(p: any, stops: string) {
  if (p.type === "GRADIENT_ANGULAR") return `conic-gradient(${stops})`;
  if (p.type !== "GRADIENT_LINEAR") return `radial-gradient(${stops})`;
  // ponytail: angle only, same approximation as tokens.ts; handle offsets are in the full JSON.
  const t = p.transform ?? { m00: 1, m10: 0, m01: 0, m11: 1 };
  const sign = t.m00 * t.m11 - t.m01 * t.m10 < 0 ? -1 : 1;
  return `linear-gradient(${num((Math.atan2(sign * t.m11, sign * t.m10) * 180) / Math.PI)}deg, ${stops})`;
}

function paint(ctx: Ctx, p: any): string {
  const opacity = p.opacity ?? 1;
  const fade = opacity < 0.999 ? `/${num(opacity * 100)}%` : "";
  if (p.type === "SOLID") {
    const bound = varRef(ctx, p.colorVar?.value?.alias);
    return bound ? bound + fade : hex(p.color, opacity);
  }
  if (p.type === "IMAGE") return `url(${p.image?.file ?? `missing-image:${p.image?.hash}`})`;
  const stops = (p.stops ?? [])
    .map((s: any, i: number) => {
      const bound = varRef(ctx, p.stopsVar?.[i]?.colorVar?.value?.alias);
      return `${bound ? bound + fade : hex(s.color, opacity)} ${num(s.position * 100)}%`;
    })
    .join(", ");
  return gradient(p, stops);
}

/** Visible paints, topmost first (CSS order). A bound fill/stroke style wins over the raw paints. */
function paints(ctx: Ctx, list: any[] | undefined, style: any): string | undefined {
  const on = (list ?? []).filter((p) => p.visible !== false);
  if (!on.length) return;
  const named = lookup(ctx.styles, style);
  if (named?.startsWith("--")) return `var(${named})`;
  return on.reverse().map((p) => paint(ctx, p)).join(" + ");
}

function imageAttrs(n: N): [string, string][] {
  const p = n.fillPaints?.filter((x: any) => x.type === "IMAGE" && x.visible !== false).at(-1);
  if (!p) return [];
  const fit = ({ FILL: "cover", FIT: "contain", STRETCH: "crop", TILE: "tile" } as any)[p.imageScaleMode] ?? "cover";
  const out: [string, string][] = [["fit", fit]];
  const t = p.transform;
  if (fit === "crop" && t) out.push(["crop", [t.m02, t.m12, t.m00, t.m11].map((v: number) => num(v * 100) + "%").join(" ")]);
  if ((p.opacity ?? 1) < 0.999) out.push(["img-opacity", num(p.opacity)]);
  if (p.image?.name && p.altText) out.push(["alt", p.altText]);
  return out;
}

const autoLayout = (n?: N) => n?.stackMode === "HORIZONTAL" || n?.stackMode === "VERTICAL" || n?.stackMode === "GRID";
const flow = (n: N) => (n.children ?? []).filter((c) => shown(c) && c.stackPositioning !== "ABSOLUTE" && c.size);

/** "hug" | "" (fixed) for one axis of an auto-layout container. Absent sizing is hug when the content fits. */
function hugs(n: N, axis: "x" | "y"): boolean {
  const main = (n.stackMode === "HORIZONTAL") === (axis === "x");
  const sizing = main ? n.stackPrimarySizing : n.stackCounterSizing;
  if (sizing) return sizing !== "FIXED";
  const kids = flow(n);
  if (!kids.length || n.stackMode === "GRID" || n.stackWrap === "WRAP") return false;
  const sizes = kids.map((k) => k.size[axis] as number);
  const content = main ? sizes.reduce((a, b) => a + b, 0) + (kids.length - 1) * (n.stackSpacing ?? 0) : Math.max(...sizes);
  const pad = axis === "x" ? (n.stackHorizontalPadding ?? 0) + (n.stackPaddingRight ?? 0) : (n.stackVerticalPadding ?? 0) + (n.stackPaddingBottom ?? 0);
  return Math.abs(content + pad - n.size[axis]) < 1;
}

function sizeAttrs(ctx: Ctx, n: N, parent?: N): [string, string][] {
  if (!n.size) return [];
  const inFlow = autoLayout(parent) && n.stackPositioning !== "ABSOLUTE";
  return (["x", "y"] as const).map((axis) => {
    const key = axis === "x" ? "w" : "h";
    const px = dim(ctx, n, axis === "x" ? "WIDTH" : "HEIGHT", n.size[axis]);
    const main = inFlow && (parent!.stackMode === "HORIZONTAL") === (axis === "x");
    if (inFlow && (main ? n.stackChildPrimaryGrow : n.stackChildAlignSelf === "STRETCH")) return [key, `fill(${px})`];
    const auto = n.textAutoResize;
    if (n.type === "TEXT" ? auto === "WIDTH_AND_HEIGHT" || (auto === "HEIGHT" && axis === "y") : autoLayout(n) && hugs(n, axis)) return [key, `hug(${px})`];
    return [key, px];
  });
}

function positionAttrs(n: N, parent?: N): [string, string][] {
  const t = n.transform;
  const out: [string, string][] = [];
  if (!t || !parent || parent.type === "CANVAS" || parent.type === "SECTION") return out;
  if (!autoLayout(parent) || n.stackPositioning === "ABSOLUTE") {
    if (autoLayout(parent)) out.push(["pos", "absolute"]);
    out.push(["x", num(t.m02)], ["y", num(t.m12)]);
    const pin = (v: string | undefined, far: string) => ({ MAX: far, CENTER: "center", STRETCH: "stretch", SCALE: "scale" })[v ?? ""];
    const h = pin(n.horizontalConstraint, "right");
    const v = pin(n.verticalConstraint, "bottom");
    if (h) out.push(["pin-x", h]);
    if (v) out.push(["pin-y", v]);
  }
  const angle = (Math.atan2(t.m10, t.m00) * 180) / Math.PI;
  if (t.m00 * t.m11 - t.m01 * t.m10 < 0) out.push(["flip", "true"]);
  if (Math.abs(angle) > 0.05) out.push(["rotate", num(angle)]);
  return out;
}

function layoutAttrs(ctx: Ctx, n: N): [string, string][] {
  const out: [string, string][] = [];
  if (!autoLayout(n)) return out;
  const grid = n.stackMode === "GRID";
  out.push(["flex", grid ? "grid" : n.stackMode === "HORIZONTAL" ? "row" : "col"]);
  if (grid) {
    out.push(["cols", String(n.gridColumns?.entries?.length ?? 1)], ["rows", String(n.gridRows?.entries?.length ?? 1)]);
    const gap = `${num(n.gridRowGap ?? 0)} ${num(n.gridColumnGap ?? 0)}`;
    if (gap !== "0 0") out.push(["gap", gap]);
  } else {
    if (n.stackWrap === "WRAP") out.push(["wrap", "true"]);
    const between = n.stackPrimaryAlignItems?.startsWith("SPACE"); // Figma's "space between" ignores the gap
    const gap = dim(ctx, n, "STACK_SPACING", n.stackSpacing);
    if (!between && gap !== "0") out.push(["gap", gap]);
    const rowGap = dim(ctx, n, "STACK_COUNTER_SPACING", n.stackCounterSpacing);
    if (n.stackWrap === "WRAP" && rowGap !== "0") out.push(["row-gap", rowGap]);
  }
  const p = [
    dim(ctx, n, "STACK_PADDING_TOP", n.stackVerticalPadding),
    dim(ctx, n, "STACK_PADDING_RIGHT", n.stackPaddingRight),
    dim(ctx, n, "STACK_PADDING_BOTTOM", n.stackPaddingBottom),
    dim(ctx, n, "STACK_PADDING_LEFT", n.stackHorizontalPadding),
  ];
  if (p[1] === p[3]) p.pop();
  if (p.length === 3 && p[0] === p[2]) p.pop();
  if (p.length === 2 && p[0] === p[1]) p.pop();
  if (p.join() !== "0") out.push(["p", p.join(" ")]);
  const align = (v: string | undefined) => ({ CENTER: "center", MAX: "end", SPACE_BETWEEN: "between", SPACE_EVENLY: "between", BASELINE: "baseline" })[v ?? ""];
  const justify = align(n.stackPrimaryAlignItems);
  const items = align(n.stackCounterAlignItems);
  if (justify) out.push(["justify", justify]);
  if (items) out.push(["items", items]);
  return out;
}

function boxAttrs(ctx: Ctx, n: N): [string, string][] {
  const out: [string, string][] = [];
  const stroke = paints(ctx, n.strokePaints, n.styleIdForStrokeFill);
  if (stroke) {
    const style = (n.dashPattern?.length ? " dashed" : "") + (n.strokeAlign && n.strokeAlign !== "INSIDE" && !VECTORS.has(n.type) ? ` ${n.strokeAlign.toLowerCase()}` : "");
    const sides = n.borderStrokeWeightsIndependent
      ? ["Top", "Right", "Bottom", "Left"].map((key) => dim(ctx, n, `BORDER_${key.toUpperCase()}_WEIGHT`, n[`border${key}Weight`]))
      : undefined;
    if (sides && new Set(sides).size > 1) {
      sides.forEach((w, i) => w !== "0" && out.push([`border-${"trbl"[i]}`, `${w} ${stroke}${style}`]));
    } else if (sides) {
      if (sides[0] !== "0") out.push(["border", `${sides[0]} ${stroke}${style}`]);
    } else {
      const w = dim(ctx, n, "STROKE_WEIGHT", n.strokeWeight);
      if (w !== "0") out.push(["border", `${w} ${stroke}${style}`]);
    }
  }
  const corners = ["TopLeft", "TopRight", "BottomRight", "BottomLeft"].map((c) => {
    const raw = n.rectangleCornerRadiiIndependent || n[`rectangle${c}CornerRadius`] !== undefined ? n[`rectangle${c}CornerRadius`] : n.cornerRadius;
    return dim(ctx, n, `RECTANGLE_${c.replace(/(?<=.)(?=[A-Z])/, "_").toUpperCase()}_CORNER_RADIUS`, raw);
  });
  if (corners.some((c) => c !== "0")) out.push(["r", new Set(corners).size === 1 ? corners[0]! : corners.join(" ")]);
  const effects = (n.effects ?? []).filter((e: any) => e.visible !== false);
  if (effects.length) {
    const named = lookup(ctx.styles, n.styleIdForEffect);
    const shadowStyle = named?.startsWith("--shadow-") ? `var(${named})` : undefined;
    const shadows: string[] = [];
    for (const e of effects) {
      if (e.type.endsWith("SHADOW")) {
        const c = varRef(ctx, e.colorVar?.value?.alias) ?? hex(e.color);
        shadows.push(`${e.type === "INNER_SHADOW" ? "inset " : ""}${num(e.offset?.x ?? 0)} ${num(e.offset?.y ?? 0)} ${num(e.radius ?? 0)} ${num(e.spread ?? 0)} ${c}`);
      } else if (e.type === "BACKGROUND_BLUR") out.push(["backdrop-blur", num((e.radius ?? 0) / 2)]);
      else if (e.type === "FOREGROUND_BLUR") out.push(["blur", num((e.radius ?? 0) / 2)]);
      else out.push(["effect", e.type.toLowerCase()]);
    }
    if (shadows.length) out.push(["shadow", shadowStyle ?? shadows.join(", ")]);
  }
  return out;
}

function commonAttrs(ctx: Ctx, n: N): [string, string][] {
  const out: [string, string][] = [];
  if (n.opacity !== undefined && n.opacity < 0.999) out.push(["opacity", num(n.opacity)]);
  if (n.blendMode && n.blendMode !== "NORMAL" && n.blendMode !== "PASS_THROUGH") out.push(["blend", n.blendMode.toLowerCase().replaceAll("_", "-")]);
  if (n.mask) out.push(["mask", "true"]);
  const modes = (n.variableModeBySetMap?.entries ?? [])
    .map((e: any) => ctx.modes.get(`${e.variableSetID?.assetRef?.key ?? e.variableSetID?.guid}|${e.variableModeID}`))
    .filter(Boolean);
  if (modes.length) out.push(["mode", modes.join(",")]);
  for (const i of n.prototypeInteractions ?? []) {
    if (i.isDeleted) continue;
    const on = ({ ON_CLICK: "on:click", ON_HOVER: "on:hover", ON_PRESS: "on:press", AFTER_TIMEOUT: "on:timeout" } as any)[i.event?.interactionType];
    for (const a of i.actions ?? []) {
      const to = a.connectionURL ?? (a.transitionNodeID && a.transitionNodeID !== "4294967295:4294967295" ? `#${a.transitionNodeID}` : a.connectionType === "BACK" ? "back" : undefined);
      if (on && to && !out.some(([k]) => k === on)) out.push([on, to]);
    }
  }
  const link = n.hyperlink?.url ?? (typeof n.hyperlink?.guid === "string" ? `#${n.hyperlink.guid}` : undefined);
  if (link) out.push(["href", link]);
  return out;
}

const lineHeight = (v: any) => (!v ? "" : v.units === "PIXELS" ? num(v.value) : v.units === "RAW" ? num(v.value) + "x" : v.value === 100 ? "auto" : num(v.value) + "%");

function textAttrs(ctx: Ctx, n: N): [string, string][] {
  const out: [string, string][] = [];
  const style = lookup(ctx.styles, n.styleIdForText);
  if (style) out.push(["class", style]);
  else if (n.fontName) {
    out.push(["font", `${n.fontName.family} ${n.fontName.style} ${dim(ctx, n, "FONT_SIZE", n.fontSize)}/${lineHeight(n.lineHeight)}`]);
    const ls = n.letterSpacing;
    if (ls?.value) out.push(["tracking", ls.units === "PERCENT" ? `${num(ls.value / 100)}em` : num(ls.value)]);
  }
  const color = paints(ctx, n.fillPaints, n.styleIdForFill);
  if (color) out.push(["color", color]);
  const h = n.textAlignHorizontal;
  if (h && h !== "LEFT") out.push(["align", h.toLowerCase()]);
  const v = n.textAlignVertical;
  if (v && v !== "TOP" && n.textAutoResize !== "WIDTH_AND_HEIGHT" && n.textAutoResize !== "HEIGHT") out.push(["valign", v.toLowerCase()]);
  const transform = ({ UPPER: "uppercase", LOWER: "lowercase", TITLE: "capitalize", SMALL_CAPS: "small-caps" } as any)[n.textCase];
  if (transform) out.push(["case", transform]);
  if (n.textDecoration && n.textDecoration !== "NONE") out.push(["decoration", n.textDecoration.toLowerCase()]);
  if (n.textTruncation === "ENDING") out.push(["truncate", String(n.maxLines ?? 1)]);
  return out;
}

function textContent(n: N): string {
  let chars: string = n.textData?.characters ?? "";
  const lines = n.textData?.lines;
  if (lines?.some((l: any) => l.lineType !== "PLAIN")) {
    let i = 0;
    chars = chars
      .split("\n")
      .map((line, k) => {
        const l = lines[k];
        if (!l || l.lineType === "PLAIN") return (i = 0), line;
        const indent = "  ".repeat(Math.max(0, (l.indentationLevel ?? 1) - 1));
        return `${indent}${l.lineType === "ORDERED_LIST" ? `${++i}.` : "•"} ${line}`;
      })
      .join("\n");
  }
  return quote(chars).slice(1, -1).replace(/\\"/g, '"');
}

/** `~ "substring": overrides` for mixed-style text. */
function ranges(ctx: Ctx, n: N): string[] {
  const { characters = "", characterStyleIDs: ids = [], styleOverrideTable: table = [] } = n.textData ?? {};
  const out: string[] = [];
  for (let i = 0; i < ids.length; ) {
    let j = i;
    while (j < ids.length && ids[j] === ids[i]) j++;
    const o = table.find((t: any) => t.styleID === ids[i]);
    if (o) {
      const attrs: [string, string][] = [];
      const style = lookup(ctx.styles, o.styleIdForText);
      if (style) attrs.push(["class", style]);
      else {
        if (o.fontName && `${o.fontName.family}|${o.fontName.style}` !== `${n.fontName?.family}|${n.fontName?.style}`) attrs.push(["font", `${o.fontName.family} ${o.fontName.style}`]);
        if (o.fontSize && o.fontSize !== n.fontSize) attrs.push(["size", `${num(o.fontSize)}/${lineHeight(o.lineHeight)}`]);
      }
      const color = paints(ctx, o.fillPaints && [...o.fillPaints], o.styleIdForFill);
      if (color && color !== paints(ctx, n.fillPaints && [...n.fillPaints], n.styleIdForFill)) attrs.push(["color", color]);
      if (o.textDecoration && o.textDecoration !== "NONE") attrs.push(["decoration", o.textDecoration.toLowerCase()]);
      if (o.hyperlink?.url) attrs.push(["href", o.hyperlink.url]);
      // the range covers the rest of the string when the ids array is shorter than the text
      const end = j === ids.length ? characters.length : j;
      if (attrs.length) out.push(`~ range ${quote(characters.slice(i, end))}: ${render1(attrs)}`);
    }
    i = j;
  }
  return out;
}

const render1 = (attrs: [string, string][]) => attrs.map(([k, v]) => (v === "true" ? k : `${k}=${value(v)}`)).join(" ");

function iconColor(ctx: Ctx, n: N): string | undefined {
  const found = new Set<string>();
  const walk = (c: N) => {
    if (!shown(c)) return;
    if (SHAPES.has(c.type)) {
      for (const [list, style] of [[c.fillPaints, c.styleIdForFill], [c.strokePaints, c.styleIdForStrokeFill]]) {
        const p = paints(ctx, list && [...list], style);
        if (p) found.add(p);
      }
    }
    if (c.type !== "BOOLEAN_OPERATION") c.children?.forEach(walk);
  };
  walk(n);
  return found.size > 3 ? "multicolor" : [...found].join(", ") || undefined;
}

/** Tags of the outermost component instances inside a collapsed icon (itself included). */
function nestedTags(ctx: Ctx, n: N): string {
  const c = n.type === "INSTANCE" ? ctx.components.get(n.componentId) : undefined;
  if (c) return tagOf(c);
  return [...new Set((n.children ?? []).filter(shown).map((k) => nestedTags(ctx, k)).filter(Boolean))].join(",");
}

function svgAttr(ctx: Ctx, n: N): [string, string][] {
  const file = ctx.svg.get(n.id) ?? (n.componentId ? ctx.svg.get(n.componentId) : undefined);
  return file ? [["svg", file]] : [];
}

/** Every attribute of one layer, in output order. */
function attrs(ctx: Ctx, n: N, parent?: N): [string, string][] {
  const out = [...sizeAttrs(ctx, n, parent), ...positionAttrs(n, parent)];
  if (parent?.stackMode === "GRID") {
    const at = (tracks: any, id: string) => sorted(tracks?.entries).findIndex((e) => e.id === id) + 1;
    out.push(["cell", `${at(parent.gridRows, n.gridRowAnchor)}/${at(parent.gridColumns, n.gridColumnAnchor)}`]);
    if ((n.gridRowSpan ?? 1) > 1 || (n.gridColumnSpan ?? 1) > 1) out.push(["span", `${n.gridRowSpan ?? 1}/${n.gridColumnSpan ?? 1}`]);
  }
  if (isIcon(n)) {
    const color = iconColor(ctx, n);
    const bg = SHAPES.has(n.type) ? undefined : paints(ctx, n.fillPaints && [...n.fillPaints], n.styleIdForFill);
    const used = nestedTags(ctx, n);
    if (used) out.push(["component", used]);
    if (color) out.push(["color", color]);
    if (bg) out.push(["bg", bg]);
    if (!SHAPES.has(n.type)) out.push(...boxAttrs(ctx, n));
    return [...out, ...commonAttrs(ctx, n)];
  }
  if (n.type === "TEXT") return [...out, ...textAttrs(ctx, n), ...commonAttrs(ctx, n)];
  out.push(...layoutAttrs(ctx, n));
  const bg = paints(ctx, n.fillPaints && [...n.fillPaints], n.styleIdForFill);
  if (bg) out.push([n.type === "LINE" ? "color" : "bg", bg]);
  out.push(...imageAttrs(n), ...boxAttrs(ctx, n));
  if (CONTAINERS.has(n.type) && n.frameMaskDisabled === false && n.children?.length) out.push(["clip", "true"]);
  return [...out, ...commonAttrs(ctx, n)];
}

const GEOMETRY = new Set(["w", "h", "x", "y", "cell"]);

/** What differs from `base` to `cur`, ignoring geometry unless listed in `keep`. */
function diffAttrs(base: [string, string][], cur: [string, string][], keep: string[] = []): [string, string][] {
  const was = new Map(base);
  const now = new Map(cur);
  const skip = (k: string) => GEOMETRY.has(k) && !keep.includes(k);
  return [
    ...cur.filter(([k, v]) => !skip(k) && was.get(k) !== v),
    ...base.filter(([k]) => !skip(k) && !now.has(k)).map(([k]) => [k, "none"] as [string, string]),
  ];
}

// --- components and instances -------------------------------------------------------------------

/** Property definitions that apply to a component, variant axes included. */
function propDefs(c: Component): any[] {
  const own = (c.node.componentPropDefs ?? []).filter((d: any) => !d.parentPropDefId);
  return [...(c.set?.node.componentPropDefs ?? []), ...own].filter((d: any) => !d.isDeleted);
}
/** def id (including a variant's alias of a set def) -> property name */
function defNames(c: Component): Map<string, string> {
  const out = new Map<string, string>(propDefs(c).map((d) => [d.id, camel(d.name ?? "prop")]));
  for (const d of c.node.componentPropDefs ?? []) if (d.parentPropDefId && out.has(d.parentPropDefId)) out.set(d.id, out.get(d.parentPropDefId)!);
  return out;
}

const tagOf = (c: Component) => c.set?.tag ?? c.tag;

/** Variant values and component-property values of an instance, as attributes. */
function propValues(ctx: Ctx, n: N): [string, string][] {
  const c = ctx.components.get(n.componentId);
  if (!c) return [];
  const names = defNames(c);
  const assigned = new Map<string, any>();
  for (const a of n.componentPropAssignments ?? []) assigned.set(names.get(a.defID) ?? a.defID, a);
  return propDefs(c).flatMap((d): [string, string][] => {
    const name = camel(d.name ?? "prop");
    if (d.type === "VARIANT") {
      const v = c.node.variantPropSpecs?.find((s: any) => names.get(s.propDefId) === name)?.value;
      return v === undefined ? [] : [[name, v]];
    }
    const a = assigned.get(name);
    const val = { ...d.varValue?.value, ...d.initialValue, ...a?.varValue?.value, ...a?.value };
    if (d.type === "BOOL") return [[name, String(val.boolValue)]];
    if (d.type === "TEXT") return [[name, (val.textValue ?? val.textDataValue)?.characters ?? ""]];
    if (d.type === "INSTANCE_SWAP") {
      const id = val.guidValue ?? val.symbolIdValue?.guid;
      const target = ctx.components.get(id);
      return [[name, target ? tagOf(target) : `#${id}`]];
    }
    return [];
  });
}

// `false` must survive rendering, unlike other boolean attributes
const renderProps = (props: [string, string][]) => props.map(([k, v]) => `${k}=${quote(v)}`).join(" ");

function baseline(ctx: Ctx, c: Component): Map<string, N> {
  let map = ctx.baselines.get(c.id);
  if (!map) {
    ctx.baselines.set(c.id, (map = new Map()));
    const parents = (n: N) => {
      for (const child of n.children ?? []) {
        map!.set(child.id, child);
        map!.set(`parent:${child.id}`, n);
        parents(child);
      }
    };
    parents(c.node);
  }
  return map;
}

/** Everything an instance changes that its property values do not express, as `~` lines. */
function overrides(ctx: Ctx, inst: N, c: Component): (Block | string)[] {
  const map = baseline(ctx, c);
  const prefix = instancePrefix(inst);
  const resized = !inst.size || !c.node.size || Math.abs(inst.size.x - c.node.size.x) > 0.5 || Math.abs(inst.size.y - c.node.size.y) > 0.5;
  const out: (Block | string)[] = [];
  const note = (n: N, text: string) => out.push(`~ ${n.name ? quote(n.name) + " " : ""}#${n.id}: ${text}`);

  const walk = (node: N, parent: N, defs: Set<string>) => {
    for (const child of node.children ?? []) {
      const rel = child.id.slice(prefix.length);
      const key = rel.includes(";") ? "I" + rel : rel;
      const base = map.get(key);
      if (!base) {
        if (shown(child)) out.push({ tag: "~ added", id: child.id, name: child.name ?? "", attrs: [], kids: [block(ctx, child, node)] });
        continue;
      }
      const byProp = new Set<string>((base.componentPropRefs ?? []).filter((r: any) => !r.isDeleted && defs.has(r.defID)).map((r: any) => r.componentPropNodeField));
      if (!shown(child)) {
        if (shown(base) && !byProp.has("VISIBLE")) note(child, "hidden");
        continue;
      }
      if (!shown(base) && !byProp.has("VISIBLE")) {
        out.push({ tag: "~ shown", id: child.id, name: child.name ?? "", attrs: [], kids: [block(ctx, child, node)] });
        continue;
      }
      const baseParent = map.get(`parent:${key}`) ?? c.node;
      const keep = !resized && !child.textData && !autoLayout(child) ? ["w", "h"] : [];
      const sub = child.type === "INSTANCE" ? ctx.components.get(child.componentId) : undefined;
      if (child.type === "INSTANCE" && child.componentId !== base.componentId) {
        if (!byProp.has("OVERRIDDEN_SYMBOL_ID")) out.push({ tag: "~ swapped", id: child.id, name: child.name ?? "", attrs: [], kids: [block(ctx, child, node)] });
        else if (sub) {
          const inner = overrides(ctx, child, sub);
          if (inner.length) out.push({ tag: "~ in", id: child.id, name: child.name ?? "", attrs: [], kids: inner });
        }
        continue;
      }
      if (child.stub) {
        if (child.textData) note(child, `text=${quote(child.textData.characters ?? "")}`);
        walk(child, parent, defs);
        continue;
      }
      const d = diffAttrs(attrs(ctx, base, baseParent), attrs(ctx, child, node), keep);
      if (sub) {
        const was = new Map(propValues(ctx, base));
        d.unshift(...propValues(ctx, child).filter(([k, v]) => was.get(k) !== v));
      }
      const parts = d.length ? [render1(d.filter(([, v]) => v !== "false")), ...d.filter(([, v]) => v === "false").map(([k]) => `${k}="false"`)] : [];
      if (child.textData && child.textData.characters !== base.textData?.characters && !byProp.has("TEXT_DATA")) parts.push(`text=${quote(child.textData.characters ?? "")}`);
      if (parts.length) note(child, parts.filter(Boolean).join(" "));
      if (isIcon(child)) continue;
      walk(child, node, sub ? new Set([...defs, ...defNames(sub).keys()]) : defs);
    }
  };
  walk(inst, inst, new Set(defNames(c).keys()));
  return out;
}

function stubTexts(n: N): string[] {
  return (n.children ?? []).filter(shown).flatMap((c) => [...(c.textData?.characters ? [c.textData.characters] : []), ...stubTexts(c)]);
}

/** One layer (and, unless it collapses, its subtree). `own` = property names when inside a component definition. */
export function block(ctx: Ctx, n: N, parent?: N, own?: Map<string, string>): Block {
  const out: Block = { tag: "Frame", id: n.id, name: n.name ?? "", attrs: [], kids: [] };
  const conditions: [string, string][] = [];
  // a collapsed icon also surfaces the property bindings of the layers it hides
  const refs = (x: N): any[] => [...(x.componentPropRefs ?? []), ...(isIcon(x) ? (x.children ?? []).flatMap(refs) : [])];
  for (const r of own ? refs(n) : []) {
    const prop = own!.get(r.defID);
    if (!prop || r.isDeleted) continue;
    const key = r.componentPropNodeField === "VISIBLE" ? "if" : r.componentPropNodeField === "TEXT_DATA" ? "text-prop" : "swap-prop";
    conditions.push([key, prop]);
  }
  if (!shown(n)) conditions.push(["hidden", "true"]);

  const definition = n.type === "SYMBOL" || n.isStateGroup ? ctx.components.get(n.id) : undefined;
  if (definition && parent) {
    // a component defined in the middle of a design: point to the catalogue instead of repeating it
    out.tag = "Component";
    out.attrs = [...sizeAttrs(ctx, n, parent), ...positionAttrs(n, parent), ["see", `components/${(definition.set ?? definition).slug}.jsx`]];
    return out;
  }

  if (n.type === "INSTANCE") {
    const c = ctx.components.get(n.componentId);
    if (isIcon(n)) {
      out.tag = "Icon";
      out.attrs = [...conditions, ...attrs(ctx, n, parent), ...svgAttr(ctx, n)];
      return out;
    }
    if (!c) {
      out.tag = pascal(n.name ?? "Instance");
      if (pascal(out.name) === out.tag) out.name = "";
      const label = stubTexts(n).join(" | ");
      out.attrs = [...conditions, ["missing", "true"], ["component", `#${n.componentId}`], ...(label ? [["label", label] as [string, string]] : []), ...attrs(ctx, n, parent)];
      return out;
    }
    const tag = tagOf(c);
    out.tag = tag;
    if (pascal(out.name) === tag || (c.set?.name ?? c.name) === out.name) out.name = "";
    // the component root seen as if it sat where the instance sits, so only real overrides differ
    const rootBase = attrs(ctx, c.node, parent);
    const all = attrs(ctx, n, parent);
    const changed = diffAttrs(rootBase, all).filter(([k]) => !GEOMETRY.has(k));
    const geometry = all.filter(([k]) => GEOMETRY.has(k) || k === "pos" || k === "pin-x" || k === "pin-y" || k === "rotate" || k === "flip");
    out.attrs = [...propValues(ctx, n), ...conditions, ["|", "|"], ...geometry, ...changed.filter(([k]) => !geometry.some(([g]) => g === k))];
    out.kids = overrides(ctx, n, c);
    return out;
  }

  out.attrs = [...conditions, ...attrs(ctx, n, parent)];
  if (isIcon(n)) {
    out.tag = SHAPES.has(n.type) ? "Vector" : "Icon";
    out.attrs.push(...svgAttr(ctx, n));
    return out;
  }
  const image = hasImage(n) && !n.children?.some(shown);
  out.tag = image
    ? "Img"
    : ({ TEXT: "Text", ROUNDED_RECTANGLE: "Rect", RECTANGLE: "Rect", ELLIPSE: "Ellipse", LINE: "Line", SECTION: "Section", SYMBOL: "Component" } as any)[n.type] ??
      (n.isStateGroup ? "ComponentSet" : n.resizeToFit && !autoLayout(n) ? "Group" : "Frame");
  if (image) out.attrs = out.attrs.map(([k, v]) => (k === "bg" ? ["src", v.replace(/url\(([^)]*)\)/, "$1")] : [k, v]));
  if (n.type === "TEXT") {
    out.text = textContent(n);
    if (out.name === n.textData?.characters || n.autoRename !== false) out.name = "";
    out.kids = ranges(ctx, n);
    return out;
  }
  if (/^(Frame|Rectangle|Group|Ellipse|Line|Vector) \d+$/.test(out.name)) out.name = "";
  for (const child of n.children ?? []) {
    if (NOT_LAYERS.has(child.type)) continue;
    const bound = own && child.componentPropRefs?.some((r: any) => r.componentPropNodeField === "VISIBLE" && own.has(r.defID));
    if (shown(child) || bound) out.kids.push(block(ctx, child, n, own));
  }
  return out;
}

// --- rendering ----------------------------------------------------------------------------------

export function head(b: Block): string {
  if (b.tag.startsWith("~")) return `${b.tag} ${b.name ? quote(b.name) + " " : ""}#${b.id}:`;
  const sep = b.attrs.findIndex(([k]) => k === "|");
  const render = (a: [string, string][]) => a.map(([k, v]) => (v === "true" ? k : `${k}=${value(v)}`)).join(" ");
  const body = sep < 0 ? render(b.attrs) : [renderProps(b.attrs.slice(0, sep)), "|", render(b.attrs.slice(sep + 1))].filter(Boolean).join(" ");
  return `<${b.tag} #${b.id}${b.name ? " " + quote(b.name) : ""}${body ? " " + body : ""}>${b.text ?? ""}`;
}

export function lines(b: Block | string, depth = 0, out: string[] = []): string[] {
  const pad = "  ".repeat(depth);
  if (typeof b === "string") out.push(pad + b);
  else {
    out.push(pad + head(b));
    for (const k of b.kids) lines(k, depth + 1, out);
  }
  return out;
}

/** Split an oversized outline by children, recursively. `path` is relative to the export root, without extension. */
export function split(b: Block, path: string, files: Map<string, string>): number {
  const all = lines(b);
  if (all.length <= SPLIT_AT || !b.kids.some((k) => typeof k !== "string" && k.kids.length)) {
    files.set(`${path}.jsx`, all.join("\n") + "\n");
    return all.length;
  }
  const main = [head(b)];
  let i = 0;
  for (const k of b.kids) {
    const size = lines(k).length;
    i++;
    if (typeof k === "string" || size <= INLINE) {
      lines(k, 1, main);
      continue;
    }
    const part = `${path}/${String(i).padStart(2, "0")}-${slug(k.name || k.tag)}`;
    split(k, part, files);
    main.push(`  ${head(k)} → ${part}.jsx (${size} lines)`);
  }
  files.set(`${path}.jsx`, main.join("\n") + "\n");
  return main.length;
}

/** Variant `b` against variant `a`, layers matched by name path. */
export function variantDiff(a: Block, b: Block): string[] {
  const index = (root: Block) => {
    const map = new Map<string, { block: Block; path: string }>();
    const walk = (x: Block, key: string, path: string) => {
      map.set(key, { block: x, path });
      const seen = new Map<string, number>();
      for (const k of x.kids) {
        if (typeof k === "string") continue;
        const label = k.name || k.tag;
        const i = (seen.get(label) ?? 0) + 1;
        seen.set(label, i);
        walk(k, `${key}/${label}#${i}`, `${path}/${label}${i > 1 ? `[${i}]` : ""}`);
      }
    };
    walk(root, "", ".");
    return map;
  };
  const from = index(a);
  const to = index(b);
  const out: string[] = [];
  const added: string[] = [];
  for (const [key, { block: x, path }] of to) {
    const parentKey = key.slice(0, key.lastIndexOf("/"));
    const old = from.get(key);
    if (!old) {
      if (!added.some((p) => key.startsWith(p + "/"))) {
        added.push(key);
        out.push(`+ in ${parentKey ? to.get(parentKey)!.path : "."}:`, ...lines(x, 1));
      }
      continue;
    }
    const d = diffAttrs(old.block.attrs, x.attrs, ["w", "h", "x", "y"]);
    if (old.block.tag !== x.tag) d.unshift(["tag", x.tag]);
    if (x.text !== old.block.text) d.push(["text", x.text ?? ""]);
    const notes = x.kids.filter((k): k is string => typeof k === "string");
    const oldNotes = old.block.kids.filter((k): k is string => typeof k === "string");
    const strip = (s: string) => s.replace(/#[I\d:;]+/g, "");
    const fresh = notes.filter((n) => !oldNotes.some((o) => strip(o) === strip(n)));
    if (d.length || fresh.length) out.push(`~ ${path} #${x.id}: ${render1(d)}`, ...fresh.map((n) => "  " + n));
  }
  for (const [key, { path }] of from) {
    const parentKey = key.slice(0, key.lastIndexOf("/"));
    if (!to.has(key) && (parentKey === "" || to.has(parentKey))) out.push(`- ${path}`);
  }
  return out;
}

// --- export directory ---------------------------------------------------------------------------

const PRUNE = new Set(["fillGeometry", "strokeGeometry", "derivedTextData", "pluginData", "pluginRelaunchData", "guides", "exportSettings"]);
const readJson = async (path: string) => JSON.parse(await Bun.file(path).text(), (k, v) => (PRUNE.has(k) ? undefined : v));
const optionalJson = async (path: string) => ((await Bun.file(path).exists()) ? Bun.file(path).json() : undefined);

/**
 * node id -> svg file. The HTML renders name the exact file of every collapsed node; assets/svg/index.json
 * ({file: {componentId, nodeIds}}, nodeIds being only a sample) covers ids that were not rendered.
 */
async function svgIndex(dir: string): Promise<Map<string, string> | undefined> {
  const data: Record<string, { componentId?: string; nodeIds?: string[] }> | undefined = await optionalJson(join(dir, "assets/svg/index.json"));
  if (!data) return;
  const out = new Map<string, string>();
  for (const [file, entry] of Object.entries(data)) {
    for (const id of [entry.componentId, ...(entry.nodeIds ?? [])]) if (id) out.set(id, `assets/svg/${file}`);
  }
  if (!(await Bun.file(join(dir, "html/index.html")).exists())) return out;
  for await (const page of new Bun.Glob("html/pages/**/*.html").scan({ cwd: dir })) {
    const html = await Bun.file(join(dir, page)).text();
    for (const m of html.matchAll(/data-node-id="([^"]*)"[^>]*><img src="(?:\.\.\/)*assets\/svg\/([^"]+)"/g)) out.set(m[1]!, `assets/svg/${decodeURIComponent(m[2]!)}`);
  }
  return out;
}

async function loadTokens(dir: string, ctx: Ctx) {
  const variables = (await optionalJson(join(dir, "tokens/variables.json")))?.collections ?? [];
  for (const col of variables)
    for (const v of col.variables) {
      const entry = { css: v.cssName, unit: v.unit, type: v.type };
      ctx.vars.set(v.id, entry);
      if (v.key) ctx.vars.set(v.key, entry);
    }
  const styles = (await optionalJson(join(dir, "tokens/styles.json")))?.styles ?? [];
  for (const s of styles) {
    if (!s.cssName) continue;
    ctx.styles.set(s.id, s.cssName);
    if (!s.key) continue;
    ctx.styles.set(`${s.key}@${s.version}`, s.cssName);
    if (!ctx.styles.has(s.key)) ctx.styles.set(s.key, s.cssName);
  }
  return { collections: variables as any[], styles: styles as any[] };
}

export async function outline(exportDir: string): Promise<{ outlines: number; components: number; warnings: string[] }> {
  const file = await Bun.file(join(exportDir, "file.json")).json();
  const ctx = emptyCtx();
  const warnings: string[] = [];
  const tokens = await loadTokens(exportDir, ctx);
  const svg = await svgIndex(exportDir);
  if (svg) ctx.svg = svg;
  else warnings.push("assets/svg/index.json not found: icon lines carry no svg= path (run the renderer first, then outline again)");

  const jobs: { page: any; path: string; frame?: any }[] = file.pages.flatMap((page: any) => [
    ...page.frames.map((frame: any) => ({ page, frame, path: frame.path })),
    ...(page.loose ? [{ page, path: page.loose }] : []),
  ]);

  // pass 1: component definitions, usage counts, variable modes, node -> file index
  const nodeFiles: string[] = [];
  const nodeIndex: Record<string, number> = {};
  const variableSets: N[] = [];
  const uses = new Map<string, number>();
  let missing = 0;
  for (const job of jobs) {
    const data = await readJson(join(exportDir, job.path));
    const fileNo = nodeFiles.push(job.path) - 1;
    const walk = (n: N, inInstance: boolean, set?: Component) => {
      if (!n.id.startsWith("I")) nodeIndex[n.id] = fileNo;
      if (n.type === "VARIABLE_SET") variableSets.push(n);
      let definition: Component | undefined;
      if (!inInstance && (n.type === "SYMBOL" || n.isStateGroup)) {
        definition = { id: n.id, node: n, set, variants: [], name: n.name ?? "", tag: "", slug: "", page: job.page.name, internal: !!job.page.internal, uses: 0 };
        set?.variants.push(definition);
        ctx.components.set(n.id, definition);
      }
      if (n.type === "INSTANCE") {
        if (!inInstance) uses.set(n.componentId, (uses.get(n.componentId) ?? 0) + 1);
        if (n.missingSymbol) missing++;
      }
      for (const c of n.children ?? []) walk(c, inInstance || n.type === "INSTANCE", n.isStateGroup ? definition : undefined);
    };
    for (const root of Array.isArray(data) ? data : [data]) walk(root, false);
  }

  for (const c of ctx.components.values()) {
    c.uses = c.variants.length ? c.variants.reduce((sum, v) => sum + (uses.get(v.id) ?? 0), 0) : (uses.get(c.id) ?? 0);
  }
  // sets and standalone components get a unique tag and file name; the most used keeps the plain one
  const catalogue = [...ctx.components.values()].filter((c) => !c.set).sort((a, b) => b.uses - a.uses || (a.id < b.id ? -1 : 1));
  const tags = new Set(BUILTIN);
  const slugs = new Set(["index"]);
  for (const c of catalogue) {
    const base = pascal(c.name).replace(/^(\d)/, "C$1");
    c.tag = base;
    for (let i = 2; tags.has(c.tag); i++) c.tag = base + i;
    tags.add(c.tag);
    c.slug = slug(c.name);
    for (let i = 2; slugs.has(c.slug); i++) c.slug = `${slug(c.name)}-${i}`;
    slugs.add(c.slug);
  }
  for (const set of variableSets) {
    const col = tokens.collections.find((c) => c.key === set.key);
    for (const mode of set.variableSetModes ?? []) {
      const found = col?.modes.find((m: any) => m.name === mode.name);
      if (found) for (const ref of [set.key, set.id]) ctx.modes.set(`${ref}|${mode.id}`, `${col.slug}:${found.slug}`);
    }
  }

  for (const d of ["outlines", "components"]) await rm(join(exportDir, d), { recursive: true, force: true });
  const write = async (path: string, data: string) => {
    await mkdir(dirname(join(exportDir, path)), { recursive: true });
    await Bun.write(join(exportDir, path), data);
  };
  const flush = async (files: Map<string, string>) => {
    for (const [path, content] of files) await write(path, content);
  };

  // component catalogue
  const index: string[] = [];
  const fileLines: number[] = [];
  for (const c of catalogue) {
    const variants = c.variants.length ? [...c.variants].sort((a, b) => (uses.get(b.id) ?? 0) - (uses.get(a.id) ?? 0)) : [c];
    const definition = (v: Component): Block => {
      const b = block(ctx, v.node, undefined, defNames(v));
      b.tag = v.node.type === "SYMBOL" && !isIcon(v.node) ? "Component" : b.tag;
      return b;
    };
    const defs = propDefs(variants[0]!);
    const axes: Record<string, string[]> = {};
    for (const d of defs.filter((d) => d.type === "VARIANT")) {
      const name = camel(d.name);
      axes[name] = [...new Set(c.variants.map((v) => propValues(ctx, { componentId: v.id } as any as N).find(([k]) => k === name)?.[1]).filter(Boolean) as string[])];
    }
    const defaults = new Map(propValues(ctx, { componentId: variants[0]!.id } as any as N));
    const props = defs.filter((d) => d.type !== "VARIANT").map((d) => ({ name: camel(d.name), type: d.type, default: defaults.get(camel(d.name)) }));

    const path = `components/${c.slug}`;
    const title = `// <${c.tag}> ${quote(c.name)} #${c.id} — ${c.uses} uses` +
      (Object.keys(axes).length ? `\n// variants: ${Object.entries(axes).map(([k, v]) => `${k}=${v.map(value).join("|")}`).join("  ")}` : "") +
      (props.length ? `\n// props: ${props.map((p) => `${p.name}:${p.type.toLowerCase()}=${quote(p.default ?? "")}`).join("  ")}` : "");
    const files = new Map<string, string>();
    const main = definition(variants[0]!);
    split(main, path, files);
    let text = title + "\n" + (c.variants.length ? `\n// ${renderProps(propValues(ctx, { componentId: variants[0]!.id } as any as N).filter(([k]) => axes[k]))} (most used; full)\n` : "") + files.get(`${path}.jsx`)!;
    for (const v of variants.slice(1)) {
      const values = propValues(ctx, { componentId: v.id } as any as N).filter(([k]) => axes[k]);
      const label = renderProps(values) || quote(v.name);
      const full = definition(v);
      const diff = variantDiff(main, full);
      const whole = lines(full);
      const compact = diff.length < whole.length * 0.7;
      text += `\n// ${label} #${v.id} ${compact ? "(diff against the first)" : "(full)"}\n` + (compact ? diff.join("\n") || "// identical" : whole.join("\n")) + "\n";
    }
    files.set(`${path}.jsx`, text);
    fileLines.push(...[...files.values()].map((t) => t.split("\n").length - 1));
    await flush(files);
    index.push(
      JSON.stringify({
        tag: c.tag, name: c.name, id: c.id, uses: c.uses, page: c.page, internal: c.internal || undefined,
        width: c.node.size && Math.round(c.node.size.x), height: c.node.size && Math.round(c.node.size.y),
        axes: Object.keys(axes).length ? axes : undefined,
        props: props.length ? props : undefined,
        variants: c.variants.length ? Object.fromEntries(c.variants.map((v) => [v.id, v.name])) : undefined,
        outline: `${path}.jsx`,
      }),
    );
  }
  await write("components/index.json", `[\n${index.join(",\n")}\n]\n`);

  // pass 2: one outline per frame
  const outlineLines: number[] = [];
  let outlines = 0;
  for (const job of jobs) {
    if (!job.frame) continue;
    const root: N = await readJson(join(exportDir, job.path));
    const definition = ctx.components.get(root.id);
    const path = job.path.replace(/^pages\//, "outlines/").replace(/\.json$/, "");
    const files = new Map<string, string>();
    if (definition) {
      const c = definition.set ?? definition;
      files.set(`${path}.jsx`, `<Component #${root.id} ${quote(root.name ?? "")} see=components/${c.slug}.jsx>\n`);
    } else split(block(ctx, root), path, files);
    outlines++;
    outlineLines.push(...[...files.values()].map((t) => t.split("\n").length - 1));
    await flush(files);
  }
  await write("outlines/node-index.json", JSON.stringify({ files: nodeFiles, nodes: nodeIndex }));

  if (ctx.unresolved.size) warnings.push(`${ctx.unresolved.size} referenced variables are not in the file: their raw values are written instead of var()`);
  if (missing) warnings.push(`${missing} instances (nested ones included) use a component that is not in the file: tagged \`missing\`, content is partial`);
  await write("AGENTS.md", agentsMd(file, catalogue, tokens, (await optionalJson(join(exportDir, "tokens/fonts.json")))?.fonts ?? [], warnings));

  const stats = (a: number[]) => {
    const s = [...a].sort((x, y) => x - y);
    return `${s.length} files, lines median ${s[s.length >> 1] ?? 0}, p95 ${s[Math.floor(s.length * 0.95)] ?? 0}, max ${s.at(-1) ?? 0}`;
  };
  if (import.meta.main) console.log(`outlines/: ${stats(outlineLines)}\ncomponents/: ${stats(fileLines)}`);
  return { outlines, components: catalogue.length, warnings };
}

function agentsMd(file: any, catalogue: Component[], tokens: { collections: any[]; styles: any[] }, fonts: any[], warnings: string[]): string {
  const pages = file.pages.map((p: any) => `- ${quote(p.name)} (\`${p.slug}\`): ${p.frames.length} frames${p.internal ? " (hidden library page)" : ""}`);
  const top = catalogue.slice(0, 40).map((c) => `- \`<${c.tag}>\` ${c.uses}× ${c.variants.length ? `(${c.variants.length} variants) ` : ""}→ components/${c.slug}.jsx`);
  const families = new Map<string, Set<string>>();
  for (const f of fonts) (families.get(f.family) ?? families.set(f.family, new Set()).get(f.family)!).add(`${f.weight ?? "?"}${f.italic ? " italic" : ""} (${f.style})`);
  const failed = file.failedImages ?? [];
  return `# ${file.name}: Figma export

Your task is presumably to build a static website from this design. Everything is local; you do not need Figma.
Source: ${file.source} (exported ${file.exported_at})

## Reading order
Read files whole, not their first lines. A frame made of component instances has its layout in \`components/\`: read the
file of every component the frame uses before you write its CSS.
1. This file.
2. \`file.json\`: every page and its frames (id, name, size, \`path\` under pages/). It is large-ish; grep it.
3. \`tokens/variables.css\`, \`tokens/styles.css\`: link both in the site as they are, and style with their variables and
   classes. Do not retype their values or invent your own.
4. \`components/index.json\`: one component per line; grep by tag. Then \`components/<slug>.jsx\`.
5. \`outlines/\`: the design. Same path as the frame's JSON: \`pages/a/b.json\` → \`outlines/a/b.jsx\`.
6. \`html/\`: the render of each frame. Look at it in a browser before and after you build the frame (next section).
7. Only on demand: one node's full JSON (below). Never read a \`pages/*.json\` file whole (megabytes).

## Check your work against the render
\`html/pages/<path>.html\` is the picture of a frame, at the same path as its outline. Figma screenshots are not included, so
this render is the visual reference. A build that was not compared with it is not verified.
- Before building a frame, open its render in a browser at the frame's width (\`file.json\`) and take a full-page screenshot.
  If the browser refuses \`file://\`, serve this folder (\`python3 -m http.server\`) and open the render over http.
- After building, screenshot your page at the same width and compare section by section: order, heights, columns,
  spacing, type sizes, images. Each element of the render has a \`data-node-id\`: find that id in the outline to fix a difference.
- Look at the html files, do not read them as text: they are minified.
- Where the render and an outline disagree, the outline and the node JSON are right.

## Folders
| path | content |
| --- | --- |
| outlines/ | compact layer tree of every top-level frame |
| components/ | component catalogue and each component's own outline |
| tokens/ | variables.css, styles.css (use these); variables.json, styles.json, fonts.json, tokens.json (W3C) |
| assets/images/ | original image fills, full resolution (large: resize/convert before shipping) |
| assets/svg/ | vector art; \`index.json\` maps node ids to files |
| html/ | per-frame HTML render to open in a browser; every element has \`data-node-id\` |
| pages/ | full resolved JSON trees (source of the outlines) |

## Outline syntax
One visible layer per line, children indented, no closing tags, z-order first = bottom.
\`<Tag #nodeId "layer name" attrs>text\`. Numbers are px. Absent attribute = default/none. Hidden layers are omitted.

Tags: Frame, Group, Text, Img, Rect, Ellipse, Line, Icon/Vector (vector art, collapsed), Section, Component / ComponentSet
(a definition; \`see=\` points to its file). Any other tag is a component instance, see below.

| attr | meaning |
| --- | --- |
| w h | size. \`640\` fixed; \`hug(640)\` sized by content; \`fill(640)\` stretches in the parent's auto layout. Number = size in the design |
| x y | position in parent, only when the parent is not auto layout (or with \`pos=absolute\`) |
| pin-x pin-y | what x/y stick to on resize: right/bottom, center, stretch, scale (default left/top) |
| rotate flip | degrees (clockwise); mirrored |
| flex | row, col, grid (= auto layout). \`wrap\`, gap, row-gap, justify (center/end/between), items (center/end/baseline) |
| cols rows cell span | grid tracks; child \`cell=row/column\` (1-based), \`span=rows/columns\` |
| p | padding, CSS shorthand order (top right bottom left) |
| bg | background paints, topmost first, joined by \` + \`. \`var(--x)/50%\` = token at 50% paint opacity |
| color | text colour; fill/stroke of vector art; stroke of a Line |
| src fit crop | image file; cover/contain/crop/tile; crop = \`x y w h\` of the source image as % |
| border border-t/r/b/l | \`width colour [dashed] [outside/center]\` (default inside: use box-sizing: border-box) |
| r | border-radius: one value or \`tl tr br bl\` |
| shadow | \`[inset] x y blur spread colour\`, comma separated, or a \`var(--shadow-*)\` |
| blur backdrop-blur | CSS blur() px |
| opacity blend clip mask | \`clip\` = overflow hidden; \`mask\` masks the siblings after it |
| class | text style class from tokens/styles.css (font, size, weight, line height) |
| font tracking | only when no style: \`Family Style size/lineHeight\`; letter spacing |
| align valign case decoration truncate | text alignment, text-transform, decoration, max lines with ellipsis |
| mode | variable mode from this layer down: \`collection:mode\` → \`data-collection="mode"\` attribute on the element |
| on:click on:hover href | prototype links: \`#nodeId\` of the destination (or hover state), or URL |

\`var(--x)\` always comes from tokens/variables.css or styles.css; literal hex/px means nothing was bound.
In Text, \`\\n\` is a line break and \`• \`/\`1. \` mark list items. \`~ range "…": …\` styles part of the text above it.

### Component instances
\`<Button #id state="Default" label="Go" showIcon="true" | w=hug(120) h=40 bg=var(--x)>\`
- Before \`|\`: variant values and component properties (instance swaps name the swapped-in component's tag).
- After \`|\`: size/position, then only the root properties that differ from the component. Everything else is in
  \`components/\`: build each component once, then apply these.
- Indented \`~\` lines are changes the properties do not express. \`~ "layer" #id: attr=value\` changes that sublayer
  (\`none\` removes it, \`hidden\` hides it, \`text="…"\` replaces its text). \`~ shown\`/\`~ added\`: extra layers, listed below.
  \`~ swapped\`: a nested instance replaced by the one below. \`~ in\`: changes inside the nested instance.
  Sublayer ids are \`I<instance>;<layer id in the component>\`.
- \`missing\`: the component is not in the file (deleted library component); only its box and overridden label text are
  known (no \`label\` = unknown default text). Its tag may equal a catalogue tag: that is probably, not certainly, the
  same design, so style it from that file or from a sibling and reuse one design for all.

### Component files
Header comments give variants and props. The first (most used) variant is complete; the others are either complete or a
diff against the first: \`~ ./path/of/layer: attr=value\`, \`+ in ./path:\` added layers, \`- ./path\` removed.
\`if=prop\` shown only when that boolean is true (\`hidden\` = off by default), \`text-prop=\`/\`swap-prop=\` bound to a property.

### Large frames
Over ~${SPLIT_AT} lines an outline is split: \`<head> → outlines/…/NN-name.jsx (n lines)\` stands for that child's subtree.

## Looking things up
- Full JSON of one node: \`figma-export node <this folder> '<nodeId>'\` (or \`bun run <figma-exporter>/src/cli.ts node …\`) (quote it: \`;\`).
  Without the tool: \`outlines/node-index.json\` maps a node id (for \`I12:3;…\` ids use \`12:3\`) to the file to search.
- HTML render: \`pages/a/b.json\` → \`html/pages/a/b.html\`; inside it search for \`data-node-id="<id>"\`. \`html/index.html\` lists all.
- SVG: the \`svg=\` path on the line, else \`assets/svg/index.json\` by node id or component id.
- Find text or a layer: \`grep -rn "text" outlines components\`.

## Auto layout → CSS
\`flex=row|col\` → \`display:flex; flex-direction\`. justify → justify-content (between = space-between), items → align-items
(default flex-start: set it, CSS defaults to stretch). \`w=fill\` along the flex direction → \`flex:1 1 0; min-width:0\`;
across it → \`align-self:stretch\`. \`hug\` → no explicit size. Fixed → width/height plus \`flex-shrink:0\`.
No \`flex\` → \`position:relative\` container with absolutely positioned children at x/y (consider turning into flex yourself).
Widths are those of the designed artboard: make top-level sections fluid.

## Fidelity limits
- Outlines and html/ are reconstructions from the file data, not Figma's own rendering. There are no screenshots from Figma: html/ is
  the visual reference.
- Font files are not included (below); commercial or trial fonts need a licence.
- \`var()\` values follow the CSS cascade; Figma's literal values for non-default modes are in the full JSON.
- Not shown: layout grids, constraints of auto-layout children, min/max sizes, stroke joins/caps, gradient handle
  positions, animation timing. All are in the full JSON.
- A resized sublayer inside an instance is only reported when the instance has its component's size; moved sublayers never.
- Some resized vector geometry is scaled linearly (approximate strokes).

## This export
### Pages
${pages.join("\n")}

### Components: ${catalogue.length} (${catalogue.filter((c) => c.uses).length} used); most used
${top.join("\n")}

### Fonts
${[...families].map(([family, weights]) => `- ${family}: ${[...weights].join(", ")}`).join("\n") || "- none"}

### Token collections (modes; first is the default, others via data-<slug>="<mode>")
${tokens.collections.map((c) => `- ${c.name} (\`${c.slug}\`): ${c.variables.length} variables; modes ${c.modes.map((m: any) => m.slug).join(", ")}`).join("\n") || "- none"}
- Styles: ${tokens.styles.length} (${tokens.styles.filter((s) => s.type === "TEXT").length} text), in tokens/styles.css

### Export problems
${[...warnings.map((w) => `- ${w}`), ...(failed.length ? [`- ${failed.length} images failed to download: ${failed.slice(0, 10).map((f: any) => f.hash).join(", ")}`] : [])].join("\n") || "- none"}
`;
}

export async function lookupNode(exportDir: string, nodeId: string): Promise<N> {
  const { files, nodes } = await Bun.file(join(exportDir, "outlines/node-index.json")).json();
  const top = nodeId.startsWith("I") ? nodeId.slice(1).split(";")[0]! : nodeId;
  const path = files[nodes[top]];
  if (!path) throw new Error(`no node ${nodeId}`);
  const data = await Bun.file(join(exportDir, path)).json();
  const stack: N[] = Array.isArray(data) ? [...data] : [data];
  for (let n = stack.pop(); n; n = stack.pop()) {
    if (n.id === nodeId) return n;
    for (const c of n.children ?? []) stack.push(c);
  }
  throw new Error(`no node ${nodeId} in ${path}`);
}

/** `node <dir> <id>` or `<dir>`; exported so the main CLI (and its compiled binary) can dispatch to it. */
export async function outlineCli(args: string[]) {
  if (args[0] === "node" && args.length === 3) return console.log(JSON.stringify(await lookupNode(args[1]!, args[2]!), null, 1));
  if (args.length !== 1) throw new Error("usage: outline <exportDir> | outline node <exportDir> <nodeId>");
  const started = performance.now();
  const { outlines, components, warnings } = await outline(args[0]!);
  console.log(`${outlines} outlines, ${components} components in ${((performance.now() - started) / 1000).toFixed(1)}s`);
  for (const w of warnings) console.log(`Warning: ${w}`);
}

if (import.meta.main)
  outlineCli(process.argv.slice(2)).catch((e) => {
    console.error(`Error: ${e.message}`);
    process.exit(1);
  });
