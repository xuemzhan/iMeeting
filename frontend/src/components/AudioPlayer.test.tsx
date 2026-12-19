// @vitest-environment jsdom
import { act, cleanup, render, screen, waitFor } from '@testing-library/react'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

import type { AudioTrack } from '../api/types'
import { AudioPlayer } from './AudioPlayer'

const tracks: AudioTrack[] = [
  { session_id: 'first', start_ms: 0, duration_ms: 10_000, segment_count: 8 },
  { session_id: 'second', start_ms: 10_000, duration_ms: 120_000, segment_count: 30 },
]

describe('AudioPlayer', () => {
  beforeEach(() => {
    vi.spyOn(HTMLMediaElement.prototype, 'pause').mockImplementation(() => {})
    vi.spyOn(HTMLMediaElement.prototype, 'load').mockImplementation(() => {})
    vi.spyOn(HTMLMediaElement.prototype, 'play').mockImplementation(function (
      this: HTMLMediaElement,
    ) {
      this.dispatchEvent(new Event('play'))
      return Promise.resolve()
    })
    Object.defineProperty(URL, 'createObjectURL', {
      configurable: true,
      value: vi.fn(() => 'blob:http://localhost/audio-segment'),
    })
    Object.defineProperty(URL, 'revokeObjectURL', {
      configurable: true,
      value: vi.fn(),
    })
  })

  afterEach(() => {
    cleanup()
    vi.restoreAllMocks()
    vi.unstubAllGlobals()
  })

  it('打开页面不预下载整场录音，加载期间 audio 元素也始终挂载', async () => {
    let resolveFetch: ((value: unknown) => void) | undefined
    const fetchMock = vi.fn(
      (_input: RequestInfo | URL, _init?: RequestInit) =>
        new Promise((resolve) => {
          resolveFetch = resolve
        }),
    )
    vi.stubGlobal('fetch', fetchMock)

    const { container } = render(
      <AudioPlayer meetingId={27} tracks={tracks} durationMs={130_000} />,
    )
    const audio = container.querySelector('audio')
    expect(audio).toBeTruthy()
    expect(fetchMock).not.toHaveBeenCalled()

    // 模拟用户点击转写时间戳。请求尚未返回时，audio 必须已经在 DOM 中，
    // 否则 load 完成后 audioRef 为空，Blob URL 永远赋不上（本次现场故障）。
    act(() => {
      window.dispatchEvent(
        new CustomEvent('audio-player-seek', {
          detail: { ms: 70_000, sessionId: 'second' },
        }),
      )
    })
    await waitFor(() => expect(fetchMock).toHaveBeenCalledTimes(1))
    expect(fetchMock.mock.calls[0][0]).toBe(
      '/api/v1/meetings/27/audio?session_id=second',
    )
    expect(container.querySelector('audio')).toBeTruthy()
    expect(screen.getByRole('button', { name: '正在加载所选录音' })).toBeTruthy()

    const media = container.querySelector('audio') as HTMLAudioElement
    Object.defineProperty(media, 'duration', {
      configurable: true,
      value: 120,
    })
    Object.defineProperty(media, 'currentTime', {
      configurable: true,
      writable: true,
      value: 0,
    })
    await act(async () => {
      resolveFetch?.({
        ok: true,
        status: 200,
        blob: async () => new Blob(['RIFF'], { type: 'audio/wav' }),
      })
    })
    await waitFor(() => expect(media.src).toContain('blob:http://localhost'))
    await act(async () => {
      media.dispatchEvent(new Event('loadedmetadata'))
      await Promise.resolve()
    })
    await waitFor(() =>
      expect(screen.getByRole('button', { name: '暂停' })).toBeTruthy(),
    )
    // 第二段从全局 10s 开始；点击全局第 70s 应定位到该 WAV 内部的第 60s。
    expect(media.currentTime).toBeCloseTo(60, 3)
    expect(HTMLMediaElement.prototype.play).toHaveBeenCalledTimes(1)
  })
})
