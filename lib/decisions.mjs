import path from 'node:path';
import {
  atomicWriteJson,
  hashConversationId,
  readJsonSafe,
  resolveDataDir,
  withFileLock,
} from './state.mjs';

export const MAX_DECISIONS = 200;
const VALID_KINDS = new Set(['single', 'multi', 'freeform']);

export function getDecisionsPath(conversationId, dataDir = resolveDataDir()) {
  return path.join(dataDir, 'decisions', `${hashConversationId(conversationId)}.json`);
}

export function normalizeDecisionId(id) {
  if (typeof id === 'number' && Number.isInteger(id) && id > 0) {
    return `dec-${id}`;
  }
  const str = String(id ?? '').trim().toLowerCase();
  if (!str) return '';
  if (/^\d+$/.test(str)) return `dec-${Number(str)}`;
  if (/^dec-\d+$/.test(str)) return str;
  return str;
}

export function normalizeOptions(rawOptions) {
  if (!Array.isArray(rawOptions)) return [];
  const result = [];
  const seenKeys = new Set();

  for (let i = 0; i < rawOptions.length; i += 1) {
    const entry = rawOptions[i];
    if (typeof entry === 'string') {
      const label = entry.trim();
      if (!label) continue;
      const key = String(result.length + 1);
      const lowerKey = key.toLowerCase();
      if (seenKeys.has(lowerKey)) {
        throw new Error(`Duplicate decision option key: "${key}"`);
      }
      seenKeys.add(lowerKey);
      result.push({ key, label });
    } else if (entry && typeof entry === 'object') {
      const rawKey = typeof entry.key === 'string' ? entry.key.trim() : '';
      const rawLabel = typeof entry.label === 'string' ? entry.label.trim() : '';
      if (!rawKey && !rawLabel) continue;
      const key = rawKey || String(result.length + 1);
      const label = rawLabel || key;
      const lowerKey = key.toLowerCase();
      if (seenKeys.has(lowerKey)) {
        throw new Error(`Duplicate decision option key: "${key}"`);
      }
      seenKeys.add(lowerKey);
      const opt = { key, label };
      if (entry.recommended === true) opt.recommended = true;
      result.push(opt);
    }
  }
  return result;
}

export function loadDecisionStore(conversationId, dataDir = resolveDataDir()) {
  if (!conversationId) {
    return { conversationId: null, nextSeq: 1, items: [] };
  }
  const filePath = getDecisionsPath(conversationId, dataDir);
  const store = readJsonSafe(filePath, null);
  if (!store || typeof store !== 'object' || !Array.isArray(store.items)) {
    return { conversationId, nextSeq: 1, items: [] };
  }
  const maxSeq = store.items.reduce((acc, item) => {
    const m = typeof item?.id === 'string' ? item.id.match(/^dec-(\d+)$/) : null;
    return m ? Math.max(acc, Number(m[1])) : acc;
  }, 0);
  const nextSeq =
    Number.isInteger(store.nextSeq) && store.nextSeq > maxSeq ? store.nextSeq : maxSeq + 1;
  return {
    conversationId,
    nextSeq,
    items: store.items,
  };
}

function pruneItems(items) {
  if (items.length <= MAX_DECISIONS) return items;
  const copy = [...items];
  // Prefer evicting oldest resolved items first
  while (copy.length > MAX_DECISIONS) {
    const resolvedIdx = copy.findIndex((it) => it.status !== 'pending');
    if (resolvedIdx >= 0) {
      copy.splice(resolvedIdx, 1);
    } else {
      copy.shift();
    }
  }
  return copy;
}

function saveDecisionStore(conversationId, store, dataDir = resolveDataDir()) {
  const pruned = {
    conversationId,
    nextSeq: store.nextSeq,
    items: pruneItems(store.items),
  };
  atomicWriteJson(getDecisionsPath(conversationId, dataDir), pruned);
  return pruned;
}

export function postDecision(
  conversationId,
  { title, question, kind = 'single', options = [], reference = null } = {},
  dataDir = resolveDataDir(),
) {
  if (!conversationId) {
    throw new Error('postDecision requires a conversationId');
  }
  const cleanTitle = typeof title === 'string' ? title.trim() : '';
  const cleanQuestion = typeof question === 'string' ? question.trim() : '';
  if (!cleanTitle && !cleanQuestion) {
    throw new Error('postDecision requires title or question');
  }

  const normalizedOptions = normalizeOptions(options);
  // Keep backend/UI data model consistent: empty options always normalize to 'freeform'
  const resolvedKind =
    normalizedOptions.length === 0
      ? 'freeform'
      : VALID_KINDS.has(kind)
        ? kind
        : 'single';

  const decisionsPath = getDecisionsPath(conversationId, dataDir);
  return withFileLock(decisionsPath, () => {
    const store = loadDecisionStore(conversationId, dataDir);
    const now = new Date().toISOString();
    const id = `dec-${store.nextSeq}`;
    store.nextSeq += 1;

    const item = {
      id,
      title: cleanTitle || cleanQuestion.slice(0, 60),
      question: cleanQuestion || cleanTitle,
      kind: resolvedKind,
      options: normalizedOptions,
      reference: typeof reference === 'string' && reference.trim() ? reference.trim() : null,
      status: 'pending',
      answer: null,
      clearReason: null,
      createdAt: now,
      updatedAt: now,
    };

    store.items.push(item);
    const saved = saveDecisionStore(conversationId, store, dataDir);
    return { item, items: saved.items };
  });
}

export function listDecisions(
  conversationId,
  { status = 'all' } = {},
  dataDir = resolveDataDir(),
) {
  if (!conversationId) return [];
  const store = loadDecisionStore(conversationId, dataDir);
  if (!status || status === 'all') return store.items;
  return store.items.filter((item) => item.status === status);
}

function matchSingleOption(options, token) {
  const raw = String(token ?? '').trim();
  if (!raw || !Array.isArray(options) || options.length === 0) return null;

  // 1. Exact key match (case-insensitive)
  const lower = raw.toLowerCase();
  const byKey = options.find((opt) => String(opt.key).toLowerCase() === lower);
  if (byKey) return byKey;

  // 2. 1-based index match
  if (/^\d+$/.test(raw)) {
    const idx = Number(raw) - 1;
    if (idx >= 0 && idx < options.length) {
      return options[idx];
    }
  }

  // 3. Exact label match (case-insensitive)
  const byLabel = options.find((opt) => String(opt.label).toLowerCase() === lower);
  if (byLabel) return byLabel;

  return null;
}

export function resolveDecisionAnswer(item, rawAnswer) {
  const options = Array.isArray(item.options) ? item.options : [];
  if (rawAnswer === undefined || rawAnswer === null) {
    throw new Error('answer cannot be empty');
  }

  if (item.kind === 'multi' && options.length > 0) {
    const tokens = Array.isArray(rawAnswer)
      ? rawAnswer.map((v) => String(v).trim()).filter(Boolean)
      : String(rawAnswer)
          .split(/[,，、;；]+/)
          .map((s) => s.trim())
          .filter(Boolean);

    if (tokens.length === 0) {
      throw new Error('answer cannot be empty');
    }

    const resolvedParts = [];
    const labelParts = [];
    const matchedOptions = [];
    const seen = new Set();
    for (const token of tokens) {
      const opt = matchSingleOption(options, token);
      if (opt) {
        if (!seen.has(opt.key)) {
          seen.add(opt.key);
          resolvedParts.push(opt.key);
          labelParts.push(opt.label);
          matchedOptions.push(opt);
        }
      } else {
        resolvedParts.push(token);
        labelParts.push(token);
      }
    }
    return {
      answer: resolvedParts.join(', '),
      selectedKeys: matchedOptions.map((o) => o.key),
      answerLabel: matchedOptions.length > 0 ? labelParts.join(', ') : null,
    };
  }

  if (item.kind === 'single' && options.length > 0) {
    const rawStr = Array.isArray(rawAnswer)
      ? String(rawAnswer[0] ?? '').trim()
      : String(rawAnswer).trim();
    if (!rawStr) {
      throw new Error('answer cannot be empty');
    }
    const opt = matchSingleOption(options, rawStr);
    if (opt) {
      return {
        answer: opt.key,
        selectedKeys: [opt.key],
        answerLabel: opt.label,
      };
    }
    return {
      answer: rawStr,
      selectedKeys: [],
      answerLabel: null,
    };
  }

  const text = Array.isArray(rawAnswer)
    ? rawAnswer.map((v) => String(v).trim()).filter(Boolean).join(', ')
    : String(rawAnswer).trim();
  if (!text) {
    throw new Error('answer cannot be empty');
  }
  return {
    answer: text,
    selectedKeys: [],
    answerLabel: null,
  };
}

export function answerDecision(conversationId, id, rawAnswer, dataDir = resolveDataDir()) {
  if (!conversationId) {
    throw new Error('answerDecision requires a conversationId');
  }
  const targetId = normalizeDecisionId(id);
  const decisionsPath = getDecisionsPath(conversationId, dataDir);

  return withFileLock(decisionsPath, () => {
    const store = loadDecisionStore(conversationId, dataDir);
    const item = store.items.find((entry) => entry.id === targetId);
    if (!item) {
      throw new Error(`Decision not found: ${id}`);
    }

    const resolved = resolveDecisionAnswer(item, rawAnswer);
    const now = new Date().toISOString();
    item.status = 'answered';
    item.answer = resolved.answer;
    if (resolved.answerLabel) {
      item.answerLabel = resolved.answerLabel;
    } else {
      delete item.answerLabel;
    }
    if (resolved.selectedKeys.length > 0) {
      item.selectedKeys = resolved.selectedKeys;
    } else {
      delete item.selectedKeys;
    }
    item.clearReason = null;
    item.answeredAt = now;
    item.updatedAt = now;

    const saved = saveDecisionStore(conversationId, store, dataDir);
    return { item, items: saved.items };
  });
}

export function clearDecision(conversationId, id, reason = '', dataDir = resolveDataDir()) {
  if (!conversationId) {
    throw new Error('clearDecision requires a conversationId');
  }
  const targetId = normalizeDecisionId(id);
  const decisionsPath = getDecisionsPath(conversationId, dataDir);

  return withFileLock(decisionsPath, () => {
    const store = loadDecisionStore(conversationId, dataDir);
    const item = store.items.find((entry) => entry.id === targetId);
    if (!item) {
      throw new Error(`Decision not found: ${id}`);
    }

    item.status = 'cleared';
    item.answer = null;
    delete item.answerLabel;
    delete item.selectedKeys;
    delete item.answeredAt;
    item.clearReason = typeof reason === 'string' && reason.trim() ? reason.trim() : '已清除';
    item.updatedAt = new Date().toISOString();

    const saved = saveDecisionStore(conversationId, store, dataDir);
    return { item, items: saved.items };
  });
}

export function pendingDecisionCount(conversationId, dataDir = resolveDataDir()) {
  if (!conversationId) return 0;
  const store = loadDecisionStore(conversationId, dataDir);
  return store.items.reduce((count, item) => (item.status === 'pending' ? count + 1 : count), 0);
}
