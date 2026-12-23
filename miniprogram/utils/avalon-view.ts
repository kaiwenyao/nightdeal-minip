import type { GameState, Me, RoomState } from './avalon-types'
import { phaseKeyOf, updateCooldown } from './avalon-protocol'

export const PHASE_NAMES: Record<string, string> = {
  role_reveal: '查看身份',
  propose: '组队',
  vote: '全员投票',
  quest: '任务出牌',
  lady: '湖中仙女',
  assassinate: '刺杀梅林',
  game_over: '本局结束',
}

export interface AvalonGameLocalUi {
  holdRole: boolean
  holdLady: boolean
  selected: string[]
  questPick: boolean | null
  questHint: string
  assassinPick: string
  confirmAbort: boolean
  showHistory: boolean
  expandedProposal: string
  cooldownKey: string
  cooldownUntil: number
}

export function initialGameLocalUi(now = 0): AvalonGameLocalUi {
  return {
    holdRole: false,
    holdLady: false,
    selected: [],
    questPick: null,
    questHint: '',
    assassinPick: '',
    confirmAbort: false,
    showHistory: true,
    expandedProposal: '',
    cooldownKey: '',
    cooldownUntil: now + 500,
  }
}

/** 阶段/轮次/提案切换时重置本地选择与冷却；覆盖服务端推送但不由本地乐观推进阶段。 */
export function syncGameLocalUi(ui: AvalonGameLocalUi, game: GameState, now: number): AvalonGameLocalUi {
  const key = phaseKeyOf(game)
  if (key !== ui.cooldownKey) {
    return {
      ...ui,
      holdRole: false,
      holdLady: false,
      selected: [],
      questPick: null,
      questHint: '',
      assassinPick: '',
      confirmAbort: false,
      cooldownKey: key,
      cooldownUntil: now + 500,
    }
  }
  const cool = updateCooldown({ key: ui.cooldownKey, until: ui.cooldownUntil }, key, now)
  return { ...ui, cooldownKey: cool.key, cooldownUntil: cool.until }
}

export function buildLobbyView(me: Me, room: RoomState, kickId: string) {
  const isHost = room.host_id === me.id
  const s = room.settings
  const players = room.players.map((p, i) => ({
    id: p.id,
    seat: p.seat,
    nickname: p.nickname,
    avatar: p.avatar,
    online: p.online,
    isHost: p.id === room.host_id,
    isMe: p.id === me.id,
    statusText: p.online ? '🟢 在线' : '⚪ 已离线（座位保留）',
    moveLeftDisabled: i === 0,
    moveRightDisabled: i === room.players.length - 1,
    canRemove: isHost && p.id !== me.id && kickId !== p.id,
    confirmingKick: isHost && p.id !== me.id && kickId === p.id,
  }))
  const offlineNames = room.players.filter((p) => !p.online).map((p) => p.nickname)
  const countText = `共 ${room.players.length} 人 · 需要 5–10 人开局${isHost ? '（房主可用箭头排座）' : ''}`
  const offlineWarning = offlineNames.length > 0
    ? isHost
      ? `⚠️ 玩家 ${offlineNames.join('、')} 当前离线。房主可等待其重连，或用「移除」将其移出房间后再开始游戏。`
      : `⚠️ 玩家 ${offlineNames.join('、')} 当前离线，需等待其上线后才能开始游戏。`
    : ''

  const settings = [
    {
      key: 'mordred',
      label: '莫德雷德',
      desc: '梅林看不到他。5–6 人局替换莫甘娜，7 人以上替换普通爪牙。',
      checked: !!s.mordred,
      disabled: !isHost,
      disabledNote: '',
    },
    {
      key: 'oberon',
      label: '奥伯伦',
      desc: '互不知道同伙的独立坏人；梅林能看到他（替换普通爪牙，需 7 人以上）。',
      checked: !!s.oberon,
      disabled: !isHost || (room.players.length < 7 && !s.oberon),
      disabledNote: room.players.length < 7 ? (s.oberon ? '人数不足 7 人，请关闭后开局' : '需 7 人以上有空位') : '',
    },
    {
      key: 'lady',
      label: '湖中仙女',
      desc: '第 2、3、4 轮任务后查验一人阵营并传递仙女，用过不能再被查。',
      checked: !!s.lady,
      disabled: !isHost,
      disabledNote: '',
    },
  ]

  return {
    code: room.code,
    isHost,
    hasPassword: room.has_password,
    passwordLabel: room.has_password ? '当前已设置' : '当前无密码',
    players,
    countText,
    configWarning: room.config_warning || '',
    ladyHint: s.lady && room.players.length < 7
      ? `🧚 湖中仙女建议 7 人以上使用；当前 ${room.players.length} 人也能开，由房主决定。`
      : '',
    settings,
    offlineWarning,
    startDisabled: offlineNames.length > 0,
    startLabel: `⚔️ 开始游戏（${room.players.length} 人）`,
  }
}

export type LobbyViewModel = ReturnType<typeof buildLobbyView>

export function buildGameView(
  game: GameState,
  room: RoomState,
  me: Me,
  ui: AvalonGameLocalUi,
  now: number,
) {
  const isHost = room.host_id === me.id
  const actionLocked = now < ui.cooldownUntil
  const nameOf = (id: string) => {
    const p = game.players.find((item) => item.id === id)
    return p ? `#${p.seat} ${p.nickname}` : id
  }
  const phaseKey = phaseKeyOf(game)
  const isRoleReveal = game.phase === 'role_reveal'
  const isPropose = game.phase === 'propose'
  const isVote = game.phase === 'vote'
  const isQuest = game.phase === 'quest'
  const isLady = game.phase === 'lady' && !!game.lady
  const isAssassinate = game.phase === 'assassinate'
  const isGameOver = game.phase === 'game_over'

  const gamePlayers = Array.isArray(game.players) ? game.players : []
  const questBoard = (Array.isArray(game.quest_board) ? game.quest_board : []).map((b) => ({
    round: b.round,
    key: `b-${b.round}`,
    label: `第${b.round}轮`,
    sizeLabel: `${b.team_size}人${b.double_fail ? '*' : ''}`,
    status: b.status,
    mark: b.status === 'success' ? '✓' : b.status === 'fail' ? `✗${b.fail_count ?? ''}` : b.status === 'current' ? '●' : '·',
  }))

  const vision = (Array.isArray(game.my_role.vision) ? game.my_role.vision : []).map((v) => ({
    id: v.id,
    text: `${v.avatar} #${v.seat} ${v.nickname}`,
    tag: v.tag,
  }))

  const ladyChecks = game.lady && Array.isArray(game.lady.my_checks)
    ? game.lady.my_checks.map((c) => ({
      round: c.round,
      key: `lc-${c.round}-${c.target_id}`,
      text: `第 ${c.round} 轮：查验了 ${c.target_name}`,
      faction: c.faction,
      factionLabel: c.faction_label,
    }))
    : []

  const proposal = game.proposal
  const proposalMembers = proposal && Array.isArray(proposal.member_ids) ? proposal.member_ids : []
  const voteMembers = isVote && proposal
    ? proposalMembers.map((id) => {
      const p = gamePlayers.find((item) => item.id === id)
      return { id, text: p ? `${p.avatar} ${nameOf(id)}` : nameOf(id) }
    })
    : []
  const pendingIds = proposal && Array.isArray(proposal.pending_ids) ? proposal.pending_ids : []
  const pendingNames = pendingIds
    .map((id) => {
      const p = gamePlayers.find((item) => item.id === id)
      return p ? p.nickname : id
    })
    .join('、')

  const ladyInspectIds = game.lady && Array.isArray(game.lady.inspectable_ids) ? game.lady.inspectable_ids : []
  const pickList = gamePlayers.map((p) => {
    const idx = ui.selected.indexOf(p.id)
    return {
      id: p.id,
      key: p.id,
      avatar: p.avatar,
      nameLine: `#${p.seat} ${p.nickname}`,
      selected: idx >= 0,
      subText: idx >= 0 ? `已选 ${idx + 1}` : p.online ? '' : '离线',
    }
  })
  const ladyPickList = gamePlayers.map((p) => {
    const allowed = ladyInspectIds.includes(p.id)
    return {
      id: p.id,
      key: p.id,
      avatar: p.avatar,
      nameLine: `#${p.seat} ${p.nickname}`,
      allowed,
      disabled: !allowed || actionLocked,
      subText: allowed ? '可查验' : '不可查（本人/已用过）',
    }
  })
  const assassinPickList = gamePlayers.map((p) => ({
    id: p.id,
    key: p.id,
    avatar: p.avatar,
    nameLine: `#${p.seat} ${p.nickname}`,
    selected: ui.assassinPick === p.id,
  }))

  const questTeam = proposalMembers
  const questTeamChips = questTeam.map((id) => {
    const p = gamePlayers.find((item) => item.id === id)
    return {
      id,
      key: `qt-${id}`,
      text: `${p ? p.nickname : id} ${p && p.quest_played ? '✓ 已出牌' : '未出牌'}`,
    }
  })

  const allRoles = (game.all_roles || []).map((r) => ({
    id: r.id,
    key: r.id,
    avatar: r.avatar,
    title: `#${r.seat} ${r.nickname}`,
    roleName: r.role_name,
    team: r.team,
  }))

  const questRecords = (game.quests || []).map((q) => ({
    key: `q-${q.round}`,
    cls: q.success ? 'ok' : 'bad',
    text: `第 ${q.round} 轮任务：${q.success ? '成功' : '失败'}（${q.fail_count} 张失败票）`,
  }))
  const proposalRecords = (game.proposals_history || [])
    .slice()
    .reverse()
    .map((p) => {
      const key = `${p.round}-${p.attempt}`
      const expanded = ui.expandedProposal === key
      return {
        key,
        expanded,
        arrow: expanded ? '▲' : '▼',
        summary: `第 ${p.round} 轮第 ${p.attempt} 次提案：${p.result === 'approved' ? '✅ 通过' : '❌ 否决'}（${p.approves} 票赞成 / ${game.players.length} 人）`,
        votes: gamePlayers.map((gp) => {
          const v = p.votes ? !!p.votes[gp.id] : false
          return {
            id: gp.id,
            key: `${key}-${gp.id}`,
            nickname: gp.nickname,
            voteText: v ? '赞成' : '否决',
            cls: v ? 'approve' : 'reject',
          }
        }),
      }
    })

  return {
    phase: game.phase,
    phaseKey,
    actionLocked,
    roomCode: room.code,
    phaseName: PHASE_NAMES[game.phase] || game.phase,
    round: game.round,
    leaderText: nameOf(game.leader_id),
    hasLady: !!game.lady,
    ladyHolderText: game.lady ? nameOf(game.lady.holder_id) : '',
    rejectCount: game.reject_count,
    rejectDanger: game.reject_count >= 3,
    questBoard,
    canAbort: isHost && !isGameOver,
    confirmAbort: ui.confirmAbort,
    isHost,

    holdRole: ui.holdRole,
    roleTeam: game.my_role.team,
    roleTeamName: game.my_role.team_name,
    myRoleName: game.my_role.name,
    myRoleDesc: game.my_role.description,
    vision,
    hasVision: vision.length > 0,

    hasLadyChecks: ladyChecks.length > 0,
    holdLady: ui.holdLady,
    ladyChecks,

    isRoleReveal,
    isPropose,
    isVote,
    isQuest,
    isLady,
    isAssassinate,
    isGameOver,

    canConfirmRole: game.can_confirm_role,
    roleConfirmedCnt: game.role_confirmed_cnt,
    totalPlayers: gamePlayers.length,
    confirmChips: gamePlayers.map((p) => ({
      id: p.id,
      key: p.id,
      ok: !!p.role_confirmed,
      text: `${p.nickname} ${p.role_confirmed ? '✓' : '…'}`,
    })),

    teamSize: game.team_size,
    canPropose: game.can_propose,
    pickList,
    selectedCount: ui.selected.length,
    proposeDisabled: ui.selected.length !== game.team_size,
    proposeLabel: `提出队伍（已选 ${ui.selected.length}/${game.team_size}）`,
    rejectFourWarning: isPropose && game.reject_count === 4,

    hasProposal: isVote && !!proposal,
    proposalAttempt: proposal && typeof proposal.attempt === 'number' ? proposal.attempt : 0,
    voteMembers,
    pendingCount: pendingIds.length,
    pendingNamesText: pendingIds.length > 0 ? pendingNames : '已全部投完',
    canVote: !!game.can_vote,
    votedCount: proposal && typeof proposal.voted_count === 'number' ? proposal.voted_count : 0,

    requiredFailText: game.required_fails === 2 ? '至少 2 张失败票才失败' : '1 张失败票即失败',
    questTeamChips,
    canPlayQuest: game.can_play_quest,
    myQuestSubmitted: !!game.my_quest_submitted,
    // 好人与坏人看到完全相同的按钮结构
    questButtons: [
      { key: 'success', label: '成功', value: '1', selected: ui.questPick === true },
      { key: 'fail', label: '失败', value: '0', selected: ui.questPick === false },
    ],
    questConfirmDisabled: ui.questPick === null || actionLocked,
    questHint: ui.questHint,

    canInspect: game.can_inspect,
    ladyPickList,

    canAssassinate: game.can_assassinate,
    assassinPickList,
    assassinConfirmDisabled: !ui.assassinPick,

    winner: game.winner,
    winnerTitle: game.winner === 'good' ? '正义阵营获胜' : '邪恶阵营获胜',
    winnerIcon: game.winner === 'good' ? '🏆' : '⚔️',
    winReason: game.win_reason,
    allRoles,

    showHistory: ui.showHistory,
    hasHistory: questRecords.length > 0 || proposalRecords.length > 0,
    questRecords,
    proposalRecords,
  }
}

export type GameViewModel = ReturnType<typeof buildGameView>
