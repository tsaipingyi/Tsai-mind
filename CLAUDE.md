# Tsai Mind

Single-user, mind-map-first project manager. Design docs live in `docs/` (DESIGN.md is the source of truth; mcp-tools.md for the Claude/MCP surface; design-system.md for the white-ground / orange-frame visual rules; schema.sql for the database).

## Layout
- `packages/core` — pure TypeScript domain: node types, fractional `rank`, `TreeStore` (apply/inverse ops), rollup of progress/dates/status, outline parse/serialize/plan, Claude confirmation rules, today view. No I/O. Tests: `pnpm --filter @tsai-mind/core test`.
- `apps/server` — Fastify REST + WebSocket + MCP (`/mcp`, Streamable HTTP, bearer PAT) on PostgreSQL. Migrations in `apps/server/migrations`. Local Postgres via `apps/server/scripts/pg.sh`.
- `apps/web` — React + Vite editor (mind map, outline, today, contacts, pending changes). Dev proxy `/api` → `:3000`.
- `deploy/` — Dockerfile + docker-compose for a one-box VPS.

## Rules
- Derived values (rollup) are computed, never stored. Persist raw node fields only.
- Every mutation is an `Op` (see core `types.ts`) applied through `TreeStore.apply` on client and server; the server's `op` table is the sync log and the undo source.
- Claude's edits to key fields (dueDate, startDate, ownerId, delete, status→done) become pending `change` rows; everything else applies directly. Use core `splitPatch` / `opNeedsConfirmation`; never duplicate that logic.
- UI text is Simplified Chinese. Dates are `YYYY-MM-DD` strings end to end.
- Commands: `pnpm install`, `pnpm typecheck`, `pnpm test`, `pnpm dev:server`, `pnpm dev:web`.

## Goal sheets, comments, library, digests, inbox
Nodes carry a goal sheet (doneCriteria, currentState, focus, standing, links, metrics — raw fields, same ops and undo). Comments live in `comments/<projectId>` (apart from the project document, which older pages write whole); knowledge and minutes are flat `library/<id>` documents. The cloud page also writes derived `digest/*` documents and applies `inbox/<id>` edit requests from Claude sessions (core `digest.ts`, `inbox.ts`; DESIGN.md §13). Server edition: the node fields only (migration 006).

## Cloud edition (no server)
The owner uses the app as a claude.ai artifact (`apps/web` cloud build, `pnpm --filter @tsai-mind/web build:cloud`). Its data is the artifact database. To read or change the owner's plans from a Claude Code session, follow `.claude/skills/tsai-mind/SKILL.md` (scripts in `scripts/cloud-*.mjs`).
