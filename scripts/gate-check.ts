// 闸门真机验证：跑到 human 闸门前停住、取消，然后交给 CLI resume 收尾。
// 用法：tsx .tmp/gate-drive.ts <dataRoot> <provider.json> <topic.txt>
import { readFile } from 'node:fs/promises'
import { resolve } from 'node:path'
import { nodeId, runId, type RunId } from '../packages/contracts/src/index.ts'
import { AcpExecutor } from '../packages/executors/opencode-acp/src/index.ts'
import { compileFile } from '../packages/graph/src/index.ts'
import {
  Cas,
  casRoot,
  createSpawnRuntime,
  Scheduler,
  SessionPool,
} from '../packages/runs/src/index.ts'

const [dataRootRaw, providerFile, topic] = process.argv.slice(2) as [string, string, string]
const dataRoot = resolve(dataRootRaw)
const run = runId(`20261209${Date.now().toString().slice(-6)}-gate`) as RunId
const graph = await compileFile('graphs/gate-check/v1.yaml', 'graphs')
const cas = new Cas(casRoot(dataRoot))
const blob = await cas.put(await readFile(topic))
const pool = new SessionPool(1)
let scheduler: Scheduler | null = null
const runtime = createSpawnRuntime({
  dataRoot,
  runId: run,
  pool,
  launch: (node, request) => {
    if (scheduler === null) throw new Error('调度器还没建好')
    return scheduler.launchSpawned(node, request)
  },
})
runtime.graphInput('topic', { sha256: blob.sha256, bytes: blob.size })

const raw = JSON.parse((await readFile(providerFile, 'utf8')).replace(/^\uFEFF/, '')) as {
  name: string
  baseURL: string
  models: string[]
}
const model = `${raw.name}/${raw.models[0] as string}`
scheduler = new Scheduler({
  dataRoot,
  runId: run,
  graph,
  runtime,
  executor: new AcpExecutor({
    model,
    root: process.cwd(),
    provider: [raw.name, ...raw.models],
    providerConfig: [{ baseURL: raw.baseURL, models: raw.models, name: raw.name }],
  }),
})

console.log(`run=${run} data=${dataRoot}`)
const done = scheduler.start()
const target = nodeId('work')
const deadline = Date.now() + 120_000
while (scheduler.state(target) !== 'awaiting-approval') {
  if (Date.now() > deadline) throw new Error('等不到闸门')
  await new Promise((r) => setTimeout(r, 100))
}
console.log(`闸门已停：state=${scheduler.state(target)} 说明=${scheduler.gateSummary(target)}`)
scheduler.cancel()
await done
console.log(`取消后：state=${scheduler.state(target)}`)
