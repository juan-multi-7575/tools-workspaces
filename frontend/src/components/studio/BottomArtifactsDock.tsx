import { useState, useEffect, useCallback, useRef } from 'react'
import {
  Package,
  FileTerminal,
  Video,
  Captions,
  Music,
  FileText,
  Download,
  Trash2,
  Play,
  ChevronDown,
  ChevronUp,
  RefreshCw,
} from 'lucide-react'
import { api, type WorkspaceMediaResponse, type Run } from '../../lib/api'
import { useEscapeToClose } from '../../hooks/useEscapeToClose'

export default function BottomArtifactsDock({
  workspaceId,
  onPreviewArtifact,
  dockExpanded,
  onToggleExpand,
  refreshKey = 0,
}: {
  workspaceId: string
  onPreviewArtifact: (name: string, size: number, previewUrl: string, downloadUrl: string) => void
  dockExpanded: boolean
  onToggleExpand: () => void
  refreshKey?: number
}) {
  const [mediaData, setMediaData] = useState<WorkspaceMediaResponse | null>(null)
  const [runs, setRuns] = useState<Run[]>([])
  const [tab, setTab] = useState<'packages' | 'files' | 'runs'>('packages')
  const [loading, setLoading] = useState(false)
  const [pendingDelete, setPendingDelete] = useState<{ kind: 'media' | 'run'; filename?: string; runId: string } | null>(null)
  const requestRef = useRef<AbortController | null>(null)

  const refresh = useCallback(() => {
    requestRef.current?.abort()
    const controller = new AbortController()
    requestRef.current = controller
    setLoading(true)
    Promise.all([
      api.listWorkspaceMedia(workspaceId, controller.signal),
      api.listRuns(workspaceId, controller.signal),
    ])
      .then(([mRes, rRes]) => {
        if (controller.signal.aborted) return
        setMediaData(mRes)
        setRuns(rRes.runs || [])
      })
      .catch(() => {})
      .finally(() => { if (!controller.signal.aborted) setLoading(false) })
    return controller
  }, [workspaceId])

  useEffect(() => {
    setMediaData(null)
    setRuns([])
  }, [workspaceId])

  useEffect(() => {
    const controller = refresh()
    return () => controller.abort()
  }, [refresh, refreshKey])

  const handleDeleteMedia = (filename: string, runId: string | undefined) => {
    if (!runId) return
    setPendingDelete({ kind: 'media', filename, runId })
  }

  const handleDeleteRun = (runId: string) => {
    setPendingDelete({ kind: 'run', runId })
  }

  const confirmDelete = async () => {
    if (!pendingDelete) return
    const { kind, filename, runId } = pendingDelete
    setPendingDelete(null)
    try {
      if (kind === 'media' && filename) {
        await api.deleteArtifact(workspaceId, runId, filename)
      } else {
        await api.deleteRun(workspaceId, runId)
      }
      refresh()
    } catch {
      /* keep the dock usable; the next refresh surfaces the failure */
    }
  }

  // The dock is the only thing between the user and the workbench, so it
  // collapses on Escape like the confirmations beside it do.
  useEscapeToClose(dockExpanded, onToggleExpand)

  return (
    <div className="border-t border-brand-sage bg-brand-cream-dark/80 flex flex-col shrink-0 transition-all">
      {/* Dock Bar Header */}
      <div className="px-4 py-2 flex items-center justify-between border-b border-brand-sage/40 bg-brand-cream-dark">
        <div className="flex items-center gap-3">
          <button
            onClick={onToggleExpand}
            /* WCAG 2.5.8 needs a 24px hit area. The bar's own height is set by
               the icon and the `text-xs` label, so the padding that reaches
               24px is backed out with an equal negative margin: the control
               grows for the pointer without growing the dock header. */
            aria-expanded={dockExpanded}
            aria-controls={dockExpanded ? 'artifacts-dock-body' : undefined}
            className="flex items-center gap-1.5 py-1 -my-1 text-xs font-bold text-brand-espresso hover:text-brand-caramel transition-colors"
          >
            <Package className="size-4 text-brand-caramel" />
            <span className="uppercase tracking-wider font-mono text-xs">
              Workspace Artifacts Dock
            </span>
            {dockExpanded ? (
              <ChevronDown className="size-3.5 text-brand-caramel-text" />
            ) : (
              <ChevronUp className="size-3.5 text-brand-caramel-text" />
            )}
          </button>

          {/* Tab buttons */}
          {dockExpanded && (
            <div className="inline-flex rounded-xl border border-brand-sage/60 bg-surface-white p-0.5 gap-0.5 text-xs font-bold">
              <button
                onClick={() => setTab('packages')}
                className={`px-2.5 py-1 rounded-lg transition-all ${
                  tab === 'packages'
                    ? 'bg-brand-caramel text-brand-cream-light shadow-2xs'
                    : 'text-brand-espresso hover:bg-brand-cream-dark'
                }`}
              >
                Packages ({mediaData?.packages?.length || 0})
              </button>
              <button
                onClick={() => setTab('files')}
                className={`px-2.5 py-1 rounded-lg transition-all ${
                  tab === 'files'
                    ? 'bg-brand-caramel text-brand-cream-light shadow-2xs'
                    : 'text-brand-espresso hover:bg-brand-cream-dark'
                }`}
              >
                All Files ({mediaData?.all_files?.length || 0})
              </button>
              <button
                onClick={() => setTab('runs')}
                className={`px-2.5 py-1 rounded-lg transition-all ${
                  tab === 'runs'
                    ? 'bg-brand-caramel text-brand-cream-light shadow-2xs'
                    : 'text-brand-espresso hover:bg-brand-cream-dark'
                }`}
              >
                Execution Runs ({runs.length})
              </button>
            </div>
          )}
        </div>

        <div className="flex items-center gap-2">
          <button
            onClick={() => refresh()}
            disabled={loading}
            title="Refresh artifacts"
            aria-label="Refresh artifacts"
            /* p-1.5 with a matching negative margin keeps the original 20px
               footprint while giving the icon a 24px+ hit area. */
            className="p-1.5 -m-0.5 rounded-lg border border-brand-sage/60 bg-surface-white text-brand-espresso hover:bg-brand-cream-dark shadow-2xs transition-all active:scale-95 disabled:opacity-40"
          >
            <RefreshCw className={`size-3 text-brand-caramel ${loading ? 'animate-spin' : ''}`} />
          </button>
          <span className="font-mono text-xs text-brand-caramel-text">
            {mediaData?.total_files || 0} items stored
          </span>
        </div>
      </div>

      {/* Expanded Dock Body */}
      {dockExpanded && (
        <div id="artifacts-dock-body" className="h-52 overflow-y-auto p-3 bg-brand-cream/40">
          {tab === 'packages' && (
            <div className="grid grid-cols-1 md:grid-cols-2 lg:grid-cols-3 gap-3">
              {!mediaData?.packages || mediaData.packages.length === 0 ? (
                <div className="col-span-full py-8 text-center text-xs text-brand-caramel-text">
                  No media packages found. Run a pipeline to produce video + subtitle pairs.
                </div>
              ) : (
                mediaData.packages.map((pkg) => (
                  <div
                    key={pkg.title}
                    className="rounded-xl border border-brand-sage bg-surface-white p-2.5 shadow-2xs space-y-2"
                  >
                    <div className="flex items-center justify-between gap-1 border-b border-brand-sage/30 pb-1.5">
                      <div className="flex items-center gap-1.5 min-w-0">
                        <Video className="size-3.5 text-brand-caramel shrink-0" />
                        <span className="font-mono text-xs font-bold text-brand-espresso truncate" title={pkg.title}>
                          {pkg.title}
                        </span>
                      </div>
                      <span className="font-mono text-xs text-brand-caramel-text shrink-0">
                        {pkg.all_files.length} files
                      </span>
                    </div>

                    <div className="flex flex-wrap items-center gap-1">
                      {pkg.video && (
                        <button
                          onClick={() =>
                            onPreviewArtifact(
                              pkg.video!.name,
                              pkg.video!.size,
                              pkg.video!.preview_url,
                              pkg.video!.download_url,
                            )
                          }
                          className="inline-flex items-center gap-1 px-2 py-1 rounded-lg bg-brand-caramel text-brand-cream-light text-xs font-bold hover:bg-brand-caramel-hover"
                        >
                          <Play className="size-2.5 fill-current" /> Preview Video
                        </button>
                      )}
                      {pkg.subtitles?.map((s) => (
                        <button
                          key={s.name}
                          onClick={() =>
                            onPreviewArtifact(s.name, s.size, s.preview_url, s.download_url)
                          }
                          className="inline-flex items-center gap-1 px-1.5 py-0.5 rounded-lg border border-brand-sage bg-brand-cream-dark text-xs font-mono text-brand-espresso hover:bg-brand-sage/40"
                        >
                          <Captions className="size-2.5 text-brand-caramel" /> SRT
                        </button>
                      ))}
                    </div>
                  </div>
                ))
              )}
            </div>
          )}

          {tab === 'files' && (
            <div className="grid grid-cols-1 sm:grid-cols-2 md:grid-cols-3 lg:grid-cols-4 gap-2">
              {!mediaData?.all_files || mediaData.all_files.length === 0 ? (
                <div className="col-span-full py-8 text-center text-xs text-brand-caramel-text">
                  No individual media files found.
                </div>
              ) : (
                mediaData.all_files.map((file) => (
                  <div
                    key={file.name}
                    className="flex items-center justify-between p-2 rounded-xl border border-brand-sage bg-surface-white text-xs shadow-2xs gap-1.5"
                  >
                    <div className="flex items-center gap-1.5 min-w-0">
                      {file.category === 'video' && <Video className="size-3.5 text-brand-caramel shrink-0" />}
                      {file.category === 'audio' && <Music className="size-3.5 text-brand-caramel shrink-0" />}
                      {file.category === 'subtitle' && <Captions className="size-3.5 text-brand-caramel shrink-0" />}
                      {file.category === 'document' && <FileText className="size-3.5 text-brand-caramel shrink-0" />}
                      <span className="font-mono text-xs text-brand-espresso truncate" title={file.name}>
                        {file.name}
                      </span>
                    </div>

                    <div className="flex items-center gap-1 shrink-0">
                      <button
                        onClick={() =>
                          onPreviewArtifact(file.name, file.size, file.preview_url, file.download_url)
                        }
                        className="p-1 rounded-lg border border-brand-sage/60 hover:bg-brand-cream-dark text-brand-espresso"
                        title="Preview"
                      >
                        <Play className="size-2.5 fill-current" />
                      </button>
                      <a
                        href={file.download_url}
                        className="p-1 rounded-lg border border-brand-sage/60 hover:bg-brand-cream-dark text-brand-espresso"
                        title="Download"
                      >
                        <Download className="size-2.5" />
                      </a>
                      <button
                        onClick={() => handleDeleteMedia(file.name, file.run_id)}
                        className="p-1 rounded-lg border border-brand-sage/60 hover:bg-accent-contrast/10 text-brand-caramel-text hover:text-accent-contrast"
                        title="Delete"
                      >
                        <Trash2 className="size-2.5" />
                      </button>
                    </div>
                  </div>
                ))
              )}
            </div>
          )}

          {tab === 'runs' && (
            <div className="space-y-1.5">
              {runs.length === 0 ? (
                <div className="py-8 text-center text-xs text-brand-caramel-text">
                  No execution runs recorded in this workspace.
                </div>
              ) : (
                runs.map((r) => (
                  <div
                    key={r.id}
                    className="flex items-center justify-between p-2 rounded-xl border border-brand-sage bg-surface-white text-xs shadow-2xs"
                  >
                    <div className="flex items-center gap-2">
                      <FileTerminal className="size-3.5 text-brand-caramel" />
                      <span className="font-mono text-xs font-bold text-brand-espresso">{r.id}</span>
                      <span className="font-mono text-xs text-brand-caramel-text">
                        Tool: {r.tool_id} • Status: {r.status}
                      </span>
                    </div>
                    <button
                      onClick={() => handleDeleteRun(r.id)}
                      className="p-1 rounded-lg border border-brand-sage/60 hover:bg-accent-contrast/10 text-brand-caramel-text hover:text-accent-contrast"
                      title="Delete run"
                    >
                      <Trash2 className="size-2.5" />
                    </button>
                  </div>
                ))
              )}
            </div>
          )}
        </div>
      )}

      {/* Custom delete confirmation (replaces native confirm) */}
      {pendingDelete && (
        <div className="fixed inset-0 z-modal flex items-center justify-center bg-black/60 backdrop-blur-xs p-4">
          <div className="absolute inset-0" onClick={() => setPendingDelete(null)} />
          <div
            role="dialog"
            aria-modal="true"
            aria-labelledby="dock-delete-title"
            className="relative w-full max-w-md rounded-2xl border border-brand-sage bg-surface-white shadow-2xl overflow-hidden"
          >
            <div className="px-6 py-4 space-y-2">
              <h3 id="dock-delete-title" className="text-sm font-bold text-brand-espresso flex items-center gap-2">
                <Trash2 className="size-4 text-accent-contrast" />
                {pendingDelete.kind === 'run' ? 'Delete run?' : 'Delete media file?'}
              </h3>
              <p className="text-xs text-brand-caramel-text leading-relaxed">
                {pendingDelete.kind === 'run' ? (
                  <>
                    Delete run <span className="font-mono font-bold text-brand-espresso">“{pendingDelete.runId}”</span> and its artifacts? This cannot be undone.
                  </>
                ) : (
                  <>
                    Permanently delete media file <span className="font-mono font-bold text-brand-espresso">“{pendingDelete.filename}”</span>? This cannot be undone.
                  </>
                )}
              </p>
            </div>
            <div className="flex items-center justify-end gap-2 border-t border-brand-sage/40 bg-brand-cream-dark/50 px-6 py-3.5">
              <button
                onClick={() => setPendingDelete(null)}
                className="rounded-xl px-4 py-2 text-xs font-semibold text-brand-caramel-text hover:bg-brand-cream-dark transition-colors"
              >
                Cancel
              </button>
              <button
                onClick={confirmDelete}
                className="rounded-xl bg-accent-contrast px-4 py-2 text-xs font-bold text-brand-cream-light hover:bg-error-hover transition-all active:scale-95"
              >
                {pendingDelete.kind === 'run' ? 'Delete run' : 'Delete file'}
              </button>
            </div>
          </div>
        </div>
      )}
    </div>
  )
}
