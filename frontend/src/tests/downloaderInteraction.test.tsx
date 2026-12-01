import test from 'node:test'
import assert from 'node:assert/strict'
import { useState } from 'react'
import { act, create, type ReactTestRenderer } from 'react-test-renderer'
import { DownloaderParameterControls, DownloaderOutputStage, formatCompatible, maskedSource, canRetryAfterRestart } from '../sites/downloader/DownloaderSite'

test('clearing and resetting dynamic fields actually removes the submitted value', async () => {
  const originalDocument = globalThis.document
  Object.assign(globalThis, { IS_REACT_ACT_ENVIRONMENT: true, document: { createElement: () => ({ getContext: () => null }) } })
  let submitted: Record<string, unknown> = {}
  function Harness() {
    const [value, setValue] = useState<Record<string, unknown>>({ output_template: 'old.%(ext)s', format_preset: '720p' })
    submitted = value
    return <DownloaderParameterControls schema={{ output_template: { type: 'string', title: 'Filename' }, format_preset: { type: 'string', title: 'Quality', enum: ['best', '720p'] } }} value={value} onChange={setValue}/>
  }
  let tree!: ReactTestRenderer
  try {
    await act(async () => { tree = create(<Harness />) })
    const input = tree.root.findAllByType('input').find((item) => item.props.placeholder?.includes('output_template'))!
    await act(async () => input.props.onChange({ target: { value: '' } }))
    assert.equal(Object.hasOwn(submitted, 'output_template'), false)
    const reset = tree.root.findAllByType('button').find((button) => button.children.some((item) => typeof item === 'string' && item.includes('reset')))
    assert.ok(reset)
    await act(async () => reset.props.onClick())
    assert.equal(Object.hasOwn(submitted, 'format_preset'), false)
    await act(async () => tree.unmount())
  } finally { globalThis.document = originalDocument }
})

test('format conflicts block enqueue and can be resolved with preset', async () => {
  const originalDocument = globalThis.document
  Object.assign(globalThis, { IS_REACT_ACT_ENVIRONMENT: true, document: { createElement: () => ({ getContext: () => null }) } })
  let value: Record<string, unknown> = {}
  function Harness() {
    const [params, setParams] = useState<Record<string, unknown>>({ url: 'https://example.com/v', download_mode: 'video_audio', format_id: '137' })
    value = params
    return <DownloaderOutputStage url="https://example.com/v" probe={{ formats: [{ format_id: '137', vcodec: 'avc', acodec: 'none' }] }} schema={{ download_mode: { enum: ['video_audio', 'audio_only', 'video_only'] } }} commonSchema={{}} params={params} onParamsChange={setParams} onBackToReview={() => {}} onEditUrl={() => {}} onEnqueue={() => {}} enqueuePending={false} advancedSearch="" onAdvancedSearch={() => {}} />
  }
  let tree!: ReactTestRenderer
  try {
    await act(async () => { tree = create(<Harness />) })
    const button = tree.root.findAllByType('button').find((item) => item.props.disabled === true)!
    assert.ok(button)
    const select = tree.root.findByProps({ id: 'dl-exact-format' })
    await act(async () => select.props.onChange({ target: { value: '' } }))
    assert.equal(value.format_id, '')
    assert.equal(tree.root.findAllByType('button').filter((item) => item.props.disabled === true).length, 0)
    await act(async () => tree.unmount())
  } finally { globalThis.document = originalDocument }
})

test('privacy and format helpers report conservative outcomes', () => {
  assert.equal(maskedSource('https://user:password@example.com/watch?token=secret'), 'https://example.com/watch [query hidden]')
  assert.equal(canRetryAfterRestart({ url: 'https://example.com/a?token=x' }), false)
  assert.equal(canRetryAfterRestart({ url: 'https://example.com/a', cookies_from_browser: 'none' }), true)
  assert.equal(canRetryAfterRestart({ url: 'https://example.com/a', unknown: 'value' }), false)
  assert.equal(formatCompatible({ vcodec: 'avc', acodec: 'none' }, 'video_audio'), false)
  assert.equal(formatCompatible({ vcodec: 'avc', acodec: 'none' }, 'video_only'), true)
})
