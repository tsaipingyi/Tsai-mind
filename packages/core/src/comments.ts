import type { CommentAuthor, ISOTime, NodeComment } from './types.js';
import { utf8Bytes } from './bytes.js';

/**
 * A project's comments are stored as one document (`comments/<projectId>` in the cloud edition), so
 * their number, the length of each, and the size of the whole list are capped.
 */
export const MAX_COMMENTS = 200;
export const MAX_COMMENT_CHARS = 2000;
export const MAX_COMMENTS_BYTES = 180 * 1024;

export interface CommentInput {
  id: string;
  nodeId: string;
  author: CommentAuthor;
  body: string;
  needsReply?: boolean;
  replyTo?: string | null;
}

/** Build a comment; throws on an empty body. */
export function newComment(input: CommentInput, now: ISOTime): NodeComment {
  let body = String(input.body ?? '').trim();
  if (!body) throw new Error('a comment needs some text');
  if (body.length > MAX_COMMENT_CHARS) body = `${body.slice(0, MAX_COMMENT_CHARS - 1)}…`;
  return { id: input.id, nodeId: input.nodeId, author: input.author, body, needsReply: !!input.needsReply, replyTo: input.replyTo ?? null, resolvedAt: null, createdAt: now };
}

const isOpen = (c: NodeComment) => c.needsReply && !c.resolvedAt;

/**
 * Append a comment. A reply from the other side closes the question it answers. Returns a new list
 * (trimmed to MAX_COMMENTS, open questions kept); a comment whose id is already present is ignored.
 */
export function addComment(list: NodeComment[], c: NodeComment): NodeComment[] {
  if (list.some((x) => x.id === c.id)) return list;
  const out = list.map((x) => (c.replyTo && x.id === c.replyTo && isOpen(x) && x.author !== c.author ? { ...x, resolvedAt: c.createdAt } : x));
  out.push(c);
  return trimComments(out);
}

export function resolveComment(list: NodeComment[], id: string, now: ISOTime): NodeComment[] {
  return list.map((x) => (x.id === id && isOpen(x) ? { ...x, resolvedAt: now } : x));
}

export function removeComment(list: NodeComment[], id: string): NodeComment[] {
  return list.filter((x) => x.id !== id).map((x) => (x.replyTo === id ? { ...x, replyTo: null } : x));
}

/**
 * Open questions one side has to answer: 'owner' = asked by Claude (or an automation), waiting for
 * the owner; 'claude' = handed to Claude by the owner.
 */
export function waitingFor(list: NodeComment[], who: 'owner' | 'claude'): NodeComment[] {
  return list.filter((c) => isOpen(c) && (who === 'owner' ? c.author !== 'user' : c.author === 'user'));
}

const bytesOf = (list: NodeComment[]): number => utf8Bytes(JSON.stringify(list));

/**
 * Drop the oldest settled comments once the list is over the count cap or the byte budget. Open
 * questions stay, unless they alone are more than one document can hold (then the oldest go).
 */
export function trimComments(list: NodeComment[], maxBytes = MAX_COMMENTS_BYTES): NodeComment[] {
  let out = list;
  if (out.length > MAX_COMMENTS) {
    let over = out.length - MAX_COMMENTS;
    out = out.filter((c) => {
      if (over > 0 && !isOpen(c)) {
        over--;
        return false;
      }
      return true;
    });
  }
  let size = bytesOf(out);
  if (size <= maxBytes) return out;
  for (const settledOnly of [true, false]) {
    const next: NodeComment[] = [];
    for (const c of out) {
      if (size > maxBytes && (!settledOnly || !isOpen(c))) {
        size -= bytesOf([c]) - 1;
        continue;
      }
      next.push(c);
    }
    out = next;
    if (size <= maxBytes) break;
  }
  return out;
}

/** Comments of one node, oldest first, each reply right after the comment it answers. */
export function threadOf(list: NodeComment[], nodeId: string): NodeComment[] {
  const mine = list.filter((c) => c.nodeId === nodeId).sort((a, b) => (a.createdAt < b.createdAt ? -1 : a.createdAt > b.createdAt ? 1 : 0));
  const ids = new Set(mine.map((c) => c.id));
  const tops = mine.filter((c) => !c.replyTo || !ids.has(c.replyTo));
  const out: NodeComment[] = [];
  for (const t of tops) {
    out.push(t);
    for (const r of mine) if (r.replyTo === t.id) out.push(r);
  }
  // replies to replies (rare) keep their place at the end
  for (const c of mine) if (!out.includes(c)) out.push(c);
  return out;
}
