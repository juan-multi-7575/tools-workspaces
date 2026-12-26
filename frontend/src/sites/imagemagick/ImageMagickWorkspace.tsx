import { useCallback, useEffect, useMemo, useRef, useState } from 'react'
import { useNavigate } from 'react-router-dom'
import { Download, ImageDown, Loader2, Ruler } from 'lucide-react'
import { api, resolveUrl } from '../../lib/api'
import type { ToolManifest } from '../../lib/api'
import { initialParamsFromManifest, useToolExecute } from '../../hooks/useToolExecute'
import { useToolDeps } from '../../hooks/useToolDeps'
import DependencyGate from '../../components/deps/DependencyGate'
import ToolResultPanel from '../../components/tools/ToolResultPanel'
import { formatBytes } from '../../lib/depsApi'
import {
  GEOMETRY_EXAMPLE,
  GEOMETRY_KEY,
  GEOMETRY_PRESETS,
  IMAGEMAGICK_ID,
  type FieldSpec,
} from './imagemagickManifest'

/** Kinds the artifact index labels as images. Anything else is not offered. */
const IMAGE_KINDS = new Set(['png', 'jpg', 'jpeg', 'webp', 'gif', 'bmp', 'tif', 'tiff', 'avif', 'svg'])

interface ArtifactIndexEntry {
  name: string
  path: string
  size: number
}

function contentUrl(path: string): string {
  return resolveUrl(`/api/artifacts/content?path=${encodeURIComponent(path)}`)
}

function sameParams(left: Record<string, unknown>, right: Record<string, unknown> | null): boolean {
  if (!right) return false
  const leftKeys = Object.keys(left).sort()
  const rightKeys = Object.keys(right).sort()
  return leftKeys.length === rightKeys.length
    && leftKeys.every((key, index) => key === rightKeys[index] && left[key] === right[key])
}

export interface ImageMagickWorkspaceProps {
  manifest: ToolManifest
  /** A path the hero already uploaded, carried across in the router state. */
  initialInputPath?: string
}

/**
 * The working state: a broad before/after canvas, a tool rail floating over it,
 * and a trailing action bar that sits outside the scrolling area — so the
 * dependency gate's install control is on screen by construction, not by luck.
 */
export default function ImageMagickWorkspace({ manifest, initialInputPath }: ImageMagickWorkspaceProps) {
  const navigate = useNavigate()
  const execute = useToolExecute(IMAGEMAGICK_ID)
  const deps = useToolDeps(IMAGEMAGICK_ID)
  const fileRef = useRef<HTMLInputElement>(null)

  const schema = (manifest.parameters_schema ?? {}) as Record<string, FieldSpec>
  const [params, setParams] = useState<Record<string, unknown>>(() =>
    initialParamsFromManifest(manifest, {
      input_path: initialInputPath ?? schema.input_path?.default ?? '',
    }),
  )
  const [completedParams, setCompletedParams] = useState<Record<string, unknown> | null>(null)
  const [recent, setRecent] = useState<ArtifactIndexEntry[]>([])
  const [index, setIndex] = useState<Record<string, number>>({})
  const [uploading, setUploading] = useState(false)
  const [uploadError, setUploadError] = useState<string | null>(null)
  /*
   * The rail collapses on a narrow viewport only: CSS ignores this on a wide
   * one, where the rail is always open beside the canvas.
   */
  const [railOpen, setRailOpen] = useState(false)

  const setKey = useCallback(
    (key: string, value: unknown) => setParams((previous) => ({ ...previous, [key]: value })),
    [],
  )

  const inputPath = String(params.input_path ?? '')
  const resize = String(params.resize ?? '')
  const crop = String(params.crop ?? '')
  const quality = params.quality === '' ? Number.NaN : Number(params.quality ?? 0)
  const formatOptions = useMemo(
    () => (schema.format?.enum?.length ? schema.format.enum : ['keep', 'png', 'jpg', 'webp']).map(String),
    [schema.format?.enum],
  )

  // The artifact index is the only source of real image sizes and real paths.
  const refreshIndex = useCallback(async (signal?: AbortSignal) => {
    const response = await api.getRecentArtifacts()
    if (signal?.aborted) return
    setRecent(response.artifacts.filter((entry) => IMAGE_KINDS.has(entry.kind.toLowerCase())))
    setIndex(Object.fromEntries(response.artifacts.map((entry) => [entry.path, entry.size])))
  }, [])

  useEffect(() => {
    const controller = new AbortController()
    refreshIndex(controller.signal).catch((cause: unknown) => {
      if (!controller.signal.aborted) {
        setUploadError(
          `Could not read the artifact index: ${cause instanceof Error ? cause.message : String(cause)}`,
        )
      }
    })
    return () => controller.abort()
  }, [refreshIndex])

  const upload = async (file: File | undefined) => {
    if (!file) return
    setUploading(true)
    setUploadError(null)
    try {
      const uploaded = await api.uploadFile(file)
      setKey('input_path', uploaded.path)
      refreshIndex().catch(() => undefined)
    } catch (cause: unknown) {
      setUploadError(cause instanceof Error ? cause.message : String(cause))
    } finally {
      setUploading(false)
    }
  }

  const output = execute.state.result?.status === 'completed' ? execute.state.result.artifacts[0] : undefined
  const outputFormat = output?.name?.split('.').pop() ?? null
  const outputStale = Boolean(output && !sameParams(params, completedParams))

  const run = async () => {
    const snapshot = { ...params }
    const result = await execute.run(snapshot)
    if (result?.status === 'completed') {
      setCompletedParams(snapshot)
      // Sizes come from the backend's own index, written a moment ago.
      refreshIndex().catch(() => undefined)
    }
  }

  const reset = () => {
    execute.reset()
    setCompletedParams(null)
  }

  const clear = () => {
    reset()
    setParams(initialParamsFromManifest(manifest, { input_path: '' }))
    setUploadError(null)
  }

  return (
    <div className="im-root">
      <header className="im-bar">
        <button type="button" className="im-bar__home" onClick={() => navigate('/')}>
          <svg width="14" height="14" viewBox="0 0 14 14" aria-hidden="true">
            <path d="M8.5 2.5 4 7l4.5 4.5" fill="none" stroke="currentColor" strokeWidth="1.6" strokeLinecap="round" strokeLinejoin="round" />
          </svg>
          All tools
        </button>
        <span className="im-bar__mark">
          <span className="im-bar__dot" aria-hidden="true" />
          {manifest.name}
        </span>
        <span className="im-bar__id">{manifest.id}</span>
      </header>

      <div className="im-stage">
        <aside className="im-rail" aria-label="Conversion tools" data-open={railOpen ? 'true' : 'false'}>
          <button
            type="button"
            className="im-rail__title"
            aria-expanded={railOpen}
            aria-controls="im-rail-body"
            onClick={() => setRailOpen((open) => !open)}
          >
            <Ruler className="im-ico" width={13} height={13} aria-hidden="true" />
            Tool rail
            <span className="im-rail__caret" aria-hidden="true">
              <svg width="12" height="12" viewBox="0 0 12 12">
                <path d="M2.5 4.5 6 8l3.5-3.5" fill="none" stroke="currentColor" strokeWidth="1.4" strokeLinecap="round" strokeLinejoin="round" />
              </svg>
            </span>
          </button>

          <div className="im-rail__body" id="im-rail-body">
            <div className="im-field" data-param-key="format">
              <span className="im-field__label" id="im-format-label" title="format">
                {schema.format?.title ?? 'Format'}
              </span>
              <div className="im-seg" role="group" aria-labelledby="im-format-label">
                {formatOptions.map((option) => (
                  <button
                    key={option}
                    type="button"
                    className="im-seg__opt"
                    aria-pressed={String(params.format ?? '') === option}
                    onClick={() => setKey('format', option)}
                  >
                    {option === 'keep' ? 'Keep source' : option}
                  </button>
                ))}
              </div>
              <p className="im-field__hint">The output file is written in this format.</p>
            </div>

            <div className="im-field" data-param-key="quality">
              <label className="im-field__label" htmlFor="im-quality" title="quality">
                {schema.quality?.title ?? 'Quality'}
                <span className="im-value">{Number.isFinite(quality) && quality >= 1 && quality <= 100 ? quality : '—'}</span>
              </label>
              <div className="im-quality-controls">
                <input
                  id="im-quality"
                  className="im-range"
                  type="range"
                  min={1}
                  max={100}
                  step={1}
                  value={Number.isFinite(quality) && quality >= 1 && quality <= 100 ? quality : 85}
                  onChange={(event) => setKey('quality', Number(event.target.value))}
                />
                <input
                  className="im-quality-number"
                  type="number"
                  min={1}
                  max={100}
                  step={1}
                  aria-label="Quality value"
                  value={params.quality === '' ? '' : Number.isFinite(quality) ? quality : ''}
                  onChange={(event) => setKey('quality', event.target.value === '' ? '' : Number(event.target.value))}
                />
              </div>
              {/* Encoder behavior is format- and build-dependent; do not promise
                  a universal file-size direction for every PNG. */}
              <p className="im-field__hint">
                JPEG and WebP: higher usually means a bigger file. PNG behavior varies by format and ImageMagick build; compare output size.
              </p>
            </div>

            <div className="im-field" data-param-key="input_path">
              <span className="im-field__label" id="im-source-label" title="input_path">
                {schema.input_path?.title ?? 'Input Image File'}
              </span>

              <div
                className="im-drop"
                role="button"
                tabIndex={0}
                onClick={() => fileRef.current?.click()}
                onKeyDown={(event) => {
                  if (event.key === 'Enter' || event.key === ' ') {
                    event.preventDefault()
                    fileRef.current?.click()
                  }
                }}
                onDragOver={(event) => event.preventDefault()}
                onDrop={(event) => {
                  event.preventDefault()
                  void upload(event.dataTransfer.files?.[0])
                }}
              >
                <span>{uploading ? 'Uploading…' : 'Drop an image, or click to browse'}</span>
              </div>
              <input
                ref={fileRef}
                type="file"
                accept="image/*"
                className="im-sr"
                aria-label="Upload an image file to convert"
                onChange={(event) => {
                  void upload(event.target.files?.[0])
                  event.target.value = ''
                }}
              />

              <label className="im-sr" htmlFor="im-input">
                Path to an uploaded image or an image in artifact storage
              </label>
              <input
                id="im-input"
                className="im-input"
                type="text"
                value={inputPath}
                placeholder="Uploaded image or artifact path"
                onChange={(event) => setKey('input_path', event.target.value)}
              />

              {recent.length > 0 && (
                <>
                  <label className="im-sr" htmlFor="im-recent">
                    Images already in the artifact index
                  </label>
                  <select
                    id="im-recent"
                    className="im-input"
                    value=""
                    onChange={(event) => event.target.value && setKey('input_path', event.target.value)}
                  >
                    <option value="">— an image already on this machine —</option>
                    {recent.map((entry) => (
                      <option key={entry.path} value={entry.path}>
                        {entry.name} · {formatBytes(entry.size)}
                      </option>
                    ))}
                  </select>
                </>
              )}

              {uploadError && (
                <p className="im-field__error" role="alert">
                  {uploadError}
                </p>
              )}
            </div>

            <div className="im-field" data-param-key="crop">
              <label className="im-field__label" htmlFor="im-crop" title="crop">
                {schema.crop?.title ?? 'Crop Geometry'}
              </label>
              <input
                id="im-crop"
                className="im-input"
                type="text"
                value={crop}
                placeholder={schema.crop?.placeholder ?? '800x600+0+0'}
                onChange={(event) => setKey('crop', event.target.value)}
              />
              <p className="im-field__hint">Optional. Crop is applied before resizing.</p>
            </div>

            <div className="im-field">
              <span className="im-field__label">What the geometry string means</span>
              <p className="im-field__hint">
                With no operator the geometry is a box the image fits inside, so{' '}
                <code>{GEOMETRY_EXAMPLE.geometry}</code> on a {GEOMETRY_EXAMPLE.from} source comes
                back {GEOMETRY_EXAMPLE.to}.
              </p>
              {/*
                A disclosure rather than a wall: the rail has a finite height, and a
                table standing open runs past its bottom edge and reads as clipped
                content rather than as a control that opens.
              */}
              <details className="im-keyfold">
                <summary className="im-keyfold__summary">All geometries</summary>
                <dl className="im-keylist">
                  {GEOMETRY_KEY.map(([token, meaning]) => (
                    <div key={token} style={{ display: 'contents' }}>
                      <dt>{token}</dt>
                      <dd>{meaning}</dd>
                    </div>
                  ))}
                </dl>
              </details>
            </div>
          </div>
        </aside>

        <main
          className="im-canvas"
          onDragOver={(event) => {
            if (Array.from(event.dataTransfer.types).includes('Files')) event.preventDefault()
          }}
          onDrop={(event) => {
            if (!Array.from(event.dataTransfer.types).includes('Files')) return
            event.preventDefault()
            void upload(event.dataTransfer.files?.[0])
          }}
        >
          <div className="im-canvas__grid">
            <figure className="im-pane" style={{ margin: 0 }}>
              <figcaption className="im-pane__head">
                <span>Input</span>
                <span className="im-pane__badge">
                  {inputPath ? inputPath.split('.').pop()?.toUpperCase() ?? 'FILE' : 'EMPTY'}
                </span>
              </figcaption>
              <div className="im-pane__surface">
                {inputPath ? (
                  <img className="im-pane__image" src={contentUrl(inputPath)} alt="The image this conversion will read" />
                ) : (
                  <div className="im-empty">
                    <p className="im-empty__marks" aria-hidden="true">
                      <span className="im-empty__mark" />
                      <span className="im-empty__mark" />
                      <span className="im-empty__mark im-empty__mark--accent" />
                      <span className="im-empty__mark" />
                    </p>
                    <p className="im-empty__title">No image chosen yet.</p>
                    <p className="im-empty__body">
                      Choose a file with <strong>Choose an image</strong> on the intro page, drop one
                      on this rail or canvas, or choose an image from artifact storage.
                    </p>
                  </div>
                )}
              </div>
              <dl className="im-pane__foot">
                <dt>name</dt>
                <dd>{inputPath ? inputPath.split('/').pop() : '—'}</dd>
                <dt>size</dt>
                <dd>
                  {inputPath && index[inputPath] !== undefined
                    ? formatBytes(index[inputPath])
                    : inputPath
                      ? 'not in the artifact index'
                      : '—'}
                </dd>
              </dl>
            </figure>

            <figure className="im-pane" style={{ margin: 0 }}>
              <figcaption className="im-pane__head">
                <span>Output</span>
                {outputFormat && <span className="im-pane__badge im-pane__badge--accent">{outputFormat.toUpperCase()}</span>}
              </figcaption>
              <div className="im-pane__surface">
                {output ? (
                  <img className="im-pane__image" src={contentUrl(output.path)} alt={`The ${outputFormat ?? ''} file the backend just wrote`} />
                ) : (
                  <div className="im-empty">
                    <p className="im-empty__marks" aria-hidden="true">
                      <span className="im-empty__mark" />
                      <span className="im-empty__mark im-empty__mark--accent" />
                      <span className="im-empty__mark" />
                      <span className="im-empty__mark" />
                    </p>
                    <p className="im-empty__title">
                      {execute.state.phase === 'idle' ? 'Nothing converted yet.' : 'No output file to show.'}
                    </p>
                    <p className="im-empty__body">
                      {execute.state.phase === 'idle'
                        ? 'Keep the source format or choose one, then set quality, crop, and resize before converting.'
                        : 'The backend reported no artifact for this run. The full report is below the canvas.'}
                    </p>
                    <p className="im-empty__why">
                      {resize ? (
                        <>
                          The next run writes{' '}
                          <code>{outputFormat ?? String(params.format ?? '')}</code> at{' '}
                          <code>{resize}</code>.
                        </>
                      ) : (
                        <>No geometry set, so the output keeps the source dimensions.</>
                      )}
                    </p>
                  </div>
                )}
              </div>
              {outputStale && (
                <p className="im-stale" role="status">
                  Settings changed. Run Convert again to update this output.
                </p>
              )}
              <dl className="im-pane__foot">
                <dt>name</dt>
                <dd>{output?.name ?? '—'}</dd>
                <dt>size</dt>
                <dd>{output && index[output.path] !== undefined ? formatBytes(index[output.path]) : '—'}</dd>
                {output && (
                  <>
                    <dt>open</dt>
                    <dd>
                      <a
                        href={contentUrl(output.path)}
                        download={output.name}
                        style={{ color: 'inherit', textDecoration: 'underline' }}
                      >
                        <Download className="im-ico" width={12} height={12} aria-hidden="true" /> {output.name}
                      </a>
                    </dd>
                  </>
                )}
              </dl>
            </figure>
          </div>

          {execute.state.phase !== 'idle' && (
            <div className="im-report">
              <ToolResultPanel
                state={execute.state}
                toolId={IMAGEMAGICK_ID}
                toolName={manifest.name}
                onRerun={reset}
              />
            </div>
          )}
        </main>
      </div>

      <footer className="im-dock" data-tool-gate-region={IMAGEMAGICK_ID}>
        <div className="im-dock__main">
          <div className="im-dock__row">
            <div className="im-field im-dock__geo" data-param-key="resize">
              <label className="im-field__label" htmlFor="im-resize" title="resize">
                <span>
                  {schema.resize?.title ?? 'Resize Geometry'}
                </span>
                <span className="im-value">{resize || 'source size kept'}</span>
              </label>
              <input
                id="im-resize"
                className="im-geo-input"
                type="text"
                inputMode="text"
                value={resize}
                placeholder={schema.resize?.placeholder ?? '800x600'}
                onChange={(event) => setKey('resize', event.target.value)}
              />
            </div>

            <div className="im-dock__run">
              <button
                type="button"
                className="im-btn im-btn--accent im-run"
                onClick={() => void run()}
                disabled={execute.busy || !deps.ready}
              >
                {execute.busy ? (
                  <Loader2 className="im-ico im-spin" width={16} height={16} aria-hidden="true" />
                ) : (
                  <ImageDown className="im-ico" width={16} height={16} aria-hidden="true" />
                )}
                {execute.busy ? 'Converting…' : 'Convert'}
              </button>
              <button type="button" className="im-btn im-btn--outline" onClick={clear} disabled={execute.busy}>
                Clear
              </button>
            </div>
          </div>

          <div className="im-chips">
            {GEOMETRY_PRESETS.map((preset) => (
              <button
                key={preset.value}
                type="button"
                className="im-chip"
                aria-pressed={resize === preset.value}
                onClick={() => setKey('resize', resize === preset.value ? '' : preset.value)}
              >
                {preset.label}
              </button>
            ))}
          </div>

        </div>

        <div className="im-dock__gate">
          <DependencyGate toolId={IMAGEMAGICK_ID} state={deps} />
        </div>
      </footer>
    </div>
  )
}