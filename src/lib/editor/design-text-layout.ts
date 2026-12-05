import type { Font, Glyph, Path } from "opentype.js";
import { faceId, getDesignFont, type DesignText } from "./design-fonts";

export interface DesignLine { text: string; x: number; baseline: number; width: number }
export interface DesignGlyph { glyphIndex: number; subset: number; x: number; baseline: number; advance: number; line: number }
export interface DesignLayout {
  lines: DesignLine[];
  glyphs: DesignGlyph[];
  path: string;
  height: number;
  maxLineWidth: number;
  bounds: { x1: number; y1: number; x2: number; y2: number };
}
interface PositionedGlyph { font: Font; glyph: Glyph; x: number }
interface Shaped { glyphs: PositionedGlyph[]; leftBearing: number; width: number }
interface RawLine { text: string; indent: number; baseline: number }
type GlyphBox = ReturnType<Glyph["getBoundingBox"]>;

// Per-face memoisation. `shape` is re-run over the whole growing candidate line
// once per word, so without this the same glyph, bounding box and kerning pair
// are recomputed for every wrap attempt. Every value cached here is a pure
// function of the parsed face and the character, so memoising cannot change a
// result. The map is keyed weakly on the face itself: re-registering a font
// produces a new face and therefore a new cache, and an unloaded face cannot
// retain entries.
interface FaceCache {
  glyphIndex: Map<string, number>;
  glyphs: Map<string, Glyph>;
  boxes: Map<number, GlyphBox>;
  kerning: Map<string, number>;
}
const faceCaches = new WeakMap<Font, FaceCache>();
function faceCache(font: Font): FaceCache {
  let cache = faceCaches.get(font);
  if (!cache) {
    cache = { glyphIndex: new Map(), glyphs: new Map(), boxes: new Map(), kerning: new Map() };
    faceCaches.set(font, cache);
  }
  return cache;
}

function shaper(faces: Font[], size: number, tracking: number) {
  return function shape(text: string): Shaped {
    let x = 0;
    let previous: PositionedGlyph | undefined;
    const glyphs: PositionedGlyph[] = [];
    let minX = 0, maxInk = 0;
    for (const char of text) {
      let font: Font | undefined;
      for (const face of faces) {
        const cache = faceCache(face);
        let index = cache.glyphIndex.get(char);
        if (index === undefined) {
          index = face.charToGlyphIndex(char);
          cache.glyphIndex.set(char, index);
        }
        if (index !== 0) { font = face; break; }
      }
      if (!font) {
        const code = char.codePointAt(0)!;
        const suggestion = code >= 0x0100 && code <= 0x017f ? ' Choose Source Sans 3 for this whole text box.' : '';
        throw new Error(`The selected font does not contain “${char}”.${suggestion}`);
      }
      const cache = faceCache(font);
      let glyph = cache.glyphs.get(char);
      if (!glyph) {
        glyph = font.charToGlyph(char);
        cache.glyphs.set(char, glyph);
      }
      const scale = size / font.unitsPerEm;
      if (previous) {
        let kerning = 0;
        if (previous.font === font) {
          const key = `${previous.glyph.index}:${glyph.index}`;
          let pair = cache.kerning.get(key);
          if (pair === undefined) {
            pair = font.getKerningValue(previous.glyph, glyph);
            cache.kerning.set(key, pair);
          }
          kerning = pair * scale;
        }
        x += tracking + kerning;
      }
      glyphs.push({ font, glyph, x });
      let box = cache.boxes.get(glyph.index);
      if (!box) {
        box = glyph.getBoundingBox();
        cache.boxes.set(glyph.index, box);
      }
      minX = Math.min(minX, x + box.x1 * scale);
      maxInk = Math.max(maxInk, x + box.x2 * scale);
      x += (glyph.advanceWidth ?? font.unitsPerEm) * scale;
      previous = glyphs[glyphs.length - 1];
    }
    return { glyphs, leftBearing: -minX, width: Math.max(x, maxInk) - minX };
  };
}

/** Word and character wrapping. Shared by the full and measurement-only layouts. */
function wrapLines(element: DesignText, size: number, ascent: number, lineStep: number, shape: (text: string) => Shaped): RawLine[] {
  const rawLines: RawLine[] = [];
  let baseline = ascent;
  const paragraphs = element.text.replace(/\r\n?/g, "\n").split("\n");
  for (let p = 0; p < paragraphs.length; p++) {
    let current = "";
    let first = true;
    const indent = () => first ? (element.firstLineIndent ?? 0) * size : 0;
    const emit = () => {
      rawLines.push({ text: current, indent: indent(), baseline });
      baseline += lineStep;
      current = "";
      first = false;
    };
    for (const word of paragraphs[p].replace(/\t/g, " ").split(/\s+/).filter(Boolean)) {
      const candidate = current ? `${current} ${word}` : word;
      if (current && shape(candidate).width > element.width - indent()) emit();
      const chars = Array.from(word);
      if (shape(word).width > element.width - indent()) {
        for (const char of chars) {
          if (current && shape(current + char).width > element.width - indent()) emit();
          current += char;
        }
      } else current = current ? `${current} ${word}` : word;
    }
    emit();
    if (p < paragraphs.length - 1) baseline += (element.paragraphGap ?? 0) * size;
  }
  return rawLines;
}

function measure(element: DesignText) {
  const faces = getDesignFont(faceId(element));
  const size = element.fontSize;
  const tracking = element.tracking !== undefined ? element.tracking * size : element.letterSpacing;
  const ascent = Math.max(...faces.map(font => font.ascender / font.unitsPerEm)) * size;
  const descent = Math.max(...faces.map(font => -font.descender / font.unitsPerEm)) * size;
  const lineStep = size * element.lineHeight;
  const shape = shaper(faces, size, tracking);
  const rawLines = wrapLines(element, size, ascent, lineStep, shape);
  const height = Math.max(0, (rawLines.at(-1)?.baseline ?? ascent) + descent);
  const offsetY = element.verticalAlign === "middle" ? (element.height - height) / 2 : element.verticalAlign === "bottom" ? element.height - height : 0;
  const lineX = (line: RawLine, shaped: Shaped) => {
    const room = element.width - line.indent;
    return line.indent + (element.align === "center" ? (room - shaped.width) / 2 : element.align === "right" ? room - shaped.width : 0);
  };
  return { faces, size, shape, rawLines, height, offsetY, lineX };
}

// OpenType 2's string-exponent rounding can produce NaN near integral values.
// Serialize the outline commands directly with finite, fixed-precision numbers.
export function outlineData(path: Path): string {
  const number = (value: number) => {
    if (!Number.isFinite(value)) throw new Error('Invalid glyph outline coordinate');
    return String(Number(value.toFixed(3)));
  };
  return path.commands.map(command => {
    switch (command.type) {
      case 'M': case 'L': return `${command.type}${number(command.x)} ${number(command.y)}`;
      case 'Q': return `Q${number(command.x1)} ${number(command.y1)} ${number(command.x)} ${number(command.y)}`;
      case 'C': return `C${number(command.x1)} ${number(command.y1)} ${number(command.x2)} ${number(command.y2)} ${number(command.x)} ${number(command.y)}`;
      case 'Z': return 'Z';
    }
  }).join(' ');
}

/** Immutable v1 layout: glyph outlines are shared by canvas, thumbnails, PDF and QA. */
export function layoutDesignText(element: DesignText): DesignLayout {
  const { faces, size, shape, rawLines, height, offsetY, lineX } = measure(element);
  const lines: DesignLine[] = [];
  const glyphs: DesignGlyph[] = [];
  const paths: string[] = [];
  const bounds = { x1: Infinity, y1: Infinity, x2: -Infinity, y2: -Infinity };
  for (const line of rawLines) {
    const shaped = shape(line.text);
    const x = lineX(line, shaped);
    lines.push({ text: line.text, x, baseline: line.baseline + offsetY, width: shaped.width + line.indent });
    for (const item of shaped.glyphs) {
      const position = { glyphIndex: item.glyph.index, subset: faces.indexOf(item.font), x: x + item.x + shaped.leftBearing, baseline: line.baseline + offsetY, advance: (item.glyph.advanceWidth ?? item.font.unitsPerEm) * size / item.font.unitsPerEm, line: lines.length - 1 };
      glyphs.push(position);
      const path = item.glyph.getPath(position.x, position.baseline, size);
      if (!path.commands.length) continue;
      const box = path.getBoundingBox();
      bounds.x1 = Math.min(bounds.x1, box.x1); bounds.y1 = Math.min(bounds.y1, box.y1);
      bounds.x2 = Math.max(bounds.x2, box.x2); bounds.y2 = Math.max(bounds.y2, box.y2);
      paths.push(outlineData(path));
    }
  }
  if (!Number.isFinite(bounds.x1)) Object.assign(bounds, { x1: 0, y1: 0, x2: 0, y2: 0 });
  return { lines, glyphs, path: paths.join(" "), height, maxLineWidth: Math.max(0, ...lines.map(line => line.width)), bounds };
}

/**
 * Measurement-only layout. Line breaking, baselines and widths come from the
 * same wrapping and shaping code as `layoutDesignText`, so every returned value
 * is identical, but glyph outlines are not built. Callers that only need metrics
 * — `measureTextBlock` and `designTextCapacity` — previously paid for outline
 * generation and then discarded it, and that serialization dominated the cost of
 * a measurement-only call.
 */
export function measureDesignText(element: DesignText): { lines: DesignLine[]; height: number; maxLineWidth: number } {
  const { shape, rawLines, height, offsetY, lineX } = measure(element);
  const lines: DesignLine[] = [];
  for (const line of rawLines) {
    const shaped = shape(line.text);
    lines.push({ text: line.text, x: lineX(line, shaped), baseline: line.baseline + offsetY, width: shaped.width + line.indent });
  }
  return { lines, height, maxLineWidth: Math.max(0, ...lines.map(line => line.width)) };
}

export function designTextCapacity(element: DesignText): number {
  // Budget with actual face advances; exact content still passes the fit gate.
  const sample = "The quick brown fox jumps over the lazy dog. ";
  const probe = measureDesignText({ ...element, text: sample, width: 100000, height: 100000, align: "left", verticalAlign: "top", firstLineIndent: 0 });
  const average = probe.maxLineWidth / sample.trimEnd().length;
  const firstRowHeight = probe.height;
  // Reserve one paragraph boundary and indent every four rows. Exact generated
  // content is checked separately; this budget is deliberately conservative.
  const rowCost = element.fontSize * (element.lineHeight + (element.paragraphGap ?? 0) / 4);
  const rows = Math.max(0, 1 + Math.floor((element.height - firstRowHeight) / rowCost));
  const usableWidth = Math.max(0, element.width - (element.firstLineIndent ?? 0) * element.fontSize / 4);
  return Math.max(1, Math.floor(usableWidth / Math.max(1, average) * rows * 0.9));
}
