---
title: Default Wiki & Component Diff
whenToUse: Default structure for multi-page explanations, persistent system/entity architectures, and temporary proposals or component change-diffs (strictly separating evergreen L0 entity maps from temporary proposal/diff views + L1 drill-downs).
---

# Default Wiki & Component Diff Template

## 1. Role & Non-Conflict Boundary

- This template governs **multi-page structure and editorial separation**: persistent entity views vs temporary proposal/TODO views, parent vs child boundaries, anti-repetition density, and bidirectional entity links.
- Upstream `SKILL.md` and `references/*` govern **single-page visual craft**: register styling (Blueprint / Instrument / Paper), `<ve-flow>` and SVG legibility, typography hierarchy, and checksheet QA.
- Treat them as strictly complementary layers with zero conflict — follow upstream rendering rules on every page and use this template to partition information cleanly across pages.

## 2. Strict Separation: Persistent Entity Views vs Temporary Proposal / TODO Views

- **Persistent System / Entity Architecture pages (L0)**:
  - Draw **ONLY current, real entities** and their actual relationships, control/data flows, and trust or state boundaries in **one scannable screen** with minimal prose.
  - **NEVER** mix temporary wave TODOs, sprint/wave statuses, `New/Modified` roadmap tags, or rollout checklists onto a persistent entity map!
  - Link from the evergreen entity map to any active proposal or upcoming change page via `data-ve-link` (e.g. `data-ve-link="upcoming-changes"` or `data-ve-link="<proposal>#<entity-id>"`) and to deep-dive subsystem pages via `data-ve-link="<component>#<entity-id>"` (or `data-ve-child="<component>"`).
- **Temporary Proposal / Change-Diff pages (L1 or dedicated linked page)**:
  - Isolate `Before → After` diffs, **New / Modified / Coupled / Unchanged** impact states, rollout order, open wave TODOs, and risks on their own dedicated page linked from the persistent entity map.
  - Keeping proposals off the persistent entity map ensures the architecture map stays evergreen and clean as changes ship or get superseded.
  - If the entire Wiki is a standalone RFC or refactor proposal (not an evergreen system map), its L0 impact map may display **New / Modified / Coupled / Unchanged** badges, change thesis, and rollout order, linking each changed node to its L1 component diff page — still keeping component-level diffs off L0.

## 3. Bidirectional Entity Deep-Linking (`data-ve-link` & `data-ve-child`)

- Give every key architectural entity on both L0 and L1 pages a stable `id` (or `data-ref`), e.g. `id="storage"`, `id="cos"`, `id="minio"`.
- Use `data-ve-link="<page>#<entity-id>"` (or `data-ve-child="<component>"`, same-page `#<entity-id>`, cross-folder `Folder/<page>#<entity-id>`, or reverse parent `../<parent>#<entity-id>`) so clicking jumps directly to and highlights the exact matching entity on the destination page.
- **Multi-target inline landing chips**: when one abstract entity on L0 maps to multiple concrete implementations across pages (e.g. abstract Storage mapping to `DLC · COS` and `Local · MinIO`), place compact inline `<span data-ve-link="...">` chips directly on or beside that abstract entity rather than putting a generic summary link box at the bottom of the page.
- **Portal links**: never add custom fake-portal CSS on `data-ve-link` or `data-ve-child` nodes. The WebUI viewer injects badges, hover thumbnail/anchor popovers, and smooth focus-highlight frames at view time.

## 4. Component Child & Proposal Drill-Down Pages (`<topic>/<component>.html`, L1)

- Publish each child page at `<parent-stem>/<component>.html` using the same scoped folder key. Keep each child strictly scoped to **one component** or **one focused proposal/change-diff** (add an L2 page `<parent-stem>/<component>/<subpart>.html` only when a sub-mechanism genuinely needs its own diagram).
- **Reverse entity links**: link concrete entities on L1/L2 back to their abstract counterpart on the parent page with `data-ve-link="../<parent>#<entity-id>"` (or `data-ve-link="<parent>#<entity-id>"`) so readers can jump seamlessly in both directions.
- **Temporary Proposal / Change-Diff pages**: place the change diff on its dedicated page (or component child page), directly answering *"what must change to realize this proposal?"*:
  - **Before → After structural diff**: data flow, state transitions, boundaries, or responsibilities added, changed, or removed (with **New / Modified / Coupled / Unchanged** states where useful).
  - **Concrete changes required**: interfaces/APIs, data schemas or storage files, state transitions, config or contract updates, and rollout order.
  - **Impact, risks & verification**: upstream/downstream blast radius, edge cases, and concrete verification criteria.
- **Persistent Component Architecture pages**: explain that component's current internal mechanism, core invariants, data/control flow, and failure or edge modes — free of temporary sprint/wave TODOs.

## 5. Anti-Repetition, Density Discipline & Show vs Omit

- **State every fact once in its best place** (usually a figure node label or edge verb). **NEVER** repeat the exact same diagram entities verbatim across redundant prose paragraphs, summary cards, and full-mirror tables on the same page.
- **Minimal L0 prose**: deliver a crisp 1–2 sentence lead + one scannable diagram + concise links/legend only if needed. Only add prose or a table below a diagram when it contributes *new, non-visual* information the figure cannot carry (e.g. exact thresholds, invariants, API contracts, or trade-offs).
- **Show**: current component boundaries, flows with verb-labeled arrows, isolated Before → After structural diffs (on dedicated proposal/diff pages), concrete change checklists, design trade-offs, and failure/risk boundaries.
- **Omit**: mixing temporary wave TODOs, sprint/wave statuses, or `New/Modified` roadmap tags onto persistent entity maps; repeating diagram entities verbatim in prose, cards, or mirror tables; raw source file dumps or long config listings; expanding unchanged modules in detail; decorative filler KPIs with no decision value; and stuffing component diffs onto the L0 overview page.
