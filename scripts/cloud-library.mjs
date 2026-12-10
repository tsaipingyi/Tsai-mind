#!/usr/bin/env node
// Build a `library/<id>` document: one piece of confirmed knowledge, or the minutes of one meeting.
// Usage: node scripts/cloud-library.mjs knowledge|minutes "标题" [body.md] [--date YYYY-MM-DD]
//          [--tags a,b] [--people "王芳、陈小明"] [--node <nodeId> --project <projectId>] [--id <existing id>]
//   prints {"id": "...", "doc": {...}}; write `doc` with write_db set, collection "library", doc_id = id.
// With --id of an existing entry, read it first and pass its createdAt along is not needed: the app
// keeps the entry's place by id; only updatedAt matters for what is shown as "更新于".
import { readFileSync } from 'node:fs';
import { randomUUID } from 'node:crypto';
import { flag } from './lib/cloud-docs.mjs';

const [type, title, ...rest] = process.argv.slice(2);
if (!['knowledge', 'minutes'].includes(type) || !title) {
  console.error('usage: node scripts/cloud-library.mjs knowledge|minutes "标题" [body.md] [--date …] [--tags a,b] [--people …] [--node id --project id] [--id id]');
  process.exit(1);
}
const bodyFile = rest[0] && !rest[0].startsWith('--') ? rest[0] : null;
const flags = bodyFile ? rest.slice(1) : rest;
const date = flag(flags, '--date') ?? null;
if (date && !/^\d{4}-\d{2}-\d{2}$/.test(date)) {
  console.error('--date must be YYYY-MM-DD');
  process.exit(1);
}
const now = new Date().toISOString();
const id = flag(flags, '--id') ?? randomUUID();
const doc = {
  id,
  type,
  title: title.trim(),
  body: bodyFile ? readFileSync(bodyFile, 'utf8') : '',
  date,
  tags: (flag(flags, '--tags') ?? '').split(/[,，]/).map((s) => s.trim()).filter(Boolean),
  people: flag(flags, '--people') ?? '',
  nodeId: flag(flags, '--node') ?? null,
  projectId: flag(flags, '--project') ?? null,
  source: 'claude',
  createdAt: now,
  updatedAt: now,
};
// one entry is one stored document: keep it well under the size cap (the page allows 60,000 characters)
if (doc.body.length > 60_000) {
  console.error(`the body is ${doc.body.length} characters: split it into several entries of at most 60,000`);
  process.exit(1);
}
process.stdout.write(JSON.stringify({ id, doc }, null, 1));
