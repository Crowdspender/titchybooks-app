// Extracts CodeRabbit IDE-extension review findings from local workspace storage
// into a workable backlog (JSON + Markdown). No GitHub API needed: the extension
// persists every local review under
//   %APPDATA%/Qoder/User/workspaceStorage/<hash>/coderabbit.coderabbit-vscode/*.json
// Usage: node scripts/extract-coderabbit.mjs [storageJsonPath]
// Existing dispositions are preserved when a finding is extracted again.
import os from 'node:os';
import path from 'node:path';
import fs from 'node:fs';

const DEFAULT_STORAGE_DIR =
  path.join(os.homedir(), 'AppData/Roaming/Qoder/User/workspaceStorage') +
  '/794f564c425ab0038cd4420271bc0469/coderabbit.coderabbit-vscode';
const BACKLOG_PATH = 'docs/coderabbit-backlog.json';
const ACTIVE_SINCE = new Date('2026-11-18T00:00:00.000Z');

const storagePath = process.argv[2];
const storagePaths = storagePath
  ? [storagePath]
  : fs.readdirSync(DEFAULT_STORAGE_DIR)
      .filter((name) => name.endsWith('.json'))
      .map((name) => path.join(DEFAULT_STORAGE_DIR, name));
const runsByRunId = new Map();
for (const candidate of storagePaths) {
  const stored = JSON.parse(fs.readFileSync(candidate, 'utf8'));
  if (!Array.isArray(stored)) continue;
  for (const run of stored) {
    if (!run || run.status !== 'completed' || !run.timestamp) continue;
    if (new Date(run.timestamp) < ACTIVE_SINCE) continue;
    // The same review can be persisted in more than one storage snapshot.
    const existing = runsByRunId.get(run.id);
    if (existing && existing.timestamp >= run.timestamp) continue;
    runsByRunId.set(run.id, run);
  }
}
const active = [...runsByRunId.values()].sort((a, b) => a.timestamp - b.timestamp);

const previous = fs.existsSync(BACKLOG_PATH)
  ? JSON.parse(fs.readFileSync(BACKLOG_PATH, 'utf8'))
  : [];
const previousById = new Map(previous.map((finding) => [finding.id, finding]));

const findings = [];
const seen = new Map(); // id -> finding (later review wins)
for (const run of active) {
  for (const [file, review] of Object.entries(run.fileReviewMap ?? {})) {
    for (const c of review.comments ?? []) {
      const id = c.id ?? `${run.id}::${c.filename ?? file}::${c.startLine}::${(c.comment ?? '').slice(0, 100)}`;
      const prior = previousById.get(id);
      const entry = {
        ...(prior ?? {}),
        id,
        run: run.title,
        reviewedAt: new Date(run.timestamp).toISOString(),
        headCommitId: run.headCommitId,
        baseCommitId: run.baseCommitId,
        file: c.filename ?? file,
        startLine: c.startLine,
        endLine: c.endLine,
        type: c.type,
        severity: c.severity,
        indicators: c.indicatorTypes ?? [],
        comment: c.comment,
        fixInstructions: c.codegenInstructions,
        suggestions: c.suggestions ?? [],
        fingerprint: c.fingerprint,
      };
      if (seen.has(id)) {
        const prev = seen.get(id);
        findings.splice(findings.indexOf(prev), 1);
      }
      seen.set(id, entry);
      findings.push(entry);
    }
  }
}

// Stable order: severity (critical > major > minor), then file, then line
const sevRank = { critical: 0, major: 1, minor: 2, trivial: 3 };
findings.sort(
  (a, b) =>
    (sevRank[a.severity] ?? 9) - (sevRank[b.severity] ?? 9) ||
    a.file.localeCompare(b.file) ||
    a.startLine - b.startLine,
);

fs.mkdirSync('docs', { recursive: true });
fs.writeFileSync('docs/coderabbit-backlog.json', JSON.stringify(findings, null, 2));

// Markdown triage view
const bySev = {};
const byFile = {};
for (const f of findings) {
  bySev[f.severity] = (bySev[f.severity] ?? 0) + 1;
  (byFile[f.file] ??= []).push(f);
}
const lines = [
  '# CodeRabbit backlog (extracted from IDE extension storage)',
  '',
  `Total findings: ${findings.length} | triaged: ${findings.filter((f) => f.disposition).length} | open: ${findings.filter((f) => !f.disposition).length}`,
  `Storage snapshots scanned: ${storagePaths.length}`,
  `Reviews: ${active.map((r) => `${r.title || '(untitled)'} (${new Date(r.timestamp).toISOString()}, ${Object.values(r.fileReviewMap ?? {}).reduce((n, review) => n + (review.comments?.length ?? 0), 0)})`).join('; ')}`,
  '',
  '## By severity',
  ...Object.entries(bySev).map(([s, n]) => `- ${s}: ${n}`),
  '',
  '## By file',
];
for (const [file, list] of Object.entries(byFile).sort((a, b) => b[1].length - a[1].length)) {
  lines.push('', `### ${file} (${list.length})`);
  for (const f of list) {
    const title = (f.comment ?? '').split('\n')[0].slice(0, 140);
    lines.push(`- [ ] **${f.severity}** ${f.id} ${f.file}:L${f.startLine}-${f.endLine} ${title}`);
  }
}
fs.writeFileSync('docs/coderabbit-backlog.md', lines.join('\n') + '\n');

console.log(
  `Extracted ${findings.length} unique findings from ${active.length} reviews (${previous.length} previously recorded)`,
);
console.log(`Dispositions preserved: ${findings.filter((f) => f.disposition).length}`);
console.log('By severity:', bySev);
console.log('Files touched:', Object.keys(byFile).length);
console.log('Wrote docs/coderabbit-backlog.json and docs/coderabbit-backlog.md');