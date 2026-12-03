# Preservation Proposal — Current Implementation

Status: proposal for review only. No preservation operation is authorized or has
been executed.

## Authorization boundary

The user has authorized this document, not snapshot creation. Preservation
requires a separate approval after review of the whole readiness package.

Do not commit, reset, clean, stash, switch branches, rewrite files, remove
locks, run migrations, install dependencies, launch application workers, access
providers, load credentials, deploy, or activate capabilities. Existing approved
plans remain unchanged. Creating the requested review documents does not
authorize changes to the implementation.

## Capture objective and baseline

Preserve independently recoverable implementation bytes, Git state, local
recovery material, and acceptance evidence outside
`C:\Users\Dell\titchybook-app`.

Last inspected baseline, not a newly measured execution inventory:

- Branch: `baseline-capture`.
- HEAD: `f27224910309af6f80f69f74992d4783de765cae`.
- 60 tracked modifications, all unstaged.
- 197 untracked additions, including 29 new migration files.
- No staged changes, tracked deletions, or unmerged entries in that inventory.

The 29 migrations are part of the 197 additions, not an additional group. The
preservation and readiness review documents created at the user's request are
subsequent additions and must also be included. Execution must preserve the
original 257-path baseline plus explicitly inventoried subsequent documents; it
must not force current totals back to the historical counts.

Independent recovery means the included implementation, evidence, and Git state
can be reconstructed without the original working directory or a remote Git
fetch. It does not mean recreating live services, credentials, a current
database, or a complete replacement operating system.

## Proposed method

Use the installed Robocopy utility in copy-only, non-mirroring mode for a
metadata-aware filesystem copy into a newly named destination, including the raw
`.git` directory. Qualify its required metadata/link handling during approved
preflight. Do not use a commit, patch, stash, or Git bundle as the primary
snapshot: these cannot preserve the full working tree, ignored evidence,
installed dependencies, and raw Git state.

The copy must preserve exact bytes and the relevant filesystem metadata
identified by preflight. It must not normalize line endings or follow links
outside the approved source scope. A non-mirroring copy tool may be used after
its handling of long paths, links, streams, and metadata has been qualified. No
deletion or synchronization-to-source option is permitted.

An archive may be an additional transport copy, but only after its independently
extracted contents and required metadata have been verified. Compression is not
a substitute for recoverability or encryption.

## Selected destination

Owner-selected base destination: `D:\titchybooks`.

Each capture will use a unique subdirectory to avoid overwriting existing
material:

`D:\titchybooks\<UTC-timestamp>-<UUID>\`

Destination selection does not authorize snapshot execution.

Proposed layout:

- `snapshot\repository\`: full approved repository filesystem copy, including
  raw `.git`.
- `snapshot\support\`: approved baseline inventories, plan copies, and
  provenance material outside the repository, if available and authorized.
- `verification\`: manifests, comparison results, Git checks, tool versions,
  exclusions, and exceptions.
- `restore-check\repository\`: independently restored verification copy,
  separate from both the source and primary snapshot.

The selected destination is outside the working directory. Whether D: is on a
separate physical disk, removable storage, or another partition has not been
verified. A different drive letter alone does not establish protection against
disk failure. Approved preflight must verify the storage topology and document
the resulting protection; no alternative drive, account, or cloud destination
will be selected silently.

Sensitive files must be held in owner-controlled encrypted storage with
restricted access. Encryption setup, key generation, or account/security changes
are not authorized by this proposal. The owner must approve or provide the
storage arrangement. Keys must remain separately recoverable under owner
control, never in this document, chat, command arguments, logs, or the snapshot
itself.

D: capacity, accessibility, filesystem capabilities, and encryption have not
been inspected. Snapshot size has not been measured. Approved execution
preflight must verify these properties and reserve space for the snapshot,
independent restore, verification output, and a safety margin. Insufficient
space requires owner direction, not omission or cleanup of evidence.

## Inclusion inventory

Include all approved paths regardless of Git ignore status:

| Category                  | Required contents                                                                                                                                             |
| ------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Implementation            | All tracked files, all untracked additions, source, tests, scripts, configuration templates, assets, fonts, package manifests and lockfiles                   |
| Database definitions      | Complete `prisma/` tree, including all 29 new migrations unchanged and existing migrations/schema/seeds                                                       |
| Git                       | Raw objects and packs, refs, HEAD, index, reflogs, worktree metadata, configuration, existing lock files, and other `.git` contents                           |
| Acceptance and recovery   | `test-results/`, `playwright-report/`, coverage and local transcripts, screenshots, recovery journals, incomplete results, locks, and temporary journal files |
| Existing backup material  | `backup/` and existing local restore/drill evidence; no new database dump or external backup retrieval                                                        |
| Project context           | Repository `.qoder/`, relevant documentation, requested review documents, and separately approved copies of original plans/inventories                        |
| Offline dependencies      | `node_modules/`, generated Prisma output, available package cache, and other installed project dependencies                                                   |
| Generated/local artifacts | `.next/`, `out/`, `build/`, `.npm-cache/`, build/typecheck metadata, local logs, and other approved ignored paths                                             |

Known acceptance journal locations from the scripts:

- `test-results/stripe-acceptance/<UUID>.json`, companion `.json.lock`, and
  `.json.<UUID>.tmp` files.
- `test-results/storage-acceptance/<UUID>.json`, companion `.json.lock`, and
  `.json.<UUID>.tmp` files.

Their presence or absence must be inventoried at execution. No provider-run
journal is claimed merely because the code defines a location. Preserve
incomplete and corrupt journals as evidence; do not repair them, remove stale
locks, or generate new run identifiers.

The `.gitignore` excludes several required categories, including evidence,
backups, dependencies, builds, caches, and screenshots. Git inventory alone is
therefore insufficient. Do not assume every `.vercel`, `.pem`, environment, or
local configuration file is safe to copy under the credential restriction.

## Credentials and sensitive-data boundary

Do not open, display, load, use, or hash known credential files. Proposed
exclusions include `.env` and other secret-bearing environment files, private
keys, and owner-identified credential configurations. Keep the non-secret
tracked `.env.example`.

Before capture, the owner must approve the explicit credential-file exclusion
list and sensitive-data handling. Existing backups and screenshots may contain
personal data; their approved preservation must be encrypted and
access-controlled, without extracting or displaying their contents.

Raw Git metadata is required, but can itself contain sensitive URLs or
historical secrets. No credential scan or credential access is authorized. If a
known credential-bearing required file conflicts with raw preservation, stop for
owner direction rather than redact the file, omit it silently, or claim
secret-inclusive completeness. An opaque, owner-managed encrypted credential
companion is an optional separately authorized operation, not part of this
proposal's default scope.

The resulting snapshot is complete for its approved implementation/evidence
scope, with explicit credential exclusions. It is not a bit-for-bit
secret-inclusive image. Recovery of live service operation would require
separately authorized credential provisioning and external-state recovery.

## Execution preflight — only after approval

1. Confirm the approved destination, encryption/custody arrangement, credential
   exclusions, and source scope.
2. Establish a quiet capture window: no concurrent IDE saves, builds, workers,
   Git operations, or journal writers. Do not kill or stop processes without
   authorization.
3. Inventory source paths including hidden and ignored entries; calculate size
   and destination space requirements.
4. Identify unreadable files, long paths, junctions/reparse points, symbolic
   links, alternate data streams, hard-link relationships, ACL requirements, Git
   alternates/object dependencies, submodules, and external worktree
   dependencies.
5. For an outside-root dependency, preserve the link and stop for approval of
   any additional source. Do not silently traverse the user profile or external
   directories.
6. Recheck branch, HEAD, index, refs, status, and required baseline paths with
   non-mutating Git operations. Disable optional index refresh, hooks, external
   helpers, filters, and automatic maintenance for verification.
7. Record any prior Git corruption or filesystem exception explicitly. Required
   unreadable or unavailable material blocks a claim of complete preservation.

## Capture and verification checks

### Source-to-snapshot verification

- Create a manifest of approved regular files: relative path, type, byte length,
  and SHA-256.
- Record directory/link structure and required metadata separately; verify any
  included streams independently.
- Copy to the fresh destination without modifying the source.
- Compare every included source file to the snapshot by path, size, and SHA-256;
  compare required structure and metadata.
- Re-inventory and hash the approved source after copying. Source changes during
  capture invalidate the attempt; retain the partial attempt and its diagnostics
  without calling it complete.
- Verify the original 60 modified paths, 197 additions, and 29 new migration
  files against the complete original inventory of all 257 path identities and
  their captured content, plus approved subsequent review documents. A current
  inventory or historical counts alone cannot identify paths removed since the
  baseline; if that original inventory is unavailable, record the verification
  as incomplete.
- Record the approved exclusions and exceptions; none may be hidden behind an
  overall success count.

### Independent recovery procedure

1. Treat the original working directory as unavailable; do not use it to repair
   missing recovered files.
2. Copy or extract the primary snapshot into the separate `restore-check`
   directory using only preserved material.
3. Verify the recovered manifest, every included file hash, and required
   metadata against the snapshot's manifest.
4. Verify raw Git object integrity, HEAD, branch refs, index content, and
   expected staged/unstaged/untracked state using offline, non-mutating Git
   checks in an isolated environment that cannot access the original repository.
   Ensure `.git/objects/info/alternates` cannot resolve into that repository;
   preserved dependencies must remain available without borrowing missing
   objects from the original. Existing locks stay preserved; inability to
   perform a check is an exception, not permission to remove a lock.
5. Confirm every migration and recovery journal is present with the captured
   bytes and identity.
6. Do not execute copied hooks, build scripts, dependency installation,
   application code, databases, workers, or providers. Restored local
   configuration is not permission to load credentials or resume an acceptance
   run.
7. Record restore steps, tool/runtime versions, checks performed, limitations,
   and results so an independent operator can repeat the recovery.

A file restore does not resolve ambiguous provider writes, restore external
payments, or prove a database dump is current/restorable. Those require
separately authorized recovery and acceptance procedures.

## Completion criteria

Declare preservation verified only when:

- All approved required paths are present with matching bytes.
- All 29 new migrations and the original change inventory are accounted for.
- Source remained stable through capture, with no implementation or Git
  mutation.
- Independent restore reproduces the included filesystem and expected Git state.
- No unexplained missing files, hash mismatches, unresolved dependencies, or
  unverified metadata requirements remain.
- Exclusions, existing defects, evidence provenance, and verification
  limitations are explicit.
- The snapshot and verification material are accessible from the approved
  separate destination.
- The owner retains the final manifest digest and custody receipt independently
  of the snapshot. Matching hashes establish content agreement; they do not
  establish authenticity if both files and their colocated manifest were
  maliciously replaced.

Retain partial attempts and diagnostic evidence. No cleanup operation is
authorized.

## Approval still required

The base destination is selected as `D:\titchybooks`. Before execution,
separately approve the preservation operation, method, encryption and key
custody, credential exclusions, any outside-root supporting files, and capture
window. Approval of the destination, this document, or the readiness
architecture in principle does not authorize snapshot execution, engineering,
provider acceptance, migration, deployment, or activation.
