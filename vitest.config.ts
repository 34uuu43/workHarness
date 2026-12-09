import { defineConfig } from 'vitest/config'

export default defineConfig({
  test: {
    include: ['packages/**/test/**/*.test.ts'],
    environment: 'node',
    // 沙箱用例会真的调 icacls（每节点数轮进程），并行跑时比纯内存用例慢一个量级。
    testTimeout: 20_000,
  },
})
