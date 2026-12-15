import { execFileSync } from 'node:child_process';
import { writeFileSync } from 'node:fs';
import { resolve } from 'node:path';

// Writes src/lib/release/identity.generated.json.
//
// A launch record binds to one exact release, so the artefact must describe the
// bytes that were compiled. A commit sha taken from a dirty tree does not
// describe those bytes, so this script refuses by default: it will not write a
// populated artefact that would make a launch record verifiable against a build
// it does not describe.
//
// `--allow-dirty` exists so a rehearsal can exercise the refusal path. It still
// records sourceTreeDirty: true, which the runtime verifier refuses.

const OUTPUT = resolve('src/lib/release/identity.generated.json');
const SCHEMA = 'titchybooks:release-identity:v1';
const GENERATOR = 'scripts/build-release-identity.mts';

function git(args: string[]): string {
  return execFileSync('git', args, { encoding: 'utf8' }).trim();
}

const allowDirty = process.argv.includes('--allow-dirty');

const commitSha = git(['rev-parse', 'HEAD']);
if (!/^[0-9a-f]{40}$/.test(commitSha)) {
  console.error(`Refusing to write a release identity: unexpected HEAD "${commitSha}".`);
  process.exit(1);
}

const status = git(['status', '--porcelain']);
const sourceTreeDirty = status.length > 0;

if (sourceTreeDirty && !allowDirty) {
  console.error('Refusing to write a release identity from a dirty working tree.');
  console.error('The commit sha would not describe the compiled bytes.');
  console.error('Commit or stash the tree, or pass --allow-dirty to exercise the refusal path.');
  console.error('--- uncommitted paths ---');
  console.error(status);
  process.exit(1);
}

const artefact = {
  schema: SCHEMA,
  commitSha,
  sourceTreeDirty,
  generatedAt: new Date().toISOString(),
  generator: GENERATOR,
};

writeFileSync(OUTPUT, `${JSON.stringify(artefact, null, 2)}\n`, 'utf8');
console.log(`Wrote ${OUTPUT}`);
console.log(`commitSha=${commitSha} sourceTreeDirty=${sourceTreeDirty}`);
if (sourceTreeDirty) {
  console.warn('This artefact records a dirty tree and will be refused at runtime.');
}
