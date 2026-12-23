import test from 'node:test'
import assert from 'node:assert/strict'
import {
  buildLobbyView,
  buildGameView,
  initialGameLocalUi,
  beastSrc,
  seatStyle,
  shortName,
  syncGameLocalUi,
} from '../.test-build/utils/avalon-view.js'

const me = { id: 'me', nickname: '我', avatar: '🦊' }
const hostId = 'host'

function makeRoom(overrides = {}) {
  return {
    code: '1234',
    status: 'lobby',
    host_id: hostId,
    has_password: true,
    settings: { mordred: false, oberon: false, lady: false },
    players: [
      { id: 'me', nickname: '我', avatar: '🦊', seat: 1, online: true },
      { id: hostId, nickname: '房主', avatar: '🦁', seat: 2, online: true },
      { id: 'p3', nickname: '离线玩家', avatar: '🐺', seat: 3, online: false },
    ],
    config_warning: '',
    ...overrides,
  }
}

test('大厅：非房主只读、离线提示与禁开局', () => {
  const vm = buildLobbyView(me, makeRoom(), { pickedId: 'p3', confirmKick: true })
  assert.equal(vm.isHost, false)
  assert.equal(vm.startDisabled, true)
  assert.ok(vm.offlineWarning.includes('离线玩家'))
  assert.ok(vm.settings.every((s) => s.disabled))
  assert.equal(vm.tools, null) // 非房主点盾牌不出现管理工具
  assert.equal(vm.title, '还差 2 人')
  assert.equal(vm.emptySeats.length, 2)
})

test('大厅：房主排序/两步踢人/开关禁用态/config_warning/仙女提示', () => {
  const room = makeRoom({
    host_id: 'me',
    settings: { mordred: true, oberon: true, lady: true },
    config_warning: '当前 3 人局不能使用过多可选坏人',
  })
  const vm = buildLobbyView(me, room, { pickedId: 'p3', confirmKick: false })
  assert.equal(vm.isHost, true)
  assert.equal(vm.configWarning, '') // 人没到齐时桌面已写明还差几人，不重复报错
  assert.deepEqual(
    [vm.tools.title, vm.tools.canForward, vm.tools.canBackward, vm.tools.canRemove, vm.tools.confirmKick],
    ['3 号 离线玩家', true, false, true, false],
  )
  assert.equal(buildLobbyView(me, room, { pickedId: 'p3', confirmKick: true }).tools.confirmKick, true)
  const self = buildLobbyView(me, room, { pickedId: 'me', confirmKick: true }).tools
  assert.equal(self.canForward, false)
  assert.equal(self.canRemove, false) // 不能踢自己
  assert.equal(self.confirmKick, false)
  const oberon = vm.settings.find((s) => s.key === 'oberon')
  assert.equal(oberon.disabled, false) // 已勾选时允许关闭
  assert.ok(oberon.desc.includes('请先关掉'))
})

test('大厅：满 5 人后显示配置警告与仙女提示，配置不合法不能开局', () => {
  const players = Array.from({ length: 5 }, (_, i) => ({ id: i ? `p${i}` : 'me', nickname: `玩家${i}`, avatar: '🦊', seat: i + 1, online: true }))
  const bad = buildLobbyView(me, makeRoom({ host_id: 'me', players, settings: { mordred: false, oberon: true, lady: true }, config_warning: '5 到 6 人局不能使用奥伯伦' }), { pickedId: '', confirmKick: false })
  assert.equal(bad.configWarning, '5 到 6 人局不能使用奥伯伦')
  assert.equal(bad.startDisabled, true)
  assert.ok(bad.ladyHint.includes('更适合 7 人以上'))
  const ok = buildLobbyView(me, makeRoom({ host_id: 'me', players }), { pickedId: '', confirmKick: false })
  assert.equal(ok.startDisabled, false)
  assert.equal(ok.title, '5 人到齐')
})

test('圆桌：自己坐正下方，下一位在顺时针方向（屏幕左侧）', () => {
  const at = (i, meIndex, n) => seatStyle(i, meIndex, n).match(/[\d.]+/g).map(Number)
  for (const n of [5, 7, 10]) {
    for (const meIndex of [0, 2, n - 1]) {
      const [left, top] = at(meIndex, meIndex, n)
      assert.equal(left, 50)
      assert.ok(top > 80)
      assert.ok(at((meIndex + 1) % n, meIndex, n)[0] < 50)
    }
  }
})

function makeGame(phase = 'role_reveal', overrides = {}) {
  return {
    id: 'g1',
    phase,
    round: 1,
    leader_id: 'p1',
    leader_seat: 1,
    reject_count: 0,
    team_size: 2,
    required_fails: 1,
    players: [
      { id: 'me', nickname: '我', avatar: '🦊', seat: 1, online: true, role_confirmed: false },
      { id: 'p2', nickname: '甲', avatar: '🦁', seat: 2, online: true },
      { id: 'p3', nickname: '乙', avatar: '🐺', seat: 3, online: true },
      { id: 'p4', nickname: '丙', avatar: '🐯', seat: 4, online: true },
      { id: 'p5', nickname: '丁', avatar: '🐱', seat: 5, online: true },
    ],
    proposal: null,
    proposals_history: [],
    quests: [],
    quest_board: [
      { round: 1, team_size: 2, double_fail: false, status: 'current', fail_count: null },
      { round: 4, team_size: 3, double_fail: true, status: 'pending', fail_count: null },
    ],
    winner: '',
    win_reason: '',
    can_confirm_role: true,
    role_confirmed: false,
    role_confirmed_cnt: 0,
    can_propose: false,
    can_vote: false,
    can_play_quest: false,
    can_inspect: false,
    can_assassinate: false,
    my_role: {
      role: 'loyal',
      name: '忠臣',
      team: 'good',
      team_name: '正义阵营',
      description: 'desc',
      vision: [],
    },
    ...overrides,
  }
}

test('对局：身份按住才显示，view 中不含服务端未下发的他人身份', () => {
  const game = makeGame('role_reveal', {
    my_role: {
      role: 'merlin',
      name: '梅林',
      team: 'good',
      team_name: '正义阵营',
      description: '你是梅林',
      vision: [{ id: 'p3', seat: 3, nickname: '乙', avatar: '🐺', tag: '坏人阵营' }],
    },
  })
  const hidden = buildGameView(game, makeRoom({ status: 'playing' }), me, initialGameLocalUi(0), 600)
  assert.equal(hidden.holdRole, false)
  assert.equal(hidden.isRoleReveal, true)
  assert.deepEqual(hidden.visionRows.map((v) => v.tag), ['坏人阵营', '', '', '']) // 固定四行，形状不泄露角色
  // 非结算阶段桌上绝不能出现身份
  assert.ok(hidden.seats.every((s) => s.roleName === '' && s.team === ''))
  assert.equal(JSON.stringify(hidden).includes('assassin_target_id'), false)
})

test('对局：任务出牌好人与坏人看到完全相同的按钮', () => {
  const evilRole = { role: 'assassin', name: '刺客', team: 'evil', team_name: '邪恶阵营', description: '', vision: [] }
  const g1 = makeGame('quest', { can_play_quest: true, my_role: { role: 'loyal', name: '忠臣', team: 'good', team_name: '正义阵营', description: '', vision: [] } })
  const g2 = makeGame('quest', { can_play_quest: true, my_role: evilRole })
  const ui = { ...initialGameLocalUi(0), questPick: false }
  const v1 = buildGameView(g1, makeRoom({ status: 'playing' }), me, ui, 600)
  const v2 = buildGameView(g2, makeRoom({ status: 'playing' }), me, ui, 600)
  assert.deepEqual(v1.questButtons, v2.questButtons)
  assert.equal(v1.questButtons.length, 2)
  assert.deepEqual(v1.questButtons.map((b) => b.label), ['成功', '失败'])
  const flipped = buildGameView(g1, makeRoom({ status: 'playing' }), me, { ...ui, cardsFlipped: true }, 1000)
  assert.deepEqual(flipped.questButtons.map((b) => [b.label, b.value, b.selected]), [['失败', '0', true], ['成功', '1', false]])
  assert.equal(v1.visionRows.length, 4)
  assert.equal(v1.visionRows[0].text, '你没有额外视野')
})

test('对局：阶段切换重置本地选择并锁 500ms 冷却', () => {
  const ui0 = initialGameLocalUi(0)
  const gPropose = makeGame('propose', { can_propose: true })
  const ui1 = syncGameLocalUi({ ...ui0, selected: ['p2'] }, gPropose, 1000)
  assert.equal(ui1.cooldownKey, 'propose:1:0')
  assert.equal(ui1.cooldownUntil, 1500)
  assert.deepEqual(ui1.selected, [])

  const locked = buildGameView(makeGame('vote', { can_vote: true }), makeRoom({ status: 'playing' }), me, ui1, 1200)
  assert.equal(locked.actionLocked, true)
  const ui2 = syncGameLocalUi(ui1, gPropose, 1200)
  assert.equal(ui2.cooldownUntil, 1500) // 同 key 不推迟冷却
})

test('对局：投票只展示未投名单，不展示具体谁投赞成/否决', () => {
  const game = makeGame('vote', {
    proposal: { round: 1, attempt: 1, leader_id: 'me', member_ids: ['me', 'p2'], pending_ids: ['p3', 'p4'], voted_count: 3 },
    can_vote: false,
    my_vote_submitted: true,
    // 上一轮提案的票已公开，但投票阶段桌上不亮任何票
    proposals_history: [{ round: 1, attempt: 1, leader_id: 'p2', member_ids: ['p2'], result: 'rejected', approves: 1, votes: { me: true } }],
  })
  const vm = buildGameView(game, makeRoom({ status: 'playing' }), me, { ...initialGameLocalUi(0), cooldownKey: 'vote:1:1' }, 1000)
  assert.equal(vm.isVote, true)
  assert.equal(vm.hasProposal, true)
  assert.equal(vm.pendingCount, 2)
  assert.ok(vm.seats.every((s) => s.ballot === ''))
  assert.deepEqual(vm.seats.filter((s) => s.picked).map((s) => s.id), ['me', 'p2'])
  assert.equal(vm.canVote, false)
  assert.equal(vm.votedCount, 3)
})

test('对局：湖中仙女与结算公开、历史票型展开', () => {
  const ladyGame = makeGame('lady', {
    can_inspect: true,
    lady: { enabled: true, holder_id: 'me', inspectable_ids: ['p2'], my_checks: [{ round: 2, target_id: 'p5', target_name: '丁', faction: 'good', faction_label: '好人' }] },
  })
  const lvm = buildGameView(ladyGame, makeRoom({ status: 'playing' }), me, initialGameLocalUi(0), 1000)
  assert.equal(lvm.isLady, true)
  assert.equal(lvm.canInspect, true)
  assert.equal(lvm.pickMode, 'lady')
  assert.equal(lvm.seats.find((p) => p.id === 'p2').disabled, false)
  assert.equal(lvm.seats.find((p) => p.id === 'me').disabled, true)
  assert.equal(lvm.ladyConfirmDisabled, true) // 先选人，再确认
  assert.equal(buildGameView(ladyGame, makeRoom({ status: 'playing' }), me, { ...initialGameLocalUi(0), ladyPick: 'p2' }, 1000).ladyConfirmDisabled, false)
  assert.equal(lvm.holdLady, false)
  assert.equal(lvm.ladyChecks[0].factionLabel, '好人')

  const over = makeGame('game_over', {
    winner: 'evil',
    win_reason: '刺客成功刺杀了梅林，坏人翻盘获胜',
    all_roles: [{ id: 'me', nickname: '我', avatar: '🦊', seat: 1, role: 'merlin', role_name: '梅林', team: 'good' }],
    proposals_history: [{ round: 1, attempt: 1, leader_id: 'me', member_ids: ['me'], result: 'approved', approves: 3, votes: { me: true, p2: false } }],
    quests: [{ round: 1, team_ids: ['me'], fail_count: 1, success: false }],
  })
  const ovm = buildGameView(over, makeRoom({ status: 'playing' }), me, { ...initialGameLocalUi(0), expandedProposal: '1-1' }, 1000)
  assert.equal(ovm.isGameOver, true)
  assert.equal(ovm.centreTitle, '邪恶阵营获胜')
  assert.equal(ovm.seats[0].roleName, '梅林')
  assert.equal(ovm.proposalRecords[0].expanded, true)
  assert.equal(ovm.proposalRecords[0].lines[2].text, '1 号 我')
  assert.equal(ovm.proposalRecords[0].lines[3].text, '2 号 甲、3 号 乙、4 号 丙、5 号 丁')
  assert.equal(ovm.questRecords[0].detail.includes('1 张失败牌'), true)
})

test('回归：进入 quest 阶段时服务端 proposal 不含 pending_ids/voted_count 也不崩溃', () => {
  const questProposal = { round: 1, attempt: 2, leader_id: 'me', member_ids: ['me', 'p2'] } // 与服务端 view.go 一致
  const g = makeGame('quest', {
    proposal: questProposal,
    team_size: 2,
    can_play_quest: true,
    proposals_history: [{ round: 1, attempt: 1, leader_id: 'me', member_ids: ['me', 'p2'], result: 'approved', approves: 3, votes: { me: true, p2: true } }],
  })
  const vm = buildGameView(g, makeRoom({ status: 'playing' }), me, initialGameLocalUi(0), 1000)
  assert.equal(vm.isQuest, true)
  assert.equal(vm.pendingCount, 0)
  assert.equal(vm.votedCount, 0)
  assert.equal(vm.seats.filter((s) => s.picked).length, 2)
  assert.equal(vm.hasProposal, false) // vote 面板不在 quest 渲染
  assert.equal(vm.seats.find((s) => s.id === 'me').ballot, 'yes') // 刚亮的票翻在盾牌旁
  assert.equal(vm.seats.find((s) => s.id === 'p3').ballot, '')
})

test('对局：assassinate 阶段 can_assassinate 权限与确认按钮禁用映射', () => {
  const canPick = makeGame('assassinate', { can_assassinate: true })
  const baseUi = { ...initialGameLocalUi(0), cooldownKey: 'assassinate:5:0', cooldownUntil: 500 }
  const vm1 = buildGameView(canPick, makeRoom({ status: 'playing' }), me, baseUi, 1000)
  assert.equal(vm1.isAssassinate, true)
  assert.equal(vm1.canAssassinate, true)
  assert.equal(vm1.pickMode, 'assassin')
  assert.equal(vm1.seats.find((p) => p.id === 'me').disabled, true)
  assert.equal(vm1.assassinConfirmDisabled, true) // 未选目标不能确认
  const withPick = buildGameView(canPick, makeRoom({ status: 'playing' }), me, { ...baseUi, assassinPick: 'p3' }, 1000)
  assert.equal(withPick.assassinConfirmDisabled, false)
  assert.equal(withPick.seats.find((p) => p.id === 'p3').picked, true)

  const noPerm = buildGameView(makeGame('assassinate', { can_assassinate: false }), makeRoom({ status: 'playing' }), me, baseUi, 1000)
  assert.equal(noPerm.canAssassinate, false)
  assert.equal(noPerm.pickMode, '')
})

test('出牌左右位置随阶段重新随机，同一轮内保持不变；选满提示不改动已选', () => {
  const game = makeGame('quest', { can_play_quest: true })
  const a = syncGameLocalUi(initialGameLocalUi(0), game, 1000, () => 0.1)
  assert.equal(a.cardsFlipped, true)
  assert.equal(syncGameLocalUi(a, game, 1100, () => 0.9).cardsFlipped, true)
  assert.equal(syncGameLocalUi(a, { ...game, round: game.round + 1 }, 1200, () => 0.9).cardsFlipped, false)
  const propose = makeGame('propose', { can_propose: true })
  const vm = buildGameView(propose, makeRoom({ status: 'playing' }), me, { ...initialGameLocalUi(0), pickFull: true }, 1000)
  assert.ok(vm.centreText.startsWith('已选满'))
})

test('头像映射到单色兽形，不认识的头像回退为文字', () => {
  assert.equal(beastSrc('🦉'), '/assets/avalon/beast-1.svg')
  assert.equal(beastSrc('🐙', true), '/assets/avalon/beast-16-ink.svg')
  assert.equal(beastSrc('🍎'), '')
})

test('名牌截断：默认昵称完整显示，过长的补省略号', () => {
  assert.equal(shortName('白鸽信使23'), '白鸽信使23')
  assert.equal(shortName('Kevin'), 'Kevin')
  assert.equal(shortName('小美美美美美美'), '小美美美…')
})
