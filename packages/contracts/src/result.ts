/** 显式结果类型：适配层不抛异常给编排层，避免错误被 AsyncIterable 吞掉。 */
export type Result<T, E> =
  { readonly ok: true; readonly value: T } | { readonly ok: false; readonly error: E }

export const ok = <T>(value: T): Result<T, never> => ({ ok: true, value })
export const err = <E>(error: E): Result<never, E> => ({ ok: false, error })

export interface CodedError {
  readonly code: string
  readonly message: string
  readonly detail?: Readonly<Record<string, unknown>>
}

export function coded(code: string, message: string, detail?: Record<string, unknown>): CodedError {
  return detail ? { code, message, detail } : { code, message }
}
