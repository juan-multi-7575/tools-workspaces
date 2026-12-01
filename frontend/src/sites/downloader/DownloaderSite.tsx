import { Fragment, useCallback, useEffect, useMemo, useRef, useState } from 'react'
import { Link, useLocation, useNavigate } from 'react-router-dom'
import { ArrowDownToLine, ArrowLeft, ArrowRight, RefreshCw, X } from 'lucide-react'
import { api, errorMessage, resolveUrl, type DownloadTask, type ToolManifest } from '../../lib/api'
import { depDisplayBytes, formatBytes } from '../../lib/depsApi'
import { activityStreamCoordinator, useDownloadProgress } from '../../lib/activityStore'
import { useToolExecute } from '../../hooks/useToolExecute'
import { useToolDeps } from '../../hooks/useToolDeps'
import DependencyGate from '../../components/deps/DependencyGate'
import ToolResultPanel from '../../components/tools/ToolResultPanel'
import { ToolForm } from '../../lib/toolForms'
import './downloader.css'

const ID = 'media.download.yt-dlp'
const SUBMITTED_PARAMS_STORAGE_KEY = 'media.download.yt-dlp.submitted-params.v1'
// Keep credentials and free-form CLI/extractor arguments out of browser session storage.
const OMIT_FROM_SESSION_SNAPSHOT = new Set(['url', 'cookies_file', 'raw_args', 'extractor_args'])
export const DOWNLOADER_HELPERS = [
  ['media.download.resolve', 'Resolve a media URL'],
  ['media.download.format_select', 'Select a format'],
  ['media.subtitle.fetch', 'Fetch subtitles'],
  ['media.thumbnail.get', 'Get a thumbnail'],
] as const

type ProbeResult = Awaited<ReturnType<typeof api.getVideoInfo>>
type WorkspaceEntry = { url?: string; probe?: ProbeResult }
type FlowStep = 'source' | 'review' | 'output'
type FlowEvent = 'probe-succeeded' | 'continue' | 'edit-url' | 'back-to-review' | 'continue-unverified'

export function nextDownloaderFlowStep(step: FlowStep, event: FlowEvent): FlowStep {
  if (event === 'continue-unverified' && step === 'source') return 'output'
  if (event === 'probe-succeeded' && step === 'source') return 'review'
  if (event === 'continue' && step === 'review') return 'output'
  if (event === 'back-to-review' && step === 'output') return 'review'
  if (event === 'edit-url') return 'source'
  return step
}

export function paramsAfterOutputMode(params: Record<string, unknown>, mode: string) {
  const audioOnly = mode === 'audio_only'
  const next = { ...params, download_mode: mode, extract_audio: audioOnly, ...(params.format_id ? { format_id: '' } : {}) }
  if (audioOnly) return { ...next, format_preset: 'audio' }
  return { ...next, format_preset: params.format_preset === 'audio' ? 'best' : params.format_preset }
}

export function maskedSource(url: string): string {
  try {
    const parsed = new URL(url)
    parsed.username = ''
    parsed.password = ''
    const hidden = Boolean(parsed.search || parsed.hash)
    parsed.search = ''
    parsed.hash = ''
    return parsed.toString() + (hidden ? ' [query hidden]' : '')
  } catch { return 'Source URL' }
}

export function canRetryAfterRestart(params: Record<string, unknown>): boolean {
  try {
    const url = new URL(String(params.url ?? ''))
    const allowed = new Set(['url', 'download_mode', 'format_preset', 'format_id', 'audio_format', 'audio_quality', 'merge_output_format', 'extract_audio', 'keep_video', 'writesubtitles', 'writeautomaticsub', 'subtitleslangs', 'embed_subs', 'writethumbnail', 'embed_thumbnail', 'playlist_items', 'no_playlist', 'max_downloads', 'playlist_start', 'playlist_end', 'playlist_reverse', 'write_thumbnail', 'embed_metadata', 'embed_chapters', 'limit_rate', 'concurrent_fragments', 'retries', 'socket_timeout', 'windows_filenames', 'force_overwrites', 'format', 'restrict_filenames', 'output_template'])
    return ['http:', 'https:'].includes(url.protocol) && !url.search && !url.hash && !url.username && !url.password &&
      Object.entries(params).every(([key, value]) => {
        if (key === 'cookies_from_browser' && value === 'none') return true
        if (allowed.has(key)) return value == null || ['string', 'number', 'boolean'].includes(typeof value)
        return value == null || value === ''
      })
  } catch { return false }
}

export function formatCompatible(format: { vcodec?: string | null; acodec?: string | null }, mode: string): boolean {
  const video = !!format.vcodec && format.vcodec !== 'none'
  const audio = !!format.acodec && format.acodec !== 'none'
  if (!format.vcodec || !format.acodec) return false
  return mode === 'audio_only' ? audio : mode === 'video_only' ? video && !audio : video && audio
}

const ADVANCED_GROUPS = [
  { title: 'Captions and metadata', keys: ['writesubtitles', 'writeautomaticsub', 'subtitleslangs', 'embed_subs', 'embed_thumbnail', 'write_thumbnail', 'embed_metadata'] },
  { title: 'Playlist and batching', keys: ['playlist_items', 'no_playlist', 'max_downloads'] },
  { title: 'Network and session', keys: ['limit_rate', 'concurrent_fragments', 'cookies_from_browser', 'cookies_file', 'extractor_args'] },
  { title: 'File naming and flags', keys: ['output_template', 'restrict_filenames', 'raw_args', 'extract_audio', 'keep_video'] },
]

export function groupAdvancedSchema(schema: Record<string, unknown>, query: string) {
  const excluded = new Set(['url', 'download_mode'])
  const entries = Object.entries(schema).filter(([key]) => !excluded.has(key))
  const grouped = ADVANCED_GROUPS.map(({ title, keys }) => ({
    title,
    schema: Object.fromEntries(entries.filter(([key]) => keys.includes(key) && matchesSearch(key, schema[key], query))),
  })).filter((group) => Object.keys(group.schema).length > 0)
  const known = new Set(ADVANCED_GROUPS.flatMap((group) => group.keys))
  const other = Object.fromEntries(entries.filter(([key]) => !known.has(key) && matchesSearch(key, schema[key], query)))
  if (Object.keys(other).length) grouped.push({ title: 'Other options', schema: other })
  return grouped
}

function matchesSearch(key: string, spec: unknown, query: string) {
  if (!query.trim()) return true
  const details = spec && typeof spec === 'object' ? Object.values(spec).filter((value) => typeof value === 'string').join(' ') : ''
  return `${key} ${details}`.toLowerCase().includes(query.trim().toLowerCase())
}

export function createProbeWorkspaceEntry(url: string, probe: ProbeResult): WorkspaceEntry {
  return { url: url.trim(), probe }
}

export function paramsAfterEnqueue(schema: Record<string, unknown>) {
  return defaults(schema)
}

export function paramsAfterAcceptedSource(params: Record<string, unknown>) {
  const { url: _url, format_id: _formatId, ...options } = params
  return options
}

type SnapshotStorage = Pick<Storage, 'getItem' | 'setItem'>

export function safeSubmittedParams(params: Record<string, unknown>) {
  return Object.fromEntries(Object.entries(params).filter(([key]) => !OMIT_FROM_SESSION_SNAPSHOT.has(key)))
}

export function hydrateSubmittedParams(storage: Pick<Storage, 'getItem'>) {
  try {
    const parsed: unknown = JSON.parse(storage.getItem(SUBMITTED_PARAMS_STORAGE_KEY) ?? '{}')
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) return {}
    return Object.fromEntries(Object.entries(parsed).flatMap(([taskId, value]) => {
      if (!value || typeof value !== 'object' || Array.isArray(value)) return []
      return [[taskId, safeSubmittedParams(value as Record<string, unknown>)]]
    })) as Record<string, Record<string, unknown>>
  } catch { return {} }
}

export function persistSubmittedParams(storage: SnapshotStorage, current: Record<string, Record<string, unknown>>, taskId: string, params: Record<string, unknown>) {
  const next = { ...current, [taskId]: safeSubmittedParams(params) }
  try { storage.setItem(SUBMITTED_PARAMS_STORAGE_KEY, JSON.stringify(next)) } catch { /* Session storage may be unavailable; persisted API params still support stale checks. */ }
  return next
}

export function deleteSubmittedParams(storage: SnapshotStorage, current: Record<string, Record<string, unknown>>, taskId: string) {
  const next = { ...current }
  delete next[taskId]
  try { storage.setItem(SUBMITTED_PARAMS_STORAGE_KEY, JSON.stringify(next)) } catch { /* Session storage may be unavailable. */ }
  return next
}

export function shouldResetDraftAfterEnqueue(currentRevision: number, submittedRevision: number) {
  return currentRevision === submittedRevision
}

function useManifest(id: string) {
  const [manifest, setManifest] = useState<ToolManifest | null>(null)
  const [error, setError] = useState<string | null>(null)
  useEffect(() => {
    let live = true
    api.getTool(id).then((value) => live && setManifest(value)).catch((cause) => live && setError(errorMessage(cause)))
    return () => { live = false }
  }, [id])
  return { manifest, error }
}

function defaults(schema: Record<string, unknown>) {
  return Object.fromEntries(Object.entries(schema).flatMap(([key, field]) => {
    if (field && typeof field === 'object' && 'default' in field) return [[key, (field as { default: unknown }).default]]
    return []
  }))
}

function byteText(value: unknown) {
  if (typeof value !== 'number' || !Number.isFinite(value)) return null
  const units = ['B', 'KiB', 'MiB', 'GiB', 'TiB']
  let n = value, unit = 0
  while (n >= 1024 && unit < units.length - 1) { n /= 1024; unit += 1 }
  return `${n.toFixed(unit ? 1 : 0)} ${units[unit]}`
}

function probeFacts(probe: ProbeResult) {
  return [
    typeof probe.title === 'string' && probe.title ? probe.title : null,
    typeof probe.author_name === 'string' && probe.author_name ? probe.author_name : null,
    typeof probe.duration === 'number' && Number.isFinite(probe.duration) ? `${Math.round(probe.duration)} sec` : null,
    typeof probe.provider_name === 'string' && probe.provider_name ? probe.provider_name : null,
  ].filter((fact): fact is string => Boolean(fact))
}

export function DownloaderHero({ manifest, ready = true }: { manifest: ToolManifest; ready?: boolean }) {
  const navigate = useNavigate()
  const [heroUrl, setHeroUrl] = useState('')
  const [heroProbe, setHeroProbe] = useState<ProbeResult | null>(null)
  const [heroProbeError, setHeroProbeError] = useState<string | null>(null)
  const [heroProbing, setHeroProbing] = useState(false)
  const probeSequence = useRef(0)
  const probeHeroUrl = async () => {
    if (!ready || heroProbing) return
    const url = heroUrl.trim()
    const sequence = ++probeSequence.current
    setHeroProbe(null); setHeroProbeError(null); setHeroProbing(true)
    try {
      const result = await api.getVideoInfo(url)
      if (sequence === probeSequence.current) setHeroProbe(result)
    } catch (cause) {
      if (sequence === probeSequence.current) setHeroProbeError(errorMessage(cause))
    } finally {
      if (sequence === probeSequence.current) setHeroProbing(false)
    }
  }
  const changeHeroUrl = (value: string) => {
    probeSequence.current += 1
    setHeroUrl(value); setHeroProbe(null); setHeroProbeError(null); setHeroProbing(false)
  }
  const continueToWorkspace = () => heroProbe && navigate(`/t/${ID}/workspace`, { state: createProbeWorkspaceEntry(heroUrl, heroProbe) })

  return <main className="dl-root dl-hero">
    <header className="dl-wordmark"><Link to="/" className="dl-index-link"><ArrowLeft size={14}/> Index</Link><span className="dl-brand"><span className="dl-mark"/> Media desk</span><span className="dl-wordmark__id">{ID}</span></header>
    <section className="dl-hero__body">
      <div className="dl-hero__copy">
        <p className="dl-kicker">Catalogue · dispatch 01</p>
        <h1>Bring media<br/>into reach.</h1>
        <p className="dl-lede">{manifest.description}</p>
        <div className="dl-entry-grid">
          <div className="dl-entry dl-entry--probe">
            <span className="dl-entry__number">01</span>
            <div className="dl-entry__body">
              <label htmlFor="dl-hero-url">Inspect a media URL</label>
              <div className="dl-hero-probe__line"><input id="dl-hero-url" type="url" value={heroUrl} placeholder="Paste a media link" onChange={(event) => changeHeroUrl(event.target.value)} onKeyDown={(event) => { if (event.key === 'Enter' && heroUrl.trim() && !heroProbing) void probeHeroUrl() }}/><button onClick={() => void probeHeroUrl()} disabled={!heroUrl.trim() || heroProbing || !ready}>{heroProbing ? 'Checking…' : 'Probe'}</button></div>
              {!ready && <p>Open the workspace to check or install required dependencies.</p>}
              {heroProbeError && <p className="dl-error" role="alert">{heroProbeError}</p>}
              {heroProbe && <div className="dl-hero-result">
                {heroProbe.thumbnail_url && <img src={heroProbe.thumbnail_url} alt=""/>}
                <div><strong>{heroProbe.title || 'Title unavailable'}</strong><span>{probeFacts(heroProbe).filter((fact) => fact !== heroProbe.title).join(' · ') || 'No additional metadata returned'}</span></div>
              </div>}
            </div>
          </div>
          <DownloaderHeroEntryPaths hasProbe={Boolean(heroProbe)} onEmpty={() => navigate(`/t/${ID}/workspace`, { state: {} })} onContinue={continueToWorkspace}/>
        </div>
      </div>
      <aside className="dl-index-card" aria-label="Downloader manifest overview">
        <div className="dl-index-card__top"><span>TOOL INDEX</span><span>01 / 04</span></div>
        <div className="dl-index-card__diagram"><span className="dl-orbit dl-orbit--outer"/><span className="dl-orbit dl-orbit--inner"/><span className="dl-index-card__node"/></div>
        <div className="dl-index-card__bottom"><span>YT-DLP</span><span>MEDIA / IN</span></div>
        <p>{Object.keys(manifest.parameters_schema ?? {}).length} manifest parameters · {DOWNLOADER_HELPERS.length} hosted utilities</p>
      </aside>
    </section>
  </main>
}

export function DownloaderHeroEntryPaths({ hasProbe, onEmpty, onContinue }: {
  hasProbe: boolean
  onEmpty: () => void
  onContinue: () => void
}) {
  return <>
    {hasProbe && <button className="dl-entry dl-entry--continue" onClick={onContinue}><span className="dl-entry__number">↳</span><span className="dl-entry__body"><strong>Continue to workspace with this item</strong><small>Keep the probed URL and returned metadata.</small></span><ArrowRight size={17}/></button>}
    <button className="dl-entry dl-entry--empty" onClick={onEmpty}><span className="dl-entry__number">02</span><span className="dl-entry__body"><strong>Open an empty workspace</strong><small>Start with your own URL and settings.</small></span><ArrowRight size={17}/></button>
  </>
}

export function DownloaderParameterControls({ schema, value, onChange }: {
  schema: Record<string, unknown>
  value: Record<string, unknown>
  onChange: (next: Record<string, unknown>) => void
}) {
  return <ToolForm toolId={`${ID}.manifest`} schema={schema} value={value} onChange={onChange} />
}

export function DownloaderUrlProbe({ value, onChange, onProbe, probing = false, error, result, onContinue }: {
  value: string
  onChange: (value: string) => void
  onProbe: () => void
  probing?: boolean
  error: string | null
  result: ProbeResult | null
  onContinue?: () => void
}) {
  const facts = result ? probeFacts(result).filter((fact) => fact !== result.title) : []
  return <div className="dl-probe" data-param-key="url"><label htmlFor="dl-url-probe">Media URL</label><div className="dl-probe__line"><input id="dl-url-probe" type="url" value={value} placeholder="Paste a media link" onChange={(event) => onChange(event.target.value)} onKeyDown={(event) => { if (event.key === 'Enter' && value.trim() && !probing) onProbe() }}/><button onClick={onProbe} disabled={!value.trim() || probing}>{probing ? 'Checking…' : 'Inspect media'}</button></div>
    {error && <p className="dl-error" role="alert">{error}</p>}
    {result && <div className="dl-metadata">{result.thumbnail_url && <img src={result.thumbnail_url} alt=""/>}<div><strong>{result.title || 'Title unavailable'}</strong>{facts.length > 0 && <span>{facts.join(' · ')}</span>}</div>{onContinue && <button className="dl-continue" onClick={onContinue}>Continue with this item <ArrowRight size={13}/></button>}</div>}
  </div>
}

export function DownloaderSourceStage({ url, onUrlChange, onProbe, probing, probeError, onReturnToReview, onContinueUnverified, ready = true }: {
  url: string
  onUrlChange: (url: string) => void
  onProbe: () => void
  probing: boolean
  probeError: string | null
  onReturnToReview?: () => void
  onContinueUnverified?: () => void
  ready?: boolean
}) {
  return <section className="dl-stage-screen dl-source-screen" aria-labelledby="dl-stage-title">
    <header className="dl-page-heading"><p className="dl-kicker">NEW DOWNLOAD <i>·</i> INSPECT</p><h1 id="dl-stage-title" tabIndex={-1}>Inspect media</h1><p>Start with one link. Review what it points to before choosing the file.</p></header>
    <div className="dl-source-intake"><DownloaderUrlProbe value={url} onChange={onUrlChange} onProbe={onProbe} probing={probing || !ready} error={probeError} result={null}/>{!ready && <p role="status">Check or install dependencies below before inspecting.</p>}{probeError && onContinueUnverified && <button className="dl-text-button" onClick={onContinueUnverified}>Continue without inspection</button>}{onReturnToReview && <button className="dl-text-button dl-return-item" onClick={onReturnToReview}><ArrowLeft size={13}/> Back to inspected item</button>}</div>
  </section>
}

export function DownloaderReviewStage({ url, probe, onEditUrl, onContinue }: {
  url: string
  probe: ProbeResult
  onEditUrl: () => void
  onContinue: () => void
}) {
  const facts = [
    typeof probe.author_name === 'string' && probe.author_name ? ['Publisher', probe.author_name] : null,
    typeof probe.duration === 'number' && Number.isFinite(probe.duration) ? ['Duration', `${Math.round(probe.duration)} sec`] : null,
    typeof probe.provider_name === 'string' && probe.provider_name ? ['Source', probe.provider_name] : null,
  ].filter((fact): fact is [string, string] => Boolean(fact))
  return <section className="dl-stage-screen dl-review-screen" aria-labelledby="dl-stage-title">
    <header className="dl-page-heading"><p className="dl-kicker">NEW DOWNLOAD <i>·</i> REVIEW</p><h1 id="dl-stage-title" tabIndex={-1}>Does this look right?</h1><p>Confirm the item returned for this link.</p></header>
    <p className="dl-review-url">{maskedSource(url)}</p>
    <div className="dl-review-card">{probe.thumbnail_url && <img src={probe.thumbnail_url} alt=""/>}<div>{typeof probe.title === 'string' && probe.title && <strong>{probe.title}</strong>}{facts.length > 0 && <dl>{facts.map(([label, fact]) => <Fragment key={`${label}-${fact}`}><dt>{label}</dt><dd>{fact}</dd></Fragment>)}</dl>}{!probeFacts(probe).length && <p>No metadata was returned for this link.</p>}{Boolean(probe.subtitle_languages?.length) && <p>Subtitles: {probe.subtitle_languages?.join(', ')}</p>}{Boolean(probe.automatic_subtitle_languages?.length) && <p>Automatic captions: {probe.automatic_subtitle_languages?.join(', ')}</p>}<p>Inspection covers one item, not a playlist. Playlist selection is configured separately.</p></div></div>
    <div className="dl-stage-actions"><button className="dl-text-button" onClick={onEditUrl}><ArrowLeft size={14}/> Back to URL</button><button className="dl-button" onClick={onContinue}>Continue to output <ArrowRight size={14}/></button></div>
  </section>
}

export function DownloaderOutputStage({ url, probe, schema, commonSchema, params, onParamsChange, onBackToReview, onEditUrl, onEnqueue, enqueuePending, advancedSearch, onAdvancedSearch, ready = true }: {
  url: string
  probe?: ProbeResult | null
  schema: Record<string, unknown>
  commonSchema: Record<string, unknown>
  params: Record<string, unknown>
  onParamsChange: (next: Record<string, unknown>) => void
  onBackToReview: () => void
  onEditUrl: () => void
  onEnqueue: () => void
  enqueuePending: boolean
  advancedSearch: string
  onAdvancedSearch: (query: string) => void
  ready?: boolean
}) {
  const modeField = schema.download_mode && typeof schema.download_mode === 'object' ? schema.download_mode as { title?: string; description?: string; enum?: unknown[] } : {}
  const modes = modeField.enum ?? []
  const selectedMode = String(params.download_mode ?? 'video_audio')
  const advancedSchema = Object.fromEntries(Object.entries(schema).filter(([key]) => key !== 'url' && key !== 'download_mode' && key !== 'extract_audio' && (key !== 'format_id' || !probe?.formats?.length) && !Object.hasOwn(commonSchema, key)))
  const advancedGroups = groupAdvancedSchema(advancedSchema, advancedSearch)
  const selectedFormat = probe?.formats?.find((format) => format.format_id === params.format_id)
  const formatConflict = Boolean(params.format_id && probe?.formats?.length) && (!selectedFormat || !formatCompatible(selectedFormat, selectedMode))
  const modeNames: Record<string, string> = { video_audio: 'Video + audio', audio_only: 'Audio only', video_only: 'Video only' }
  return <section className="dl-stage-screen dl-output-screen" aria-labelledby="dl-stage-title">
    <header className="dl-page-heading"><p className="dl-kicker">NEW DOWNLOAD <i>·</i> CHOOSE OUTPUT</p><h1 id="dl-stage-title" tabIndex={-1}>Choose the file you need.</h1><p>Pick an outcome, then adjust the few settings that shape it.</p></header>
    {!probe && <p role="status">This URL has not been inspected. Exact format IDs and the resulting output cannot be verified; the download may fail or produce unexpected results.</p>}
    <div className="dl-output-context"><span>{maskedSource(url)}</span><div><button className="dl-text-button" onClick={onBackToReview}><ArrowLeft size={13}/> Back to item</button><button className="dl-text-button" onClick={onEditUrl}>Edit URL</button></div></div>
    <section className="dl-intent-control" data-param-key="download_mode" aria-labelledby="dl-intent-title">
      <div><h2 id="dl-intent-title">What should the saved file contain?</h2><p>{modeField.description}</p></div>
      <fieldset className="dl-intent-options"><legend>Download mode</legend>{modes.map((rawMode) => {
        const option = String(rawMode)
        return <label key={option}><input type="radio" name="download-mode" value={option} checked={selectedMode === option} onChange={() => onParamsChange(paramsAfterOutputMode(params, option))}/><span><strong>{modeNames[option] ?? option}</strong><small>{option === 'audio_only' ? 'An audio track' : option === 'video_only' ? 'A silent video' : 'Picture and sound'}</small></span></label>
      })}</fieldset>
    <p>Output depends on the streams provided by the source. Video-only requires a separate silent video stream.</p></section>
    {Boolean(probe?.formats?.length) && <section className="dl-common-options"><label htmlFor="dl-exact-format">Exact source format (optional)</label><select id="dl-exact-format" value={String(params.format_id ?? '')} onChange={(event) => onParamsChange({ ...params, format_id: event.target.value })}><option value="">Use quality preset</option>{probe?.formats?.map((format) => <option key={format.format_id} value={format.format_id}>{[format.format_id, format.ext, format.resolution, format.vcodec, format.acodec, formatCompatible(format, selectedMode) ? 'compatible' : 'incompatible'].filter(Boolean).join(' · ')}</option>)}</select><small>Exact format overrides the quality preset. Select a stream matching the chosen output.</small>{formatConflict && <p role="alert">This format is not verified to match the selected output. Choose a compatible format or use the quality preset.</p>}</section>}
    <section className="dl-common-options"><header><div><p className="dl-kicker">FILE OPTIONS</p><h2>{selectedMode === 'audio_only' ? 'Audio format and quality' : 'Quality and container'}</h2></div><span>Optional</span></header><DownloaderParameterControls schema={commonSchema} value={params} onChange={onParamsChange}/></section>
    <details className="dl-advanced"><summary><span>Advanced settings</span><small>{Object.keys(advancedSchema).length} controls</small></summary>
      <div className="dl-advanced__body"><label className="dl-advanced-search"><span>Find a setting</span><input type="search" value={advancedSearch} onChange={(event) => onAdvancedSearch(event.target.value)} placeholder="Search names and descriptions"/></label>
        {advancedGroups.length ? advancedGroups.map((group) => <section className="dl-advanced-group" key={group.title}><h3>{group.title}</h3><DownloaderParameterControls schema={group.schema} value={params} onChange={onParamsChange}/></section>) : <p className="dl-advanced-empty">No settings match that search.</p>}
      </div>
    </details>
    {!canRetryAfterRestart(params) && <p className="dl-recovery-note">This URL or settings cannot be restored after restart. You may need to enter them again to retry.</p>}
    {!ready && <p role="status">Install or check required dependencies before adding a download.</p>}
    <footer className="dl-submit-bar"><div><strong>Add this item to Downloads</strong><span>{maskedSource(url)}</span></div><button className="dl-button" onClick={onEnqueue} disabled={!url.trim() || enqueuePending || !ready || formatConflict}>{enqueuePending ? 'Adding…' : <><ArrowDownToLine size={15}/> Add to downloads <ArrowRight size={15}/></>}</button></footer>
  </section>
}

export function taskIsStale(task: DownloadTask, value: Record<string, unknown>, schema: Record<string, unknown>, submittedParams?: Record<string, unknown>) {
  if (task.status !== 'completed' || !task.result?.artifacts?.length) return false
  const persisted = task.params ?? {}
  return Object.keys(schema).some((key) => {
    if (key === 'url') return false
    const hasSnapshotValue = Boolean(submittedParams && Object.hasOwn(submittedParams, key))
    const hasPersistedValue = Object.hasOwn(persisted, key)
    if (!hasSnapshotValue && !hasPersistedValue) return false
    const originalValue = hasSnapshotValue ? submittedParams![key] : persisted[key]
    return JSON.stringify(originalValue) !== JSON.stringify(value[key])
  })
}

export function DownloaderTaskRow({ task, onCancel, onRemove, onRetry, stale = false }: { task: DownloadTask; onCancel: () => void; onRemove: () => void; onRetry?: () => void; stale?: boolean }) {
  const progress = useDownloadProgress(task.id)
  const live = progress?.raw ?? task.progress ?? {}
  const percent = typeof live.percent === 'number' && Number.isFinite(live.percent) ? live.percent : null
  const got = byteText(live.downloaded_bytes)
  const total = byteText(live.total_bytes)
  const showProgressTrack = task.status === 'running'
  const name = task.display_title ?? task.result?.artifacts?.[0]?.name ?? task.params?.url ?? task.id
  return <article className="dl-row">
    <div className="dl-row__top"><div className="dl-row__name" title={name}>{name}</div><span className={`dl-status dl-status--${task.status}`}>{task.status}</span>{stale && <span className="dl-stale">Settings changed</span>}
      <div className="dl-row__actions">{onRetry && task.retryable !== false && ['failed', 'cancelled', 'interrupted'].includes(task.status) && <button onClick={onRetry} aria-label={`Retry ${name}`}>Retry</button>}{(task.status === 'queued' || task.status === 'running') && <button onClick={onCancel} disabled={task.cancelling} aria-label={`Cancel ${name}`}>{task.cancelling ? 'Stopping…' : <X size={15}/>}</button>}{!['queued', 'running'].includes(task.status) && <button onClick={onRemove} aria-label={`Remove ${name}`}><X size={15}/></button>}</div>
    </div>
    {task.cancelling && <p role="status">Stopping… Waiting for the download to exit.</p>}
    {task.reconnecting && <p role="status">Reconnecting to progress; the last update may be stale.</p>}
    {stale && <p className="dl-stale-note">Current output settings differ from this completed item. Its artifact remains available.</p>}
    {task.error && <p className="dl-error" role="alert">{task.error}</p>}
    {task.retryable === false && ['failed', 'cancelled', 'interrupted'].includes(task.status) && <p>To try again, enter the URL and settings in a new download.</p>}
    {showProgressTrack && <div className="dl-progress" role="progressbar" aria-label="Download progress" aria-valuenow={percent ?? undefined} aria-valuemin={percent === null ? undefined : 0} aria-valuemax={percent === null ? undefined : 100} data-indeterminate={percent === null ? 'true' : undefined}>{percent !== null ? <span style={{ width: `${Math.max(0, Math.min(100, percent))}%` }}/> : <span className="dl-progress__indeterminate"/>}</div>}
    <div className="dl-row__meta"><span>{task.status === 'completed' ? 'Completed' : task.status === 'interrupted' ? 'Interrupted; progress may be stale' : task.status !== 'running' ? task.status : percent !== null ? `${percent}%` : got || total ? `${got ?? '—'} / ${total ?? '—'}` : 'No byte progress reported'}</span>{task.status === 'running' && percent !== null && (got || total) && <span>{got ?? '—'} / {total ?? '—'}</span>}{task.status === 'running' && typeof live.speed === 'string' && <span>{live.speed}</span>}{task.status === 'running' && typeof live.eta === 'string' && <span>ETA {live.eta}</span>}
      {task.result?.artifacts?.map((artifact) => <a key={artifact.path} href={resolveUrl(`/api/artifacts/content?path=${encodeURIComponent(artifact.path)}`)} download={artifact.name}>{artifact.name} <ArrowDownToLine size={12}/></a>)}
    </div>
  </article>
}

function Helper({ id, title }: { id: string; title: string }) {
  const { manifest, error } = useManifest(id)
  const execute = useToolExecute(id)
  const [params, setParams] = useState<Record<string, unknown>>({})
  useEffect(() => { if (manifest) setParams((old) => Object.keys(old).length ? old : defaults(manifest.parameters_schema ?? {})) }, [manifest])
  return <details className="dl-helper">
    <summary><span>{title}</span><code>{id}</code></summary>
    {['media.subtitle.fetch', 'media.thumbnail.get'].includes(id) ? <p>Not available as a separate tool yet. Use the downloader’s subtitle or thumbnail options instead.</p> : error ? <pre className="dl-error" role="alert">{error}</pre> : manifest ? <>
      <ToolForm toolId={id} schema={manifest.parameters_schema ?? {}} value={params} onChange={setParams}/>
      <button className="dl-button dl-button--small" disabled={execute.busy} onClick={() => void execute.run(params)}>{execute.busy ? 'Running…' : `Run ${title.toLowerCase()}`}</button>
      {execute.state.phase !== 'idle' && <ToolResultPanel state={execute.state} toolId={id} toolName={manifest.name} />}
    </> : <p>Loading helper manifest…</p>}
  </details>
}

export default function DownloaderSite({ siteState }: { siteState: 'hero' | 'workspace' }) {
  const location = useLocation()
  const entry = (location.state ?? {}) as WorkspaceEntry
  const { manifest, error } = useManifest(ID)
  const deps = useToolDeps(ID)
  const [params, setParams] = useState<Record<string, unknown>>(() => entry.url ? { url: entry.url } : {})
  const [probe, setProbe] = useState<ProbeResult | null>(() => entry.probe ?? null)
  const [flowStep, setFlowStep] = useState<FlowStep>(() => entry.probe ? 'review' : 'source')
  const [advancedSearch, setAdvancedSearch] = useState('')
  const [probeError, setProbeError] = useState<string | null>(null)
  const [probing, setProbing] = useState(false)
  const probeSequence = useRef(0)
  const [queue, setQueue] = useState<DownloadTask[]>([])
  const [queueFilter, setQueueFilter] = useState('')
  const [announcement, setAnnouncement] = useState('')
  const previousStatuses = useRef(new Map<string, string>())
  const scrollRef = useRef<HTMLDivElement>(null)
  const previousStage = useRef('new:source')
  const [, setSubmittedParamsByTask] = useState<Record<string, Record<string, unknown>>>({})
  const submittedParamsByTaskRef = useRef<Record<string, Record<string, unknown>>>({})
  const [view, setView] = useState<'new' | 'downloads' | 'utilities'>('new')
  const [queueError, setQueueError] = useState<string | null>(null)
  const [enqueuePending, setEnqueuePending] = useState(false)
  const enqueueGuard = useRef(false)
  const draftRevision = useRef(0)
  const [settings, setSettings] = useState<{ max_concurrent: number } | null>(null)
  const [settingDraft, setSettingDraft] = useState('')
  const [settingsMessage, setSettingsMessage] = useState<string | null>(null)
  const schema = manifest?.parameters_schema ?? {}
  const queueActive = useMemo(() => queue.some((task) => task.status === 'queued' || task.status === 'running'), [queue])
  const visibleQueue = [...queue].filter((task) => `${task.display_title ?? ''} ${task.params?.url ?? ''} ${task.status} ${task.id}`.toLowerCase().includes(queueFilter.toLowerCase())).sort((a, b) => (b.created_at ?? 0) - (a.created_at ?? 0))
  const activeTasks = visibleQueue.filter((task) => task.status === 'queued' || task.status === 'running')
  const readyTasks = visibleQueue.filter((task) => task.status === 'completed')
  const attentionTasks = visibleQueue.filter((task) => task.status === 'failed' || task.status === 'cancelled' || task.status === 'interrupted')
  const moveFlow = (event: FlowEvent) => setFlowStep((current) => nextDownloaderFlowStep(current, event))

  useEffect(() => {
    const key = `${view}:${flowStep}`
    if (key !== previousStage.current) {
      previousStage.current = key
      scrollRef.current?.querySelector<HTMLElement>('h1')?.focus()
    }
  }, [view, flowStep])
  useEffect(() => {
    for (const task of queue) {
      const prior = previousStatuses.current.get(task.id)
      if (prior && prior !== task.status && ['completed', 'failed', 'cancelled', 'interrupted'].includes(task.status)) {
        setAnnouncement(`${task.display_title || 'Download'} ${task.status}`)
      }
      previousStatuses.current.set(task.id, task.status)
    }
  }, [queue])
  useEffect(() => { if (manifest) setParams((old) => ({ ...defaults(manifest.parameters_schema ?? {}), ...old })) }, [manifest])
  useEffect(() => {
    const hydrated = hydrateSubmittedParams(window.sessionStorage)
    submittedParamsByTaskRef.current = hydrated
    setSubmittedParamsByTask(hydrated)
  }, [])
  const refresh = useCallback(async () => {
    try {
      const result = await api.listDownloads()
      activityStreamCoordinator.setTasks(result.downloads)
      setQueueError(null)
    } catch (cause) { setQueueError(errorMessage(cause)) }
  }, [])
  useEffect(() => {
    const unsubscribe = activityStreamCoordinator.subscribeTasks(setQueue)
    void refresh()
    api.getDownloadSettings().then((value) => { setSettings(value); setSettingDraft(String(value.max_concurrent)) }).catch((cause) => setSettingsMessage(errorMessage(cause)))
    return unsubscribe
  }, [refresh])
  useEffect(() => { if (!queueActive) return; const timer = window.setInterval(() => void refresh(), 4000); return () => window.clearInterval(timer) }, [queueActive, refresh])

  const changeParams = (next: Record<string, unknown>) => {
    draftRevision.current += 1
    setParams(next)
  }
  const changeUrl = (url: string) => {
    draftRevision.current += 1
    probeSequence.current += 1
    setParams((old) => ({ ...old, url, format_id: '' })); setProbe(null); setProbeError(null); setProbing(false); moveFlow('edit-url')
  }
  const probeUrl = async () => {
    if (!deps.ready || probing) return
    const url = String(params.url ?? '').trim()
    const sequence = ++probeSequence.current
    setProbe(null); setProbeError(null); setProbing(true)
    try { const result = await api.getVideoInfo(url); if (sequence === probeSequence.current) { setProbe(result); moveFlow('probe-succeeded') } }
    catch (cause) { if (sequence === probeSequence.current) setProbeError(errorMessage(cause)) }
    finally { if (sequence === probeSequence.current) setProbing(false) }
  }
  const editSource = () => {
    setProbeError(null); moveFlow('edit-url')
  }
  const resetDraft = () => {
    draftRevision.current += 1
    setParams(paramsAfterEnqueue(schema))
    setProbe(null); setProbeError(null); setProbing(false); setFlowStep('source'); setAdvancedSearch('')
  }
  const clearAcceptedSource = (submittedParams: Record<string, unknown>) => {
    draftRevision.current += 1
    setParams(paramsAfterAcceptedSource(submittedParams))
    setProbe(null); setProbeError(null); setProbing(false); setFlowStep('source'); setAdvancedSearch('')
  }
  const enqueue = async () => {
    if (enqueueGuard.current || !deps.ready || !String(params.url ?? '').trim()) return
    enqueueGuard.current = true
    const submittedRevision = draftRevision.current
    const submittedParams = { ...params }
    setEnqueuePending(true)
    setQueueError(null)
    try {
      const accepted = await api.enqueueDownload({ ...submittedParams, _display_title: probe?.title })
      const nextSnapshots = persistSubmittedParams(window.sessionStorage, submittedParamsByTaskRef.current, accepted.id, submittedParams)
      submittedParamsByTaskRef.current = nextSnapshots
      setSubmittedParamsByTask(nextSnapshots)
      await refresh()
      if (shouldResetDraftAfterEnqueue(draftRevision.current, submittedRevision)) {
        clearAcceptedSource(submittedParams)
        setView('downloads')
      }
    } catch (cause) { setQueueError(errorMessage(cause)) }
    finally { enqueueGuard.current = false; setEnqueuePending(false) }
  }
  const cancel = async (id: string) => { try { const result = await api.cancelDownload(id); if (!result.cancelled) throw new Error('Download was already stopped. Refresh the queue.'); await refresh() } catch (cause) { setQueueError(errorMessage(cause)) } }
  const remove = async (id: string) => { try { await api.removeDownload(id); const nextSnapshots = deleteSubmittedParams(window.sessionStorage, submittedParamsByTaskRef.current, id); submittedParamsByTaskRef.current = nextSnapshots; setSubmittedParamsByTask(nextSnapshots); await refresh() } catch (cause) { setQueueError(errorMessage(cause)) } }
  const retry = async (id: string) => { try { await api.retryDownload(id); await refresh() } catch (cause) { setQueueError(errorMessage(cause)) } }
  const startNewDraft = () => { resetDraft(); setView('new') }
  const saveSettings = async () => {
    try { const value = await api.updateDownloadSettings(Number(settingDraft)); setSettings(value); setSettingsMessage(`Maximum concurrent downloads: ${value.max_concurrent}`) }
    catch (cause) { setSettingsMessage(errorMessage(cause)) }
  }

  if (error) return <main className="dl-root"><pre className="dl-error" role="alert">{error}</pre></main>
  if (!manifest) return <main className="dl-root"><p>Loading downloader manifest…</p></main>
  if (siteState === 'hero') return <DownloaderHero manifest={manifest} ready={deps.ready}/>

  const mode = String(params.download_mode ?? 'video_audio')
  const commonKeys = mode === 'audio_only'
    ? ['audio_format', 'audio_quality']
    : mode === 'video_only'
      ? ['format_preset', 'merge_output_format']
      : ['format_preset', 'merge_output_format']
  const commonSchema = Object.fromEntries(commonKeys.filter((key) => key in schema).map((key) => {
    const field = schema[key]
    if (key === 'format_preset' && field && typeof field === 'object' && 'enum' in field && Array.isArray(field.enum)) {
      return [key, { ...field, enum: field.enum.filter((option) => option !== 'audio') }]
    }
    return [key, field]
  }))
  const renderRows = (tasks: DownloadTask[]) => tasks.map((task) => <DownloaderTaskRow key={task.id} task={task} onCancel={() => void cancel(task.id)} onRemove={() => void remove(task.id)} onRetry={() => void retry(task.id)}/> )
  const queueSection = (label: string, note: string, tasks: DownloadTask[], empty: string) => <section className="dl-download-group" key={label}>
    <header><h2>{label}</h2><span>{String(tasks.length).padStart(2, '0')}</span></header>
    {tasks.length ? renderRows(tasks) : <p className="dl-download-group__empty">{empty}</p>}
    <small>{note}</small>
  </section>
  return <main className="dl-root dl-workspace">
    <header className="dl-header"><Link to="/" className="dl-home"><ArrowLeft size={15}/> Index</Link><div className="dl-header__title"><span className="dl-mark"/><strong>Media desk</strong><span>{ID}</span></div><button className="dl-refresh" onClick={() => void refresh()}><RefreshCw size={14}/> Refresh queue</button></header>
    <nav className="dl-nav" aria-label="Downloader sections">
      <button className={view === 'new' ? 'is-active' : ''} aria-current={view === 'new' ? 'page' : undefined} onClick={() => setView('new')}>New download</button>
      <button className={view === 'downloads' ? 'is-active' : ''} aria-current={view === 'downloads' ? 'page' : undefined} onClick={() => setView('downloads')}>Downloads <b>{queue.length}</b></button>
      <button className={view === 'utilities' ? 'is-active' : ''} aria-current={view === 'utilities' ? 'page' : undefined} onClick={() => setView('utilities')}>Utilities</button>
    </nav>
    {queueError && <p role="alert" className="dl-error dl-queue-error dl-global-error">{queueError}</p>}
    <div role="status" aria-live="polite" className="dl-announcement">{announcement}</div>
    <div className="dl-view-scroll" ref={scrollRef}>
      {view === 'new' && <section className="dl-new-view" aria-labelledby="dl-new-title">
        {flowStep === 'review' && probe
          ? <DownloaderReviewStage url={String(params.url ?? '')} probe={probe} onEditUrl={editSource} onContinue={() => moveFlow('continue')}/>
          : flowStep === 'output'
            ? <DownloaderOutputStage url={String(params.url ?? '')} probe={probe} schema={schema} commonSchema={commonSchema} params={params} onParamsChange={changeParams} onBackToReview={() => probe ? moveFlow('back-to-review') : moveFlow('edit-url')} onEditUrl={editSource} onEnqueue={() => void enqueue()} enqueuePending={enqueuePending} advancedSearch={advancedSearch} onAdvancedSearch={setAdvancedSearch} ready={deps.ready}/>
            : <DownloaderSourceStage url={String(params.url ?? '')} onUrlChange={changeUrl} onProbe={() => void probeUrl()} probing={probing} probeError={probeError} onReturnToReview={probe ? () => moveFlow('probe-succeeded') : undefined} onContinueUnverified={() => moveFlow('continue-unverified')} ready={deps.ready}/>
        }
      </section>}
      {view === 'downloads' && <section className="dl-downloads-view" aria-labelledby="dl-downloads-title">
        <header className="dl-page-heading dl-downloads-heading"><div><p className="dl-kicker">DOWNLOADS <i>·</i> LIVE TASKS</p><h1 id="dl-downloads-title" tabIndex={-1}>Your downloads</h1><p>Track each item from the queue to the file on disk.</p></div><button className="dl-button" onClick={startNewDraft}><ArrowLeft size={14}/> New download</button></header>
        <label className="dl-queue-search">Search downloads <input type="search" value={queueFilter} onChange={(event) => setQueueFilter(event.target.value)} placeholder="Title, source or status"/></label>
        <div className="dl-download-groups">
          {queueSection('In progress', 'Queued and running items', activeTasks, 'No downloads are running.')}
          {queueSection('Ready', 'Completed files', readyTasks, 'Finished files will appear here.')}
          {queueSection('Needs attention', 'Failed, cancelled or interrupted items', attentionTasks, 'Nothing needs attention.')}
        </div>
        <details className="dl-settings dl-settings--downloads"><summary>Queue settings <span>{settings ? `Active limit ${settings.max_concurrent}` : 'Loading setting'}</span></summary><div className="dl-settings__body"><label htmlFor="dl-concurrency">Maximum simultaneous downloads</label><div><input id="dl-concurrency" aria-label="Maximum concurrent downloads" type="number" min="1" value={settingDraft} onChange={(event) => setSettingDraft(event.target.value)}/><button onClick={() => void saveSettings()} disabled={!settingDraft || Number(settingDraft) < 1}>Save limit</button></div>{settingsMessage && <small role="status">{settingsMessage}</small>}</div></details>
      </section>}
      {view === 'utilities' && <section className="dl-utilities-view" aria-labelledby="dl-utilities-title">
        <header className="dl-page-heading"><p className="dl-kicker">UTILITIES <i>·</i> 04 HOSTED TOOLS</p><h1 id="dl-utilities-title" tabIndex={-1}>Prepare a source</h1><p>Resolve a link or select a format. Separate subtitle and thumbnail helpers are not yet available.</p></header>
        <div className="dl-utility-list">{DOWNLOADER_HELPERS.map(([id, title], index) => <section className="dl-utility" key={id}><header><span>{String(index + 1).padStart(2, '0')}</span><div><h2>{title}</h2><code>{id}</code></div></header><Helper id={id} title={title}/></section>)}</div>
      </section>}
    </div>
    <aside className="dl-dependencies"><div className="dl-media-size">{(() => { const media = deps.data?.deps.find((entry) => entry.dep_id === 'conda.media'); if (!media) return null; const bytes = depDisplayBytes(media); return <span><strong>conda.media</strong> · {bytes.bytes === null ? 'size unknown' : `${formatBytes(bytes.bytes)} ${bytes.measured ? 'measured' : 'catalog estimate'}`}</span> })()}</div><DependencyGate toolId={ID} state={deps} accent="#0A7C7C"/></aside>
  </main>
}
