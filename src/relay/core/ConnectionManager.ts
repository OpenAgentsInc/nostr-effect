/**
 * ConnectionManager
 *
 * Tracks per-connection state for WebSocket connections.
 * Used for authentication (NIP-42), rate limiting, and connection metadata.
 */
import { Context, Effect, Layer, Ref } from "effect"
import type { PublicKey } from "../../core/Schema.js"

// =============================================================================
// Types
// =============================================================================

/**
 * Per-connection state
 */
export interface ConnectionContext {
  /** Unique connection identifier */
  readonly id: string
  /** Remote client IP address (if available) */
  readonly remoteAddress?: string
  /** When the connection was established */
  readonly connectedAt: Date
  /** NIP-42: Authenticated pubkey (set after successful AUTH) */
  readonly authPubkey?: PublicKey
  /** NIP-42: Challenge string sent to client */
  readonly challenge?: string
  /**
   * Trifold mode: unix seconds at which the access token behind `authPubkey`
   * expires. Once passed the connection is no longer authenticated.
   */
  readonly authExpiresAt?: number
  /** Trifold mode: the IdP subject the pubkey is bound to. */
  readonly authSub?: string
  /** Trifold mode: the OAuth client the token was issued to. */
  readonly authClientId?: string
}

/** Details recorded with a successful AUTH. */
export interface AuthGrant {
  readonly pubkey: PublicKey
  readonly expiresAt?: number
  readonly sub?: string
  readonly clientId?: string
}

/**
 * The pubkey a connection is authenticated as right now, or undefined when it
 * never authenticated or its token has expired.
 */
export const activeAuthPubkey = (
  ctx: ConnectionContext | undefined,
  nowSeconds: number = Date.now() / 1000
): PublicKey | undefined => {
  if (ctx?.authPubkey === undefined) return undefined
  if (ctx.authExpiresAt !== undefined && nowSeconds >= ctx.authExpiresAt) return undefined
  return ctx.authPubkey
}

/**
 * Options for creating a new connection
 */
export interface ConnectionOptions {
  readonly id: string
  readonly remoteAddress?: string
}

// =============================================================================
// Service Interface
// =============================================================================

export interface ConnectionManager {
  readonly _tag: "ConnectionManager"

  /**
   * Register a new connection
   */
  connect(options: ConnectionOptions): Effect.Effect<ConnectionContext>

  /**
   * Remove a connection (on disconnect)
   */
  disconnect(connectionId: string): Effect.Effect<void>

  /**
   * Get connection context by ID
   */
  get(connectionId: string): Effect.Effect<ConnectionContext | undefined>

  /**
   * Update connection context (e.g., after AUTH)
   */
  update(
    connectionId: string,
    updater: (ctx: ConnectionContext) => ConnectionContext
  ): Effect.Effect<ConnectionContext | undefined>

  /**
   * Set NIP-42 challenge for a connection
   */
  setChallenge(connectionId: string, challenge: string): Effect.Effect<void>

  /**
   * Set authenticated pubkey after successful NIP-42 AUTH
   */
  setAuthPubkey(connectionId: string, pubkey: PublicKey): Effect.Effect<void>

  /**
   * Record a successful AUTH: pubkey, optional token expiry and identity, and
   * consume the challenge so the same AUTH event cannot be used again.
   */
  setAuth(connectionId: string, grant: AuthGrant): Effect.Effect<void>

  /**
   * Forget a connection's authentication (for example after its token expired).
   */
  clearAuth(connectionId: string): Effect.Effect<void>

  /**
   * Check if a connection is authenticated (false once its token has expired)
   */
  isAuthenticated(connectionId: string): Effect.Effect<boolean>

  /**
   * Get all active connections
   */
  getAll(): Effect.Effect<readonly ConnectionContext[]>

  /**
   * Get connection count (for metrics)
   */
  count(): Effect.Effect<number>
}

// =============================================================================
// Service Tag
// =============================================================================

export const ConnectionManager = Context.Service<ConnectionManager>("ConnectionManager")

// =============================================================================
// In-Memory Implementation
// =============================================================================

type ConnectionMap = Map<string, ConnectionContext>

const makeConnectionManager = (
  connectionsRef: Ref.Ref<ConnectionMap>
): ConnectionManager => ({
  _tag: "ConnectionManager",

  connect: (options) =>
    Ref.modify(connectionsRef, (conns) => {
      const ctx: ConnectionContext = {
        id: options.id,
        connectedAt: new Date(),
        ...(options.remoteAddress !== undefined && { remoteAddress: options.remoteAddress }),
      }
      const updated = new Map(conns)
      updated.set(options.id, ctx)
      return [ctx, updated]
    }),

  disconnect: (connectionId) =>
    Ref.update(connectionsRef, (conns) => {
      const updated = new Map(conns)
      updated.delete(connectionId)
      return updated
    }),

  get: (connectionId) =>
    Ref.get(connectionsRef).pipe(Effect.map((conns) => conns.get(connectionId))),

  update: (connectionId, updater) =>
    Ref.modify(connectionsRef, (conns) => {
      const existing = conns.get(connectionId)
      if (!existing) {
        return [undefined, conns]
      }
      const updated = new Map(conns)
      const newCtx = updater(existing)
      updated.set(connectionId, newCtx)
      return [newCtx, updated]
    }),

  setChallenge: (connectionId, challenge) =>
    Ref.update(connectionsRef, (conns) => {
      const existing = conns.get(connectionId)
      if (!existing) return conns
      const updated = new Map(conns)
      updated.set(connectionId, { ...existing, challenge })
      return updated
    }),

  setAuthPubkey: (connectionId, pubkey) =>
    Ref.update(connectionsRef, (conns) => {
      const existing = conns.get(connectionId)
      if (!existing) return conns
      const updated = new Map(conns)
      updated.set(connectionId, { ...existing, authPubkey: pubkey })
      return updated
    }),

  setAuth: (connectionId, grant) =>
    Ref.update(connectionsRef, (conns) => {
      const existing = conns.get(connectionId)
      if (!existing) return conns
      const { challenge: _consumed, ...rest } = existing
      const updated = new Map(conns)
      updated.set(connectionId, {
        ...rest,
        authPubkey: grant.pubkey,
        ...(grant.expiresAt !== undefined ? { authExpiresAt: grant.expiresAt } : {}),
        ...(grant.sub !== undefined ? { authSub: grant.sub } : {}),
        ...(grant.clientId !== undefined ? { authClientId: grant.clientId } : {}),
      })
      return updated
    }),

  clearAuth: (connectionId) =>
    Ref.update(connectionsRef, (conns) => {
      const existing = conns.get(connectionId)
      if (!existing) return conns
      const {
        authPubkey: _pk,
        authExpiresAt: _exp,
        authSub: _sub,
        authClientId: _client,
        ...rest
      } = existing
      const updated = new Map(conns)
      updated.set(connectionId, rest)
      return updated
    }),

  isAuthenticated: (connectionId) =>
    Ref.get(connectionsRef).pipe(
      Effect.map((conns) => activeAuthPubkey(conns.get(connectionId)) !== undefined)
    ),

  getAll: () =>
    Ref.get(connectionsRef).pipe(Effect.map((conns) => Array.from(conns.values()))),

  count: () => Ref.get(connectionsRef).pipe(Effect.map((conns) => conns.size)),
})

// =============================================================================
// Service Layer
// =============================================================================

/**
 * In-memory ConnectionManager layer
 */
export const ConnectionManagerLive = Layer.effect(
  ConnectionManager,
  Ref.make<ConnectionMap>(new Map()).pipe(Effect.map(makeConnectionManager))
)
