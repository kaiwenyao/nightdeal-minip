import { isSessionCookiePair } from './avalon-protocol'

export const AVALON_SESSION_STORAGE_KEY = 'avalon_web_session_cookie_v1'

export interface KeyValueStorage {
  get(key: string): Promise<unknown>
  set(key: string, value: unknown): Promise<void>
  remove(key: string): Promise<void>
}

/** 本地加密存储 avalon_session Cookie；使用独立 key，绝不碰 SGS 的旧 token。 */
export class AvalonSessionStore {
  constructor(
    private readonly storage: KeyValueStorage,
    private readonly key: string = AVALON_SESSION_STORAGE_KEY,
  ) {}

  async load(): Promise<string | null> {
    try {
      const value = await this.storage.get(this.key)
      return isSessionCookiePair(value) ? value : null
    } catch {
      return null
    }
  }

  async save(cookie: string): Promise<void> {
    if (!isSessionCookiePair(cookie)) return
    await this.storage.set(this.key, cookie)
  }

  async clear(): Promise<void> {
    try {
      await this.storage.remove(this.key)
    } catch {
      // 删除失败不阻塞重新登录
    }
  }
}

/** 微信加密 storage 适配器（encrypt 字段未收录在当前旧版 d.ts，运行时已验证支持）。 */
export function createWxEncryptedStorage(): KeyValueStorage {
  return {
    get(key) {
      return new Promise((resolve) => {
        const opts = {
          key,
          encrypt: true,
          success: (res: { data: unknown }) => resolve(res.data),
          fail: () => resolve(null),
        }
        wx.getStorage(opts as unknown as WechatMiniprogram.GetStorageOption)
      })
    },
    set(key, value) {
      return new Promise((resolve, reject) => {
        const opts = {
          key,
          data: value,
          encrypt: true,
          success: () => resolve(),
          fail: (err: { errMsg?: string }) => reject(new Error(err.errMsg || '本地存储失败')),
        }
        wx.setStorage(opts as unknown as WechatMiniprogram.SetStorageOption)
      })
    },
    remove(key) {
      return new Promise((resolve) => {
        wx.removeStorage({ key, success: () => resolve(), fail: () => resolve() })
      })
    },
  }
}
