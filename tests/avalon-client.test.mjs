import test from 'node:test'
import assert from 'node:assert/strict'
import { AvalonClient } from '../.test-build/utils/avalon-client.js'
import { AvalonSessionStore } from '../.test-build/utils/avalon-session.js'

const TOKEN_A = 'A1w9Ws11Rx28s4q4_hrm-hernyb6OfK2yuux_dWfzo1'
const TOKEN_B = 'B2w9Ws11Rx28s4q4_hrm-hernyb6OfK2yuux_dWfzo2'
const PAIR_A = `avalon_session=${TOKEN_A}`
const PAIR_B = `avalon_session=${TOKEN_B}`
const USER_A = { id: 'u-a', nickname: '阿福', avatar: '🦊' }
const USER_B = { id: 'u-b', nickname: '阿汪', avatar: '🐺' }

function makeTimers() {
  let now = 0
  let seq = 1
  const tasks = new Map()
  return {
    api: {
      setTimeout(fn, ms) { const id = seq++; tasks.set(id, { time: now + ms, interval: null, fn }); return id },
      clearTimeout(id) { tasks.delete(id) },
      setInterval(fn, ms) { const id = seq++; tasks.set(id, { time: now + ms, interval: ms, fn }); return id },
      clearInterval(id) { tasks.delete(id) },
    },
    advance(ms) {
      const end = now + ms
      while (true) {
        let nextId = null
        let nextTask = null
        for (const [id, t] of tasks) {
          if (t.time <= end && (!nextTask || t.time < nextTask.time)) {
            nextTask = t
            nextId = id
          }
        }
        if (!nextTask) break
        now = nextTask.time
        if (nextTask.interval !== null) nextTask.time = now + nextTask.interval
        else tasks.delete(nextId)
        nextTask.fn()
      }
      now = end
    },
  }
}

function makeStore(initialCookie = null) {
  const map = new Map()
  if (initialCookie) map.set('avalon_web_session_cookie_v1', initialCookie)
  const storage = {
    async get(k) { return map.has(k) ? map.get(k) : null },
    async set(k, v) { map.set(k, v) },
    async remove(k) { map.delete(k) },
  }
  return { store: new AvalonSessionStore(storage), map }
}

function makeSocketOpener() {
  const sockets = []
  const openSocket = (spec) => {
    const h = {}
    const item = {
      url: spec.url,
      header: spec.header,
      sent: [],
      closed: false,
      emitOpen() { if (h.open) h.open() },
      emitRaw(data) { if (h.message) h.message(data) },
      emitMessage(obj) { if (h.message) h.message(JSON.stringify(obj)) },
      emitClose(info = { code: 1000, reason: 'normal' }) { if (h.close) h.close(info) },
      emitError(err) { if (h.error) h.error(err) },
    }
    const s = {
      send(data) {
        if (item.closed) throw new Error('socket closed')
        item.sent.push(JSON.parse(data))
      },
      close() { item.closed = true },
      onOpen(cb) { h.open = cb },
      onMessage(cb) { h.message = cb },
      onClose(cb) { h.close = cb },
      onError(cb) { h.error = cb },
    }
    sockets.push(item)
    return s
  }
  return { sockets, openSocket }
}

function makeClient({ initialCookie = null, routes = {}, baseUrl = 'http://test.local' } = {}) {
  const timers = makeTimers()
  const sockEnv = makeSocketOpener()
  const { store, map } = makeStore(initialCookie)
  const httpCalls = []
  const http = async (spec) => {
    httpCalls.push(spec)
    const handler = routes[`${spec.method} ${spec.url.replace(baseUrl, '')}`]
    if (!handler) return { statusCode: 404, data: { error: 'not found' }, header: {} }
    const res = typeof handler === 'function' ? await handler(spec) : handler
    return res
  }
  const client = new AvalonClient({
    store,
    baseUrl,
    wsUrl: 'ws://test.local/ws',
    http,
    openSocket: sockEnv.openSocket,
    timers: timers.api,
  })
  return { client, timers, sockets: sockEnv.sockets, httpCalls, map }
}

test('start 用本地 Cookie 调 /api/me 恢复身份与房间，并在 WS 握手只带一份 cookie', async () => {
  const env = makeClient({
    initialCookie: PAIR_A,
    routes: {
      'GET /api/me': (spec) => {
        assert.equal(spec.header.cookie, PAIR_A)
        assert.equal(spec.header.Cookie, undefined)
        return { statusCode: 200, data: { user: USER_A, room_code: '4321' }, header: {} }
      },
    },
  })
  await env.client.start()
  assert.equal(env.client.getState().authChecked, true)
  assert.deepEqual(env.client.getState().me, USER_A)
  assert.equal(env.client.getState().roomCodeHint, '4321')
  assert.equal(env.sockets.length, 1)
  assert.equal(env.sockets[0].url, 'ws://test.local/ws')
  assert.deepEqual(env.sockets[0].header, { cookie: PAIR_A })

  env.sockets[0].emitOpen()
  assert.equal(env.client.getState().connected, true)
  env.sockets[0].emitMessage({ type: 'state', data: { me: USER_A, room: { code: '4321', status: 'lobby' }, game: null } })
  assert.equal(env.client.getState().snap.room.code, '4321')
  env.client.destroy()
})

test('enterSession 持久化新 Cookie，PATCH /api/me 带同一 Cookie；复用 Cookie 时不丢 Cookie', async () => {
  const { store, map } = makeStore(null)
  const timers = makeTimers()
  const sockEnv = makeSocketOpener()
  const calls = []
  let reuseWithoutCookie = false
  const http = async (spec) => {
    calls.push(spec)
    if (spec.url.endsWith('/api/session')) {
      return {
        statusCode: 200,
        data: { user: reuseWithoutCookie ? USER_A : USER_B, room_code: '' },
        header: reuseWithoutCookie ? {} : { 'set-cookie': `avalon_session=${TOKEN_B}; Path=/; HttpOnly; Secure` },
      }
    }
    if (spec.url.endsWith('/api/me') && spec.method === 'PATCH') {
      return { statusCode: 200, data: { user: { ...USER_B, ...spec.data } }, header: {} }
    }
    return { statusCode: 400, data: { error: 'unexpected' }, header: {} }
  }
  const client = new AvalonClient({
    store,
    http,
    openSocket: sockEnv.openSocket,
    timers: timers.api,
  })

  assert.equal(await client.enterSession('阿汪 ', '🐺'), true)
  assert.equal(map.get('avalon_web_session_cookie_v1'), PAIR_B)
  assert.deepEqual(calls[0].header, { 'content-type': 'application/json' })

  assert.equal(await client.updateProfile('新昵称', '🐱'), true)
  assert.equal(calls[1].method, 'PATCH')
  assert.equal(calls[1].header.cookie, PAIR_B)
  assert.equal(client.getState().me.nickname, '新昵称')

  reuseWithoutCookie = true
  assert.equal(await client.enterSession('阿福', '🦊'), true)
  assert.equal(client.getState().me.id, USER_A.id)
  assert.equal(map.get('avalon_web_session_cookie_v1'), PAIR_B)
  // 每次换会话强制重开 WS，最新一次握手带 cookie
  const lastSock = sockEnv.sockets[sockEnv.sockets.length - 1]
  assert.deepEqual(lastSock.header, { cookie: PAIR_B })
  client.destroy()
})

test('start 遇 401 清理 Cookie 且不连 WS；网络错误保留 Cookie 并可由 WS state 救回', async () => {
  const unauthorized = makeClient({
    initialCookie: PAIR_A,
    routes: { 'GET /api/me': { statusCode: 401, data: { error: '尚未进入' }, header: {} } },
  })
  await unauthorized.client.start()
  assert.equal(unauthorized.client.getState().authChecked, true)
  assert.equal(unauthorized.client.getState().me, null)
  assert.equal(unauthorized.client.getState().hasStoredCookie, false)
  assert.equal(unauthorized.map.has('avalon_web_session_cookie_v1'), false)
  assert.equal(unauthorized.sockets.length, 0)
  unauthorized.client.destroy()

  const flaky = makeClient({
    initialCookie: PAIR_A,
    routes: { 'GET /api/me': { statusCode: 503, data: { error: 'db down' }, header: {} } },
  })
  await flaky.client.start()
  assert.equal(flaky.client.getState().hasStoredCookie, true)
  assert.equal(flaky.map.get('avalon_web_session_cookie_v1'), PAIR_A)
  assert.equal(flaky.sockets.length, 1)
  flaky.sockets[0].emitOpen()
  flaky.sockets[0].emitMessage({ type: 'state', data: { me: USER_A, room: null, game: null } })
  assert.equal(flaky.client.getState().me.id, USER_A.id)
  flaky.client.destroy()
})

test('createRoom/joinRoom 参数校验、错误透传、成功同步与 401 处理', async () => {
  let joinStatus = 403
  const env = makeClient({
    initialCookie: PAIR_A,
    routes: {
      'GET /api/me': { statusCode: 200, data: { user: USER_A, room_code: '' }, header: {} },
      'POST /api/rooms': { statusCode: 200, data: { code: '2468' }, header: {} },
      'POST /api/rooms/1357/join': () => joinStatus === 401
        ? { statusCode: 401, data: { error: '请先设置昵称进入' }, header: {} }
        : { statusCode: joinStatus, data: joinStatus === 200 ? { code: '1357' } : { error: '房间密码错误' }, header: {} },
    },
  })
  await env.client.start()
  env.sockets[0].emitOpen()

  assert.equal(await env.client.joinRoom('123', ''), null)
  assert.equal(env.client.getState().error, '请输入 4 位数字房间号')
  assert.equal(env.httpCalls.filter((c) => c.method === 'POST' && c.url.endsWith('/join')).length, 0)

  assert.equal(await env.client.joinRoom('1357', 'bad'), null)
  assert.equal(env.client.getState().error, '房间密码错误')

  joinStatus = 200
  assert.equal(await env.client.joinRoom('1357', 'pw'), '1357')
  assert.ok(env.sockets[0].sent.some((m) => m.type === 'ping'))

  assert.equal(await env.client.createRoom('pw123'), '2468')

  joinStatus = 401
  assert.equal(await env.client.joinRoom('1357', 'x'), null)
  assert.equal(env.client.getState().me, null)
  assert.equal(env.map.has('avalon_web_session_cookie_v1'), false)
  assert.equal(env.client.getState().error, '请先设置昵称进入')
  env.client.destroy()
})

test('WS 错误横幅 6 秒自动消失、坏帧忽略、旧连接事件绝不串扰新连接', async () => {
  const e = makeClient({
    initialCookie: PAIR_A,
    routes: { 'GET /api/me': { statusCode: 200, data: { user: USER_A, room_code: '' }, header: {} } },
  })
  await e.client.start()
  const s1 = e.sockets[0]
    s1.emitOpen()
    assert.equal(e.client.getState().connected, true)

    // 强制重连 → s2，s1 再发消息/关闭都不能影响 s2
    e.client.connectWS(true)
    const s2 = e.sockets[1]
    assert.equal(s1.closed, true)
    assert.equal(e.client.getState().connected, false)
    s1.emitMessage({ type: 'state', data: { me: { ...USER_A, nickname: '旧连接' }, room: null, game: null } })
    s1.emitClose()
    assert.equal(e.client.getState().me.nickname, USER_A.nickname)
    assert.equal(e.client.getState().connected, false)
    e.timers.advance(2000)
    assert.equal(e.sockets.length, 2) // s1 的 close 没有触发多余重连

    s2.emitOpen()
    assert.equal(e.client.getState().connected, true)
    s2.emitRaw('garbage{')
    s2.emitMessage({ type: 'state', data: { me: USER_A, room: null, game: null } })
    s2.emitMessage({ type: 'error', message: '只有队长可以组队' })
    assert.equal(e.client.getState().error, '只有队长可以组队')
    assert.equal(e.client.getState().snap.room, null)
    e.timers.advance(6000)
    assert.equal(e.client.getState().error, null)

  e.client.destroy()
  const countBefore = e.sockets.length
  s2.emitClose()
  e.timers.advance(60000)
  assert.equal(e.sockets.length, countBefore)
})

test('断线 1.2s 重连、10s 握手超时、ping 探测超时与回包取消探测', async () => {
  const e = makeClient({
    initialCookie: PAIR_A,
    routes: { 'GET /api/me': { statusCode: 200, data: { user: USER_A, room_code: '' }, header: {} } },
  })
  await e.client.start()
  const s1 = e.sockets[0]
  s1.emitOpen()

  // 主动 ping 探测，4s 内回包则不重连
  e.client.probe(4000)
  assert.deepEqual(s1.sent[s1.sent.length - 1], { type: 'ping' })
  e.timers.advance(2000)
  s1.emitMessage({ type: 'state', data: { me: USER_A, room: null, game: null } })
  e.timers.advance(5000)
  assert.equal(e.sockets.length, 1)

  // 再次探测无回包 → 超时强制换连接
  e.client.probe(4000)
  e.timers.advance(4000)
  assert.equal(e.sockets.length, 2)
  const s2 = e.sockets[1]
  assert.equal(s1.closed, true)

  // s2 握手 10s 卡死 → 换 s3
  e.timers.advance(10000)
  assert.equal(e.sockets.length, 3)
  const s3 = e.sockets[2]

  // s3 正常打开后断开 → 1.2s 后重连 s4
  s3.emitOpen()
  s3.emitClose()
  assert.equal(e.client.getState().connected, false)
  e.timers.advance(1199)
  assert.equal(e.sockets.length, 3)
  e.timers.advance(1)
  assert.equal(e.sockets.length, 4)
  e.client.destroy()
})

test('心跳 ping、回前台探测与未连接 send 不乐观发送', async () => {
  const e = makeClient({
    initialCookie: PAIR_A,
    routes: { 'GET /api/me': { statusCode: 200, data: { user: USER_A, room_code: '' }, header: {} } },
  })
  await e.client.start()
  const s1 = e.sockets[0]
  assert.equal(e.client.send({ type: 'vote_team', approve: true }), false)
  assert.equal(s1.sent.length, 0)
  assert.equal(e.client.getState().error, '连接尚未恢复，请稍候再试')

  s1.emitOpen()
  s1.emitMessage({ type: 'state', data: { me: USER_A, room: null, game: null } })
  e.timers.advance(20000)
  assert.ok(s1.sent.some((m) => m.type === 'ping'))

  const before = s1.sent.length
  e.client.onForeground()
  assert.equal(s1.sent.length, before + 1)
  s1.emitMessage({ type: 'state', data: { me: USER_A, room: null, game: null } })
  e.client.destroy()
})

test('send 不做乐观锁：发出后不重发，5s 无任何回包只提示并重连同步', async () => {
  const e = makeClient({
    initialCookie: PAIR_A,
    routes: { 'GET /api/me': { statusCode: 200, data: { user: USER_A, room_code: '' }, header: {} } },
  })
  await e.client.start()
  const s1 = e.sockets[0]
  s1.emitOpen()

  assert.equal(e.client.send({ type: 'vote_team', approve: true }), true)
  assert.equal(s1.sent.length, 1)
  e.timers.advance(4999)
  assert.equal(s1.sent.length, 1)
  assert.equal(e.client.getState().connected, true)

  e.timers.advance(1)
  assert.equal(e.client.getState().error, '操作可能未送达，请检查网络后重试')
  assert.equal(e.sockets.length, 2)
  // 原 action 绝不会被自动重发
  assert.equal(s1.sent.filter((m) => m.type === 'vote_team').length, 1)
  assert.equal(e.sockets[1].sent.length, 0)

  // 新连接打开后，5s 内有任意服务端消息 → ack 计时取消
  const s2 = e.sockets[1]
  s2.emitOpen()
  assert.equal(e.client.send({ type: 'vote_team', approve: false }), true)
  e.timers.advance(1000)
  s2.emitMessage({ type: 'state', data: { me: USER_A, room: null, game: null } })
  e.timers.advance(10000)
  assert.equal(e.sockets.length, 2)
  assert.equal(e.client.getState().connected, true)
  e.client.destroy()
})

test('底层 task.send 异步 fail 回调时展示发送失败提示且不改变服务端状态', async () => {
  const timers = makeTimers()
  const { store } = makeStore(PAIR_A)
  const fakeSock = {
    failCb: null,
    openCb: null,
    send(data, onFail) { this.failCb = onFail },
    close() {},
    onOpen(cb) { this.openCb = cb },
    onMessage() {},
    onClose() {},
    onError() {},
  }
  const client = new AvalonClient({
    store,
    http: async () => ({ statusCode: 200, data: { user: USER_A, room_code: '' }, header: {} }),
    openSocket: () => fakeSock,
    timers: timers.api,
  })
  await client.start()
  fakeSock.openCb()
  assert.equal(client.send({ type: 'vote_team', approve: true }), true)
  assert.equal(client.getState().error, null)
  fakeSock.failCb() // 模拟底层异步 fail
  assert.equal(client.getState().error, '消息发送失败，请检查网络后重试')
  client.destroy()
})

test('被踢收到 state(room=null) 只更新快照不清除会话 Cookie，仍可继续操作', async () => {
  const e = makeClient({
    initialCookie: PAIR_A,
    routes: { 'GET /api/me': { statusCode: 200, data: { user: USER_A, room_code: '1234' }, header: {} } },
  })
  await e.client.start()
  const s = e.sockets[0]
  s.emitOpen()
  s.emitMessage({ type: 'state', data: { me: USER_A, room: { code: '1234', status: 'lobby' }, game: null } })
  assert.equal(e.client.getState().snap.room.code, '1234')
  // 被踢：服务端推 room=null 且 me 保留
  s.emitMessage({ type: 'state', data: { me: USER_A, room: null, game: null } })
  assert.equal(e.client.getState().snap.room, null)
  assert.equal(e.client.getState().me.id, USER_A.id)
  assert.equal(e.client.getState().hasStoredCookie, true)
  assert.equal(e.map.get('avalon_web_session_cookie_v1'), PAIR_A)
  // 原连接保持连接，客户端无需重连即可重新进房
  assert.equal(e.client.getState().connected, true)
  e.client.destroy()
})
