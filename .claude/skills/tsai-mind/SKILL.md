---
name: tsai-mind
description: Read and edit the owner's Tsai Mind — goals, tasks, owners, dates, progress, 现状 / 完成标准, comments, KPIs, knowledge and minutes — which live in the cloud artifact's database. Use whenever the user talks about their projects, tasks, deadlines, who is responsible, what to do today, or asks to create / change / reschedule a plan, record a decision, file meeting minutes or note a KPI, e.g. "把上线推到 10/15", "新建一个项目", "这周谁会延", "今天该做什么", "把这个结论记到知识库".
---

# Tsai Mind cloud data

Tsai Mind is the owner's single source of truth for goals, tasks and decisions. The product runs as a claude.ai artifact page; its data is the artifact database. Artifact:

    https://claude.ai/code/artifact/8f2fc173-fffa-4d02-bf1e-0985bc1de260   (slug 8f2fc173-fffa-4d02-bf1e-0985bc1de260)

Two kinds of sessions reach it, with the same documents:

- **File tools** — the `Artifact` tool with `read_db` / `write_db`, where `out_dir` / `file_path` move whole documents to and from disk. Everything below works.
- **Inline tools only** — `db_get` / `db_list` / `db_query` / `db_write` (documents pass through the conversation). Read the digests, write through the inbox and the library; never pull `projects/*` (hundreds of KB each).

The page subscribes to the database, so a written document shows up on the owner's screen within seconds.

## Working rule: read first, write back

1. Before asking the owner for background, read what is already there (below). Ask only for what is not.
2. While working, keep the plan true: sub-tasks for work that spans sessions, a comment with `needsReply` for a decision only the owner can make (it lands in their 「等我回复」), then carry on with what does not depend on it.
3. When something is finished or changes, write it back: the node's 现状, its status, the deliverable link, a KPI value, and anything settled for good into the library.

## Documents

| collection / doc | body |
|---|---|
| `digest/now` | derived: 现在该做 (`focus`), `waitingForOwner` / `waitingForClaude` (open comment threads), `pending`, `due` (overdue + next 14 days), `standing`, `metrics`, `projects`, `library`. `today` is the day it was built. |
| `digest/<projectId>` | derived: `outline` (with `[id]` tokens; ★ = 现在该做, ∞ = 常驻目标), `sheets` (nodes with description / 完成标准 / 现状 / links / metrics), `comments`, `pending` |
| `meta/guide` | the same contract as this file, in Chinese, for sessions without this repository |
| `projects/<projectId>` | `{project, nodes:[TNode…], dependencies, changes, batches, activity, opLog, serverSeq, updatedAt}` — the source of truth |
| `comments/<projectId>` | `{projectId, comments:[NodeComment…], updatedAt}` — every comment of that project (kept apart from the project document so a page on an older build cannot drop them) |
| `library/<id>` | one flat `LibraryEntry`: `{id, type: "knowledge"|"minutes", title, body, date, tags, people, nodeId, projectId, source, createdAt, updatedAt}` |
| `inbox/<id>` | an edit request `{id, from, note, ops:[…], createdAt, updatedAt}`; the page adds `status`, `results`, `appliedAt` |
| `meta/contacts`, `meta/account` | contacts (`group` = 客户 / 代理商 / 同事 …) and account settings |
| `chats/<sessionId>` | in-page Claude conversations; leave alone |

Types are in `packages/core/src/types.ts`. Dates are `YYYY-MM-DD` (write the year: `1/8` is read as this year). Derived values (rollup, digests) are never edited by hand. A node with `anchorId` follows that node's dueDate at D-n. A node with `standing: true` is a 常驻目标: it never completes and does not count in its parent — the home for recurring and automation-created tasks.

## Read

Digests are rebuilt by the page whenever the plans change while it is open; requests still waiting in `inbox` (no `status`) are not in them yet.

- Quick, any session: `digest/now`, then `digest/<projectId>` for the project in question, then `library` by `type` / `nodeId`.
- Exact, file tools: `read_db` `db_op: "list"` with `out_dir: <dir>` for `projects`, `comments`, `library`, `inbox`, and `get` for `meta/contacts`, `meta/account` (so the folder holds `<dir>/projects/*.json`, `<dir>/comments/*.json`, `<dir>/meta/*.json`, …). Build core first if `packages/core/dist` is missing (`pnpm --filter @tsai-mind/core build`). Then:
  - `node scripts/cloud-now.mjs <dir>` — what matters now across all projects (the answer to "今天该做什么").
  - `node scripts/cloud-context.mjs <dir> <nodeId>` — one node with the goals above it, their 完成标准 / 现状, children, comments, and the knowledge / minutes filed there. `--find "词"` lists matching nodes with ids.
  - `node scripts/cloud-outline.mjs <dir>/projects/<id>.json <dir>/meta/contacts.json` — a project outline with ids.

## Write plans

Ops (one JSON array, same format on both paths; see `packages/core/src/inbox.ts`):

    [{"op":"update_node","nodeId":"…","patch":{"currentState":"…","doneCriteria":"…","focus":true,"status":"in_progress","progress":40}},
     {"op":"create_node","parentId":"…","title":"…","dueDate":"2026-12-20","owner":"陈小明","focus":true,"ref":"a"},
     {"op":"comment","nodeId":"$a","body":"…","needsReply":true},
     {"op":"reply","commentId":"…","body":"…"},
     {"op":"metric","nodeId":"…","name":"GMV","value":1.8,"unit":"M","target":2},
     {"op":"link","nodeId":"…","title":"方案","href":"https://… 或本地文件夹路径"}]

also `move_node`, `delete_node`, `resolve`, `create_project` (inbox only). `create_node` takes `projectId` instead of `parentId` to add under the root; `ref` names the new node for later ops (`"$a"`).

- **Through the inbox** (any session; the owner's confirmation rules apply): `node scripts/cloud-inbox.mjs ops.json --note "为什么改" > req.json`, then `write_db set`, collection `inbox`, `doc_id` = the `id` in the output, body = its `doc`. The page applies it when it is next open: 截止日 / 开始日 / 负责人 / 删除 / 标记完成 become 待确认, everything else takes effect. Read the document back later for `status` and per-op `results`.
- **Directly** (file tools; takes effect at once, no 待确认 — confirm deletes and `replace` with the owner first):
  - fields, metrics, links: `node scripts/cloud-edit.mjs <dir>/projects/<id>.json ops.json <dir>/meta/contacts.json > updated.json`
  - comments (`comment` / `reply` / `resolve` ops) are their own document: add `--comments <dir>/comments/<id>.json --comments-out comments.json` to the same command, then `write_db set`, collection `comments`, `doc_id: <projectId>`, `file_path: comments.json`
  - structure in bulk: write the changed outline to a file (keep `[id]` on existing lines; new lines have none; `@名字` must match a contact; a leading `★ ` / `∞ ` sets the flag), then `node scripts/cloud-apply.mjs <doc.json> <outline.md> sync <contacts.json> > updated.json` (`replace` deletes unmentioned nodes: prefer `sync`)
  - then `write_db set`, collection `projects`, `doc_id: <projectId>`, `file_path: updated.json`. `updatedAt` must be newer than the stored one (the scripts stamp it) or the page ignores the write.
- New project: `node scripts/cloud-project.mjs "名字" outline.md contacts.json [--no-history] > new.json` (`--no-history` above ~60 lines; documents must stay under 240 KiB); write the `doc` with `write_db set projects/<id>`.

## Write knowledge and minutes

`node scripts/cloud-library.mjs knowledge|minutes "标题" body.md [--date YYYY-MM-DD] [--tags a,b] [--people "王芳、陈小明"] [--node <nodeId> --project <projectId>] [--id <existing>] > entry.json`, then `write_db set`, collection `library`, `doc_id` = `id`, body = `doc`. Knowledge holds what is settled (rules, decisions, how things are done); what is still open belongs in a comment. Action items from minutes become tasks (ops above), linked back with `--node`.

## After writing

Tell the user what changed in plain words (titles, not ids), and what is now waiting for them (待确认, 等我回复).

## Daily reminder (Gmail)

`node scripts/cloud-today.mjs <dir>` prints `{shouldSend, subject, text, html, counts}` for today in the account's timezone. A scheduled Routine runs it every morning and, when `shouldSend` is true, sends `subject` / `text` / `html` to the owner with the Gmail connector (`send_message`, to `tsaipingyi@gmail.com`). It lists 等你回复 / 现在该做 / 逾期 / 今天到期 / 明天到期 / 三天内到期 / 待确认 and never sends an empty mail.
