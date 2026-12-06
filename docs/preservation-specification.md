# G01 — Preservation Specification (for approval)

## 2026-12-05 correction — capture still blocked

This addendum supersedes the historical branch/count/migration facts below;
§§2–9 remain proposed preservation requirements, not an execution approval. The
owner granted only a **local CI/Sonus repair exception before G01**, not
capture, storage selection, key custody, provider access, deployment or sales.
None of the eight §9 approvals or a verified custody receipt is established.

- Current branch is `marketplace-readiness-engineering`, based on
  `977227973ef3ec0e14b40c89be118ff1dac34dbb`. The previously authorized push
  completed before this repair exception; no new commit/push was performed.
- The session-epoch and notification-outbox migrations are now committed. The
  scoped quote-control migration remains untracked and withheld. Committed does
  not mean applied to production; production was not queried. Activation SQL
  remains outside automatic migration discovery.
- The pre-repair working tree had 87 status paths: 67 Repowiki and 20 withheld
  engineering paths. Local repairs and evidence-document edits add paths; use
  the current inventory addendum, not the historical 193/145 counts below.
- `test-results/sonus-candidate` is an isolated qualification worktree at that
  base with only the allowlisted repairs. It has a `node_modules` junction and
  linked Git worktree metadata. Neither it nor its hash manifest is a G01
  capture, independent copy, custody receipt, or clean dependency install.
  `test-results/sonus-build-candidate` is a second linked worktree at the same
  source binding with copied installed dependencies for Turbopack qualification.
  Include both worktrees, their metadata, builds and retained test artifacts in
  the proposed inventory; neither is an independently verified backup. Refresh
  the approved manifest and link-conflict assessment before capture; do not
  silently follow links, omit required metadata, or broaden exclusions.
- The previously recorded `D:` destination was absent. Only `C:` was observed;
  free space changes as qualification artifacts are produced. The earlier 3 GiB
  tree / 5.43 GiB free measurements do not establish current capacity. Select an
  independent destination and remeasure source plus independent restore
  requirements after the owner approves the scope and destination.
- No capture was performed and no evidence was deleted. New loopback test
  containers and synthetic test artifacts are qualification resources, not
  preservation of production data. G02 and production DB/object recovery remain
  separate gates.

## Historical specification (retained)

Status: **specification for approval. No capture has been executed, scheduled or
authorised.** Nothing in this document authorises a copy, a commit, a migration,
a deploy, or any change to the working tree.

This document finalises [preservation-proposal.md](preservation-proposal.md)
into the artefact G01 asks for. The proposal remains as history; where the two
disagree, **this specification governs**, because it is measured against the
current tree rather than the historical baseline.

**Approval requested:** the eight items in §9. Capture must not begin until all
eight are approved.

---

## 1. Measured baseline

Measured on the current working tree with non-mutating Git commands. These
figures replace the proposal's historical 60/197/29 counts.

| Fact                                              | Value                                                                                  |
| ------------------------------------------------- | -------------------------------------------------------------------------------------- |
| Branch                                            | `master`                                                                               |
| HEAD                                              | `c9d4c1b` — identical to `origin/master`                                               |
| Modified tracked paths                            | 139                                                                                    |
| Untracked paths                                   | 54                                                                                     |
| **Total changed paths**                           | **193**                                                                                |
| Of those, IDE-regenerated Repowiki                | 67 (`.qoder/repowiki/**`, all modified, none untracked)                                |
| Engineering changed paths (excluding Repowiki)    | **126**                                                                                |
| **Paths that carry any content change**           | **145** — 48 of the 139 modified paths are byte-identical to HEAD and carry none (§1a) |
| Staged changes                                    | 0                                                                                      |
| Tracked deletions                                 | 0                                                                                      |
| Unmerged entries                                  | 0                                                                                      |
| Migration directories under `prisma/migrations/`  | 74                                                                                     |
| Quarantined migrations under `prisma/activation/` | 1                                                                                      |
| Untracked migration directories                   | 3                                                                                      |

### 1a. Why 193 paths but only 145 content changes

The 193 figure is a raw `git status` count. It overstates the change set by 48.

For every one of the 139 modified paths, the HEAD blob hash was compared with
`git hash-object --path=<file> <file>`, which applies the same clean filter
`git add` would apply. **48 paths returned a hash identical to HEAD** and 91
returned a different one.

All 48 are inside `.qoder/repowiki/**`; **none are engineering paths**, so the
126 engineering figure is unaffected. The cause is `core.autocrlf=true` with no
`.gitattributes`: Git expects CRLF in the working tree and these files contain
LF only, so it flags the path while `git diff` reports nothing. Verified on
`Administrative Features/Administrative Features.md` — porcelain v2 shows the
HEAD and index hashes both `2feb24a4…`, working-tree size and HEAD blob size are
both 51816 bytes, and the file holds 832 lone LF and 0 CRLF.

**Why this matters to preservation.** A manifest built from `git status` will
list 48 paths whose content is identical to the committed copy. That is not a
defect in the manifest, but the manifest must not describe them as changes. §7
records them as unchanged-from-HEAD rather than as modified content.

**This specification does not fix the line-ending policy.** Adding
`.gitattributes` would settle it, but it changes how every file in the
repository is stored and is a repository-wide decision outside the current
authorisation.

The three untracked migration directories are:

- `20261204130000_user_session_epoch`
- `20270103080000_capability_scoped_quote_control_dependencies`
- `20270103090000_commerce_notification_outbox`

They are inside the `prisma migrate deploy` scan path and are therefore part of
the preservation scope, not an exclusion. `prisma/activation/` is deliberately
outside that path and is preserved as a file, not applied.

**The proposal's requirement still holds:** the historical 257-path baseline
inventory is not available in this tree, so the "verify against the original
inventory" step cannot be completed as originally written. This specification
substitutes a current-tree manifest (§7) and records the loss explicitly rather
than claiming the original inventory was checked.

---

## 2. What is preserved

### 2.1 Repositories and trees

| Path                                                                                                                                                                        | Contents                                                                                       | Why                                                                                         |
| --------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ---------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------- |
| `C:\Users\Dell\titchybook-app\` (whole tree)                                                                                                                                | Everything below                                                                               | The implementation, evidence and Git state are inseparable for recovery purposes            |
| `.git\`                                                                                                                                                                     | Raw objects, packs, refs, HEAD, index, reflogs, worktree metadata, config, existing lock files | A patch, bundle or commit cannot reproduce uncommitted and ignored state                    |
| `prisma\`                                                                                                                                                                   | Schema, all 74 migrations, the quarantined activation migration, seeds                         | The migrations are the irreversible part of the record                                      |
| `src\`, `tests\`, `scripts\`, `public\`, `docs\`                                                                                                                            | Source, tests, tooling, assets, documentation                                                  | Implementation                                                                              |
| `node_modules\`                                                                                                                                                             | Installed dependencies and generated Prisma client                                             | Offline recoverability; `.gitignore` excludes it, so Git alone is insufficient              |
| `.next\`, `out\`, `build\`, `.npm-cache\`                                                                                                                                   | Build output, typecheck metadata, package cache                                                | Reproduces the artifact the gates ran against                                               |
| `test-results\`, `playwright-report\`                                                                                                                                       | Acceptance journals, screenshots, incomplete and corrupt results, lock and temp files          | Evidence. Preserve incomplete journals as evidence; do not repair them or clear stale locks |
| `backup\`                                                                                                                                                                   | Existing local dump and drill evidence                                                         | No new dump is taken and no external backup is retrieved                                    |
| `.qoder\`                                                                                                                                                                   | Plans, specs, skills, and the IDE-regenerated `repowiki\`                                      | Project context. Repowiki is preserved but must not be committed (§8)                       |
| `.github\`, `.vscode\`, `package.json`, `package-lock.json`, `tsconfig*.json`, `next.config.ts`, `eslint.config.mjs`, `postcss.config.mjs`, `vitest*.mts`, `playwright*.ts` | Configuration                                                                                  | Build and gate reproducibility                                                              |

### 2.2 Known journal locations to inventory at execution

- `test-results/stripe-acceptance/<UUID>.json`, companion `.json.lock`, and
  `.json.<UUID>.tmp`
- `test-results/storage-acceptance/<UUID>.json`, companion `.json.lock`, and
  `.json.<UUID>.tmp`

Their presence must be **inventoried, not assumed**. The code defining a
location is not evidence that a run happened.

### 2.3 Outside the repository

Only if separately approved: baseline inventories, original plan copies and
provenance material held outside the working tree. **Do not silently traverse
the user profile or any external directory.** A junction or symbolic link that
points outside the approved source scope must be preserved as a link and
reported for approval, not followed.

---

## 3. Explicit exclusions

| Excluded                                                             | Reason                                                               |
| -------------------------------------------------------------------- | -------------------------------------------------------------------- |
| `.env` and any other secret-bearing environment file                 | Credential boundary (§4)                                             |
| Private keys (`.pem`, `.key`, and any owner-identified key material) | Credential boundary                                                  |
| Any owner-identified credential configuration                        | Credential boundary                                                  |
| New database dumps                                                   | No new dump is authorised; `backup/` is preserved as-is              |
| Any external backup retrieval                                        | Not authorised                                                       |
| Anything outside `C:\Users\Dell\titchybook-app\`                     | Not in scope without separate approval                               |
| Network or provider state (Stripe, S3, Neon, Vercel, GitHub)         | Not a filesystem artefact; recovery of live services is out of scope |

**Tracked `.env.example` is included** — it is the non-secret template.

### 3.1 What the exclusions mean

The resulting snapshot is **complete for the approved implementation and
evidence scope, with explicit credential exclusions**. It is **not** a
bit-for-bit secret-inclusive image. Restoring live service operation would
require separately authorised credential provisioning and external-state
recovery. Do not describe the snapshot as a complete backup of the running
system.

### 3.2 The one conflict to resolve before capture

Raw `.git` metadata is required, and it can itself contain sensitive remote URLs
or historical secrets. **No credential scan and no credential access is
authorised by this specification.** If a known credential-bearing file that is
required for preservation conflicts with the credential boundary, the capture
**stops for owner direction**. It must not redact the file, omit it silently, or
claim secret-inclusive completeness.

An opaque, owner-managed encrypted credential companion is an available option,
but it is a **separately authorised operation**, not part of this scope.

---

## 4. Encryption and credential handling

1. The snapshot contains no credentials by construction (§3), so the primary
   protection is exclusion, not encryption.
2. **However, `test-results\`, `playwright-report\` and `backup\` may contain
   personal data** — screenshots of customer dashboards, order details, and
   existing database dumps. Their preservation must be encrypted at rest and
   access-controlled. This is a requirement, not a recommendation.
3. Encryption setup, key generation and account or security changes are **not
   authorised by this specification**. The owner must provide or approve the
   storage arrangement.
4. Encryption keys must remain **separately recoverable under owner control**,
   and must never appear in this document, in chat, in command arguments, in
   logs, or inside the snapshot itself.
5. No file in the excluded list may be opened, displayed, loaded, used or hashed
   — including for verification.

---

## 5. Destination and ownership

**Proposed destination, as previously selected by the owner:**

```
D:\titchybooks\<UTC-timestamp>-<UUID>\
```

with the layout:

- `snapshot\repository\` — full approved repository copy including raw `.git`
- `snapshot\support\` — approved baseline inventories, plan copies, provenance
- `verification\` — manifests, comparison results, Git checks, tool versions,
  exclusions, exceptions
- `restore-check\repository\` — independently restored verification copy,
  separate from both source and primary snapshot

### 5.1 Destination facts — preflight measured, and the destination FAILS

Preflight was run on 5 December using read-only commands. **It fails, so capture
is blocked pending owner direction.**

| Fact                             | Measured result                                                                                                                                                                                            |
| -------------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Does `D:` exist?                 | **No.** `Get-PSDrive -PSProvider FileSystem` returns only `C:`. There is no `D:` drive on this machine.                                                                                                    |
| Is there a second physical disk? | **No.** `Get-Disk` returns exactly one disk: `PC401 NVMe SK hynix 256GB`, NVMe, 238.47 GB.                                                                                                                 |
| Partition topology               | All four partitions — System (0.1 GB), Reserved (0.02 GB), `C:` Basic (237.37 GB) and Recovery (0.99 GB) — are on **Disk 0**. The unlettered 0.99 GB volume is the recovery partition, not usable storage. |
| Free capacity                    | **5.43 GB free** of 237.37 GB on `C:`.                                                                                                                                                                     |
| Filesystem                       | NTFS, Fixed, HealthStatus Healthy. Long paths, alternate data streams, ACLs and link support are therefore available on `C:`.                                                                              |
| Encryption at rest               | **Not verified.** BitLocker status was not established by this preflight and still requires owner confirmation.                                                                                            |

**Two independent blockers, either of which alone stops the capture:**

1. **The named destination does not exist.** `D:\titchybooks\` cannot be written
   to because there is no `D:` volume.
2. **There is no separate physical disk at all.** Even if a `D:` letter were
   created by partitioning `C:`, the snapshot would sit on the same NVMe device
   and would provide **no protection against disk failure** — which is the
   primary risk a preservation exercise exists to address. The specification
   warned that "a different drive letter alone does not establish protection
   against disk failure"; here there is not even a different drive letter.

**Capacity also fails.** See §10.2: the tree is 3.00 GB, the required
independent restore copy is a further ~3.00 GB, and `C:` has 5.43 GB free. The
specified layout does not fit on this machine.

**This is the stop condition §5.1 anticipated. No substitute destination has
been chosen.** Selecting an external drive, a network share or a cloud
destination is an owner decision, and none has been made. Per §5.1, no other
drive, account or cloud destination may be silently substituted.

### 5.2 Ownership

| Role                         | Holder                 | Status          |
| ---------------------------- | ---------------------- | --------------- |
| Snapshot owner               | Owner (you)            | To be confirmed |
| Encryption key custodian     | **To be named by you** | Not appointed   |
| Verification operator        | **To be named by you** | Not appointed   |
| Independent restore verifier | **To be named by you** | Not appointed   |

No custodian is named, approached or appointed by this document. §9 asks you to
name them.

---

## 6. Access permissions

Proposed minimum-privilege model. The owner must approve or amend it.

| Principal                               | Read snapshot                             | Read verification | Write                     | Delete |
| --------------------------------------- | ----------------------------------------- | ----------------- | ------------------------- | ------ |
| Owner                                   | Yes                                       | Yes               | Yes                       | Yes    |
| Named encryption key custodian          | No                                        | No                | No                        | No     |
| Named verification operator             | Yes                                       | Yes               | Yes, `verification\` only | No     |
| Named independent restore verifier      | `restore-check\` and `verification\` only | Yes               | `restore-check\` only     | No     |
| Any other party                         | No                                        | No                | No                        | No     |
| Engineering agents (including this one) | No                                        | No                | No                        | No     |

Rules:

- No principal other than the owner may delete any part of the snapshot.
- No cleanup operation is authorised. Partial attempts and their diagnostics are
  retained.
- Access must be logged if the storage arrangement supports it.
- Restored local configuration in `restore-check\` is **not** permission to load
  credentials, run application code, start a database, or resume an acceptance
  run.

---

## 7. Verification procedure and preservation manifest

### 7.1 Manifest

Produce a manifest of every approved regular file containing:

- relative path
- file type
- byte length
- SHA-256

Record directory and link structure and required metadata separately, and verify
any included alternate data streams independently.

**The manifest must also record, per path, whether the file differs from HEAD.**
For each path the capture operator must compare the working-tree blob hash
against the HEAD blob hash using `git hash-object --path=<file> <file>` and
`git rev-parse
HEAD:<file>`, and record the result as one of
`differs-from-HEAD`, `identical-to-HEAD`, or `untracked`.

This is required because of §1a: `git status` reports 48 paths whose content is
identical to the committed copy. A manifest that recorded only path, size and
hash would preserve them correctly but would misdescribe them as changes, and a
reader comparing the snapshot against HEAD would see 193 apparent modifications
where only 145 exist. Recording the comparison keeps the manifest honest about
what is actually different.

### 7.2 Source-to-snapshot verification

1. Copy to the fresh destination **without modifying the source**. No deletion
   or synchronisation-to-source option is permitted; use a non-mirroring copy.
2. Compare every included source file to the snapshot by path, size and SHA-256;
   compare required structure and metadata.
3. **Re-inventory and hash the approved source after copying.** Any source
   change during capture invalidates the attempt. Retain the partial attempt and
   its diagnostics; do not call it complete.
4. Record exclusions and exceptions explicitly. None may be hidden behind an
   overall success count.

### 7.3 Independent recovery verification

1. Treat the original working directory as **unavailable**. Do not use it to
   repair missing recovered files.
2. Copy or extract the primary snapshot into `restore-check\` using only
   preserved material.
3. Verify the recovered manifest, every file hash and required metadata against
   the snapshot's manifest.
4. Verify raw Git object integrity, HEAD, branch refs, index content and
   expected staged/unstaged/untracked state using offline, non-mutating Git
   checks in an isolated environment that cannot reach the original repository.
5. Ensure `.git/objects/info/alternates` cannot resolve into the original
   repository. Preserved dependencies must be self-sufficient.
6. Confirm every migration and recovery journal is present with captured bytes
   and identity.
7. **Do not execute** copied hooks, build scripts, dependency installation,
   application code, databases, workers or providers.
8. Record restore steps, tool and runtime versions, checks performed,
   limitations and results so an independent operator can repeat the recovery.

### 7.4 Completion criteria

Declare preservation verified **only** when all of the following hold:

- All approved required paths are present with matching bytes.
- All 74 migrations plus the quarantined activation migration are accounted for.
- The current-tree change inventory (193 paths, of which 145 carry content
  changes per §1a) is fully represented.
- Source remained stable through capture, with no implementation or Git
  mutation.
- Independent restore reproduces the included filesystem and expected Git state.
- No unexplained missing files, hash mismatches, unresolved dependencies or
  unverified metadata requirements remain.
- Exclusions, existing defects, evidence provenance and verification limitations
  are explicit.
- The snapshot and verification material are reachable from the approved
  destination.
- The owner retains the **final manifest digest and a custody receipt
  independently of the snapshot**.

That last point matters: matching hashes establish content agreement. They do
**not** establish authenticity if both the files and their colocated manifest
were replaced together.

---

## 8. Relationship to the change inventory and commit plan

The Repowiki paths (67 of 193) are preserved **as files** — they are part of the
working tree and discarding them would make the snapshot unrepresentative. They
are **not** part of the engineering change set and must not be committed. See
[change-inventory-and-commit-plan.md](change-inventory-and-commit-plan.md).

Note that 48 of those 67 carry **no content change** (§1a). They are preserved
because the snapshot must reproduce the working tree as it is, not because they
contain work. The remaining 19 were inspected on 5 December and found to be a
regeneration against HEAD `c9d4c1b`, with all 74 backticked identifiers in the
added prose present in committed source and no real credentials present. No
Repowiki content exists nowhere else in the repository, so nothing needs
extracting into `docs/` before a regeneration.

Preservation and committing are independent decisions. This specification does
not authorise a commit, and the commit plan does not authorise a capture.

---

## 9. Approval requested

Capture must not begin until all eight are approved.

| # | Item                                                                                                           | Decision                                                                                                               | Approved by | Date |
| - | -------------------------------------------------------------------------------------------------------------- | ---------------------------------------------------------------------------------------------------------------------- | ----------- | ---- |
| 1 | Source scope: the whole `C:\Users\Dell\titchybook-app\` tree as listed in §2                                   |                                                                                                                        |             |      |
| 2 | Exclusions: the credential boundary in §3, including the stop-on-conflict rule in §3.2                         |                                                                                                                        |             |      |
| 3 | Destination: `D:\titchybooks\<UTC-timestamp>-<UUID>\`, or an alternative you name                              | **PREFLIGHT FAILED — `D:` does not exist and no second physical disk exists. A new destination must be named by you.** |             |      |
| 4 | Encryption and key custody arrangement for personal-data-bearing paths (§4)                                    |                                                                                                                        |             |      |
| 5 | Access model in §6, and the **named** custodian, verification operator and independent restore verifier (§5.2) |                                                                                                                        |             |      |
| 6 | Capture window (§10)                                                                                           |                                                                                                                        |             |      |
| 7 | Cost ceiling (§10)                                                                                             |                                                                                                                        |             |      |
| 8 | Authorisation to execute the capture and the verification procedure in §7                                      |                                                                                                                        |             |      |

---

## 10. Capture window and estimated costs

### 10.1 Capture window

A **quiet window is mandatory**: no concurrent IDE saves, builds, workers, Git
operations or journal writers. Do not kill or stop processes without
authorisation — if something is running, wait or ask.

Proposed window: a period of at least **four hours** with no development
activity, chosen so that:

- no worker or drain is running,
- no acceptance run is in progress,
- no IDE is writing to the tree.

The window must be long enough for: preflight inventory, manifest generation,
copy, post-copy re-hash of the source, and the independent restore into
`restore-check\`. **If the window cannot accommodate the independent restore,
the capture is not complete** — it must be scheduled across two windows with the
snapshot sealed in between, or the window extended.

### 10.2 Size — measured

Measured on 5 December with
`robocopy <src> <dummy> /L /E /BYTES /NFL /NDL /NJH
/NC /NS /XJ /R:0 /W:0`,
which lists without copying and completed in 5 seconds. An earlier attempt using
PowerShell `Get-ChildItem -Recurse -Force` did not complete in 45 minutes and
produced no figure; that method was abandoned.

| Measure     | Value                   |
| ----------- | ----------------------- |
| Files       | 56,433                  |
| Directories | 9,181                   |
| Total bytes | 3,218,598,772           |
| Total size  | **3.00 GB** (2.998 GiB) |

**Measurement caveat:** `/XJ` was used to exclude junction points, which
prevents a symlink loop from hanging the scan. If the tree contains junctions,
their targets are **not** included in this figure. The spec's §2.3 rule still
applies: a junction pointing outside the approved source scope must be preserved
as a link and reported for approval, never followed.

**The specified layout does not fit on this machine.** The destination must hold
the primary snapshot (~3.00 GB), an independent restore copy of comparable size
(~3.00 GB), verification output, and a safety margin — roughly 6 GB or more.
`C:` has **5.43 GB free**, so even a same-disk snapshot would not fit alongside
its own restore copy, and it would consume most of the remaining free space on
the volume the working tree itself depends on.

Insufficient space requires **owner direction**, not omission or cleanup of
evidence.

### 10.3 Cost model

| Component                | Basis                                                                                                                                                            | Estimate                                                                                                     |
| ------------------------ | ---------------------------------------------------------------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------ |
| Storage media            | External drive capacity for roughly three times the measured tree size (3.00 GB measured, so ~9–10 GB of usable media to hold snapshot, restore copy and margin) | **Requires a quotation.** No media has been chosen, and none can be chosen by this specification — see §5.1. |
| Encryption               | Existing owner-controlled arrangement, or a new one                                                                                                              | **Requires owner arrangement.** Not authorised here.                                                         |
| Operator time            | Preflight, manifest, copy, re-hash, restore, report                                                                                                              | Order of half a day to one day of one named operator, plus the independent verifier's separate time.         |
| Independent verification | A second named person performing §7.3                                                                                                                            | Their own time; **not** the capture operator.                                                                |

**No monetary figure is asserted for storage or professional time.** Inventing
one would misrepresent an unmeasured quantity as a decision-grade number.

---

## 11. What this specification does NOT authorise

- Executing the capture, or any copy, before §9 is approved.
- Committing, pushing, stashing, resetting, cleaning, switching branches, or
  rewriting files.
- Running migrations, installing dependencies, launching workers, accessing
  providers, or loading credentials.
- Deploying, or changing any capability flag or sales authority.
- Opening, displaying, hashing or scanning any excluded credential file.
- Following a junction or link outside the approved source scope.
- Deleting or cleaning anything, including stale locks and partial attempts.
