# Implicit invariants in Yunjian S3 Sync 1.0.30

This report inventories implicit invariants the current `vault-s3-sync` code relies on, then either proves them from the implementation or gives a reproducible counterexample. Existing `npm test` and `npm run build` are unchanged. Mechanized checks live in this directory:

```bash
node invariants/verify.mjs
node invariants/counterexamples.mjs
```

`verify.mjs` asserts invariants that currently hold. `counterexamples.mjs` asserts that each documented violation still reproduces against this tree.

Method: read the planner, executor, merge, move, OSS, encryption, migration, plugin, scheduler, scan, digest, and IndexedDB modules; extract the assumptions those paths need; then run the real functions against in-memory vault/S3 fixtures. A claim is marked **holds** only when the code path plus a mechanized check support it. A claim is marked **violated** only when `counterexamples.mjs` demonstrates the failure.

## Summary

| Status | Count |
| --- | --- |
| Holds (proof + mechanized check) | 41 |
| Violated (reproducible counterexample) | 7 |
| Holds only in a bounded / conservative form | 3 |

The safety core is intact: conflicts do not overwrite, listing absence is not treated as deletion, uploads re-check local hashes, encryption authenticates path and content, and migration can resume after a crash between destination write and journal save. The violations are liveness, crash-atomicity, and cache-freshness gaps, plus one conservative encrypted conflict classification.

## Inventory

| ID | Invariant | Code | Status |
| --- | --- | --- | --- |
| I01 | Plugin objects never enter note planning, rename matching, or deletion | `src/sync.js` `planSync` 121–126 | Holds |
| I02 | Unsafe, colliding, or non-normalized paths are skipped | `src/sync.js` `pathIssue` 77–86, `collisionIndex` 88–107, planner 173–176 | Holds |
| I03 | Config, conflict-backup, and dot paths stay out of sync | `src/sync.js` `pathIssue` 80–82 | Holds |
| I04 | Exclusion rules fold case and match folder prefixes / extensions | `src/sync.js` `compileExclusions` 22–49 | Holds |
| I05 | First-seen plaintext files with equal size and MD5 ETag are `same` | `src/sync.js` `matchesListing` 52–57, planner 243 | Holds |
| I06 | Empty objects match on size 0 without an MD5 ETag | `src/sync.js` `matchesListing` 54 | Holds |
| I07 | Concurrent edits become `conflict` and default execution keeps both copies | `src/sync.js` planner 254–256, `src/decisions.js` `selectedAction` 7–10 | Holds |
| I08 | A one-sided edit with an intact baseline hash/ETag propagates | `src/sync.js` planner 232–244 | Holds |
| I09 | After quiescence, two devices that only edit disjoint files converge | `planSync` + `applyPlan` | Holds |
| I10 | Upload re-reads local bytes and aborts if the plan hash changed | `src/sync.js` `applyPlan` 501–503 | Holds |
| I11 | Non-OSS writes are conditional (`If-Match` / `If-None-Match`) after a probe | `src/s3.js` `put` 270–278, `verifyWrites` 280–293 | Holds |
| I12 | `applyPlan` always flushes the checkpoint in `finally` | `src/sync.js` 529 | Holds |
| I13 | Pause happens only between files and flushes completed records first | `src/progress.js` `SyncProgress.wait` 30–40, `applyPlan` 436 | Holds |
| I14 | Delete-batch protection counts original removal actions, not later choices | `src/decisions.js` `isDeleteBatch` 21–24 | Holds |
| I15 | Automatic remote delete requires `deleteMode === 'scheduled'`, a non-batch, and a clean baseline | `src/decisions.js` `executionAction` 32–37 | Holds |
| I16 | `holdDelete` blocks automatic remote delete | `src/decisions.js` 27, `src/moves.js` `protectRenames` 136–143 | Holds |
| I17 | A missing listing is never treated as deletion unless OSS versioning later proves a marker | `src/sync.js` 293–338 | Holds |
| I18 | Encrypted OSS trash is manual even when a marker is verified | `src/sync.js` 330–334, `src/decisions.js` 29 | Holds |
| I19 | Cross-mode baseline carry keeps the old hash and never reuses the old ETag unless the destination digest matches | `src/sync.js` `carryBaselines` 62–70 | Holds |
| I20 | Local moves require a unique digest/CRC match and both endpoints still missing/unchanged | `src/moves.js` `groupLocalMoves` 51–95, `applyLocalMove` 97–108 | Holds |
| I21 | Ambiguous rename candidates hold the old cloud path | `src/moves.js` `protectRenames` 111–144, `groupCloudMoves` 163–177 | Holds |
| I22 | Markdown merge is identity when both sides agree, and one-sided when the other side equals base and there is no conflict | `src/merge.js` `mergeNotes` 41–81 | Holds |
| I23 | Independent non-overlapping line edits both appear; competing inserts conflict | `src/merge.js` 51–75 | Holds |
| I24 | Merge/restore rejects NUL and invalid UTF-8 | `src/merge.js` `noteText` 3–7 | Holds |
| I25 | `commitNote` refuses a stale local hash and archives before PUT | `src/merge.js` `commitNote` 118–129 | Holds |
| I26 | Auto-merge requires an OSS ancestor whose SHA-256 equals the baseline hash | `src/merge.js` `prepareMerge` 87–114 | Holds |
| I27 | CRC-64/XZ matches the OSS check value and is stable across chunks | `src/crc64.js` | Holds |
| I28 | Digest cache hits only when stamp, size, and hash formats match; a stamp change rereads | `src/digests.js` `DigestCache.get` 23–43 | Holds |
| I29 | Incremental scan reuses a settled pair only when live `TFile` metadata still matches the snapshot | `src/scan.js` `match` 46–54 | Holds |
| I30 | Scan session resets after 10 minutes, clock rollback, or target/limit/exclusion change | `src/scan.js` `begin` 31–40, `refreshAfter` 2 | Holds |
| I31 | Scheduler runs are single-flight; overlapping triggers coalesce to one follow-up; `stop` prevents restart | `src/scheduler.js` | Holds |
| I32 | E2EE logical size is wire size minus 36, or minus 64 for split plugin packages; decrypt round-trips | `src/encryption.js` `overhead` 18, `physical`/`logical` 98–112, `put`/`read` 293–326 | Holds |
| I33 | Wrong password, missing local key, or changed header fails closed | `src/encryption.js` `unlock` 43–55, `openRemote` 85–96 | Holds |
| I34 | A digest-manifest row is used only for the exact path, ciphertext ETag, and logical size | `src/encryption.js` `decodeListing` 211–214, comment 129–130 | Holds |
| I35 | Ordinary encrypted sync refuses a directory that still has the switch lock | `src/encryption.js` `readHeader` 27, `decodeListing` 196 | Holds |
| I36 | Migration writes the destination, verifies it, journals the receipt, then deletes the source | `src/migration.js` `commit` 277–288 | Holds |
| I37 | After a crash between destination write and journal save, resume re-verifies the destination and finishes | `src/migration.js` 308–326 | Holds |
| I38 | IndexedDB baselines are isolated by vault id and scope; the local digest group is vault-scoped | `src/state.js` `openIndex` 35–78 | Holds |
| I39 | Plugin sync prefers the higher comparable version; equal versions with different bytes skip automatic overwrite | `src/plugins.js` `compareVersions` 32–53, `planPlugins` 220–227 | Holds |
| I40 | A thrown plugin install error rolls back renamed files | `src/plugins.js` `install` 272–290 | Holds |
| I41 | Plaintext MD5 listing can repair a stale baseline when both sides already have the same bytes | `src/sync.js` 243 | Holds |
| B01 | Incremental scan freshness is bounded: missed vault events are tolerated until the 10-minute refresh | `src/scan.js` 1–2, 31–40; `planSync` 131–135 | Bounded |
| B02 | Devices without OSS delete markers keep a local copy after a remote delete; later local edits stay `missing` until the user restores | `src/sync.js` 227–230, preview restore in `src/preview.js` 263–265 | Bounded / conservative |
| B03 | Encrypted identical files with a stale baseline and no digest become `conflict` rather than `same` | `src/sync.js` 244–256 | Bounded / conservative |
| C01 | Fast path can miss a local create that produced no vault event | `src/scan.js` `unchanged` 58–67 | Violated |
| C02 | Fast path can miss a local delete that produced no vault event | `src/scan.js` `unchanged` 58–67 | Violated |
| C03 | Fast path can miss a same-size, same-mtime content edit that produced no vault event | `src/scan.js` `unchanged` 58–67 | Violated |
| C04 | Plugin install is not crash-atomic; a mixed same-version package is later skipped | `src/plugins.js` `install` 277–286, `planPlugins` 223–227 | Violated |
| C05 | `commitNote` PUTs the cloud object before writing the local file | `src/merge.js` 125–128 | Violated |
| C06 | Encrypted identical content is not always classified `same` | `src/sync.js` 244–256 | Violated |
| C07 | After an unproven remote delete, a later local edit is not re-uploaded | `src/sync.js` 227–230 | Violated as a liveness claim |

C06 and C07 are the violated forms of B03 and B02. They are listed separately because a naive “same bytes ⇒ same” or “edit after remote delete reappears in the bucket” invariant is false, while the conservative safety invariant still holds.

## Proofs for invariants that hold

### Sync planner and executor

**I01.** After `remote.list`, `planSync` copies every `PLUGIN_PREFIX` entry into `settings.pluginEntries` and deletes it from `cloud` (`src/sync.js` 121–126). Later path unions use `cloud.keys()`, so plugin packages never become note rows. `verify.mjs` `I-plugin-prefix-not-planned-as-notes` lists a plugin object beside a note and observes only the note.

**I02–I04.** `pathIssue` rejects empty / `.` / `..` / trailing-space / reserved Windows names / control characters, and marks config, `云笺冲突副本`, and dot segments excluded. `collisionIndex` folds NFC+lowercase and marks file/folder or case collisions. The planner skips those rows before hashing (`src/sync.js` 173–176). `compileExclusions` stores folded folder prefixes and extensions. Checks: `I-path-and-exclusion-safety`, `I-case-collision-skips`.

**I05–I06.** `matchesListing` returns true for size 0, otherwise compares local MD5 to a quoted 32-hex ETag, case-insensitively. The planner uses that only in plaintext mode after digest, CRC, and baseline branches fail to decide (`src/sync.js` 243). Check: `I-plaintext-md5-same-and-empty`.

**I07–I09.** If both sides differ from the baseline and content hashes differ, the planner emits `conflict` (`src/sync.js` 254–256). Default `selectedAction` keeps `conflict`, and `applyPlan` counts it without writing (`src/sync.js` 429). A one-sided local change with `cloudUnchanged` becomes `up`; a one-sided cloud change with `base.hash === row.hash` becomes `down`. Checks: `I-conflict-does-not-overwrite`, `I-one-sided-edit-propagates`, `I-two-device-quiescent-convergence`.

**I10.** Before `remote.put`, `applyPlan` reads the local file and requires `sha256(data) === hash` (`src/sync.js` 501–503). Check: `I-upload-rechecks-local-hash`.

**I11.** `S3.put` sends `if-match` when replacing and `if-none-match: *` when creating (`src/s3.js` 272). `verifyWrites` refuses to upload unless a second create and a mismatched `if-match` both return 412 (`src/s3.js` 286–292). The in-memory service used by the checks implements the same ETag condition (`I-conditional-put-rejects-stale-etag`). OSS replaces this with version checks in `putOssVersion` (`src/s3.js` 502–528).

**I12–I13.** `applyPlan` wraps the executor in `try/finally { await flush(); }` (`src/sync.js` 529). `SyncProgress.wait` flushes before sleeping on pause (`src/progress.js` 30–33). Existing tests already pause between files; this report does not alter them.

**I14–I16.** `isDeleteBatch` counts `isRemoval(row.action)` on the original plan (`src/decisions.js` 21–24). Automatic delete is pending unless mode is `scheduled` and the baseline has no `pendingDelete`, null ETag, or null `renamedTo` (`src/decisions.js` 32–37). `holdDelete` forces `pendingDelete` on automatic runs (`src/decisions.js` 27). Checks: `I-delete-batch-uses-original-actions`, `I-auto-delete-requires-scheduled-and-clear-baseline`.

**I17–I18.** If the cloud object disappeared, the planner first emits `missing` (`src/sync.js` 227–230). Only after move grouping, and only when `remote.oss && remote.ossVersions && local.trash`, does it consult version history (`src/sync.js` 293–308). Encrypted markers set `manualTrash` (`src/sync.js` 330–334), and automatic execution then yields `pendingTrash` (`src/decisions.js` 29). Checks: `I-listing-absence-is-not-delete-without-oss`, `I-encrypted-trash-is-manual`.

**I19.** `carryBaselines` copies the old hash, sets `etag` only when `entry.digest === old.hash`, and marks `pendingDelete` when a cloud entry exists (`src/sync.js` 62–70). Check: `I-carryBaselines-drops-foreign-etag`.

**I41.** If a checkpoint is lost after both sides already contain the same plaintext bytes, `matchesListing` still returns `same`. Check: `I-stale-baseline-identical-md5-is-same`.

### Moves and renames

**I20.** `groupLocalMoves` indexes sources and targets and accepts a pair only when `matches.size === 1`, the destination is a cloud-only `down`/`skip` row, sizes match, and CRCs agree when present (`src/moves.js` 74–93). `applyLocalMove` then requires the destination missing, the source hash unchanged, the source cloud path still missing, and the destination version unchanged (`src/moves.js` 97–108). Check: `I-local-move-requires-unique-match`.

**I21.** `protectRenames` records a target from the live rename map, a persisted `renamedTo`, or a unique unresolved digest/size. Ambiguous or not-yet-synced targets set `holdDelete` and `choice = 'skip'` (`src/moves.js` 136–143). `groupCloudMoves` refuses to pair when `renamedTo === null` or more than one candidate remains (`src/moves.js` 167–177).

### Markdown merge

**I22–I23.** `edits` trims a common prefix/suffix and emits a line script from an LCS table bounded at 3,000,000 cells (`src/merge.js` 11–38). `mergeNotes` concatenates non-overlapping scripts and, on overlap, keeps a side only after rendering both sides (`src/merge.js` 48–75). Insertions at the same boundary are grouped (`src/merge.js` 52–54). Mechanized evidence:

- exhaustive 15³ texts over `{ '', x/y lines of length 1..3 }` for identity and one-sided reconstruction;
- 200 random reconstructions with `cloud === base`;
- explicit independent edits, competing inserts, and choice switching.

**I24.** `noteText` uses a fatal UTF-8 decoder and rejects `\0` (`src/merge.js` 3–6). Check: `I-merge-rejects-binary`.

**I25–I26.** `commitNote` re-reads the local file, compares SHA-256 to the caller hash, archives the draft, then PUTs (`src/merge.js` 121–127). `prepareMerge` walks OSS versions until it finds `base.etag`, then requires `sha256(original) === base.hash` and a fresh local hash (`src/merge.js` 97–108). Check: `I-commitNote-refuses-stale-local`. Ancestor mismatch is already covered by `tests/merge.test.js`; that test was not modified.

### Checksums, cache, scan, scheduler

**I27.** `Crc64` implements reflected CRC-64/XZ. The check value for `123456789` is `0x995dc9bbdf1939fa`. Chunked updates match a single update. `parseCrc64` rejects non-decimal and overflow values. Check: `I-crc64-check-value-and-parse`.

**I28.** `DigestCache.get` returns a cached record only when stamp, size, 64-hex SHA-256, and 32-hex MD5 match, and CRC is present when requested (`src/digests.js` 27–31). Otherwise it rereads and, if a stamp exists, rechecks the stamp after the read (`src/digests.js` 34–38). Check: `I-digest-cache-stamp`.

**I29–I30, B01.** `unchanged` returns a skip/exclude snapshot only when the session is complete, the cloud listing size matches `known + ignoredCloud`, and every remaining cloud path still matches `match` (`src/scan.js` 58–67). `match` compares live `file.ref.stat` against the snapshot (`src/scan.js` 50–51), so an Obsidian metadata change breaks the fast path even without `scan.changed`. `begin` resets after 10 minutes or a settings/scope change (`src/scan.js` 31–40). Checks: `I-scan-live-mtime-and-refresh`, `I-scan-ten-minute-refresh`. The unbounded form of this invariant is false; see C01–C03.

**I31.** `dispatch` returns immediately when `running` or `busy` and sets `pending` (`src/scheduler.js` 38). The `finally` block starts at most one follow-up (`src/scheduler.js` 50–52). `stop` sets `stopped` and clears timers (`src/scheduler.js` 65–68). Check: `I-scheduler-single-flight-and-stop`.

### Encryption, migration, plugins, IndexedDB

**I32.** `put` prefixes an 8-byte mtime, seals with a 12-byte IV and 16-byte tag, so ordinary overhead is 36 bytes. Plugin packages larger than 8192 bytes split the tail and add 28 more (`src/encryption.js` 18–22, 98–101). `logical` inverts that mapping and rejects truncated ciphertext (`src/encryption.js` 103–112). Check: `I-e2ee-size-and-roundtrip` observed overhead 36 / 36 / 64 and exact plaintext recovery, including an empty file.

**I33.** `unlock` maps any decrypt failure to a password/header error (`src/encryption.js` 52–54). `openRemote` requires a stored 43-character secret and `header.id === id` (`src/encryption.js` 91–94). Check: wrong password rejected in `I-e2ee-size-and-roundtrip`.

**I34.** `decodeListing` attaches `digest` only when the manifest row matches both ETag and logical size (`src/encryption.js` 211–214). Check: `I-e2ee-manifest-binds-etag-size` publishes a digest, then mutates the in-memory manifest ETag and observes the next listing omit `digest`.

**I35.** `readHeader` throws if `SWITCH_KEY` is present unless migrating (`src/encryption.js` 27). `decodeListing` also rejects switch/plain markers outside migration (`src/encryption.js` 196).

**I36–I37.** `commit` saves the journal receipt before `from.remove` (`src/migration.js` 277–288). If the process dies after `to.put` and before the journal write, the source object is still listed. Resume sees an existing destination of equal size, `verifyPair` compares plaintext hashes, and `commit` retries cleanup (`src/migration.js` 312–326). Check: `I-migration-resume-after-unjournaled-dest` crashes on the verify progress step, observes the plaintext source still present and an empty journal, then resumes to count 1 and a deleted source.

**I38.** `openIndex` stores baselines under the caller scope and digests under the vault-wide `local-digests-v1` group (`src/state.js` 1, 75–76). Check: `I-indexeddb-scope-isolation`.

**I39–I40.** `compareVersions` orders numeric releases and SemVer prereleases and ignores build metadata (`src/plugins.js` 32–53). Equal versions with different package hashes leave `choice = 'skip'` (`src/plugins.js` 223–227). `install` stages files, then replaces them one by one; a thrown error reverses the undo stack (`src/plugins.js` 277–290). Check: `I-plugin-version-order-and-same-version-skip`. Crash without a throw is C04.

## Counterexamples

Each item is reproduced by `node invariants/counterexamples.mjs`.

### C01–C03. Incremental scan trusts the absence of vault events

`ScanSession.unchanged` never enumerates local files (`src/scan.js` 58–67). `planSync` returns that snapshot immediately (`src/sync.js` 131–135). The session comment states the intended bound: a missed event must not suppress checks indefinitely (`src/scan.js` 1–2), and `begin` refreshes after 10 minutes.

Reproduce C01:

1. Plan a vault whose only file is `a.md`, identical on both sides, with a `ScanSession`.
2. Insert local `new.md` without calling `scan.changed`.
3. Plan again. The returned rows omit `new.md`.

C02 deletes `a.md` locally without an event; the next plan returns `[]` instead of `deleteRemote`. C03 rewrites `a.md` to different bytes while leaving `stat.mtime` and `stat.size` unchanged; the next plan again returns `[]`.

These are violations of “every plan sees the current local tree”. The weaker 10-minute bound still holds (`I-scan-ten-minute-refresh`). A live `TFile.mtime` change is detected without an event (`I-scan-live-mtime-and-refresh`).

### C04. Plugin install is crash-atomic only for thrown errors

`install` replaces `main.js`, `styles.css`, then `manifest.json` (`src/plugins.js` 3, 277–286). The `catch` path undoes completed renames, so a thrown error restores the previous package (`I40`). A hard crash between those renames does not run `catch`.

Reproduce:

1. Local package: `main-A` / `style-A` / version `1.0.0`.
2. Cloud package: `main-B` / `style-B` / version `1.0.0`.
3. Leave the mixed directory `main-B` / `style-A` / version `1.0.0`, which is the state after `main.js` was replaced and the process died.
4. `planPlugins` reports `choice: 'skip'` and `同版本内容不同`.

Automatic repair does not run. The mixed package stays installed until a manual choice. If the versions differed, the higher-version rule would usually retry the download; the same-version rule does not.

### C05. Merge/restore is not atomic across cloud and local writes

`commitNote` archives, PUTs the merged bytes, then writes the local file only if the hash changed (`src/merge.js` 124–128). If the PUT succeeds and the local write throws, the cloud object already contains the merge while the vault still has the draft, and the baseline is not updated because `applyPlan` records only after `commitNote` returns (`src/sync.js` 448–451).

Reproduce: `commitNote` with `local.write` throwing `disk full`. The cloud body is `merged`; the local body is `local-draft`. The next `planSync` classifies the path as `down`, so a later successful sync can repair the vault. The invariant “both endpoints change together or not at all” is still false at the moment of failure.

### C06. Encrypted identical files are not always recognized as `same`

Plaintext listing can repair a stale baseline via MD5 (`I41`). Encrypted mode has no MD5 ETag. If the local hash no longer equals the baseline, the cloud ETag changed, and the listing has no digest, the planner falls through to `conflict` when a baseline exists (`src/sync.js` 254–256).

Reproduce: local and cloud both contain `v2`; baseline still says `v1` / old ciphertext ETag; `remote.encrypted = true`; no `entry.digest`. The plan action is `conflict`. Default execution keeps both copies, so this is conservative, but “same bytes ⇒ same” does not hold.

### C07. After an unproven remote delete, later local edits stay local

Without OSS version history, a remote delete becomes `missing` and the local file is kept (`I17`). If the user then edits that file, the planner still sees a local file, no cloud object, and a baseline, so the action remains `missing` (`src/sync.js` 227–228). Default execution does not upload.

Reproduce: sync `n.md` to two devices, delete it on A, sync A, sync B, edit B’s leftover copy. B’s plan is `missing`, the bucket stays empty, and B keeps `edited-after-remote-delete`. Manual preview can choose `恢复到云端` (`src/preview.js` 264). Automatic sync will not.

## What this report does not claim

- It does not re-prove every existing unit test. Those tests remain the regression suite.
- It does not model a real S3/OSS service, Obsidian process kill, or mobile adapter. Counterexamples use the same in-memory seams the project tests already use.
- It does not treat documented conservative behavior as data loss. C06 and C07 preserve both copies; they violate stronger convergence claims.
- UI layout, notices, and history rendering were inspected only where they encode sync decisions (`src/decisions.js`, `src/preview.js`).

## Reproduction

```bash
npm test
npm run build
node invariants/verify.mjs
node invariants/counterexamples.mjs
```

`npm test` must stay green. `verify.mjs` fails if a held invariant regresses. `counterexamples.mjs` fails if a documented violation no longer reproduces, which would mean this report is stale.
