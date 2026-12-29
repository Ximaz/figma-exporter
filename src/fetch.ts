// Everything that talks to Figma. No API token: these are the endpoints the web app itself uses.
import { compileSchema, decodeBinarySchema } from "kiwi-schema";
import { mkdir, readdir, rename } from "node:fs/promises";

const ORIGIN = "https://www.figma.com";
const UA = "Mozilla/5.0 (Macintosh; Intel Mac OS X 10.15; rv:133.0) Gecko/20100101 Firefox/133.0";

const headers = (cookie?: string): Record<string, string> => ({
  "User-Agent": UA,
  ...(cookie ? { Cookie: cookie } : {}),
});

export function parseFigmaUrl(input: string): { key: string } {
  let url: URL;
  try {
    url = new URL(input);
  } catch {
    throw new Error(`Not a URL: ${input}`);
  }
  const parts = url.pathname.split("/").filter(Boolean);
  if (!/(^|\.)figma\.com$/.test(url.hostname) || !["design", "file", "proto"].includes(parts[0] ?? ""))
    throw new Error(`Not a Figma /design/, /file/ or /proto/ URL: ${input}`);
  const key = parts[2] === "branch" ? parts[3] : parts[1];
  if (!key || !/^[A-Za-z0-9]+$/.test(key)) throw new Error(`No file key in URL: ${input}`);
  return { key };
}

const denied = (why: string) =>
  new Error(`File not accessible (${why}). It must be viewable by link, or pass --cookie / FIGMA_COOKIE from a logged-in browser.`);

export async function fetchMeta(key: string, cookie?: string): Promise<{ name: string; updated_at?: string }> {
  const res = await fetch(`${ORIGIN}/api/files/${key}`, { headers: headers(cookie) });
  if ([401, 403, 404].includes(res.status)) throw denied(`HTTP ${res.status}`);
  if (!res.ok) throw new Error(`Metadata request failed: HTTP ${res.status}`);
  const meta = ((await res.json()) as any)?.meta;
  if (!meta?.name) throw new Error("Unexpected metadata response");
  return meta;
}

export interface Document {
  version: number;
  /** decompressed binary kiwi schema */
  schema: Uint8Array;
  /** NODE_CHANGES message(s), merged and re-encoded if there were several */
  message: Uint8Array;
}

export function decodeDocument(schema: Uint8Array, message: Uint8Array): { nodeChanges: any[]; blobs: { bytes: Uint8Array }[] } {
  const codec: any = compileSchema(decodeBinarySchema(schema));
  const msg = codec.decodeMessage(message);
  return { nodeChanges: msg.nodeChanges ?? [], blobs: msg.blobs ?? [] };
}

/** Download the whole file over the multiplayer websocket (the same channel the editor loads from). */
export function downloadDocument(key: string, cookie?: string): Promise<Document> {
  const session = crypto.randomUUID().replace(/-/g, "").slice(0, 16);
  const url =
    `wss://www.figma.com/api/multiplayer/${key}?role=editor&tracking_session_id=${session}` +
    `&version=293&recentReload=0&file-load-streaming-compression&use-incremental-for-editors=0`;

  return new Promise((resolve, reject) => {
    const ws = new WebSocket(url, { headers: { Origin: ORIGIN, ...headers(cookie) } } as any);
    ws.binaryType = "arraybuffer";
    let codec: any, schema: Uint8Array, version = 0, settled = false, idle: Timer;
    const raw: Uint8Array[] = [];
    const messages: any[] = [];

    const finish = (err?: Error) => {
      if (settled) return;
      settled = true;
      clearTimeout(idle);
      ws.close();
      if (err) return reject(err);
      try {
        resolve({ version, schema, message: raw.length === 1 ? raw[0]! : codec.encodeMessage(merge(messages)) });
      } catch (e) {
        reject(e);
      }
    };
    const arm = () => {
      clearTimeout(idle);
      idle = setTimeout(() => finish(new Error("Timed out waiting for Figma (60s without data)")), 60_000);
    };
    arm();

    ws.onmessage = (event) => {
      arm();
      try {
        const data = new Uint8Array(event.data as ArrayBuffer);
        if (!codec) {
          if (new TextDecoder().decode(data.subarray(0, 8)) !== "fig-wire") throw new Error("Unexpected handshake from Figma");
          version = new DataView(data.buffer, data.byteOffset + 8, 4).getUint32(0, true);
          schema = Bun.zstdDecompressSync(data.subarray(12));
          codec = compileSchema(decodeBinarySchema(schema));
          return;
        }
        const bytes = Bun.zstdDecompressSync(data);
        const msg = codec.decodeMessage(bytes);
        if (msg.type === "NODE_CHANGES") {
          raw.push(bytes);
          messages.push(msg);
        }
        if (msg.type === "JOIN_END") finish(raw.length ? undefined : denied("no document data received"));
      } catch (e) {
        finish(e as Error);
      }
    };
    ws.onerror = () => finish(denied("websocket error"));
    ws.onclose = (e) => finish(denied(`websocket closed early, code ${e.code} ${e.reason}`.trim()));
  });
}

function merge(messages: any[]) {
  const nodes = new Map<string, any>();
  const blobs: any[] = [];
  for (const m of messages) {
    for (const n of m.nodeChanges ?? []) {
      const id = `${n.guid.sessionID}:${n.guid.localID}`;
      nodes.set(id, { ...nodes.get(id), ...n });
    }
    const base = m.blobBaseIndex ?? blobs.length;
    (m.blobs ?? []).forEach((b: any, i: number) => (blobs[base + i] = b));
  }
  for (let i = 0; i < blobs.length; i++) blobs[i] ??= { bytes: new Uint8Array() };
  return { ...messages[0], blobBaseIndex: 0, nodeChanges: [...nodes.values()], blobs };
}

/** Hashes of every original image referenced anywhere (thumbnails are deliberately ignored). */
export function imageHashes(nodeChanges: any[]): string[] {
  const hashes = new Set<string>();
  const walk = (v: any) => {
    if (!v || typeof v !== "object" || v instanceof Uint8Array) return;
    for (const k in v) {
      if (k === "imageThumbnail") continue;
      if ((k === "image" || k === "animatedImage") && v[k]?.hash?.length) hashes.add(Buffer.from(v[k].hash).toString("hex"));
      walk(v[k]);
    }
  };
  walk(nodeChanges);
  return [...hashes];
}

export function extensionOf(b: Uint8Array): string {
  const head = Buffer.from(b.subarray(0, 256)).toString("latin1");
  if (head.startsWith("\x89PNG")) return "png";
  if (head.startsWith("\xff\xd8\xff")) return "jpg";
  if (head.startsWith("GIF8")) return "gif";
  if (head.startsWith("RIFF") && head.slice(8, 12) === "WEBP") return "webp";
  if (head.startsWith("%PDF")) return "pdf";
  if (head.startsWith("II*\0") || head.startsWith("MM\0*")) return "tiff";
  if (/^\s*<(\?xml|svg|!DOCTYPE svg)/i.test(head)) return "svg";
  return "bin";
}

async function fetchImage(key: string, hash: string, cookie?: string): Promise<Uint8Array> {
  let res = await fetch(`${ORIGIN}/file/${key}/image/${hash}`, { headers: headers(cookie), redirect: "manual" });
  const location = res.headers.get("location");
  // the redirect target is a signed S3 URL: never forward the cookie there
  if (location) res = await fetch(new URL(location, ORIGIN), { headers: headers() });
  if (!res.ok) throw new Error(`HTTP ${res.status}`);
  const bytes = await res.bytes();
  if (!bytes.length) throw new Error("empty response");
  return bytes;
}

/** Returns hash -> file name for everything present on disk, plus the failures. Never throws for one bad image. */
export async function downloadImages(key: string, hashes: string[], dir: string, cookie?: string, onProgress?: (done: number) => void) {
  await mkdir(dir, { recursive: true });
  const files = new Map<string, string>();
  for (const f of await readdir(dir)) if (!f.endsWith(".part")) files.set(f.split(".")[0]!, f);
  const failed: { hash: string; error: string }[] = [];
  const queue = hashes.filter((h) => !files.has(h));
  let done = hashes.length - queue.length;

  const worker = async () => {
    for (let hash; (hash = queue.pop()); ) {
      for (let attempt = 1; ; attempt++) {
        try {
          const bytes = await fetchImage(key, hash, cookie);
          const name = `${hash}.${extensionOf(bytes)}`;
          await Bun.write(`${dir}/${name}.part`, bytes);
          await rename(`${dir}/${name}.part`, `${dir}/${name}`);
          files.set(hash, name);
          break;
        } catch (e) {
          if (attempt === 3) {
            failed.push({ hash, error: (e as Error).message });
            break;
          }
          await Bun.sleep(1000 * attempt);
        }
      }
      onProgress?.(++done);
    }
  };
  await Promise.all(Array.from({ length: 8 }, worker));
  return { files, failed };
}
