import { describe, expect, it } from 'vitest'

import type { AudioTrack } from '../api/types'
import {
  chooseAudioTrack,
  firstAudioTrack,
  nextAudioTrack,
  sortAudioTracks,
} from './audioTracks'

function track(
  session_id: string,
  start_ms: number,
  duration_ms: number,
  segment_count: number,
): AudioTrack {
  return { session_id, start_ms, duration_ms, segment_count }
}

describe('audioTracks', () => {
  const first = track('first-long', 0, 694_200, 58)
  const overlappingTail = track('tail-short', 685_200, 16_800, 2)
  const retry = track('retry', 694_200, 10_800, 3)
  const rest = track('next-main', 705_000, 1_000_000, 60)

  it('按全局起点排序并默认从最早有内容的分段开始', () => {
    expect(sortAudioTracks([rest, retry, first]).map((item) => item.session_id)).toEqual([
      'first-long',
      'retry',
      'next-main',
    ])
    expect(firstAudioTrack([rest, retry, first])?.session_id).toBe('first-long')
  })

  it('时间戳点击优先精确使用转写所属 session_id', () => {
    // 685.8s 同时落在 first-long 和 tail-short 里；转写来自哪段就播哪段。
    expect(
      chooseAudioTrack([first, overlappingTail, retry, rest], 685_800, 'tail-short')
        ?.session_id,
    ).toBe('tail-short')
  })

  it('只有全局时间时优先覆盖该点且转写最多的主录音，而不是短残片', () => {
    const tracks = sortAudioTracks([first, overlappingTail, retry, rest])
    expect(chooseAudioTrack(tracks, 685_800)?.session_id).toBe('first-long')
    expect(chooseAudioTrack(tracks, 700_000)?.session_id).toBe('retry')
  })

  it('拖动到录音间小空隙时选最近的录音，不返回空', () => {
    const before = track('before', 0, 1000, 1)
    const after = track('after', 3000, 1000, 1)
    expect(chooseAudioTrack([before, after], 1200)?.session_id).toBe('before')
    expect(chooseAudioTrack([before, after], 2300)?.session_id).toBe('after')
  })

  it('一段播完优先接上覆盖最远的下一段，跳过只重叠一点的短残片', () => {
    const tracks = sortAudioTracks([first, overlappingTail, retry, rest])
    expect(nextAudioTrack(tracks, 694_200)?.session_id).toBe('retry')
    expect(nextAudioTrack(tracks, 705_000)?.session_id).toBe('next-main')
    expect(nextAudioTrack(tracks, 1_705_000)).toBeUndefined()
  })
})
