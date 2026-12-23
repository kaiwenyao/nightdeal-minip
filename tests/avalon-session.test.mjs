import test from 'node:test'
import assert from 'node:assert/strict'
import {
  AvalonSessionStore,
  AVALON_SESSION_STORAGE_KEY,
  createWxEncryptedStorage,
} from '../.test-build/utils/avalon-session.js'

const PAIR = 'avalon_session=Eryw9Ws11Rx28s4q4_hrm-hernyb6OfK2yuux_dWfzo'

function memStorage() {
  const map = new Map()
  return {
    map,
    async get(k) { return map.has(k) ? map.get(k) : null },
    async set(k, v) { map.set(k, v) },
    async remove(k) { map.delete(k) },
  }
}

test('AvalonSessionStore 读写合法 Cookie，拒绝脏数据并清理', async () => {
  const storage = memStorage()
  const store = new AvalonSessionStore(storage)
  assert.equal(await store.load(), null)
  await store.save(PAIR)
  assert.equal(await store.load(), PAIR)
  assert.equal(storage.map.get(AVALON_SESSION_STORAGE_KEY), PAIR)

  await storage.set(AVALON_SESSION_STORAGE_KEY, 'corrupted')
  assert.equal(await store.load(), null)
  await store.clear()
  assert.equal(storage.map.has(AVALON_SESSION_STORAGE_KEY), false)
})

test('createWxEncryptedStorage 使用 encrypt:true 且独立 key（不碰 SGS token）', async () => {
  const calls = []
  const backing = new Map()
  const prevWx = globalThis.wx
  globalThis.wx = {
    setStorage(opts) {
      calls.push({ op: 'set', encrypt: opts.encrypt, key: opts.key })
      if (!opts.encrypt) return opts.fail({ errMsg: 'encrypt required' })
      backing.set(opts.key, `enc(${opts.data})`)
      opts.success({})
    },
    getStorage(opts) {
      calls.push({ op: 'get', encrypt: opts.encrypt, key: opts.key })
      const v = backing.get(opts.key)
      if (v === undefined) return opts.fail({ errMsg: 'not found' })
      opts.success({ data: opts.encrypt ? v.slice(4, -1) : v })
    },
    removeStorage(opts) {
      backing.delete(opts.key)
      if (opts.success) opts.success({})
    },
  }
  try {
    const storage = createWxEncryptedStorage()
    const store = new AvalonSessionStore(storage)
    await store.save(PAIR)
    assert.equal(await store.load(), PAIR)
    assert.ok(calls.every((c) => c.encrypt === true))
    assert.ok(calls.every((c) => c.key !== 'nd_token'))
    await store.clear()
    assert.equal(await store.load(), null)
  } finally {
    if (prevWx === undefined) delete globalThis.wx
    else globalThis.wx = prevWx
  }
})
