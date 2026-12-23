import test from 'node:test'
import assert from 'node:assert/strict'
import {
  buildLobbyView,
  buildGameView,
  initialGameLocalUi,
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
  const vm = buildLobbyView(me, makeRoom(), '')
  assert.equal(vm.isHost, false)
  assert.equal(vm.startDisabled, true)
  assert.ok(vm.offlineWarning.includes('离线玩家'))
  assert.ok(vm.settings.every((s) => s.disabled))
  assert.ok(vm.players.every((p) => !p.canRemove))
})

test('大厅：房主排序/两步踢人/开关禁用态/config_warning/仙女提示', () => {
  const room = makeRoom({
    host_id: 'me',
    settings: { mordred: true, oberon: true, lady: true },
    config_warning: '当前 3 人局不能使用过多可选坏人',
  })
  const vm = buildLobbyView(me, room, 'p3')
  assert.equal(vm.isHost, true)
  assert.equal(vm.configWarning, room.config_warning)
  assert.ok(vm.ladyHint.includes('建议 7 人以上'))
  assert.equal(vm.players[0].moveLeftDisabled, true)
  assert.equal(vm.players[2].moveRightDisabled, true)
  const p3 = vm.players.find((p) => p.id === 'p3')
  assert.equal(p3.canRemove, false)
  assert.equal(p3.confirmingKick, true)
  const meRow = vm.players.find((p) => p.id === 'me')
  assert.equal(meRow.canRemove, false) // 不能踢自己
  const oberon = vm.settings.find((s) => s.key === 'oberon')
  assert.equal(oberon.disabled, false) // 已勾选时允许关闭
  assert.equal(oberon.disabledNote, '人数不足 7 人，请关闭后开局')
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
  assert.deepEqual(hidden.vision.map((v) => v.tag), ['坏人阵营'])
  // 非结算阶段绝不能出现 allRoles 内容
  assert.deepEqual(hidden.allRoles, [])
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
  })
  const vm = buildGameView(game, makeRoom({ status: 'playing' }), me, { ...initialGameLocalUi(0), cooldownKey: 'vote:1:1' }, 1000)
  assert.equal(vm.isVote, true)
  assert.equal(vm.hasProposal, true)
  assert.equal(vm.pendingCount, 2)
  assert.equal(vm.pendingNamesText, '乙、丙')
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
  assert.equal(lvm.ladyPickList.find((p) => p.id === 'p2').allowed, true)
  assert.equal(lvm.ladyPickList.find((p) => p.id === 'me').allowed, false)
  assert.equal(lvm.holdLady, false)
  assert.equal(lvm.ladyChecks[0].factionLabel, '好人')

  const over = makeGame('game_over', {
    winner: 'evil',
    win_reason: '刺客成功刺杀了梅林，坏人翻盘获胜',
    all_roles: [{ id: 'p1', nickname: '我', avatar: '🦊', seat: 1, role: 'merlin', role_name: '梅林', team: 'good' }],
    proposals_history: [{ round: 1, attempt: 1, leader_id: 'me', member_ids: ['me'], result: 'approved', approves: 3, votes: { me: true, p2: false } }],
    quests: [{ round: 1, team_ids: ['me'], fail_count: 1, success: false }],
  })
  const ovm = buildGameView(over, makeRoom({ status: 'playing' }), me, { ...initialGameLocalUi(0), expandedProposal: '1-1' }, 1000)
  assert.equal(ovm.isGameOver, true)
  assert.equal(ovm.winnerTitle, '邪恶阵营获胜')
  assert.equal(ovm.allRoles[0].roleName, '梅林')
  assert.equal(ovm.proposalRecords[0].expanded, true)
  assert.equal(ovm.proposalRecords[0].votes[0].voteText, '赞成')
  assert.equal(ovm.proposalRecords[0].votes[1].voteText, '否决')
  assert.equal(ovm.questRecords[0].text.includes('1 张失败票'), true)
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
  assert.equal(vm.questTeamChips.length, 2)
  assert.equal(vm.hasProposal, false) // vote 面板不在 quest 渲染
  assert.equal(vm.proposalRecords[0].votes.length, 5) // 历史票型仍正常渲染
})

test('对局：assassinate 阶段 can_assassinate 权限与确认按钮禁用映射', () => {
  const canPick = makeGame('assassinate', { can_assassinate: true })
  const baseUi = { ...initialGameLocalUi(0), cooldownKey: 'assassinate:5:0', cooldownUntil: 500 }
  const vm1 = buildGameView(canPick, makeRoom({ status: 'playing' }), me, baseUi, 1000)
  assert.equal(vm1.isAssassinate, true)
  assert.equal(vm1.canAssassinate, true)
  assert.equal(vm1.assassinPickList.length, 5)
  assert.equal(vm1.assassinConfirmDisabled, true) // 未选目标不能确认
  const withPick = buildGameView(canPick, makeRoom({ status: 'playing' }), me, { ...baseUi, assassinPick: 'p3' }, 1000)
  assert.equal(withPick.assassinConfirmDisabled, false)
  assert.equal(withPick.assassinPickList.find((p) => p.id === 'p3').selected, true)

  const noPerm = buildGameView(makeGame('assassinate', { can_assassinate: false }), makeRoom({ status: 'playing' }), me, baseUi, 1000)
  assert.equal(noPerm.canAssassinate, false)
})
