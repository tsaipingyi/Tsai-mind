// The fake `window.claude` shared by the cloud smoke tests (cloud.mjs, sheet.mjs): `db` kept in memory and
// mirrored to localStorage, a scripted `sample`, a recording `downloads`, and `permissions`.
// It is passed to page.addInitScript, so it must stay self-contained (no imports, no closures).
export function fakeClaude(cfg) {
  const KEY = 'fakedb.docs';
  const load = () => {
    try {
      return JSON.parse(localStorage.getItem(KEY) || '{}');
    } catch {
      return {};
    }
  };
  const docs = load();
  const persist = () => localStorage.setItem(KEY, JSON.stringify(docs));
  const clone = (v) => (v === undefined ? undefined : JSON.parse(JSON.stringify(v)));
  // the real runtime delivers snapshot bodies frozen: a page that mutates them must copy first
  const deepFreeze = (v) => {
    if (v && typeof v === 'object') for (const k of Object.keys(v)) deepFreeze(v[k]);
    return v && typeof v === 'object' ? Object.freeze(v) : v;
  };
  const listeners = new Set();
  const wait = (ms) => new Promise((r) => setTimeout(r, ms));
  const inCol = (col, path) => path.startsWith(col + '/') && !path.slice(col.length + 1).includes('/');
  const colDocs = (col) => Object.keys(docs).filter((p) => inCol(col, p)).sort();
  const docSnap = (path, pending, dataOverride) => {
    const data = dataOverride !== undefined ? dataOverride : docs[path];
    return { id: path.split('/').pop(), exists: data !== undefined, data: () => deepFreeze(clone(data)), metadata: { fromCache: false, hasPendingWrites: pending } };
  };
  const colSnap = (l, pending, changedPath, removedData) => {
    const ids = colDocs(l.path);
    const prev = l.prev || new Set();
    const snaps = ids.map((p) => docSnap(p, pending));
    const changes = [];
    ids.forEach((p, i) => {
      if (!prev.has(p)) changes.push({ type: 'added', doc: snaps[i], oldIndex: -1, newIndex: i });
      else if (p === changedPath) changes.push({ type: 'modified', doc: snaps[i], oldIndex: i, newIndex: i });
    });
    for (const p of prev) if (!ids.includes(p)) changes.push({ type: 'removed', doc: docSnap(p, pending, removedData || {}), oldIndex: 0, newIndex: -1 });
    l.prev = new Set(ids);
    return { docs: snaps, size: snaps.length, empty: !snaps.length, docChanges: () => changes, metadata: { fromCache: false, hasPendingWrites: pending } };
  };
  const notify = (path, pending, removedData) => {
    for (const l of listeners) {
      try {
        if (l.kind === 'doc' && l.path === path) l.next(docSnap(path, pending));
        else if (l.kind === 'col' && inCol(l.path, path)) l.next(colSnap(l, pending, path, removedData));
      } catch (e) {
        console.error('fake db listener threw', e);
      }
    }
  };
  const write = async (path, data) => {
    if (!data || typeof data !== 'object' || Array.isArray(data)) throw { code: 'invalid_argument', message: 'body must be an object' };
    const s = JSON.stringify(data);
    if (s.length > 256 * 1024) throw { code: 'invalid_argument', message: 'document over 256 KiB' };
    window.__dbWrites.push({ path, bytes: s.length });
    docs[path] = JSON.parse(s);
    persist();
    notify(path, true);
    await wait(5);
    notify(path, false);
  };
  const doc = (path) => {
    if (path.split('/').length % 2 !== 0) throw new TypeError('document path needs an even number of segments: ' + path);
    return {
      id: path.split('/').pop(),
      path,
      get: async () => {
        await wait(3);
        return docSnap(path, false);
      },
      set: (data) => write(path, data),
      update: async (data) => {
        if (docs[path] === undefined) throw { code: 'invalid_argument', message: 'no such document' };
        return write(path, { ...docs[path], ...data });
      },
      delete: async () => {
        const old = docs[path];
        delete docs[path];
        persist();
        notify(path, true, old);
        await wait(5);
        notify(path, false, old);
      },
      onSnapshot: (next) => {
        const l = { kind: 'doc', path, next };
        listeners.add(l);
        setTimeout(() => listeners.has(l) && next(docSnap(path, false)), 5);
        return () => listeners.delete(l);
      },
      collection: (sub) => collection(path + '/' + sub),
    };
  };
  const collection = (path) => {
    if (path.split('/').length % 2 !== 1) throw new TypeError('collection path needs an odd number of segments: ' + path);
    const q = {
      path,
      doc: (id) => doc(path + '/' + (id || Math.random().toString(36).slice(2, 12))),
      add: (data) => q.doc().set(data),
      where: () => q,
      orderBy: () => q,
      limit: () => q,
      get: async () => {
        await wait(3);
        return colSnap({ path }, false);
      },
      onSnapshot: (next) => {
        const l = { kind: 'col', path, next };
        listeners.add(l);
        setTimeout(() => listeners.has(l) && next(colSnap(l, false)), 5);
        return () => listeners.delete(l);
      },
    };
    return q;
  };
  const db = { doc, collection };
  // test hook: "another device" wrote this document (delivered confirmed, no pending write)
  window.__fakeDb = {
    docs,
    externalSet: (path, data) => {
      docs[path] = clone(data);
      persist();
      notify(path, false);
    },
    externalDelete: (path) => {
      const old = docs[path];
      delete docs[path];
      persist();
      notify(path, false, old);
    },
  };
  window.__dbWrites = [];

  // ---- sample: streams a scripted answer, calls update_node once, finishes ----
  window.__sampleCalls = [];
  const sample = async (input, opts = {}) => {
    window.__sampleCalls.push({ input, tools: (opts.tools || []).map((t) => t.name), cache: opts.cache, modelTier: opts.modelTier });
    if (opts.cache !== false && opts.tools) throw { code: 'invalid_request', message: 'cache must be false with tools' };
    const turns = Array.isArray(input) ? input : [{ role: 'user', content: input }];
    if (turns[0].role !== 'user' || turns[turns.length - 1].role !== 'user') throw { code: 'invalid_request', message: 'turns must start and end on a user turn' };
    let text = '';
    const say = async (delta) => {
      await wait(25);
      if (opts.signal?.aborted) throw { code: 'cancelled', message: 'aborted', text };
      text += delta;
      opts.onText?.({ text, delta });
    };
    await wait(40);
    await say('好的，');
    const tool = (opts.tools || []).find((t) => t.name === 'update_node');
    if (tool) {
      const instr = turns[0].content;
      const ids = [...instr.matchAll(/\[([^\]\s]+)\]/g)].map((m) => m[1]);
      const nodeId = ids[1] || ids[0];
      const due = new Date(Date.now() + 9 * 86400000).toISOString().slice(0, 10);
      const result = await tool.execute({ node_id: nodeId, patch: { due_date: due }, reason: '按你的要求顺延' }, { signal: new AbortController().signal }).catch((e) => ({ error: String(e?.message ?? e) }));
      window.__lastToolResult = result;
      await say(`我把第一个任务的截止日改到了 ${due}。`);
      await say('\n\n- 这条改动进了「待确认」，去确认一下');
    } else await say('（这次没有工具可用）我只能给建议。');
    return { text, truncated: false, modelTierApplied: opts.modelTier || 'default' };
  };
  sample.limits = async () => ({ maxPromptBytes: 65536, tools: { maxCount: 16 } });
  sample.json = async (input, opts) => JSON.parse((await sample(input, opts)).text);

  // ---- downloads ----
  window.__downloads = [];
  const downloads = {
    save: async ({ filename, data }) => {
      window.__downloads.push({ filename, size: typeof data === 'string' ? data.length : -1, head: typeof data === 'string' ? data.slice(0, 60) : '' });
      return { status: 'saved' };
    },
  };

  // ---- permissions ----
  // cfg.db: true (served + granted) | false (not served, no permissions: a static host) |
  //   'denied' | 'prompt' | 'broken' (granted but the module never loads). A grant made through
  //   `request` / `manage` is remembered in localStorage so the next load serves db.
  const GRANT = 'fake.granted';
  const granted = () => cfg.db === true || ((cfg.db === 'prompt' || cfg.db === 'denied') && localStorage.getItem(GRANT) === '1');
  window.__permCalls = [];
  const permissions = {
    state: async (name) => {
      window.__permCalls.push(['state', name]);
      if (name !== 'db') return 'unavailable';
      if (granted()) return 'granted';
      return cfg.db === 'broken' ? 'granted' : cfg.db === 'denied' ? 'denied' : cfg.db === 'prompt' ? 'prompt' : 'unavailable';
    },
    request: async (names) => {
      window.__permCalls.push(['request', names]);
      if (cfg.db === 'prompt') localStorage.setItem(GRANT, '1');
      return { db: await permissions.state('db') };
    },
    manage: async () => {
      window.__permCalls.push(['manage']);
      if (cfg.db === 'denied') localStorage.setItem(GRANT, '1');
    },
  };

  const ns = { db: granted() ? db : null, sample, downloads, permissions: cfg.db === false ? null : permissions };
  const memo = new Map();
  window.claude = {
    use: (name) => {
      if (!memo.has(name)) memo.set(name, new Promise((r) => setTimeout(() => r(ns[name] ?? null), 40)));
      return memo.get(name);
    },
  };
}
