// 安全刪除 Claude Code 對話節點（及其子樹與對話記憶）：
// 1. 先將受影響的 .jsonl 備份至 ~/.session-mind/trash/
// 2. 移除該回合與所有後代紀錄（包含回覆、工具呼叫、進度與快照）
// 3. 若某個分岔檔在移除後已無獨立回合（成為其他存活 session 的子集），一併移至備份並清除孤兒分岔檔
'use strict';
const fs = require('fs');
const os = require('os');
const path = require('path');

const CUSTOM_DIR = process.env.SESSION_MIND_DATA_DIR || '';
const DEFAULT_TRASH_DIR = path.join(CUSTOM_DIR ? path.resolve(CUSTOM_DIR) : path.join(os.homedir(), '.session-mind'), 'trash');

const CONV_KINDS = new Set(['prompt', 'command', 'compact']);

function collectSubtreeTurnIds(turns, rootTurnId) {
  const childrenByParent = new Map();
  for (const t of turns.values()) {
    if (!t || !t.parent || !CONV_KINDS.has(t.kind)) continue;
    if (!childrenByParent.has(t.parent)) childrenByParent.set(t.parent, []);
    childrenByParent.get(t.parent).push(t.id);
  }
  const deleted = new Set();
  const stack = [rootTurnId];
  while (stack.length) {
    const cur = stack.pop();
    if (deleted.has(cur)) continue;
    deleted.add(cur);
    const kids = childrenByParent.get(cur) || [];
    for (const k of kids) stack.push(k);
  }
  return deleted;
}

function isForkedTitle(s) {
  return /^⑂/.test(String((s && (s.aiTitle || s.title)) || '').trim());
}

function isSubset(sub, sup) {
  if (sub.size > sup.size) return false;
  for (const x of sub) if (!sup.has(x)) return false;
  return true;
}

function filterSessionLines(rawText, deletedTurnIds, knownTurnIds) {
  const lines = rawText.split(/\r?\n/);
  const parsed = lines.map((line) => {
    const trimmed = line.trim();
    if (!trimmed) return { line, obj: null, empty: true };
    try {
      return { line, obj: JSON.parse(trimmed), empty: false };
    } catch {
      return { line, obj: null, empty: false };
    }
  });

  // 固定點展開：所有直接或間接以被刪節點為祖先的 uuid 都要一起移除
  const removedUuids = new Set(deletedTurnIds);
  let grew = true;
  while (grew) {
    grew = false;
    for (const item of parsed) {
      const r = item.obj;
      if (!r) continue;
      const p1 = r.parentUuid || '';
      const p2 = r.logicalParentUuid || '';
      if ((p1 && removedUuids.has(p1)) || (p2 && removedUuids.has(p2))) {
        if (r.uuid && !removedUuids.has(r.uuid)) {
          removedUuids.add(r.uuid);
          grew = true;
        }
      }
    }
  }

  const keptLines = [];
  const keptTurnIds = new Set();
  let removedCount = 0;

  for (const item of parsed) {
    if (item.empty) continue;
    const r = item.obj;
    if (!r) {
      keptLines.push(item.line);
      continue;
    }
    const p1 = r.parentUuid || '';
    const p2 = r.logicalParentUuid || '';
    const drop = Boolean(
      (r.uuid && removedUuids.has(r.uuid))
      || (p1 && removedUuids.has(p1))
      || (p2 && removedUuids.has(p2))
      || (r.type === 'file-history-snapshot' && r.messageId && removedUuids.has(r.messageId))
      || (r.type === 'summary' && r.leafUuid && removedUuids.has(r.leafUuid))
    );
    if (drop) {
      removedCount++;
      continue;
    }
    keptLines.push(item.line);
    if (r.uuid && knownTurnIds.has(r.uuid) && !deletedTurnIds.has(r.uuid)) {
      keptTurnIds.add(r.uuid);
    }
  }

  return { keptLines, keptTurnIds, removedCount };
}

function backupFile(srcFile, trashDir, stamp) {
  try {
    fs.mkdirSync(trashDir, { recursive: true });
    const base = path.basename(srcFile);
    const dest = path.join(trashDir, `${stamp}-${base}`);
    fs.copyFileSync(srcFile, dest);
    return dest;
  } catch {
    return '';
  }
}

async function pruneClaudeTurnSubtree({ states, turns, turnId, trashDir = DEFAULT_TRASH_DIR }) {
  const tid = String(turnId || '').trim();
  const target = turns && turns.get(tid);
  if (!target) throw Object.assign(new Error('找不到要刪除的對話節點'), { code: 404 });
  if (!CONV_KINDS.has(target.kind)) {
    throw Object.assign(new Error('只能刪除對話回合節點（提問／指令／壓縮）'), { code: 400 });
  }

  const allConvTurnIds = new Set();
  for (const t of turns.values()) {
    if (t && CONV_KINDS.has(t.kind)) allConvTurnIds.add(t.id);
  }
  const deletedTurnIds = collectSubtreeTurnIds(turns, tid);
  if (deletedTurnIds.size >= allConvTurnIds.size) {
    throw Object.assign(new Error('無法刪除整個對話的最後一個根回合；若不需要此對話請改用左側封存'), { code: 400 });
  }

  const plans = [];
  for (const s of states) {
    if (!s || !s.file || !fs.existsSync(s.file)) continue;
    const raw = await fs.promises.readFile(s.file, 'utf8');
    const { keptLines, keptTurnIds, removedCount } = filterSessionLines(raw, deletedTurnIds, allConvTurnIds);
    plans.push({
      state: s,
      file: s.file,
      sessionId: s.id,
      isForked: isForkedTitle(s),
      firstTs: String(s.firstTs || ''),
      keptLines,
      keptTurnIds,
      removedCount,
      action: removedCount > 0 ? 'rewrite' : 'keep',
    });
  }

  // 檢查受影響的檔案是否變成空檔，或剩餘回合完全被其他存活 session 涵蓋（孤兒分岔檔）
  for (const p of plans) {
    if (p.removedCount === 0) continue;
    if (p.keptTurnIds.size === 0) {
      p.action = 'remove';
      continue;
    }
    const coveredByOther = plans.some((other) => {
      if (other === p || other.action === 'remove') return false;
      if (!isSubset(p.keptTurnIds, other.keptTurnIds)) return false;
      if (p.keptTurnIds.size < other.keptTurnIds.size) return true;
      // 剩餘回合完全相同時：優先保留未受影響、或非分岔、或時間較早者
      if (other.removedCount === 0) return true;
      if (p.isForked !== other.isForked) return p.isForked;
      return other.firstTs < p.firstTs || (other.firstTs === p.firstTs && other.sessionId < p.sessionId);
    });
    if (coveredByOther) p.action = 'remove';
  }

  const stamp = new Date().toISOString().replace(/[:.]/g, '-');
  const rewrittenSessions = [];
  const removedSessions = [];
  const affectedFiles = [];
  const backupFiles = [];

  for (const p of plans) {
    if (p.action === 'keep') continue;
    const bak = backupFile(p.file, trashDir, stamp);
    if (bak) backupFiles.push(bak);
    affectedFiles.push(p.file);
    if (p.action === 'remove') {
      await fs.promises.unlink(p.file);
      removedSessions.push(p.sessionId);
    } else if (p.action === 'rewrite') {
      const tmp = `${p.file}.prune-${process.pid}-${Date.now()}.tmp`;
      const content = p.keptLines.length ? p.keptLines.join('\n') + '\n' : '';
      await fs.promises.writeFile(tmp, content, 'utf8');
      await fs.promises.rename(tmp, p.file);
      rewrittenSessions.push(p.sessionId);
    }
  }

  return {
    deletedTurnIds: [...deletedTurnIds],
    parentTurnId: target.parent || 'root',
    rewrittenSessions,
    removedSessions,
    affectedFiles,
    backupFiles,
  };
}

module.exports = {
  DEFAULT_TRASH_DIR,
  collectSubtreeTurnIds,
  pruneClaudeTurnSubtree,
};
