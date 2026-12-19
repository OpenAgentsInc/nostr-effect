/**
 * NIP-42: Authentication of clients to relays
 * https://github.com/nostr-protocol/nips/blob/master/42.md
 *
 * Client-side auth event creation
 */
import type { EventKind, UnixTimestamp } from "./Schema.js"

/** Kind 22242: Client Authentication */
export const CLIENT_AUTH_KIND = 22242 as EventKind

/**
 * Tag carrying a Trifold OAuth access token inside the signed AUTH event.
 *
 * NIP-42's `["AUTH", event]` message has no slot for a token, so a relay that
 * binds a Nostr pubkey to a Trifold login reads it from this tag. The tag is
 * covered by the event signature, and the event is bound to the connection's
 * challenge, so the token is presented once, to one relay, for one connection.
 * Kind 22242 events are never stored or broadcast, and a relay must never log
 * the tag.
 */
export const TOKEN_TAG_NAME = "token"

/** Event template for signing */
export interface EventTemplate {
  kind: EventKind
  created_at: UnixTimestamp
  tags: string[][]
  content: string
}

/**
 * Creates an EventTemplate for an AUTH event to be signed
 * @param relayURL - The URL of the relay
 * @param challenge - The challenge string from the relay
 * @param options.token - Trifold access token to present as a `token` tag (relays in Trifold mode require it)
 */
export function makeAuthEvent(
  relayURL: string,
  challenge: string,
  options: { readonly token?: string } = {}
): EventTemplate {
  const tags: string[][] = [
    ["relay", relayURL],
    ["challenge", challenge],
  ]
  if (options.token !== undefined) tags.push([TOKEN_TAG_NAME, options.token])
  return {
    kind: CLIENT_AUTH_KIND,
    created_at: Math.floor(Date.now() / 1000) as UnixTimestamp,
    tags,
    content: "",
  }
}
