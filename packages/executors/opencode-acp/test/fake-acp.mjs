// 假 ACP：按行 JSON-RPC，用来测执行器而不接模型。
// FAKE_MODE=ok|ask|hang；WH_FAKE_LOG 记录所有入站消息。
import { appendFileSync } from 'node:fs'

const mode = process.env.FAKE_MODE ?? 'ok'
let setModeCalls = 0
// 判"越界"的路径得跟平台对得上：Linux 上 `C:\Windows\nope` 没有盘符，会被当成相对路径放行。
const outside = process.env.FAKE_OUTSIDE ?? 'C:\\Windows\\nope'
const logFile = process.env.WH_FAKE_LOG
const record = (message) => {
  if (logFile) appendFileSync(logFile, `${JSON.stringify(message)}\n`)
}

let buffer = ''
let cancelling = null
process.stdin.setEncoding('utf8')
process.stdin.on('data', (chunk) => {
  buffer += chunk
  let index
  while ((index = buffer.indexOf('\n')) >= 0) {
    const line = buffer.slice(0, index).trim()
    buffer = buffer.slice(index + 1)
    if (line !== '') handle(JSON.parse(line))
  }
})

const send = (payload) =>
  process.stdout.write(`${JSON.stringify({ jsonrpc: '2.0', ...payload })}\n`)

const session = { id: 'sess-1' }
let rounds = 0

async function handle(message) {
  record(message)
  if (message.method === 'initialize') {
    send({ id: message.id, result: { protocolVersion: 1, agentCapabilities: {} } })
    return
  }
  if (message.method === 'session/new') {
    send({ id: message.id, result: { sessionId: session.id, configOptions: [] } })
    return
  }
  if (message.method === 'session/load') {
    send({ id: message.id, result: { sessionId: message.params.sessionId, configOptions: [] } })
    return
  }
  if (message.method === 'session/set_mode') {
    // 真机在 Linux 上偶发这条：会话刚建好、agent 还没挂上。头一次先拒，逼执行器重试。
    if (mode === 'flaky-mode' && setModeCalls++ === 0) {
      send({
        id: message.id,
        error: { code: -32602, message: 'Invalid params: mode not found: wh-node' },
      })
      return
    }
    send({ id: message.id, result: {} })
    return
  }
  if (message.method === 'session/set_config_option') {
    send({ id: message.id, result: {} })
    return
  }
  if (message.method === 'session/cancel') {
    cancelling?.()
    return
  }
  if (message.method === 'session/prompt') {
    const result = await round(message.params.sessionId)
    send({ id: message.id, result })
  }
}

function update(params) {
  send({ method: 'session/update', params })
}

function round(sessionId) {
  return new Promise((resolve) => {
    let settled = false
    const finish = (value) => {
      if (settled) return
      settled = true
      resolve(value)
    }
    cancelling = () =>
      finish({ stopReason: 'cancelled', usage: { inputTokens: 10, outputTokens: 1 } })

    if (mode === 'hang') return

    update({
      sessionId,
      update: {
        sessionUpdate: 'agent_message_chunk',
        content: { type: 'text', text: '开始干活' },
      },
    })

    if (mode === 'ask') {
      const ask = (id, kind, title) =>
        send({
          id,
          method: 'session/request_permission',
          params: {
            sessionId,
            toolCall: { toolCallId: `call-${id}`, title, kind },
            options: [
              { optionId: 'allow_once', kind: 'allow_once' },
              { optionId: 'reject', kind: 'reject_once' },
            ],
          },
        })
      ask(9001, 'bash', 'bash: echo hi')
      ask(9002, 'external_directory', outside)
      ask(9003, 'external_directory', '../inbox/summary.md')
      ask(9004, 'execute', 'git push origin main')
    }

    // 第一轮只发一条必被拒的请求就收尾，复现"被拒即停"；第二轮正常收尾。
    if (mode === 'nudge' && rounds++ === 0) {
      send({
        id: 9101,
        method: 'session/request_permission',
        params: {
          sessionId,
          toolCall: {
            toolCallId: 'call-9101',
            title: outside,
            kind: 'external_directory',
          },
          options: [
            { optionId: 'allow_once', kind: 'allow_once' },
            { optionId: 'reject', kind: 'reject_once' },
          ],
        },
      })
    }

    finish({ stopReason: 'end_turn', usage: { inputTokens: 123, outputTokens: 45 } })
  })
}
