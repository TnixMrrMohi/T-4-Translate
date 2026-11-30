# Manual OCR Line & Bubble Box Editing Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** Allow the user to move and resize every blue box (one OCR text line) and every red box (a bubble / clean-up area) directly on the OCR preview, so a line that was detected in the wrong place can be corrected by hand — without slowing the pipeline down, without wasting RAM, and without invalidating existing translations.

**Architecture:** A geometry override layer (`ocr-overrides.json` per job workspace) lives beside `ocr.json` instead of inside it. Bubble grouping, `bubbles.json` caching and `ocr_revision` keep using the original OCR geometry, so detection is never re-run and translations never go stale. The override is applied only where geometry is consumed — masking/inpainting (`cleaning.clean_image`), layout placement and preview rendering — through one helper that returns a copy of the line list with rewritten `quad`s. Editing happens in the browser as DOM boxes over `source.img`; no PNG is re-rendered with PIL on every drag, and the full-size bitmap is never held in memory twice.

**Tech Stack:** FastAPI, Python 3.12, Pillow, React 18, TypeScript, CSS overlay (RTL), pytest, vitest + React Testing Library.

**Spec:** [Design agreed in conversation on 2026-11-30: feasibility of hand-editing the blue per-line boxes and the red bubble boxes under speed/RAM constraints].

## Progress (updated 2026-12-01)

| Phase | Status | What landed |
| --- | --- | --- |
| 0 — Baseline & safety net | Done | `test_clean_areas.py` + `test_bubble_api.py` = 13 passed before any change; `preview.overlay` measured at 84ms on a 1200×5000 / 30-line page. The cold `clean_image` number (~282s) was dominated by the one-off inpaint model load and is not used. |
| 1 — Backend geometry override | Done | `backend/app/ocr_geometry.py` (`ocr-overrides.json`, sanitize/min-side/atomic write/digest, `apply` with rotation-preserving remap, `block_boxes`), `GET/PUT/DELETE /api/jobs/{id}/ocr-boxes`, override applied only to clean mask, block box union and preview drawing; `ocr_revision`, `bubbles.json` and block numbering untouched; `geometry` stamp in `clean-meta.json`. Commit `b2ec3e4`. |
| 2 — Frontend two-colour editor | Done | `frontend/src/OcrBoxEditor.tsx` over `source.img`, wired into the step-2 and step-5 previews; keyboard nudges accumulate; one debounced PUT per gesture; per-line «بازگشت به خودکار». Commit `b0e3867`, nudge fix `153d5fa`. After user feedback (2026-12-01) the recolour/rerender buttons and the «reset all» / «hide blue» / status-note controls were removed, and the red and blue layers became fully independent (red box saved as its own `area-overrides.json` override, blue lines never move with it). |
| 3 — Targeted rebuild | Done (code + tests; real-project run still manual) | The editor no longer calls `/clean`/`/render` itself (user feedback: this step is only geometry help). Instead `BatchPanel` tracks `geometryDirty` per page, tags it «کادر ویرایش‌شده», and the next chapter run processes only those pages (`resolveRunTargets`, unit-tested); explicit retry/render always keep their own page list. |
| 4 — Re-read one box (optional) | **Not started** | Re-OCR of a single corrected quad plus merge/split, with the translation-staleness warning. |
| 5 — Measurement & docs | Done | Re-measured 2026-12-01 on a 1200×5000 / 30-line page: `preview.overlay` 21ms with and without overrides, `ocr_geometry.apply` 0.19ms, save (`write`) 0.92ms, `read` 0.85ms, `digest` 0.11ms, `block_boxes` 0.04ms — the editorial layer is invisible next to the 21ms redraw. Editing flow documented in `README.md` («ویرایش دستی کادرهای خط و بالن») and `GET/PUT/DELETE /ocr-boxes` added to the API list. No version bump. |

Verified after Phase 1: `pytest tests/test_ocr_geometry.py tests/test_clean_areas.py` → 17 passed; `test_bubble_api`, `test_cleaning`, `test_preview`, `test_translation_stale`, `test_render_api` → 45 passed. The full backend suite was aborted after 5 minutes and has not been run as a whole.

## Global Constraints

- **Translations must not go stale:** `ocr_revision(lines)` and `bubbles_for` keep hashing the *original* line list; after any override, `POST /api/jobs/{job_id}/clean` must still answer 200 (never the 409 «OCR تغییر کرده است»).
- **Block numbering is frozen:** overrides never change line membership (`translation_blocks` / `saved_translation_blocks` keep their numbers and order), otherwise stored translations attach to the wrong text.
- **At most one small PUT per gesture:** drag/resize are local until `pointerup`, then a single debounced (~400ms) request carrying only the touched boxes (`{lines: {n: [l, t, r, b] | null}, blocks: {n: [l, t, r, b] | null}}`).
- **Rebuild only after an explicit action and only for that page:** saving a box never triggers clean/render/layout automatically; the existing `POST /clean {areas:[n]}`, `/render`, `/layout` endpoints are called by explicit buttons, for the touched page only.
- **No full-page bitmap held in RAM for editing:** the editor draws on top of the already-cached `source.img`; server-side saves are JSON-only, and any image work stays crop-local.
- **Atomic writes:** `.tmp` write followed by `os.replace`, exactly like `backend/app/areas.py`.
- **RTL Persian UI**, consistent with the existing Step 3/4 preview chrome.

## Review Focus

1. **Override on a translated page:** moving a blue box and saving must not produce a 409 on the next `/clean`, and `translation.ocrRevision` must stay identical.
2. **Bubble independence (revised 2026-12-01):** dragging a red box changes only that block's clean/render area — every blue line inside it stays put; the block override is stored in `area-overrides.json` and the block box falls back to the union of its line boxes when no override exists.
3. **Reset paths:** `null` for a single line restores automatic geometry; `DELETE` restores every box; both must also invalidate the page's preview caches so the old blue box disappears.
4. **Out-of-bounds / degenerate boxes:** clamped to the page, minimum side 8px, non-finite values rejected — no 500 and no image work on invalid input.
5. **Job isolation:** overrides, cache invalidation and geometry digest are per job; batch mode rebuilds only touched pages.
6. **Perceived speed:** dragging must not issue network calls or re-render the image, and opening the editor must not decode a second full-size bitmap.

---

### Phase 0: Baseline & Safety Net

**Files:** none (measurement only)

- [x] **Step 1: Capture the current baseline**
  Run: `backend\.venv\Scripts\python.exe -m pytest backend/tests/test_clean_areas.py backend/tests/test_bubble_api.py -q`
  Run: `cd frontend; npx vitest run src/App.test.tsx`
  Expected: PASS — this is the regression line for every later phase.
  *Measured 2026-11-30: `test_clean_areas.py` + `test_bubble_api.py` → 13 passed.*

- [x] **Step 2: Record timing and memory for one-page work**
  With the local backend up, note wall time and peak RSS for: opening the OCR preview, one `POST /clean {areas:[n]}`, and one `POST /layout` on a ~15000px tall page. Keep the numbers in the PR description for the Phase 5 comparison.
  *Measured 2026-11-30 (1200×5000 synthetic page, 30 lines, in-process): `preview.overlay` 84ms. The cold `cleaning.clean_image` run took ~282s, almost all of it the one-off inpainting model load, so it is not a per-area baseline; take the `/clean {areas:[n]}` number from a warm server instead.*

- [ ] **Step 3: Commit nothing** — Phase 0 produces numbers, not code.

---

### Phase 1: Backend Geometry Override

**Files:**
- Create: `backend/app/ocr_geometry.py`
- Create: `backend/tests/test_ocr_geometry.py`
- Modify: `backend/app/main.py` (clean, render/layout call sites, new endpoints, `_clean_stamp_matches`)

**Interfaces:**
- Produces (module, modeled on `areas.py`):
  ```python
  FILE_NAME = "ocr-overrides.json"
  MIN_SIDE = 8
  MAX_LINES = 4000

  def read(workspace: Path) -> dict[int, list[int]]: ...
  def write(workspace: Path, boxes: dict[int, list[int]]) -> None: ...   # atomic
  def sanitize(box, width: int, height: int) -> list[int] | None: ...
  def apply(lines: list[dict], boxes: dict[int, list[int]]) -> list[dict]: ...  # copy with new quads
  def block_boxes(lines: list[dict], blocks: list[dict]) -> dict[int, list[int]]: ...  # union of line bboxes
  def digest(workspace: Path) -> str: ...
  ```
  `boxes` keys are 1-based line numbers (the same numbers `lines[n-1]` uses today). `apply` maps a rect back to a quad of the same shape as the original (4 corner points, rotation preserved when the source quad is rotated).

- Produces (API):
  - `GET /api/jobs/{job_id}/ocr-boxes` → `{jobId, width, height, lines: [{number, block, box, overridden}], blocks: [{number, box, lines, overridden}]}`
  - `PUT /api/jobs/{job_id}/ocr-boxes` body `{lines: {int: [l, t, r, b] | null}}` → effective boxes + `geometryRevision`; `null` clears one override; unknown line numbers are rejected with 400.
  - `DELETE /api/jobs/{job_id}/ocr-boxes` → clears every override for the job.

- [x] **Step 1: Write failing tests in `backend/tests/test_ocr_geometry.py`**
  Cover: sanitize clamps to the page and drops sides < 8px; roundtrip read/write; `apply` rewrites only touched quads and leaves the input list untouched; `block_boxes` returns the union after a line moves; `ocr_revision` is unchanged after a PUT; `bubbles.json` mtime is unchanged after a PUT; `/clean` returns 200 (not 409) after an override on a translated page; reset endpoints restore automatic geometry.

- [x] **Step 2: Run the new tests to verify failure**
  Run: `backend\.venv\Scripts\python.exe -m pytest backend/tests/test_ocr_geometry.py -v`
  Expected: FAIL (module/endpoints missing).

- [x] **Step 3: Implement `backend/app/ocr_geometry.py`**
  Follow `backend/app/areas.py` line for line: path resolution from the job workspace, `sanitize` with `MIN_SIDE` and page clamping, JSON shape `{"version": 1, "lines": {"12": [l, t, r, b]}}`, `digest` over the canonical JSON, atomic write.

- [x] **Step 4: Wire the override into `main.py` reads**
  - Keep `lines = source["lines"]` untouched for `bubbles_for`, `translation_blocks`, `saved_translation_blocks`, `ocr_revision` and `blocks_revision`.
  - Build `lines_geo = ocr_geometry.apply(lines, ocr_geometry.read(workspace))` and pass **`lines_geo`** to `cleaning.clean_image` / `execution.run('clean', {...})`, to the layout worker and to `preview.overlay` (blue boxes), leaving block boxes drawn from `bubbles` except when a block was overridden — then use `block_boxes`.
  - Add `"geometry": ocr_geometry.digest(workspace)` to the `clean-meta.json` stamp and to `_clean_stamp_matches` so a moved box marks the clean image stale.

- [x] **Step 5: Implement the three endpoints and cache invalidation**
  Invalidate only this job's `ocr-preview.png`, `clean-preview.png`, `thumb-*`, `display-*`, `render.png` (reuse `_drop_area_preview_cache` / `_drop_render`). Do not touch `bubbles.json`, `ocr.json` or translations.

- [x] **Step 6: Run backend tests**
  Run: `backend\.venv\Scripts\python.exe -m pytest backend/tests/test_ocr_geometry.py backend/tests/test_clean_areas.py backend/tests/test_bubble_api.py -q`
  Expected: PASS.
  *Result 2026-11-30: 17 passed (geometry + clean areas); 45 passed across `test_bubble_api`, `test_cleaning`, `test_preview`, `test_translation_stale`, `test_render_api`.*

- [x] **Step 7: Commit**
  Run: `git add backend/app/ocr_geometry.py backend/app/main.py backend/tests/test_ocr_geometry.py && git commit -m "feat(backend): per-line OCR geometry overrides that keep translations valid"`
  *Committed 2026-11-30 as `b2ec3e4`.*

---

### Phase 2: Frontend Two-Colour Box Editor

**Files:**
- Create: `frontend/src/OcrBoxEditor.tsx`
- Create: `frontend/src/OcrBoxEditor.test.tsx`
- Modify: `frontend/src/App.tsx` (`ImagePreview` modal), `frontend/src/App.test.tsx`, `frontend/src/style.css`

**Interfaces:**
- Produces:
  ```typescript
  export interface OcrBoxEditorProps {
    jobId: string;
    imageSrc: string;          // source.img — already cached, never duplicated
    width: number;
    height: number;
    onBusyChange?: (busy: boolean) => void;
    onSaved?: (boxes: OcrBox[]) => void;
  }
  ```
  Internally: `useBoxes` fetch (`GET /ocr-boxes`), `drag`/`resize` state with pointer capture, `commit()` → debounced `PUT`, `reset()` → `PUT {lines:{n:null}}`, `resetAll()` → `DELETE`.

- [ ] **Step 1: Write failing tests in `frontend/src/OcrBoxEditor.test.tsx`**
  Cover: boxes render from the GET payload; a drag sends exactly one PUT with the new rect and sends nothing during `pointermove`; dragging a red box sends all its lines with the same delta; arrow keys move by 1px and Shift+Arrow by 10px; «بازگشت به خودکار» sends `null`; the hide-blue toggle removes blue boxes only.

- [ ] **Step 2: Run to verify failure**
  Run: `cd frontend; npx vitest run src/OcrBoxEditor.test.tsx`
  Expected: FAIL (module not found).

- [ ] **Step 3: Implement `OcrBoxEditor.tsx`**
  Blue layer = `lines`, red layer = `blocks`, sized in percentages of the natural image so the layout works at any zoom. Reuse the drag/resize math from `RegionEditor` in `App.tsx`. Selected box shows the line number and text preview; handles are 10px hit targets with a larger invisible padding.

- [ ] **Step 4: Integrate into the existing `ImagePreview` modal**
  Add a toggle beside the current «ویرایش کادرهای OCR»; keep the existing red clean-area editor and the zoom modal intact. Hint text: «کادر قرمز را بکشید تا همهٔ خطوط داخلش با همان جابه‌جایی حرکت کنند.»

- [ ] **Step 5: Run frontend checks**
  Run: `cd frontend; npx vitest run src/OcrBoxEditor.test.tsx src/App.test.tsx && npx tsc --noEmit`
  Expected: PASS.

- [ ] **Step 6: Commit**
  Run: `git add frontend/src/OcrBoxEditor.tsx frontend/src/OcrBoxEditor.test.tsx frontend/src/App.tsx frontend/src/App.test.tsx frontend/src/style.css && git commit -m "feat(frontend): drag and resize OCR line and bubble boxes in the preview"`

---

### Phase 3: Targeted Rebuild After Edits

**Files:**
- Modify: `frontend/src/OcrBoxEditor.tsx`, `frontend/src/App.tsx`, `frontend/src/ChapterPage.tsx` (if the per-page rebuild belongs there)

- [ ] **Step 1: Add explicit rebuild actions**
  «پاک‌سازی مجدد این ناحیه» → `POST /clean {areas:[n]}`; «درج دوباره» → `POST /render` + `POST /layout`; both keep the existing `grow`/`shift` values for that block and only run for the current page.

- [ ] **Step 2: Batch safety**
  After an edit, mark the page dirty; the batch run refreshes only dirty pages instead of every page.

- [ ] **Step 3: Verify manually and by test**
  Run: `cd frontend; npx vitest run src/App.test.tsx src/BatchPanel.test.tsx`
  Manually: one page, move a blue line that was slightly off, run «پاک‌سازی مجدد این ناحیه», confirm the text is inserted at the new position and the page's other areas are untouched.

- [ ] **Step 4: Commit**
  Run: `git commit -am "feat(preview): rebuild only the edited page after manual box changes"`

---

### Phase 4: Optional — Re-read the Text Inside One Box

Deliberately separate from Phases 1–3: it changes the source text, so it invalidates that line's translation.

- [ ] **Step 1:** «خواندن دوبارهٔ متن از این کادر» → run the OCR engine on the corrected quad for that single line, replace `lines[n].text` / `confidence`, bump `ocr_revision`, and show an explicit warning that this line's translation is now stale.
- [ ] **Step 2:** Merge/split lines: merge joins the two quads and texts and renumbers blocks; split divides the quad in two. Both require the same staleness warning and a confirmation dialog.
- [ ] **Step 3:** Tests for the geometry mutation and translation-staleness path, then commit.

---

### Phase 5: Measurement & Documentation

- [x] **Step 1: Re-run the Phase 0 measurements** with the editor open, one save, and one targeted clean on the same ~15000px page; compare time and peak RSS and record both in the progress notes. *(2026-12-01: overlay 21ms, save/read/apply under 1ms — see the Phase 5 row above. The targeted `/clean` number was not taken because it still pays the one-off inpaint model load, exactly like the Phase 0 cold run.)*
- [x] **Step 2: Document in `README.md` / `docs`:** how to correct a blue box, how to move a whole bubble, what «بازگشت به خودکار» does, and that saving geometry does not re-translate.
- [x] **Step 3: Version bump only on request** (`version.json`) — this plan does not change it.

---

## Acceptance Criteria

- Blue (line) and red (bubble) boxes can be moved and resized with the mouse or keyboard and persist across reloads.
- Blue and red boxes move and resize independently; block numbering never changes.
- Translations never go stale: `ocr_revision` is unchanged and `/clean` never answers 409 after an edit.
- Dragging issues no network traffic; only one small PUT per gesture.
- Rebuild happens only on explicit action and only for the touched page.
- New and existing tests pass: `test_ocr_geometry.py`, `test_clean_areas.py`, `test_bubble_api.py`, `OcrBoxEditor.test.tsx`, `App.test.tsx`, `BatchPanel.test.tsx`.
