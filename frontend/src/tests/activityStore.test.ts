import test from 'node:test'
import assert from 'node:assert'
import { downloadProgressStore, artifactsStore } from '../lib/activityStore.ts'

test('activityStore - progress store subscribes to specific download ID', () => {
  let callCount = 0
  const unsubscribe = downloadProgressStore.subscribe('task-123', () => {
    callCount++
  })

  downloadProgressStore.setProgress('task-123', { percent: 45, speed: '1.2MB/s', eta: '00:30' })
  assert.strictEqual(callCount, 1)
  assert.deepStrictEqual(downloadProgressStore.getProgress('task-123'), {
    percent: 45,
    speed: '1.2MB/s',
    eta: '00:30',
  })

  // Independent task should not trigger listener for task-123
  downloadProgressStore.setProgress('task-456', { percent: 10, speed: '500KB/s', eta: '01:00' })
  assert.strictEqual(callCount, 1)

  unsubscribe()
  downloadProgressStore.setProgress('task-123', { percent: 90 })
  assert.strictEqual(callCount, 1) // Did not fire after unsubscribe
})

test('activityStore - artifacts store caches data with SWR', () => {
  const mockArtifacts = [{ name: 'audio.mp3', path: 'downloads/audio.mp3', kind: 'audio', size: 1000, mtime: 12345 }]
  artifactsStore.setCached(mockArtifacts)
  assert.strictEqual(artifactsStore.isStale(), false)
  assert.deepStrictEqual(artifactsStore.getCached(), mockArtifacts)

  artifactsStore.invalidate()
  assert.strictEqual(artifactsStore.isStale(), true)
})

test('activity coordinator shares one stream and tracks the current status', async () => {
  const { ActivityStreamCoordinator } = await import('../lib/activityStore.ts')
  const original = globalThis.EventSource
  const sources: FakeSource[] = []
  class FakeSource {
    onmessage: ((event: MessageEvent) => void) | null = null
    onerror: (() => void) | null = null
    closed = false
    constructor(_url: string) { sources.push(this) }
    close() { this.closed = true }
    send(message: object) { this.onmessage?.({ data: JSON.stringify(message) } as MessageEvent) }
  }
  globalThis.EventSource = FakeSource as unknown as typeof EventSource
  const coordinator = new ActivityStreamCoordinator()
  try {
    coordinator.setTasks([{ id: 'one', status: 'queued', progress: {} }])
    coordinator.syncStreams()
    assert.equal(sources.length, 1)
    sources[0].send({ status: 'running', progress: { percent: 40, speed: '1M' } })
    assert.equal(coordinator.getTasks()[0].status, 'running')
    assert.equal(downloadProgressStore.getProgress('one')?.speed, '1M')
    sources[0].send({ status: 'queued', progress: {} })
    assert.equal(coordinator.getTasks()[0].status, 'queued')
    sources[0].onerror?.()
    assert.equal(sources[0].closed, false)
    coordinator.setTasks([])
    assert.equal(sources[0].closed, true)
  } finally {
    coordinator.destroy()
    globalThis.EventSource = original
  }
})

test('reconnecting survives a refresh and stale progress cannot resurrect a terminal task', async () => {
  const { ActivityStreamCoordinator } = await import('../lib/activityStore.ts')
  const original = globalThis.EventSource
  let source!: FakeSource
  class FakeSource {
    onmessage: ((event: MessageEvent) => void) | null = null
    onerror: (() => void) | null = null
    constructor(_url: string) { source = this }
    close() {}
    send(message: object) { this.onmessage?.({ data: JSON.stringify(message) } as MessageEvent) }
  }
  globalThis.EventSource = FakeSource as unknown as typeof EventSource
  const coordinator = new ActivityStreamCoordinator()
  try {
    coordinator.setTasks([{ id: 'reconnect', status: 'running', progress: {} }])
    source.onerror?.()
    coordinator.setTasks([{ id: 'reconnect', status: 'running', progress: {} }])
    assert.equal(coordinator.getTasks()[0].reconnecting, true)
    source.send({ status: 'running', cancelling: true, progress: {} })
    assert.equal(coordinator.getTasks()[0].reconnecting, false)
    assert.equal(coordinator.getTasks()[0].cancelling, true)
    coordinator.setTasks([{ id: 'reconnect', status: 'cancelled', progress: {} }])
    source.send({ status: 'running', progress: { percent: 80 } })
    assert.equal(coordinator.getTasks()[0].status, 'cancelled')
    coordinator.setTasks([{ id: 'reconnect', status: 'running', progress: {} }])
    assert.equal(coordinator.getTasks()[0].status, 'cancelled')
  } finally { coordinator.destroy(); globalThis.EventSource = original }
})
