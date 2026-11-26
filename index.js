// dsh-session-compact — 会话日志「打开时重写」插件（学 dsh-session-slim）
//
// 在 DSH 打开会话的那一刻（loadStored），如果日志够大：
//   1. 流式读原日志 → 重放 surfaceOp 算出当前可见事件
//   2. 保留 SURFACE_TYPES + KNOB_TYPES（权限/模型，丢了会回默认）
//   3. 按 turn 重建标准事件流（turn/start, step/start, message..., step/end, turn/end）
//   4. 写新 zstd（header 单独一帧）+ 原日志归档到 <log>.orig-slim
//   然后让正常 load 去读小文件。
//
// 安全：
//   - 新日志没变小（>= 90%）就放弃
//   - 任何异常都退回原日志（不阻断打开）
//   - 只在沙箱验证过的大小阈值以上触发（minKB 默认 100）
//
// ASCII only on purpose: 本机 GBK 代码页。

export const name = 'dsh-session-compact'

export const inject = ['sessionPersistence']

import fs from 'node:fs'
import path from 'node:path'
import zlib from 'node:zlib'
import { pathToFileURL } from 'node:url'

let LOG_FILE = ''
function setLogFile(p) { LOG_FILE = typeof p === 'string' ? p : '' }
function dbg(msg) {
  if (!LOG_FILE) return
  try { fs.appendFileSync(LOG_FILE, '[' + new Date().toISOString() + '] ' + msg + '\n') } catch { /* ignore */ }
}

function findDeepseekAiRoot() {
  const candidates = []
  const argv1 = process.argv && process.argv[1]
  if (typeof argv1 === 'string' && argv1.length > 0) {
    let dir = path.dirname(argv1)
    for (let i = 0; i < 6; i++) {
      candidates.push(path.join(dir, 'node_modules', '@deepseek-ai'))
      candidates.push(dir)
      dir = path.dirname(dir)
    }
  }
  if (process.env.DSH_HOME) {
    candidates.push(path.join(process.env.DSH_HOME, 'profiles', 'web', 'node_modules', '@deepseek-ai'))
  }
  for (const c of candidates) {
    try {
      if (fs.existsSync(path.join(c, 'dsh-session-persistence-jsonl', 'lib', 'sidecar-lifecycle.mjs'))
        && fs.existsSync(path.join(c, 'dsh-session', 'lib', 'index.js'))) return c
    } catch { /* next */ }
  }
  return undefined
}

const SURFACE_TYPES = new Set(['system/message', 'user/message', 'developer/message', 'assistant/message', 'tool/result'])
const KNOB_TYPES = new Set(['permission/preset', 'sandbox/mode', 'approval/policy', 'model/selection'])
// 骨架：保留它们，底部统计（轮/步计数）和界面分节才不丢。
// 只删过程数据（chunk / 工具输出 / 不可见事件），骨架一个不少。
const SKELETON_TYPES = new Set(['turn/start', 'step/start', 'step/end', 'turn/end'])

// 读 zstd 多帧日志 -> 逐条 JSON
function readRecords(file) {
  const buf = fs.readFileSync(file)
  const out = []
  let off = 0
  // 逐帧解压：zstd 帧魔数 0x28 0xb5 0x2f 0xfd
  const magic = Buffer.from([0x28, 0xb5, 0x2f, 0xfd])
  const chunks = []
  while (off < buf.length) {
    const next = buf.indexOf(magic, off + 4)
    const end = next === -1 ? buf.length : next
    try {
      chunks.push(zlib.zstdDecompressSync(buf.subarray(off, end)).toString('utf8'))
    } catch { /* skip bad frame */ }
    if (end >= buf.length) break
    off = end
  }
  for (const text of chunks) {
    for (const line of text.split('\n')) {
      const t = line.trim()
      if (!t) continue
      try { out.push(JSON.parse(t)) } catch { /* skip torn line */ }
    }
  }
  return out
}

function replaySurface(records) {
  let header = null
  const nodes = []
  const knobs = new Map()
  let lastTitle = null
  let total = 0
  for (const ev of records) {
    const t = ev.type
    if (t === 'session' && header === null) { header = ev; continue }
    total++
    if (t === 'session/title') {
      const ms = ev.data && ev.data.messageSeqs
      if (Array.isArray(ms) && ms.length === 0) lastTitle = ev
      continue
    }
    if (KNOB_TYPES.has(t)) { knobs.set(t, ev); continue }
    // 骨架直接收（不进 surface 的 replace 语义，但保序）
    if (SKELETON_TYPES.has(t)) { nodes.push({ seq: ev.seq, type: t, skeleton: true }); continue }
    if (!SURFACE_TYPES.has(t)) continue
    const op = ev.surfaceOp
    if (op === undefined || op === 'append') { nodes.push({ seq: ev.seq, type: t }); continue }
    if (op && typeof op === 'object' && op.op === 'replace') {
      const start = op.startSeq ?? op.start
      const end = op.endSeq ?? op.end
      const a = nodes.findIndex((n) => n.seq === start)
      const b = nodes.findIndex((n) => n.seq === end)
      if (a >= 0 && b >= a) { nodes.splice(a, b - a + 1, { seq: ev.seq, type: t }); continue }
    }
    nodes.push({ seq: ev.seq, type: t })
  }
  return { header, nodes, knobs: [...knobs.values()].sort((x, y) => x.seq - y.seq), lastTitle, total }
}

function buildTranscript(header, nodes, bySeq, knobs, title) {
  const events = []
  let seq = 0
  let turn = 0
  const push = (t, data, surfaceOp) => {
    const ev = { type: t, seq: seq, time: (header.createdAt || 0) + seq, data }
    if (surfaceOp !== undefined) ev.surfaceOp = surfaceOp
    seq++
    events.push(ev)
  }
  // 1. settings
  for (const k of knobs) {
    const copy = Object.assign({}, k)
    copy.seq = seq++
    delete copy.surfaceOp
    delete copy.sourceEventSeqs
    events.push(copy)
  }
  // 2. 按 nodes 原顺序重建：骨架原样保留（turn/step 原值），消息只留可见的
  for (const node of nodes) {
    const ev = bySeq.get(node.seq)
    if (!ev) continue
    const t = ev.type
    if (SKELETON_TYPES.has(t)) {
      push(t, ev.data)          // 骨架：turn/start、step/start、step/end、turn/end 原样
      continue
    }
    if (t === 'system/message') push('system/message', Object.assign({}, ev.data), 'append')
    else if (t === 'user/message') push('user/message', ev.data, 'append')
    else if (t === 'assistant/message') push('assistant/message', Object.assign({}, ev.data), 'append')
    // tool/result 必须保留：assistant 的 tool_calls 缺对应 tool 结果会让整轮请求
    // 返回 400 insufficient tool messages（2026-11-25 活体实测踩过）
    else if (t === 'tool/result') push('tool/result', Object.assign({}, ev.data), 'append')
  }
  if (title !== undefined) {
    push('session/title', { title, messageSeqs: [], source: { kind: 'user' } })
  }
  return events
}

function writeLog(file, header, events) {
  const headerLine = JSON.stringify(header) + '\n'
  const body = events.map((e) => JSON.stringify(e)).join('\n') + '\n'
  const out = Buffer.concat([
    zlib.zstdCompressSync(Buffer.from(headerLine, 'utf8')),
    zlib.zstdCompressSync(Buffer.from(body, 'utf8')),
  ])
  fs.writeFileSync(file, out)
}

export function slimFile(logPath, minKB) {
  const st = fs.statSync(logPath)
  if (st.size < minKB * 1024) return { skipped: 'too-small' }
  const records = readRecords(logPath)
  if (records.length === 0) return { skipped: 'empty' }
  const { header, nodes, knobs, lastTitle } = replaySurface(records)
  if (!header) return { skipped: 'no-header' }
  const want = new Set(nodes.map((n) => n.seq))
  const bySeq = new Map()
  for (const ev of records) if (ev && want.has(ev.seq)) bySeq.set(ev.seq, ev)
  const title = lastTitle ? (lastTitle.data && lastTitle.data.title) : undefined
  const events = buildTranscript(header, nodes, bySeq, knobs, title)
  const tmp = logPath + '.slimtmp'
  writeLog(tmp, header, events)
  const newSize = fs.statSync(tmp).size
  if (newSize >= st.size * 0.9) {
    fs.unlinkSync(tmp)
    return { skipped: 'not-smaller', oldSize: st.size, newSize }
  }
  const bak = logPath + '.orig-slim'
  if (fs.existsSync(bak)) fs.unlinkSync(bak)
  fs.renameSync(logPath, bak)
  fs.renameSync(tmp, logPath)
  return { ok: true, oldSize: st.size, newSize, events: events.length }
}

export function apply(ctx, config) {
  const cfg = Object.assign({ enabled: false, minKB: 100, logFile: '' }, config || {})
  if (cfg.logFile) setLogFile(cfg.logFile)
  if (!cfg.enabled) { dbg('disabled'); return }

  const original = ctx.sessionPersistence
  if (!original) { dbg('no sessionPersistence'); return }

  const origLocate = original.locate ? original.locate.bind(original) : undefined

  // ---- 打开时重写：loadStored 前先 slim ----
  const origLoadStored = original.loadStored ? original.loadStored.bind(original) : undefined
  if (origLoadStored) {
    original.loadStored = async function patchedLoadStored(id, signal) {
      try {
        // 找 logPath：需要 header，先走一次 inspect 之前？用 listSnapshots
        let header
        try {
          const snaps = original.listSnapshots ? await original.listSnapshots(signal) : []
          const snap = (snaps || []).find((s) => s && s.header && s.header.id === id)
          if (snap) header = snap.header
        } catch { /* ignore */ }
        if (header && origLocate) {
          const loc = origLocate(header)
          if (loc && loc.path && fs.existsSync(loc.path)) {
            const r = slimFile(loc.path, cfg.minKB)
            if (r.ok) dbg('slim ' + id + ': ' + Math.round(r.oldSize / 1024) + 'KB -> ' + Math.round(r.newSize / 1024) + 'KB (' + r.events + ' events)')
            else if (r.skipped === 'not-smaller') dbg('slim ' + id + ': skip (not smaller)')
          }
        }
      } catch (err) {
        dbg('slim failed for ' + id + ': ' + (err && err.message))
      }
      return origLoadStored(id, signal)
    }
    dbg('patched loadStored (open-time slim)')
  }

  dbg('armed (root=' + (findDeepseekAiRoot() || 'NOT FOUND') + ', minKB=' + cfg.minKB + ')')
}
