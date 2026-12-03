import { readFileSync } from "node:fs";
import { createHash } from "node:crypto";
import path from "node:path";
import { parse, type Font } from "opentype.js";
import manifest from "./legacy-font-manifest.json";
import type { EditorElement } from "@/lib/editor/schema";

/**
 * Legacy (non-guided) text faces. The print rasterizer must never resolve
 * glyphs against fonts installed on the render host: a serverless host has
 * none, and SVG <text> there degrades to missing-glyph boxes. These bundled
 * metric-compatible faces are drawn as outlines instead, exactly like the
 * qualified design typography.
 */
export const LEGACY_FONT_MANIFEST: Record<string, Array<{ file: string; sha256: string }>> = manifest;
const fonts = new Map<string, Font[]>();

const FAMILY_SLUG: Record<string, string> = {
  "serif": "tinos",
  "times new roman": "tinos",
  "times": "tinos",
  "georgia": "tinos",
  "cursive": "tinos",
  "monospace": "cousine",
  "courier": "cousine",
  "courier new": "cousine",
};

/** Resolve a legacy CSS family/weight to a bundled metric-compatible face. */
export function legacyFaceId(fontFamily: string, fontWeight: number): string {
  const cleaned = fontFamily.replace(/['"]/g, "").split(",")[0].trim().toLowerCase();
  const slug = FAMILY_SLUG[cleaned] ?? "arimo";
  return `${slug}-${fontWeight >= 600 ? 700 : 400}-normal`;
}

export function legacyFontReady(id: string) { return fonts.has(id); }

export function getLegacyFonts(id: string): Font[] {
  const font = fonts.get(id);
  if (!font) throw new Error(`Legacy font is not loaded: ${id}`);
  return font;
}

export function loadServerLegacyFonts(elements: EditorElement[]) {
  const ids = [...new Set(elements.flatMap(el => el.type === "text" && !el.typographyVersion ? [legacyFaceId(el.fontFamily, el.fontWeight)] : []))];
  for (const id of ids) {
    if (fonts.has(id)) continue;
    const buffers = LEGACY_FONT_MANIFEST[id].map(asset => {
      const bytes = readFileSync(path.join(process.cwd(), "public", asset.file));
      if (createHash("sha256").update(bytes).digest("hex") !== asset.sha256) throw new Error(`Font integrity check failed: ${id}`);
      return bytes.buffer.slice(bytes.byteOffset, bytes.byteOffset + bytes.byteLength) as ArrayBuffer;
    });
    fonts.set(id, buffers.map(buffer => parse(buffer)));
  }
}