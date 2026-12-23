import test from 'node:test'
import assert from 'node:assert/strict'
import {
  AVALON_BASE_URL,
  AVALON_WS_URL,
  isSessionCookiePair,
  extractSessionCookie,
  extractErrorMessage,
  parseServerFrame,
  phaseKeyOf,
  updateCooldown,
  toggleMemberSelection,
  moveSeatOrder,
  buildProposeAction,
  buildVoteAction,
  resolveQuestSubmit,
  buildInspectAction,
  buildAssassinateAction,
} from '../.test-build/utils/avalon-protocol.js'

const TOKEN = 'Eryw9Ws11Rx28s4q4_hrm-hernyb6OfK2yuux_dWfzo'
const PAIR = `avalon_session=${TOKEN}`

test('Avalon 后端地址指向 api.nightdeal.kaiwen.dev', () => {
  assert.equal(AVALON_BASE_URL, 'https://api.nightdeal.kaiwen.dev')
  assert.equal(AVALON_WS_URL, 'wss://api.nightdeal.kaiwen.dev/ws')
})

test('isSessionCookiePair 严格校验键值格式', () => {
  assert.equal(isSessionCookiePair(PAIR), true)
  assert.equal(isSessionCookiePair('avalon_session='), false)
  assert.equal(isSessionCookiePair(`${PAIR}; Path=/`), false)
  assert.equal(isSessionCookiePair('nd_token=abc'), false)
  assert.equal(isSessionCookiePair(null), false)
  assert.equal(isSessionCookiePair(123), false)
})

test('extractSessionCookie 兼容大小写、数组与属性串', () => {
  const setCookie = `${PAIR}; Path=/; Max-Age=2592000; HttpOnly; Secure; SameSite=Lax`
  assert.equal(extractSessionCookie({ 'set-cookie': setCookie }), PAIR)
  assert.equal(extractSessionCookie({ 'Set-Cookie': setCookie }), PAIR)
  assert.equal(extractSessionCookie({ 'SET-COOKIE': [setCookie] }), PAIR)
  assert.equal(extractSessionCookie({ 'set-cookie': ['other=x; Path=/', setCookie] }), PAIR)
  assert.equal(extractSessionCookie({ 'content-type': 'application/json' }), null)
  assert.equal(extractSessionCookie(null), null)
})

test('extractErrorMessage 优先透传服务端中文 error 并处理常见状态码', () => {
  assert.equal(extractErrorMessage(403, { error: '房间密码错误' }, '进房失败'), '房间密码错误')
  assert.equal(extractErrorMessage(400, '{"error":"房间密码不能超过 32 个字符"}', 'x'), '房间密码不能超过 32 个字符')
  assert.equal(extractErrorMessage(429, {}, 'fallback'), '操作过于频繁，请稍后再试')
  assert.equal(extractErrorMessage(503, null, 'fallback'), '服务暂时不可用，请稍后再试')
  assert.equal(extractErrorMessage(418, 'teapot', 'fallback'), 'fallback')
})

test('parseServerFrame 只接受合法 state/error 帧并忽略坏帧', () => {
  const snap = { me: { id: 'u1', nickname: 'a', avatar: '🦉' }, room: null, game: null }
  const parsed = parseServerFrame(JSON.stringify({ type: 'state', data: snap }))
  assert.equal(parsed.type, 'state')
  assert.equal(parsed.snapshot.me.id, 'u1')

  assert.deepEqual(parseServerFrame('{"type":"error","message":"只有队长可以组队"}'), {
    type: 'error',
    message: '只有队长可以组队',
  })
  assert.deepEqual(parseServerFrame('{"type":"error"}'), { type: 'error', message: '操作被拒绝' })
  assert.equal(parseServerFrame('not json'), null)
  assert.equal(parseServerFrame(''), null)
  assert.equal(parseServerFrame(null), null)
  assert.equal(parseServerFrame(new Uint8Array([1])), null)
  assert.equal(parseServerFrame('{"type":"state"}'), null)
  assert.equal(parseServerFrame('{"type":"other","data":{}}'), null)
})

test('队长选人替换规则与网页一致', () => {
  let sel = []
  sel = toggleMemberSelection(sel, 'a', 2)
  sel = toggleMemberSelection(sel, 'b', 2)
  assert.deepEqual(sel, ['a', 'b'])
  sel = toggleMemberSelection(sel, 'c', 2)
  assert.deepEqual(sel, ['b', 'c'])
  sel = toggleMemberSelection(sel, 'b', 2)
  assert.deepEqual(sel, ['c'])
})

test('moveSeatOrder 边界与交换', () => {
  assert.deepEqual(moveSeatOrder(['a', 'b', 'c'], 1, -1), ['b', 'a', 'c'])
  assert.deepEqual(moveSeatOrder(['a', 'b', 'c'], 2, 1), null)
  assert.deepEqual(moveSeatOrder(['a', 'b', 'c'], 0, -1), null)
  assert.deepEqual(moveSeatOrder(['a', 'b', 'c'], 2, -1), ['a', 'c', 'b'])
})

test('phaseKeyOf 与 updateCooldown 500ms 阶段切换冷却', () => {
  const base = { phase: 'vote', round: 2, reject_count: 1, proposal: { attempt: 3 } }
  assert.equal(phaseKeyOf(base), 'vote:2:3')
  const propose = { phase: 'propose', round: 2, reject_count: 2, proposal: null }
  assert.equal(phaseKeyOf(propose), 'propose:2:2')

  const c1 = updateCooldown({ key: 'a', until: 100 }, 'a', 50)
  assert.equal(c1.until, 100)
  const c2 = updateCooldown({ key: 'a', until: 100 }, 'b', 200)
  assert.deepEqual(c2, { key: 'b', until: 700 })
})

test('好人选失败任务牌绝不发送，只返回本地提示', () => {
  const goodFail = resolveQuestSubmit(false, 'good')
  assert.equal(goodFail.kind, 'hint')
  assert.equal('action' in goodFail, false)
  assert.deepEqual(resolveQuestSubmit(false, 'evil'), {
    kind: 'send',
    action: { type: 'play_quest_card', success: false },
  })
  assert.deepEqual(resolveQuestSubmit(true, 'good'), {
    kind: 'send',
    action: { type: 'play_quest_card', success: true },
  })
  assert.deepEqual(resolveQuestSubmit(null, 'evil'), { kind: 'noop' })
})

test('投票/组队/仙女/刺杀 action 守卫', () => {
  assert.deepEqual(buildVoteAction(true, true, false), { type: 'vote_team', approve: true })
  assert.equal(buildVoteAction(true, false, false), null)
  assert.equal(buildVoteAction(true, true, true), null)

  assert.deepEqual(buildProposeAction(['a', 'b'], 2, true), { type: 'propose_team', member_ids: ['a', 'b'] })
  assert.equal(buildProposeAction(['a'], 2, true), null)
  assert.equal(buildProposeAction(['a', 'a'], 2, true), null)
  assert.equal(buildProposeAction(['a', 'b'], 2, false), null)

  assert.deepEqual(buildInspectAction('p2', true, ['p2'], false), { type: 'inspect_player', target_id: 'p2' })
  assert.equal(buildInspectAction('p3', true, ['p2'], false), null)
  assert.equal(buildInspectAction('p2', false, ['p2'], false), null)
  assert.equal(buildInspectAction('p2', true, ['p2'], true), null)

  assert.deepEqual(buildAssassinateAction('m1', true), { type: 'assassinate', target_id: 'm1' })
  assert.equal(buildAssassinateAction('m1', false), null)
  assert.equal(buildAssassinateAction('', true), null)
})
