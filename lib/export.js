// 將一個對話群組的完整分支樹匯出成標準 JSON 結構：
// - 每個節點只記錄「該回合本身」的完整提問與回覆（分支不會重複前導節點內容）。
// - 透過 parentId / children / depth 表達完整樹狀結構，方便 Obsidian 或後續工具直接讀取。
'use strict';
const { turnDetail } = require('./parse');

function safeTitle(s, fallback = '') {
  const line = String(s || '').split(/\r?\n/).find(l => l.trim()) || '';
  const cleaned = line.trim().slice(0, 120);
  return cleaned || fallback;
}

function sanitizeFilename(title, fallback = 'session-mind') {
  const base = String(title || '')
    .replace(/[<>:"/\\|?*\x00-\x1f]+/g, '_')
    .replace(/\s+/g, ' ')
    .trim()
    .slice(0, 80);
  return base || fallback;
}

function buildExportJson({ key, source, title, cwd, sessions = [], turns, getAnnotation = () => null }) {
  // 標準化 sessions：相容純字串陣列或 { id, leafId } 物件陣列，讓 sessionCount 可 100% 核對
  const normalizedSessions = sessions.map((s) => {
    if (typeof s === 'string') return { id: s, leafId: null };
    return { id: String(s.id || ''), leafId: s.leafId || s.leaf || null };
  }).filter(s => s.id);

  const leafSessionsByNode = new Map();
  for (const s of normalizedSessions) {
    if (!s.leafId) continue;
    if (!leafSessionsByNode.has(s.leafId)) leafSessionsByNode.set(s.leafId, []);
    leafSessionsByNode.get(s.leafId).push(s.id);
  }

  // 建立 parent -> children 對照表，並依各子節點的提問時間 ts 排序（保留原本順序作為 tie-breaker）
  const orderIdx = new Map();
  let oi = 0;
  for (const id of turns.keys()) orderIdx.set(id, oi++);

  const childrenMap = new Map();
  for (const id of turns.keys()) childrenMap.set(id, []);
  for (const [id, t] of turns.entries()) {
    if (id === 'root') continue;
    const pid = (t.parent && turns.has(t.parent) && t.parent !== id) ? t.parent : 'root';
    childrenMap.get(pid).push(id);
  }
  for (const list of childrenMap.values()) {
    if (list.length <= 1) continue;
    list.sort((a, b) => {
      const ta = (turns.get(a) && turns.get(a).ts) || '';
      const tb = (turns.get(b) && turns.get(b).ts) || '';
      if (ta && tb && ta !== tb) return ta.localeCompare(tb);
      if (ta && !tb) return -1;
      if (!ta && tb) return 1;
      return (orderIdx.get(a) || 0) - (orderIdx.get(b) || 0);
    });
  }

  // 以 DFS 前序走訪整棵樹（同一分支的節點自然排在一起且同層依時間順序），並防止任何異常孤兒節點遺漏
  const ordered = [];
  const visited = new Set();
  const walk = (id, depth) => {
    if (visited.has(id) || !turns.has(id)) return;
    visited.add(id);
    ordered.push({ id, depth });
    for (const cid of (childrenMap.get(id) || [])) walk(cid, depth + 1);
  };
  if (turns.has('root')) walk('root', 0);
  for (const id of turns.keys()) {
    if (!visited.has(id)) walk(id, 1);
  }

  const nodes = [];
  for (const { id, depth } of ordered) {
    const t = turns.get(id);
    const children = childrenMap.get(id) || [];
    if (id === 'root') {
      const rootNode = {
        id: 'root',
        parentId: null,
        children,
        depth: 0,
        kind: 'root',
        title: title || t.text || '',
      };
      const rootLeaves = leafSessionsByNode.get('root');
      if (rootLeaves && rootLeaves.length) rootNode.leafSessions = rootLeaves;
      nodes.push(rootNode);
      continue;
    }

    const parentId = (t.parent && turns.has(t.parent) && t.parent !== id) ? t.parent : 'root';
    const detail = turnDetail(turns, id, { includeChildren: false });
    const ann = getAnnotation(id) || null;
    const textBlocks = [];
    let sawTool = false;
    let afterLastTool = [];
    const tools = [];
    const notes = [];
    const followUps = [];

    if (detail && Array.isArray(detail.items)) {
      for (const it of detail.items) {
        if (it.t === 'text' && it.text) {
          textBlocks.push(it.text);
          afterLastTool.push(it.text);
        } else if (it.t === 'tool') {
          sawTool = true;
          afterLastTool = [];
          tools.push({
            name: it.name || 'tool',
            summary: it.summary || '',
            error: !!(it.result && it.result.error),
          });
        } else if (it.t === 'note' && it.text) {
          notes.push(it.text);
        } else if (it.t === 'user' && it.text) {
          followUps.push({ ts: it.ts || null, text: it.text });
        }
      }
    }

    const prompt = detail ? String(detail.text || '') : String(t.text || '');
    const reply = textBlocks.join('\n\n');
    const finalText = afterLastTool.join('\n\n');
    const nodeTitle = (ann && ann.title) || (t.kind === 'subagent' ? safeTitle(t.text, '子代理') : safeTitle(prompt, id));

    const node = {
      id,
      parentId,
      children,
      depth,
      kind: t.kind || 'prompt',
      ts: t.ts || null,
      lastTs: t.lastTs || t.ts || null,
      title: nodeTitle,
      annotation: ann ? {
        title: ann.title || '',
        note: ann.note || '',
        tags: Array.isArray(ann.tags) ? ann.tags : [],
        updatedAt: ann.updatedAt || null,
      } : null,
      prompt,
      reply,
      tools,
      imageCount: Array.isArray(t.images) ? t.images.length : 0,
    };

    // 若該回合工具呼叫前有過渡句，額外提供 finalReply（僅含最後一次工具呼叫後的正式回覆）
    if (sawTool && finalText && finalText !== reply) {
      node.finalReply = finalText;
    }

    const leafSessions = leafSessionsByNode.get(id);
    if (leafSessions && leafSessions.length) {
      node.leafSessions = leafSessions;
    }

    if (t.kind === 'subagent') {
      node.subagent = {
        type: t.subagentType || 'Subagent',
        agentId: t.agentId || '',
        status: t.subagentStatus || 'done',
      };
    }
    if (t.kind === 'diagram') {
      node.diagram = {
        filePath: t.filePath || '',
        displayPath: t.displayPath || '',
        type: t.diagramType || 'diagram',
        typeLabel: t.diagramTypeLabel || '說明圖',
        exists: !!t.exists,
        hasSvg: !!t.hasSvg,
        mtimeMs: t.mtimeMs || 0,
      };
    }
    if (t.kind === 'artifact') {
      node.artifact = {
        filePath: t.filePath || '',
        displayPath: t.displayPath || '',
        type: t.artifactType || 'md',
        previewText: t.previewText || '',
        exists: !!t.exists,
        mtimeMs: t.mtimeMs || 0,
      };
    }
    if (t.kind === 'summary') {
      node.summary = {
        source: t.summarySource || 'claude',
        layout: t.summaryLayout || 'list',
        items: Array.isArray(t.summaryItems) ? t.summaryItems : [],
        customPrompt: t.customPrompt || '',
        updatedAt: t.updatedAt || null,
      };
    }
    if (t.kind === 'synthesis') {
      node.synthesis = {
        source: t.synthesisSource || 'claude',
        overview: t.synthesisOverview || '',
        points: Array.isArray(t.synthesisPoints) ? t.synthesisPoints : [],
        openQuestions: Array.isArray(t.synthesisQuestions) ? t.synthesisQuestions : [],
        sourceTurnIds: Array.isArray(t.sourceTurnIds) ? t.sourceTurnIds : [],
        customPrompt: t.customPrompt || '',
        updatedAt: t.updatedAt || null,
      };
    }
    if (notes.length) node.notes = notes;
    if (followUps.length) node.followUps = followUps;

    nodes.push(node);
  }

  return {
    schema: 'session-mind/tree-export/v1',
    exportedAt: new Date().toISOString(),
    group: {
      key,
      source,
      title: title || '',
      cwd: cwd || '',
      sessionCount: normalizedSessions.length,
      sessions: normalizedSessions,
      nodeCount: nodes.filter(n => n.kind !== 'root').length,
    },
    rootId: 'root',
    nodes,
  };
}

module.exports = { buildExportJson, sanitizeFilename };
