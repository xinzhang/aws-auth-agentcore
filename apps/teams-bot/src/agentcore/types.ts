export type EchoEvent =
  | { type: 'chunk'; text: string }
  | { type: 'identity'; authenticated: boolean; user: string; claims?: Record<string, unknown>; session_id?: string }
  | { type: 'done' }
  | { type: string; [k: string]: unknown }

export interface InvokeOptions {
  prompt: string
  sessionId: string
  /** IAM path only: opaque user id derived from the authenticated Teams activity. */
  runtimeUserId?: string
  /** JWT path: Entra access token accepted by the Phase 2 authorizer. */
  bearerToken?: string
}

export interface InvokeResult {
  text: string
  events: EchoEvent[]
}
