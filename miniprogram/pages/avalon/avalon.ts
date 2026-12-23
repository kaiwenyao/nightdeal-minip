import { AvalonClient, type AvalonClientState } from '../../utils/avalon-client'
import { AvalonSessionStore, createWxEncryptedStorage } from '../../utils/avalon-session'
import {
  AVATARS,
  buildAssassinateAction,
  buildInspectAction,
  buildProposeAction,
  buildVoteAction,
  moveSeatOrder,
  randomAvatar,
  randomNick,
  resolveQuestSubmit,
  toggleMemberSelection,
} from '../../utils/avalon-protocol'
import {
  beastSrc,
  buildGameView,
  buildLobbyView,
  initialGameLocalUi,
  syncGameLocalUi,
  type AvalonGameLocalUi,
  type GameViewModel,
  type LobbyViewModel,
} from '../../utils/avalon-view'
import type { WsAction } from '../../utils/avalon-types'
import { loadAvalonFonts } from '../../utils/avalon-fonts'

Page({
  data: {
    pageMode: 'loading',
    error: '',
    notice: '',
    connected: false,

    // 昵称 + 头像 emoji 免注册进入（与网页一致）
    avatars: AVATARS.map((avatar) => ({ avatar, src: beastSrc(avatar, true) })),
    enterNick: '',
    enterAvatar: '🦉',
    enterBeast: beastSrc('🦉', true),
    enterBusy: false,

    // 会话恢复中
    restoreBusy: false,
    restoreRoomCode: '',

    // 首页：资料、创建/加入房间
    meAvatar: '',
    homeBeast: '',
    meNickname: '',
    editingProfile: false,
    profileNick: '',
    profileAvatar: '',
    profileBusy: false,
    createPw: '',
    joinCode: '',
    joinPw: '',
    homeBusy: false,

    // 大厅与对局预计算视图
    pwEdit: '',
    pickedId: '',
    confirmKick: false,
    confirmLeave: false,
    lobbyView: null as LobbyViewModel | null,
    gameView: null as GameViewModel | null,
  },

  client: null as AvalonClient | null,
  unsubscribe: null as (() => void) | null,
  // 非简单对象不在 Page 顶层实例化初值（避免微信深拷贝告警），在 onLoad 中初始化
  gameUi: null as unknown as AvalonGameLocalUi,
  cooldownTimer: null as ReturnType<typeof setTimeout> | null,
  prevRoomCode: '',
  prevRoomStatus: '',
  expectedLeave: false,
  sentAt: 0,
  wasMyTurn: false,
  screenOn: false,
  lastError: '',
  lastSnap: null as AvalonClientState['snap'],

  onLoad(query: Record<string, string>) {
    loadAvalonFonts()
    const initialCode = (query.room || '').replace(/\D/g, '').slice(0, 4)
    this.gameUi = initialGameLocalUi(Date.now())
    this.setData({
      enterNick: randomNick(),
      enterAvatar: randomAvatar(),
      joinCode: initialCode,
    })
    this.syncBeasts()

    const client = new AvalonClient({
      store: new AvalonSessionStore(createWxEncryptedStorage()),
    })
    this.client = client
    this.unsubscribe = client.subscribe((state) => this.applyClientState(state))
    void client.start()
  },

  onShow() {
    if (this.client) this.client.onForeground()
  },

  onHide() {
    if (!this.gameUi) return
    // 切到后台立即盖住身份与仙女结果，防偷看
    this.gameUi.holdRole = false
    this.gameUi.holdLady = false
    this.refreshGameView()
  },

  onUnload() {
    wx.setKeepScreenOn({ keepScreenOn: false })
    this.clearCooldownTimer()
    if (this.unsubscribe) {
      this.unsubscribe()
      this.unsubscribe = null
    }
    if (this.client) {
      this.client.destroy()
      this.client = null
    }
  },

  clearCooldownTimer() {
    if (this.cooldownTimer !== null) {
      clearTimeout(this.cooldownTimer)
      this.cooldownTimer = null
    }
  },

  scheduleCooldownTick(until: number, now: number) {
    this.clearCooldownTimer()
    if (until > now) {
      this.cooldownTimer = setTimeout(() => {
        this.cooldownTimer = null
        this.refreshGameView()
      }, until - now + 20)
    }
  },

  resetGameLocalState() {
    this.gameUi = initialGameLocalUi(Date.now())
    this.clearCooldownTimer()
  },

  applyClientState(state: AvalonClientState) {
    const room = state.snap ? state.snap.room : null
    // 报错条会停留几秒，只有新出现的报错才说明离开没成功
    if (state.error && state.error !== this.lastError) this.expectedLeave = false
    this.lastError = state.error || ''
    if (state.snap !== this.lastSnap) this.sentAt = 0
    this.lastSnap = state.snap
    let notice = this.data.notice
    let pickedId = this.data.pickedId
    let confirmLeave = this.data.confirmLeave

    // 只以真实 Snapshot 判定离开/被踢，忽略 enterSession 期间短暂的 snap=null
    if (state.snap) {
      if (!room && this.prevRoomCode) {
        notice = this.expectedLeave ? '' : '你已不在原房间中（可能被房主移出或房间已解散）'
        this.expectedLeave = false
        this.prevRoomCode = ''
        this.prevRoomStatus = ''
        pickedId = ''
        confirmLeave = false
        this.resetGameLocalState()
      } else if (room) {
        if (this.prevRoomCode && this.prevRoomCode !== room.code) {
          this.resetGameLocalState()
          pickedId = ''
          confirmLeave = false
          notice = ''
        }
        if (this.prevRoomStatus === 'lobby' && room.status === 'playing') {
          pickedId = ''
          confirmLeave = false
        }
        if (this.prevRoomStatus === 'playing' && room.status === 'lobby') {
          this.resetGameLocalState()
        }
        if (pickedId && !room.players.some((p) => p.id === pickedId)) {
          pickedId = ''
        }
        this.prevRoomCode = room.code
        this.prevRoomStatus = room.status
      }
    }

    let pageMode = 'loading'
    if (state.authChecked) {
      if (!state.me) pageMode = state.hasStoredCookie ? 'restoring' : 'enter'
      else if (!room) pageMode = !state.snap && state.roomCodeHint ? 'syncing' : 'home'
      else if (room.status === 'lobby') pageMode = 'lobby'
      else if (state.snap && state.snap.game) pageMode = 'game'
      else pageMode = 'syncing'
    }

    const me = state.me
    const confirmKick = this.data.confirmKick && pickedId === this.data.pickedId && !!pickedId
    const lobbyView = room && me && room.status === 'lobby' ? buildLobbyView(me, room, { pickedId, confirmKick }) : null
    let gameView: GameViewModel | null = null
    if (room && me && room.status === 'playing' && state.snap && state.snap.game) {
      const now = Date.now()
      this.gameUi = syncGameLocalUi(this.gameUi, state.snap.game, now)
      this.scheduleCooldownTick(this.gameUi.cooldownUntil, now)
      gameView = buildGameView(state.snap.game, room, me, this.gameUi, now)
    } else {
      this.clearCooldownTimer()
    }

    this.setData({
      pageMode,
      error: state.error || '',
      notice,
      connected: state.connected,
      restoreRoomCode: state.roomCodeHint,
      meAvatar: me ? me.avatar : '',
      meNickname: me ? me.nickname : '',
      pickedId,
      confirmKick,
      confirmLeave,
      lobbyView,
      gameView,
    })
    if (this.data.homeBeast !== beastSrc(this.data.editingProfile ? this.data.profileAvatar : this.data.meAvatar, true)) this.syncBeasts()

    // 对局中保持亮屏；轮到自己时震一下。只用于大家本来就看得到的角色，刺客不震，否则等于暴露
    const playing = pageMode === 'game'
    if (playing !== this.screenOn) {
      this.screenOn = playing
      wx.setKeepScreenOn({ keepScreenOn: playing })
    }
    const myTurn = !!gameView && (gameView.canPropose || gameView.canPlayQuest || gameView.canInspect)
    if (myTurn && !this.wasMyTurn) wx.vibrateShort({ type: 'medium' })
    this.wasMyTurn = myTurn
  },

  refreshLobbyView() {
    const state = this.client ? this.client.getState() : null
    const room = state && state.snap ? state.snap.room : null
    if (!state || !state.me || !room || room.status !== 'lobby') return
    this.setData({ lobbyView: buildLobbyView(state.me, room, this.data) })
  },

  refreshGameView() {
    const client = this.client
    if (!client) return
    const state = client.getState()
    if (!state.snap || !state.snap.room || !state.snap.game || !state.me) return
    const now = Date.now()
    this.gameUi = syncGameLocalUi(this.gameUi, state.snap.game, now)
    this.scheduleCooldownTick(this.gameUi.cooldownUntil, now)
    this.setData({ gameView: buildGameView(state.snap.game, state.snap.room, state.me, this.gameUi, now) })
  },

  noop() {},

  /** 提交后先锁住，等服务端下一次状态；1.5 秒没动静就放开，避免快速双击弹出多余的报错。 */
  submit(action: WsAction) {
    const now = Date.now()
    if (!this.client || now - this.sentAt < 1500) return
    if (this.client.send(action)) this.sentAt = now
  },

  syncBeasts() {
    const d = this.data
    this.setData({
      enterBeast: beastSrc(d.enterAvatar, true),
      homeBeast: beastSrc(d.editingProfile ? d.profileAvatar : d.meAvatar, true),
    })
  },

  onClearError() {
    if (this.client) this.client.clearError()
  },

  onClearNotice() {
    this.setData({ notice: '' })
  },

  // ==================== 进入会话 ====================

  onEnterNickInput(e: WechatMiniprogram.Input) {
    this.setData({ enterNick: e.detail.value })
  },

  onRandomEnterNick() {
    this.setData({ enterNick: randomNick() })
  },

  onPickEnterAvatar(e: WechatMiniprogram.TouchEvent) {
    const avatar = e.currentTarget.dataset.avatar as string
    if (avatar) this.setData({ enterAvatar: avatar })
    this.syncBeasts()
  },

  onRandomEnterAvatar() {
    this.setData({ enterAvatar: randomAvatar() })
    this.syncBeasts()
  },

  async onEnterSession() {
    if (this.data.enterBusy || !this.client) return
    if (!this.data.enterNick.trim()) {
      wx.showToast({ title: '请输入昵称', icon: 'none' })
      return
    }
    this.setData({ enterBusy: true })
    try {
      await this.client.enterSession(this.data.enterNick, this.data.enterAvatar)
    } finally {
      this.setData({ enterBusy: false })
    }
  },

  async onRetryRestore() {
    if (this.data.restoreBusy || !this.client) return
    this.setData({ restoreBusy: true })
    try {
      await this.client.restoreSession()
      if (this.client) this.client.connectWS(true)
    } finally {
      this.setData({ restoreBusy: false })
    }
  },

  onResetToFreshEnter() {
    if (!this.client || this.data.restoreBusy) return
    wx.showModal({
      title: '放弃本地会话？',
      content: '确定放弃当前本地会话并换个昵称重新进入吗？将不会自动回到原房间座位。',
      confirmText: '确定放弃',
      success: (res) => {
        if (!res.confirm || !this.client) return
        void (async () => {
          if (!this.client) return
          this.setData({ restoreBusy: true })
          try {
            await this.client.resetSession()
            this.setData({ enterNick: randomNick(), enterAvatar: randomAvatar() })
            this.syncBeasts()
          } finally {
            this.setData({ restoreBusy: false })
          }
        })()
      },
    })
  },

  // ==================== 首页：资料 / 建房 / 进房 ====================

  onToggleEditProfile() {
    const next = !this.data.editingProfile
    const me = this.client ? this.client.getState().me : null
    this.setData({
      editingProfile: next,
      profileNick: me ? me.nickname : this.data.meNickname,
      profileAvatar: me ? me.avatar : this.data.meAvatar,
    })
    this.syncBeasts()
  },

  onProfileNickInput(e: WechatMiniprogram.Input) {
    this.setData({ profileNick: e.detail.value })
  },

  onRandomProfileNick() {
    this.setData({ profileNick: randomNick() })
  },

  onPickProfileAvatar(e: WechatMiniprogram.TouchEvent) {
    const avatar = e.currentTarget.dataset.avatar as string
    if (avatar) this.setData({ profileAvatar: avatar })
    this.syncBeasts()
  },

  async onSaveProfile() {
    if (this.data.profileBusy || !this.client) return
    this.setData({ profileBusy: true })
    try {
      const ok = await this.client.updateProfile(this.data.profileNick, this.data.profileAvatar)
      if (ok) {
        this.setData({ editingProfile: false })
        this.syncBeasts()
      }
    } finally {
      this.setData({ profileBusy: false })
    }
  },

  onCreatePwInput(e: WechatMiniprogram.Input) {
    this.setData({ createPw: e.detail.value })
  },

  onJoinCodeInput(e: WechatMiniprogram.Input) {
    const code = e.detail.value.replace(/\D/g, '').slice(0, 4)
    this.setData({ joinCode: code })
    return code
  },

  onJoinPwInput(e: WechatMiniprogram.Input) {
    this.setData({ joinPw: e.detail.value })
  },

  async onCreateRoom() {
    if (this.data.homeBusy || !this.client) return
    this.setData({ homeBusy: true })
    try {
      const code = await this.client.createRoom(this.data.createPw)
      if (code) this.setData({ createPw: '', notice: '' })
    } finally {
      this.setData({ homeBusy: false })
    }
  },

  async onJoinRoom() {
    if (this.data.homeBusy || !this.client) return
    this.setData({ homeBusy: true })
    try {
      const code = await this.client.joinRoom(this.data.joinCode, this.data.joinPw)
      if (code) this.setData({ joinPw: '', notice: '' })
    } finally {
      this.setData({ homeBusy: false })
    }
  },

  // ==================== 大厅操作（全部走 /ws，状态以服务端 Snapshot 为准） ====================

  onShareAppMessage() {
    const code = this.data.lobbyView ? this.data.lobbyView.code : ''
    return code
      ? { title: `阿瓦隆开桌了，房间号 ${code}`, path: `/pages/avalon/avalon?room=${code}` }
      : { title: '来一局阿瓦隆', path: '/pages/avalon/avalon' }
  },

  onCopyInviteLink() {
    if (!this.data.lobbyView) return
    wx.setClipboardData({ data: `https://nightdeal.kaiwen.dev/?room=${this.data.lobbyView.code}` })
  },

  onMoveSeat(e: WechatMiniprogram.TouchEvent) {
    if (!this.client || !this.data.lobbyView || !this.data.lobbyView.isHost) return
    const index = Number(e.currentTarget.dataset.index)
    const delta = Number(e.currentTarget.dataset.delta)
    const order = moveSeatOrder(this.data.lobbyView.players.map((p) => p.id), index, delta)
    if (order) this.client.send({ type: 'reorder_seats', user_ids: order })
  },

  onToggleLobbySetting(e: WechatMiniprogram.TouchEvent) {
    if (!this.client || !this.data.lobbyView) return
    const key = e.currentTarget.dataset.key as string
    const item = this.data.lobbyView.settings.find((s) => s.key === key)
    if (!item || item.disabled) return
    this.client.send({ type: 'update_settings', [key]: !item.checked })
  },

  onPwEditInput(e: WechatMiniprogram.Input) {
    this.setData({ pwEdit: e.detail.value })
  },

  onSaveRoomPassword() {
    if (!this.client || !this.data.lobbyView || !this.data.lobbyView.isHost) return
    if (this.client.send({ type: 'update_settings', password: this.data.pwEdit })) {
      this.setData({ pwEdit: '' })
    }
  },

  onPickSeat(e: WechatMiniprogram.TouchEvent) {
    if (!this.data.lobbyView || !this.data.lobbyView.isHost) return
    const id = e.currentTarget.dataset.id as string
    if (!id) return
    this.setData({ pickedId: this.data.pickedId === id ? '' : id, confirmKick: false })
    this.refreshLobbyView()
  },

  onAskKick() {
    this.setData({ confirmKick: true })
    this.refreshLobbyView()
  },

  onCancelKick() {
    this.setData({ confirmKick: false })
    this.refreshLobbyView()
  },

  onConfirmKick() {
    const lobby = this.data.lobbyView
    if (!this.client || !lobby || !lobby.isHost || !lobby.tools || !lobby.tools.confirmKick) return
    this.client.send({ type: 'kick_player', target_id: lobby.tools.id })
    this.setData({ pickedId: '', confirmKick: false })
    this.refreshLobbyView()
  },

  onStartGame() {
    if (!this.data.lobbyView || !this.data.lobbyView.isHost || this.data.lobbyView.startDisabled) return
    if (this.client) this.client.send({ type: 'start_game' })
  },

  onToggleLeaveConfirm() {
    this.setData({ confirmLeave: !this.data.confirmLeave })
  },

  onLeaveRoom() {
    if (!this.client) return
    if (Date.now() - this.sentAt < 1500) return
    this.setData({ confirmLeave: false })
    this.client.clearError()
    this.expectedLeave = true
    this.sentAt = Date.now()
    if (!this.client.send({ type: 'leave_room' })) {
      this.expectedLeave = false
      this.sentAt = 0
    }
  },

  // ==================== 对局操作 ====================

  onRoleTouchStart() {
    if (this.gameUi.holdRole) return
    this.gameUi.holdRole = true
    this.refreshGameView()
  },

  onRoleTouchEnd() {
    if (!this.gameUi.holdRole) return
    this.gameUi.holdRole = false
    this.refreshGameView()
  },

  onLadyTouchStart() {
    if (this.gameUi.holdLady) return
    this.gameUi.holdLady = true
    this.refreshGameView()
  },

  onLadyTouchEnd() {
    if (!this.gameUi.holdLady) return
    this.gameUi.holdLady = false
    this.refreshGameView()
  },

  onConfirmRole() {
    if (!this.data.gameView || this.data.gameView.actionLocked) return
    this.submit({ type: 'confirm_role' })
  },

  /** 组队、仙女查验、刺杀都在圆桌上点盾牌选人，再由底部按钮确认。 */
  onTapSeat(e: WechatMiniprogram.TouchEvent) {
    const gv = this.data.gameView
    const state = this.client ? this.client.getState() : null
    const id = e.currentTarget.dataset.id as string
    if (!gv || !gv.pickMode || !id || !state || !state.snap || !state.snap.game) return
    const seat = gv.seats.find((s) => s.id === id)
    if (!seat || seat.disabled) return
    if (gv.pickMode === 'propose') {
      const next = toggleMemberSelection(this.gameUi.selected, id, state.snap.game.team_size)
      this.gameUi.pickFull = next === this.gameUi.selected
      this.gameUi.selected = next
    } else if (gv.pickMode === 'lady') {
      this.gameUi.ladyPick = id
    } else {
      this.gameUi.assassinPick = id
    }
    this.refreshGameView()
  },

  onProposeTeam() {
    const client = this.client
    if (!client) return
    const state = client.getState()
    if (!state.snap || !state.snap.game) return
    const action = buildProposeAction(this.gameUi.selected, state.snap.game.team_size, state.snap.game.can_propose)
    if (action) this.submit(action)
  },

  onVote(e: WechatMiniprogram.TouchEvent) {
    const client = this.client
    if (!client) return
    const state = client.getState()
    if (!state.snap || !state.snap.game) return
    const approve = e.currentTarget.dataset.value === '1'
    const action = buildVoteAction(approve, state.snap.game.can_vote, Date.now() < this.gameUi.cooldownUntil)
    if (action) this.submit(action)
  },

  onPickQuestCard(e: WechatMiniprogram.TouchEvent) {
    const state = this.client ? this.client.getState() : null
    if (!state || !state.snap || !state.snap.game || !state.snap.game.can_play_quest) return
    if (Date.now() < this.gameUi.cooldownUntil) return
    this.gameUi.questPick = e.currentTarget.dataset.value === '1'
    this.refreshGameView()
  },

  onConfirmQuest() {
    const client = this.client
    const gv = this.data.gameView
    if (!client || !gv || gv.actionLocked) return
    const state = client.getState()
    if (!state.snap || !state.snap.game || !state.snap.game.can_play_quest) return
    const res = resolveQuestSubmit(this.gameUi.questPick, state.snap.game.my_role.team)
    if (res.kind === 'blocked') {
      // 规则那行字所有人都一直看得到，这里只清掉选择，不能多出任何好人专属的提示
      this.gameUi.questPick = null
      this.refreshGameView()
      return
    }
    if (res.kind === 'send') this.submit(res.action)
  },

  onConfirmInspect() {
    const client = this.client
    if (!client) return
    const state = client.getState()
    const game = state.snap ? state.snap.game : null
    if (!game) return
    const action = buildInspectAction(
      this.gameUi.ladyPick,
      game.can_inspect,
      game.lady ? game.lady.inspectable_ids : [],
      Date.now() < this.gameUi.cooldownUntil,
    )
    if (action) this.submit(action)
  },

  onConfirmAssassin() {
    const client = this.client
    if (!client) return
    const state = client.getState()
    if (!state.snap || !state.snap.game || Date.now() < this.gameUi.cooldownUntil) return
    const action = buildAssassinateAction(this.gameUi.assassinPick, state.snap.game.can_assassinate)
    if (action) this.submit(action)
  },

  onToggleAbortConfirm() {
    this.gameUi.confirmAbort = !this.gameUi.confirmAbort
    this.refreshGameView()
  },

  onConfirmAbort() {
    if (!this.data.gameView || !this.data.gameView.canAbort) return
    if (this.client && this.client.send({ type: 'abort_game' })) {
      this.gameUi.confirmAbort = false
      this.refreshGameView()
    }
  },

  onBackToLobby() {
    if (!this.client || !this.data.gameView || this.data.gameView.actionLocked) return
    this.submit({ type: 'back_to_lobby' })
  },

  onLeaveFinishedRoom() {
    if (!this.data.gameView || this.data.gameView.actionLocked) return
    this.onLeaveRoom()
  },

  onToggleProposal(e: WechatMiniprogram.TouchEvent) {
    const key = e.currentTarget.dataset.key as string
    this.gameUi.expandedProposal = this.gameUi.expandedProposal === key ? '' : key
    this.refreshGameView()
  },
})
