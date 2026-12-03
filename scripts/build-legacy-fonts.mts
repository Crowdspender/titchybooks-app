import { readFile, writeFile, mkdir, copyFile } from 'node:fs/promises';
import { createHash } from 'node:crypto';
import path from 'node:path';

// Reproducible, local-only asset generation from exact npm package versions.
// These faces are metric-compatible stand-ins for the legacy CSS families
// (Arial/Helvetica -> Arimo, Times/Georgia -> Tinos, Courier -> Cousine) so the
// print rasterizer never depends on fonts installed on the render host.
const root = process.cwd();
const output = path.join(root, 'public/fonts/legacy-v1');
await mkdir(output, { recursive: true });
const faces: Record<string, Array<{ file: string; sha256: string }>> = {};
for (const slug of ['arimo', 'tinos', 'cousine']) {
  const source = path.join(root, 'node_modules/@fontsource', slug);
  await copyFile(path.join(source, 'LICENSE'), path.join(output, `${slug}-LICENSE.txt`));
  for (const weight of [400, 700]) {
    const id = `${slug}-${weight}-normal`;
    faces[id] = [];
    for (const subset of ['latin', 'latin-ext']) {
      const bytes = await readFile(path.join(source, 'files', `${slug}-${subset}-${weight}-normal.woff`));
      const sha256 = createHash('sha256').update(bytes).digest('hex');
      const file = `/fonts/legacy-v1/${id}-${subset}-${sha256.slice(0, 16)}.woff`;
      await writeFile(path.join(root, 'public', file), bytes);
      faces[id].push({ file, sha256 });
    }
  }
}
await writeFile(path.join(root, 'src/lib/pdf/legacy-font-manifest.json'), JSON.stringify(faces, null, 2) + '\n');
console.log(`Bundled ${Object.keys(faces).length} legacy font faces with licenses and integrity hashes.`);