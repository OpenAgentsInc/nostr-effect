/**
 * AuthService
 *
 * NIP-42 authentication service that integrates with ConnectionManager.
 * Handles challenge generation, storage, and auth event verification.
 */
import { Context, Effect, Layer, Redacted } from "effect"
import { ConnectionManager, activeAuthPubkey } from "./ConnectionManager.js"
import { EventService } from "../../services/EventService.js"
import {
  verifyAuthEvent,
  generateChallenge,
  DEFAULT_TRIFOLD_MAX_AUTH_AGE,
  DEFAULT_TRIFOLD_SCOPES,
  type Nip42Config,
} from "./nip/modules/Nip42Module.js"
import { TOKEN_TAG_NAME } from "../../core/Nip42.js"
import type { NostrEvent, PublicKey, RelayMessage } from "../../core/Schema.js"
import type { CryptoError, InvalidPublicKey } from "../../core/Errors.js"

// =============================================================================
// Types
// =============================================================================

export interface AuthResult {
  readonly success: boolean
  readonly pubkey?: PublicKey
  readonly message: string
  /**
   * Trifold mode: a fresh challenge the client must use to retry. Every AUTH
   * attempt consumes the connection's challenge, so a failed attempt is answered
   * with a new one (send it as `["AUTH", challenge]`).
   */
  readonly challenge?: string
}

// =============================================================================
// Service Interface
// =============================================================================

export interface AuthService {
  readonly _tag: "AuthService"
  /** Whether this deployment requires authentication for group writes. */
  readonly authRequired: boolean

  /**
   * Get or create a challenge for a connection
   * If a challenge already exists, returns it; otherwise creates a new one
   */
  getChallenge(connectionId: string): Effect.Effect<string>

  /**
   * Create a new challenge for a connection (replacing any existing one)
   */
  createChallenge(connectionId: string): Effect.Effect<string>

  /**
   * Handle an AUTH message from a client
   * Verifies the auth event and updates connection state if valid
   */
  handleAuth(
    connectionId: string,
    authEvent: NostrEvent
  ): Effect.Effect<AuthResult, CryptoError | InvalidPublicKey>

  /**
   * Trifold mode: if a connection that authenticated has since passed its
   * token's expiry, forget the authentication and issue a fresh challenge so
   * the client can AUTH again. Returns that challenge, or undefined when there
   * is nothing to do (always undefined outside Trifold mode).
   */
  reauthChallenge(connectionId: string): Effect.Effect<string | undefined>

  /**
   * Check if a connection is authenticated
   */
  isAuthenticated(connectionId: string): Effect.Effect<boolean>

  /**
   * Get the authenticated pubkey for a connection (if any)
   */
  getAuthPubkey(connectionId: string): Effect.Effect<PublicKey | undefined>

  /**
   * Build an AUTH challenge message to send to the client
   */
  buildAuthMessage(challenge: string): RelayMessage
}

// =============================================================================
// Service Tag
// =============================================================================

export const AuthService = Context.Service<AuthService>("AuthService")

// =============================================================================
// Service Implementation
// =============================================================================

const make = (config: Nip42Config) =>
  Effect.gen(function* () {
    const connectionManager = yield* ConnectionManager
    const eventService = yield* EventService

    const getChallenge: AuthService["getChallenge"] = (connectionId) =>
      Effect.gen(function* () {
        const conn = yield* connectionManager.get(connectionId)
        if (conn?.challenge) {
          return conn.challenge
        }
        // Create a new challenge
        const challenge = generateChallenge()
        yield* connectionManager.setChallenge(connectionId, challenge)
        return challenge
      })

    const createChallenge: AuthService["createChallenge"] = (connectionId) =>
      Effect.gen(function* () {
        const challenge = generateChallenge()
        yield* connectionManager.setChallenge(connectionId, challenge)
        return challenge
      })

    const trifold = config.trifold

    /** Fail an AUTH attempt. In Trifold mode the challenge is consumed, so issue a new one. */
    const reject = (connectionId: string, message: string): Effect.Effect<AuthResult> =>
      Effect.gen(function* () {
        if (!trifold) return { success: false, message }
        const challenge = generateChallenge()
        yield* connectionManager.setChallenge(connectionId, challenge)
        return { success: false, message, challenge }
      })

    const handleAuth: AuthService["handleAuth"] = (connectionId, authEvent) =>
      Effect.gen(function* () {
        // Get the connection's challenge
        const conn = yield* connectionManager.get(connectionId)
        if (!conn) {
          return {
            success: false,
            message: "error: connection not found",
          }
        }

        if (!conn.challenge) {
          return yield* reject(connectionId, "error: no challenge issued for this connection")
        }

        // Verify the auth event
        const maxAuthAge = trifold
          ? (trifold.maxAuthAgeSeconds ?? DEFAULT_TRIFOLD_MAX_AUTH_AGE)
          : (config.maxAuthAge ?? 600)
        const result = yield* verifyAuthEvent(
          authEvent,
          conn.challenge,
          config.relayUrls,
          maxAuthAge
        ).pipe(Effect.provideService(EventService, eventService))

        if (!result.valid) {
          return yield* reject(connectionId, result.error ?? "auth-required: invalid auth event")
        }

        const pubkey = result.pubkey!

        if (!trifold) {
          // Set the authenticated pubkey on the connection
          yield* connectionManager.setAuthPubkey(connectionId, pubkey)
          return { success: true, pubkey, message: "" }
        }

        // Trifold mode: the event must also carry a token that proves a Trifold login for this pubkey.
        const tokenTags = authEvent.tags.filter((tag) => tag[0] === TOKEN_TAG_NAME)
        const rawToken = tokenTags.length === 1 ? tokenTags[0]![1] : undefined
        if (typeof rawToken !== "string" || rawToken === "") {
          return yield* reject(connectionId, "auth-required: access token required")
        }

        const verified = yield* trifold.verifier
          .verify(Redacted.make(rawToken), {
            requiredScopes: trifold.requiredScopes ?? DEFAULT_TRIFOLD_SCOPES,
          })
          .pipe(
            Effect.map((token) => ({ ok: true as const, token })),
            Effect.catch((error) =>
              // The reason goes to the server log. The token never does, and the client only gets a coarse message.
              Effect.logWarning(`trifold auth rejected (${error.reason}) on ${connectionId}`).pipe(
                Effect.as({ ok: false as const })
              )
            )
          )
        if (!verified.ok) {
          return yield* reject(connectionId, "auth-required: invalid access token")
        }

        const token = verified.token
        if (token.nostrPubkey === undefined || token.nostrPubkey !== pubkey) {
          return yield* reject(connectionId, "auth-required: access token is not bound to this pubkey")
        }
        if (token.expiresAt <= Date.now() / 1000) {
          return yield* reject(connectionId, "auth-required: access token expired")
        }

        yield* connectionManager.setAuth(connectionId, {
          pubkey,
          expiresAt: token.expiresAt,
          sub: token.sub,
          ...(token.clientId !== undefined ? { clientId: token.clientId } : {}),
        })
        return { success: true, pubkey, message: "" }
      })

    const reauthChallenge: AuthService["reauthChallenge"] = (connectionId) =>
      Effect.gen(function* () {
        if (!trifold) return undefined
        const conn = yield* connectionManager.get(connectionId)
        // Only a connection that authenticated and has since lapsed is re-challenged.
        if (conn?.authPubkey === undefined || activeAuthPubkey(conn) !== undefined) return undefined
        yield* connectionManager.clearAuth(connectionId)
        const challenge = generateChallenge()
        yield* connectionManager.setChallenge(connectionId, challenge)
        return challenge
      })

    const isAuthenticated: AuthService["isAuthenticated"] = (connectionId) =>
      connectionManager.isAuthenticated(connectionId)

    const getAuthPubkey: AuthService["getAuthPubkey"] = (connectionId) =>
      Effect.gen(function* () {
        const conn = yield* connectionManager.get(connectionId)
        return activeAuthPubkey(conn)
      })

    const buildAuthMessage: AuthService["buildAuthMessage"] = (challenge) =>
      ["AUTH", challenge] as RelayMessage

    return {
      _tag: "AuthService" as const,
      authRequired: config.authRequired === true,
      getChallenge,
      createChallenge,
      handleAuth,
      reauthChallenge,
      isAuthenticated,
      getAuthPubkey,
      buildAuthMessage,
    }
  })

// =============================================================================
// Service Layer
// =============================================================================

/**
 * Create AuthService layer with NIP-42 configuration
 */
export const makeAuthServiceLayer = (config: Nip42Config) =>
  Layer.effect(AuthService, make(config))
