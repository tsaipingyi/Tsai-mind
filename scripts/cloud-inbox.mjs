#!/usr/bin/env node
// Wrap a list of ops into an `inbox/<id>` request document — the small-write path: the app applies
// it the next time the owner's page is open (key fields go to 待确认) and writes the outcome back on
// the same document. Use this when the full project document is not at hand, or when the edit
// should pass through the owner's confirmation.
// Usage: node scripts/cloud-inbox.mjs ops.json [--note "为什么改"] [--from claude-code] > request.json
//   prints {"id": "...", "doc": {...}}; write `doc` with write_db set, collection "inbox", doc_id = id.
import { readFileSync } from 'node:fs';
import { randomUUID } from 'node:crypto';
import { flag } from './lib/cloud-docs.mjs';

const [opsFile, ...flags] = process.argv.slice(2);
if (!opsFile) {
  console.error('usage: node scripts/cloud-inbox.mjs ops.json [--note "…"] [--from name]');
  process.exit(1);
}
const ops = JSON.parse(readFileSync(opsFile, 'utf8'));
if (!Array.isArray(ops) || !ops.length) {
  console.error('ops.json must be a non-empty JSON array of ops');
  process.exit(1);
}
if (ops.length > 100) {
  console.error('one request carries at most 100 ops: split it');
  process.exit(1);
}
const now = new Date().toISOString();
const id = `req-${now.slice(0, 10).replace(/-/g, '')}-${randomUUID().slice(0, 8)}`;
const note = flag(flags, '--note');
process.stdout.write(JSON.stringify({ id, doc: { id, from: flag(flags, '--from') ?? 'claude-code', ...(note ? { note } : {}), createdAt: now, updatedAt: now, ops } }, null, 1));
