// B 方案：把「根 → 指定回合」這條路徑複製成一個新的 session 檔，原檔完全不動。
'use strict';
const fs = require('fs');
const path = require('path');
const crypto = require('crypto');

function forkSession(state, turnId) {
  const sel = state.pathRecords(turnId);
  if (!sel) throw new Error('這個節點不能分岔');
  const newId = crypto.randomUUID();
  const lines = fs.readFileSync(state.file, 'utf8').split('\n');
  const out = [];
  let endSeen = false;
  for (const line of lines) {
    if (!line.trim()) continue;
    let r;
    try { r = JSON.parse(line); } catch { continue; }
    if (!r.uuid || !sel.uuids.has(r.uuid)) continue;
    if (r.sessionId) r.sessionId = newId;
    if (r.session_id) r.session_id = newId;
    out.push(JSON.stringify(r));
    if (r.uuid === sel.end) { endSeen = true; break; }
  }
  if (!endSeen) throw new Error('找不到該回合的最後一筆紀錄');
  const firstPrompt = [...state.records.values()].find(r => r.kind === 'prompt');
  const base = String(state.title || (firstPrompt && firstPrompt.text) || '分岔對話').replace(/^(⑂\s*)+/, '').split('\n')[0].slice(0, 60);
  const title = `⑂ ${base}`;
  out.push(JSON.stringify({ type: 'ai-title', aiTitle: title, sessionId: newId }));
  const file = path.join(path.dirname(state.file), newId + '.jsonl');
  fs.writeFileSync(file, out.join('\n') + '\n', { flag: 'wx' });
  return { id: newId, file, title, project: path.basename(path.dirname(state.file)) };
}

module.exports = { forkSession };
