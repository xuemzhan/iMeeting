import type { AudioTrack } from '../api/types'

/** 按会议时间轴排列所有可用录音分段。 */
export function sortAudioTracks(tracks: AudioTrack[]): AudioTrack[] {
  return [...tracks].sort(
    (a, b) =>
      a.start_ms - b.start_ms ||
      b.duration_ms - a.duration_ms ||
      b.segment_count - a.segment_count,
  )
}

/** 不指定位置时的播放入口：从最早的、有转写内容的录音开始。 */
export function firstAudioTrack(tracks: AudioTrack[]): AudioTrack | undefined {
  const ordered = sortAudioTracks(tracks)
  return ordered.find((track) => track.segment_count > 0) ?? ordered[0]
}

/**
 * 找到某个全局时间点应播放的录音。
 *
 * 优先使用点击的转写片段所属的 session_id（重叠录音时也只有它准确）；
 * 仅有时间（例如纪要证据）时，在覆盖该点的分段中选转写最多的主分段。
 */
export function chooseAudioTrack(
  tracks: AudioTrack[],
  ms: number,
  sessionId?: string,
): AudioTrack | undefined {
  if (sessionId) return tracks.find((track) => track.session_id === sessionId)
  if (!Number.isFinite(ms)) return undefined

  const containing = tracks.filter(
    (track) => track.start_ms <= ms && ms < track.start_ms + track.duration_ms,
  )
  if (containing.length) {
    return [...containing].sort(
      (a, b) =>
        b.segment_count - a.segment_count ||
        b.duration_ms - a.duration_ms ||
        a.start_ms - b.start_ms,
    )[0]
  }

  // 录音间的短暂空隙：选距离最近的一段，让进度条拖动仍有反馈。
  return [...tracks].sort((a, b) => {
    const distance = (track: AudioTrack) => {
      const end = track.start_ms + track.duration_ms
      if (ms < track.start_ms) return track.start_ms - ms
      if (ms >= end) return ms - end + 1
      return 0
    }
    return (
      distance(a) - distance(b) ||
      b.segment_count - a.segment_count ||
      a.start_ms - b.start_ms
    )
  })[0]
}

/**
 * 当前录音播放完后，找能继续向后覆盖的下一段。
 *
 * 重连会产生相互重叠的分段（例如旧页面的残余会话）；选“结束时间最远”的
 * 一段，并允许 1.5 秒内的短暂接缝，才能不重复地走完整场会议。
 */
export function nextAudioTrack(
  tracks: AudioTrack[],
  currentEndMs: number,
): AudioTrack | undefined {
  return tracks
    .filter((track) => {
      const end = track.start_ms + track.duration_ms
      return (
        end > currentEndMs + 250 &&
        track.start_ms <= currentEndMs + 1500
      )
    })
    .sort(
      (a, b) =>
        b.start_ms + b.duration_ms - (a.start_ms + a.duration_ms) ||
        b.segment_count - a.segment_count,
    )[0]
}
