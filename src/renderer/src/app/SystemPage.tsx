import type { ComputeUnit } from '@shared/config'
import type { BenchResult, BenchStat, BenchStatus } from '@shared/api'
import { useCallback, useEffect, useMemo, useRef, useState } from 'react'
import { Activity, AlertTriangle, Cpu, Gauge, HardDrive, Play, RefreshCw, Square, Terminal, Zap } from 'lucide-react'
import { api } from '@/lib/api'
import { cn, formatBytes, formatDuration, formatNumber } from '@/lib/utils'
import { Badge } from '@/components/ui/badge'
import { Button } from '@/components/ui/button'
import { useServerStore } from '@/stores/serverStore'
import { useModelsStore } from '@/stores/modelsStore'
import { hasQairtLoadFailure } from '@shared/modelSelect'

interface SystemStats {
  ts: number
  cpuPercent: number | null
  memUsedBytes: number
  memTotalBytes: number
  npuPercent: number | null
  npuCounterName: string | null
  gpuPercent: number | null
  geniex: { pid: number; workingSetBytes: number; cpuSeconds: number } | null
  cores: number
}

interface TelemetryRow {
  ts: number
  model: string | null
  compute: string | null
  ttft_ms: number | null
  total_ms: number | null
  prompt_tokens: number | null
  completion_tokens: number | null
  tokens_per_second: number | null
  /** Server-measured prefill speed (GenieX ≥ 0.7.1); null on older CLIs and on rows written before Studio 0.4. */
  prefill_tokens_per_second: number | null
  load_ms: number | null
  finish_reason: string | null
}

interface ByModel {
  model: string
  compute: string | null
  n: number
  avg_tps: number | null
  avg_prefill_tps: number | null
  avg_ttft: number | null
  last_ts: number
}

function Sparkline({ values, max, className }: { values: number[]; max?: number; className?: string }): React.JSX.Element {
  const w = 160
  const h = 36
  const m = max ?? Math.max(1, ...values)
  const pts = values.map((v, i) => `${(i / Math.max(1, values.length - 1)) * w},${h - (Math.min(v, m) / m) * (h - 2) - 1}`).join(' ')
  return (
    <svg width={w} height={h} viewBox={`0 0 ${w} ${h}`} className={cn('overflow-visible', className)} aria-hidden>
      <polyline points={pts} fill="none" stroke="currentColor" strokeWidth="1.5" strokeLinejoin="round" strokeLinecap="round" />
    </svg>
  )
}

function StatTile({ icon: Icon, label, value, unit, sub, series, tone }: { icon: React.ComponentType<{ className?: string }>; label: string; value: string; unit?: string; sub?: string; series?: number[]; tone?: string }): React.JSX.Element {
  return (
    <div className="flex flex-col gap-2 rounded-md bg-surface-2 p-4 hairline-subtle">
      <div className="flex items-center gap-2 metadata-md text-text-secondary">
        <Icon className="size-3.5" /> {label}
      </div>
      <div className="flex items-baseline gap-1">
        <span className={cn('heading-lg tabular-nums text-text-primary', tone)}>{value}</span>
        {unit && <span className="text-sm text-text-secondary">{unit}</span>}
      </div>
      {series && series.length > 1 && <Sparkline values={series} max={100} className="text-accent-brand" />}
      {sub && <div className="text-xs text-text-disabled">{sub}</div>}
    </div>
  )
}


/**
 * Forgetting the crash history re-arms models that took the runtime down, so it asks twice. A GenieX CLI update
 * already forgets it automatically (records are scoped to the CLI version); this is for driver updates.
 */
function ClearCrashesButton({ onCleared }: { onCleared: () => void }): React.JSX.Element {
  const [armed, setArmed] = useState(false)
  useEffect(() => {
    if (!armed) return
    const t = setTimeout(() => setArmed(false), 10_000)
    return () => clearTimeout(t)
  }, [armed])
  if (!armed)
    return (
      <Button size="xs" variant="secondary" onClick={() => setArmed(true)}>
        Clear after driver update
      </Button>
    )
  return (
    <span className="flex items-center gap-1.5">
      <span className="text-text-secondary">Only if the driver changed — these models will be auto-selectable again.</span>
      <Button size="xs" variant="destructive" onClick={() => void api('/api/genie/crashes/clear', { method: 'POST', json: {} }).then(() => { setArmed(false); onCleared() })}>
        Clear history
      </Button>
      <Button size="xs" variant="ghost" onClick={() => setArmed(false)}>
        Cancel
      </Button>
    </span>
  )
}

function Stdev({ s, unit = '' }: { s: BenchStat; unit?: string }): React.JSX.Element | null {
  if (s.stdev == null || s.median == null) return null
  return <span className="ml-1 text-text-disabled">± {formatNumber(s.stdev, s.median < 10 ? 2 : s.median < 100 ? 1 : 0)}{unit}</span>
}

export function SystemPage(): React.JSX.Element {
  const genie = useServerStore((s) => s.genie)
  const studio = useServerStore((s) => s.studio)
  const start = useServerStore((s) => s.start)
  const stop = useServerStore((s) => s.stop)
  const restart = useServerStore((s) => s.restart)
  const refresh = useServerStore((s) => s.refresh)
  const installed = useModelsStore((s) => s.installed)
  const refreshModels = useModelsStore((s) => s.refresh)
  const [stats, setStats] = useState<SystemStats | null>(null)
  const [history, setHistory] = useState<SystemStats[]>([])
  const [tele, setTele] = useState<{ recent: TelemetryRow[]; byModel: ByModel[] } | null>(null)
  const [logs, setLogs] = useState<{ ts: number; stream: string; line: string }[]>([])
  const [busy, setBusy] = useState<string | null>(null)
  const [bench, setBench] = useState<{ model: string; compute: string; running: boolean; result: Record<string, unknown> | null }>({ model: '', compute: 'npu', running: false, result: null })
  const [gb, setGb] = useState<{ status: BenchStatus | null; model: string; device: ComputeUnit; promptTokens: number; genTokens: number; repetitions: number; specType: string; running: boolean; installing: boolean; error: string | null; results: BenchResult[] }>({ status: null, model: '', device: 'npu', promptTokens: 512, genTokens: 128, repetitions: 5, specType: '', running: false, installing: false, error: null, results: [] })
  const refreshBench = useCallback(() => api<BenchStatus>('/api/system/bench').then((status) => setGb((g) => ({ ...g, status }))).catch(() => {}), [])
  useEffect(() => {
    void refreshBench()
  }, [refreshBench])
  const installBench = async (): Promise<void> => {
    setGb((g) => ({ ...g, installing: true, error: null }))
    try {
      const status = await api<BenchStatus>('/api/system/bench/install', { method: 'POST', timeoutMs: 15 * 60_000 })
      setGb((g) => ({ ...g, status }))
    } catch (err) {
      setGb((g) => ({ ...g, error: err instanceof Error ? err.message : String(err) }))
    } finally {
      setGb((g) => ({ ...g, installing: false }))
    }
  }
  const runGb = async (): Promise<void> => {
    const model = gb.model || installed[0]?.requestIds[0]
    if (!model) return
    setGb((g) => ({ ...g, running: true, error: null }))
    try {
      const r = await api<BenchResult>('/api/system/bench/run', { method: 'POST', timeoutMs: 25 * 60_000, json: { model, device: gb.device, promptTokens: gb.promptTokens, genTokens: gb.genTokens, repetitions: gb.repetitions, specType: gb.specType || null } })
      setGb((g) => ({ ...g, results: [r, ...g.results].slice(0, 12) }))
      void api<{ recent: TelemetryRow[]; byModel: ByModel[] }>('/api/system/telemetry').then(setTele).catch(() => {})
    } catch (err) {
      setGb((g) => ({ ...g, error: err instanceof Error ? err.message : String(err) }))
    } finally {
      setGb((g) => ({ ...g, running: false }))
    }
  }
  const logRef = useRef<HTMLDivElement>(null)

  useEffect(() => {
    void refresh()
    void refreshModels()
    const es = new EventSource('/api/system/stats-events')
    es.addEventListener('stats', (e) => {
      const s = JSON.parse((e as MessageEvent).data) as SystemStats
      setStats(s)
      setHistory((h) => [...h.slice(-59), s])
    })
    const ge = new EventSource('/api/genie/events')
    ge.addEventListener('log', (e) => setLogs((l) => [...l.slice(-499), JSON.parse((e as MessageEvent).data)]))
    ge.addEventListener('status', () => void refresh())
    void api<{ lines: { ts: number; stream: string; line: string }[] }>('/api/genie/logs?limit=200').then((r) => setLogs(r.lines))
    const loadTele = (): void => void api<{ recent: TelemetryRow[]; byModel: ByModel[] }>('/api/system/telemetry').then(setTele).catch(() => {})
    loadTele()
    const t = setInterval(loadTele, 10_000)
    return () => {
      es.close()
      ge.close()
      clearInterval(t)
    }
  }, [refresh, refreshModels])

  useEffect(() => {
    const el = logRef.current
    if (el) el.scrollTop = el.scrollHeight
  }, [logs.length])

  const act = useCallback(async (name: string, fn: () => Promise<void>) => {
    setBusy(name)
    try {
      await fn()
    } finally {
      setBusy(null)
    }
  }, [])

  const cpuSeries = useMemo(() => history.map((h) => h.cpuPercent ?? 0), [history])
  const npuSeries = useMemo(() => history.map((h) => h.npuPercent ?? 0), [history])
  const tpsSeries = useMemo(() => (tele?.recent ?? []).slice(0, 40).reverse().map((r) => r.tokens_per_second ?? 0), [tele])
  const state = genie?.state ?? 'unknown'
  // GET /status (GenieX ≥ 0.9.3): the server's own account of what is loaded; null on older CLIs.
  const liveModel = genie?.server.supported ? (genie.server.models[0] ?? null) : null
  // From GenieX 0.10.0 /status also reports the server's own uptime, keep-alive and version — the truth for an
  // attached (external) server, whose start time and flags Studio does not know.
  const live = genie?.server.supported ? genie.server : null
  const uptime = live?.uptimeSeconds != null ? live.uptimeSeconds * 1000 : genie?.startedAt ? Date.now() - genie.startedAt : null
  const keepaliveSeconds = live?.keepaliveSeconds ?? genie?.settings.keepaliveSeconds
  const serverVersion = live?.version && live.version.replace(/^v/, '') !== genie?.cliVersion?.replace(/^v/, '') ? live.version : null
  const qairtBlocked = hasQairtLoadFailure(genie?.crashedModels)

  const runBench = async (): Promise<void> => {
    const model = bench.model || installed[0]?.requestIds[0]
    if (!model) return
    setBench((b) => ({ ...b, running: true, result: null }))
    try {
      const r = await api<Record<string, unknown>>('/api/system/benchmark', { method: 'POST', json: { model, compute: installed.find((m) => m.requestIds.includes(model))?.runtime === 'qairt' ? undefined : bench.compute, tokens: 256 }, timeoutMs: 600_000 })
      setBench((b) => ({ ...b, running: false, result: r }))
    } catch (err) {
      setBench((b) => ({ ...b, running: false, result: { error: err instanceof Error ? err.message : String(err) } }))
    }
  }

  return (
    <div className="mx-auto flex w-full max-w-6xl flex-col gap-4 overflow-y-auto p-4">
      {/* Server card */}
      <div className="rounded-md bg-surface-2 p-4 hairline-subtle">
        <div className="flex flex-wrap items-center gap-3">
          <span className={cn('job-dot', state === 'running' ? (genie?.busy ? 'bg-job-running' : 'bg-positive') : state === 'starting' || state === 'stopping' ? 'bg-job-initializing animate-pulse' : state === 'error' ? 'bg-negative' : 'bg-fg-disabled')} />
          <div className="min-w-0 flex-1">
            <div className="flex flex-wrap items-center gap-2">
              <span className="heading-xs text-text-primary">GenieX server</span>
              <Badge variant={state === 'running' ? 'positive' : state === 'error' ? 'negative' : 'neutral'}>{state}</Badge>
              {genie?.managed === false && state === 'running' && <Badge variant="outline">external</Badge>}
              {genie?.busy && <Badge variant="running">generating</Badge>}
              {genie && genie.queueDepth > 0 && <Badge variant="pending">{genie.queueDepth} queued</Badge>}
            </div>
            <div className="mt-1 flex flex-wrap gap-x-4 gap-y-1 text-xs text-text-secondary">
              <span className="font-mono">{genie?.url}</span>
              {genie?.pid && <span>pid {genie.pid}</span>}
              {uptime != null && state === 'running' && <span>up {formatDuration(uptime)}</span>}
              {genie?.cliVersion && <span>GenieX {genie.cliVersion}</span>}
              {serverVersion && <span title="Version reported by the running server's GET /status; it differs from the CLI Studio detected">server {serverVersion}</span>}
              {genie?.qairtVersion && <span>QAIRT {genie.qairtVersion}</span>}
              {genie?.llamaCppHash && <span>llama.cpp {genie.llamaCppHash}</span>}
              {genie?.chipset && <span>{genie.chipset}</span>}
              {studio && (
                <span>
                  Studio {studio.version} · Electron {studio.electron ?? '—'} · Node {studio.node} · {studio.arch}
                </span>
              )}
            </div>
            {genie?.lastError && state !== 'running' && <div className="mt-1 text-xs text-negative">{genie.lastError}</div>}
            {genie?.residentModel && (
              <div className="mt-1 text-xs text-text-secondary">
                Resident model: <span className="font-mono text-text-primary">{genie.residentModel}</span>
                {liveModel ? (
                  <>
                    {liveModel.device && <span> · {liveModel.device}</span>}
                    <span> · {liveModel.state}</span>
                    {liveModel.state === 'idle' && liveModel.idleSeconds != null && <span> for {formatDuration(liveModel.idleSeconds * 1000)}</span>}
                    {liveModel.loadedAt && <span> · loaded {formatDuration(Date.now() - liveModel.loadedAt)} ago</span>}
                    <span> · unloads after {keepaliveSeconds}s idle</span>
                  </>
                ) : (
                  <>
                    {genie.residentSince && <span> · since {formatDuration(Date.now() - genie.residentSince)} ago</span>}
                    <span> · unloads after {keepaliveSeconds}s idle</span>
                  </>
                )}
              </div>
            )}
            {!genie?.residentModel && state === 'running' && genie?.server.supported && <div className="mt-1 text-xs text-text-secondary">No model loaded (the server reports an empty model list; the next chat message loads one).</div>}
            {state === 'running' && genie?.server.supported !== null && (
              <div className="mt-1 text-xs text-text-disabled">{genie?.server.supported ? 'Live model status from GET /status.' : 'This GenieX has no GET /status (added in 0.9.3): the resident model is inferred from Studio requests.'}</div>
            )}
          </div>
          <div className="flex items-center gap-1">
            {state !== 'running' ? (
              <Button variant="primary" size="sm" disabled={!!busy || !genie?.cliFound} onClick={() => void act('start', start)}>
                <Play className="size-3.5" /> {busy === 'start' ? 'Starting…' : 'Start'}
              </Button>
            ) : (
              <>
                <Button variant="secondary" size="sm" disabled={!!busy} onClick={() => void act('restart', restart)}>
                  <RefreshCw className={cn('size-3.5', busy === 'restart' && 'animate-spin')} /> Restart
                </Button>
                <Button variant="ghost" size="sm" disabled={!!busy} onClick={() => void act('stop', stop)}>
                  <Square className="size-3.5" /> Stop
                </Button>
              </>
            )}
          </div>
        </div>
        {!genie?.cliFound && (
          <div className="mt-3 flex items-start gap-2 rounded-md bg-warning-soft px-3 py-2 text-xs text-warning">
            <AlertTriangle className="mt-0.5 size-3.5 shrink-0" />
            GenieX CLI was not found. Install it from geniex.aihub.qualcomm.com or set the path in Settings → GenieX server.
          </div>
        )}
        {genie && Object.keys(genie.crashedModels).length > 0 && (
          <div className="mt-3 rounded-md bg-warning-soft px-3 py-2 text-xs text-warning">
            <div className="flex items-center gap-1.5 font-medium">
              <AlertTriangle className="size-3.5" /> Models that cannot run on this device under GenieX {genie.cliVersion ?? '?'}
            </div>
            <ul className="mt-1 list-disc pl-5">
              {Object.entries(genie.crashedModels).map(([name, c]) => (
                <li key={name}>
                  <span className="font-mono">{name}</span> —{' '}
                  {c.kind === 'load_failure' ? `load refused ${c.count}× ("Model loading failed", SDK ${c.code})` : `crashed the runtime ${c.count}× (exit ${c.code})`} under GenieX {c.cliVersion ?? '?'}.
                </li>
              ))}
            </ul>
            {qairtBlocked && (
              <p className="mt-2 text-text-secondary">
                An AI Hub QAIRT bundle failed to load: those bundles are compiled for QAIRT 2.45 and GenieX {genie.cliVersion ?? '0.9.x'} ships QAIRT {genie.qairtVersion ?? '2.50'}, which cannot open them on this NPU driver. Every <span className="font-mono">qualcomm/*</span> model is therefore left out of auto-selection and the AI Hub tab is marked. Update the Qualcomm NPU driver (Qualcomm Software Center → Qualcomm_HND) and clear the history below, or stay on GGUF Q4_0 models, which run on the NPU normally.
              </p>
            )}
            <div className="mt-2 flex flex-wrap items-center gap-2">
              <span className="text-text-secondary">Remembered across restarts — new chats never auto-select these. You can still pick one by hand. Forgotten automatically when the GenieX CLI is updated.</span>
              <ClearCrashesButton onCleared={refresh} />
            </div>
          </div>
        )}
      </div>

      {/* Stat tiles */}
      <div className="grid grid-cols-2 gap-3 md:grid-cols-4">
        <StatTile icon={Zap} label="Hexagon NPU" value={stats?.npuPercent != null ? formatNumber(stats.npuPercent, 0) : '—'} unit={stats?.npuPercent != null ? '%' : undefined} series={npuSeries} sub={stats?.npuCounterName ? 'Windows NPU Engine counter' : 'No NPU utilisation counter exposed by this driver — watch tok/s instead'} />
        <StatTile icon={Cpu} label="CPU" value={stats?.cpuPercent != null ? formatNumber(stats.cpuPercent, 0) : '—'} unit="%" series={cpuSeries} sub={stats ? `${stats.cores} cores` : undefined} />
        <StatTile icon={HardDrive} label="Memory" value={stats ? formatBytes(stats.memUsedBytes, 1) : '—'} sub={stats ? `of ${formatBytes(stats.memTotalBytes, 0)} · geniex ${stats.geniex ? formatBytes(stats.geniex.workingSetBytes, 1) : '—'}` : undefined} />
        <StatTile icon={Gauge} label="Last decode speed" value={tele?.recent?.[0]?.tokens_per_second != null ? formatNumber(tele.recent[0].tokens_per_second, 1) : '—'} unit="tok/s" series={tpsSeries.length > 1 ? tpsSeries.map((v) => (v / Math.max(1, ...tpsSeries)) * 100) : undefined} sub={tele?.recent?.[0]?.model ? `${tele.recent[0].model.split('/').pop()} · TTFT ${formatDuration(tele.recent[0].ttft_ms)}${tele.recent[0].prefill_tokens_per_second != null ? ` · prefill ${formatNumber(tele.recent[0].prefill_tokens_per_second, 0)} tok/s` : ''}` : 'Send a message to record telemetry'} />
      </div>

      <div className="grid grid-cols-1 gap-3 lg:grid-cols-2">
        {/* Per-model performance */}
        <div className="rounded-md bg-surface-2 p-4 hairline-subtle">
          <div className="mb-2 flex items-center gap-2 metadata-md text-text-secondary">
            <Activity className="size-3.5" /> Performance by model
          </div>
          {!tele?.byModel?.length && <div className="text-sm text-text-secondary">No measurements yet.</div>}
          <table className="w-full text-sm">
            <tbody>
              {tele?.byModel?.map((r) => (
                <tr key={`${r.model}-${r.compute}`} className="hairline-b last:border-b-0">
                  <td className="py-1.5 pr-2">
                    <div className="truncate font-medium text-text-primary">{r.model.split('/').pop()}</div>
                    <div className="text-xs text-text-secondary">{r.compute?.toUpperCase() ?? 'NPU'} · {r.n} runs</div>
                  </td>
                  <td className="py-1.5 text-right tabular-nums">
                    <div className="text-text-primary">{formatNumber(r.avg_tps ?? 0, 1)} tok/s</div>
                    <div className="text-xs text-text-secondary">
                      TTFT {formatDuration(r.avg_ttft)}
                      {r.avg_prefill_tps != null && <span title="Average prefill speed reported by the GenieX server"> · prefill {formatNumber(r.avg_prefill_tps, 0)} tok/s</span>}
                    </div>
                  </td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>

        {/* geniex-bench */}
        <div className="rounded-md bg-surface-2 p-4 hairline-subtle">
          <div className="mb-2 flex items-center gap-2 metadata-md text-text-secondary">
            <Gauge className="size-3.5" /> geniex-bench
            {gb.status?.version && <span className="ml-auto text-text-disabled">{gb.status.version}</span>}
          </div>
          {!gb.status?.installed ? (
            <div className="flex flex-col gap-2">
              <p className="text-xs text-text-secondary">Qualcomm's standalone benchmark: a fixed random-token prefill and N measured generations, reported as median ± stdev for TTFT, prefill and decode speed — comparable to published numbers. Uses the models already in the GenieX cache.</p>
              <div className="flex items-center gap-2">
                <Button size="sm" variant="primary" disabled={gb.installing} onClick={() => void installBench()}>
                  {gb.installing ? 'Downloading…' : 'Download geniex-bench (~85 MB)'}
                </Button>
                <span className="text-xs text-text-disabled">from qaihub-public-assets.s3.us-west-2.amazonaws.com</span>
              </div>
            </div>
          ) : (
            <>
              <div className="flex flex-wrap items-center gap-2">
                <select value={gb.model || installed[0]?.requestIds[0] || ''} onChange={(e) => setGb((g) => ({ ...g, model: e.target.value }))} className="h-8 max-w-64 rounded-sm bg-surface-1 px-2 text-sm hairline outline-none">
                  {installed.flatMap((m) => m.requestIds).map((id) => (
                    <option key={id} value={id}>
                      {id}
                    </option>
                  ))}
                </select>
                <select value={gb.device} onChange={(e) => setGb((g) => ({ ...g, device: e.target.value as ComputeUnit }))} className="h-8 rounded-sm bg-surface-1 px-2 text-sm hairline outline-none" title="Compute unit (GGUF only; QAIRT bundles always run on the NPU)">
                  {['npu', 'hybrid', 'gpu', 'cpu'].map((c) => (
                    <option key={c} value={c}>
                      {c.toUpperCase()}
                    </option>
                  ))}
                </select>
                <select value={gb.specType} onChange={(e) => setGb((g) => ({ ...g, specType: e.target.value }))} className="h-8 rounded-sm bg-surface-1 px-2 text-sm hairline outline-none" title="Speculative decoding (GGUF only)">
                  <option value="">no speculation</option>
                  <option value="ngram-cache">ngram-cache</option>
                  <option value="ngram-simple">ngram-simple</option>
                  <option value="ngram-map-k4v">ngram-map-k4v</option>
                </select>
                <label className="flex items-center gap-1 text-xs text-text-secondary">
                  pp <input type="number" min={16} max={8192} step={64} value={gb.promptTokens} onChange={(e) => setGb((g) => ({ ...g, promptTokens: Number(e.target.value) || 512 }))} className="h-8 w-20 rounded-sm bg-surface-1 px-2 text-sm tabular-nums hairline outline-none" title="Prefill tokens" />
                </label>
                <label className="flex items-center gap-1 text-xs text-text-secondary">
                  tg <input type="number" min={8} max={2048} step={32} value={gb.genTokens} onChange={(e) => setGb((g) => ({ ...g, genTokens: Number(e.target.value) || 128 }))} className="h-8 w-20 rounded-sm bg-surface-1 px-2 text-sm tabular-nums hairline outline-none" title="Generated tokens" />
                </label>
                <label className="flex items-center gap-1 text-xs text-text-secondary">
                  × <input type="number" min={1} max={20} value={gb.repetitions} onChange={(e) => setGb((g) => ({ ...g, repetitions: Number(e.target.value) || 5 }))} className="h-8 w-14 rounded-sm bg-surface-1 px-2 text-sm tabular-nums hairline outline-none" title="Measured repetitions (plus 1 warm-up)" />
                </label>
                <Button size="sm" variant="primary" disabled={gb.running || !installed.length} onClick={() => void runGb()}>
                  {gb.running ? 'Running…' : 'Run'}
                </Button>
              </div>
              {gb.error && <div className="mt-2 text-xs text-negative">{gb.error}</div>}
              {gb.results.length > 0 && (
                <table className="mt-3 w-full text-xs">
                  <thead className="text-left metadata-sm text-text-secondary">
                    <tr>
                      <th className="py-1 pr-2 font-normal">Model</th>
                      <th className="py-1 pr-2 font-normal">Device</th>
                      <th className="py-1 pr-2 text-right font-normal">TTFT</th>
                      <th className="py-1 pr-2 text-right font-normal">Prefill tok/s</th>
                      <th className="py-1 pr-2 text-right font-normal">Decode tok/s</th>
                      <th className="py-1 text-right font-normal">pp / tg</th>
                    </tr>
                  </thead>
                  <tbody className="tabular-nums text-text-primary">
                    {gb.results.map((r) => (
                      <tr key={r.at} className="border-t border-border-subtle">
                        <td className="max-w-56 truncate py-1 pr-2" title={r.model}>
                          {r.model.split('/').pop()}
                          {r.specType ? <span className="ml-1 text-text-disabled">{r.specType}</span> : null}
                        </td>
                        <td className="py-1 pr-2 text-text-secondary">{r.device}</td>
                        <td className="py-1 pr-2 text-right">{r.ttftMs.median != null ? `${formatNumber(r.ttftMs.median, 0)} ms` : '—'}<Stdev s={r.ttftMs} unit=" ms" /></td>
                        <td className="py-1 pr-2 text-right">{r.prefillTps.median != null ? formatNumber(r.prefillTps.median, 0) : '—'}<Stdev s={r.prefillTps} /></td>
                        <td className="py-1 pr-2 text-right">{r.decodeTps.median != null ? formatNumber(r.decodeTps.median, 1) : '—'}<Stdev s={r.decodeTps} /></td>
                        <td className="py-1 text-right text-text-secondary">{r.promptTokens} / {r.genTokens} ×{r.repetitions}</td>
                      </tr>
                    ))}
                  </tbody>
                </table>
              )}
            </>
          )}
        </div>

        {/* Quick in-server benchmark */}
        <div className="rounded-md bg-surface-2 p-4 hairline-subtle">
          <div className="mb-2 flex items-center gap-2 metadata-md text-text-secondary">
            <Gauge className="size-3.5" /> Quick chat benchmark
          </div>
          <p className="mb-3 text-xs text-text-secondary">Sends one real prompt through the running server and reports load time, TTFT and decode speed as a chat would see them.</p>
          <div className="flex flex-wrap items-center gap-2">
            <select value={bench.model || installed[0]?.requestIds[0] || ''} onChange={(e) => setBench((b) => ({ ...b, model: e.target.value }))} className="h-8 max-w-64 rounded-sm bg-surface-1 px-2 text-sm hairline outline-none">
              {installed.flatMap((m) => m.requestIds).map((id) => (
                <option key={id} value={id}>
                  {id}
                </option>
              ))}
            </select>
            <select value={bench.compute} onChange={(e) => setBench((b) => ({ ...b, compute: e.target.value }))} className="h-8 rounded-sm bg-surface-1 px-2 text-sm hairline outline-none">
              {['npu', 'hybrid', 'gpu', 'cpu'].map((c) => (
                <option key={c} value={c}>
                  {c.toUpperCase()}
                </option>
              ))}
            </select>
            <Button size="sm" variant="primary" disabled={bench.running || !installed.length} onClick={() => void runBench()}>
              {bench.running ? 'Running…' : 'Run'}
            </Button>
          </div>
          {bench.result && (
            <div className="mt-3 grid grid-cols-3 gap-2 text-sm">
              {'error' in bench.result && bench.result.error ? (
                <div className="col-span-3 text-negative">{String(bench.result.error)}</div>
              ) : (
                <>
                  <div className="rounded-sm bg-surface-1 p-2 hairline-subtle">
                    <div className="metadata-sm text-text-secondary">Decode</div>
                    <div className="tabular-nums text-text-primary">{formatNumber(bench.result.tokensPerSecond as number, 1)} tok/s</div>
                  </div>
                  <div className="rounded-sm bg-surface-1 p-2 hairline-subtle">
                    <div className="metadata-sm text-text-secondary">TTFT</div>
                    <div className="tabular-nums text-text-primary">{formatDuration(bench.result.ttftMs as number)}</div>
                  </div>
                  <div className="rounded-sm bg-surface-1 p-2 hairline-subtle">
                    <div className="metadata-sm text-text-secondary">Load</div>
                    <div className="tabular-nums text-text-primary">{formatDuration(bench.result.loadMs as number)}</div>
                  </div>
                </>
              )}
            </div>
          )}
        </div>
      </div>

      {/* Logs */}
      <div className="rounded-md bg-surface-2 hairline-subtle">
        <div className="flex h-9 items-center gap-2 px-3 hairline-b metadata-md text-text-secondary">
          <Terminal className="size-3.5" /> Server log
          <span className="ml-auto text-text-disabled">{logs.length} lines</span>
        </div>
        <div ref={logRef} className="h-64 overflow-auto p-2 code-xs">
          {logs.map((l, i) => (
            <div key={i} className={cn('whitespace-pre-wrap break-all', l.stream === 'studio' ? 'text-accent-brand' : l.stream === 'stderr' ? 'text-warning' : 'text-text-secondary')}>
              <span className="text-text-disabled">{new Date(l.ts).toLocaleTimeString()} </span>
              {l.line}
            </div>
          ))}
        </div>
      </div>
    </div>
  )
}
