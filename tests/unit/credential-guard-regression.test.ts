import { spawnSync } from 'node:child_process';
import { describe, expect, it } from 'vitest';

// Plan line 208 requires a Linux case/symlink guard and credential/network
// denial, and qualification item 6 requires a Linux-specific credential-guard
// regression. This is the host half of that pair; `test-db.ts
// credential-guard-linux` runs the same script inside a network-disabled Linux
// container, which is the only place the case-sensitive assertions are real.
//
// The script must run without the guard preloaded: it creates the very fixtures
// the guard reports as absent, so inheriting NODE_OPTIONS would make the
// regression unable to build its own inputs. Its own children clear NODE_OPTIONS
// for the same reason.
const script = 'scripts/credential-guard-regression.mjs';

interface CaseResult { name: string; status: 'passed' | 'failed' | 'skipped'; detail?: string }
interface Summary {
  platform: string;
  symlinkAliases: boolean;
  caseSensitiveAliases: boolean;
  total: number;
  failed: number;
  results: CaseResult[];
}

function run(): Summary {
  const result = spawnSync(process.execPath, [script], {
    encoding: 'utf8', timeout: 180000, env: { ...process.env, NODE_OPTIONS: '' },
  });
  if (result.error) throw result.error;
  expect(result.status, result.stderr).toBe(0);
  return JSON.parse(result.stdout) as Summary;
}

describe('credential and network denial regression', () => {
  const summary = run();

  it('refuses every protected credential name and every escape route', () => {
    expect(summary.total).toBe(7);
    expect(summary.failed).toBe(0);
    expect(summary.results.filter(entry => entry.status === 'failed')).toEqual([]);
    const byName = new Map(summary.results.map(entry => [entry.name, entry]));
    for (const name of [
      'blocks every protected credential name',
      'blocks a differently cased credential name',
      'blocks copy, link, rename and symlink escapes',
      'leaves ordinary files readable',
      'refuses every external network egress path',
      'still allows loopback connections',
    ]) {
      expect(byName.get(name)?.status, name).toBe('passed');
    }
  });

  it('never reports a credential file as present to the guarded child', () => {
    // The guarded assertions only mean something if the fixtures really exist,
    // so each case probes them first in an unguarded child and fails loudly when
    // a fixture is missing rather than passing vacuously.
    expect(summary.results.filter(entry => entry.detail?.includes('fixture precondition failed'))).toEqual([]);
  });

  it('proves the case-sensitive alias on a case-sensitive filesystem', () => {
    // On Windows a symlink named NOTES.TXT resolves identically to notes.txt, so
    // the alias case cannot distinguish a guard that normalises before resolving.
    // The Linux lane is therefore mandatory rather than optional.
    if (process.platform === 'linux') {
      expect(summary.symlinkAliases).toBe(true);
      expect(summary.caseSensitiveAliases).toBe(true);
    } else {
      expect(summary.results.find(entry => entry.name.startsWith('blocks an alias'))?.status)
        .toBe(summary.caseSensitiveAliases ? 'passed' : 'skipped');
    }
  });
});
