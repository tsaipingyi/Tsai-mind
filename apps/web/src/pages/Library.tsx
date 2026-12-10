import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { useNavigate, useParams, useSearchParams } from 'react-router-dom';
import type { LibraryEntry, LibraryType } from '@tsai-mind/core';
import { api, errorMessage } from '../api/client';
import type { MetricRow } from '../api/types';
import { toast } from '../state/toast';
import { LIBRARY_BODY_MAX, fmtDate, metricLabel, relTime, today } from '../lib/util';
import { useIsPhone } from '../lib/useIsPhone';
import { LIBRARY_CHANGED_EVENT, PROJECT_CHANGED_EVENT } from '../lib/cloud';
import { BackChevron, LargeTitle } from '../components/phone';
import { CloudStatusPill } from '../components/Layout';
import { MetricBar, Sparkline } from '../editor/SheetBlocks';

type Tab = LibraryType | 'metrics';
const TABS: { id: Tab; label: string }[] = [
  { id: 'knowledge', label: '知识' },
  { id: 'minutes', label: '纪要' },
  { id: 'metrics', label: '指标' },
];
const EMPTY: Record<LibraryType, string> = {
  knowledge: '还没有知识条目。确定下来的结论、规则和做法记在这里，Claude 干活前会先查。',
  minutes: '还没有会议纪要。',
};

/**
 * 资料库: confirmed knowledge, meeting minutes, and every KPI across the projects. Knowledge and
 * minutes are documents of their own (not nodes), so long text does not weigh on a project.
 */
export function LibraryPage() {
  const phone = useIsPhone();
  const { id } = useParams();
  const [params, setParams] = useSearchParams();
  const nav = useNavigate();
  const tabParam = params.get('tab');
  const [tab, setTabState] = useState<Tab>(tabParam === 'minutes' || tabParam === 'metrics' ? tabParam : 'knowledge');
  const [q, setQ] = useState('');
  const [entries, setEntries] = useState<LibraryEntry[] | null>(null);
  const [metrics, setMetrics] = useState<MetricRow[]>([]);
  const [err, setErr] = useState<string | null>(null);

  const load = useCallback(async () => {
    try {
      const [all, m] = await Promise.all([api.listLibrary(), api.listMetrics().catch(() => [] as MetricRow[])]);
      setEntries(all);
      setMetrics(m);
      setErr(null);
    } catch (e) {
      setErr(errorMessage(e));
    }
  }, []);
  useEffect(() => {
    void load();
  }, [load]);
  useEffect(() => {
    const again = () => void load();
    window.addEventListener(LIBRARY_CHANGED_EVENT, again);
    window.addEventListener(PROJECT_CHANGED_EVENT, again);
    return () => {
      window.removeEventListener(LIBRARY_CHANGED_EVENT, again);
      window.removeEventListener(PROJECT_CHANGED_EVENT, again);
    };
  }, [load]);

  const selected = useMemo(() => entries?.find((e) => e.id === id) ?? null, [entries, id]);
  // a deep link to an entry opens its tab
  useEffect(() => {
    if (selected && tab !== selected.type) setTabState(selected.type);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [selected?.id]);

  const setTab = (t: Tab) => {
    setTabState(t);
    if (id) nav(`/library?tab=${t}`, { replace: true });
    else setParams(t === 'knowledge' ? {} : { tab: t }, { replace: true });
  };

  const list = useMemo(() => {
    if (tab === 'metrics') return [];
    const needle = q.trim().toLowerCase();
    return (entries ?? []).filter((e) => e.type === tab).filter((e) => !needle || e.title.toLowerCase().includes(needle) || e.body.toLowerCase().includes(needle) || e.tags.some((t) => t.toLowerCase().includes(needle)) || e.people.toLowerCase().includes(needle));
  }, [entries, tab, q]);

  const create = async () => {
    if (tab === 'metrics') return;
    try {
      const e = await api.createLibraryEntry(tab === 'minutes' ? { type: 'minutes', title: `${fmtDate(today())} 会议`, date: today() } : { type: 'knowledge', title: '新的知识' });
      await load();
      nav(`/library/${e.id}`);
    } catch (e) {
      toast(`新建失败：${errorMessage(e)}`, 'error');
    }
  };

  const onSaved = (e: LibraryEntry) => setEntries((cur) => (cur ? cur.map((x) => (x.id === e.id ? e : x)) : cur));
  const onDeleted = (entryId: string) => {
    setEntries((cur) => (cur ? cur.filter((x) => x.id !== entryId) : cur));
    nav(`/library${tab === 'knowledge' ? '' : `?tab=${tab}`}`, { replace: true });
  };

  const tabs = (
    <div className="lib-tabs" role="tablist">
      {TABS.map((t) => (
        <button key={t.id} type="button" role="tab" aria-selected={tab === t.id} className={`lib-tab${tab === t.id ? ' active' : ''}`} onClick={() => setTab(t.id)} data-testid={`lib-tab-${t.id}`}>
          {t.label}
          <span className="count">{t.id === 'metrics' ? metrics.length : (entries ?? []).filter((e) => e.type === t.id).length}</span>
        </button>
      ))}
    </div>
  );

  const rows =
    tab === 'metrics' ? (
      <MetricsTable rows={metrics} onOpen={(r) => nav(phone ? `/projects/${r.projectId}/node/${r.nodeId}` : `/projects/${r.projectId}?node=${r.nodeId}`)} />
    ) : entries === null ? (
      <div className="faint">加载中…</div>
    ) : list.length === 0 ? (
      <div className="empty">{q.trim() ? '没有匹配的条目。' : EMPTY[tab]}</div>
    ) : (
      <div className="lib-list" data-testid="lib-list">
        {list.map((e) => (
          <button key={e.id} type="button" className={`lib-row${e.id === id ? ' active' : ''}`} onClick={() => nav(`/library/${e.id}`)} data-testid={`lib-row-${e.id}`}>
            <span className="lib-row-title">{e.title}</span>
            <span className="lib-row-sub">
              {[e.date ? fmtDate(e.date) : '', e.people, e.tags.join(' · '), e.source === 'claude' ? '经 Claude' : ''].filter(Boolean).join(' · ') || relTime(e.updatedAt)}
            </span>
            {e.body.trim() ? <span className="lib-row-body">{e.body.trim().split('\n')[0]}</span> : null}
          </button>
        ))}
      </div>
    );

  const tools =
    tab === 'metrics' ? null : (
      <div className="lib-tools">
        <input className="input" value={q} onChange={(e) => setQ(e.target.value)} placeholder={tab === 'minutes' ? '搜纪要：标题、正文、参会人' : '搜知识：标题、正文、标签'} aria-label="搜索资料库" />
        <button type="button" className="btn primary" onClick={() => void create()} data-testid="lib-new">
          新建{tab === 'minutes' ? '纪要' : '知识'}
        </button>
      </div>
    );

  if (phone) {
    if (selected)
      return (
        <div className="ph-page lib-phone" data-testid="phone-library-entry">
          <div className="ph-title-row">
            <BackChevron onClick={() => nav(`/library${selected.type === 'knowledge' ? '' : `?tab=${selected.type}`}`)} testId="lib-back" />
            <div className="ph-crumb ellipsis">{selected.type === 'minutes' ? '纪要' : '知识'}</div>
            <CloudStatusPill />
          </div>
          <EntryEditor key={selected.id} entry={selected} onSaved={onSaved} onDeleted={onDeleted} phone />
        </div>
      );
    return (
      <div className="ph-page lib-phone" data-testid="phone-library">
        <LargeTitle title="资料" right={<CloudStatusPill />} />
        {tabs}
        {err ? <div className="red">{err}</div> : null}
        {tools}
        {rows}
      </div>
    );
  }

  return (
    <div className="page lib" data-testid="library">
      <div className="lib-head">
        <h1>资料库</h1>
        {tabs}
      </div>
      {err ? <div className="red">{err}</div> : null}
      {tab === 'metrics' ? (
        rows
      ) : (
        <div className="lib-body">
          <div className="lib-side">
            {tools}
            {rows}
          </div>
          <div className="lib-main">{selected ? <EntryEditor key={selected.id} entry={selected} onSaved={onSaved} onDeleted={onDeleted} /> : <div className="empty-side">{entries && entries.some((e) => e.type === tab) ? '选一条查看或修改' : EMPTY[tab]}</div>}</div>
        </div>
      )}
    </div>
  );
}

function MetricsTable({ rows, onOpen }: { rows: MetricRow[]; onOpen: (r: MetricRow) => void }) {
  if (!rows.length) return <div className="empty">还没有指标。在任意节点的详情里「添加指标」，这里会汇总所有项目的指标。</div>;
  return (
    <table className="lib-metrics" data-testid="lib-metrics">
      <thead>
        <tr>
          <th>指标</th>
          <th>现在 / 目标</th>
          <th>达成</th>
          <th>走势</th>
          <th>更新</th>
          <th>所在节点</th>
        </tr>
      </thead>
      <tbody>
        {rows.map((r) => (
          <tr key={`${r.nodeId}:${r.metric.id}`}>
            <td className="name">{r.metric.name}</td>
            <td className="mono">{metricLabel(r.metric)}</td>
            <td>
              <MetricBar metric={r.metric} />
            </td>
            <td>
              <Sparkline history={r.metric.history} width={84} />
            </td>
            <td className="faint">{r.metric.updatedAt ? relTime(r.metric.updatedAt) : '—'}</td>
            <td>
              <button type="button" className="lock" onClick={() => onOpen(r)} title="打开这个节点">
                {r.projectName} / {r.nodeTitle || '（无标题）'}
              </button>
            </td>
          </tr>
        ))}
      </tbody>
    </table>
  );
}

interface Draft {
  title: string;
  body: string;
  date: string;
  tags: string;
  people: string;
}
const draftOf = (e: LibraryEntry): Draft => ({ title: e.title, body: e.body, date: e.date ?? '', tags: e.tags.join(', '), people: e.people });
const sameDraft = (a: Draft, b: Draft) => a.title === b.title && a.body === b.body && a.date === b.date && a.tags === b.tags && a.people === b.people;
const patchOf = (d: Draft): Partial<LibraryEntry> => ({
  title: d.title.trim() || '（无标题）',
  body: d.body,
  date: d.date || null,
  tags: d.tags
    .split(/[,，]/)
    .map((s) => s.trim())
    .filter(Boolean),
  people: d.people.trim(),
});

function EntryEditor({ entry, onSaved, onDeleted, phone }: { entry: LibraryEntry; onSaved: (e: LibraryEntry) => void; onDeleted: (id: string) => void; phone?: boolean }) {
  const nav = useNavigate();
  const [draft, setDraft] = useState<Draft>(() => draftOf(entry));
  const [saving, setSaving] = useState(false);
  const [confirm, setConfirm] = useState(false);
  const [linked, setLinked] = useState<string | null>(null);
  const saved = useRef<Draft>(draftOf(entry));
  const latest = useRef<Draft>(draft);
  latest.current = draft;
  const dirty = !sameDraft(draft, saved.current);

  // what the entry is filed under (best effort: the node may be gone)
  useEffect(() => {
    let off = false;
    setLinked(null);
    if (!entry.projectId || !entry.nodeId) return;
    api
      .getProject(entry.projectId)
      .then((d) => {
        if (off) return;
        const n = d.nodes.find((x) => x.id === entry.nodeId);
        setLinked(n ? `${d.project.name} / ${n.title || '（无标题）'}` : null);
      })
      .catch(() => undefined);
    return () => {
      off = true;
    };
  }, [entry.projectId, entry.nodeId]);

  const save = useCallback(
    async (d: Draft, quiet = false) => {
      if (sameDraft(d, saved.current)) return;
      setSaving(true);
      try {
        const e = await api.patchLibraryEntry(entry.id, patchOf(d));
        saved.current = d;
        onSaved(e);
        if (!quiet) toast('已保存', 'ok');
      } catch (e) {
        toast(`保存失败：${errorMessage(e)}`, 'error');
      } finally {
        setSaving(false);
      }
    },
    [entry.id, onSaved],
  );
  // leaving the entry (another row, another page) keeps what was typed
  useEffect(
    () => () => {
      const d = latest.current;
      if (!sameDraft(d, saved.current)) void api.patchLibraryEntry(entry.id, patchOf(d)).catch(() => undefined);
    },
    [entry.id],
  );

  const set = <K extends keyof Draft>(k: K, v: Draft[K]) => setDraft((d) => ({ ...d, [k]: v }));
  const remove = async () => {
    try {
      saved.current = latest.current; // nothing to write back for an entry that is going away
      await api.deleteLibraryEntry(entry.id);
      toast('已删除');
      onDeleted(entry.id);
    } catch (e) {
      toast(`删除失败：${errorMessage(e)}`, 'error');
    }
  };

  return (
    <div className={`lib-editor${phone ? ' phone' : ''}`} data-testid="lib-editor">
      <input className={phone ? 'ph-node-title' : 'title-input'} value={draft.title} onChange={(e) => set('title', e.target.value)} onBlur={() => void save(latest.current, true)} placeholder="标题" aria-label="标题" data-testid="lib-title" />
      <div className="lib-fields">
        <label className="field" style={{ margin: 0 }}>
          <span>{entry.type === 'minutes' ? '会议日期' : '确认日期'}</span>
          <input className="input mono" type="date" value={draft.date} onChange={(e) => set('date', e.target.value)} onBlur={() => void save(latest.current, true)} />
        </label>
        {entry.type === 'minutes' ? (
          <label className="field" style={{ margin: 0 }}>
            <span>参会人</span>
            <input className="input" value={draft.people} onChange={(e) => set('people', e.target.value)} onBlur={() => void save(latest.current, true)} placeholder="用顿号或逗号分隔" />
          </label>
        ) : null}
        <label className="field" style={{ margin: 0 }}>
          <span>标签（逗号分隔）</span>
          <input className="input" value={draft.tags} onChange={(e) => set('tags', e.target.value)} onBlur={() => void save(latest.current, true)} />
        </label>
      </div>
      {entry.nodeId && entry.projectId ? (
        <div className="note lib-link">
          归在：
          <button type="button" className="lock" onClick={() => nav(phone ? `/projects/${entry.projectId}/node/${entry.nodeId}` : `/projects/${entry.projectId}?node=${entry.nodeId}`)}>
            {linked ?? '打开关联的节点'}
          </button>
        </div>
      ) : null}
      <textarea
        className={phone ? 'ph-desc lib-body-input' : 'textarea lib-body-input'}
        value={draft.body}
        onChange={(e) => set('body', e.target.value)}
        onBlur={() => void save(latest.current, true)}
        placeholder={entry.type === 'minutes' ? '结论、分歧、待办…（待办可以让 Claude 建成任务）' : '结论、规则、做法…只记已经确定的'}
        aria-label="正文"
        maxLength={Math.max(LIBRARY_BODY_MAX, entry.body.length)}
        data-testid="lib-body"
      />
      <div className="lib-foot">
        <span className="note">
          {saving ? '保存中…' : dirty ? '有未保存的修改' : `更新于 ${relTime(entry.updatedAt)}`}
          {entry.source === 'claude' ? ' · 经 Claude' : ''}
          {draft.body.length >= LIBRARY_BODY_MAX * 0.9 ? ` · 正文快到上限了（${Math.round(LIBRARY_BODY_MAX / 10000)} 万字），再长请拆成几条` : ''}
        </span>
        <span className="spacer" />
        {confirm ? (
          <>
            <button type="button" className="btn sm danger" onClick={() => void remove()} data-testid="lib-delete-confirm">
              确认删除
            </button>
            <button type="button" className="btn sm" onClick={() => setConfirm(false)}>
              取消
            </button>
          </>
        ) : (
          <button type="button" className="btn sm" onClick={() => setConfirm(true)} data-testid="lib-delete">
            删除
          </button>
        )}
        <button type="button" className="btn sm primary" onClick={() => void save(latest.current)} disabled={!dirty || saving} data-testid="lib-save">
          保存
        </button>
      </div>
    </div>
  );
}
