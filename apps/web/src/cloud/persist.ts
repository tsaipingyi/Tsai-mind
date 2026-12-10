/**
 * Write-through persistence of the DemoServer's state into the artifact's `db` capability.
 *
 * Document layout (each a plain JSON object, kept well under the 256 KiB cap):
 *   meta/account        { account, tokens, firstRun, updatedAt }
 *   meta/contacts       { contacts, updatedAt }
 *   projects/<id>       { project, nodes (live + deleted ≤ 30 days), dependencies, changes, batches,
 *                         activity (last 200), opLog (last 100 ops with inverses), serverSeq, updatedAt }
 *   comments/<projectId> { projectId, comments, updatedAt } — apart from the project document, so that a
 *                         page on an older build (which writes projects whole) cannot drop them
 *   chats/<sessionId>   { session, messages, updatedAt }
 *   library/<id>        one knowledge / minutes entry, flat (Claude sessions may write these directly)
 *   inbox/<id>          an edit request from a Claude session: applied here, outcome written back
 *   digest/now, digest/<projectId>   derived summaries for Claude (rewritten when their hash changes)
 *   meta/guide          the read / write instructions for Claude sessions
 *
 * Boot: read everything, or seed a first-run state when the store is empty. Writes: the server calls
 * `onDirty(kind, id)` after every mutation; each document is debounced 400 ms and written whole with
 * `set()`. `unavailable` is retried once; other failures surface in `useCloudStatus`. Cross-device:
 * `onSnapshot` on `projects` / `meta/*` / `chats`; a confirmed snapshot newer than what this page
 * knows replaces the in-memory state and reloads the open project.
 */
import type { InboxRequest } from '@tsai-mind/core';
import { HISTORY_LEVELS, type ChatDoc, type DemoServer, type DirtyKind, type ProjectDoc } from '../demo/mockApi';
import { CLOUD_RETRY_EVENT, LIBRARY_CHANGED_EVENT } from '../lib/cloud';
import { GUIDE_TEXT, GUIDE_TITLE, GUIDE_VERSION } from './guide';
import { useProject } from '../state/project';
import { toast, useToasts } from '../state/toast';
import { hasClaudeRuntime, useCapability } from './capabilities';
import { createLocalDb, localStorageAvailable } from './localDb';
import { CLOUD_DOCS } from './mode';
import { STARTER_OUTLINE, STARTER_PROJECT_NAME } from './seed';
import {
  LOCAL_MESSAGE,
  OFFLINE_BROKEN_MESSAGE,
  OFFLINE_DENIED_MESSAGE,
  OFFLINE_MESSAGE,
  OFFLINE_NO_STORAGE_MESSAGE,
  OFFLINE_PROMPT_MESSAGE,
  setCloudStatus,
  useCloudStatus,
} from './status';
import type { DB, DbError, DocumentSnapshot, PermissionState, Permissions, QuerySnapshot } from './types';

const DEBOUNCE_MS = 400;
/** digests follow the edits at a distance: one write after the typing stops, not one per keystroke */
const DIGEST_DEBOUNCE_MS = 4000;
const MAX_DOC_BYTES = 240 * 1024;
/** applied inbox requests are kept this long so the session that sent them can read the outcome */
const INBOX_KEEP_DAYS = 14;
const sleep = (ms: number) => new Promise<void>((r) => setTimeout(r, ms));

/**
 * Fired on `window` when another device changed a project (or deleted it): `detail = { projectId,
 * removed }`. App.tsx reloads the open project on it; a removed project is unloaded here.
 */
export const PROJECT_CHANGED_EVENT = 'tsaimind:project-changed';

type DocKey = string; // 'meta/account' | 'meta/contacts' | 'projects/<id>' | 'comments/<id>' | 'chats/<id>' | 'library/<id>'

function bytes(s: string): number {
  return new TextEncoder().encode(s).length;
}

/**
 * Snapshot bodies are frozen (the runtime delivers them read-only, and the same object again when
 * nothing changed); the in-page server mutates what it imports (pushes ops, edits contacts), so every
 * import gets its own plain copy.
 */
function thaw(data: Record<string, unknown> | undefined): Record<string, unknown> | undefined {
  return data === undefined ? undefined : (JSON.parse(JSON.stringify(data)) as Record<string, unknown>);
}

function errCode(e: unknown): string {
  const c = (e as DbError | undefined)?.code;
  return typeof c === 'string' ? c : 'unavailable';
}

function chineseError(code: string, e: unknown): string {
  switch (code) {
    case 'quota_exceeded':
      return '云端存储已满，这次改动没有保存';
    case 'resource_exhausted':
      return '云端写入太频繁，稍后会自动重试';
    case 'invalid_argument':
      return '云端拒绝了这份数据，改动没有保存';
    case 'revoked':
    case 'not_granted':
    case 'capability_disabled':
    case 'capability_removed':
      return '云端存储不可用，改动只在本页内存里';
    case 'project_too_large':
      return '项目太大（超过 240 KB），这次改动没有保存到云端';
    default:
      return `保存失败：${(e as Error | undefined)?.message ?? code}`;
  }
}

export class CloudPersister {
  db: DB | null = null;
  private booted = false;
  /** data lives in this browser only (no artifact db) */
  private local = false;
  private timers = new Map<DocKey, ReturnType<typeof setTimeout>>();
  private inflight = new Set<DocKey>();
  /** serialized body (without updatedAt) we last wrote or imported, to skip no-op writes */
  private lastBody = new Map<DocKey, string>();
  /** updatedAt of the version we hold, to ignore our own snapshots and older remote ones */
  private known = new Map<DocKey, string>();
  private tooLargeWarned = new Set<DocKey>();
  private unsubs: (() => void)[] = [];
  private hasError = false;
  /** projects (by id), '*' for all, and 'now' whose digest needs a rebuild */
  private digestDirty = new Set<string>();
  private digestTimer: ReturnType<typeof setTimeout> | null = null;
  /** hash of the digest last written (or found) per document id */
  private digestHashes = new Map<string, string>();
  private digestBusy = false;
  private inboxBusy = false;
  private inboxDone = new Set<string>();
  private inboxLatest: DocumentSnapshot[] | null = null;
  private trimNoted = new Set<DocKey>();

  constructor(private server: DemoServer) {}

  // ----- boot -----

  async boot(): Promise<void> {
    this.server.onDirty = (kind, id) => this.markDirty(kind, id);
    let db = await useCapability('db');
    if (!db && hasClaudeRuntime()) {
      // a Claude viewer that did not hand over `db`: find out why before falling back
      const why = await this.dbAccess();
      if (why !== 'unavailable') {
        await this.goOffline(why);
        return;
      }
    }
    if (!db && localStorageAvailable()) {
      // outside the claude.ai viewer (a static host, a saved file): keep the data in this browser
      db = createLocalDb();
      this.local = true;
    }
    if (!db) {
      await this.goOffline(hasClaudeRuntime() ? 'unavailable' : 'no_storage');
      return;
    }
    this.db = db;
    try {
      await this.load();
    } catch (e) {
      // the contract: retry `unavailable` once after a short randomized delay
      if (errCode(e) === 'unavailable') {
        await sleep(500 + Math.random() * 1000);
        try {
          await this.load();
        } catch (e2) {
          return this.failBoot(e2);
        }
      } else return this.failBoot(e);
    }
    this.subscribe();
    this.installFlushHooks();
    this.booted = true;
    if (!this.hasError) setCloudStatus({ state: this.local ? 'local' : 'ready', message: this.local ? LOCAL_MESSAGE : undefined });
    void this.afterBoot();
  }

  /** Housekeeping that must not hold the first paint: the guide, and digests that fell behind. */
  private async afterBoot(): Promise<void> {
    const db = this.db;
    if (!db || this.local) return;
    try {
      const have = await db.collection(CLOUD_DOCS.digest).get();
      for (const d of have.docs) {
        const hash = d.data()?.hash;
        if (typeof hash === 'string') this.digestHashes.set(d.id, hash);
      }
    } catch (e) {
      console.warn('cloud: could not read the digests', e);
    }
    this.scheduleDigest('*');
    try {
      const g = await db.doc(CLOUD_DOCS.guide).get();
      if (!g.exists || g.data()?.v !== GUIDE_VERSION) await db.doc(CLOUD_DOCS.guide).set({ v: GUIDE_VERSION, title: GUIDE_TITLE, text: GUIDE_TEXT, updatedAt: new Date().toISOString() });
    } catch (e) {
      console.warn('cloud: could not write the guide', e);
    }
  }

  // ----- offline: why, and the way back -----

  private permissions: Permissions | null = null;

  /**
   * Why a Claude viewer gave no `db`: the viewer's permission state for it. 'unavailable' also covers
   * a runtime that cannot answer (the platform's top-level host, an older viewer) — the caller then
   * falls back like outside a viewer.
   */
  private async dbAccess(): Promise<PermissionState> {
    this.permissions = await useCapability('permissions');
    if (!this.permissions) return 'unavailable';
    try {
      return await this.permissions.state('db');
    } catch {
      return 'unavailable';
    }
  }

  private async goOffline(why: PermissionState | 'no_storage'): Promise<void> {
    await this.seedStarter();
    this.booted = true;
    const message =
      why === 'denied' ? OFFLINE_DENIED_MESSAGE
      : why === 'prompt' ? OFFLINE_PROMPT_MESSAGE
      : why === 'granted' ? OFFLINE_BROKEN_MESSAGE
      : why === 'no_storage' ? OFFLINE_NO_STORAGE_MESSAGE
      : OFFLINE_MESSAGE;
    setCloudStatus({ state: 'offline', message, firstRun: true });
    window.addEventListener(CLOUD_RETRY_EVENT, () => void this.retryAccess());
    if (why === 'prompt') {
      // ask once, without holding the boot (the dialog can stay open as long as the viewer likes);
      // a grant only takes effect on a fresh load
      void this.askForDb();
    } else if (why === 'denied' || why === 'granted') this.offerFix(why);
  }

  private async askForDb(): Promise<boolean> {
    if (!this.permissions) return false;
    try {
      const r = await this.permissions.request(['db']);
      if (r.db === 'granted') {
        location.reload();
        return true;
      }
      if (r.db === 'denied') {
        setCloudStatus({ state: 'offline', message: OFFLINE_DENIED_MESSAGE });
        this.offerFix('denied');
      }
    } catch {
      /* the viewer could not ask; the pill keeps the explanation */
    }
    return false;
  }

  private fixToast: number | null = null;

  private offerFix(why: 'denied' | 'granted'): void {
    const toasts = useToasts.getState();
    if (this.fixToast !== null) toasts.dismiss(this.fixToast);
    const text = why === 'denied' ? '这个页面的「云端存储」权限被关掉了，改动不会保存。' : '云端存储没有加载出来，改动不会保存。';
    const action =
      why === 'denied' && this.permissions
        ? { label: '打开权限设置', primary: true, run: () => void this.openPermissions() }
        : { label: '刷新页面', primary: true, run: () => location.reload() };
    this.fixToast = toasts.push(text, 'error', 60_000, [action]);
  }

  /** Opens the viewer's Permissions panel; when it closes with db allowed, reloads to pick it up. */
  private async openPermissions(): Promise<void> {
    if (this.fixToast !== null) useToasts.getState().dismiss(this.fixToast);
    this.fixToast = null;
    if (!this.permissions) return;
    try {
      await this.permissions.manage();
    } catch {
      toast('打不开权限面板：请在页面右上角的菜单里找到「权限」，重新允许云端存储，再刷新页面', 'error', 10_000);
      return;
    }
    await this.retryAccess();
  }

  /** Re-checks db access (the pill was clicked, or the permissions panel closed). */
  async retryAccess(): Promise<void> {
    if (this.db) return;
    const why = hasClaudeRuntime() ? await this.dbAccess() : 'unavailable';
    if (why === 'granted') {
      // granted now: a fresh load is the only way to obtain the namespace
      location.reload();
      return;
    }
    if (why === 'prompt') {
      await this.askForDb();
      return;
    }
    if (why === 'denied') {
      setCloudStatus({ state: 'offline', message: OFFLINE_DENIED_MESSAGE });
      this.offerFix('denied');
      return;
    }
    // nothing to ask here: repeat the explanation and leave a reload to the viewer
    const toasts = useToasts.getState();
    if (this.fixToast !== null) toasts.dismiss(this.fixToast);
    this.fixToast = toasts.push(useCloudStatus.getState().message ?? OFFLINE_MESSAGE, 'error', 15_000, [{ label: '刷新页面', run: () => location.reload() }]);
  }

  private async failBoot(e: unknown): Promise<void> {
    const code = errCode(e);
    this.db = null;
    await this.seedStarter();
    setCloudStatus({ state: 'error', message: `${chineseError(code, e)}。数据只在本页内存里。`, firstRun: true });
    this.booted = true;
  }

  private async load(): Promise<void> {
    const db = this.db!;
    const [acc, contacts, projects, chats, comments, library] = await Promise.all([
      db.doc(CLOUD_DOCS.account).get(),
      db.doc(CLOUD_DOCS.contacts).get(),
      db.collection(CLOUD_DOCS.projects).get(),
      db.collection(CLOUD_DOCS.chats).get(),
      // strict on purpose: a comments document is written whole, so it must be known before it is edited
      db.collection(CLOUD_DOCS.comments).get(),
      // the library is an add-on: a failed read must not keep the plans from loading (the subscription fills it in)
      db
        .collection(CLOUD_DOCS.library)
        .get()
        .catch((e: unknown): { docs: DocumentSnapshot[] } => {
          console.warn('cloud: could not read the library', e);
          return { docs: [] };
        }),
    ]);
    if (!acc.exists) {
      // empty store: first run
      await this.seedStarter();
      setCloudStatus({ firstRun: true });
      this.markDirty('account', 'account');
      this.markDirty('contacts', 'contacts');
      return;
    }
    this.importAccount(acc);
    if (contacts.exists) this.importContacts(contacts);
    for (const d of projects.docs) this.importProject(d);
    for (const d of comments.docs) this.importComments(d);
    for (const d of chats.docs) this.importChat(d);
    for (const d of library.docs) this.importLibrary(d);
  }

  private async seedStarter(): Promise<void> {
    if (this.server.projectIds().length) return;
    const res = await this.server.handle({ method: 'POST', url: '/api/projects', body: JSON.stringify({ name: STARTER_PROJECT_NAME, outline: STARTER_OUTLINE }) });
    if (!res.ok) console.warn('cloud: could not seed the starter project', await res.text());
  }

  // ----- import (snapshot → memory) -----

  private bodyOf(data: Record<string, unknown>): string {
    const { updatedAt: _u, ...rest } = data;
    void _u;
    return JSON.stringify(rest);
  }

  private remember(key: DocKey, data: Record<string, unknown>): void {
    this.known.set(key, String(data.updatedAt ?? ''));
    this.lastBody.set(key, this.bodyOf(data));
  }

  private importAccount(snap: DocumentSnapshot): void {
    const data = thaw(snap.data());
    if (!data) return;
    this.server.importAccountDoc(data);
    setCloudStatus({ firstRun: data.firstRun === true });
    this.remember(CLOUD_DOCS.account, data);
  }

  private importContacts(snap: DocumentSnapshot): void {
    const data = thaw(snap.data());
    if (!data) return;
    this.server.importContactsDoc(data);
    this.remember(CLOUD_DOCS.contacts, data);
  }

  private importProject(snap: DocumentSnapshot): void {
    const data = thaw(snap.data());
    if (!data) return;
    this.server.importProjectDoc(data as unknown as ProjectDoc);
    this.remember(`${CLOUD_DOCS.projects}/${snap.id}`, data);
  }

  private importChat(snap: DocumentSnapshot): void {
    const data = thaw(snap.data());
    if (!data) return;
    this.server.importChatDoc(data as unknown as ChatDoc);
    this.remember(`${CLOUD_DOCS.chats}/${snap.id}`, data);
  }

  private importComments(snap: DocumentSnapshot): void {
    const data = thaw(snap.data());
    if (!data) return;
    this.server.importCommentsDoc(data, snap.id);
    this.remember(`${CLOUD_DOCS.comments}/${snap.id}`, data);
  }

  private importLibrary(snap: DocumentSnapshot): void {
    const data = thaw(snap.data());
    if (!data) return;
    this.server.importLibraryDoc(data, snap.id);
    this.remember(`${CLOUD_DOCS.library}/${snap.id}`, data);
  }

  // ----- cross-device -----

  private subscribe(): void {
    const db = this.db!;
    const onError = (e: DbError) => {
      console.warn('cloud: subscription ended', e);
      if (e.code === 'revoked') {
        this.db = null;
        setCloudStatus({ state: 'error', message: chineseError('revoked', e) });
      }
    };
    // a remote version wins only when it is confirmed, newer than ours, and we have nothing unsaved for it
    const isNewer = (key: DocKey, snap: DocumentSnapshot): boolean => {
      if (snap.metadata.hasPendingWrites || !snap.exists) return false;
      if (this.timers.has(key) || this.inflight.has(key)) return false;
      const updatedAt = String(snap.data()?.updatedAt ?? '');
      const known = this.known.get(key);
      return !known || updatedAt > known;
    };
    this.unsubs.push(
      db.doc(CLOUD_DOCS.account).onSnapshot((snap) => {
        if (!isNewer(CLOUD_DOCS.account, snap)) return;
        this.importAccount(snap);
        void import('../state/session').then(({ useSession }) => useSession.getState().bootstrap());
      }, onError),
      db.doc(CLOUD_DOCS.contacts).onSnapshot((snap) => {
        if (!isNewer(CLOUD_DOCS.contacts, snap)) return;
        this.importContacts(snap);
        const proj = useProject.getState();
        if (proj.projectId) void proj.reload();
      }, onError),
      db.collection(CLOUD_DOCS.projects).onSnapshot((snap: QuerySnapshot) => {
        if (snap.metadata.hasPendingWrites) return;
        for (const ch of snap.docChanges()) {
          const id = ch.doc.id;
          const key = `${CLOUD_DOCS.projects}/${id}`;
          if (ch.type === 'removed') {
            if (this.timers.has(key) || this.inflight.has(key)) continue;
            if (!this.server.removeProject(id)) continue;
            this.known.delete(key);
            this.lastBody.delete(key);
            this.notifyProject(id, true);
            continue;
          }
          if (!isNewer(key, ch.doc)) continue;
          this.importProject(ch.doc);
          this.notifyProject(id, false);
          // whoever wrote it (another device, a script) may not have refreshed the digest
          this.scheduleDigest(id);
        }
      }, onError),
      db.collection(CLOUD_DOCS.comments).onSnapshot((snap: QuerySnapshot) => {
        if (snap.metadata.hasPendingWrites) return;
        for (const ch of snap.docChanges()) {
          const id = ch.doc.id;
          const key = `${CLOUD_DOCS.comments}/${id}`;
          if (ch.type === 'removed') {
            if (this.timers.has(key) || this.inflight.has(key) || !this.known.has(key)) continue;
            this.known.delete(key);
            this.lastBody.delete(key);
            this.server.importCommentsDoc(null, id);
          } else {
            if (!isNewer(key, ch.doc)) continue;
            this.importComments(ch.doc);
          }
          this.notifyProject(id, false);
          this.scheduleDigest(id);
        }
      }, onError),
      db.collection(CLOUD_DOCS.library).onSnapshot((snap: QuerySnapshot) => {
        if (snap.metadata.hasPendingWrites) return;
        let changed = false;
        for (const ch of snap.docChanges()) {
          const key = `${CLOUD_DOCS.library}/${ch.doc.id}`;
          if (this.timers.has(key) || this.inflight.has(key)) continue;
          if (ch.type === 'removed') {
            if (!this.server.removeLibraryEntry(ch.doc.id)) continue;
            this.known.delete(key);
            this.lastBody.delete(key);
            changed = true;
            continue;
          }
          // entries are also written by Claude sessions, which may not stamp updatedAt: go by content
          const data = ch.doc.data();
          if (!ch.doc.exists || !data || this.lastBody.get(key) === this.bodyOf(data)) continue;
          this.importLibrary(ch.doc);
          changed = true;
        }
        if (changed) {
          this.scheduleDigest();
          try {
            window.dispatchEvent(new Event(LIBRARY_CHANGED_EVENT));
          } catch {
            /* ignore */
          }
        }
      }, onError),
      db.collection(CLOUD_DOCS.inbox).onSnapshot((snap: QuerySnapshot) => {
        if (snap.metadata.hasPendingWrites) return;
        void this.processInbox(snap.docs);
      }, onError),
      db.collection(CLOUD_DOCS.chats).onSnapshot((snap: QuerySnapshot) => {
        if (snap.metadata.hasPendingWrites) return;
        for (const ch of snap.docChanges()) {
          const key = `${CLOUD_DOCS.chats}/${ch.doc.id}`;
          if (ch.type === 'removed') {
            if (this.timers.has(key) || this.inflight.has(key)) continue;
            this.server.removeChat(ch.doc.id);
            this.known.delete(key);
            this.lastBody.delete(key);
            continue;
          }
          if (isNewer(key, ch.doc)) this.importChat(ch.doc);
        }
      }, onError),
    );
  }

  private notifyProject(projectId: string, removed: boolean): void {
    // App.tsx listens to the event and reloads the open project; a removal has no listener, so unload here
    const proj = useProject.getState();
    if (removed && proj.projectId === projectId) proj.unload();
    try {
      window.dispatchEvent(new CustomEvent(PROJECT_CHANGED_EVENT, { detail: { projectId, removed } }));
    } catch {
      /* ignore */
    }
  }

  // ----- write-through -----

  markDirty(kind: DirtyKind, id: string): void {
    let key: DocKey;
    switch (kind) {
      case 'account':
        key = CLOUD_DOCS.account;
        break;
      case 'contacts':
        key = CLOUD_DOCS.contacts;
        break;
      case 'project':
      case 'project-delete':
        key = `${CLOUD_DOCS.projects}/${id}`;
        break;
      case 'comments':
      case 'comments-delete':
        key = `${CLOUD_DOCS.comments}/${id}`;
        break;
      case 'chat':
      case 'chat-delete':
        key = `${CLOUD_DOCS.chats}/${id}`;
        break;
      case 'library':
      case 'library-delete':
        key = `${CLOUD_DOCS.library}/${id}`;
        break;
    }
    if (kind === 'project' || kind === 'project-delete' || kind === 'comments') this.scheduleDigest(id);
    else if (kind === 'contacts') this.scheduleDigest('*');
    else if (kind === 'library' || kind === 'library-delete') this.scheduleDigest();
    if (this.booted && kind === 'project' && useCloudStatus.getState().firstRun) {
      setCloudStatus({ firstRun: false });
      this.markDirty('account', 'account');
    }
    if (!this.db) return;
    const t = this.timers.get(key);
    if (t) clearTimeout(t);
    this.timers.set(
      key,
      setTimeout(() => void this.flush(key), DEBOUNCE_MS),
    );
    this.refreshState();
  }

  /** The document as it should be stored now, or null when it no longer exists. */
  private serialize(key: DocKey): Record<string, unknown> | null {
    if (key === CLOUD_DOCS.account) return { ...this.server.exportAccountDoc(), firstRun: useCloudStatus.getState().firstRun };
    if (key === CLOUD_DOCS.contacts) return this.server.exportContactsDoc();
    const [col, id] = key.split('/') as [string, string];
    if (col === CLOUD_DOCS.projects) return this.server.exportProjectDoc(id) as unknown as Record<string, unknown> | null;
    if (col === CLOUD_DOCS.comments) return this.server.exportCommentsDoc(id) as unknown as Record<string, unknown> | null;
    if (col === CLOUD_DOCS.chats) return this.server.exportChatDoc(id) as unknown as Record<string, unknown> | null;
    if (col === CLOUD_DOCS.library) return this.server.exportLibraryDoc(id) as unknown as Record<string, unknown> | null;
    return null;
  }

  private async flush(key: DocKey): Promise<void> {
    const t = this.timers.get(key);
    if (t) clearTimeout(t);
    this.timers.delete(key);
    const db = this.db;
    if (!db) return;
    if (this.inflight.has(key)) {
      // a write for this doc is still running; come back after it
      this.markDirty(...this.kindOf(key));
      return;
    }
    let doc = this.serialize(key);
    if (doc && key.startsWith(`${CLOUD_DOCS.projects}/`)) {
      // near the size cap: keep less history (activity, undo log, deleted nodes) before giving up
      const id = key.slice(CLOUD_DOCS.projects.length + 1);
      for (let level = 1; level < HISTORY_LEVELS.length && bytes(JSON.stringify(doc)) > MAX_DOC_BYTES; level++) {
        doc = this.server.exportProjectDoc(id, level) as unknown as Record<string, unknown> | null;
        if (!doc) break;
        if (!this.trimNoted.has(key)) {
          this.trimNoted.add(key);
          toast('这个项目的文档快到大小上限了：已自动少存一些活动记录和撤销记录，任务数据不受影响。', 'ok', 8000);
        }
      }
    }
    if (doc && key.startsWith(`${CLOUD_DOCS.projects}/`) && bytes(JSON.stringify(doc)) > MAX_DOC_BYTES) {
      this.hasError = true;
      setCloudStatus({ state: 'error', message: chineseError('project_too_large', null) });
      if (!this.tooLargeWarned.has(key)) {
        this.tooLargeWarned.add(key);
        toast(chineseError('project_too_large', null), 'error');
      }
      return;
    }
    this.tooLargeWarned.delete(key);
    const body = doc ? this.bodyOf(doc) : '';
    if (doc && this.lastBody.get(key) === body) {
      this.refreshState();
      return;
    }
    this.inflight.add(key);
    this.refreshState();
    let retried = false;
    for (;;) {
      try {
        if (doc) await db.doc(key).set(doc);
        else await db.doc(key).delete();
        if (doc) this.remember(key, doc);
        else {
          this.known.delete(key);
          this.lastBody.delete(key);
        }
        this.hasError = false;
        setCloudStatus({ savedAt: new Date().toISOString(), message: undefined });
        break;
      } catch (e) {
        const code = errCode(e);
        if (code === 'unavailable' && !retried) {
          retried = true;
          await sleep(500 + Math.random() * 1000);
          continue;
        }
        this.hasError = true;
        setCloudStatus({ state: 'error', message: chineseError(code, e) });
        console.warn('cloud: write failed', key, e);
        if (code === 'revoked' || code === 'not_granted' || code === 'capability_disabled' || code === 'capability_removed') this.db = null;
        break;
      }
    }
    this.inflight.delete(key);
    this.refreshState();
  }

  private kindOf(key: DocKey): [DirtyKind, string] {
    if (key === CLOUD_DOCS.account) return ['account', 'account'];
    if (key === CLOUD_DOCS.contacts) return ['contacts', 'contacts'];
    const [col, id] = key.split('/') as [string, string];
    return [col === CLOUD_DOCS.projects ? 'project' : col === CLOUD_DOCS.comments ? 'comments' : col === CLOUD_DOCS.library ? 'library' : 'chat', id];
  }

  // ----- digests (derived; best effort, never an error state) -----

  /** Ask for a rebuild of one project's digest ('*' = all of them); `digest/now` always follows. */
  scheduleDigest(projectId?: string): void {
    if (!this.db || this.local) return;
    if (projectId) this.digestDirty.add(projectId);
    this.digestDirty.add('now');
    if (this.digestTimer) clearTimeout(this.digestTimer);
    this.digestTimer = setTimeout(() => void this.flushDigests(), DIGEST_DEBOUNCE_MS);
  }

  async flushDigests(): Promise<void> {
    if (this.digestTimer) clearTimeout(this.digestTimer);
    this.digestTimer = null;
    const db = this.db;
    if (!db || this.local || !this.digestDirty.size) return;
    if (this.digestBusy) {
      this.digestTimer = setTimeout(() => void this.flushDigests(), DIGEST_DEBOUNCE_MS);
      return;
    }
    this.digestBusy = true;
    const dirty = this.digestDirty;
    this.digestDirty = new Set();
    try {
      const live = new Set(this.server.projectIds());
      const ids = dirty.has('*') ? [...live] : [...dirty].filter((x) => x !== 'now' && x !== '*');
      for (const id of ids) {
        const digest = this.server.exportProjectDigest(id);
        if (!digest) continue;
        if (this.digestHashes.get(id) === digest.hash) continue;
        await db.doc(`${CLOUD_DOCS.digest}/${id}`).set(digest as unknown as Record<string, unknown>);
        this.digestHashes.set(id, digest.hash);
      }
      // digests of projects that no longer exist
      for (const id of [...this.digestHashes.keys()]) {
        if (id === 'now' || live.has(id)) continue;
        await db.doc(`${CLOUD_DOCS.digest}/${id}`).delete();
        this.digestHashes.delete(id);
      }
      const now = this.server.exportNowDigest();
      if (this.digestHashes.get('now') !== now.hash) {
        await db.doc(CLOUD_DOCS.digestNow).set(now as unknown as Record<string, unknown>);
        this.digestHashes.set('now', now.hash);
      }
    } catch (e) {
      console.warn('cloud: digest write failed', e);
      // try again with the next change rather than in a loop
      for (const x of dirty) this.digestDirty.add(x);
    } finally {
      this.digestBusy = false;
    }
  }

  // ----- inbox: requests from Claude sessions outside the page -----

  private async processInbox(docs: DocumentSnapshot[]): Promise<void> {
    if (this.inboxBusy) {
      this.inboxLatest = docs;
      return;
    }
    const db = this.db;
    if (!db) return;
    this.inboxBusy = true;
    const queued = (d: Record<string, unknown> | undefined) => !!d && (d.status === undefined || d.status === null || d.status === 'queued');
    let applied = 0;
    let pending = 0;
    let failed = 0;
    const touched = new Set<string>();
    try {
      const todo = docs
        .filter((d) => d.exists && queued(d.data()) && !this.inboxDone.has(d.id))
        .sort((a, b) => String(a.data()?.createdAt ?? '').localeCompare(String(b.data()?.createdAt ?? '')));
      for (const d of todo) {
        this.inboxDone.add(d.id);
        const ref = db.doc(`${CLOUD_DOCS.inbox}/${d.id}`);
        // another open page may have taken it a moment ago
        const fresh = await ref.get();
        const data = thaw(fresh.data());
        if (!fresh.exists || !queued(data)) continue;
        const now = new Date().toISOString();
        const req: InboxRequest = { id: d.id, from: String(data!.from ?? 'claude'), ...(typeof data!.note === 'string' ? { note: data!.note } : {}), ops: Array.isArray(data!.ops) ? (data!.ops as InboxRequest['ops']) : [], createdAt: String(data!.createdAt ?? now), updatedAt: now };
        const out = this.server.applyInbox(req);
        for (const r of out.results ?? []) {
          if (!r.ok) failed++;
          else if (r.status === 'pending') pending++;
          else applied++;
          if (r.projectId) touched.add(r.projectId);
        }
        // the plans first, then the receipt: a request is never marked done before its edits are stored
        await this.flushPending();
        await ref.set(out as unknown as Record<string, unknown>);
      }
      // receipts older than the keep window
      const cutoff = new Date(Date.now() - INBOX_KEEP_DAYS * 86_400_000).toISOString();
      for (const d of docs.filter((x) => x.exists && !queued(x.data()) && String(x.data()?.appliedAt ?? x.data()?.updatedAt ?? '9') < cutoff).slice(0, 20)) {
        await db.doc(`${CLOUD_DOCS.inbox}/${d.id}`).delete();
      }
    } catch (e) {
      console.warn('cloud: inbox processing failed', e);
    } finally {
      this.inboxBusy = false;
    }
    if (applied + pending + failed > 0) {
      const parts = [applied ? `已生效 ${applied} 项` : '', pending ? `${pending} 项进了待确认` : '', failed ? `${failed} 项没做成` : ''].filter(Boolean);
      toast(`Claude 送来的改动：${parts.join('，')}`, failed ? 'error' : 'ok', 8000);
      for (const id of touched) this.notifyProject(id, false);
    }
    const again = this.inboxLatest;
    this.inboxLatest = null;
    if (again) void this.processInbox(again);
  }

  /** Write every debounced document now and wait for the writes. */
  private async flushPending(): Promise<void> {
    for (let i = 0; i < 3 && (this.timers.size || this.inflight.size); i++) {
      await Promise.all([...this.timers.keys()].map((k) => this.flush(k)));
      if (this.inflight.size) await sleep(120);
    }
  }

  private refreshState(): void {
    if (!this.db || !this.booted) return;
    if (this.hasError) return; // sticky until the next successful write
    const busy = this.timers.size > 0 || this.inflight.size > 0;
    const cur = useCloudStatus.getState().state;
    const next = busy ? 'saving' : this.local ? 'local' : 'ready';
    if (cur !== next) setCloudStatus({ state: next });
  }

  /** Best effort: write everything that is still debounced (page hidden / unloading). */
  flushAll(): void {
    for (const key of [...this.timers.keys()]) void this.flush(key);
  }

  private installFlushHooks(): void {
    const onHide = () => {
      if (document.visibilityState === 'hidden') this.flushAll();
    };
    document.addEventListener('visibilitychange', onHide);
    window.addEventListener('pagehide', () => this.flushAll());
  }
}

let persister: CloudPersister | null = null;

/** Start persistence for the server; resolves once the in-memory state is loaded (or offline). */
export function bootCloudPersistence(server: DemoServer): Promise<void> {
  persister = new CloudPersister(server);
  return persister.boot();
}

export function cloudPersister(): CloudPersister | null {
  return persister;
}
