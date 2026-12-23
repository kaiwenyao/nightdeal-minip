// 多客户端协议与跨端互通集成测试（针对真实 Go nightdeal 服务 + PostgreSQL 运行）。
// 运行方式（先启动本地 nightdeal Go 服务）：
//   AVALON_TEST_BASE_URL=http://127.0.0.1:18080 \
//   AVALON_TEST_WS_URL=ws://127.0.0.1:18080/ws \
//   AVALON_TEST_FAST_HOST_BASE_URL=http://127.0.0.1:18081 \
//   AVALON_TEST_FAST_HOST_WS_URL=ws://127.0.0.1:18081/ws \
//   npm run test:integration
// 所有小程序侧客户端均直接使用小程序页面同款 AvalonClient（手动 Cookie + 原生 /ws JSON 协议），
// 另混入按网页原生 fetch/WebSocket 协议直连的 WebPeer，验证网页与小程序同房互通。

import assert from 'node:assert/strict'
import { AvalonClient } from '../../.test-build/utils/avalon-client.js'
import { AvalonSessionStore } from '../../.test-build/utils/avalon-session.js'

const BASE_A = process.env.AVALON_TEST_BASE_URL || 'http://127.0.0.1:18080'
const WS_A = process.env.AVALON_TEST_WS_URL || 'ws://127.0.0.1:18080/ws'
const BASE_B = process.env.AVALON_TEST_FAST_HOST_BASE_URL || 'http://127.0.0.1:18081'
const WS_B = process.env.AVALON_TEST_FAST_HOST_WS_URL || 'ws://127.0.0.1:18081/ws'

const sleep = (ms) => new Promise((r) => setTimeout(r, ms))

const privacyViolations = []

function auditPrivacy(label, snap) {
  if (!snap || !snap.game) return
  const g = snap.game
  for (const p of g.players || []) {
    if ('role' in p) privacyViolations.push(`${label}: players[] 泄露 role`)
  }
  if (g.phase !== 'game_over' && g.all_roles !== undefined) {
    privacyViolations.push(`${label}: 非结算阶段泄露 all_roles`)
  }
  if (g.phase === 'vote' && g.proposal) {
    const keys = Object.keys(g.proposal).sort()
    const expected = ['attempt', 'leader_id', 'member_ids', 'pending_ids', 'round', 'voted_count'].sort()
    if (JSON.stringify(keys) !== JSON.stringify(expected)) {
      privacyViolations.push(`${label}: 投票未结算时 proposal 字段异常: ${keys.join(',')}`)
    }
  }
  if (g.phase === 'quest' && g.proposal) {
    const keys = Object.keys(g.proposal).sort()
    const expected = ['attempt', 'leader_id', 'member_ids', 'round'].sort()
    if (JSON.stringify(keys) !== JSON.stringify(expected)) {
      privacyViolations.push(`${label}: 任务阶段 proposal 泄露投票字段: ${keys.join(',')}`)
    }
  }
  for (const q of g.quests || []) {
    const keys = Object.keys(q).sort()
    const expected = ['fail_count', 'round', 'success', 'team_ids'].sort()
    if (JSON.stringify(keys) !== JSON.stringify(expected)) {
      privacyViolations.push(`${label}: quests 泄露个人出牌字段: ${keys.join(',')}`)
    }
  }
}

function makeNodeStorage(sharedMap) {
  return {
    async get(k) { return sharedMap.has(k) ? sharedMap.get(k) : null },
    async set(k, v) { sharedMap.set(k, v) },
    async remove(k) { sharedMap.delete(k) },
  }
}

const nodeHttp = async (spec) => {
  const res = await fetch(spec.url, {
    method: spec.method,
    headers: spec.header,
    body: spec.data !== undefined ? JSON.stringify(spec.data) : undefined,
    signal: AbortSignal.timeout(spec.timeout),
  })
  const text = await res.text()
  const header = {}
  const cookies = typeof res.headers.getSetCookie === 'function'
    ? res.headers.getSetCookie()
    : (res.headers.get('set-cookie') ? [res.headers.get('set-cookie')] : [])
  if (cookies.length) header['set-cookie'] = cookies.length === 1 ? cookies[0] : cookies
  let data = text
  try { data = JSON.parse(text) } catch { /* keep text */ }
  return { statusCode: res.status, data, header }
}

const nodeOpenSocket = (spec) => {
  const ws = new WebSocket(spec.url, { headers: spec.header })
  const handlers = {}
  ws.addEventListener('open', () => handlers.open && handlers.open())
  ws.addEventListener('message', (ev) => handlers.message && handlers.message(typeof ev.data === 'string' ? ev.data : String(ev.data)))
  ws.addEventListener('close', (ev) => handlers.close && handlers.close({ code: ev.code, reason: ev.reason }))
  ws.addEventListener('error', (ev) => handlers.error && handlers.error(ev))
  return {
    send: (data) => ws.send(data),
    close: () => ws.close(),
    onOpen: (cb) => { handlers.open = cb },
    onMessage: (cb) => { handlers.message = cb },
    onClose: (cb) => { handlers.close = cb },
    onError: (cb) => { handlers.error = cb },
  }
}

function makeMpPeer(label, sharedMap = new Map(), urls = { baseUrl: BASE_A, wsUrl: WS_A }) {
  const store = new AvalonSessionStore(makeNodeStorage(sharedMap), 'cookie')
  const client = new AvalonClient({
    store,
    baseUrl: urls.baseUrl,
    wsUrl: urls.wsUrl,
    http: nodeHttp,
    openSocket: nodeOpenSocket,
  })
  const errors = []
  let lastErr = null
  client.subscribe((s) => {
    if (s.error && s.error !== lastErr) errors.push(s.error)
    lastErr = s.error
    auditPrivacy(label, s.snap)
  })
  return {
    kind: 'minip',
    label,
    sharedMap,
    urls,
    client,
    errors,
    get id() { return client.getState().me?.id },
    get snap() { return client.getState().snap },
    async start(nick, avatar) {
      await client.start()
      if (!client.getState().me) {
        const ok = await client.enterSession(nick, avatar)
        assert.equal(ok, true, `${label} enterSession failed: ${client.getState().error}`)
      }
    },
    send(action) { return client.send(action) },
    destroy() { client.destroy() },
  }
}

/** 按网页 App.tsx 原生 fetch + WebSocket 协议直连的网页客户端（不依赖 AvalonClient）。 */
class WebPeer {
  constructor(label) {
    this.kind = 'web'
    this.label = label
    this.cookie = null
    this.me = null
    this.snap = null
    this.errors = []
    this.ws = null
    this.wsOpen = false
  }

  async http(method, path, body) {
    const headers = { 'content-type': 'application/json' }
    if (this.cookie) headers.cookie = this.cookie
    const res = await fetch(BASE_A + path, { method, headers, body: body ? JSON.stringify(body) : undefined })
    const rawCookie = res.headers.get('set-cookie')
    if (rawCookie) this.cookie = rawCookie.split(';')[0]
    const data = await res.json()
    if (!res.ok) throw new Error(`${this.label} ${method} ${path} failed: ${data.error}`)
    return data
  }

  async login(nick, avatar) {
    const d = await this.http('POST', '/api/session', { nickname: nick, avatar })
    this.me = d.user
    this.openWs()
    await waitFor(`${this.label} ws state`, () => this.snap)
  }

  openWs() {
    this.ws = new WebSocket(WS_A, { headers: { cookie: this.cookie } })
    this.ws.addEventListener('open', () => { this.wsOpen = true })
    this.ws.addEventListener('close', () => { this.wsOpen = false })
    this.ws.addEventListener('message', (ev) => {
      const msg = JSON.parse(ev.data)
      if (msg.type === 'state') {
        this.snap = msg.data
        auditPrivacy(this.label, this.snap)
      } else if (msg.type === 'error') {
        this.errors.push(msg.message)
      }
    })
  }

  get id() { return this.me?.id }
  get myRole() { return this.snap?.game?.my_role }

  send(obj) {
    this.ws.send(JSON.stringify(obj))
  }

  destroy() {
    try { this.ws?.close() } catch { /* ignore */ }
  }
}

function peerAdapter(peer) {
  return {
    kind: peer.kind,
    label: peer.label,
    get id() { return peer.id },
    get snap() { return peer.snap },
    get myRole() { return peer.snap?.game?.my_role || (peer.myRole ?? null) },
    send: (a) => peer.send(a),
  }
}

async function waitFor(label, fn, timeoutMs = 8000) {
  const start = Date.now()
  if (privacyViolations.length) throw new Error('隐私检查失败: ' + privacyViolations.join('; '))
  while (Date.now() - start < timeoutMs) {
    const v = fn()
    if (v) return v
    await sleep(30)
  }
  throw new Error(`等待超时: ${label} (${timeoutMs}ms)`)
}

function adaptersOf(peers) {
  return peers.map(peerAdapter)
}

function findLeader(peers) {
  return peers.find((p) => p.snap?.game?.can_propose)
}

/** 所有对局统一按服务端阶段驱动（适配网页客户端 + 小程序客户端混合）。 */
async function driveGame(peers, opts = {}) {
  const p = peers
  const adapters = adaptersOf(p)
  const sent = new Set()
  const maxMs = opts.maxMs || 30000
  const deadline = Date.now() + maxMs
  const onPhaseSeen = opts.onPhaseSeen || (async () => {})
  const visited = new Set()
  let voteProgressChecked = false

  while (Date.now() < deadline) {
    if (privacyViolations.length) throw new Error('隐私检查失败: ' + privacyViolations.join('; '))
    const snaps = adapters.map((a) => a.snap).filter(Boolean)
    if (snaps.length !== adapters.length) {
      await sleep(40)
      continue
    }
    const first = snaps[0].game
    if (!first) {
      await sleep(40)
      continue
    }

    const allOver = snaps.every((s) => s.game && s.game.phase === 'game_over')
    if (allOver) {
      const winners = new Set(snaps.map((s) => `${s.game.winner}|${s.game.win_reason}`))
      assert.equal(winners.size, 1, '所有客户端看到的胜负结果必须一致')
      return snaps[0].game
    }

    // 所有玩家应处于同一阶段（容忍毫秒级推送先后，等到一致再动作）
    const allSamePhase = snaps.every((s) => s.game && s.game.phase === first.phase && s.game.round === first.round)
    if (!allSamePhase) {
      await sleep(30)
      continue
    }

    const g = first
    const visitKey = `${g.phase}:${g.round}:${g.proposal ? g.proposal.attempt : g.reject_count}`
    if (!visited.has(visitKey)) {
      visited.add(visitKey)
      await onPhaseSeen(g.phase, g.round, p)
    }

    if (g.phase === 'role_reveal') {
      for (const a of adapters) {
        if (a.snap.game.can_confirm_role && !sent.has(`${visitKey}:${a.id}:confirm`)) {
          sent.add(`${visitKey}:${a.id}:confirm`)
          a.send({ type: 'confirm_role' })
        }
      }
    } else if (g.phase === 'propose') {
      const leader = findLeader(p)
      if (leader && !sent.has(`${visitKey}:propose`)) {
        const members = opts.pickTeam
          ? opts.pickTeam(g, adapters, leader.id)
          : g.players.slice(0, g.team_size).map((x) => x.id)
        assert.equal(members.length, g.team_size)
        sent.add(`${visitKey}:propose`)
        leader.send({ type: 'propose_team', member_ids: members })
      }
    } else if (g.phase === 'vote') {
      for (const a of adapters) {
        if (a.snap.game.can_vote && !sent.has(`${visitKey}:${a.id}:vote`)) {
          sent.add(`${visitKey}:${a.id}:vote`)
          const approve = opts.voteDecider ? opts.voteDecider(a, g) : true
          a.send({ type: 'vote_team', approve })
        }
      }
      if (!voteProgressChecked) {
        const votedCount = g.proposal ? g.proposal.voted_count : 0
        if (votedCount > 0 && votedCount < g.players.length) {
          voteProgressChecked = true
          assert.ok(g.proposal.pending_ids.length === g.players.length - votedCount, '投票进度与未投人数一致')
        }
      }
    } else if (g.phase === 'quest') {
      for (const a of adapters) {
        if (a.snap.game.can_play_quest && !sent.has(`${visitKey}:${a.id}:quest`)) {
          sent.add(`${visitKey}:${a.id}:quest`)
          const wantSuccess = opts.questDecider ? opts.questDecider(a, g) : true
          const success = a.myRole.team === 'good' ? true : wantSuccess
          a.send({ type: 'play_quest_card', success })
        }
      }
    } else if (g.phase === 'lady' && g.lady) {
      const holder = p.find((x) => x.snap?.game?.can_inspect)
      if (holder && !sent.has(`${visitKey}:inspect`)) {
        sent.add(`${visitKey}:inspect`)
        const holderId = holder.id
        const beforeChecks = holder.snap.game.lady.my_checks.length
        const targets = holder.snap.game.lady.inspectable_ids
        assert.ok(targets.length > 0, '仙女有可查验目标')
        const targetId = targets[0]
        holder.send({ type: 'inspect_player', target_id: targetId })
        await waitFor('仙女查验结算并移交', () => {
          const s = holder.snap.game
          return s.phase !== 'lady' && s.lady && s.lady.holder_id === targetId
        })
        // 查验结果只发给当时的持有人；本人加入用过名单；新持有人为被查者
        assert.equal(holder.snap.game.lady.my_checks.length, beforeChecks + 1)
        assert.equal(holder.snap.game.lady.inspectable_ids.includes(holderId), false)
        for (const other of p) {
          if (other !== holder && other.id !== holderId) {
            const ids = (other.snap.game.lady.my_checks || []).map((c) => `${c.round}:${c.target_id}`)
            assert.equal(ids.includes(`${g.round}:${targetId}`), false, '未持有仙女者看不到别人查验结果')
          }
        }
      }
    } else if (g.phase === 'assassinate') {
      const assassin = p.find((x) => x.snap?.game?.can_assassinate)
      if (assassin && !sent.has(`${visitKey}:assassinate`)) {
        sent.add(`${visitKey}:assassinate`)
        const targetId = opts.assassinTarget ? opts.assassinTarget(adapters) : assassin.snap.game.players[0].id
        assassin.send({ type: 'assassinate', target_id: targetId })
      }
    }
    await sleep(30)
  }
  const diag = p.map((x) => `${x.label}:room=${x.snap?.room?.code}/${x.snap?.room?.status}:phase=${x.snap?.game?.phase}:errs=${JSON.stringify(x.errors.slice(-3))}`).join('\n')
  throw new Error(`牌局驱动超时，卡在阶段: ${JSON.stringify(adapters[0].snap?.game?.phase)} round=${adapters[0].snap?.game?.round} reject=${adapters[0].snap?.game?.reject_count}\n${diag}`)
}

/** 从各客户端“自己可见的 my_role”汇总阵营映射（编排脚本专用，绝不跨客户端发给任何人）。 */
function teamMapOf(peers) {
  const m = new Map()
  for (const p of peers) {
    const role = p.snap?.game?.my_role
    if (role) m.set(p.id, role.team)
  }
  return m
}

function pickTeamWithExactEvils(adapters, size, evilCount) {
  const first = adapters[0].snap.game
  const tm = teamMapOf(adapters.map((a) => ({
    id: a.id,
    snap: a.snap,
  })))
  const evils = first.players.filter((p) => tm.get(p.id) === 'evil').map((p) => p.id)
  const goods = first.players.filter((p) => tm.get(p.id) === 'good').map((p) => p.id)
  assert.ok(evils.length >= evilCount && goods.length >= size - evilCount)
  return [...evils.slice(0, evilCount), ...goods.slice(0, size - evilCount)]
}

async function createMpRoom(host, guests, password, settings = null) {
  await host.start('房主' + Math.floor(Math.random() * 10000), '🦉')
  const code = await host.client.createRoom(password)
  assert.ok(code && /^\d{4}$/.test(code), '房间号是 4 位数字')
  await waitFor('房主收到大厅快照', () => host.snap?.room?.code === code)
  for (let i = 0; i < guests.length; i++) {
    const g = guests[i]
    await g.start('玩家' + i + '-' + Math.floor(Math.random() * 10000), '🦊')
    const joined = await g.client.joinRoom(code, password)
    assert.equal(joined, code, `${g.label} 进房成功: ${g.client.getState().error}`)
  }
  await waitFor(`全员进入大厅(${code})`, () => {
    return [host, ...guests].every((x) => x.snap?.room?.code === code && x.snap.room.players.length === guests.length + 1 && x.client.getState().connected)
  })
  if (settings) {
    for (const [k, v] of Object.entries(settings)) {
      host.client.send({ type: 'update_settings', [k]: v })
      await sleep(80)
    }
    await waitFor('设置同步', () => Object.entries(settings).every(([k, v]) => host.snap.room.settings[k] === v))
  }
  return code
}

async function leaveAll(peers) {
  for (const p of peers) {
    try {
      if (p.kind === 'minip') {
        const room = p.snap?.room
        const gameOver = !room || room.status === 'lobby' || p.snap?.game?.phase === 'game_over'
        if (room && gameOver) {
          p.client.send({ type: 'leave_room' })
        }
      } else if (p.snap?.room) {
        p.send({ type: 'leave_room' })
      }
    } catch { /* ignore */ }
  }
  await sleep(400)
  for (const p of peers) p.destroy()
}

async function scenarioLobbyAndSession() {
  console.log('▶ S1 会话/密码房/设置权限/排座/离线禁开局/重启回房/踢人')
  const host = makeMpPeer('host')
  const guests = Array.from({ length: 4 }, (_, i) => makeMpPeer('g' + i))
  try {
    // 密码房密码错误提示
    await host.start('房主S1', '🦉')
    const code = await host.client.createRoom('pw123')
    assert.ok(/^\d{4}$/.test(code))
    await guests[0].start('g0', '🦊')
    assert.equal(await guests[0].client.joinRoom(code, 'wrong-pw'), null)
    assert.ok(guests[0].client.getState().error, '错误密码有明确提示')

    const rest = []
    for (const g of guests) {
      if (g !== guests[0]) {
        await g.start(g.label, '🐺')
      }
      const c = await g.client.joinRoom(code, 'pw123')
      assert.equal(c, code)
      rest.push(g)
    }
    await waitFor('5 人到齐', () => host.snap?.room?.players.length === 5 && guests.every((g) => g.snap?.room?.players.length === 5))
    for (const g of guests) await waitFor('WS 连接', () => g.client.getState().connected)

    // 非房主改设置被拒绝
    const g0BeforeErr = guests[0].errors.length
    guests[0].send({ type: 'update_settings', mordred: true })
    await waitFor('非房主改设置报错', () => guests[0].errors.length > g0BeforeErr)
    assert.equal(host.snap.room.settings.mordred, false)

    // 房主排座
    const beforeIds = host.snap.room.players.map((p) => p.id)
    const rotated = [beforeIds[2], beforeIds[0], beforeIds[1], beforeIds[3], beforeIds[4]]
    host.client.send({ type: 'reorder_seats', user_ids: rotated })
    await waitFor('座位顺序同步', () => JSON.stringify(host.snap.room.players.map((p) => p.id)) === JSON.stringify(rotated))
    assert.deepEqual(host.snap.room.players.map((p) => p.seat), [1, 2, 3, 4, 5])

    // 5 人勾奥伯伦 → config_warning + start_game 服务端拒绝
    host.client.send({ type: 'update_settings', oberon: true })
    await waitFor('奥伯伦 config_warning', () => host.snap.room.config_warning !== '')
    const hErrBefore = host.errors.length
    host.client.send({ type: 'start_game' })
    await waitFor('角色不匹配开局报错', () => host.errors.length > hErrBefore)
    assert.ok(host.snap.room && host.snap.room.status === 'lobby')
    host.client.send({ type: 'update_settings', oberon: false })
    await waitFor('config_warning 清除', () => host.snap.room.config_warning === '')

    // 某玩家杀进程（断 WS，Cookie 留在本地 storage）→ 离线禁开局
    const target = guests[3]
    const targetMap = target.sharedMap
    const targetId = target.id
    target.destroy()
    await waitFor('其他端看到离线', () => {
      const p = host.snap.room.players.find((x) => x.id === targetId)
      return p && !p.online
    }, 10000)
    const hErr2 = host.errors.length
    host.client.send({ type: 'start_game' })
    await waitFor('离线开局被拒绝', () => host.errors.length > hErr2)
    assert.ok(host.errors[hErr2].includes('不在线'))
    assert.equal(host.snap.room.status, 'lobby')

    // 同一本地 storage 重启小程序 → Cookie 恢复回房并恢复在线
    const revived = makeMpPeer('g3-revived', targetMap)
    await revived.start('任意昵称', '🐺')
    assert.equal(revived.client.getState().me.id, targetId, '重启后玩家 ID 不变（座位保留）')
    await waitFor('重启后回到原房间且全员在线', () => {
      return revived.snap?.room?.code === code
        && host.snap.room.players.every((p) => p.online)
        && revived.client.getState().connected
    }, 10000)

    // 房主踢人（服务端行为）→ 被踢者 room=null，身份会话仍在
    // revived 是 g3 的新客户端，保持在线；把原 g2 替换为重连后的 kicked
    guests[2].client.destroy()
    const kicked = makeMpPeer('g2-kick', guests[2].sharedMap)
    await kicked.start('g2', '🐱')
    await waitFor('全员重连在线', () => host.snap.room.players.every((p) => p.online) && kicked.snap?.room?.code === code && revived.snap?.room?.code === code)
    const g2Id = kicked.id
    host.client.send({ type: 'kick_player', target_id: g2Id })
    await waitFor('被踢者收到 room=null 且 me 保留', () => kicked.snap && kicked.snap.room === null && kicked.snap.me?.id === g2Id)
    await waitFor('其余人看到 4 人', () => host.snap.room.players.length === 4)
    assert.equal(await kicked.client.joinRoom(code, 'pw123'), code)
    await waitFor('被踢后可重新加入恢复 5 人', () => host.snap.room.players.length === 5)

    await leaveAll([host, guests[0], guests[1], revived, kicked])
    console.log('✔ S1 通过')
  } finally {
    host.destroy()
    for (const g of guests) g.destroy()
  }
}

async function scenarioCrossPlatformFive() {
  console.log('▶ S2 网页协议客户端当房主 + 4 个小程序客户端同房对局（3 任务成功 → 刺中梅林）')
  const webHost = new WebPeer('webHost')
  const mps = Array.from({ length: 4 }, (_, i) => makeMpPeer('mp' + i))
  try {
    await webHost.login('网页房主', '🦁')
    const r = await webHost.http('POST', '/api/rooms', { password: '' })
    const code = r.code
    await waitFor('网页房主收到房间快照', () => webHost.snap?.room?.code === code)
    for (const mp of mps) {
      await mp.start('小程序' + mp.label, '🦊')
      assert.equal(await mp.client.joinRoom(code, ''), code)
    }
    await waitFor('跨端 5 人同房', () => webHost.snap.room.players.length === 5 && mps.every((m) => m.snap?.room?.code === code))
    webHost.send({ type: 'start_game' })

    const peers = [webHost, ...mps]
    // 非刺客在刺杀前不能操作（role_reveal 阶段验证 propose 拒绝）
    await waitFor('进入身份揭示', () => mps[0].snap?.game?.phase === 'role_reveal')
    const mpErrBefore = mps[0].errors.length
    mps[0].send({ type: 'propose_team', member_ids: [webHost.id, mps[0].id] })
    await waitFor('身份阶段不能组队报错', () => mps[0].errors.length > mpErrBefore)

    const over = await driveGame(peers, {
      questDecider: () => true,
      assassinTarget: (adapters) => adapters.find((a) => a.myRole.role === 'merlin').id,
    })
    assert.equal(over.winner, 'evil')
    assert.equal(over.win_reason, '刺客成功刺杀了梅林，坏人翻盘获胜')
    assert.equal(over.all_roles.length, 5)
    assert.equal(over.quests.filter((q) => q.success).length, 3)

    // 结算后非房主小程序直接离开，剩余玩家仍能查看结果
    const leaver = mps[0]
    leaver.client.send({ type: 'leave_room' })
    await waitFor('离开者 room=null', () => leaver.snap && leaver.snap.room === null)
    await waitFor('剩余玩家仍可查看结算', () => webHost.snap.room && webHost.snap.game?.phase === 'game_over' && webHost.snap.room.players.length === 4)

    // 房主回大厅再来一局按钮（back_to_lobby）
    webHost.send({ type: 'back_to_lobby' })
    await waitFor('回大厅后状态重置', () => webHost.snap.room.status === 'lobby' && webHost.snap.game === null)

    await leaveAll([webHost, ...mps])
    console.log('✔ S2 通过（跨端同房互通、身份揭示阶段校验、刺杀梅林成功、结算离开与回大厅）')
  } finally {
    webHost.destroy()
    for (const m of mps) m.destroy()
  }
}

async function scenarioSevenLadyAndDoubleFail() {
  console.log('▶ S3 7 人局：莫德雷德+湖中仙女、投票/查验隐私、第 4 轮双失败规则、刺杀失败')
  const host = makeMpPeer('h7')
  const guests = Array.from({ length: 6 }, (_, i) => makeMpPeer('g7-' + i))
  try {
    const code = await createMpRoom(host, guests, '', { mordred: true, lady: true })
    // 7 人同时勾 mordred + oberon 超出普通爪牙空位 → config_warning
    host.client.send({ type: 'update_settings', oberon: true })
    await waitFor('7人双可选坏人 config_warning', () => host.snap.room.config_warning !== '')
    host.client.send({ type: 'update_settings', oberon: false })
    await waitFor('取消奥伯伦后警告消失', () => host.snap.room.config_warning === '')
    assert.ok(host.snap.room.settings.mordred && host.snap.room.settings.lady)
    host.client.send({ type: 'start_game' })

    const peers = [host, ...guests]
    let ladyRoundTwoChecked = false
    let roundOneTeamByRole = false
    let doubleFailVerified = false

    await driveGame(peers, {
      pickTeam: (g, adapters) => {
        // 第 4 轮选恰好 1 名坏人的队伍（验证 2 张失败才失败）
        if (g.round === 4) {
          return pickTeamWithExactEvils(adapters, g.team_size, 1)
        }
        // 第 2 轮队伍里带恰好 1 名坏人好出 1 张失败票
        if (g.round === 2) {
          return pickTeamWithExactEvils(adapters, g.team_size, 1)
        }
        return g.players.slice(0, g.team_size).map((x) => x.id)
      },
      questDecider: (a, g) => {
        // 第 2 轮：让队伍里的坏人出失败（出 1 张失败票），第 4 轮同理
        if ((g.round === 2 || g.round === 4) && a.myRole.team === 'evil') return false
        return true
      },
      onPhaseSeen: async (phase, round, allPeers) => {
        if (phase === 'quest' && round === 4) {
          const g = allPeers[0].snap.game
          assert.equal(g.required_fails, 2)
          assert.equal(g.quest_board[3].double_fail, true)
          doubleFailVerified = true
        }
        if (phase === 'lady' && round === 2) {
          const holderPeer = allPeers.find((p) => p.snap.game.can_inspect)
          assert.ok(holderPeer, '第 2 轮进入仙女阶段且有持有人')
          // 非持有人尝试查验 → 服务端拒绝（随后由 driveGame 驱动持有人正常查验并验证隐私）
          const other = allPeers.find((p) => p !== holderPeer)
          const otherErrBefore = other.errors.length
          other.send({ type: 'inspect_player', target_id: holderPeer.id })
          await waitFor('非持有人查验被拒', () => other.errors.length > otherErrBefore)
          ladyRoundTwoChecked = true
        }
        if (phase === 'quest' && round === 1) roundOneTeamByRole = true
      },
      assassinTarget: (adapters) => {
        // 刺杀非梅林 → 好人获胜
        const merlin = adapters.find((a) => a.myRole.role === 'merlin')
        return adapters.find((a) => a.id !== merlin.id).id
      },
    })

    assert.equal(ladyRoundTwoChecked, true, '湖中仙女查验与移交已验证')
    assert.equal(roundOneTeamByRole, true)
    assert.equal(doubleFailVerified, true, '第 4 轮双失败标记与规则已验证')
    // 第 4 轮 1 张失败票但任务成功（2 失败才失败）
    const finalSnap = peers[0].snap.game
    assert.equal(finalSnap.quests.find((q) => q.round === 4).success, true, '第 4 轮 1 张失败票任务应成功')
    assert.equal(finalSnap.quests.find((q) => q.round === 4).fail_count, 1)
    assert.equal(finalSnap.winner, 'good')
    assert.equal(finalSnap.win_reason, '刺客未能刺中梅林，梅林活了下来')

    await leaveAll(peers)
    console.log('✔ S3 通过')
  } finally {
    host.destroy()
    for (const g of guests) g.destroy()
  }
}

async function scenarioFiveRejectsAndAbort() {
  console.log('▶ S4 连续 5 次否决坏人获胜（含历史票型公开）与房主作废本局')
  const host = makeMpPeer('h5r')
  const guests = Array.from({ length: 4 }, (_, i) => makeMpPeer('g5r' + i))
  try {
    const code = await createMpRoom(host, guests, '', null)
    host.client.send({ type: 'start_game' })
    const peers = [host, ...guests]
    const over = await driveGame(peers, {
      voteDecider: () => false,
    })
    assert.equal(over.winner, 'evil')
    assert.equal(over.win_reason, '同一轮连续 5 次组队提案被否决')
    assert.equal(over.proposals_history.length, 5)
    assert.equal(over.reject_count, 5)
    for (const p of over.proposals_history) {
      assert.equal(p.result, 'rejected')
      assert.equal(p.approves, 0)
      assert.equal(Object.keys(p.votes).length, 5, '结算后公开每人票型')
    }

    // 再来一局：房主 back_to_lobby → 开局后非房主作废被拒 → 房主 abort_game 成功
    host.client.send({ type: 'back_to_lobby' })
    await waitFor('回到大厅', () => host.snap.room.status === 'lobby' && host.snap.game === null)
    host.client.send({ type: 'start_game' })
    await waitFor('新一局开始', () => host.snap.room.status === 'playing' && !!host.snap.game)

    const nonHostErr = guests[0].errors.length
    guests[0].client.send({ type: 'abort_game' })
    await waitFor('非房主作废被拒', () => guests[0].errors.length > nonHostErr)
    assert.ok(host.snap.game !== null)

    host.client.send({ type: 'abort_game' })
    await waitFor('房主作废回大厅', () => host.snap.room.status === 'lobby' && host.snap.game === null && guests.every((g) => g.snap?.room?.status === 'lobby'))

    assert.equal(code.length, 4)
    await leaveAll(peers)
    console.log('✔ S4 通过')
  } finally {
    host.destroy()
    for (const g of guests) g.destroy()
  }
}

async function scenarioGoodFailServerGuard() {
  console.log('▶ S5 服务端好人出失败牌拒绝（防抓包绕过）与开局阶段角色不泄露')
  const host = makeMpPeer('hg')
  const guests = Array.from({ length: 4 }, (_, i) => makeMpPeer('gg' + i))
  try {
    await createMpRoom(host, guests, '', null)
    host.client.send({ type: 'start_game' })
    const peers = [host, ...guests]
    let tested = false
    await driveGame(peers, {
      pickTeam: (g, adapters) => pickTeamWithExactEvils(adapters, g.team_size, 1),
      onPhaseSeen: async (phase, round, allPeers) => {
        if (phase === 'quest' && round === 1 && !tested) {
          tested = true
          const goodInTeam = allPeers.find((p) => p.snap.game.can_play_quest && p.snap.game.my_role.team === 'good')
          if (goodInTeam) {
            const before = goodInTeam.errors.length
            // 恶意抓包绕过前端直接发失败牌 → 服务端拒绝
            goodInTeam.send({ type: 'play_quest_card', success: false })
            await waitFor('好人出失败被服务端拒绝', () => goodInTeam.errors.length > before)
            assert.ok(goodInTeam.errors[before].includes('好人只能出成功票'))
            assert.equal(goodInTeam.snap.game.my_quest_submitted, false, '被拒绝后不计入已出牌')
          }
        }
      },
      questDecider: () => true,
    })
    assert.equal(tested, true)
    await leaveAll(peers)
    console.log('✔ S5 通过')
  } finally {
    host.destroy()
    for (const g of guests) g.destroy()
  }
}

async function scenarioHostTimeoutTransfer() {
  const alive = await fetch(BASE_B + '/api/health', { signal: AbortSignal.timeout(2000) })
    .then((r) => r.ok)
    .catch(() => false)
  if (!alive) {
    console.log('▶ S6 跳过（未启动 18081 短房主超时服务；可用 AVALON_TEST_FAST_HOST_* 指定）')
    return
  }
  console.log('▶ S6 房主掉线超过阈值自动转移（HOST_TRANSFER_TIMEOUT=3s 测试实例）')
  const urls = { baseUrl: BASE_B, wsUrl: WS_B }
  const host = makeMpPeer('hostB', new Map(), urls)
  const guests = Array.from({ length: 4 }, (_, i) => makeMpPeer('gB' + i, new Map(), urls))
  try {
    await host.start('转移房主', '🦉')
    const code = await host.client.createRoom('')
    for (let i = 0; i < guests.length; i++) {
      await guests[i].start('成员B' + i, '🐯')
      await guests[i].client.joinRoom(code, '')
    }
    await waitFor('S6 全员在线', () => host.snap?.room?.players.length === 5 && host.snap.room.players.every((p) => p.online))

    const oldHostId = host.id
    const hostStorage = host.sharedMap
    // 房主彻底断线（杀进程，不主动 leave_room）
    host.destroy()
    await waitFor('房主掉线后自动转移房主身份', () => {
      const s = guests[0].snap?.room
      return s && s.host_id !== oldHostId ? s.host_id : null
    }, 12000)
    const newHostId = guests[0].snap.room.host_id
    const newHostPlayer = guests[0].snap.room.players.find((p) => p.id === newHostId)
    assert.ok(newHostPlayer && newHostPlayer.online, '新房主在线')

    // 原房主重连回来：座位/房间保留，但房主身份不抢回
    const hostBack = makeMpPeer('hostB-back', hostStorage, urls)
    await hostBack.start('转移房主', '🦉')
    await waitFor('原房主回房看到新房主', () => hostBack.snap?.room?.code === code && hostBack.snap.room.host_id === newHostId)
    assert.equal(hostBack.snap.room.players.length, 5)

    await leaveAll([hostBack, ...guests])
    console.log('✔ S6 通过')
  } finally {
    host.destroy()
    for (const g of guests) g.destroy()
  }
}

async function main() {
  const health = await fetch(BASE_A + '/api/health').then((r) => r.json())
  assert.equal(health.status, 'ok')
  await scenarioLobbyAndSession()
  await scenarioCrossPlatformFive()
  await scenarioSevenLadyAndDoubleFail()
  await scenarioFiveRejectsAndAbort()
  await scenarioGoodFailServerGuard()
  await scenarioHostTimeoutTransfer()
  if (privacyViolations.length) throw new Error(privacyViolations.join('\n'))
  console.log('\n✅ 全部小程序-Go 后端集成与跨端互通场景通过，隐私审计 0 泄露。')
}

main().catch((err) => {
  console.error('\n❌ 集成测试失败:', err && err.stack ? err.stack : err)
  process.exit(1)
})
