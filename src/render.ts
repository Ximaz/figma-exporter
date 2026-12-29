#!/usr/bin/env bun
// Post-process of an export directory: assets/svg/*.svg (deduplicated icons) and html/**.html (one per frame).
//
// Approximations (counted in `warnings` when they occur):
//  - fonts are not bundled, fallbacks change text metrics
//  - image adjustments (paintFilter), GLASS effects, non-rectangular masks inside auto-layout
//  - gradient strokes use border-image (no rounded corners)
//
// Colours bound to variables are re-resolved (see variableResolver): the baked paint colour in the tree is
// only Figma's cache and is stale wherever a layer or an ancestor selects another variable mode.
import { rm } from "node:fs/promises";
import { join, resolve } from "node:path";
import { slug } from "./cli.ts";
import { decodeDocument } from "./fetch.ts";
import type { TreeNode } from "./tree.ts";

type Box = [number, number, number, number]; // x0 y0 x1 y1
type Matrix = { m00: number; m01: number; m02: number; m10: number; m11: number; m12: number };
type Warn = (what: string) => void;

const num = (v: number) => String(Math.round(v * 1000) / 1000 || 0);
const px = (v: number) => (Math.abs(v) < 0.0005 ? "0" : `${num(v)}px`);
const esc = (s: string) => s.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;").replace(/"/g, "&quot;");
const visible = <T extends { visible?: boolean }>(list: T[] | undefined): T[] => (list ?? []).filter((p) => p.visible !== false);
const paintsOf = (list: any[] | undefined) => visible(list).filter((p) => p.opacity !== 0);
const kids = (n: TreeNode) => (n.children ?? []).filter((c) => c.visible !== false);

export function rgba(color: any, opacity = 1): string {
  const c = (v: number) => Math.round(v * 255);
  return `rgba(${c(color.r)},${c(color.g)},${c(color.b)},${num((color.a ?? 1) * opacity)})`;
}

const BLEND: Record<string, string> = { LINEAR_BURN: "multiply", LINEAR_DODGE: "plus-lighter" };
const blend = (mode?: string) =>
  !mode || mode === "NORMAL" || mode === "PASS_THROUGH" ? "" : (BLEND[mode] ?? mode.toLowerCase().replace(/_/g, "-"));

/** Is the 2x2 part of the transform the identity (pure translation)? */
const translationOnly = (t: Matrix) =>
  Math.abs(t.m00 - 1) < 1e-4 && Math.abs(t.m11 - 1) < 1e-4 && Math.abs(t.m01) < 1e-4 && Math.abs(t.m10) < 1e-4;

/** CSS / SVG matrix() argument order is column-major. */
const matrixArgs = (t: Matrix, sep: string, tx = t.m02, ty = t.m12) => [t.m00, t.m10, t.m01, t.m11, tx, ty].map((v) => +v.toFixed(5)).join(sep);

export function transformCss(t: Matrix | undefined): string {
  if (!t) return "left:0;top:0;";
  if (translationOnly(t)) return `left:${px(t.m02)};top:${px(t.m12)};`;
  return `left:0;top:0;transform-origin:0 0;transform:matrix(${matrixArgs(t, ",")});`;
}

/**
 * Figma's paint transform maps node-normalised coords to gradient space, where the value is u
 * (linear: from (0,.5) to (1,.5)). Returns the gradient vector in node pixels and the CSS equivalent.
 */
export function linearGradient(t: Matrix | undefined, w: number, h: number) {
  const m = t ?? { m00: 1, m01: 0, m02: 0, m10: 0, m11: 1, m12: 0 };
  const a = m.m00 / (w || 1);
  const b = m.m01 / (h || 1);
  const len2 = a * a + b * b || 1;
  const len = Math.sqrt(len2);
  const center = a * (w / 2) + b * (h / 2) + m.m02; // u at the box centre
  const at = (u: number) => [w / 2 + (a * (u - center)) / len2, h / 2 + (b * (u - center)) / len2] as const;
  const angle = ((Math.atan2(a, -b) * 180) / Math.PI + 360) % 360;
  const rad = (angle * Math.PI) / 180;
  const line = Math.abs(w * Math.sin(rad)) + Math.abs(h * Math.cos(rad)) || 1;
  /** position of stop u along the CSS gradient line, in percent */
  const percent = (u: number) => (0.5 + (u - center) / len / line) * 100;
  return { angle, p0: at(0), p1: at(1), percent };
}

/** One paint -> a CSS <image> usable in `background`. Images are handled by imageLayer. */
export function paintCss(p: any, w: number, h: number, warn: Warn = () => {}): string | undefined {
  const opacity = p.opacity ?? 1;
  if (p.type === "SOLID") {
    const c = rgba(p.color, opacity);
    return `linear-gradient(${c},${c})`;
  }
  if (!p.type?.startsWith("GRADIENT_") || !p.stops) return void warn(`paint ${p.type}`);
  if (p.type === "GRADIENT_LINEAR") {
    const g = linearGradient(p.transform, w, h);
    return `linear-gradient(${num(g.angle)}deg,${p.stops.map((s: any) => `${rgba(s.color, opacity)} ${num(g.percent(s.position))}%`).join(",")})`;
  }
  if (p.type !== "GRADIENT_RADIAL") warn(`paint ${p.type} drawn as radial`);
  // centre (.5,.5), radius .5 in gradient space
  const m = p.transform ?? { m00: 1, m01: 0, m02: 0, m10: 0, m11: 1, m12: 0 };
  const det = m.m00 * m.m11 - m.m01 * m.m10 || 1;
  const cx = (m.m11 * (0.5 - m.m02) - m.m01 * (0.5 - m.m12)) / det;
  const cy = (m.m00 * (0.5 - m.m12) - m.m10 * (0.5 - m.m02)) / det;
  const rx = (0.5 * Math.hypot(m.m11, m.m01)) / Math.abs(det);
  const ry = (0.5 * Math.hypot(m.m10, m.m00)) / Math.abs(det);
  const stops = p.stops.map((s: any) => `${rgba(s.color, opacity)} ${num(s.position * 100)}%`).join(",");
  return `radial-gradient(${px(rx * w)} ${px(ry * h)} at ${px(cx * w)} ${px(cy * h)},${stops})`;
}

function imageLayer(p: any, w: number, h: number, prefix: string, warn: Warn) {
  if (!p.image?.file) return void warn("image without file");
  if (p.paintFilter) warn("image adjustments (paintFilter) ignored");
  if (p.rotation) warn("image rotation ignored");
  const image = `url('${prefix}${p.image.file}')`;
  const mode = p.imageScaleMode ?? "FILL";
  if (mode === "FIT") return { image, position: "center", size: "contain", repeat: "no-repeat" };
  if (mode === "TILE") {
    const s = p.scale ?? 1;
    const size = p.originalImageWidth ? `${px(p.originalImageWidth * s)} ${px(p.originalImageHeight * s)}` : "auto";
    return { image, position: "0 0", size, repeat: "repeat" };
  }
  if (mode === "STRETCH" && p.transform) {
    const { m00, m01, m02, m10, m11, m12 } = p.transform as Matrix;
    if (Math.abs(m01) > 1e-3 || Math.abs(m10) > 1e-3) warn("rotated image crop approximated");
    const axis = (scale: number, offset: number, box: number) =>
      Math.abs(1 - scale) > 1e-4 ? `${num((offset / (1 - scale)) * 100)}%` : px(-offset * box);
    return {
      image,
      position: `${axis(m00 || 1, m02, w)} ${axis(m11 || 1, m12, h)}`,
      size: `${num(100 / (m00 || 1))}% ${num(100 / (m11 || 1))}%`,
      repeat: "no-repeat",
    };
  }
  return { image, position: "center", size: "cover", repeat: "no-repeat" };
}

/** Fill paints -> either declarations on the element, or separate layer divs when CSS backgrounds cannot express them. */
function fills(paints: any[], w: number, h: number, prefix: string, warn: Warn): { style: string; layers: string } {
  const list = paintsOf(paints);
  const built = list.map((p) => {
    if (p.type === "IMAGE") return imageLayer(p, w, h, prefix, warn);
    const image = paintCss(p, w, h, warn);
    return image ? { image, position: "0 0", size: "auto", repeat: "no-repeat" } : undefined;
  });
  const items = list.map((paint, i) => ({ paint, css: built[i]! })).filter((x) => x.css);
  if (!items.length) return { style: "", layers: "" };
  if (items.length === 1 && items[0]!.paint.type === "SOLID" && !blend(items[0]!.paint.blendMode))
    return { style: `background:${rgba(items[0]!.paint.color, items[0]!.paint.opacity ?? 1)};`, layers: "" };
  const needsLayers = items.some((x) => x.paint.type === "IMAGE" && (x.paint.opacity ?? 1) < 1) || !!blend(items[0]!.paint.blendMode);
  if (needsLayers) {
    const layers = items.map(({ paint: p, css }) => {
      let style = `background:${css.image} ${css.position}/${css.size} ${css.repeat};`;
      if (p.type === "IMAGE" && (p.opacity ?? 1) < 1) style += `opacity:${num(p.opacity)};`;
      if (blend(p.blendMode)) style += `mix-blend-mode:${blend(p.blendMode)};`;
      return `<i class="f" style="${style}"></i>`;
    });
    return { style: "isolation:isolate;", layers: layers.join("") };
  }
  const top = [...items].reverse(); // CSS lists the top layer first
  let style = `background:${top.map(({ css }) => `${css.image} ${css.position}/${css.size} ${css.repeat}`).join(",")};`;
  if (top.some((x) => blend(x.paint.blendMode))) style += `background-blend-mode:${top.map((x) => blend(x.paint.blendMode) || "normal").join(",")};`;
  return { style, layers: "" };
}

function radius(n: TreeNode): string {
  const corners = ["TopLeft", "TopRight", "BottomRight", "BottomLeft"].map((c) => n[`rectangle${c}CornerRadius`]);
  if (corners.some((c) => c !== undefined)) return corners.some(Boolean) ? corners.map((c) => px(c ?? 0)).join(" ") : "";
  return n.cornerRadius ? px(n.cornerRadius) : "";
}

/** Strokes of a box, drawn as an overlay above the children (as Figma does). */
function strokeOverlay(n: TreeNode, warn: Warn): { overlay: string; shadow: string } {
  const none = { overlay: "", shadow: "" };
  const paint = paintsOf(n.strokePaints).at(-1);
  if (!paint) return none;
  const base = n.strokeWeight ?? 0;
  const w = n.borderStrokeWeightsIndependent
    ? [n.borderTopWeight, n.borderRightWeight, n.borderBottomWeight, n.borderLeftWeight].map((v) => v ?? 0)
    : [base, base, base, base];
  if (!w.some(Boolean)) return none;
  const align = n.strokeAlign ?? "INSIDE";
  const color = paint.color ? rgba(paint.color, paint.opacity ?? 1) : undefined;
  const dashed = !!n.dashPattern?.length;
  // outside strokes of a clipping box would be cut off by its own overflow: use a shadow
  if (align === "OUTSIDE" && color && !dashed && w.every((v) => v === w[0])) return { overlay: "", shadow: `0 0 0 ${px(w[0]!)} ${color}` };
  const k = align === "OUTSIDE" ? 1 : align === "CENTER" ? 0.5 : 0;
  let style = `inset:${w.map((v) => px(-v * k)).join(" ")};border-style:${dashed ? "dashed" : "solid"};border-width:${w.map(px).join(" ")};`;
  if (color) style += `border-color:${color};`;
  else {
    const image = paintCss(paint, n.size?.x ?? 0, n.size?.y ?? 0, warn);
    if (!image) return none;
    warn("gradient stroke without rounded corners (border-image)");
    style += `border-image:${image} 1;`;
  }
  if (blend(paint.blendMode)) style += `mix-blend-mode:${blend(paint.blendMode)};`;
  return { overlay: `<i class="s" style="${style}"></i>`, shadow: "" };
}

type Effects = { shadows: string[]; inset: string[]; css: string };

function effects(n: TreeNode, followAlpha: "box" | "alpha" | "text", warn: Warn): Effects {
  const out: Effects = { shadows: [], inset: [], css: "" };
  const filters: string[] = [];
  const textShadows: string[] = [];
  for (const e of visible<any>(n.effects)) {
    const { x = 0, y = 0 } = e.offset ?? {};
    const color = e.color ? rgba(e.color) : "rgba(0,0,0,.25)";
    switch (e.type) {
      case "DROP_SHADOW":
        if (followAlpha === "box") out.shadows.push(`${px(x)} ${px(y)} ${px(e.radius ?? 0)} ${px(e.spread ?? 0)} ${color}`);
        else if (followAlpha === "text") textShadows.push(`${px(x)} ${px(y)} ${px(e.radius ?? 0)} ${color}`);
        else filters.push(`drop-shadow(${px(x)} ${px(y)} ${px((e.radius ?? 0) / 2)} ${color})`);
        break;
      case "INNER_SHADOW":
        if (followAlpha === "box") out.inset.push(`inset ${px(x)} ${px(y)} ${px(e.radius ?? 0)} ${px(e.spread ?? 0)} ${color}`);
        else warn("inner shadow on text/vector skipped");
        break;
      case "FOREGROUND_BLUR":
        filters.push(`blur(${px((e.radius ?? 0) / 2)})`);
        break;
      case "GLASS":
        warn("GLASS effect approximated by backdrop blur");
      // falls through
      case "BACKGROUND_BLUR": {
        const f = `blur(${px((e.radius ?? 0) / 2)})`;
        out.css += `-webkit-backdrop-filter:${f};backdrop-filter:${f};`;
        break;
      }
      default:
        warn(`effect ${e.type} skipped`);
    }
  }
  if (filters.length) out.css += `filter:${filters.join(" ")};`;
  if (textShadows.length) out.css += `text-shadow:${textShadows.join(",")};`;
  return out;
}

// --- variables ------------------------------------------------------------------------------------

const FLOAT_FIELDS: Record<string, string> = {
  STACK_SPACING: "stackSpacing",
  STACK_COUNTER_SPACING: "stackCounterSpacing",
  STACK_PADDING_LEFT: "stackHorizontalPadding",
  STACK_PADDING_TOP: "stackVerticalPadding",
  STACK_PADDING_RIGHT: "stackPaddingRight",
  STACK_PADDING_BOTTOM: "stackPaddingBottom",
  STROKE_WEIGHT: "strokeWeight",
  BORDER_TOP_WEIGHT: "borderTopWeight",
  BORDER_RIGHT_WEIGHT: "borderRightWeight",
  BORDER_BOTTOM_WEIGHT: "borderBottomWeight",
  BORDER_LEFT_WEIGHT: "borderLeftWeight",
  RECTANGLE_TOP_LEFT_CORNER_RADIUS: "rectangleTopLeftCornerRadius",
  RECTANGLE_TOP_RIGHT_CORNER_RADIUS: "rectangleTopRightCornerRadius",
  RECTANGLE_BOTTOM_LEFT_CORNER_RADIUS: "rectangleBottomLeftCornerRadius",
  RECTANGLE_BOTTOM_RIGHT_CORNER_RADIUS: "rectangleBottomRightCornerRadius",
};

const gid = (g: any): string => (typeof g === "string" ? g : g ? `${g.sessionID}:${g.localID}` : "");

/**
 * Returns a function that rewrites, in place, every `color` bound to a variable in a tree with the value of
 * that variable in the mode in effect there (`variableModeBySetMap`, inherited from the ancestors).
 */
export function variableResolver(nodeChanges: any[]) {
  const table = (type: string) => {
    const map = new Map<string, any>();
    for (const n of nodeChanges) {
      if (n.type !== type || n.phase === "REMOVED") continue;
      map.set(gid(n.guid), n);
      if (n.key && (!map.has(n.key) || map.get(n.key).isSoftDeleted)) map.set(n.key, n);
    }
    return (ref: any): any => ref && map.get(ref.guid ? gid(ref.guid) : ref.assetRef ? ref.assetRef.key : gid(ref));
  };
  const findVar = table("VARIABLE");
  const findSet = table("VARIABLE_SET");
  const firstMode = (set: any) =>
    gid([...(set?.variableSetModes ?? [])].sort((a, b) => (a.sortPosition < b.sortPosition ? -1 : 1))[0]?.id);

  function lookup(alias: any, modes: Map<any, string>): any {
    for (let v = findVar(alias), hops = 0; v && hops < 16; hops++) {
      const set = findSet(v.variableSetID);
      const entries: any[] = v.variableDataValues?.entries ?? [];
      const mode = modes.get(set) ?? firstMode(set);
      const data = (entries.find((e) => gid(e.modeID) === mode) ?? entries[0])?.variableData?.value;
      if (!data?.alias) return data;
      v = findVar(data.alias);
    }
  }

  return function apply(node: any, inherited: Map<any, string> = new Map()): void {
    let modes = inherited;
    for (const e of node.variableModeBySetMap?.entries ?? []) {
      const set = findSet(e.variableSetID);
      if (!set || !e.variableModeID) continue;
      if (modes === inherited) modes = new Map(inherited);
      modes.set(set, gid(e.variableModeID));
    }
    const resolved = (alias: any) => lookup(alias, modes);
    // Inside an instance the baked numbers are the component's (default mode); the instance may sit in another mode.
    // ponytail: top-level nodes keep Figma's baked numbers (they are in sync); sizes come from derived layout data.
    if (String(node.id ?? "").startsWith("I"))
      for (const e of node.variableConsumptionMap?.entries ?? []) {
        const field = FLOAT_FIELDS[e.variableField];
        const n = field && resolved(e.variableData?.value?.alias)?.floatValue;
        if (typeof n === "number") node[field] = n;
      }
    const visit = (value: any) => {
      if (!value || typeof value !== "object") return;
      if (Array.isArray(value)) return value.forEach(visit);
      const alias = value.colorVar?.value?.alias;
      if (alias) value.color = resolved(alias)?.colorValue ?? value.color;
      for (const k in value) if (k !== "colorVar") visit(value[k]);
    };
    for (const k of ["fillPaints", "strokePaints", "effects"]) visit(node[k]);
    visit(node.textData?.styleOverrideTable);
    for (const child of node.children ?? []) apply(child, modes);
  };
}

// --- SVG ------------------------------------------------------------------------------------------

const SHAPES = new Set(["VECTOR", "BOOLEAN_OPERATION", "LINE", "ELLIPSE", "STAR", "REGULAR_POLYGON"]);
const RECTS = new Set(["RECTANGLE", "ROUNDED_RECTANGLE"]);
const CONTAINERS = new Set(["FRAME", "SYMBOL", "INSTANCE"]);
const ICON_MAX = 1024;

const hasImage = (n: TreeNode) => [...paintsOf(n.fillPaints), ...paintsOf(n.strokePaints)].some((p) => p.type === "IMAGE");

/** A container that is nothing but vector art (icon, logo, illustration). */
export function isIcon(n: TreeNode): boolean {
  if (!CONTAINERS.has(n.type) || n.missingSymbol || n.isStateGroup || Math.max(n.size?.x ?? 0, n.size?.y ?? 0) > ICON_MAX) return false;
  let vectors = 0;
  const all = (c: TreeNode): boolean => {
    if (hasImage(c)) return false;
    if (SHAPES.has(c.type)) return ++vectors > 0;
    if (RECTS.has(c.type)) return true;
    return CONTAINERS.has(c.type) && !c.missingSymbol && kids(c).every(all);
  };
  return !hasImage(n) && kids(n).every(all) && vectors > 0;
}

const union = (a: Box | undefined, b: Box | undefined): Box | undefined =>
  !a ? b : !b ? a : [Math.min(a[0], b[0]), Math.min(a[1], b[1]), Math.max(a[2], b[2]), Math.max(a[3], b[3])];

/** Bounds of path points, control points included (conservative). Our paths only contain M L Q C Z. */
function pathBounds(d: string): Box | undefined {
  const v = d.match(/-?\d*\.?\d+(?:e-?\d+)?/g);
  if (!v) return;
  const b: Box = [Infinity, Infinity, -Infinity, -Infinity];
  for (let i = 0; i + 1 < v.length; i += 2) {
    const x = +v[i]!, y = +v[i + 1]!;
    if (x < b[0]) b[0] = x;
    if (y < b[1]) b[1] = y;
    if (x > b[2]) b[2] = x;
    if (y > b[3]) b[3] = y;
  }
  return b;
}

function transformBox(b: Box | undefined, t: Matrix | undefined): Box | undefined {
  if (!b || !t) return b;
  let out: Box | undefined;
  for (const x of [b[0], b[2]])
    for (const y of [b[1], b[3]]) {
      const px = t.m00 * x + t.m01 * y + t.m02, py = t.m10 * x + t.m11 * y + t.m12;
      out = union(out, [px, py, px, py]);
    }
  return out;
}

/**
 * Standalone SVG of a node and its subtree, in the node's local coordinates. Node-level opacity, blend
 * and effects of the root are left to whoever places it, so identical icons dedupe.
 * `box` is the viewBox; it can exceed the node box (strokes).
 */
export function toSvg(root: TreeNode, warn: Warn = () => {}): { svg: string; box: Box } | undefined {
  const defs: string[] = [];
  let ids = 0;
  const def = (make: (id: string) => string) => {
    const id = `d${ids++}`;
    defs.push(make(id));
    return `url(#${id})`;
  };

  const paint = (p: any, w: number, h: number): string | undefined => {
    const opacity = p.opacity ?? 1;
    const style = blend(p.blendMode) ? ` style="mix-blend-mode:${blend(p.blendMode)}"` : "";
    if (p.type === "SOLID") {
      const a = (p.color.a ?? 1) * opacity;
      const hex = "#" + [p.color.r, p.color.g, p.color.b].map((v) => Math.round(v * 255).toString(16).padStart(2, "0")).join("");
      return `fill="${hex}"${a < 1 ? ` fill-opacity="${num(a)}"` : ""}${style}`;
    }
    if (!p.type?.startsWith("GRADIENT_") || !p.stops) return void warn(`svg paint ${p.type} skipped`);
    const stops = p.stops
      .map((s: any) => `<stop offset="${num(s.position)}" stop-color="${rgba(s.color)}"${opacity < 1 ? ` stop-opacity="${num(opacity)}"` : ""}/>`)
      .join("");
    let ref: string;
    if (p.type === "GRADIENT_LINEAR") {
      const { p0, p1 } = linearGradient(p.transform, w, h);
      ref = def((id) => `<linearGradient id="${id}" gradientUnits="userSpaceOnUse" x1="${num(p0[0])}" y1="${num(p0[1])}" x2="${num(p1[0])}" y2="${num(p1[1])}">${stops}</linearGradient>`);
    } else {
      if (p.type !== "GRADIENT_RADIAL") warn(`svg paint ${p.type} drawn as radial`);
      const m = p.transform ?? { m00: 1, m01: 0, m02: 0, m10: 0, m11: 1, m12: 0 };
      const det = m.m00 * m.m11 - m.m01 * m.m10 || 1;
      // gradient space -> node pixels
      const inv = [(w * m.m11) / det, (-h * m.m10) / det, (-w * m.m01) / det, (h * m.m00) / det,
        (w * (m.m01 * m.m12 - m.m11 * m.m02)) / det, (h * (m.m10 * m.m02 - m.m00 * m.m12)) / det];
      ref = def((id) => `<radialGradient id="${id}" gradientUnits="userSpaceOnUse" cx=".5" cy=".5" r=".5" gradientTransform="matrix(${inv.map(num).join(" ")})">${stops}</radialGradient>`);
    }
    return `fill="${ref}"${style}`;
  };

  const paths = (geometry: any[], attrs: string) =>
    geometry.map((g) => (g.path ? `<path d="${g.path}"${g.windingRule === "ODD" ? ' fill-rule="evenodd"' : ""}${attrs}/>` : "")).join("");

  function draw(n: TreeNode): { body: string; box?: Box } {
    const w = n.size?.x ?? 0, h = n.size?.y ?? 0;
    let body = "";
    let box: Box | undefined;
    const fillGeometry: any[] = n.fillGeometry?.filter((g: any) => g.path) ?? [];
    const strokeGeometry: any[] = n.strokeGeometry?.filter((g: any) => g.path) ?? [];
    const fillBox = () => fillGeometry.reduce<Box | undefined>((b, g) => union(b, pathBounds(g.path)), undefined);

    for (const p of paintsOf(n.fillPaints)) {
      const attrs = fillGeometry.length ? paint(p, w, h) : undefined;
      if (!attrs) continue;
      body += paths(fillGeometry, ` ${attrs}`);
      box = union(box, fillBox());
    }
    let clip = "";
    if (CONTAINERS.has(n.type) || n.type !== "BOOLEAN_OPERATION") {
      let mask = "";
      for (const child of kids(n)) {
        const inner = draw(child);
        const t = child.transform as Matrix | undefined;
        const attrs =
          (t && !(translationOnly(t) && !t.m02 && !t.m12) ? ` transform="matrix(${matrixArgs(t, " ")})"` : "") +
          ((child.opacity ?? 1) < 1 ? ` opacity="${num(child.opacity)}"` : "") +
          (blend(child.blendMode) ? ` style="mix-blend-mode:${blend(child.blendMode)}"` : "");
        if (child.mask) {
          // masks every later sibling; ponytail: geometry mask only, soft (alpha) masks become hard edges
          mask = def((id) => `<clipPath id="${id}">${(child.fillGeometry ?? []).map((g: any) => `<path d="${g.path}"${t ? ` transform="matrix(${matrixArgs(t, " ")})"` : ""}/>`).join("")}</clipPath>`);
          continue;
        }
        if (visible<any>(child.effects).length) warn("effects inside an svg asset skipped");
        if (!inner.body) continue;
        let g = attrs ? `<g${attrs}>${inner.body}</g>` : inner.body;
        if (mask) g = `<g clip-path="${mask}">${g}</g>`;
        clip += g;
        box = union(box, transformBox(inner.box, t));
      }
      if (clip && n.frameMaskDisabled === false) {
        const r = n.cornerRadius ? ` rx="${num(n.cornerRadius)}"` : "";
        clip = `<g clip-path="${def((id) => `<clipPath id="${id}"><rect width="${num(w)}" height="${num(h)}"${r}/></clipPath>`)}">${clip}</g>`;
        box = union(fillBox(), [0, 0, w, h]);
      }
      body += clip;
    }

    const align = n.strokeAlign;
    const clipped = fillGeometry.length > 0 && (align === "INSIDE" || align === "OUTSIDE");
    for (const p of paintsOf(n.strokePaints)) {
      const attrs = strokeGeometry.length ? paint(p, w, h) : undefined;
      if (!attrs) continue;
      let stroke = paths(strokeGeometry, ` ${attrs}`);
      const bounds = strokeGeometry.reduce<Box | undefined>((b, g) => union(b, pathBounds(g.path)), undefined);
      // Figma's outline is double width for inside/outside strokes: cut it with the fill shape
      if (clipped && align === "INSIDE") {
        const ref = def((id) => `<clipPath id="${id}">${paths(fillGeometry, "").replace(/fill-rule/g, "clip-rule")}</clipPath>`);
        stroke = `<g clip-path="${ref}">${stroke}</g>`;
        box = union(box, fillBox());
      } else if (clipped && bounds) {
        const [x, y, x1, y1] = [bounds[0] - 1, bounds[1] - 1, bounds[2] + 1, bounds[3] + 1];
        const area = `x="${num(x)}" y="${num(y)}" width="${num(x1 - x)}" height="${num(y1 - y)}"`;
        const ref = def((id) => `<mask id="${id}" maskUnits="userSpaceOnUse" ${area}><rect ${area} fill="#fff"/>${paths(fillGeometry, ' fill="#000"')}</mask>`);
        stroke = `<g mask="${ref}">${stroke}</g>`;
        box = union(box, bounds);
      } else box = union(box, bounds);
      body += stroke;
    }
    return { body, box };
  }

  const { body, box: drawn } = draw(root);
  if (!body) return;
  // ponytail: viewBox = node box plus whatever pokes out of it
  const box = union([0, 0, root.size?.x ?? 0, root.size?.y ?? 0], drawn)!;
  box[0] = Math.floor(box[0] * 100) / 100;
  box[1] = Math.floor(box[1] * 100) / 100;
  box[2] = Math.ceil(box[2] * 100) / 100;
  box[3] = Math.ceil(box[3] * 100) / 100;
  const width = box[2] - box[0], height = box[3] - box[1];
  if (!(width > 0 && height > 0)) return;
  const svg = `<svg xmlns="http://www.w3.org/2000/svg" width="${num(width)}" height="${num(height)}" viewBox="${[box[0], box[1], width, height].map(num).join(" ")}">${defs.length ? `<defs>${defs.join("")}</defs>` : ""}${body}</svg>\n`;
  return { svg, box };
}

export type SvgEntry = { name: string; width: number; height: number; componentId?: string; nodeIds: string[]; uses: number };

/** One file per distinct SVG. */
export class SvgStore {
  files = new Map<string, string>(); // content -> file name
  index: Record<string, SvgEntry> = {};
  private names = new Set<string>();

  add(svg: string, name: string, node: TreeNode): string {
    let file = this.files.get(svg);
    if (!file) {
      const base = slug(name);
      let unique = base;
      for (let i = 2; this.names.has(unique); i++) unique = `${base}-${i}`;
      this.names.add(unique);
      file = `${unique}.svg`;
      this.files.set(svg, file);
      this.index[file] = { name, width: node.size?.x ?? 0, height: node.size?.y ?? 0, componentId: node.componentId, nodeIds: [], uses: 0 };
    }
    const entry = this.index[file]!;
    entry.uses++;
    if (entry.nodeIds.length < 5) entry.nodeIds.push(node.id);
    return file;
  }
}

// --- HTML -----------------------------------------------------------------------------------------

const GENERIC = /^(vector|union|subtract|intersect|exclude|ellipse|line|star|polygon|rectangle|group|frame|shape)?[ _-]*\d*$/i;

type Ctx = { prefix: string; store: SvgStore; warn: Warn; fonts: Map<string, { weight: number; italic: boolean }> };

const fontStack = (family: string) => {
  const generic = /mono|code|courier/i.test(family) ? "monospace" : /serif|times|georgia|garamond/i.test(family) && !/sans/i.test(family) ? "serif" : "sans-serif";
  return `'${family.replace(/['\\]/g, "")}',${generic === "sans-serif" ? "'Helvetica Neue',Arial," : ""}${generic}`;
};

const CASE: Record<string, string> = { UPPER: "uppercase", LOWER: "lowercase", TITLE: "capitalize" };
const DECORATION: Record<string, string> = { UNDERLINE: "underline", STRIKETHROUGH: "line-through", NONE: "none" };

/** Declarations for the typography fields present in a text node or a style override. */
function textStyle(s: any, ctx: Ctx, node: TreeNode): string {
  let out = "";
  if (s.fontName) {
    const known = ctx.fonts.get(`${s.fontName.family}|${s.fontName.style}`);
    out += `font-family:${fontStack(s.fontName.family)};font-weight:${known?.weight ?? 400};`;
    out += `font-style:${known?.italic || /italic|oblique/i.test(s.fontName.style) ? "italic" : "normal"};`;
  }
  if (s.fontSize) out += `font-size:${px(s.fontSize)};`;
  const lh = s.lineHeight;
  if (lh) {
    if (lh.units === "PIXELS") out += `line-height:${px(lh.value)};`;
    else if (lh.units === "RAW") out += `line-height:${num(lh.value)};`;
    else {
      // PERCENT is relative to the font's own line height; Figma's layout has the exact result
      const measured = s === node ? node.derivedTextData?.baselines?.[0]?.lineHeight : undefined;
      out += `line-height:${measured ? px(measured) : lh.value === 100 ? "normal" : num((lh.value / 100) * 1.2)};`;
    }
  }
  const ls = s.letterSpacing;
  if (ls) out += `letter-spacing:${ls.units === "PERCENT" ? `${num(ls.value / 100)}em` : px(ls.value)};`;
  if (s.textCase && CASE[s.textCase]) out += `text-transform:${CASE[s.textCase]};`;
  if (s.textDecoration && DECORATION[s.textDecoration]) out += `text-decoration:${DECORATION[s.textDecoration]};`;
  if (s.fillPaints) {
    const list = paintsOf(s.fillPaints);
    const top = list.at(-1);
    if (!top) out += "color:transparent;";
    else if (top.type === "SOLID") out += `color:${rgba(top.color, top.opacity ?? 1)};`;
    else {
      const image = paintCss(top, node.size?.x ?? 0, node.size?.y ?? 0, ctx.warn);
      if (image) out += `background:${image};-webkit-background-clip:text;background-clip:text;color:transparent;`;
    }
  }
  return out;
}

/**
 * Font size and line height baked on a text node can be stale (variable modes, e.g. mobile type scales);
 * the layout Figma computed (`derivedTextData`) has the real ones. Corrects the node in place.
 */
export function fixTextMetrics(n: TreeNode): boolean {
  const { glyphs, baselines } = n.derivedTextData ?? {};
  const ids: number[] = n.textData?.characterStyleIDs ?? [];
  const table: any[] = n.textData?.styleOverrideTable ?? [];
  let fixed = false;
  for (const style of [n as any, ...table]) {
    const glyph = glyphs?.find((g: any) => (ids[g.firstCharacter] ?? 0) === (style === n ? 0 : style.styleID));
    if (glyph?.fontSize && style.fontSize && Math.abs(glyph.fontSize - style.fontSize) > 0.1) {
      style.fontSize = glyph.fontSize;
      fixed = true;
    }
  }
  const measured = baselines?.[0]?.lineHeight;
  const uniform = !table.some((s) => s.lineHeight || s.fontSize || s.fontName) && baselines?.every((b: any) => Math.abs(b.lineHeight - measured) < 0.1);
  if (measured && uniform && n.lineHeight?.units === "PIXELS" && Math.abs(measured - n.lineHeight.value) > 0.5) {
    n.lineHeight = { value: measured, units: "PIXELS" };
    fixed = true;
  }
  return fixed;
}

function textContent(n: TreeNode, ctx: Ctx): string {
  const data = n.textData ?? {};
  const chars: string = data.characters ?? "";
  const ids: number[] = data.characterStyleIDs ?? [];
  const styles = new Map<number, any>((data.styleOverrideTable ?? []).map((s: any) => [s.styleID, s]));
  const span = (from: number, to: number) => {
    let out = "";
    for (let i = from; i < to; ) {
      const id = ids[i] ?? 0;
      let j = i + 1;
      while (j < to && (ids[j] ?? 0) === id) j++;
      const text = esc(chars.slice(i, j).replace(/[\u2028\r]/g, "\n"));
      const override = styles.get(id);
      const style = override ? textStyle(override, ctx, n) : "";
      const url = override?.hyperlink?.url;
      if (url && /^(https?:|mailto:)/i.test(url)) out += `<a href="${esc(url)}" style="${esc(style)}">${text}</a>`;
      else out += style ? `<span style="${esc(style)}">${text}</span>` : text;
      i = j;
    }
    return out;
  };
  const lines: any[] = data.lines ?? [];
  const isList = lines.some((l) => l.lineType && l.lineType !== "PLAIN");
  if (!isList && !(n.paragraphSpacing && chars.includes("\n"))) return span(0, chars.length);
  let start = 0;
  return chars
    .split("\n")
    .map((line, i, all) => {
      const from = start;
      start += line.length + 1;
      const type = lines[i]?.lineType;
      let style = i < all.length - 1 && n.paragraphSpacing ? `margin-bottom:${px(n.paragraphSpacing)};` : "";
      if (type === "ORDERED_LIST" || type === "UNORDERED_LIST")
        style += `display:list-item;list-style-type:${type === "ORDERED_LIST" ? "decimal" : "disc"};margin-left:${num(1.5 * (lines[i].indentationLevel || 1))}em;`;
      return `<div style="${style}">${span(from, from + line.length) || "<br>"}</div>`;
    })
    .join("");
}

const JUSTIFY: Record<string, string> = { MIN: "flex-start", CENTER: "center", MAX: "flex-end", SPACE_EVENLY: "space-between", SPACE_BETWEEN: "space-between" };
const ALIGN: Record<string, string> = { MIN: "flex-start", CENTER: "center", MAX: "flex-end", BASELINE: "baseline" };
const HUG = /^RESIZE_TO_FIT/;

const isStack = (n: TreeNode) => n.stackMode === "HORIZONTAL" || n.stackMode === "VERTICAL";
/** Does the child take part in its parent's flex flow? */
const inFlow = (child: TreeNode, parent: TreeNode | undefined) => !!parent && isStack(parent) && child.stackPositioning !== "ABSOLUTE";

function stackCss(n: TreeNode): string {
  const row = n.stackMode === "HORIZONTAL";
  let css = `display:flex;flex-direction:${row ? "row" : "column"};`;
  const pad = [n.stackVerticalPadding, n.stackPaddingRight, n.stackPaddingBottom, n.stackHorizontalPadding].map((v) => v ?? 0);
  if (pad.some(Boolean)) css += `padding:${pad.map(px).join(" ")};`;
  const primary = n.stackPrimaryAlignItems ?? "MIN";
  // Figma's SPACE_EVENLY is "space between", except that a lone child is centred
  const lone = primary === "SPACE_EVENLY" && kids(n).filter((c) => c.stackPositioning !== "ABSOLUTE").length === 1;
  if (primary !== "MIN") css += `justify-content:${lone ? "center" : (JUSTIFY[primary] ?? "flex-start")};`;
  css += `align-items:${ALIGN[n.stackCounterAlignItems ?? "MIN"] ?? "flex-start"};`;
  const spread = JUSTIFY[primary] === "space-between";
  const gap = n.stackSpacing ?? 0;
  const main = gap > 0 && !spread ? gap : 0;
  if (n.stackWrap === "WRAP") {
    const cross = Math.max(0, n.stackCounterSpacing ?? gap);
    css += `flex-wrap:wrap;gap:${px(row ? cross : main)} ${px(row ? main : cross)};`;
    css += `align-content:${n.stackCounterAlignContent === "SPACE_BETWEEN" ? "space-between" : "flex-start"};`;
  } else if (main) css += `gap:${px(main)};`;
  return css;
}

function sizeCss(n: TreeNode, parent: TreeNode | undefined, sizing: string[]): string {
  const w = n.size?.x, h = n.size?.y;
  if (w === undefined || h === undefined) return "";
  const flow = inFlow(n, parent);
  const parentRow = parent?.stackMode === "HORIZONTAL";
  const grow = flow && !!n.stackChildPrimaryGrow;
  const stretch = flow && n.stackChildAlignSelf === "STRETCH";
  let css = flow ? (grow ? "flex:1 1 0;" : "flex:none;") : "";
  if (stretch) css += "align-self:stretch;";
  if (grow) sizing.push(parentRow ? "fill-x" : "fill-y");
  if (stretch) sizing.push(parentRow ? "fill-y" : "fill-x");
  const row = n.stackMode === "HORIZONTAL";
  const hugs = isStack(n) && kids(n).some((c) => c.stackPositioning !== "ABSOLUTE");
  const hugX = hugs && HUG.test((row ? n.stackPrimarySizing : n.stackCounterSizing) ?? "");
  const hugY = hugs && HUG.test((row ? n.stackCounterSizing : n.stackPrimarySizing) ?? "");
  const filled = (axis: "x" | "y") => (axis === "x" ? (parentRow ? grow : stretch) : parentRow ? stretch : grow);
  if (!filled("x")) {
    // ponytail: hug width keeps Figma's computed width, max-content would blow up on wrapping text
    css += `width:${px(w)};`;
    if (hugX) sizing.push("hug-x");
  }
  if (!filled("y")) {
    // text that grew with its content in Figma keeps doing so: a fallback font may need one more line
    const growingText = flow && n.type === "TEXT" && (n.textAutoResize === "HEIGHT" || n.textAutoResize === "WIDTH_AND_HEIGHT");
    css += `${hugY || growingText ? "min-height" : "height"}:${px(h)};`;
    if (hugY) sizing.push("hug-y");
  }
  return css;
}

function attributes(n: TreeNode, ctx: Ctx): string {
  let out = ` data-node-id="${esc(n.id)}" data-name="${esc(n.name ?? "")}"`;
  if (n.componentId) out += ` data-component="${esc(n.componentId)}"`;
  if (n.missingSymbol) {
    out += ` data-missing-component="${esc(n.componentId ?? "")}"`;
    ctx.warn("instance of a missing component (partial content)");
  }
  return out;
}

/** <img> of the node's deduplicated SVG, placed so the viewBox lines up with the node box. */
function svgImage(n: TreeNode, name: string, ctx: Ctx): string {
  const result = toSvg(n, ctx.warn);
  if (!result) return "";
  const file = ctx.store.add(result.svg, name, n);
  const [x0, y0, x1, y1] = result.box;
  return `<img src="${ctx.prefix}assets/svg/${encodeURIComponent(file)}" alt="" style="left:${px(x0)};top:${px(y0)};width:${px(x1 - x0)};height:${px(y1 - y0)}">`;
}

function element(n: TreeNode, parent: TreeNode | undefined, ctx: Ctx): string {
  const w = n.size?.x ?? 0, h = n.size?.y ?? 0;
  const flow = inFlow(n, parent);
  const t = n.transform as Matrix | undefined;
  // a rotated/flipped child of a flex container gets a placeholder of its bounding box
  const rotated = flow && !!t && !translationOnly(t);
  const sizing: string[] = [];
  let style = "";
  if (rotated) style += `position:absolute;width:${px(w)};height:${px(h)};`;
  else {
    if (parent && !flow) style += `position:absolute;${transformCss(t)}`;
    style += sizeCss(n, parent, sizing);
  }
  if ((n.opacity ?? 1) < 1) style += `opacity:${num(n.opacity)};`;
  if (blend(n.blendMode)) style += `mix-blend-mode:${blend(n.blendMode)};`;

  const vector = (SHAPES.has(n.type) && !hasImage(n)) || false;
  let content = "";
  let overlay = "";
  let tag = attributes(n, ctx);

  if (n.type === "TEXT") {
    if (fixTextMetrics(n)) ctx.warn("stale font size / line height taken from Figma's layout instead");
    const fx = effects(n, "text", ctx.warn);
    style += textStyle(n, ctx, n) + fx.css;
    const stroke = paintsOf(n.strokePaints)[0];
    if (stroke?.color && n.strokeWeight) style += `-webkit-text-stroke:${px(n.strokeWeight)} ${rgba(stroke.color, stroke.opacity ?? 1)};`;
    if (n.textAlignHorizontal && n.textAlignHorizontal !== "LEFT")
      style += `text-align:${n.textAlignHorizontal === "JUSTIFIED" ? "justify" : n.textAlignHorizontal.toLowerCase()};`;
    // a text Figma laid out on one line must not wrap because of a wider fallback font
    const oneLine = n.textAutoResize === "WIDTH_AND_HEIGHT" || n.derivedTextData?.baselines?.length === 1;
    style += `white-space:${oneLine ? "pre" : "pre-wrap"};`;
    // ...and pushes its siblings instead of overlapping them
    if (n.textAutoResize === "WIDTH_AND_HEIGHT" && flow && !rotated && !n.stackChildPrimaryGrow && n.stackChildAlignSelf !== "STRETCH")
      style += `width:max-content;min-width:${px(w)};`;
    let text = textContent(n, ctx);
    if (n.textTruncation === "ENDING" && n.maxLines)
      text = `<span style="display:-webkit-box;-webkit-box-orient:vertical;-webkit-line-clamp:${n.maxLines};overflow:hidden">${text}</span>`;
    const v = n.textAlignVertical;
    if (v === "CENTER" || v === "BOTTOM") {
      style += `display:flex;flex-direction:column;justify-content:${v === "CENTER" ? "center" : "flex-end"};`;
      text = `<p>${text}</p>`;
    }
    content = text;
  } else if (vector) {
    style += effects(n, "alpha", ctx.warn).css;
    const name = n.name && !GENERIC.test(n.name) ? n.name : `${parent?.name ?? ""} ${n.name ?? n.type}`;
    content = svgImage(n, name, ctx);
  } else {
    const icon = isIcon(n);
    const box = fills(n.fillPaints, w, h, ctx.prefix, ctx.warn);
    const hasFill = !!(box.style.includes("background") || box.layers);
    const fx = effects(n, hasFill ? "box" : "alpha", ctx.warn);
    const r = radius(n) || (n.type === "ELLIPSE" ? "50%" : "");
    if (r) style += `border-radius:${r};`;
    if (icon) {
      // the asset already contains the container's own fills and strokes
      style += fx.css;
      if (fx.shadows.length) style += `filter:${visible<any>(n.effects).filter((e) => e.type === "DROP_SHADOW").map((e) => `drop-shadow(${px(e.offset?.x ?? 0)} ${px(e.offset?.y ?? 0)} ${px((e.radius ?? 0) / 2)} ${rgba(e.color)})`).join(" ")};`;
      content = svgImage(n, n.name ?? "icon", ctx);
    } else {
      const stroke = strokeOverlay(n, ctx.warn);
      style += box.style + fx.css;
      const shadows = [...fx.shadows, ...(stroke.shadow ? [stroke.shadow] : [])];
      if (shadows.length || fx.inset.length) style += `box-shadow:${[...fx.inset, ...shadows].join(",")};`;
      if (n.frameMaskDisabled === false && CONTAINERS.has(n.type)) style += "overflow:hidden;";
      // non-rectangular shape with an image fill
      if (SHAPES.has(n.type) && n.type !== "ELLIPSE" && n.fillGeometry?.[0]?.path) style += `clip-path:path('${n.fillGeometry[0].path}');`;
      const stack = isStack(n);
      if (stack) {
        style += stackCss(n);
        tag += ` data-layout="${n.stackMode.toLowerCase()}"`;
      } else if (n.stackMode === "GRID") ctx.warn("grid layout rendered with absolute positions");
      content = box.layers + children(n, ctx);
      overlay = stroke.overlay;
    }
  }
  if (sizing.length) tag += ` data-sizing="${sizing.join(" ")}"`;
  const html = `<div${tag} style="${esc(style)}">${content}${overlay}</div>`;
  if (!rotated) return html;
  const b = transformBox([0, 0, w, h], { ...t!, m02: 0, m12: 0 })!;
  return `<div style="flex:none;width:${px(b[2] - b[0])};height:${px(b[3] - b[1])}"><div style="position:absolute;left:${px(-b[0])};top:${px(-b[1])};transform-origin:0 0;transform:matrix(${matrixArgs(t!, ",", 0, 0)})">${html}</div></div>`;
}

function children(n: TreeNode, ctx: Ctx): string {
  const stack = isStack(n);
  const list = kids(n);
  const gap = stack ? (n.stackSpacing ?? 0) : 0;
  let out = "";
  let masks = 0;
  let flowed = 0;
  for (const child of list) {
    if (child.mask) {
      const t = child.transform as Matrix | undefined;
      if (stack || (t && !translationOnly(t))) {
        ctx.warn("mask skipped (inside auto-layout or rotated)");
        continue;
      }
      // wrapper clipped to the mask shape; the inner box restores the parent's coordinates
      const path = child.fillGeometry?.[0]?.path;
      const r = radius(child);
      const x = t?.m02 ?? 0, y = t?.m12 ?? 0;
      if (child.type === "TEXT" || hasImage(child)) ctx.warn("alpha mask approximated by its shape");
      out += `<div data-mask="${esc(child.id)}" style="position:absolute;left:${px(x)};top:${px(y)};width:${px(child.size?.x ?? 0)};height:${px(child.size?.y ?? 0)};overflow:hidden;${r ? `border-radius:${r};` : ""}${path ? `clip-path:path('${path}');` : ""}"><div style="position:absolute;left:${px(-x)};top:${px(-y)};width:${px(n.size?.x ?? 0)};height:${px(n.size?.y ?? 0)}">`;
      masks++;
      continue;
    }
    let html = element(child, n, ctx);
    // CSS has no negative gap
    if (gap < 0 && inFlow(child, n) && flowed++) html = `<div style="flex:none;display:contents">${html.replace('style="', `style="margin-${n.stackMode === "HORIZONTAL" ? "left" : "top"}:${px(gap)};`)}</div>`;
    out += html;
  }
  return out + "</div></div>".repeat(masks);
}

const BASE_CSS = `*{box-sizing:border-box;margin:0;padding:0;min-width:0;min-height:0}
body{-webkit-font-smoothing:antialiased;-moz-osx-font-smoothing:grayscale;text-rendering:geometricPrecision;font-family:'Helvetica Neue',Arial,sans-serif;line-height:normal}
div{position:relative}
img{position:absolute;max-width:none;display:block}
i.f,i.s{position:absolute;display:block;pointer-events:none;border-radius:inherit}
i.f{inset:0;z-index:-1}
a{color:inherit}
`;

export function renderFrame(node: TreeNode, ctx: Ctx, background = "#fff"): string {
  const body = node.visible === false ? element({ ...node, visible: true }, undefined, ctx) : element(node, undefined, ctx);
  return `<!doctype html>\n<html><head><meta charset="utf-8"><title>${esc(node.name ?? node.id)}</title><link rel="stylesheet" href="${ctx.prefix}html/base.css"></head>\n<body style="background:${background};width:${px(node.size?.x ?? 0)}">${body}</body></html>\n`;
}

export async function render(exportDir: string): Promise<{ html: number; svg: number; warnings: string[] }> {
  const dir = resolve(exportDir);
  const info = await Bun.file(join(dir, "file.json")).json();
  const fontsFile = Bun.file(join(dir, "tokens/fonts.json"));
  const fontList: any[] = (await fontsFile.exists()) ? (await fontsFile.json()).fonts : [];
  const counts = new Map<string, number>();
  const warn: Warn = (what) => void counts.set(what, (counts.get(what) ?? 0) + 1);
  const store = new SvgStore();
  const fonts = new Map(fontList.map((f) => [`${f.family}|${f.style}`, f]));
  await rm(join(dir, "html"), { recursive: true, force: true });
  await rm(join(dir, "assets/svg"), { recursive: true, force: true });

  // mode selections made on the page itself are only in the raw document
  let applyVariables: ReturnType<typeof variableResolver> | undefined;
  const pageNodes = new Map<string, any>();
  const raw = (f: string) => Bun.file(join(dir, "raw", f));
  if ((await raw("schema.bin").exists()) && (await raw("message.bin").exists())) {
    const { nodeChanges } = decodeDocument(await raw("schema.bin").bytes(), await raw("message.bin").bytes());
    applyVariables = variableResolver(nodeChanges);
    for (const n of nodeChanges) if (n.type === "CANVAS") pageNodes.set(gid(n.guid), n);
  } else warn("raw document missing: variable colours left as baked");

  let html = 0;
  let index = "";
  for (const page of info.pages) {
    if (!page.frames.length) continue;
    const bg = page.backgroundColor ? rgba(page.backgroundColor) : "#fff";
    const sections = new Map<string, string[]>();
    for (const frame of page.frames) {
      const out = `html/${frame.path.replace(/\.json$/, ".html")}`;
      try {
        const node: TreeNode = await Bun.file(join(dir, frame.path)).json();
        applyVariables?.({ variableModeBySetMap: pageNodes.get(page.id)?.variableModeBySetMap, children: [node] });
        const ctx: Ctx = { prefix: "../".repeat(out.split("/").length - 1), store, warn, fonts };
        await Bun.write(join(dir, out), renderFrame(node, ctx, bg));
        html++;
      } catch (e) {
        warn(`frame failed: ${frame.path}: ${(e as Error).message}`);
        continue;
      }
      const section = frame.path.split("/").slice(2, -1).join(" / ");
      let list = sections.get(section);
      if (!list) sections.set(section, (list = []));
      const size = frame.width === undefined ? "" : ` <small>${Math.round(frame.width)} x ${Math.round(frame.height)}</small>`;
      list.push(`<li><a href="${esc(out.slice(5).split("/").map(encodeURIComponent).join("/"))}">${esc(frame.name ?? frame.id)}</a>${size}</li>`);
    }
    index += `<h2>${esc(page.name ?? page.slug)}</h2>`;
    for (const [section, items] of sections) index += `${section ? `<h3>${esc(section)}</h3>` : ""}<ul>${items.join("")}</ul>`;
  }

  for (const [svg, file] of store.files) await Bun.write(join(dir, "assets/svg", file), svg);
  await Bun.write(join(dir, "assets/svg/index.json"), JSON.stringify(store.index, null, 1));
  await Bun.write(join(dir, "html/base.css"), BASE_CSS);
  await Bun.write(
    join(dir, "html/index.html"),
    `<!doctype html>\n<html><head><meta charset="utf-8"><title>${esc(info.name)}</title><style>body{font:14px/1.5 system-ui,sans-serif;margin:32px}h3{margin:16px 0 4px;font-size:13px;color:#666}ul{margin:0}small{color:#888}</style></head><body><h1>${esc(info.name)}</h1>${index}</body></html>\n`,
  );
  const warnings = [...counts].sort((a, b) => b[1] - a[1]).map(([what, n]) => `${what}: ${n}`);
  return { html, svg: store.files.size, warnings };
}

if (import.meta.main) {
  const target = process.argv[2];
  if (!target) {
    console.error("Usage: bun run src/render.ts <exportDir>");
    process.exit(1);
  }
  const start = performance.now();
  const result = await render(target);
  console.log(`${result.html} html, ${result.svg} svg in ${((performance.now() - start) / 1000).toFixed(1)}s`);
  for (const w of result.warnings) console.log(`  ${w}`);
}
