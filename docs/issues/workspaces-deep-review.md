# Workspaces Section — Deep Review & Improvement Roadmap

**Date:** 2026-12-01
**Scope:** The full "workspaces" feature — backend (`backend/app/workspaces.py`, `core/dag.py`, `core/scheduler.py`, `core/canvas.py`, `core/cache.py`, `pipeline.py`, routes in `main.py`) and frontend (`WorkspacesPage`, `WorkspaceDetailPage`, `UnifiedMediaRunsHub`, `WorkspaceSwitcherDropdown`, `RunDetailsModal`, `BottomArtifactsDock`, `WorkspaceMediaExplorer`, canvas hooks, `api.ts`).
**Method:** Full read of the workspace code paths, static analysis, and local verification against a live `TestClient`. Test evidence: backend `260 passed / 1 skipped` (18 errors + 1 failure are all environmental — `ffmpeg` missing in sandbox, and `test_29`'s cwd assumption); frontend `353 passed / 0 failed`.

---

## Part 1 — Issues Found

### 🔴 P0 — Security / correctness (fix first)

**1. Path traversal in run deletion destroys workspaces (verified, destructive).**
`DELETE /api/workspaces/{workspace_id}/runs/{run_id}` → `delete_run()` does `shutil.rmtree(workspace_root / "runs" / run_id)` with the **raw `run_id` from the URL**. A request with `run_id = ".."` resolves to `workspaces/<ws>/runs/..` = the workspace root and `rmtree` deletes the **entire workspace**. Reproduced locally: the request returned `200 {"deleted": true}` and the workspace directory was gone.
Same unsanitized-input class affects:
- `delete_workspace(workspace_id)` — `shutil.rmtree(workspace_root(id))`;
- `get_run_manifest`, `get_run_logs`, `list_artifacts`, `branch_from_run`, `trim_artifact_route` — accept unvalidated ids (the artifact-path routes are *guarded* by a containment check in `artifact_path()`, but the others are not).

The local-only HTTP middleware reduces exposure, but the app intentionally runs a code-executing shell — every route should defend itself. **Fix:** validate `workspace_id`/`run_id` against a strict pattern (e.g. `^[A-Za-z0-9][A-Za-z0-9._-]*$`, no `..`, no separators) at the API boundary or inside `paths.py` helpers; add regression tests for traversal variants.

**2. `list_workspaces()` is not resilient to corrupt or malformed `meta.json` (verified).**
A single malformed `meta.json` (bad JSON, or valid JSON that is a list, or an orphan directory) makes `list_workspaces()` raise `JSONDecodeError` → the whole Workspaces page returns 500. `list_templates()` already wraps its parse in `try/except`; `list_workspaces()` does not. Orphan directories are listed with defaults but never repaired. **Fix:** per-workspace try/except (skip + log + report a "needs repair" entry), and offer a repair/normalize on read.

**3. `mux_subtitles_to_video()` uses the wrong dependency environment (verified).**
It shells out to **ffmpeg** but builds the subprocess env with `env_for("subtitle.translate.srt")` — a tool whose dep map is `[]` (LLM-only). The correct env is `env_for("trimmer")` / `env_for("audio_processor")` (`conda.media`), exactly as `trim_artifact()` does. On systems where ffmpeg is only available through the managed dependency prefix, subtitle muxing fails with `FileNotFoundError` even though the dependency is installed. **Fix:** change the env key; add a test that asserts the mux path resolves ffmpeg from the managed env.

**4. `save_run_meta()` writes `meta.json` non-atomically.**
`meta_path.write_text(...)` directly — a crash/kill mid-write corrupts the workspace summary, which then triggers issue #2 and can orphan runs from the index. `core/canvas.py` already uses the atomic temp-file + `replace()` pattern; `workspaces.py` should use the same for every `meta.json` write (`save_run_meta`, `save_template`, `delete_*`).

### 🟠 P1 — Dead code / unfinished features

**5. `WorkspaceMediaExplorer.tsx` is dead code (455 lines).** It is never imported — `UnifiedMediaRunsHub` and `BottomArtifactsDock` replaced it. The workspaces section has **three overlapping media browsers**; consolidate into one shared component and delete the orphan.

**6. `gc_runs()` is never wired.** Defined, unit-tested (dry-run), referenced by `ADR-0006` intent — but there is no API route and no UI. Run garbage collection is unreachable for users.

**7. `starred` runs are unimplemented.** `gc_runs(keep_starred=True)` reads `r.get("starred")`, but **nothing ever writes it**. The "keep important runs" feature is half-built; wire a star action on runs and surface it in the timeline/dock.

**8. `DELETE /api/workspaces/{id}/media/{filename}` + `api.deleteWorkspaceMedia()` are unused.** Route and client method exist; no frontend caller. Either wire them into the media hub or remove the dead API surface.

**9. `runs` prop on `UnifiedMediaRunsHub` is unused.** Declared in the props type, never destructured — dead plumbing from the pre-unification refactor.

**10. `seen_names` dedup in `list_workspace_media()` is dead logic.** The comment claims dedup "by resolved path AND by filename (keep newest)", but `seen_names` is only ever written, never read for filtering — duplicate filenames across runs both appear. Either implement the intended dedup or drop the dead code.

**11. Templates drop parameters.** `save_template()` stores only `{name, chain}`; the canvas params configured in `NodeInspectorPanel`/`STARTER_WORKFLOWS.defaultParams` are lost. Templates should snapshot per-node params. Also `save_template` allows duplicate names (no uniqueness check) and `delete_template` deletes by name only.

**12. Two (three) sources of truth for starter workflows.** Backend `DEFAULT_STARTER_TEMPLATES` (workspaces.py), frontend `STARTER_WORKFLOWS` (starterWorkflows.ts), and the default canvas in `core/canvas.py` are three hardcoded copies that have already drifted (different names/chains; backend carries `preset_id`, frontend carries `defaultParams`). Single-source them through the API (backend-owned manifest served to the frontend).

### 🟡 P2 — UX & workflow gaps

**13. Workspace management is create/delete only.** No rename, no duplicate/clone, no description/icon/color, no archive, no import (export exists, import does not).

**14. The Workspaces list page lacks discovery affordances.** No search, no sorting (name / last activity / size), no last-activity date, no per-workspace stats (runs, files, total size). The grid/table toggle exists but the table has the same minimal columns.

**15. Inconsistent delete UX.** `WorkspacesPage` and `WorkspaceDetailPage` use custom confirm modals; `BottomArtifactsDock` and `WorkspaceMediaExplorer` use native `confirm()` — which is also problematic inside sandboxed/iframe contexts. Unify on the custom modal primitive.

**16. Trim failures are silently swallowed.** `trim_artifact()` catches per-region exceptions and returns the partial list with no error, and the route returns 200 either way — a failed region produces no signal to the user.

**17. Export ZIP temp files leak.** `export_workspace_zip()` / `export_pipeline_run_zip()` use `tempfile.mkstemp` but never clean up (no tempfile GC, no `BackgroundTask` delete). Temp files accumulate in `/tmp`.

**18. Absolute path disclosure.** `GET /api/workspaces/{id}` returns the absolute filesystem path. Unnecessary disclosure even behind the local boundary.

**19. `visibility` is write-only in the UI.** Runs can be marked `scratch`/`failed` via the API but the UI never sets or displays it; scratch-run filtering and GC depend on a field users can't control or see.

**20. Run details surface is thin.** `duration_seconds` and `cached` are recorded in manifests but not shown in the timeline/dock; no per-run "replay", no re-run-failed-steps-only, no run notes.

**21. Spec item unchecked: template-based workspace recreation.** `.scratch/multi-tool-platform/issues/03` still has "A user saves an arranged pipeline as a Template and re-creates a Workspace from it" unchecked; templates are per-workspace and can't be shared or used to seed a new workspace.

### 🟠 P2 — Performance (scale-oriented)

**22. O(n×m) scans with no caching/index.**
- `list_workspaces()` calls `list_pipeline_runs()` per workspace → full scan of every run dir and per-file stats for the whole `workspaces/` tree on every page load.
- `list_workspace_media()` `rglob`s every run and stats every file; it is called by **two** live components on every refresh.
- `cache_key()` hashes entire input files (1 MB chunks) on every cached node execution — acceptable once, wasteful repeatedly.
For a local single user this is fine at dozens of runs; it degrades with hundreds of runs and large artifacts. **Fix direction:** manifest-level summaries (run count, total size, last activity) computed from `manifest.json` only (no per-file stats) for the list view; media listing served with an ETag / conditional refresh; consider a lightweight per-workspace index file updated at write time.

### 🟡 P3 — Test coverage gaps

**23.** No frontend tests for `WorkspacesPage`, `WorkspaceDetailPage`, `UnifiedMediaRunsHub`, `WorkspaceSwitcherDropdown` (the 353 passing tests cover sites/tools, not the workspaces section).
**24.** No backend tests for: run/workspace id traversal (would have caught issue #1), corrupt-meta resilience, mux env selection, atomic meta writes, `gc_runs` via HTTP, template param snapshots.
**25.** `test_29_make_tool.py` assumes cwd = repo root — fragile invocation; pin it with an absolute path.

---

## Part 2 — Improvement Roadmap (planned features)

### Tier 1 — Stabilize (do immediately, small diffs)
1. **ID sanitization** at the API boundary + regression tests for traversal (`..`, `%2F`, absolute paths) across all workspace routes.
2. **Atomic `meta.json` writes** + per-workspace parse isolation in `list_workspaces` + orphan-dir repair endpoint.
3. **Fix mux env** (`env_for("trimmer")`) + test.
4. **Delete dead code:** `WorkspaceMediaExplorer.tsx`, unused `runs` prop, `seen_names` dedup, `deleteWorkspaceMedia` (or wire it), unused imports.
5. **Unify delete confirmations** on the shared modal primitive (remove all native `confirm()`).
6. **Single-source starter workflows**: backend-owned manifest (name, chain, default params, preset) served via `GET /api/workspaces/{id}/templates?starters=true`; frontend consumes it; delete the duplicated frontend list and the hardcoded canvas default (serve it too).

### Tier 2 — Workspace management & discovery (high value, user-visible)
7. **Workspace CRUD v2:** rename, description, icon/color, duplicate/clone (deep-copy canvas + templates, empty runs), archive (hide from list, keep on disk), delete-with-size-report in the confirm dialog.
8. **Workspaces list upgrade:** search box, sort (name / last activity / run count / size), last-activity timestamp, per-workspace stats chips (runs, files, size), "open" deep links.
9. **Run lifecycle UI:** star/keep runs (wire the existing `starred` field), delete with size feedback, "re-run failed steps only", per-run duration + cached badge in timeline and dock, run notes (a `note` field in the manifest).
10. **Garbage-collection panel:** expose `gc_runs` via API; add a "Storage" section to the workspace with dry-run preview, age threshold, keep-starred toggle, scratch/failed filtering, and one-click apply.
11. **Templates v2:** snapshot params per node on save; global templates shared across all workspaces (with per-workspace overrides); "Save current canvas as template" prefills name/params; duplicate-name guard; template import/export (JSON).

### Tier 3 — Capability expansion ("many more things")
12. **Run lineage & history graph** (ADR-0010 groundwork exists): visualize a pipeline run as a small DAG with per-node status/duration/artifacts; run-to-run comparison; "branch point" indicators.
13. **Run replay & re-run:** re-run a finished run with modified params into a new run id; continue a failed pipeline from the failed step (the `branchRun` plumbing already supports single-step resume — extend to multi-step with a proper backend spec).
14. **Workspace-scoped input inbox:** drag-and-drop upload directly into a workspace (today uploads go to a global `uploads/` dir); an artifact picker bound to the workspace store for all tools' `artifact_picker` widgets.
15. **Global artifact search:** cross-workspace + downloads + uploads search with filters (type, size, date, workspace); "move to workspace" action.
16. **Per-workspace tool defaults:** remember last-used params per tool per workspace (canvas persistence already stores params — surface defaults on the palette).
17. **Persistence & versioning extras:** soft-delete/trash for runs with restore; pin important runs; per-run tags.
18. **Portability:** export workspace as a portable bundle (canvas + templates + settings + artifacts manifest, artifacts optional) and import it into a fresh install; per-pipeline-run ZIP already exists — add "export everything".
19. **Notifications:** in-app toast + optional system/webhook notification on pipeline completion/failure; a "recent activity" feed per workspace (the activity sidebar exists — make workspace-scoped).
20. **Scheduled & triggered pipelines:** simple scheduler (run now / hourly / daily) and folder-watch triggers for workspaces — an optional enhancement, keeping the local-first no-database constraint.
21. **Metrics:** per-workspace dashboard — runs per day, success rate, average duration per tool, storage usage, top tools.
22. **Deep linking & command palette:** run-scoped routes (`/workspaces/{id}/runs/{runId}`), keyboard shortcuts for workspace switching, palette for common actions.
23. **Performance hardening:** manifest-level index for list views, ETag/conditional media refresh, virtualized file lists, lazy size computation.

### Tier 4 — Polish
24. **Onboarding:** first-workspace tour, empty-state guidance (each empty state already exists — extend to templates/lineage).
25. **Accessibility:** apply the repo's 12px text floor and focus/contrast standards to the workspaces pages (many of the same gaps tracked in `UI_UX_ARCHITECTURE_ISSUES.md`).
26. **CLI parity:** the generated CLI (`cli.py`) has no workspace commands — add `workspace list/create/run/export` to match the API.
27. **Docs:** update `CONTEXT.md` / `PRODUCT.md` with new concepts (templates with params, run lineage, storage/GC, workspace portability).
28. **Tests:** frontend suites for `WorkspacesPage`, `WorkspaceDetailPage`, `UnifiedMediaRunsHub`, `WorkspaceSwitcherDropdown`; backend suites for traversal, corruption resilience, mux env, GC, template snapshots; an end-to-end workspace smoke test.

---

## Recommended sequencing

1. **Now (this session):** Tier 1 items 1–6 — security fix + dead-code cleanup + starter-template single-sourcing. These are small, high-confidence diffs that unlock everything else.
2. **Next:** Tier 2 items 7–11 (management, discovery, run lifecycle, GC, templates v2) — the biggest user-visible value per effort.
3. **Then:** Tier 3 capability work, starting with lineage (12) and replay (13), which reuse the existing branch/DAG plumbing.
4. **Continuous:** Tier 4 polish and the test-coverage plan.
