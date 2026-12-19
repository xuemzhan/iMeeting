import { useCallback, useEffect, useMemo, useRef, useState } from 'react'
import { Play, Pause, Volume2, VolumeX } from 'lucide-react'
import { getToken, meetingApi } from '../api/client'
import type { AudioTrack } from '../api/types'
import {
  chooseAudioTrack,
  firstAudioTrack,
  nextAudioTrack,
  sortAudioTracks,
} from '../lib/audioTracks'
import { formatDuration } from '../store/session'

interface Props {
  meetingId: number
  tracks?: AudioTrack[]
  durationMs?: number
}

type SeekDetail = number | { ms: number; sessionId?: string }

const EMPTY_TRACKS: AudioTrack[] = []

function readSeekDetail(detail: unknown): { ms: number; sessionId?: string } | null {
  if (typeof detail === 'number') {
    return Number.isFinite(detail) ? { ms: detail } : null
  }
  if (detail && typeof detail === 'object') {
    const value = detail as { ms?: unknown; sessionId?: unknown }
    if (typeof value.ms === 'number' && Number.isFinite(value.ms)) {
      return {
        ms: value.ms,
        sessionId: typeof value.sessionId === 'string' ? value.sessionId : undefined,
      }
    }
  }
  return null
}

/**
 * 音频回放组件。
 *
 * 长会议刷新/重连会留下多段独立 WAV，全部音频相加可能有数小时：
 * - 不在页面打开时把整份录音读成 Blob，而是点到哪里才加载对应分段；
 * - 时间戳点击携带转写片段的 session_id，叠加重叠的会话也能播到正确录音；
 * - 一段播完自动接上时间轴上的下一段；
 * - 加载期间保留 audio 元素并立即给出反馈，不再丢失点击。
 */
export function AudioPlayer({
  meetingId,
  tracks: rawTracks = EMPTY_TRACKS,
  durationMs = 0,
}: Props) {
  const audioRef = useRef<HTMLAudioElement>(null)
  const [playing, setPlaying] = useState(false)
  const [currentMs, setCurrentMs] = useState(0)
  const [trackDurationMs, setTrackDurationMs] = useState(0)
  const [muted, setMuted] = useState(false)
  const [activeSessionId, setActiveSessionId] = useState<string | null>(null)
  const [loadingSessionId, setLoadingSessionId] = useState<string | null>(null)
  const [error, setError] = useState<string | null>(null)
  const [notice, setNotice] = useState<string | null>(null)

  const audioUrlRef = useRef<string | null>(null)
  const abortRef = useRef<AbortController | null>(null)
  const generationRef = useRef(0)
  const activeTrackRef = useRef<AudioTrack | null>(null)

  const tracks = useMemo(() => {
    if (rawTracks.length > 0) return sortAudioTracks(rawTracks)
    // 兼容还没有 audio_tracks 字段的旧后端：它只提供 meeting.audio_path。
    return [
      {
        session_id: '',
        start_ms: 0,
        duration_ms: Math.max(0, durationMs),
        segment_count: 0,
        is_primary: true,
      },
    ]
  }, [rawTracks, durationMs])
  const tracksRef = useRef(tracks)
  useEffect(() => {
    tracksRef.current = tracks
  }, [tracks])

  const activeTrack = useMemo(
    () =>
      activeSessionId === null
        ? null
        : tracks.find((track) => track.session_id === activeSessionId) ?? null,
    [activeSessionId, tracks],
  )
  const totalMs = useMemo(() => {
    let total = Math.max(0, durationMs)
    for (const track of tracks) {
      total = Math.max(total, track.start_ms + track.duration_ms)
    }
    if (activeTrack) {
      total = Math.max(total, activeTrack.start_ms + trackDurationMs)
    }
    return total
  }, [activeTrack, durationMs, trackDurationMs, tracks])

  useEffect(() => {
    const audio = audioRef.current
    return () => {
      generationRef.current += 1
      abortRef.current?.abort()
      audio?.pause()
      if (audioUrlRef.current) {
        URL.revokeObjectURL(audioUrlRef.current)
        audioUrlRef.current = null
      }
    }
  }, [])

  const playAudio = useCallback(async () => {
    const audio = audioRef.current
    if (!audio || !audio.src) return
    try {
      await audio.play()
      setNotice(null)
    } catch (err) {
      const name = err instanceof DOMException ? err.name : ''
      if (name === 'AbortError') return
      if (name === 'NotAllowedError') {
        // 浏览器认为用户激活已过期：已经定位好，按钮仍是暂停态，可再点一次播放。
        setPlaying(false)
        setNotice('已定位到所选位置；浏览器拦截了自动播放，请点击播放按钮。')
        return
      }
      setPlaying(false)
      setError(err instanceof Error ? `播放失败：${err.message}` : '播放失败')
    }
  }, [])

  const loadTrack = useCallback(
    async (track: AudioTrack, targetGlobalMs: number, autoplay: boolean) => {
      const audio = audioRef.current
      if (!audio) return
      const generation = generationRef.current + 1
      generationRef.current = generation
      abortRef.current?.abort()
      const controller = new AbortController()
      abortRef.current = controller
      audio.pause()
      setPlaying(false)
      setError(null)
      setNotice(null)
      setLoadingSessionId(track.session_id)

      try {
        const token = getToken()
        const res = await fetch(
          meetingApi.audioUrl(meetingId, track.session_id || undefined),
          {
            headers: token ? { Authorization: `Bearer ${token}` } : {},
            signal: controller.signal,
          },
        )
        if (!res.ok) {
          throw new Error(`加载失败 (${res.status})`)
        }
        const blob = await res.blob()
        if (generation !== generationRef.current) return

        const blobUrl = URL.createObjectURL(blob)
        const metadataReady = new Promise<void>((resolve, reject) => {
          const cleanup = () => {
            audio.removeEventListener('loadedmetadata', onReady)
            audio.removeEventListener('error', onError)
          }
          const onReady = () => {
            cleanup()
            resolve()
          }
          const onError = () => {
            cleanup()
            reject(new Error('音频解码失败'))
          }
          audio.addEventListener('loadedmetadata', onReady)
          audio.addEventListener('error', onError)
        })
        const oldUrl = audioUrlRef.current
        audioUrlRef.current = blobUrl
        audio.src = blobUrl
        audio.load()
        if (oldUrl) URL.revokeObjectURL(oldUrl)
        await metadataReady
        if (generation !== generationRef.current) return

        const actualDurationMs = Number.isFinite(audio.duration)
          ? Math.floor(audio.duration * 1000)
          : track.duration_ms
        const relativeMs = Math.max(
          0,
          Math.min(targetGlobalMs - track.start_ms, Math.max(0, actualDurationMs - 50)),
        )
        audio.currentTime = relativeMs / 1000
        activeTrackRef.current = track
        setActiveSessionId(track.session_id)
        setTrackDurationMs(actualDurationMs)
        setCurrentMs(track.start_ms + relativeMs)
        if (autoplay) await playAudio()
      } catch (err) {
        if (err instanceof DOMException && err.name === 'AbortError') return
        if (generation !== generationRef.current) return
        setPlaying(false)
        setError(err instanceof Error ? err.message : '音频加载失败')
      } finally {
        if (abortRef.current === controller) abortRef.current = null
        if (generation === generationRef.current) setLoadingSessionId(null)
      }
    },
    [meetingId, playAudio],
  )

  const seekTo = useCallback(
    (globalMs: number, sessionId?: string, autoplay = true) => {
      const track = chooseAudioTrack(tracksRef.current, globalMs, sessionId)
      if (!track) {
        setError('该位置没有可回放的录音')
        return
      }
      const audio = audioRef.current
      if (
        audio &&
        activeTrackRef.current?.session_id === track.session_id &&
        audioUrlRef.current &&
        audio.src
      ) {
        const actualDurationMs = Number.isFinite(audio.duration)
          ? Math.floor(audio.duration * 1000)
          : track.duration_ms
        const relativeMs = Math.max(
          0,
          Math.min(globalMs - track.start_ms, Math.max(0, actualDurationMs - 50)),
        )
        audio.currentTime = relativeMs / 1000
        setCurrentMs(track.start_ms + relativeMs)
        if (autoplay) void playAudio()
        return
      }
      void loadTrack(track, globalMs, autoplay)
    },
    [loadTrack, playAudio],
  )

  useEffect(() => {
    const audio = audioRef.current
    if (!audio) return

    const onTimeUpdate = () => {
      const track = activeTrackRef.current
      setCurrentMs(Math.floor(audio.currentTime * 1000) + (track?.start_ms ?? 0))
    }
    const onLoadedMetadata = () => {
      if (Number.isFinite(audio.duration)) {
        setTrackDurationMs(Math.floor(audio.duration * 1000))
      }
    }
    const onPlay = () => setPlaying(true)
    const onPause = () => setPlaying(false)
    const onEnded = () => {
      setPlaying(false)
      const track = activeTrackRef.current
      if (!track) return
      const actualDurationMs = Number.isFinite(audio.duration)
        ? Math.floor(audio.duration * 1000)
        : track.duration_ms
      const currentEndMs = track.start_ms + actualDurationMs
      const next = nextAudioTrack(tracksRef.current, currentEndMs)
      if (next) {
        void loadTrack(next, Math.max(next.start_ms, currentEndMs), true)
      }
    }

    audio.addEventListener('timeupdate', onTimeUpdate)
    audio.addEventListener('loadedmetadata', onLoadedMetadata)
    audio.addEventListener('play', onPlay)
    audio.addEventListener('pause', onPause)
    audio.addEventListener('ended', onEnded)
    return () => {
      audio.removeEventListener('timeupdate', onTimeUpdate)
      audio.removeEventListener('loadedmetadata', onLoadedMetadata)
      audio.removeEventListener('play', onPlay)
      audio.removeEventListener('pause', onPause)
      audio.removeEventListener('ended', onEnded)
    }
  }, [loadTrack])

  useEffect(() => {
    const handler = (event: Event) => {
      const detail = readSeekDetail((event as CustomEvent<SeekDetail>).detail)
      if (detail) seekTo(detail.ms, detail.sessionId)
    }
    window.addEventListener('audio-player-seek', handler)
    return () => window.removeEventListener('audio-player-seek', handler)
  }, [seekTo])

  const togglePlay = () => {
    if (loadingSessionId !== null) return
    const audio = audioRef.current
    if (!audio) return
    if (!activeTrackRef.current || !audio.src || !audioUrlRef.current) {
      const first = firstAudioTrack(tracksRef.current)
      if (!first) {
        setError('没有可回放的录音')
        return
      }
      void loadTrack(first, first.start_ms, true)
      return
    }
    if (audio.paused) void playAudio()
    else audio.pause()
  }

  const toggleMute = () => {
    const audio = audioRef.current
    if (!audio) return
    audio.muted = !audio.muted
    setMuted(audio.muted)
  }

  const handleScrub = (event: React.ChangeEvent<HTMLInputElement>) => {
    seekTo(Number(event.target.value), undefined, playing)
  }

  const loading = loadingSessionId !== null
  const progress = totalMs > 0 ? Math.min(100, (currentMs / totalMs) * 100) : 0
  const activeIndex = activeTrack
    ? tracks.findIndex((track) => track.session_id === activeTrack.session_id)
    : -1

  return (
    <div className="space-y-1">
      {/* 必须常驻：加载期间若卸载 audio，ref 为空会导致 Blob URL 永远赋不上。 */}
      <audio ref={audioRef} preload="metadata" />
      {error && (
        <div
          className="flex items-center gap-2 rounded-lg px-3 py-2 text-ui"
          style={{ background: 'var(--danger-soft)', color: 'var(--danger-text)' }}
        >
          {error}
        </div>
      )}
      {notice && (
        <div
          className="rounded-lg px-3 py-1.5 text-meta"
          style={{ background: 'var(--warn-soft)', color: 'var(--warn-text)' }}
        >
          {notice}
        </div>
      )}
      <div
        className="flex items-center gap-3 rounded-lg px-3 py-2"
        style={{ background: 'var(--bg-subtle)' }}
      >
        {/* 播放/暂停 */}
        <button
          type="button"
          onClick={togglePlay}
          disabled={loading}
          className="flex size-8 shrink-0 items-center justify-center rounded-full transition-colors hover:bg-black/5 disabled:cursor-wait"
          style={{ background: 'var(--accent)', color: '#fff' }}
          title={loading ? '正在加载所选录音…' : playing ? '暂停' : '播放'}
          aria-label={loading ? '正在加载所选录音' : playing ? '暂停' : '播放'}
        >
          {loading ? (
            <span className="size-3 animate-spin rounded-full border-2 border-current border-t-transparent" />
          ) : playing ? (
            <Pause size={14} fill="currentColor" />
          ) : (
            <Play size={14} fill="currentColor" />
          )}
        </button>

        {/* 全局时间 */}
        <span className="font-mono text-meta tabular-nums text-tertiary">
          {formatDuration(currentMs)}
        </span>

        {/* 全部录音分段的全局进度条 */}
        <input
          type="range"
          min={0}
          max={totalMs}
          value={Math.min(currentMs, totalMs)}
          onChange={handleScrub}
          className="h-1 flex-1 cursor-pointer appearance-none rounded-full"
          style={{
            background: `linear-gradient(to right, var(--accent) ${progress}%, var(--border-default) ${progress}%)`,
          }}
          title="拖动定位"
          aria-label="播放进度"
        />

        {/* 全局总时长 */}
        <span className="font-mono text-meta tabular-nums text-tertiary">
          {formatDuration(totalMs)}
        </span>

        {activeTrack && tracks.length > 1 && activeIndex >= 0 && (
          <span
            className="shrink-0 text-meta text-tertiary"
            title="长会议由多次录音连接而成，当前播放所选位置所属的录音分段"
          >
            录音 {activeIndex + 1}/{tracks.length}
          </span>
        )}

        {/* 静音 */}
        <button
          type="button"
          onClick={toggleMute}
          className="btn btn-ghost shrink-0"
          style={{ width: 28, padding: 0, height: 28 }}
          title={muted ? '取消静音' : '静音'}
          aria-label={muted ? '取消静音' : '静音'}
        >
          {muted ? <VolumeX size={13} /> : <Volume2 size={13} />}
        </button>
      </div>
    </div>
  )
}
