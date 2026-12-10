/**
 * The goal sheet of a node — what the tree alone does not say: whether it is the thing to do now,
 * what "done" means, where it stands, its KPIs, where the work lives, and the conversation about it.
 * Shared by the desktop sidebar and the phone node page (`phone` only switches the class names).
 */
import { useEffect, useMemo, useState } from 'react';
import { useNavigate } from 'react-router-dom';
import { MAX_LINKS, MAX_METRICS, metricRatio, recordMetric, removeMetric, threadOf } from '@tsai-mind/core';
import type { LibraryEntry, LibraryType, Metric, NodeComment, NodeLink, NodePatch, TNode } from '@tsai-mind/core';
import { api, errorMessage } from '../api/client';
import { LIBRARY_CHANGED_EVENT } from '../lib/cloud';
import { useProject } from '../state/project';
import { copyText, fmtDate, isWebLink, metricLabel, relTime, today } from '../lib/util';
import { toast } from '../state/toast';

type Patch = (p: NodePatch) => void;

/** ★ 现在该做 / ∞ 常驻目标 */
export function FlagsRow({ node, onPatch, phone }: { node: TNode; onPatch: Patch; phone?: boolean }) {
  return (
    <div className={`flags${phone ? ' phone' : ''}`} data-testid="flags">
      <button type="button" className={`flag focus${node.focus ? ' on' : ''}`} aria-pressed={!!node.focus} onClick={() => onPatch({ focus: !node.focus })} title="标出来的任务会排在「今天」的最上面" data-testid="flag-focus">
        ★ 现在该做
      </button>
      <button
        type="button"
        className={`flag standing${node.standing ? ' on' : ''}`}
        aria-pressed={!!node.standing}
        onClick={() => onPatch({ standing: !node.standing })}
        title="长期进行、不会完成的目标：不计入上级的进度，用来挂例行和自动产生的任务"
        data-testid="flag-standing"
      >
        ∞ 常驻目标
      </button>
    </div>
  );
}

/** 完成标准 + 现状, each saved when the field loses focus. */
export function SheetText({ node, onPatch, phone }: { node: TNode; onPatch: Patch; phone?: boolean }) {
  const [criteria, setCriteria] = useState(node.doneCriteria ?? '');
  const [state, setState] = useState(node.currentState ?? '');
  useEffect(() => setCriteria(node.doneCriteria ?? ''), [node.id, node.doneCriteria]);
  useEffect(() => setState(node.currentState ?? ''), [node.id, node.currentState]);
  const area = phone ? 'ph-desc sheet' : 'textarea sheet';
  return (
    <div className={`sheet-text${phone ? ' phone' : ''}`}>
      <label className="field" style={{ margin: 0 }}>
        <span>
          现状
          {node.currentState?.trim() && node.currentStateAt ? (
            <span className="note" title={node.currentStateAt} data-testid="state-at">
              {' '}
              更新于 {relTime(node.currentStateAt)}
            </span>
          ) : null}
        </span>
        <textarea className={area} value={state} onChange={(e) => setState(e.target.value)} onBlur={() => state !== (node.currentState ?? '') && onPatch({ currentState: state })} placeholder="现在进行到哪了、卡在哪" aria-label="现状" data-testid="state-input" />
      </label>
      <label className="field" style={{ margin: 0 }}>
        <span>完成标准</span>
        <textarea className={area} value={criteria} onChange={(e) => setCriteria(e.target.value)} onBlur={() => criteria !== (node.doneCriteria ?? '') && onPatch({ doneCriteria: criteria })} placeholder="做到什么算完成，一行一条" aria-label="完成标准" data-testid="criteria-input" />
      </label>
    </div>
  );
}

/** A tiny line of the metric's history (nothing with fewer than two points). */
export function Sparkline({ history, width = 64, height = 18 }: { history: Metric['history']; width?: number; height?: number }) {
  if (history.length < 2) return null;
  const vals = history.map((h) => h.value);
  const min = Math.min(...vals);
  const max = Math.max(...vals);
  const span = max - min || 1;
  const pts = vals.map((v, i) => `${((i / (vals.length - 1)) * (width - 2) + 1).toFixed(1)},${(height - 2 - ((v - min) / span) * (height - 4)).toFixed(1)}`).join(' ');
  return (
    <svg width={width} height={height} viewBox={`0 0 ${width} ${height}`} className="spark" aria-hidden>
      <polyline points={pts} fill="none" stroke="var(--ink-2)" strokeWidth={1.5} strokeLinejoin="round" strokeLinecap="round" />
    </svg>
  );
}

/** value / target as a thin bar; over 100% the bar is simply full. */
export function MetricBar({ metric }: { metric: Pick<Metric, 'value' | 'target'> }) {
  const r = metricRatio(metric);
  if (r === null) return null;
  const pct = Math.max(0, Math.min(1, r)) * 100;
  return (
    <span className="metric-bar" title={`${Math.round(r * 100)}%`}>
      <i style={{ width: `${pct}%` }} />
    </span>
  );
}

export function MetricsBlock({ node, onPatch, phone }: { node: TNode; onPatch: Patch; phone?: boolean }) {
  const metrics = node.metrics ?? [];
  const [adding, setAdding] = useState(false);
  const [name, setName] = useState('');
  const [target, setTarget] = useState('');
  const [unit, setUnit] = useState('');
  const [drafts, setDrafts] = useState<Record<string, string>>({});
  useEffect(() => {
    setDrafts({});
    setAdding(false);
  }, [node.id]);
  const ctx = () => ({ now: new Date().toISOString(), today: today(), newId: () => crypto.randomUUID() });

  const record = (m: Metric) => {
    const raw = drafts[m.id];
    if (raw === undefined) return;
    setDrafts((d) => {
      const { [m.id]: _gone, ...rest } = d;
      void _gone;
      return rest;
    });
    const v = raw.trim() === '' ? null : Number(raw.replace(/,/g, ''));
    if (v !== null && !Number.isFinite(v)) {
      toast('指标的值要填数字', 'error');
      return;
    }
    if (v === m.value) return;
    onPatch({ metrics: recordMetric(metrics, { id: m.id, value: v }, ctx()) });
  };
  const add = () => {
    const n = name.trim();
    if (!n) return;
    const t = target.trim() === '' ? null : Number(target.replace(/,/g, ''));
    if (t !== null && !Number.isFinite(t)) {
      toast('目标值要填数字', 'error');
      return;
    }
    try {
      onPatch({ metrics: recordMetric(metrics, { name: n, target: t, unit: unit.trim() || null }, ctx()) });
      setName('');
      setTarget('');
      setUnit('');
      setAdding(false);
    } catch (e) {
      toast((e as Error).message, 'error');
    }
  };

  return (
    <div className={`metrics${phone ? ' phone' : ''}`} data-testid="metrics">
      {metrics.map((m) => (
        <div className="metric" key={m.id} data-metric={m.name}>
          <div className="metric-head">
            <span className="metric-name" title={m.name}>
              {m.name}
            </span>
            <Sparkline history={m.history} />
            <button type="button" className="lock" title="删除这个指标" aria-label={`删除指标 ${m.name}`} onClick={() => onPatch({ metrics: removeMetric(metrics, m.id) })}>
              ×
            </button>
          </div>
          <div className="metric-row">
            <input
              className="input mono metric-value"
              inputMode="decimal"
              value={drafts[m.id] ?? (m.value == null ? '' : String(m.value))}
              onChange={(e) => setDrafts((d) => ({ ...d, [m.id]: e.target.value }))}
              onBlur={() => record(m)}
              onKeyDown={(e) => e.key === 'Enter' && (e.target as HTMLInputElement).blur()}
              placeholder="现在的值"
              aria-label={`${m.name} 的值`}
            />
            <span className="note mono">{m.target != null ? `/ ${metricLabel({ value: m.target, target: null, unit: m.unit })}` : (m.unit ?? '')}</span>
            <MetricBar metric={m} />
          </div>
          {m.updatedAt ? <div className="note">更新于 {relTime(m.updatedAt)}</div> : null}
        </div>
      ))}
      {adding ? (
        <div className="metric-add">
          <input className="input" value={name} onChange={(e) => setName(e.target.value)} placeholder="指标名，如 月销量" aria-label="指标名" autoFocus onKeyDown={(e) => e.key === 'Enter' && add()} />
          <input className="input mono" inputMode="decimal" value={target} onChange={(e) => setTarget(e.target.value)} placeholder="目标值" aria-label="目标值" onKeyDown={(e) => e.key === 'Enter' && add()} />
          <input className="input" value={unit} onChange={(e) => setUnit(e.target.value)} placeholder="单位" aria-label="单位" onKeyDown={(e) => e.key === 'Enter' && add()} />
          <button type="button" className="btn sm primary" onClick={add} disabled={!name.trim()}>
            添加
          </button>
          <button type="button" className="btn sm" onClick={() => setAdding(false)}>
            取消
          </button>
        </div>
      ) : metrics.length < MAX_METRICS ? (
        <button type="button" className="lock add" onClick={() => setAdding(true)} data-testid="metric-add">
          ＋ 添加指标
        </button>
      ) : null}
    </div>
  );
}

export function LinksBlock({ node, onPatch, phone }: { node: TNode; onPatch: Patch; phone?: boolean }) {
  const links = node.links ?? [];
  const [adding, setAdding] = useState(false);
  const [title, setTitle] = useState('');
  const [href, setHref] = useState('');
  useEffect(() => setAdding(false), [node.id]);
  const add = () => {
    const h = href.trim();
    if (!h) return;
    const next: NodeLink[] = links.some((l) => l.href === h) ? links.map((l) => (l.href === h ? { title: title.trim() || l.title, href: h } : l)) : [...links, { title: title.trim(), href: h }];
    onPatch({ links: next });
    setTitle('');
    setHref('');
    setAdding(false);
  };
  const copy = async (text: string) => {
    toast((await copyText(text)) ? '已复制路径' : text, 'ok');
  };
  return (
    <div className={`links${phone ? ' phone' : ''}`} data-testid="links">
      {links.map((l) => (
        <div className="link-row" key={l.href}>
          {isWebLink(l.href) ? (
            <a href={l.href} target="_blank" rel="noreferrer noopener" className="link-main" title={l.href}>
              {l.title || l.href}
            </a>
          ) : (
            <button type="button" className="link-main path" title={`${l.href}（点一下复制）`} onClick={() => void copy(l.href)}>
              {l.title ? <span>{l.title}</span> : null}
              <span className="mono">{l.href}</span>
            </button>
          )}
          <button type="button" className="lock" title="移除" aria-label={`移除 ${l.title || l.href}`} onClick={() => onPatch({ links: links.filter((x) => x.href !== l.href) })}>
            ×
          </button>
        </div>
      ))}
      {adding ? (
        <div className="link-add">
          <input className="input" value={title} onChange={(e) => setTitle(e.target.value)} placeholder="名称，如 方案 PPT" aria-label="成果物名称" autoFocus onKeyDown={(e) => e.key === 'Enter' && add()} />
          <input className="input mono" value={href} onChange={(e) => setHref(e.target.value)} placeholder="https://… 或本地文件夹路径" aria-label="链接或路径" onKeyDown={(e) => e.key === 'Enter' && add()} />
          <button type="button" className="btn sm primary" onClick={add} disabled={!href.trim()}>
            添加
          </button>
          <button type="button" className="btn sm" onClick={() => setAdding(false)}>
            取消
          </button>
        </div>
      ) : links.length < MAX_LINKS ? (
        <button type="button" className="lock add" onClick={() => setAdding(true)} data-testid="link-add">
          ＋ 添加成果物或文件夹
        </button>
      ) : null}
    </div>
  );
}

const AUTHOR_LABEL: Record<string, string> = { user: '我', claude: 'Claude', system: '自动' };

/** One comment as it reads in a thread; also used by the 等我回复 cards. */
export function CommentBody({ c }: { c: NodeComment }) {
  return (
    <div className="cm-body" data-testid={`comment-${c.id}`}>
      {c.body}
    </div>
  );
}

/** The thread of one node and a composer. */
export function CommentsBlock({ node, phone }: { node: TNode; phone?: boolean }) {
  const all = useProject((s) => s.comments);
  const addComment = useProject((s) => s.addComment);
  const resolveComment = useProject((s) => s.resolveComment);
  const deleteComment = useProject((s) => s.deleteComment);
  const thread = useMemo(() => threadOf(all, node.id), [all, node.id]);
  const [text, setText] = useState('');
  const [forClaude, setForClaude] = useState(false);
  const [replyTo, setReplyTo] = useState<string | null>(null);
  const [confirmDelete, setConfirmDelete] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  useEffect(() => {
    setText('');
    setReplyTo(null);
    setForClaude(false);
    setConfirmDelete(null);
  }, [node.id]);
  const target = replyTo ? thread.find((c) => c.id === replyTo) : undefined;

  const send = async () => {
    const body = text.trim();
    if (!body || busy) return;
    setBusy(true);
    const ok = await addComment(node.id, body, { needsReply: !replyTo && forClaude, replyTo });
    setBusy(false);
    if (ok) {
      setText('');
      setReplyTo(null);
      setForClaude(false);
    }
  };

  return (
    <div className={`comments${phone ? ' phone' : ''}`} data-testid="comments">
      {thread.length === 0 ? <div className="note">还没有评论。要 Claude 接手的事，写在这里并勾上「交给 Claude」。</div> : null}
      {thread.map((c) => {
        const open = c.needsReply && !c.resolvedAt;
        const asksMe = open && c.author !== 'user';
        return (
          <div className={`cm${c.replyTo ? ' reply' : ''}${asksMe ? ' asks' : ''}`} key={c.id}>
            <div className="cm-head">
              <span className={`cm-who${c.author === 'claude' ? ' claude' : ''}`}>{AUTHOR_LABEL[c.author] ?? c.author}</span>
              <span className="note" title={c.createdAt}>
                {relTime(c.createdAt)}
              </span>
              {asksMe ? <span className="cm-tag ask">等我回复</span> : null}
              {open && c.author === 'user' ? <span className="cm-tag">已交给 Claude</span> : null}
              {c.needsReply && c.resolvedAt ? <span className="note">已结</span> : null}
            </div>
            <CommentBody c={c} />
            <div className="cm-actions">
              {!c.replyTo ? (
                <button type="button" className="lock" onClick={() => setReplyTo(c.id)}>
                  回复
                </button>
              ) : null}
              {open ? (
                <button type="button" className="lock" onClick={() => void resolveComment(c.id)}>
                  结掉
                </button>
              ) : null}
              {confirmDelete === c.id ? (
                <>
                  <button type="button" className="lock red" onClick={() => void deleteComment(c.id).then(() => setConfirmDelete(null))}>
                    确认删除
                  </button>
                  <button type="button" className="lock" onClick={() => setConfirmDelete(null)}>
                    取消
                  </button>
                </>
              ) : (
                <button type="button" className="lock" onClick={() => setConfirmDelete(c.id)}>
                  删除
                </button>
              )}
            </div>
          </div>
        );
      })}
      <div className="cm-compose">
        {target ? (
          <div className="note cm-replying">
            回复{target.author === 'user' ? '自己' : ` ${AUTHOR_LABEL[target.author] ?? ''}`}：{target.body.length > 28 ? `${target.body.slice(0, 28)}…` : target.body}{' '}
            <button type="button" className="lock" onClick={() => setReplyTo(null)}>
              取消
            </button>
          </div>
        ) : null}
        <textarea
          className={phone ? 'ph-desc cm-input' : 'textarea cm-input'}
          value={text}
          onChange={(e) => setText(e.target.value)}
          onKeyDown={(e) => {
            if (e.key === 'Enter' && (e.metaKey || e.ctrlKey)) void send();
          }}
          placeholder={target ? '写回复…' : '写评论，或交代一件事…'}
          aria-label="评论"
          data-testid="comment-input"
        />
        <div className="cm-send">
          {!replyTo ? (
            <label className="cm-check" title="勾上后，Claude 下次读 Tsai Mind 时会看到并处理这条">
              <input type="checkbox" checked={forClaude} onChange={(e) => setForClaude(e.target.checked)} data-testid="comment-for-claude" /> 交给 Claude
            </label>
          ) : (
            <span />
          )}
          <button type="button" className="btn sm primary" onClick={() => void send()} disabled={!text.trim() || busy} data-testid="comment-send">
            发送
          </button>
        </div>
      </div>
    </div>
  );
}

/** Knowledge and minutes filed under a node, and the way to add one. */
export function LibraryLinks({ node, phone }: { node: TNode; phone?: boolean }) {
  const nav = useNavigate();
  const [entries, setEntries] = useState<LibraryEntry[]>([]);
  useEffect(() => {
    let off = false;
    const load = () =>
      api
        .listLibrary({ nodeId: node.id })
        .then((list) => !off && setEntries(list))
        .catch(() => undefined);
    void load();
    window.addEventListener(LIBRARY_CHANGED_EVENT, load);
    return () => {
      off = true;
      window.removeEventListener(LIBRARY_CHANGED_EVENT, load);
    };
  }, [node.id]);
  const create = async (type: LibraryType) => {
    try {
      const e = await api.createLibraryEntry(type === 'minutes' ? { type, title: `${fmtDate(today())} ${node.title || '会议'}`, date: today(), nodeId: node.id } : { type, title: `${node.title || '知识'}：`, nodeId: node.id });
      nav(`/library/${e.id}`);
    } catch (e) {
      toast(`新建失败：${errorMessage(e)}`, 'error');
    }
  };
  return (
    <div className={`lib-links${phone ? ' phone' : ''}`} data-testid="lib-links">
      {entries.map((e) => (
        <button key={e.id} type="button" className="link-main lib" onClick={() => nav(`/library/${e.id}`)} title={e.title}>
          <span className="note">{e.type === 'minutes' ? '纪要' : '知识'}</span> {e.title}
          {e.date ? <span className="note mono"> {fmtDate(e.date)}</span> : null}
        </button>
      ))}
      <div className="lib-links-add">
        <button type="button" className="lock add" onClick={() => void create('knowledge')} data-testid="lib-add-knowledge">
          ＋ 记一条知识
        </button>
        <button type="button" className="lock add" onClick={() => void create('minutes')} data-testid="lib-add-minutes">
          ＋ 记纪要
        </button>
      </div>
    </div>
  );
}

/** "12/18" plus how late it is, for rows that may have no due date. */
export function dueNote(due: string | null | undefined, daysOverdue: number): string {
  if (!due) return '';
  return daysOverdue > 0 ? `${fmtDate(due)} · 逾期 ${daysOverdue} 天` : fmtDate(due);
}
