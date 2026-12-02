// Applies triage verdicts to the extracted CodeRabbit backlog.
// Verdicts live in docs/coderabbit-dispositions.json: { "<finding id>": { "disposition": "fixed"|"skipped"|"false-positive"|"wontfix"|"already-resolved"|"superseded"|"deferred", "reason": "..." } }
// Usage: node scripts/apply-coderabbit-dispositions.mjs
import fs from 'node:fs';

const backlog = JSON.parse(fs.readFileSync('docs/coderabbit-backlog.json', 'utf8'));
const verdicts = JSON.parse(fs.readFileSync('docs/coderabbit-dispositions.json', 'utf8'));
const allowed = new Set([
  'fixed', 'skipped', 'false-positive', 'wontfix', 'already-resolved', 'superseded', 'deferred',
]);
const backlogIds = new Set(backlog.map((finding) => finding.id));
for (const [id, verdict] of Object.entries(verdicts)) {
  if (!allowed.has(verdict.disposition)) throw new Error(`Invalid disposition for ${id}: ${verdict.disposition}`);
  if (typeof verdict.reason !== 'string' || !verdict.reason.trim()) throw new Error(`Missing reason for ${id}`);
}
if (backlogIds.size !== backlog.length || backlog.some((finding) => !finding.id)) {
  throw new Error('Backlog contains a missing or duplicate finding id');
}

let applied = 0;
for (const finding of backlog) {
  const verdict = verdicts[finding.id];
  if (!verdict) {
    delete finding.disposition;
    delete finding.dispositionReason;
    continue;
  }
  finding.disposition = verdict.disposition;
  finding.dispositionReason = verdict.reason;
  applied++;
}
const unknown = Object.keys(verdicts).filter(id => !backlog.some(f => f.id === id));
if (unknown.length) console.warn('Verdicts without matching finding:', unknown);
fs.writeFileSync('docs/coderabbit-backlog.json', JSON.stringify(backlog, null, 2));

const bySev = {};
const byFile = {};
for (const f of backlog) {
  bySev[f.severity] = (bySev[f.severity] ?? 0) + 1;
  (byFile[f.file] ??= []).push(f);
}
const done = backlog.filter(f => f.disposition).length;
const lines = [
  '# CodeRabbit backlog (extracted from IDE extension storage)',
  '',
  `Total findings: ${backlog.length} | triaged: ${done} | open: ${backlog.length - done}`,
  '',
  '## By disposition',
  ...Object.entries(backlog.reduce((counts, f) => {
    const disposition = f.disposition ?? 'open';
    counts[disposition] = (counts[disposition] ?? 0) + 1;
    return counts;
  }, {})).map(([disposition, count]) => `- ${disposition}: ${count}`),
  '',
  '## By severity',
  ...Object.entries(bySev).map(([s, n]) => `- ${s}: ${n}`),
  '',
  '## By file',
];
for (const [file, list] of Object.entries(byFile).sort((a, b) => b[1].length - a[1].length)) {
  lines.push('', `### ${file} (${list.length})`);
  for (const f of list) {
    const title = (f.comment ?? '').split('\n')[0].slice(0, 140).trimEnd();
    const mark = f.disposition ? 'x' : ' ';
    const verdict = f.disposition ? ` — ${f.disposition}: ${f.dispositionReason}` : '';
    lines.push(`- [${mark}] **${f.severity}** ${f.id} ${f.file}:L${f.startLine}-${f.endLine} ${title}${verdict}`);
  }
}
fs.writeFileSync('docs/coderabbit-backlog.md', lines.join('\n') + '\n');
console.log(`Applied ${applied} verdicts; ${done}/${backlog.length} triaged.`);