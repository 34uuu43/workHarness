/**
 * 模型连接表：**名字 → 连接块**。
 *
 * 名字是用户起的逻辑槽位（`deep`、`fast`、`local-qwen`），图里只写名字，
 * `baseURL` / key 留在连接表里。换环境 = 换表，图一个字不用改。
 * 名字只允许字母数字开头的 `[a-z0-9._-]`，与 `provider/model` 的前缀同一套规则。
 */
export const CONNECTION_NAME = /^[a-z0-9][a-z0-9._-]*$/i

export interface ProviderBlock {
  /** opencode 的 provider 实现包，缺省由执行器补。 */
  readonly npm?: string
  readonly baseURL?: string
  /** 覆盖 `baseURL` 之外的 provider 选项（与 `baseURL` 至少给一个）。 */
  readonly options?: Readonly<Record<string, unknown>>
  /** 这个连接提供哪些模型；`provider/model` 的 `model` 必须在这里。 */
  readonly models: readonly string[]
}

export type ProviderTable = ReadonlyMap<string, ProviderBlock>

/** `provider/model`：前缀是连接名，后缀是模型名。 */
export interface ModelRef {
  readonly connection: string
  readonly model: string
}

export function parseModel(raw: string): ModelRef | null {
  const match = /^([a-z0-9][a-z0-9._-]*)\/([a-z0-9][a-z0-9._-]*)$/i.exec(raw)
  if (match === null) return null
  return { connection: match[1] as string, model: match[2] as string }
}
