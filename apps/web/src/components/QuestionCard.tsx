import { useState } from 'react';
import type { QuestionEntry } from '../api/types';
import { relTime } from '../lib/util';

/**
 * A question Claude left for the owner (今天 →「等我回复」): the node it is about, the question, and an
 * answer box. Answering closes the question; 「不用回了」closes it without an answer.
 */
export function QuestionCard({ q, onReply, onResolve, onOpen, phone }: { q: QuestionEntry; onReply: (text: string) => Promise<void> | void; onResolve: () => Promise<void> | void; onOpen: () => void; phone?: boolean }) {
  const [text, setText] = useState('');
  const [busy, setBusy] = useState(false);
  const send = async () => {
    const body = text.trim();
    if (!body || busy) return;
    setBusy(true);
    try {
      await onReply(body);
      setText('');
    } finally {
      setBusy(false);
    }
  };
  return (
    <div className={`question-card${phone ? ' phone' : ''}`} data-testid={`question-${q.comment.id}`}>
      <button type="button" className="q-meta" onClick={onOpen} title="打开这个节点">
        {q.comment.author === 'claude' ? 'Claude 问' : '自动提问'} · {q.nodeTitle || '（无标题）'}
        <span className="faint"> · {q.projectName} · {relTime(q.comment.createdAt)}</span>
      </button>
      <div className="q-body">{q.comment.body}</div>
      <div className="q-reply">
        <textarea
          className={phone ? 'ph-desc q-input' : 'textarea q-input'}
          value={text}
          onChange={(e) => setText(e.target.value)}
          onKeyDown={(e) => {
            if (e.key === 'Enter' && (e.metaKey || e.ctrlKey)) void send();
          }}
          placeholder="写下你的决定…"
          aria-label="回复"
          data-testid={`question-input-${q.comment.id}`}
        />
        <div className="q-actions">
          <button type="button" className={phone ? 'ph-btn primary' : 'btn sm primary'} onClick={() => void send()} disabled={!text.trim() || busy} data-testid={`question-send-${q.comment.id}`}>
            回复
          </button>
          <button type="button" className={phone ? 'ph-btn secondary' : 'btn sm'} onClick={() => void onResolve()} disabled={busy}>
            不用回了
          </button>
        </div>
      </div>
    </div>
  );
}
