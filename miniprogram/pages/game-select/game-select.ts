import { loadAvalonFonts } from '../../utils/avalon-fonts'

Page({
  data: {
    isNavigating: false,
    crests: [1, 2, 3, 4, 5].map((n) => ({ beast: `/assets/avalon/beast-${n}.svg`, src: `/assets/avalon/seat-${n}.svg` })),
  },
  onLoad() {
    loadAvalonFonts()
    this.setData({ isNavigating: false })
  },
  onShow() {
    this.setData({ isNavigating: false })
  },
  handleSelectAvalon() {
    if (this.data.isNavigating) return
    this.setData({ isNavigating: true })
    wx.navigateTo({
      url: '/pages/avalon/avalon',
      fail: () => {
        this.setData({ isNavigating: false })
      },
    })
  },
  handleSelectSgs() {
    if (this.data.isNavigating) return
    this.setData({ isNavigating: true })
    wx.navigateTo({
      url: '/pages/index/index?gameType=SGS',
      fail: () => {
        this.setData({ isNavigating: false })
      },
    })
  },
  handleOpenSgsTools() {
    if (this.data.isNavigating) return
    this.setData({ isNavigating: true })
    wx.navigateTo({
      url: '/pages/sgs-tools/sgs-tools',
      fail: () => {
        this.setData({ isNavigating: false })
      },
    })
  },
  handleOpenSgsConcepts() {
    if (this.data.isNavigating) return
    this.setData({ isNavigating: true })
    wx.navigateTo({
      url: '/pages/sgs-concepts/sgs-concepts',
      fail: () => {
        this.setData({ isNavigating: false })
      },
    })
  },
})
