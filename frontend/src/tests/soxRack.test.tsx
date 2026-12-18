import test from 'node:test'
import assert from 'node:assert/strict'
import { act, create, type ReactTestRenderer } from 'react-test-renderer'
import SoxPage from '../pages/tools/SoxPage'
import type { ToolManifest } from '../lib/api'

/**
 * Regression coverage for the SoX rack page.
 *
 * Stage instances carry ids like "trim-1" so two same-kind modules can coexist;
 * the page used to look stage definitions up with DEF_BY_ID[stage.id] and threw
 * on the first module patched in. These tests patch modules in and change their
 * fields the way a user does, and pin the effect string the run would send.
 */

const MANIFEST = {
  id: 'sox',
  name: 'Sound Effects & DSP Filter (SoX)',
  description: 'Apply audio effects.',
  category: 'Media',
  tags: ['audio'],
  input_kinds: ['audio'],
  output_kinds: ['audio'],
  parameters_schema: {
    input_path: { type: 'string', title: 'Input Audio File', default: '' },
    effect: { type: 'string', title: 'Effect Chain', default: '' },
  },
} as unknown as ToolManifest

function patchButton(tree: ReactTestRenderer, label: string) {
  return tree.root
    .findAllByType('button')
    .find((button) => button.children.some((child) => typeof child === 'string' && child.trim() === label))
}

function effectText(tree: ReactTestRenderer) {
  return String(tree.root.findByProps({ id: 'sox-effect' }).props.value)
}

test('patching modules into the rack builds the effect string instead of crashing', async () => {
  const originalDocument = globalThis.document
  const originalFetch = globalThis.fetch
  Object.assign(globalThis, {
    IS_REACT_ACT_ENVIRONMENT: true,
    document: { createElement: () => ({ getContext: () => null }) },
  })
  globalThis.fetch = (async () =>
    new Response(JSON.stringify({ tool_id: 'sox', ready: true, missing: [], deps: [], environ: {} }), {
      status: 200,
      headers: { 'content-type': 'application/json' },
    })) as typeof fetch

  let tree!: ReactTestRenderer
  try {
    await act(async () => {
      tree = create(<SoxPage manifest={MANIFEST} initialParams={{ input_path: '/media/voice.wav', effect: '' }} />)
    })

    const trim = patchButton(tree, 'trim')
    assert.ok(trim, 'the trim module must be patchable')
    await act(async () => trim.props.onClick())
    assert.equal(effectText(tree), 'trim 0 30')

    const norm = patchButton(tree, 'norm')
    assert.ok(norm, 'the norm module must be patchable')
    await act(async () => norm.props.onClick())
    assert.equal(effectText(tree), 'trim 0 30 norm -3')

    // Two trim modules must coexist: instance ids are unique, definitions shared.
    await act(async () => patchButton(tree, 'trim')!.props.onClick())
    assert.equal(effectText(tree), 'trim 0 30 norm -3 trim 0 30')

    // The first trim card's "length" field (placeholder '30') edits stage one.
    const length = tree.root.findAllByType('input').filter((item) => item.props.placeholder === '30')[0]
    await act(async () => length.props.onChange({ target: { value: '45' } }))
    assert.equal(effectText(tree), 'trim 0 45 norm -3 trim 0 30')

    await act(async () => tree.unmount())
  } finally {
    globalThis.document = originalDocument
    globalThis.fetch = originalFetch
  }
})

test('removing a module rebuilds the chain from the remaining stages', async () => {
  const originalDocument = globalThis.document
  const originalFetch = globalThis.fetch
  Object.assign(globalThis, {
    IS_REACT_ACT_ENVIRONMENT: true,
    document: { createElement: () => ({ getContext: () => null }) },
  })
  globalThis.fetch = (async () =>
    new Response(JSON.stringify({ tool_id: 'sox', ready: true, missing: [], deps: [], environ: {} }), {
      status: 200,
      headers: { 'content-type': 'application/json' },
    })) as typeof fetch

  let tree!: ReactTestRenderer
  try {
    await act(async () => {
      tree = create(<SoxPage manifest={MANIFEST} initialParams={{ input_path: '/media/voice.wav', effect: '' }} />)
    })
    await act(async () => patchButton(tree, 'trim')!.props.onClick())
    await act(async () => patchButton(tree, 'norm')!.props.onClick())

    const removeTrim = tree.root.findAllByType('button').find((button) => button.props['aria-label'] === 'Remove the trim module')
    assert.ok(removeTrim)
    await act(async () => removeTrim.props.onClick())
    assert.equal(effectText(tree), 'norm -3')

    // The command preview follows the executed order: input, output, effects.
    const preview = tree.root
      .findAllByType('p')
      .find((item) => item.children.some((child) => typeof child === 'string' && child.includes('<output>')))
    assert.ok(preview)
    const previewText = preview!.children.map((child) => (typeof child === 'string' ? child : '')).join('')
    assert.ok(previewText.includes('sox /media/voice.wav <output> norm -3'), previewText)

    await act(async () => tree.unmount())
  } finally {
    globalThis.document = originalDocument
    globalThis.fetch = originalFetch
  }
})
