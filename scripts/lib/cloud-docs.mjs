// Shared by the cloud-*.mjs scripts: read a folder of cloud documents (as saved by the Artifact
// tool's read_db with out_dir) into core objects.
//   <dir>/projects/*.json  <dir>/meta/contacts.json  <dir>/meta/account.json
//   <dir>/comments/*.json  <dir>/library/*.json      <dir>/inbox/*.json   (all optional)
import { existsSync, readdirSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { TreeStore, computeRollup, toISODate } from '../../packages/core/dist/index.js';

export const unwrap = (raw) => raw?.doc ?? raw?.data ?? raw;
export const readJson = (p) => (existsSync(p) ? JSON.parse(readFileSync(p, 'utf8')) : null);

function readCollection(dir, name) {
  const d = join(dir, name);
  if (!existsSync(d)) return [];
  return readdirSync(d)
    .filter((f) => f.endsWith('.json'))
    .map((f) => ({ id: f.replace(/\.json$/, ''), doc: unwrap(readJson(join(d, f))) }))
    .filter((x) => x.doc && typeof x.doc === 'object');
}

/** Everything in the folder. `today` follows the account's time zone unless a date is given. */
export function loadDir(dir, { date } = {}) {
  const account = unwrap(readJson(join(dir, 'meta', 'account.json')))?.account ?? {};
  const tz = account.timezone || 'Asia/Tokyo';
  const contacts = unwrap(readJson(join(dir, 'meta', 'contacts.json')))?.contacts ?? [];
  // comments/<projectId>: one document per project, apart from the project document
  const comments = new Map(readCollection(dir, 'comments').map((x) => [x.doc.projectId ?? x.id, Array.isArray(x.doc.comments) ? x.doc.comments : []]));
  const projects = readCollection(dir, 'projects')
    .filter((x) => x.doc.project && Array.isArray(x.doc.nodes))
    .map(({ doc }) => {
      const store = new TreeStore(doc.nodes);
      return { doc, project: doc.project, store, derived: computeRollup(store), deps: doc.dependencies ?? [], changes: doc.changes ?? [], comments: comments.get(doc.project.id) ?? [] };
    });
  const library = readCollection(dir, 'library').map((x) => ({ ...x.doc, id: x.doc.id ?? x.id }));
  const inbox = readCollection(dir, 'inbox').map((x) => ({ ...x.doc, id: x.doc.id ?? x.id }));
  return { account, tz, today: date ?? toISODate(new Date(), tz), contacts, projects, library, inbox };
}

export const nameOf = (contacts, id) => (id ? (contacts.find((c) => c.id === id)?.name ?? '?') : '我');
export const md = (iso) => {
  const [, m, d] = iso.split('-').map(Number);
  return `${m}/${d}`;
};
export const flag = (argv, name) => {
  const i = argv.indexOf(name);
  return i >= 0 ? argv[i + 1] : undefined;
};
