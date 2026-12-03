import type { EditorElement } from "@/lib/editor/schema";
import { outlineData } from "@/lib/editor/design-text-layout";
import { wrapTextLines } from "./text-layout";
import { getLegacyFonts, legacyFaceId } from "./legacy-fonts";

export interface LegacyLayout {
  path: string;
  bounds: { x1: number; y1: number; x2: number; y2: number };
}

/**
 * Shape legacy (non-guided) text into glyph outlines from the bundled
 * metric-compatible faces. Line breaking, baseline and anchoring mirror the
 * previous SVG <text> geometry exactly; only the glyph source changes, so the
 * render no longer depends on fonts installed on the rasterizer host.
 */
export function layoutLegacyText(element: Extract<EditorElement, { type: "text" }>): LegacyLayout {
  const faces = getLegacyFonts(legacyFaceId(element.fontFamily, element.fontWeight));
  const size = element.fontSize;
  const lines = wrapTextLines(element.text, element.width, {
    fontSize: element.fontSize,
    fontWeight: element.fontWeight,
    letterSpacing: element.letterSpacing,
  });
  const lineStep = size * element.lineHeight;
  const blockHeight = Math.max(lineStep, lines.length * lineStep);
  const topY =
    element.verticalAlign === "middle"
      ? element.y + (element.height - blockHeight) / 2
      : element.verticalAlign === "bottom"
        ? element.y + element.height - blockHeight
        : element.y;
  const baseY = topY + size;

  const paths: string[] = [];
  const bounds = { x1: Infinity, y1: Infinity, x2: -Infinity, y2: -Infinity };
  for (let i = 0; i < lines.length; i++) {
    const line = lines[i];
    const baseline = baseY + i * lineStep;
    // Advance-only shaping: the legacy SVG path carried no letter-spacing or
    // kerning, so keep the same metrics to preserve approved geometry.
    const glyphs: Array<{ face: number; index: number; x: number }> = [];
    let cursor = 0;
    for (const char of line) {
      const face = faces.find(candidate => candidate.charToGlyphIndex(char) !== 0);
      if (!face) throw new Error(`The selected font does not contain “${char}”.`);
      const glyph = face.charToGlyph(char);
      glyphs.push({ face: faces.indexOf(face), index: glyph.index, x: cursor });
      cursor += (glyph.advanceWidth ?? face.unitsPerEm) * size / face.unitsPerEm;
    }
    const lineWidth = cursor;
    const startX =
      element.align === "center"
        ? element.x + element.width / 2 - lineWidth / 2
        : element.align === "right"
          ? element.x + element.width - lineWidth
          : element.x;
    for (const item of glyphs) {
      const font = faces[item.face];
      const path = font.glyphs.get(item.index).getPath(startX + item.x, baseline, size);
      if (!path.commands.length) continue;
      const box = path.getBoundingBox();
      bounds.x1 = Math.min(bounds.x1, box.x1); bounds.y1 = Math.min(bounds.y1, box.y1);
      bounds.x2 = Math.max(bounds.x2, box.x2); bounds.y2 = Math.max(bounds.y2, box.y2);
      paths.push(outlineData(path));
    }
  }
  if (!Number.isFinite(bounds.x1)) Object.assign(bounds, { x1: 0, y1: 0, x2: 0, y2: 0 });
  return { path: paths.join(" "), bounds };
}