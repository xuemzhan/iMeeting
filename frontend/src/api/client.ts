/** REST 客户端：统一处理鉴权注入、错误、JSON 解析。 */

import type {
  ActionItem,
  AdminDashboard,
  ApiSegment,
  AuthBootstrap,
  ConfigSchema,
  ConfigUpdateResponse,
  Health,
  Job,
  KnowledgeTopic,
  Meeting,
  MeetingDetail,
  MeetingSearchResult,
  MeetingSpeaker,
  MindMapResponse,
  Minutes,
  MinutesTemplate,
  ShareLink,
  GlossaryTerm,
  TranscriptReview,
  TokenResponse,
  User,
  Voiceprint,
  ConfirmDecision,
  ConfirmSampleAssessment,
  ConfirmSampleResult,
  MeetingParticipantItem,
  ParticipantExtractResult,
  PersonSearchItem,
  VoiceprintConflictItem,
  VoiceprintTemplateList,
  TemplateRebuildState,
  MergeSuggestionApplyResult,
} from './types'

import { askVoiceConfirmation, type VoiceConfirmation } from '../lib/voiceConfirmation'

const TOKEN_KEY = 'imeeting-token'

export function getToken(): string | null {
  return localStorage.getItem(TOKEN_KEY)
}

export function setToken(token: string | null): void {
  if (token) localStorage.setItem(TOKEN_KEY, token)
  else localStorage.removeItem(TOKEN_KEY)
}

export class ApiError extends Error {
  constructor(
    public status: number,
    message: string,
    public detail?: unknown,
  ) {
    super(message)
  }
}

/** 令牌被服务端拒绝（过期/失效）时触发，供 UI 层同步登出状态。
 *
 * 不能在 client 里直接 import auth store（会形成循环依赖），
 * 所以用事件解耦：store 订阅、这里只负责广播。
 */
export const AUTH_EXPIRED_EVENT = 'auth-expired'

/** 这些端点的 401 是「凭证不对」的业务结果，不代表已登录的会话失效，
 *  不应触发全局登出（例如登录时密码错→401，此时不能清掉旧的登录态）。
 *
 *  `/bootstrap` 是公开接口（登录页预填），即使浏览器里残留了过期令牌、
 *  它也不该把用户踢成「已过期」——否则每次打开登录页都会先闪一条报错。
 */
const AUTH_EXEMPT_PATHS = [
  '/api/v1/auth/login',
  '/api/v1/auth/register',
  '/api/v1/auth/bootstrap',
]

async function request<T>(path: string, init: RequestInit = {}): Promise<T> {
  const headers = new Headers(init.headers)

  const token = getToken()
  if (token) headers.set('Authorization', `Bearer ${token}`)

  if (init.body && !(init.body instanceof FormData)) {
    headers.set('Content-Type', 'application/json')
  }

  const res = await fetch(path, { cache: 'no-store', ...init, headers })

  if (res.status === 204) return undefined as T

  const text = await res.text()
  let data: unknown = null
  if (text) {
    try {
      data = JSON.parse(text)
    } catch {
      data = text
    }
  }

  if (!res.ok) {
    let detail = `请求失败 (${res.status})`
    if (data && typeof data === 'object' && 'detail' in data) {
      const raw = (data as { detail: unknown }).detail
      if (typeof raw === 'string') detail = raw
      else if (Array.isArray(raw) && raw.length) {
        const first = raw[0] as { msg?: string }
        detail = first?.msg ?? detail
      }
    }

    // 401：仅在「本来带着令牌、且不是登录/注册本身」时才认定为会话失效。
    // 否则会把登录失败误判成掉线，也会在匿名访问私有接口时污染登录态。
    if (res.status === 401 && token && !AUTH_EXEMPT_PATHS.some((p) => path.startsWith(p))) {
      setToken(null)
      window.dispatchEvent(new CustomEvent(AUTH_EXPIRED_EVENT))
    }

    throw new ApiError(res.status, detail, data && typeof data === 'object' && 'detail' in data ? data.detail : null)
  }

  return data as T
}

async function requestBlob(path: string, init: RequestInit = {}): Promise<Blob> {
  const headers = new Headers(init.headers)
  const token = getToken()
  if (token) headers.set('Authorization', `Bearer ${token}`)
  if (init.body && !(init.body instanceof FormData)) {
    headers.set('Content-Type', 'application/json')
  }
  const res = await fetch(path, { ...init, headers })
  if (!res.ok) {
    let detail = `请求失败 (${res.status})`
    try {
      const data = await res.json()
      if (typeof data?.detail === 'string') detail = data.detail
    } catch {
      // ignore
    }
    throw new ApiError(res.status, detail)
  }
  return res.blob()
}

// ---------------------------------------------------------------------------
// 认证
// ---------------------------------------------------------------------------

export const authApi = {
  login: (username: string, password: string) =>
    request<TokenResponse>('/api/v1/auth/login', {
      method: 'POST',
      body: JSON.stringify({ username, password }),
    }),

  register: (username: string, password: string, displayName = '') =>
    request<TokenResponse>('/api/v1/auth/register', {
      method: 'POST',
      body: JSON.stringify({ username, password, display_name: displayName }),
    }),

  me: () => request<User>('/api/v1/auth/me'),

  changePassword: (currentPassword: string, newPassword: string) =>
    request<User & { access_token: string }>('/api/v1/auth/password', {
      method: 'POST',
      body: JSON.stringify({
        current_password: currentPassword,
        new_password: newPassword,
      }),
    }),

  /** 登录页预填：拿出厂默认管理员账号（口令仅在仍是默认值时返回）。 */
  bootstrap: () => request<AuthBootstrap>('/api/v1/auth/bootstrap'),
}

// ---------------------------------------------------------------------------
// 系统
// ---------------------------------------------------------------------------

export const systemApi = {
  health: () => request<Health>('/api/v1/health'),
}

// ---------------------------------------------------------------------------
// 会议
// ---------------------------------------------------------------------------

export const meetingApi = {
  list: (limit = 50, offset = 0) =>
    request<Meeting[]>(`/api/v1/meetings?limit=${limit}&offset=${offset}`),

  get: (id: number) => request<MeetingDetail>(`/api/v1/meetings/${id}`),

  search: (params: {
    q?: string
    status?: string
    dateFrom?: string
    archived?: string
    tag?: string
    limit?: number
    offset?: number
  }) => {
    const sp = new URLSearchParams()
    if (params.q) sp.set('q', params.q)
    if (params.status) sp.set('status', params.status)
    if (params.dateFrom) sp.set('date_from', params.dateFrom)
    if (params.archived) sp.set('archived', params.archived)
    if (params.tag) sp.set('tag', params.tag)
    sp.set('limit', String(params.limit ?? 100))
    sp.set('offset', String(params.offset ?? 0))
    return request<MeetingSearchResult>(`/api/v1/meetings/search?${sp.toString()}`)
  },

  rename: (id: number, title: string) =>
    request<Meeting>(`/api/v1/meetings/${id}`, {
      method: 'PATCH',
      body: JSON.stringify({ title }),
    }),

  remove: (id: number) => request<void>(`/api/v1/meetings/${id}`, { method: 'DELETE' }),

  bulkRemove: (ids: number[]) =>
    request<{ deleted: number; deleted_ids: number[]; skipped: number[] }>(
      '/api/v1/meetings/bulk-delete',
      { method: 'POST', body: JSON.stringify({ ids }) },
    ),

  trash: (limit = 50, offset = 0) =>
    request<MeetingSearchResult>(
      `/api/v1/meetings/trash?limit=${limit}&offset=${offset}`,
    ),

  bulkRestore: (ids: number[]) =>
    request<{ updated: number; ids: number[]; skipped: number[] }>(
      '/api/v1/meetings/bulk-restore',
      { method: 'POST', body: JSON.stringify({ ids }) },
    ),

  bulkPurge: (ids: number[]) =>
    request<{ deleted: number; deleted_ids: number[]; skipped: number[] }>(
      '/api/v1/meetings/bulk-purge',
      { method: 'POST', body: JSON.stringify({ ids }) },
    ),

  bulkRename: (
    ids: number[],
    options: { find?: string; replace?: string; prefix?: string; suffix?: string },
  ) =>
    request<{ updated: number; ids: number[]; skipped: number[] }>(
      '/api/v1/meetings/bulk-rename',
      { method: 'POST', body: JSON.stringify({ ids, ...options }) },
    ),

  bulkUpdate: (
    ids: number[],
    options: { archived?: boolean; tagsAdd?: string[]; tagsRemove?: string[] },
  ) =>
    request<{ updated: number; ids: number[]; skipped: number[] }>(
      '/api/v1/meetings/bulk-update',
      {
        method: 'POST',
        body: JSON.stringify({
          ids,
          archived: options.archived,
          tags_add: options.tagsAdd ?? [],
          tags_remove: options.tagsRemove ?? [],
        }),
      },
    ),

  bulkExport: (ids: number[], format: string) =>
    requestBlob('/api/v1/meetings/bulk-export', {
      method: 'POST',
      body: JSON.stringify({ ids, format }),
    }),

  generateMinutes: (id: number, force = false, templateId: number | null = null) =>
    request<Minutes>(`/api/v1/meetings/${id}/minutes`, {
      method: 'POST',
      body: JSON.stringify({ force, template_id: templateId }),
    }),

  getMinutes: (id: number) => request<Minutes | null>(`/api/v1/meetings/${id}/minutes`),

  mindmap: (id: number) => request<MindMapResponse>(`/api/v1/meetings/${id}/mindmap`),

  updateMetadata: (
    id: number,
    data: Partial<{
      title: string
      description: string
      participants: string
      agenda: string
      meeting_type: string
      scheduled_at: string
    }>,
  ) =>
    request<Meeting>(`/api/v1/meetings/${id}/metadata`, {
      method: 'PATCH',
      body: JSON.stringify(data),
    }),

  updateRetention: (
    id: number,
    data: { retention_days?: number; legal_hold?: boolean },
  ) =>
    request<{ retention_days: number; legal_hold: boolean }>(
      `/api/v1/meetings/${id}/retention`,
      { method: 'PATCH', body: JSON.stringify(data) },
    ),

  redact: (id: number, dryRun = false) =>
    request<{ dry_run: boolean; replacements: number }>(
      `/api/v1/meetings/${id}/redact`,
      { method: 'POST', body: JSON.stringify({ dry_run: dryRun }) },
    ),

  editSegment: (id: number, segmentId: string, data: { text?: string; speaker?: string }) =>
    request<ApiSegment>(
      `/api/v1/meetings/${id}/segments/${encodeURIComponent(segmentId)}`,
      { method: 'PATCH', body: JSON.stringify(data) },
    ),

  minutesVersions: (id: number) =>
    request<Minutes[]>(`/api/v1/meetings/${id}/minutes/versions`),

  editMinutes: (
    id: number,
    version: number,
    data: { summary?: string; topics?: unknown[]; todos?: unknown[] },
  ) =>
    request<Minutes>(`/api/v1/meetings/${id}/minutes/${version}`, {
      method: 'PATCH',
      body: JSON.stringify(data),
    }),

  createShare: (
    id: number,
    options: { expires_hours?: number; password?: string; allow_download?: boolean },
  ) =>
    request<ShareLink>(`/api/v1/meetings/${id}/shares`, {
      method: 'POST',
      body: JSON.stringify(options),
    }),

  listShares: (id: number) => request<ShareLink[]>(`/api/v1/meetings/${id}/shares`),

  revokeShare: (id: number, shareId: number) =>
    request<void>(`/api/v1/meetings/${id}/shares/${shareId}`, { method: 'DELETE' }),

  actions: (id: number) => request<ActionItem[]>(`/api/v1/meetings/${id}/actions`),

  allActions: (status?: string) =>
    request<ActionItem[]>(`/api/v1/actions${status ? `?status=${status}` : ''}`),

  updateAction: (
    actionId: number,
    data: Partial<{ task: string; owner: string; due: string; status: string }>,
  ) =>
    request<ActionItem>(`/api/v1/actions/${actionId}`, {
      method: 'PATCH',
      body: JSON.stringify(data),
    }),

  importIcs: (file: File) => {
    const fd = new FormData()
    fd.append('file', file)
    return request<{ imported: number; skipped: number; meetings: Meeting[] }>(
      '/api/v1/meetings/import-ics',
      { method: 'POST', body: fd },
    )
  },

  scheduled: () => request<Meeting[]>('/api/v1/meetings/scheduled'),

  exportBlob: (id: number, format: string) =>
    requestBlob(`/api/v1/meetings/${id}/export?format=${format}`),

  exportUrl: (id: number, format: string) => `/api/v1/meetings/${id}/export?format=${format}`,

  /** 音频回放 URL；长会议按 session_id 取点击位置所属的录音分段。 */
  audioUrl: (id: number, sessionId?: string) =>
    `/api/v1/meetings/${id}/audio${sessionId ? `?session_id=${encodeURIComponent(sessionId)}` : ''}`,

  createExportJob: (id: number, format: string) =>
    request<Job>(`/api/v1/meetings/${id}/export-jobs`, {
      method: 'POST',
      body: JSON.stringify({ format }),
    }),

  createBulkExportJob: (ids: number[], format: string) =>
    request<Job>('/api/v1/meetings/bulk-export-jobs', {
      method: 'POST',
      body: JSON.stringify({ ids, format }),
    }),

  exportJob: (jobId: number) => request<Job>(`/api/v1/export-jobs/${jobId}`),

  downloadExportJob: (jobId: number) =>
    requestBlob(`/api/v1/export-jobs/${jobId}/download`),

  reviews: (id: number, status = 'pending') =>
    request<TranscriptReview[]>(
      `/api/v1/meetings/${id}/reviews?status=${encodeURIComponent(status)}`,
    ),

  reviewAudio: (id: number) =>
    request<{ job_id: number; status: string }>(
      `/api/v1/meetings/${id}/review-audio`,
      { method: 'POST' },
    ),

  acceptReview: (id: number) =>
    request<TranscriptReview>(`/api/v1/reviews/${id}/accept`, { method: 'POST' }),

  rejectReview: (id: number) =>
    request<TranscriptReview>(`/api/v1/reviews/${id}/reject`, { method: 'POST' }),

  members: (id: number) =>
    request<
      { user_id: number; username: string; display_name: string; role: string }[]
    >(`/api/v1/meetings/${id}/members`),

  /** 会议内说话人 + 重要程度（1 关键 / 2 次要 / 3 一般）。 */
  speakers: (id: number) =>
    request<MeetingSpeaker[]>(`/api/v1/meetings/${id}/speakers`),

  /**
   * 设置说话人重要程度；返回刷新后的全部说话人。
   *
   * 带上 `speakerKey` 才能精确落到某一行：同一场会议里可能出现两个说话人
   * 共用同一个显示名（声纹把不同声音认成同一人），只发姓名会改到别人的行。
   */
  setSpeakerImportance: (
    id: number,
    speaker: string,
    importance: number,
    speakerKey?: string | null,
  ) =>
    request<MeetingSpeaker[]>(`/api/v1/meetings/${id}/speakers/importance`, {
      method: 'PUT',
      body: JSON.stringify({
        speaker,
        importance,
        ...(speakerKey ? { speaker_key: speakerKey } : {}),
      }),
    }),

  /** 确认（1）或删除（2）一位参会人；返回刷新后的全部说话人。 */
  setSpeakerState: (
    id: number,
    speaker: string,
    state: number,
    speakerKey?: string | null,
  ) =>
    request<MeetingSpeaker[]>(`/api/v1/meetings/${id}/speakers/state`, {
      method: 'PUT',
      body: JSON.stringify({
        speaker,
        state,
        ...(speakerKey ? { speaker_key: speakerKey } : {}),
      }),
    }),

  addMember: (id: number, username: string, role: string) =>
    request<{ user_id: number; username: string; display_name: string; role: string }>(
      `/api/v1/meetings/${id}/members`,
      { method: 'POST', body: JSON.stringify({ username, role }) },
    ),

  removeMember: (id: number, userId: number) =>
    request<void>(`/api/v1/meetings/${id}/members/${userId}`, {
      method: 'DELETE',
    }),
}

export const adminApi = {
  dashboard: () => request<AdminDashboard>('/api/v1/admin/dashboard'),
  audit: (limit = 100, offset = 0, action = '') => {
    const sp = new URLSearchParams({
      limit: String(limit),
      offset: String(offset),
    })
    if (action) sp.set('action', action)
    return request<{
      total: number
      items: {
        id: number
        username: string
        action: string
        target: string | null
        created_at: string
      }[]
    }>(`/api/v1/admin/audit?${sp.toString()}`)
  },
  jobs: (status = '') =>
    request<Job[]>(`/api/v1/admin/jobs${status ? `?status=${status}` : ''}`),
  retryJob: (id: number) =>
    request<Job>(`/api/v1/admin/jobs/${id}/retry`, { method: 'POST' }),
  maintenance: () =>
    request<{ draining: boolean; reason: string; active_sessions: number }>(
      '/api/v1/admin/maintenance',
    ),
  drain: () =>
    request<{ draining: boolean; active_sessions: number }>(
      '/api/v1/admin/maintenance/drain',
      { method: 'POST', body: JSON.stringify({ reason: 'release' }) },
    ),
  resume: () =>
    request<{ draining: boolean }>('/api/v1/admin/maintenance/resume', {
      method: 'POST',
    }),
  verifyAudit: () =>
    request<{ valid: boolean; records: number; broken_at: number | null }>(
      '/api/v1/admin/audit/verify',
    ),
  exportAudit: (action = '') =>
    requestBlob(
      `/api/v1/admin/audit/export${action ? `?action=${encodeURIComponent(action)}` : ''}`,
    ),
  reindexSearch: () =>
    request<{ job_id: number; status: string }>('/api/v1/admin/search/reindex', {
      method: 'POST',
      body: JSON.stringify({}),
    }),
}

export const knowledgeApi = {
  search: (q: string, tag = '', limit = 50) => {
    const sp = new URLSearchParams({ q, limit: String(limit) })
    if (tag) sp.set('tag', tag)
    return request<MeetingSearchResult>(`/api/v1/knowledge/search?${sp.toString()}`)
  },
  topics: (limit = 20) =>
    request<KnowledgeTopic[]>(`/api/v1/knowledge/topics?limit=${limit}`),
}

export const glossaryApi = {
  list: () => request<GlossaryTerm[]>('/api/v1/glossary'),
  create: (term: string, aliases: string, category = '') =>
    request<GlossaryTerm>('/api/v1/glossary', {
      method: 'POST',
      body: JSON.stringify({ term, aliases, category }),
    }),
  update: (
    id: number,
    data: Partial<{ term: string; aliases: string; category: string; enabled: boolean }>,
  ) =>
    request<GlossaryTerm>(`/api/v1/glossary/${id}`, {
      method: 'PATCH',
      body: JSON.stringify(data),
    }),
  remove: (id: number) =>
    request<void>(`/api/v1/glossary/${id}`, { method: 'DELETE' }),
  /** 导入 CSV。走统一的 request()，失败时能拿到后端的 detail 文案。 */
  importCsv: (file: File) => {
    const fd = new FormData()
    fd.append('file', file)
    return request<{ imported: number }>('/api/v1/glossary/import', {
      method: 'POST',
      body: fd,
    })
  },
}

export const shareApi = {
  open: (token: string, password = '') =>
    request<{ access_token: string; expires_in: number }>(
      `/api/v1/share/${encodeURIComponent(token)}/open`,
      {
        method: 'POST',
        body: JSON.stringify({ password }),
      },
    ),
  get: (token: string, accessToken: string) =>
    request<{
      meeting: Meeting
      segments: ApiSegment[]
      minutes: Minutes | null
      allow_download: boolean
    }>(
      `/api/v1/share/${encodeURIComponent(token)}`,
      { headers: { Authorization: `Bearer ${accessToken}` } },
    ),
  audio: (token: string, accessToken: string) =>
    requestBlob(
      `/api/v1/share/${encodeURIComponent(token)}/audio`,
      { headers: { Authorization: `Bearer ${accessToken}` } },
    ),
}

// ---------------------------------------------------------------------------
// 纪要模板
// ---------------------------------------------------------------------------

export const minutesTemplateApi = {
  list: () => request<MinutesTemplate[]>('/api/v1/minutes-templates'),

  create: (name: string, description: string, content: string) =>
    request<MinutesTemplate>('/api/v1/minutes-templates', {
      method: 'POST',
      body: JSON.stringify({ name, description, content }),
    }),

  importFile: (file: File, name = '') => {
    const fd = new FormData()
    fd.append('file', file)
    if (name) fd.append('name', name)
    return request<MinutesTemplate>('/api/v1/minutes-templates/import', {
      method: 'POST',
      body: fd,
    })
  },

  remove: (id: number) =>
    request<void>(`/api/v1/minutes-templates/${id}`, { method: 'DELETE' }),
}

// ---------------------------------------------------------------------------
// 声纹
// ---------------------------------------------------------------------------

export const voiceprintApi = {
  list: () => request<Voiceprint[]>('/api/v1/voiceprints'),

  /** 录入声纹：姓名 + 一段 wav。同名会覆盖。 */
  create: (name: string, wav: Blob) => {
    const fd = new FormData()
    fd.append('name', name)
    fd.append('file', wav, 'voiceprint.wav')
    // request() 对 FormData 不会强制 Content-Type，交给浏览器带 boundary
    return request<Voiceprint>('/api/v1/voiceprints', { method: 'POST', body: fd })
  },

  /**
   * 按「说话人标签」改名，并回溯更新已有转写片段。
   *
   * 会议进行中点某条语句的说话人标签时用这个：既改声纹库（以后认得出），
   * 也把已落库的旧标签一起改掉（回看历史时不会还是「说话人 1」）。
   */
  relabel: async (meetingId: number, fromLabel: string, toName: string) => {
    const body = { meeting_id: meetingId, from_label: fromLabel, to_name: toName }
    type Result = { renamed_voiceprint: boolean; updated_segments: number; name: string }
    try {
      const result = await request<Result>('/api/v1/voiceprints/relabel', { method: 'POST', body: JSON.stringify(body) })
      window.dispatchEvent(new CustomEvent('imeeting-participants-changed', { detail: meetingId }))
      return result
    } catch (error) {
      if (!(error instanceof ApiError) || error.status !== 409 || !error.detail || typeof error.detail !== 'object' || !('kind' in error.detail) || error.detail.kind !== 'voiceprint_confirmation') throw error
      const confirmation = error.detail as VoiceConfirmation
      const choice = await askVoiceConfirmation(confirmation)
      if (choice.decision === 'cancel') {
        // 必须在发请求之前拦住：后端只把 decision 当作「跳过 409 冲突检查」的开关，
        // 并不识别 cancel。此前先发请求再判断，导致用户点了「取消」仍被改名。
        // 取消是用户选择，不是故障；挂 cause 便于日志追溯到那次 409。
        throw new Error('已取消声纹确认，原说话人保持不变', { cause: error })
      }
      if (choice.decision === 'label_only') {
        // 只改本场显示名：不写模板、不改声纹库名、不绑人员（后端三个开关同时关）。
        // 用户只是「名字写错了」时，不应该顺手改掉一个已经确认过的声纹身份。
        const result = await request<Result>('/api/v1/voiceprints/relabel', {
          method: 'POST',
          body: JSON.stringify({ ...body, learn: false, rename_identity: false, bind_person: false }),
        })
        window.dispatchEvent(new CustomEvent('imeeting-participants-changed', { detail: meetingId }))
        return result
      }
      const result = await request<Result>('/api/v1/voiceprints/relabel', { method: 'POST', body: JSON.stringify({ ...body, ...choice, conflict_id: confirmation.assessment.conflict_id }) })
      window.dispatchEvent(new CustomEvent('imeeting-participants-changed', { detail: meetingId }))
      return result
    }
  },

  /** 把 source 合并进 target：片段改挂到 target 名下，source 删除。 */
  merge: (sourceId: number, targetId: number) =>
    request<{ renamed_voiceprint: boolean; updated_segments: number; name: string }>(
      `/api/v1/voiceprints/${sourceId}/merge/${targetId}`,
      { method: 'POST' },
    ),

  /** 按 id 改名。用于设置页里对「待命名」条目改名（改名即转正）。 */
  rename: (id: number, name: string) =>
    request<Voiceprint>(`/api/v1/voiceprints/${id}`, {
      method: 'PATCH',
      body: JSON.stringify({ name }),
    }),

  remove: (id: number) => request<void>(`/api/v1/voiceprints/${id}`, { method: 'DELETE' }),

  setDisabled: (id: number, disabled: boolean) =>
    request<Voiceprint>(`/api/v1/voiceprints/${id}/state`, {
      method: 'PATCH',
      body: JSON.stringify({ disabled }),
    }),

  suggestions: (meetingId?: number, threshold = 0.62) => {
    const sp = new URLSearchParams({ threshold: String(threshold) })
    if (meetingId != null) sp.set('meeting_id', String(meetingId))
    return request<
      {
        score: number
        source: Voiceprint
        target: Voiceprint
      }[]
    >(`/api/v1/voiceprints/merge-suggestions?${sp.toString()}`)
  },

  // ---- 多场景模板与确认冲突（REQ-002） ----

  /** 某人的声纹模板（≤5 条，含两两相似度）。 */
  templates: (id: number) =>
    request<VoiceprintTemplateList>(`/api/v1/voiceprints/${id}/templates`),

  /** 模板治理：停用/启用、改场景标签、设/取消主模板。 */
  patchTemplate: (
    id: number,
    templateId: number,
    patch: {
      disabled?: boolean
      pinned?: boolean
      scenario_device?: string
      scenario_distance?: string
      scenario_noise?: string
      scenario_voice?: string
    },
  ) =>
    request<{
      template_id: number
      slot: number
      disabled: boolean
      pinned: boolean
      scenario: Record<string, string>
    }>(`/api/v1/voiceprints/${id}/templates/${templateId}`, {
      method: 'PATCH',
      body: JSON.stringify(patch),
    }),

  /** 合并同一声纹的两条模板（source 退役，来源改挂到 target 后重算质心）。 */
  mergeTemplates: (
    id: number,
    body: { source_template_id: number; target_template_id: number },
  ) =>
    request<{
      template_id: number
      slot: number
      sample_ms: number
      quality: number
      pinned: boolean
      retired_template_id: number
    }>(`/api/v1/voiceprints/${id}/templates/merge`, {
      method: 'POST',
      body: JSON.stringify(body),
    }),

  /**
   * 确认一条声纹样本：先评估「与本人差异大 / 更像别人」，再按 decision 落模板。
   * 不传 decision 时只评估，不改数据。
   */
  confirmSample: (payload: {
    voiceprint_id: number
    meeting_id?: number | null
    segment_id?: string | null
    embedding?: number[] | null
    decision?: ConfirmDecision
    other_voiceprint_id?: number | null
    slot?: number | null
    conflict_id?: number | null
  }) =>
    request<ConfirmSampleAssessment | ConfirmSampleResult>(
      '/api/v1/voiceprints/confirm-sample',
      { method: 'POST', body: JSON.stringify(payload) },
    ),

  /** 待处理的确认冲突。 */
  conflicts: (voiceprintId?: number) => {
    const sp = new URLSearchParams()
    if (voiceprintId != null) sp.set('voiceprint_id', String(voiceprintId))
    const query = sp.toString()
    return request<VoiceprintConflictItem[]>(
      `/api/v1/voiceprints/conflicts${query ? `?${query}` : ''}`,
    )
  },

  /** 处理冲突：accept（确认为本人）/ reassign（判给别人）/ cancel。 */
  decideConflict: (
    conflictId: number,
    action: 'accept' | 'reassign' | 'cancel',
    extra: { target_voiceprint_id?: number; slot?: number } = {},
  ) =>
    request<{ decision: string; status: string; template_id: number | null }>(
      `/api/v1/voiceprints/conflicts/${conflictId}/decide`,
      { method: 'POST', body: JSON.stringify({ action, ...extra }) },
    ),

  /** 会后模板重建（R6）：独立任务，接口立即返回，进度查 rebuildStatus。 */
  rebuildTemplates: (meetingId: number) =>
    request<{ meeting_id: number; queued?: boolean; stage?: string; noise_disabled?: number }>(
      `/api/v1/voiceprints/templates/rebuild?meeting_id=${meetingId}`,
      { method: 'POST' },
    ),

  /** 某场会议的模板重建进度；从未重建过时 stage = idle。 */
  rebuildStatus: (meetingId: number) =>
    request<TemplateRebuildState>(
      `/api/v1/voiceprints/templates/rebuild-status?meeting_id=${meetingId}`,
    ),

  /**
   * 全库近邻合并：默认 dry_run 只出计划。
   * 默认不合并两个已命名身份（include_named=false），避免只凭相似度就删除身份。
   */
  applyMergeSuggestions: (payload: {
    threshold?: number
    limit?: number
    dry_run?: boolean
    include_named?: boolean
    meeting_id?: number | null
  }) =>
    request<MergeSuggestionApplyResult>(
      '/api/v1/voiceprints/merge-suggestions/apply',
      { method: 'POST', body: JSON.stringify(payload) },
    ),

  /**
   * 跨设备重新注册：给已有声纹**追加**一条场景模板。
   * 与 `create`（同名覆盖质心）不同，原基线与其他场景样本都会保留。
   */
  enrollSample: (id: number, blob: Blob, device?: string) => {
    const form = new FormData()
    form.append('file', blob, 'sample.wav')
    if (device) form.append('device', device)
    return request<{
      voiceprint_id: number
      template_id: number
      slot: number
      sample_ms: number
    }>(`/api/v1/voiceprints/${id}/enroll`, { method: 'POST', body: form })
  },
}

// ---------------------------------------------------------------------------
// 人员本体（REQ-001）
// ---------------------------------------------------------------------------

export const personApi = {
  confirmAll: (meetingId: number) => request<MeetingParticipantItem[]>(`/api/v1/meetings/${meetingId}/participants/confirm-all`, { method: 'POST' }),
  /** 会议参会人（含属性、绑定、确认状态）。 */
  participants: (meetingId: number) =>
    request<MeetingParticipantItem[]>(
      `/api/v1/meetings/${meetingId}/participants`,
    ),

  /** 手工（或语音输入转文字后）加一位参会人，直接视为已确认。 */
  addParticipant: (
    meetingId: number,
    body: {
      name: string
      speaker_key?: string | null
      role?: string
      attributes?: { category: string; key: string; value: string }[]
    },
  ) =>
    request<MeetingParticipantItem>(`/api/v1/meetings/${meetingId}/participants`, {
      method: 'POST',
      body: JSON.stringify(body),
    }),

  /** 手动触发一次抽取；`force=false` 时仍受自动抽取上限约束。 */
  extract: (meetingId: number, force = true) =>
    request<ParticipantExtractResult>(
      `/api/v1/meetings/${meetingId}/participants/extract?force=${force}`,
      { method: 'POST' },
    ),

  /** 确认 / 编辑参一人。 */
  updateParticipant: (
    meetingId: number,
    personId: number,
    patch: {
      state?: 'pending' | 'confirmed' | 'rejected'
      role?: string
      importance?: number
      display_name?: string
      attributes?: { category: string; key: string; value: string }[]
    },
  ) =>
    request<MeetingParticipantItem>(
      `/api/v1/meetings/${meetingId}/participants/${personId}`,
      { method: 'PATCH', body: JSON.stringify(patch) },
    ),

  /** 把本场 speaker_key 绑到该人员（null = 解绑），并回溯转写标签。 */
  bind: (meetingId: number, personId: number, speakerKey: string | null) =>
    request<{ person_id: number; speaker_key: string | null; previous: string | null }>(
      `/api/v1/meetings/${meetingId}/participants/${personId}/bind`,
      { method: 'POST', body: JSON.stringify({ speaker_key: speakerKey }) },
    ),

  /** 人员检索（姓名/别名/拼音/属性）。 */
  search: (q = '') =>
    request<PersonSearchItem[]>(
      `/api/v1/persons?q=${encodeURIComponent(q)}`,
    ),

  /** 把 source 合并进 target（保留 target）。 */
  merge: (targetId: number, sourceId: number) =>
    request<{ person_id: number; display_name: string; merged_source: number }>(
      `/api/v1/persons/${targetId}/merge`,
      { method: 'POST', body: JSON.stringify({ source_person_id: sourceId }) },
    ),

  remove: (personId: number) =>
    request<void>(`/api/v1/persons/${personId}`, { method: 'DELETE' }),
}

// ---------------------------------------------------------------------------
// 配置
// ---------------------------------------------------------------------------

export const configApi = {
  read: () => request<Record<string, unknown>>('/api/v1/config'),

  schema: () => request<ConfigSchema>('/api/v1/config/schema'),

  update: (values: Record<string, unknown>) =>
    request<ConfigUpdateResponse>('/api/v1/config', {
      method: 'PUT',
      body: JSON.stringify({ values }),
    }),
}
