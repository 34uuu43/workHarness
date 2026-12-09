/**
 * 会话租约池。**只给 `agent` 节点用**：`tool`/`join` 在宿主进程内跑，不占池。
 *
 * 两个数分开：
 * - `max` 是同时在跑的会话数（并发），超了排队；run 启动时按
 *   `concurrency.maxConcurrentSessions` 定宽，调用方负责夹到硬顶内。
 * - 全 run 累计条数由调用方计数（`MAX_SESSIONS_PER_RUN`），撞了直接拒，不进池。
 */
export class SessionPool {
  #max: number
  #active = 0
  #waiters: { resolve: (release: () => void) => void; reject: (error: Error) => void }[] = []
  #closed: Error | null = null

  constructor(max: number) {
    this.#max = positive(max)
  }

  get max(): number {
    return this.#max
  }

  get active(): number {
    return this.#active
  }

  get waiting(): number {
    return this.#waiters.length
  }

  /** 放宽/收窄并发。收窄不打断已在跑的，只影响后续放行。 */
  resize(max: number): void {
    this.#max = positive(max)
    while (this.#active < this.#max && this.#waiters.length > 0) {
      const next = this.#waiters.shift()
      if (next === undefined) break
      this.#active += 1
      next.resolve(this.#lease())
    }
  }

  /** 拿到要显式 `release()`，重复 release 无害。 */
  acquire(): Promise<() => void> {
    if (this.#closed !== null) return Promise.reject(this.#closed)
    if (this.#active < this.#max && this.#waiters.length === 0) {
      this.#active += 1
      return Promise.resolve(this.#lease())
    }
    return new Promise<() => void>((resolve, reject) => {
      this.#waiters.push({ resolve, reject })
    })
  }

  /**
   * 有空位当场拿，没有就返回 `null` 不排队。调度器用它做到"看见满就直接留 pending"，
   * 而不是先把节点放出去、再让它在池里排队（那样同批放行会一起穿过 `active < max` 的判断）。
   */
  tryAcquire(): (() => void) | null {
    if (this.#closed !== null) return null
    if (this.#active >= this.#max || this.#waiters.length > 0) return null
    this.#active += 1
    return this.#lease()
  }

  #lease(): () => void {
    let held = true
    return () => {
      if (!held) return
      held = false
      this.#active -= 1
      const next = this.#waiters.shift()
      if (next === undefined) return
      this.#active += 1
      next.resolve(this.#lease())
    }
  }

  /** run 被取消：排队中的全部失败，已持有的各自 release。 */
  close(reason = new Error('run 已结束，会话池关闭')): void {
    this.#closed = reason
    for (const waiter of this.#waiters.splice(0)) waiter.reject(reason)
  }
}

const positive = (max: number): number => {
  if (!Number.isInteger(max) || max < 1) throw new Error(`会话并发必须是正整数：${max}`)
  return max
}
