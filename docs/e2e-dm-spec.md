# Voxium E2E DM Protocol Specification (envelope v1 — "olm1" and "megolm1")

Status: **shipped** (multi-device, cross-signing, key and message-key backup,
device linking, secure channels, sealed call signaling and secure voice are
all in; §12–§21) · Engine: vodozemac `=0.11.2` · Envelope: `v1` / engines
`olm1` (pairwise Olm: key shares, call signaling, legacy history) and `megolm1`
(message bodies, §12.2)

This document is normative for the client, the server, and the WASM binding
layer. Anything ambiguous here is a spec bug — fix the doc, not just the code.

---

## 1. Goals and threat model

**Goal:** the server (and anyone who compromises it or its database/backups)
must not be able to read DM message bodies in E2E-enabled conversations, and
must not be able to silently substitute participants' keys without the
participants being able to detect it (safety numbers).

In scope:
- Passive server compromise (DB dump, backup theft, malicious operator reads).
- Active server key-substitution attacks → **detectable** via safety-number
  comparison (§8); TOFU pinning limits the window (§4.4).
- Network attackers (TLS already covers transport; E2E covers TLS termination).

Out of scope:
- Endpoint compromise (malware on a participant's device).
- Metadata (who talks to whom, when, message sizes — the server necessarily sees this).
- Ordinary (non-secure) channel messages: they are readable by the server.
  Group E2E exists only for secure channels (§19) and their voice (§21).
- A malicious *web-served* client build. The Tauri desktop app ships signed
  code via installers, so the server cannot inject code into it; browser dev
  builds trust the serving host by construction.

## 2. Cryptographic protocol

Olm (Matrix's Double Ratchet variant: triple-DH X3DH-style establishment +
Double Ratchet messaging), as implemented by
[vodozemac](https://github.com/matrix-org/vodozemac) — audited by Least
Authority (2022), Apache-2.0.

- **Version pin:** `vodozemac = "=0.11.2"` (Cargo.toml, `packages/crypto-engine`).
  Since 0.10.0 vodozemac carries the defense-in-depth responses to the February
  2026 report: fallible `diffie_hellman()` (all-zero shared-secret check) and
  strict Ed25519 signature verification by default; 0.11 keeps both. The
  0.10.0 → 0.11.1 bump (followed by the 0.11.2 patch) changed neither the
  Olm/Megolm wire format nor the pickle or backup formats — checked
  cross-version in both directions for 0.11.1, so clients on either side of the
  bump interoperate and existing vaults open. Bumps are gated by
  the watch workflow (§10).
- **Session config:** `SessionConfig::version_1()` — the upstream default,
  set explicitly in the binding so an upstream default change cannot silently
  alter the wire format.
- Properties: forward secrecy per message key; break-in recovery via the DH
  ratchet within a session. **No post-quantum protection** — a PQ engine
  (envelope `e` field ≠ `olm1`/`megolm1`) was evaluated and deliberately
  deferred (§11 item 2, `docs/e2e-pq-evaluation.md`).

## 3. Architecture: the engine boundary

```
UI / stores  →  services/e2e/dmCrypto.ts             (display glue)
             →  services/e2e/e2eService.ts           (orchestration)
             →  services/e2e/vault.ts                (IndexedDB persistence; mints the pickle key)
             →  @voxium/crypto-engine                (wasm-bindgen binding + the constructions below)
             →  vodozemac (Rust→WASM)                (Olm, Megolm, Ed25519, Curve25519, pickles)

voiceStore   →  services/e2e/secureVoiceKeys.ts      (media keys: mint, ratchet, seal over Olm)
             →  services/e2e/voiceFrameTransform.ts  (worker handle; raw keys posted to it)
             →  workers/voiceFrameCrypto.worker.ts   (encoded-frame transforms)
             →  services/e2e/voiceFrameCipher.ts     (the §21 frame cipher, over WebCrypto)
```

**Where cryptographic logic lives.** In three places, and nowhere else. This
is a decision, recorded at the end of this section.

1. **vodozemac** holds the protocols: Olm session establishment and its Double
   Ratchet, Megolm and its ratchet, their MACs and signatures, Ed25519 signing
   and strict verification, Curve25519, one-time and fallback keys, and the
   encryption of every pickle (§7).
2. **The engine crate** (`packages/crypto-engine/src/lib.rs`) implements no
   primitive of its own: SHA-512 is RustCrypto `sha2`, AES-256-GCM is RustCrypto
   `aes-gcm`, and randomness is `OsRng`, which in WASM reads the runtime's
   `crypto.getRandomValues`. It does compose those primitives into constructions
   of its own, and these are all of them:

   | Construction | Over | Entry point | Spec |
   |---|---|---|---|
   | Device safety number: `d(0) = seed`, `d(i+1) = SHA-512(d(i) ‖ seed)` for 5200 rounds, with `seed = "voxium-sn-v1" ‖ ed25519 (32 raw bytes) ‖ curve25519 (32 raw bytes) ‖ userId`; the first 30 bytes of `d(5200)` as six 5-byte big-endian groups mod 100000, 30 digits a party, the two halves sorted and joined | public keys | `safety_number` | §8 |
   | Account safety number: the same 5200 rounds and digits, with `seed = "voxium-sn-master-v1" ‖ master key (Ed25519, 32 raw bytes) ‖ userId` | public keys | `master_safety_number` | §8, §14 |
   | Linking code: one SHA-512 over `"voxium-link-v1" ‖ userId ‖ 0x00 ‖ deviceId ‖ 0x00 ‖ curve25519 (base64 text) ‖ 0x00 ‖ ed25519 (base64 text)`, its first 10 bytes in base32 | public keys | `linkingCode` | §17.1 |
   | Recovery key: 32 bytes from `OsRng` and the checksum byte `SHA-512("voxium-recovery-key-v1" ‖ secret)[0]`, in base32 | a secret | `generateRecoveryKey`, `isRecoveryKeyWellFormed` | §15.2 |
   | Message-backup subkey: `SHA-512("voxium-msgbackup-v1" ‖ master_seed)[..32]`, the one place the crate derives a secret key | a secret | `message_backup_key` (internal) | §16.1 |
   | Sealed secrets: AES-256-GCM, a random 12-byte nonce prepended, a context string as AAD; under the pickle key (the vault's `master_secret`), the recovery key (the backup blob) and the message-backup subkey (backed-up session keys) | secrets | `EngineMasterKey.seal` / `fromSealed`, `sealForBackup` / `openMasterKeyBackup`, `sealSessionKey` / `openSessionKey`, and the generic `sealSecret` / `openSecret` | §14.5, §15.3, §16.2 |
   | Attachments: AES-256-GCM under a random 32-byte key and 12-byte nonce per file | file bytes | `encryptAttachment` / `decryptAttachment` | §13 |

   Beyond these the crate encodes (base64, base32, UTF-8), wraps vodozemac
   types, and runs the checks that keep the account's private keys inside it:
   the reserved seal contexts, the refusal of a device-approval payload
   anywhere but its own entrance, and the match against the published key of a
   master key that was recovered or transferred (§14.4, §15.3).
3. **The secure-voice frame cipher runs in JavaScript**, over WebCrypto, by the
   construction §21.2 and §21.4 specify. It is the one cryptographic
   construction outside the engine.
   - `apps/desktop/src/services/e2e/voiceFrameCipher.ts` computes the
     sender-key ratchet (HKDF-SHA256, `ratchetVoiceKey`), builds each frame's
     IV (`seq ‖ keyId ‖ 0×7`) and AAD, encrypts and decrypts every encoded
     frame with AES-256-GCM (`crypto.subtle`, keys imported non-extractable),
     and keeps the receiver's 3-generation key ring, its one-step trial
     ratchet and the 128-frame replay window. The cipher runs in the frame
     worker; its `ratchetVoiceKey` also runs on the main thread, where
     `secureVoiceKeys.ts` ratchets its own key on an arrival.
   - `apps/desktop/src/services/e2e/secureVoiceKeys.ts` mints each fresh
     32-byte media key with `crypto.getRandomValues`, ratchets its own key on
     an arrival, and posts raw keys to the worker. Raw media keys sit in
     JavaScript memory, on the main thread and in the worker, for the life of
     a call session. They are never persisted, and a session restart mints a
     new key with a fresh counter (§21.5). Teardown zero-fills only the current
     key on the main thread: superseded generations, the peers' keys decoded
     on the main thread and the base64 copies inside sealed-key plaintexts are
     left to the garbage collector, and the worker's copies go, unwiped, with
     the terminated worker.

**Also in JavaScript, and none of it a construction:**

- **Randomness** for E2E, only ever from `crypto.getRandomValues` (the source
  the engine's `OsRng` reads as well). The pickle key (`services/e2e/vault.ts`,
  §7.3) and the media keys are secrets. The session epochs of secure voice
  (`secureVoiceKeys.ts`) and of DM call signaling
  (`services/e2e/callCrypto.ts`), 16 characters of a 64-character alphabet
  drawn from 16 random bytes (96 bits), are not secret but are
  security-bearing: their unpredictability is what stops an envelope withheld
  from one session being accepted in a later one (§20, §21.3). The device id
  (`services/e2e/e2eService.ts`) is an identifier and is not security-bearing.
- **Two digests outside E2E, over public input.**
  `apps/desktop/src/utils/sha256.ts` is a hand-written synchronous SHA-256: it
  names the vault database of a desktop build for another server after that
  server's API origin (§7, `serverVaultNamespace`), and a test pins it against
  `node:crypto`. `packages/shared/src/pow.ts` hashes with WebCrypto SHA-256 to
  solve the registration proof-of-work. Neither carries a secret, and neither
  is security-bearing for E2E.

Nothing else in `apps/desktop/src` or `packages/shared` derives, hashes, signs,
MACs or encrypts. Three hashes there are not cryptography: FNV-1a picking a
space icon's colour (`components/server/ServerIcon.tsx`), a multiply-by-31
string hash picking an avatar's colour (`components/common/Avatar.tsx`), and
the same kind giving each screen-share reaction its jitter
(`components/voice/Reactions.tsx`). Server-side cryptography (token digests,
sealed webhook secrets, the proof-of-work HMAC) protects the server's own
data, never touches E2E material, and is outside this section.

**What JavaScript holds.** The account's private keys never become JavaScript
values: the Olm identity and one-time keys leave vodozemac only inside an
encrypted pickle, and the cross-signing master secret is assembled, sealed,
transferred and opened only inside the engine (§14.4, §15.3). JavaScript does
hold the pickle key, the key at rest that guards every pickle and the sealed
master secret (§7.3); the secure-voice media keys, in memory for a call; and,
in transit, Megolm session keys while they are shared or received (as Olm
plaintext, §12.3, §12.4) or backed up and restored (as the plaintext the
engine seals and opens, §16.2), attachment keys and IVs inside the encrypted
message payload (§13), the recovery key while it is shown or typed (§15.2),
and message plaintext itself, which the vault also keeps unsealed in its `pt:`
cache (§7), the attachment keys and IVs of each message with it.

**Binding rule (hard):**

- A new cryptographic construction goes into the engine crate, composed from
  vodozemac or a vetted RustCrypto crate, specified in this document and added
  to the table above. Never into JavaScript.
- JavaScript calls WebCrypto (`crypto.subtle`) for E2E only to run the §21
  frame cipher, exactly as §21.2 and §21.4 specify. `voiceFrameCipher.ts` and
  the key lifecycle in `secureVoiceKeys.ts` are cryptographic code: a change to
  either takes the same review as a change to the engine.
- Every random value E2E depends on comes from `crypto.getRandomValues`, never
  `Math.random`. No secret enters a primitive Voxium implements itself: the
  engine implements none, and the one in JavaScript (the synchronous SHA-256
  above) hashes a public origin.

**Why the frame cipher stays in JavaScript (decided 2026-11-18, issue #175).**
The alternative was to move the cipher and its ratchet into the engine and load
the WASM inside each frame worker, so that media keys and nonces would never
live in JavaScript. That costs a WASM instance per worker and a call across the
WASM boundary for every encoded frame, about fifty a second per sender in each
direction. It was judged worse than a small construction of standard WebCrypto
primitives, specified in §21 and tested against that specification written out
a second time by hand over `node:crypto`. Native clients implement the same
construction in their own core: the frame format and the ratchet of §21 are
the contract, not the TypeScript file.

**Not yet in step: the crate's own text.** The description in
`packages/crypto-engine/Cargo.toml` (which wasm-pack copies into the committed
`pkg/package.json`), the header of `src/lib.rs`, and two comments in its body
still describe a marshalling-only crate: the recovery-key note that cites §1
for a slow KDF the crate "is not allowed to implement", and the Megolm
section's "this is marshalling only". The header also names three digests
where the table above lists every construction. This section is the
reference. All of that text is corrected at the crate's next rebuild: CI's
`check:wasm-fresh` hashes `Cargo.toml` and every `src/**/*.rs`, so none of it
can change without rebuilding the committed `pkg/`.

The engine is versioned: envelopes carry `e: "olm1"` (pairwise) or
`e: "megolm1"` (message bodies, §12.2), and
`engine_version()` reports `olm1/vodozemac-0.11.2` (diagnostics only;
envelopes carry the scheme id, never this string). A future engine (e.g.
post-quantum) is introduced as `e: "<new-id>"` — clients negotiate by
re-establishing sessions; old envelopes remain decodable from the cache.

## 4. Key hierarchy & authenticated key distribution

Each user may register up to `E2E_LIMITS.MAX_DEVICES` (5) devices — see §12
for the multi-device protocol. A device is a vodozemac `Account` holding:

| Key | Type | Role |
|---|---|---|
| `ed25519Key` | Ed25519 | **Device signing root.** Signs all published key material. Anchor of the safety number. |
| `curve25519Key` | Curve25519 | Olm identity key (session establishment DH). |
| one-time keys | Curve25519 | Single-use pre-keys, consumed per inbound session. |
| fallback key | Curve25519 | Reusable pre-key handed out when OTKs are exhausted (prevents drain-DoS). |

All binary values crossing any boundary are **unpadded standard base64**
(vodozemac's canonical encoding). 32-byte keys are exactly 43 chars, Ed25519
signatures exactly 86 chars — validated by regex on the server.

Keys and signatures are taken only in their **canonical** form: the one string
that decoding and encoding again without padding gives back. The last
character of a key carries 2 bits past its 32 bytes, that of a signature 4
past its 64, and they must be zero (`E2E_KEY_B64_RE`, `E2E_SIGNATURE_B64_RE`
restrict that character). A lenient decoder drops those bits and reads such a
string as the canonical one; vodozemac refuses it. Accepted by the server, a
key or signature in that form would be read as missing by every client: a
self-signature resent in it would make the account read as having no key,
device signatures in it would make devices read unsigned, one-time and
fallback keys in it would be unusable. So every route that takes a key or a
signature answers 400 to any other form before writing anything: the
registration (both identity keys, the device signature, every one-time key
and the fallback key with their signatures), `POST /e2e/devices/me/keys` (the
same pre-keys; it reads its device row first, the others read nothing before
the check), `PUT /e2e/master-key` (the key, its self-signature and every
device signature) and `POST /e2e/devices/:deviceId/signature`; and the
server's signature check itself (`verifyEd25519Signature`) refuses a key or a
signature in another form. On clients the same two patterns check the
account key and its self-signature, every device's cross-signature, and the
keys the parsers of decrypted peer data read (an attachment's key, a
secure-voice key); every other key and signature the server serves (a device
list's identity keys and self-signatures, a claimed bundle's keys and
signatures) is checked for its type only and reaches vodozemac, whose own
decoding refuses any other form.

### 4.1 Signature canonicals

Signed with the device's Ed25519 key over UTF-8 strings with a versioned
domain prefix (`packages/shared/src/e2e.ts` is the single source of truth):

```
device binding:  voxium-e2e-v2|device|<userId>|<deviceId>|<curve25519_b64>|<ed25519_b64>
key binding:     voxium-e2e-v2|key|<userId>|<deviceId>|<curve25519_identity_b64>|<keyId_b64>|<key_b64>
```

Every field is included so neither the server nor a MITM can splice keys
across users, devices, or identities: a one-time key is bound to the user, the
**device**, AND the identity key it belongs to. There is no v1 verification
path anywhere — the domain string changed with multi-device (§12.1).

### 4.2 Registration (`PUT /api/v1/e2e/devices`)

Client sends `{curve25519Key, ed25519Key, deviceSignature, oneTimeKeys[],
fallbackKey}` where every key entry is `{keyId, key, signature}`. The server:

1. Validates all encodings (regexes above).
2. **Verifies every signature** (Node ed25519, `utils/e2eVerify.ts`). This is
   hygiene, not trust: it stops broken clients from publishing key material
   every peer would reject. The authoritative verification is client-side (§4.3).
3. Upserts the device; replacing a device **deletes all previous one-time
   keys** (they belong to the dead account) in the same transaction.

An account holds up to `E2E_LIMITS.MAX_DEVICES` (5) devices (§12). Re-registering
a `deviceId` with a different identity replaces that device and invalidates its
previous install; the account's other devices are untouched. Peers see the
change (§12.5).

Re-registering a `deviceId` with the **same** identity keys (both
`curve25519Key` and `ed25519Key` equal to the stored ones) is validated in
full like any registration and still **replaces the published one-time keys and
the fallback key** with the request's, but changes nothing a peer reads as the
device list: the stored device signature and the account cross-signature
(§14.2) are kept, the device's inbox is kept, and the device-list version is not
bumped (the answer carries the current one).

#### Proof of the account password

A signed-in session alone does not change which devices an account has. A
registration that would **add** a device, or give an existing `deviceId`
**new identity keys**, is accepted only with one of two proofs:

- the account password in the body (`password`, an optional string). The
  server checks it after the body is validated and before anything about the
  device is decided, whatever the device state: a wrong one is refused with
  400 `Password is incorrect` and nothing is written; an empty one is 400
  `Password is required`;
- or a session opened by a credential sign-in (the password, the two-factor
  step, the sign-up completion, a password change or a sign-out of every other
  session) at most `FRESH_SIGN_IN_PROOF_SECONDS` (900 seconds, the life of a
  sign-in's first access token) ago, judged on the database's clock.
  A session that an old refresh token, issued before sessions existed, was
  upgraded into proves nothing, and neither does a token that names no
  session.

Without either proof the server answers 403
`Your password is required to set up encryption on this device`
(`DEVICE_PASSWORD_REQUIRED_MESSAGE`) and writes nothing. At the device limit
the 409 of the limit is answered first. The same `deviceId` with the same
identity keys needs no proof: it is what a retry and a second start send. So a
device that registers right after its sign-in is never asked for the password;
one that registers later (a revoked device starting again, an install whose
local keys were lost, a first start long after the sign-in) is.

A client that receives that 403 asks the person for the account password and
sends it with **that one** registration request. It never stores it, never
logs it and never sends it again on a later request by itself. Wrong passwords
count against the same per-session budget as the other routes that ask a
signed-in session for the account password (`rateLimitPasswordStepUp`); a
registration that carries no password never spends it.

The same two proofs, and nothing less, replace the account's key (§14.6) and
replace or delete its backups (§15.5, §16.2).

### 4.3 Bundle claim (`POST /api/v1/e2e/bundles/:userId/:deviceId`)

Guards: requester must share a conversation with the target (limits pre-key
harvesting); per-user rate limit (`e2eBundle`, 150/min) further slows draining (sized for
the worst legitimate burst: a secure channel's first rotation claims one bundle
per member device without a session, about 25 members × 5 devices, §19.4);
fallback key guarantees exhaustion is never a hard DoS.

The server pops the oldest OTK **atomically**
(`DELETE … WHERE id = (SELECT … FOR UPDATE SKIP LOCKED) RETURNING`) so
concurrent claims can never receive the same one-time key. When none remain it
returns the (reusable) fallback key, marked `type: "fallback"`.

**Client-side verification — MANDATORY before any session is built**
(`e2eService.ensureOlmSession` / `pinDevice`):

1. Verify `deviceSignature` over the device canonical with the bundle's
   `ed25519Key` (binds ed25519 ↔ curve25519 ↔ userId).
2. Verify the pre-key's `signature` over the key canonical with the same
   `ed25519Key` (binds the pre-key to that identity).
3. Compare `(curve25519Key, ed25519Key)` against the **pinned identity** for
   that user (§4.4). Mismatch → hard `E2EIdentityChangedError`; nothing is
   sent until the user explicitly accepts the new identity.
4. Only then: `Account::create_outbound_session` (vodozemac re-checks the DH
   contribution; vodozemac rejects all-zero shared secrets since 0.10.0).

Inbound (`createInboundSession`) passes the **pinned** identity key to
vodozemac, which rejects pre-key messages not created by that identity.

### 4.4 Trust model

Trust-on-first-use: the first identity seen for a peer is pinned in the vault.
An empty answer (no device, no account key: an account that has not started
the app yet) is not an identity, so it is never the baseline; the first device
list that names a device or an account key is (§12.5).
Safety-number comparison (§8) upgrades a pin to *verified*. Any later change
is a hard error surfaced in the UI (shield-alert badge + warning modal) and
requires explicit "Accept new keys". Accepting re-pins (unverified) and drops
the dead session.

## 5. Conversations are born encrypted

**There is no enable step.** `Conversation.encryptedAt` is `NOT NULL DEFAULT
now()`, set by the database when the row is created, so a conversation is
encrypted from its first millisecond and every DM ever sent in it is
ciphertext.

`POST /api/v1/dm/:conversationId/encryption` — the old opt-in route — was
removed in the always-on cutover (migration `20260801140000_e2e_always_on`,
`docs/e2e-always-on-plan.md` §4.2, §6.1), together with the
`dm:encryption_enabled` event and the `type: system` notice it emitted. The
same migration deleted all pre-cutover DM history, so there is no plaintext
history left to reason about either.

What survives from the old behaviour is the part that mattered: the server
rejects plaintext user messages in a conversation — an outdated client gets a
hard 400 ("This conversation is end-to-end encrypted; update your client to
send messages"), never a silent downgrade. It is now the only path.

## 6. Message envelope

`Message.content` for `Message.encrypted = true` rows is exactly:

```json
{"v":1,"e":"olm1","t":<0|1>,"b":"<unpadded-base64 olm ciphertext>"}
```

- `v` envelope version · `e` engine id · `t` Olm message type (0 = pre-key,
  1 = normal) · `b` ciphertext from `Session::encrypt`.
- Server validation (`parseE2EEnvelope`, shared): strict JSON shape (exactly 4
  keys), engine/type whitelist, base64 charset, ≤ 32 768 chars. **Never
  sanitized** (sanitizeText would corrupt ciphertext), never mention-resolved,
  never searched server-side: DMs have no server search route since 2.1 (the
  client searches its decrypted history), and the server's channel search
  excludes secure channels outright (§19.5).
- Server-side enforcement in an encrypted conversation: `encrypted: true`
  required, valid envelope required. **Attachments** are accepted only as
  opaque encrypted blobs (§13); **edits** are accepted only as a fresh
  encrypted envelope under the same message id (§7.1, §9.1). Deletes and
  reactions work normally (metadata).
- Client plaintext limit stays `MESSAGE_MAX` (4000 chars) pre-encryption.

## 7. Client persistence (vault)

Per account, IndexedDB `voxium-e2e-v2-{userId}` (`services/e2e/vault.ts`,
`VAULT_DB_PREFIX`; a vault under the older `voxium-e2e-{userId}` name predates
the always-on cutover and is dropped when the new one opens). A desktop build
for another server names it
`voxium-e2e-v2-{userId}-s<first 16 hex digits of the SHA-256 of the API origin>`
(`serverVaultNamespace`, `vaultDbName`), so builds for different servers keep
separate vaults; the official desktop build and every browser build keep the
plain name:

| Key | Value |
|---|---|
| `account` | Olm account pickle (encrypted **inside vodozemac** under the pickle key: AES-256-CBC with PKCS#7 padding and an HMAC-SHA-256 truncated to 8 bytes, the AES key, the HMAC key and the IV all expanded from the pickle key by HKDF-SHA-256, salt one zero byte, info `Pickle`) |
| `master_secret` | our account master key, sealed (§14.5) |
| `master:{userId}` | pinned account master key of a user (public material, §14) |
| `session:{userId}:{deviceId}` | pairwise Olm session pickle, per device (same encryption); a `:fb` suffix holds the glare-fallback session |
| `session:{userId}` | legacy pairwise session pickle from before multi-device (history only) |
| `identity:{peerUserId}:{deviceId}` | pinned `{curve25519Key, ed25519Key, verified}`, per device |
| `dlv:{userId}` | last seen / acknowledged device list (drives the injection warning, §12.5); first written by the first list that names a device or an account key |
| `gs:{conversationId}` | our outbound Megolm session (pickle + rotation bookkeeping) |
| `igs:{sessionId}` | an inbound Megolm session + the attribution it arrived under |
| `pks:{createdAt}\|{shareId}` | a claimed key share not imported yet, as the inbox returned it (Olm ciphertext + routing fields, whether a leasing claim handed it out, refused look-ups counted; §12.3) |
| `pka:{shareId}` | an acknowledgement this device owes the server for a claimed share it is done with: the share id and when it was noted, nothing else (§12.3) |
| `history_pull` | an unfinished message-key history pull: the account key's public half, the cursor of the next page and the page requests made so far (§16.3) |
| `pt:{messageId}` | decrypted plaintext `{conversationId, text, editedAt, authorId?, createdAt?, sessionId?, messageIndex?}`; `createdAt` is the server's time of the row (the POST or PATCH answer for an own send or edit, the row as served for a decrypt) |
| `mi:{sessionId}:{messageIndex}` | the one `{messageId, editedAt}` this ratchet position was shown as (§9.1) |
| `ptpurge:read-only:{conversationId}` | `{at}`: when the purge of a read-only conversation's `pt:` entries ended, after a conversation list confirmed it read-only; cleared when a list serves the conversation live (§9.1) |
| `ptpurge:cleared:{conversationId}` | `{at, level}`: when the purge of a cleared history ended, and the floor it purged up to (`level`, milliseconds since the epoch); a record never moves back (§9.1) |
| `ptpurge:gone:{scope}` | `{at}`: when the purge of a scope the server answered `gone` to the cache sweep ended; cleared before each such purge (§9.1, "What a device asks about its cache") |
| `cache_sweep` | `{at, after, failedAt?}`: when the device's last sweep of its cache ended (its clock; `0` when none ended), the `pt:` key its next walk resumes after (`null`: from the start), and when a run last failed (set by a failure, gone with the next run that ends) (§9.1) |
| `claim_sent` | `{at}`: when a claim of the key-share inbox last left; its page may still be leased (§7.4) |
| `key_backup_writes` | `{pending?: {baseline, checkedAt?}, unconfirmed, confirmed?}`: this device's key backup writes: the record of one not confirmed yet (the SHA-256 of the baseline blob, `null` for none, and when a check first found it still stored), the SHA-256 of every blob it sealed in a write never confirmed (the last 32, kept when the record goes) and that of the blob whose recovery key it showed last; written before each write is sent (§15.7) |
| `repair:{name}` | `{at}`: when a repair ran on this vault: `repair:outbound-sessions-rotated` once; `repair:fallback-key-uploaded` when this device last made a fallback key to be sent, written before the request that may send it and again once the server took it (§7.4) |
| `vault_owner` | the random token of the page that owns the vault; every write checks it in its own transaction (§7.4) |

Only the `pickle` fields (by vodozemac) and `master_secret` (sealed by the
engine, §14.5) are encrypted, both under the pickle key.
Everything else in a record — session ids, device ids, counters, and the
plaintext cache — is readable by anyone who can read the IndexedDB file. **No
raw Megolm or Olm key material is ever stored outside a pickle**: key-share
retries re-derive the key from the encrypted inbound session via
`exportAtFirstKnownIndex()` rather than keeping a copy (§12.4).

### 7.1 Why a plaintext cache is load-bearing

Olm ratchet message keys are **one-shot**: a pairwise ciphertext can be
decrypted exactly once (a Megolm ciphertext decrypts again from the pickled
session — which is exactly why §9.1 binds each ratchet position to one
message). Every fetch from the server returns ciphertext, so the client
decrypts each message once (socket event or history fetch) and serves every
later render from the cache, keyed by server message id. Own sent messages are
cached at send time (Olm does not encrypt-to-self). An encrypted message whose
plaintext is not in the vault (new install, cleared storage) renders an honest
"Unable to decrypt" placeholder until the message keys are restored: history
follows the account through the message-key backup (§16) and device linking
(§17), not through the local cache.

### 7.2 Ordering

All account/session mutations run through a serial queue and are re-pickled
to the vault in the same order the ratchet advances.

### 7.3 Pickle key

32 random bytes per account (`crypto.getRandomValues`): the key that guards
every pickle and the sealed master secret (what else JS holds, the unsealed
plaintext cache included, is listed in §3). Pickle
encryption/decryption itself happens inside vodozemac; the binding zeroizes
its copy after each use.

**Storage (Phase C hardening, shipped):** in the Tauri desktop app the key
lives in the **OS credential store** (Windows Credential Manager / macOS
Keychain / Linux Secret Service) under service `app.voxium.e2e-pickle-key`
(a desktop build for another server: `<its identifier>.e2e-pickle-key`),
account = userId, via the `e2e_pickle_key_get/set/delete` Tauri commands (`keyring`
crate v3; the service name is derived on the Rust side of the IPC boundary
from the identifier the build was compiled with, so webview code can only
reach its own build's entries, and inputs are shape-validated). Pre-keychain
installs are migrated out of localStorage on
first load — the plaintext copy is deleted only after a verified read-back
from the keychain. Browser dev builds (and keychain failures) fall back to
localStorage (`voxium_e2e_pk_{userId}`) — fail-soft, because a key that can't
be persisted at all would orphan every pickle in the vault. Backends implement
`PickleKeyProvider` (`services/e2e/pickleKeyProvider.ts`).

**Lifecycle:** logout keeps the key with its vault (§9). Self-service account
deletion removes both from the device it ran on (`forgetLocalE2EState`): the
vault first, then the key, from the credential store and from localStorage
alike (`PickleKeyProvider.remove`; a key that is not there counts as removed).
A key that cannot be removed is logged and does not fail the deletion.

If the pickle key is lost while the vault survives, the client detects
undecryptable pickles and regenerates a fresh identity (safety number
changes — the honest signal).

### 7.4 One page owns the vault

Two tabs of one account in one browser share one vault. Each E2E service
holds the Olm account, the pairwise sessions and the outbound group sessions
in memory and saves them whole, so two live services on one vault would each
advance a copy of their own and the vault would keep whichever was saved
last: a forked pairwise session, one-time keys lost or used twice, two
ciphertexts at one Megolm index. So one page owns a vault at a time
(`services/e2e/vaultOwnership.ts`), and only that page starts a service on it.

- **The lock.** In a secure context the page takes an exclusive Web Lock named
  `voxium-e2e-vault:` and the vault's database name, before the app mounts
  (`components/layout/VaultOwnershipGate.tsx`, in front of the app proper only:
  the public pages, sign-in and sign-up are never behind it). The page holds it
  across every service of that account it starts, and lets it go only once it
  is no longer signed in to the account and its last service has torn down,
  a key-share claim that teardown kept a connection for included (bounded); a
  sign-in back to the same account meanwhile keeps it. A tab that starts
  hidden asks two seconds later, or as soon as it is shown, so that the
  visible tab of a restored session wins. The first request asks for the
  lock only if it is free; one that has not answered within five seconds is
  abandoned, and the page waits as a second tab does (below): in the lock's
  queue while it is visible, so that a free lock reaches it there and the app
  opens after the session check, and a tab that owns the vault keeps it. The
  bound is there only so that the page is never left blank. A grant that
  comes to the abandoned request later is released at once and changes
  nothing: it could only be granted with the lock free. A steal ("Take over
  anyway", below) that has not answered within five seconds is abandoned too,
  and there the page takes the vault by the fence alone (as without Web Locks,
  below), since the person chose to take over; a steal granted after that is
  released at once as well, but by then it has taken the lock from its
  holder, which reads it as stolen if the takeover notice had not ended its
  ownership already. A steal that settles after the page stopped waiting for it
  takes the lock from whoever holds it at that moment, which can be a tab that
  obtained the lock after the asker gave up waiting; that tab loses the vault
  as for any steal. A page that took the vault by the fence alone holds no
  lock, so a tab that gets the lock later through the queue takes the vault
  from it at its first use, without asking it first. With the lock, a page
  reads the vault as its own only while it holds the grant: the loss of the
  grant it holds ends its ownership (a request of its own that it replaced
  does not), it joins no queue while it takes the vault over (a request
  there would wait behind its own lock), and once it owns the vault no
  request of its own waits in the queue.
- **A second tab.** Finding the lock held, a tab shows a screen instead of the
  app and stays off the socket. It waits in the lock's queue while it is
  visible: when the owner closes, crashes, reloads or signs out, the first
  waiting tab in the queue gets the vault, and takes it by itself after asking
  the server whether it is still signed in to that account (only a refusal of
  the session counts as signed out: a 401 to a request sent with a token whose
  renewal had just failed for a passing reason is asked again, on a growing
  wait). Hidden, a waiting tab leaves the queue, and joins it again when it is
  shown, taking the vault at once if it is free then; so an owner that
  reloads while a tab of the account waits in the background gets the vault
  back, and one that closes leaves it to that tab when the person looks at it.
  An owner that reloads while a waiting tab is visible (another window) loses
  the vault to that tab, as when it closes. "Use it here" asks the owner
  (BroadcastChannel `voxium-e2e-vault`) which call it has running, and with one
  the person is told it will end before anything is asked of the owner. The
  owner then ends its calls, stops its service, says `released` once the
  teardown has run, and keeps the lock for the asking tab, which takes it with
  a steal (the lock goes to the queue after ten seconds otherwise). From the
  moment it agrees nothing new starts on the vault in the owner, but its
  token stays until the teardown has settled, so that what a key-share claim
  in flight was handed reaches the vault instead of staying leased on the
  server; the token goes before `released`, and the asker takes the vault only
  after it, so the two never write at once. A steal, a fenced write, a
  `taken` notice or the back/forward cache in that window clears the token at
  once, and `released` is not sent. An owner that does not answer within five
  seconds can be taken over anyway, with a steal. The tab that gave the vault
  up shows a screen of its own; its "Use it here" reloads it, the intent kept
  across the reload in sessionStorage (`voxium_vault_takeover`, one minute),
  and the fresh page asks for the vault. Going into the back/forward cache a
  page gives its vault up; coming back from it, it reloads. A question or a
  release about the vault of an account the page has signed out of (its
  teardown still pending after an account switch) is answered with no call
  and ends nothing of the account it is signed in to now (a page that owns a
  vault without the lock and cannot use it, §7.5, answers nothing then).
- **The fence.** Acquiring the vault writes a random owner token into it
  (`vault_owner`): at once at the start and after a steal, and for a tab that
  got the vault through the queue at its first use of it, once the screen has
  checked its session (an owner that let go because it deleted the account
  does not have its database made again). A write at the acquisition that
  fails is made at the first use too, over whatever token is there (one a
  previous load of the same tab left). Every read-write transaction of the
  vault reads that token first, in the same transaction, and writes only when
  it is the page's own: IndexedDB runs read-write transactions over one store
  one at a time, so no other page's token lands between the check and the
  write. A page that lost the vault and has not heard of it yet (its lock was
  stolen, it was frozen, a message was missed) is refused at its next write;
  its vault then refuses every access (`E2EVaultFencedError`), and its service
  ends as if disposed: no failed-decrypt marker comes of it, and nothing is
  cached, claimed or acknowledged on its behalf. Every path that hands out Olm
  or Megolm ciphertext saves the advanced state first, so a fenced page sends
  nothing from a stale ratchet. What a task asks the server before its first
  write is covered by a read of the token at the start of every task of the
  serial queue, before every request of the service and before each claim of
  the key-share inbox. An access that finds no database (deleted under a
  running service), or no token in it, is refused the same way and makes
  nothing: the page gives the vault up and shows the screen of a tab that
  did, and a reload starts again. Every check of the token on disk outside a
  write (a service start in a page that owns the vault, a `taken` notice,
  the read-back below) is a read that writes nothing and never makes the
  database: an open that would make or upgrade it is abandoned first, and
  leaves nothing behind. The page keeps the vault only when that token is
  its own: another page's token, no token, or no database at all (deleted
  under it, an account deletion in the tab that took over) and it gives the
  vault up. A read that fails gives it up too, except at a service start,
  which fails instead (end-to-end encryption unavailable, nothing opened)
  and is tried again by the next start.
- **What makes a vault.** One write does: the owner token of a page that
  acquires it. The page makes the database only while it holds a session of
  the account: it shows the account's user, and the session is still held
  where that page keeps it. A remembered session is every tab's, so the
  browser's storage answers: a sign-out or an account deletion in another tab
  empties it before this one hears of it. A session that is not remembered
  (or that the browser could not remember, its storage being full) is the
  page's own, and its memory answers, as it always does in the desktop app.
  The tab that deletes an account clears the remembered session from the
  storage, and tells the tabs whose session is not remembered, whichever
  session of the account they hold, before it requests the delete.

  The page asks twice. What another tab just cleared, or said, can reach this
  page a moment later, so the answer before the write may be out of date; the
  answer at the moment the database would be made comes after every delete
  requested before it has run, later than that news. An existing vault is
  claimed on the first answer alone. A page that holds no session writes
  nothing and tells no other tab. Its start is recorded as failed (it can be
  tried again, were the session to come back), and the page signs out at the
  first request the server refuses it. Without the lock (below) such a page
  speaks for no vault when another tab asks, except to name a call of its
  own, and tells the others if it writes its token after all.

  No other open makes the database. In a page that owns the vault, the
  service's own open abandons the making of one that is missing, which leaves
  nothing behind, and the page gives the vault up (above). Both refuse only
  the making: an existing vault is always upgraded by whichever open comes
  first (§7.5, R1).
- **Without Web Locks** (a page served over plain http; where Web Locks
  exist, only after the lock manager refused a request, by throwing or by a
  rejection that is not an abort, or after a steal that did not settle) the
  fence holds alone, and the newest start wins. A start first asks the other
  tabs which call the owner runs, waiting 300 ms at most (not at all without
  a BroadcastChannel): no answer, or no call, and it writes its token and
  tells the other tabs (`taken`); a call, and it writes nothing and shows the
  warning a "Use it here" shows, claiming the vault only if the person agrees
  (otherwise the screen, with "Use it here"). A tab told `taken` checks the
  token on disk and keeps the vault only when it is its own (at once, or at
  its next write when the message is missed), so two starts at once settle
  on the one written last; a start that heard the other's notice while it
  wrote its own token reads the token back the same way before it opens the
  app, and waits on the screen unless the token is its own, a failed read
  included. The making of a missing pickle key, which no transaction of the
  vault covers, is then held behind a claim in localStorage
  (`voxium_vault_start_claim:` and a digest of the vault's name), so that two
  first starts never make two keys. The start that wrote it removes it when
  it ends; one an interrupted start left behind (older than fifteen seconds)
  is removed by the next start of that vault, in either mode.
- **The messages** carry a digest of the vault's name, random page ids and
  nonces, and in an owner's answer the kind of call running (`none`, `voice`
  or `dm`); never a token, a key or a user id. They are courtesy only: nothing
  decides safety on a message alone.
- **The desktop app** runs one instance with one window: the lock is never
  contended there and costs one request per start.

**Repairs.** A vault two tabs used before this can hold what they left behind.
Two repairs run, both only in a page that owns the vault. Every outbound group
session is dropped once per vault (`repair:outbound-sessions-rotated`), so the
next send of each conversation and secure channel starts a new session.

The fallback key the server holds may have lost its private half, and the
account cannot send its current key again (it answers only an unpublished
one), so the repair is a new key. The engine keeps the private half of ONE
key before the current one: a share sealed to a key two rotations old can no
longer be opened, and is discarded as unusable. So a start makes a new
fallback key only when all of these hold, judged in one task of the serial
queue that runs after the start's key-share claim and its master-secret
transfer claim:

1. the start did not register the device (a registration uploads a key);
2. the account in the vault is the one this service last read or wrote,
   compared right before anything is done: another writer (a tab of a build
   from before one page owned the vault) could save over the new key's private
   half. On a difference nothing is uploaded at that start, one-time keys
   included, and one line is logged;
3. the start's key-share claim ran to its end without an error and emptied
   the inbox (no page or request cap reached, no answer lost), no claim of an
   earlier page load can still hold a page leased (the vault records when a
   claim last left, `claim_sent`, and a start within 80 seconds of it — the
   request's deadline, the lease and a margin — waits), no kept share
   (`pks:`) waits in the vault, and the start read the master-secret
   transfers (a transfer it read and could not import stays for the next
   claim, as before; one rotation keeps the key before it);
4. the last fallback key made to be sent is at least 24 hours old by the
   vault's record (`repair:fallback-key-uploaded`), or the vault has no record
   (the first start of this build, which is the repair). A record dated after
   the clock's time now (the clock was set back) is moved to the time read
   now, so the next key comes a full day after that start, never earlier, and
   never not at all. A clock set forward lets one come early, and no other
   condition stops that (the 80 seconds of the third read the same clock):
   what bounds it is that a start makes one key at most, and that each new
   key moves the record to the clock's time first, so a second early key
   needs the clock to jump forward again.

The record is written BEFORE any request that may send a newly made key
(every registration, and the upload of a rotated key, before that key is
made), and written again once the server took it: a page closed after the
server took a key, or a write that fails then, still leaves it, so the next
start does not rotate again at once, which would drop the key the server
held until then. When it cannot be written first, no key is made and nothing
is sent at that start (a registration then fails the start, as any failed
vault write there does).
The key is marked published only once the server took it: refused or
unanswered, it stays unpublished in the vault and the same key goes again at
the next start with no other writer (sending it makes nothing new), and no
one-time key is made beside it meanwhile. A kept share that holds the
rotation back is logged once a start, as a warning. A pairwise session two
tabs already forked is not repaired (§11).

### 7.5 A vault a newer version wrote

Every open of the vault names one IndexedDB version, `VAULT_DB_VERSION`
(`services/e2e/vault.ts`, 1 today). An open at a lower version than the
database holds is refused by the browser with `VersionError`: nothing is read,
upgraded, written or deleted. That refusal is what keeps a build away from a
vault a newer build wrote, for example a desktop app that was downgraded, or a
page served by an older deployment.

- **Where the start stops.** The ownership's token write at the acquisition is
  refused first; it is logged, and the page owns the vault with the write left
  to the start (§7.4). The start's own write or check of the token is refused
  next, before the vault is opened. So no device id, pickle key or account is
  read or made, no request is sent, nothing is registered, and the database
  keeps its version and its records.
- **What the person sees.** The start is recorded as failed with its own kind
  (`startFailureKind: 'vault-newer'`, never an end of the session). The devices
  panel says encrypted data on this device was saved by a newer version of
  Voxium, and that encrypted messages and calls do not work here until the
  app (or, in a browser, the page) is updated to that version or a later one.
  A browser also gets a Reload button, and is told that a reload loads the
  newest version available, which after a rollback of the web client may
  still be older. No "Try again" is shown, since no start of this build can
  open the vault. Outside the panel, one notice per account and page load
  says the same, and a direct call or a secure voice channel that cannot
  start says it instead of asking to try again (unless a newer call or join
  has replaced that attempt meanwhile).
- **A service already running when a newer build raises the database.** Its
  connection is closed for the raise (`onversionchange`), and its next access
  reopens and is refused the same way. The service treats the refusal as a
  failure of the storage: a key-share claim stops before it is sent, a share
  already claimed stays kept, nothing is acknowledged or discarded, and no
  Olm step is committed. A claim already sent when the raise lands leases its
  page on the server without storing it; the server hands that page out
  again when the lease ends.
- **An older page does not displace a newer tab (§7.4).** With Web Locks,
  before a page asks the tab that owns the vault to let go ("Use it here",
  which ends that tab's calls) or takes its lock ("Take over anyway"), it
  reads the vault's version with the owner check, which writes nothing (a
  read with no answer within 3 seconds goes on as before). On a vault a
  newer version wrote, it asks nothing and takes nothing: its screen says
  why, with a Reload button, and the other tab keeps the vault. A vault
  given to such a page through the queue (the owner closed) opens the app as
  usual, and the start says why encryption cannot start. Without Web Locks
  (or a page fallen back from them) nothing is read first, and a claim the
  vault refuses this way is not announced to the other tabs: a tab that holds
  the lock would give the vault up on that word alone, while a tab without
  Web Locks keeps it anyway as long as the token on disk is its own. Such a
  page, owning the vault without the lock and unable to use it, answers
  another tab's question only to name a call of its own, and never lets the
  vault go on request: the tab that really owns it is the one to answer.

**Rules for every later build** (stated beside the constant and held by a test
of the desktop sources):

- **R1.** A release that writes anything to the vault that this build or an
  older one cannot read raises `VAULT_DB_VERSION` in that same release.
- **R2.** A device publishes keys or capabilities that older builds cannot
  serve only from a vault already at the raised version.
- **R3.** The prefix `voxium-e2e-v2-` is never renamed to keep an older build
  out, and the current prefix is never listed as superseded. An older build
  would find no vault, make a new empty one, and register a new device beside
  the newer one. Only a cutover that invalidates every vault, the server's key
  material included, renames the prefix (as the always-on cutover did).

The version is never lowered. A build older than this rule (2.1.x) is refused
the same way by the browser, but shows its generic start failure.

## 8. Safety numbers

Computed in the Rust binding (public keys only):

```
seed(user)    = "voxium-sn-v1" || ed25519 (32 raw bytes) || curve25519 (32 raw bytes) || userId (UTF-8)
d(0)          = seed(user)
d(i+1)        = SHA-512(d(i) || seed(user))        for i = 0 … 5199
half(user)    = first 30 bytes of d(5200)
                → six 5-digit groups (each 5-byte chunk as a big-endian integer mod 100000,
                  zero-padded to 5 digits)
safety_number = concat(sort(half(A), half(B)))     // 60 digits, same on both sides
```

The seed goes into every round, not only the first. The account safety number
(§14) runs the same rounds, digits and sorted join over
`seed(user) = "voxium-sn-master-v1" || master key (Ed25519, 32 raw bytes) || userId`.

Rendered as 12 groups of 5 digits. Users compare out-of-band and "Mark as
verified" (stored on the pinned identity). Any identity change resets
verification and shows a warning.

## 9. Product behavior summary

| Surface | Behavior |
|---|---|
| Message timeline | decrypted before entering any store (the display gate, §9.1); lock placeholder on failure, opened in place once the row's group session reaches the device |
| DM list preview | encrypted: decrypted live, cache-hydrated on fetch, the server's `content` blanked on arrival, "🔒 Encrypted message" fallback; unencrypted: only a listed call notice. A `deleted` last message, and in a read-only conversation any last message that is neither the reader's own nor a listed call notice, shows "Message deleted" and is never read from the cache. |
| Reply previews | encrypted quotes resolved from the plaintext cache (same conversation, quoted author); an unencrypted quote shows only when it is a listed call notice; lock placeholder otherwise; a quote without an author is dropped. A quote under the placeholder `deleted:{conversationId}`, and in a read-only conversation any quote that is neither the reader's own nor a listed call notice, shows "Message deleted" with no text from the server or the cache. |
| Notifications | client decrypts first → body shows plaintext locally (never leaves device). A deleted row, and any row the read-only rule shows as deleted, raises no sound, unread count or notification. |
| Read-only conversation | The other side's account was deleted, recognised by `participantDeleted: true` or a `deleted:` participant id, never by a name. No send, edit, reaction, reply, upload, typing or call. Reading, marking read, deleting one's own messages and removing the conversation stay. |
| The other side's account deleted (what the server sends) | A conversation the server keeps for the other person after an account deletion (a server setting, off by default: with it off, the deletion deletes the conversation for both people, as before) has the deleted account's side NULL and is served with the placeholder participant `deleted:{conversationId}` and `participantDeleted: true`. Each of the deleted account's messages there becomes a row of type `deleted` that keeps only its id, conversation and time: content `''`, `encrypted: false`, served under the placeholder author, with no quote, edit time, attachment or reaction; its listed call notices keep their text under the placeholder author. The reader's own rows are unchanged; a quote of a deleted row comes with the placeholder author and empty content. `dm:conversation:read_only { conversationId }` goes to the conversation's room once those rows are rewritten, at most once (every list carries the same state). In such a conversation the server refuses a send, an edit, a reaction and an attachment upload (403 `This conversation is read-only`) and a call join (`voice:error` with the same sentence), and writes no call notice; reading, marking read, deleting one's own messages and removing the conversation are answered as before. A deleted row is never counted in `dm:unread:init`. A conversation that holds no message at all, or that nobody could reach any more (the other side gone too, or removed by the other person with nothing above their floor), is deleted instead, with no event. Removing a read-only conversation (`DELETE /dm/:id`, with or without `clearHistory`) deletes it for good: nobody is left who could bring it back, so both people's rows that remain go with it. New accounts cannot take the username `deleted`; an older account may hold it, so the name never identifies the placeholder. |
| Removing a conversation | For the reader only. The client removes it after a confirmation, with its history cleared (`DELETE /dm/:id?clearHistory=true`): the server sets the reader's floor to the newest message's time and serves them nothing at or below it again; the device purges what it cached up to it (§9.1, "A cleared history"). The other person keeps the conversation whole. |
| Server search | none for DMs (route removed in 2.1); DM history is searched client-side over the local plaintext cache |
| Plaintext cache | answers only for the scope it was decrypted under and, when recorded, the author who wrote it — the cache must not vouch for a relabelled id or author that the ratchet's bindings refuse |
| Reports | DMs: reporter's client attaches its decrypted plaintext (`reportedContent`); stored with `contentSource: "reporter"` — flagged unverifiable, ciphertext never copied. Secure channels: not reportable (§19.1) |
| Attachments | encrypted client-side (AES-256-GCM in the binding); real metadata inside the message ciphertext; server stores opaque blobs (§13) |
| Edits | fresh ratchet ciphertext under the same id; plaintext cache versioned by editedAt |
| Logout | WASM objects freed, vault closed but **kept** (device keys persist like trusted-device tokens) |
| Account deletion | the vault and its pickle key deleted from this device (§7.3) |

### 9.1 Display gate

Every DM row — fetched or pushed over the socket — reaches a store only
through `services/e2e/dmCrypto.ts` (secure channels: `channelCrypto.ts`; the
shared shapes live in `displayGate.ts`). The gate trusts nothing the crypto
did not vouch for:

- **Unencrypted rows.** A DM row passes only as a call notice: `type:
  'system'` AND content exactly one of `DM_SYSTEM_NOTICES` (shared), shown
  with no attachments and no quote. Secure channels have no notices: every
  unencrypted row is refused.
- **Deleted rows** (`deletedMessageRow`). Beside a listed call notice, the
  only DM row the gate passes without the crypto vouching for it is the
  deleted row. A row whose `type` is `deleted` is rebuilt by the gate from the
  server's id and time and the conversation it is shown in (the page's, for a
  fetched page). It has content `''`, `encrypted: false`, the locally built
  placeholder author `deleted:{conversationId}`, and no quote, attachment,
  reaction, mention, webhook or `@everyone` claim. The type alone decides,
  before the refusal of unencrypted rows and before any cache read, decrypt,
  key-share claim or retry note. Secure channels never take this shape.
- **The read-only rule.** In a conversation the client holds read-only
  (served so, flipped by `dm:conversation:read_only`, named by that event
  before the list loaded it, or, while no list of the session has named it,
  marked as purged by an earlier session), every
  row, quote and list preview that is neither the reader's own nor a listed
  call notice gets the deleted shape, whether or not the server has rewritten
  it. Nothing of it is decrypted, read from or written to the cache, noted for
  a retry, counted or notified. A decrypt already running when the
  conversation turned is checked again when it ends: its row takes the deleted
  shape and the cache entry it wrote is dropped. Rows under the placeholder
  author are never decrypted.

  Own means the row's author id equals the signed-in account. A server that
  labels the other person's row as the reader's gains nothing: the session
  binding (§12.3: the author must be the inbound session's sender) refuses the
  decrypt, and the own-message cache answers only for entries the reader
  wrote. An entry that records no author answers for any author; no current
  build writes one (every entry records the author it was decrypted or sent
  under).
- **The purge of a read-only conversation.** Every `pt:` entry of that
  conversation whose recorded author is another account is removed; own
  entries and entries that record no author are kept. One bounded walk on
  the service queue per set of conversations asked together. The mark
  (`ptpurge:read-only:{conversationId}`, §7) is written when a walk ends, and
  only for a conversation a conversation list has served read-only by then: a
  walk the event alone started still runs and records nothing, and runs again
  once a list confirms the conversation. Later sessions skip the walk for a
  marked conversation. The mark decides only before any list of the session
  names the conversation: until then it is held read-only from the session's
  start. A conversation a list of this session names is gated by what that
  list says, whatever an earlier session's mark says, and a list that serves
  it live then clears the mark it contradicts (in the vault and in memory),
  so that the next session starts right; a conversation the list does not
  name keeps its mark. A conversation this session has already held
  read-only stays so until the session ends (a list answered from before the
  deletion must not bring the other person back); its mark is cleared all the
  same. A conversation on screen whose mark is cleared is loaded again, since
  rows shown before the list were gated under the mark. A walk that
  fails or is cut short records nothing, and a failed removal of a single
  entry deletes the mark's record, so the next walk of that conversation runs
  again. The deleted account's inbound group sessions are kept (keys, not
  text).
- **A cleared history.** The reader's floor for a conversation reaches the
  device four ways: the removal's answer (`data.clearedUntil`),
  `dm:conversation:deleted { conversationId, clearedUntil }` (every device of
  the remover), `clearedUntil` on a conversation the list or an open serves,
  and the list's `cleared: [{ conversationId, clearedUntil }]`, the floors of
  the reader's removed conversations that the list leaves out (at most
  `DM_CLEARED_LIST_MAX`, 200, newest floor first; absent when there is none).
  A floor is taken only for a direct conversation's id (`OPAQUE_ID_RE`, which
  a secure channel's scope `ch:{channelId}` never passes), only in the
  server's ISO form of a time, and only when it is no later than a day ahead
  of the device's clock (`CLEARED_FLOOR_MAX_AHEAD_MS`); anything else is
  ignored with a warning. A floor never moves back, and applying the same one
  twice changes nothing. A list whose request began before a removal does not
  bring the removed conversation back, unless it was opened again or a new
  message came in it since. From the moment a floor is known, for that
  conversation: no `pt:` entry whose `createdAt` is at or below it is written
  (checked inside the queue task, right before the write, so a decrypt or a
  send already running when the floor lands writes nothing), none answers a
  cache read (a preview, a quote, an own row, local search), and no row at or
  below it is shown, previewed, counted or notified (the gate settles such a
  row as nothing, before any cache read or decrypt and again once it is done;
  a page leaves it out). Times are compared as times, never as strings. The
  device then purges every `pt:` entry of that conversation whose `createdAt`
  is at or below the floor, the reader's own included (the server never
  serves those rows to the reader again); an entry that records no time is
  kept, and the `mi:` bindings and every key are kept. One bounded walk on the
  service queue for every floor owed, after the service has started; its
  record (`ptpurge:cleared:{conversationId}`, §7) holds the floor and is
  written only when the walk ended with no failure, so a later session walks
  nothing for that floor or a lower one and walks again for a higher one. A
  walk that fails, or that waits for a service that has not started, stays
  owed and is tried again at the next list fetch of the session; a walk still
  owed when the session ends is asked again by the next session's list, which
  teaches every floor again. Floors and owed walks belong to the account
  signed in and go at logout. A device that missed the removal (offline, or a
  session that ended before its walk) purges at its next list. What no list
  teaches (a conversation really deleted on the server while a device was
  offline, whose floor no list names any more, and the removed conversations
  beyond the 200 newest floors) the device learns from its daily sweep of its
  cache (below); until then it keeps those entries, unreachable from the
  interface (no list shows the conversation). The floor is the server's word,
  which the device cannot check: it can make a device delete its cached text
  of a conversation up to any time no later than a day ahead of that device's
  clock. Text the device holds only in its cache, its own sent lines among
  it, is then gone from that device. Up to that time the device also shows,
  caches and finds none of that conversation's rows, newer ones included
  while that time lies ahead; nothing else the display gate decides changes.
- **What a device asks about its cache.** No list names again a conversation
  really deleted while the device was offline, a removed conversation whose
  floor is beyond the 200 newest, or a secure channel that was deleted or
  that the account is no longer a member of, so the device asks the server
  what it may still keep text for: `POST /api/v1/e2e/scopes/states
  { scopes }`, 1 to `E2E_SCOPE_STATES_MAX` (100) scopes, each a conversation
  id (`OPAQUE_ID_RE`) or `ch:{channelId}`, each once (anything else is a 400
  before any read; its own limiter, `rl:e2escope`, 200 an hour per account).
  The answer names each scope once, in the order asked: `open`, `hidden` (a
  conversation of the caller's that they removed from their list) or `gone`
  (no conversation of which the caller is a side, no secure channel of which
  they are a member in a space they are a member of: one answer whatever the
  reason, from the same statements, so nothing is learnt about anyone
  else's), with `clearedUntil` (the caller's floor, in the form `GET /dm`
  serves) on a conversation whose read row holds one, hidden or not, never on
  a channel. One read per kind of scope asked; nothing is written. The device
  asks at most once a day per vault (`cache_sweep`, §7, read on its own
  clock: a record dated ahead of it is not recent), once its E2E service has
  started and a first page of the conversation list has been applied for the
  account signed in, never offline, about every distinct scope of its `pt:`
  cache that the route takes, found by one read-only walk on the service
  queue: 100 a request, at most 20 requests a run, the rest at the next run
  from where the walk stopped, then from the start again. It uses an answer
  only when it names exactly the scopes asked, each once, each with a known
  state, and a `clearedUntil` only on a conversation that is not gone; one
  that does not is dropped whole and ends the run like a failure. A 404 (a
  server without the route) records the day and purges nothing. Any other
  failure (no usable answer, a 429, a 5xx, a dropped answer, a vault error)
  records its time in the record (`failedAt`) and not the day (a failure
  the record cannot take, the vault itself failing, is remembered for the
  session only); the run is tried again no earlier than 3 hours after it
  (read like the day: a time ahead of the clock is not recent; a page
  reload respects it), at the next moment the sweep is considered. The
  answers kept before the failing request are used (below, in one purge
  walk) and, once they are, the record's position moves to the key the
  last scope they covered was first found at: the next run walks on from
  there, so it asks again about a scope with entries after that key and
  skips none that was not answered. Then `gone`
  removes every `pt:`
  entry of that scope, the reader's own included (recorded under
  `ptpurge:gone:{scope}`, a record cleared before each such purge, since a
  secure channel rejoined under the same id caches text again), unless the
  session holds the scope on screen or in its stores (kept: the run still
  records its day, and the scope is asked about again at the next sweep whose
  walk reaches its entries); a `clearedUntil` is applied like any other floor (above);
  `open` and `hidden` without a floor change nothing, so a conversation a
  2.1.x client hid keeps its history. **A server answer never makes a device
  delete a key**: the group sessions, the position bindings, the kept shares
  and owed acknowledgements, the Olm account and sessions, the pinned
  identities and the secure-channel pins (§19.7) all stay. A `gone` answer
  removes every cached text entry of that scope, the device's own lines
  included (it keeps an inbound copy of every session it sends in). That is
  more than a cleared floor removes: an entry with no recorded time goes
  too (a floor keeps it), and so does a secure channel's cached text (no
  floor ever applies to a `ch:` scope). The lines of a group session decrypt
  again from the server's rows when they are shown, for as long as the
  device holds the session; the lines of the pairwise format exist only in
  the cache and are lost. For a message whose entry was removed the device
  no longer holds the version it last showed, so rule 2 of "Ratchet
  positions are bound to one message" (below), which refuses an older
  version of an edited message, has nothing to compare with when that row
  is next shown: the version served then is accepted, an older one of the
  same session included, and later versions are compared with it; the
  position binding (rule 1) still holds. A 2.1.x client never asks.
- **What the read-only flag lets a server do.** `participantDeleted` and
  `dm:conversation:read_only` are the server's word, like a row's `type`. A
  server that sets them on a live conversation can, for as long as it keeps
  saying so: hide the other side's messages (each shows "Message deleted"),
  stop the reader writing there, and make the device purge its cached text of
  that person. A list that serves the conversation live again restores it,
  at once, or from the next session when this one already held it read-only,
  the purged cache entries excepted. It cannot put any text on screen through
  them: a deleted row carries none, and the rule only removes. A server that
  withholds rows can already do as much.
- **The refused shape** (`refusedRow`): content `''`, `type: 'user'`,
  `encrypted: true` (the "unable to decrypt" marker), no attachments, quote
  locked. Every failure path returns it — unencrypted row, no conversation id,
  no signed-in user, decrypt failure, pipeline error; after a decrypt failure
  the quote may still resolve from the local cache.
- **A refused row is tried again when its key arrives.** The gate notes each
  Megolm row it could not open, by version (scope, id, `editedAt`, author),
  with the session its envelope names, outside every store and the DOM
  (`undecryptedRows.ts`); only rows of the conversation or secure channel on
  screen are noted. What is held follows the view: a failure is held once the
  view shows that version of the row as the marker, and let go once the view
  stops showing it so (deleted, opened, edited, another scope on screen). A
  gate answer the view drops (a second delivery, an overlapping page) never
  lets go of a held row; a failure it noted for the version shown takes the
  place of the held one. The service announces, once per scope at the end of
  each task of its queue, the inbound sessions that task stored
  (`onSessionsAvailable`: a claim run with the shares kept from an earlier
  start, the kept shares a device-sealed decrypt imports first, each page of
  a history pull, which a recovery-key restore and a device approval start;
  never the session a device creates for its own sends). Each held row whose
  own session was announced after its decrypt began goes through the same
  gate again (`redecryptOnKeyArrival.ts`) and replaces the marker only when
  the gate opened it and the view still shows the marker for that version; a
  row that still fails stays as it is, and one whose try ends in an error (a
  failure of the vault included, which the try reports instead of answering
  the marker) stays held and is tried again at the next announcement of its
  session or after a few changes of the view, with one warning per row.
  One pass runs per scope at a time; a row that reaches the view after its
  session was announced is tried when it lands. Once a row opens, the quotes
  of it that the gate left empty for want of a cache entry (noted for the
  scope on screen, as the quote object itself, so a quote waits only while
  the view shows that very object) and the conversation-list preview of it
  are looked up in the cache again by their own rules (an entry of this
  scope written by the author the quote or preview names); a quote the gate
  locked because the server called it unencrypted is never one of them and
  stays locked. The try never starts a key-share claim (a session no longer
  on the device leaves the row as it is), fetches nothing and acknowledges
  nothing. Rows of a scope not on screen are left alone; opening it fetches
  and gates them again. The rows of a read-only conversation, own rows
  included, are never tried again on key arrival.
- **What the view shows when copies of a row cross.** Each copy of a row (a
  page, a socket insert, a socket edit) goes through the gate on its own, and
  the copies reach the view (`stores/chatStore.ts`) in the order their gate
  calls end, not the order they were sent. The view settles them; it never
  shows anything the gate did not return for the view's own channel or
  conversation:
  1. The view holds the rows of one channel or one conversation, its scope:
     the one its last fetch asked for, recorded from the fetch's own
     argument (a channel id or a conversation id, with its kind), never from
     a field of a row. A fetch of another scope (another channel, another
     conversation, or a channel after a conversation and back) starts a new
     view before its request is sent: the rows, the reply being composed, the
     typing line and the edits and deletes kept for the view are dropped,
     the page still on its way is aborted, and the new page is then taken
     with nothing to merge with. No row, kept edit or kept delete of one
     scope is merged into a page of another, or shown while that page is on
     its way. Every write of a row names the scope it is for: a send the
     channel or conversation it was sent to, a socket handler the one its
     event names, a try on key arrival the one the row was noted for. A
     write for another scope than the recorded one, or while none is
     recorded (after a clear or a logout), is dropped and kept nowhere. A
     view on screen whose scope the store does not record (a clear with its
     channel or conversation unchanged, another scope fetched meanwhile)
     fetches its own at once, as on a change (`ChatArea`, `DMChatArea`):
     no channel or conversation stays on screen with no scope recorded, and
     the page it fetches is read after the event of any write dropped
     meanwhile. A channel selected in a space while something else fills
     the chat panel (a screen share shown inline) has no view on screen;
     while the store does not record it, a message for it is not being
     viewed: it counts as unread, sounds and notifies like a message of
     any other channel, marks nothing read, and is fetched when the
     channel is shown. A few writes name no scope; none adds a row or moves
     anything of one scope into another: the typing line (set by the
     handlers for the channel or conversation on screen, holding names and
     never a row, and dropped at every new view), the local removal of the
     rows at or below a cleared floor (matched by their conversation), the
     author name and avatar of the rows an account wrote (the server's
     profile event), the reply being composed (set from a row the view
     shows, cleared once a send is answered) and the message a jump was
     aimed at (cleared once the list shows it). A fetch of the same scope
     merges with what the view holds, by the rules that follow.
  2. A row the view shows is never replaced by a provably older version of
     itself: the same id and author, edited earlier or not at all
     (`isNewerVersion`, `undecryptedRows.ts`; times compared as times),
     whatever the gate made of the older copy, the marker the position
     check gives it included (rule 2 of "Ratchet positions are bound to one
     message", below). A newer version replaces it whatever the gate made
     of that one, the marker included: no plaintext stays over a newer
     version the gate refused. A copy that proves nothing either way (the
     same version, another author, an edit time that does not parse) is
     taken as before: an edit, the newest page and a page around a message
     replace the row; an older page and a second insert of it do not. The
     deleted shape the gate returns for the copy being applied stands over
     any other copy. One the view already holds stands over another copy
     while the DM store holds the conversation read-only; once it holds it
     live again, the other copy is taken by the rules above.
  3. An edit that arrives before its row is on screen is kept; when the
     row's insert or page lands, the row shows that edit if it is provably
     newer than what landed, and what landed otherwise. A deleted shape
     follows rule 2: one that lands stands over the kept edit, and one kept
     stands over what lands only while the DM store holds the conversation
     read-only.
  4. A message deleted on the server while its channel or conversation is
     on screen stays out of the view: no insert, edit or page that began
     before the delete brings it back, and its late insert plays no sound
     and marks nothing read.
  5. Rows stand in the order of the server's `createdAt`, then id, wherever
     they arrive from.
  6. A row whose decrypt ends after the view changed lands in none, nor in
     its own channel or conversation once that is opened again: the view on
     screen began after the row's event, and so did its fetch, whose newest
     page holds the message (unless that request failed, or the view is a
     window around an older message that ends before it). When the view
     already shows the row, nothing of the late copy is applied, and the
     row is news as if it had landed (a mention sounds, the view's
     mark-read follows). The view changes at every fetch of another scope,
     at every clear and at logout. These clear: a channel opened, reloaded
     or reconnected; another conversation opened, from a conversation or
     from a space; the conversation shown reloaded; a space deleted while
     it is shown; and the conversation on screen left for the friends or
     support view, the Messages tab, a space's tab or the switcher. A
     conversation kept open behind a space (a space opened from Explore, an
     invite, a new space or the voice panel) and left from there (that
     space's tab or the switcher again, another space, the Messages tab)
     clears nothing once the store records the space's channel: the
     channel's view stays as it is, and a space whose load fails leaves
     the channel shown before live (while the store still records the
     conversation, in a space with no text channel or one whose channel
     has not loaded, leaving clears that view). A conversation's
     reconnect and a jump to the latest messages fetch the same scope with
     no clear: the view stays, and such a row lands in it.
  7. The sender's own row lands when the channel or conversation it was
     sent to is the view's scope as the row is written (as its send is
     answered; for an encrypted send, once the plaintext-cache write that
     follows the answer is done), whatever happened to the view meanwhile
     (that channel cleared and loaded again included: its page may have
     been read before the message was stored), and never in another scope.
     A newest page of that channel or conversation that lands after the row
     and does not hold it drops it (the first case below).

  The edits of 3 and the deletes of 4 are kept for the view on screen
  only, at most 500 of them together and for 5 minutes each, and dropped
  when the view changes and at logout. A gate call or a page request that
  outlives them shows its row as it was then, until the next fetch. Four
  cases stay as they were:
  - A newest page (a view's first page, a conversation's reconnect, a jump
    to the latest messages, the reload after a webhook's purge emptied the
    channel) and a page around a message (a search result) replace the rows
    the view holds: a row that landed while such a page was on its way and
    that the page does not hold (a socket insert, the sender's own row
    answered before that page) is dropped until the next fetch.
  - A new message lands after the rows of a window opened around an older
    message, with the messages between them not loaded.
  - Versions are ordered by the server's `editedAt`: within one view not
    cleared, the latest stamp wins, so an edit stamped earlier than the
    version shown (a server clock stepped back) is not shown, a fetch of
    the same scope included, until the view is cleared and its first page,
    with nothing held to compare with, stands as the server sent it.
  - Rule 4 holds for the view on screen only. The conversation-list
    preview takes a message deleted while its insert decrypted, and in a
    channel or conversation not on screen such a message still counts as
    unread, sounds and notifies.
- **Decrypted rows** (`decryptedRow`): text and attachments come out of the
  payload only; the type is pinned to `user` (a notice is never encrypted).
- **Server-asserted fields** are always dropped (`withoutServerAssertions`):
  `e2eAttachments` (built only from the decrypted payload) and `mentions`
  (never resolved for encrypted rows).
- **The sender's own row** (`ownSentRow`) is built from local data — the text
  typed, the files attached, the message replied to, encrypted user row, no
  plaintext attachment; only the id, timestamps and author block come from
  the POST reply.
- **Ratchet positions are bound to one message.** A Megolm ciphertext
  decrypts forever, and the session checks (§12.3) only say WHO wrote it and
  WHERE — not WHICH message it is. So after a successful decrypt, and before
  the plaintext is returned, `decryptGroupMessage` checks the position (S, i)
  it decrypted at against the row's id and version (`editedAt ?? null`):
  1. `mi:S:i` names another id, or the same id under another version →
     **refused** (a replay under a new id; the original ciphertext labelled
     as an edit that never happened).
  2. The id's `pt:` entry records the newest version accepted for it; if
     that is the same session S at a strictly higher index than an already
     bound i, or at a higher-or-equal index than an unbound i → **refused**
     (an older ciphertext served as the current version: an edit rolled
     back, whether the server re-serves the original or an older ciphertext
     with a fresh `editedAt`).
  3. `mi:S:i` names this id and version and nothing newer is recorded →
     accepted (a reload, a re-fetched page, a search jump).
  4. Unbound and nothing newer → accepted, and `mi:S:i` is written.

  A refusal is an ordinary refused row (above) — the server can always
  withhold a message, it must never choose which of an author's past words
  appear when — with a `console.warn` naming ids only; nothing is cached. A
  refused edit over the socket blanks the row it targets, unless the view
  shows a provably newer version of that row, which then stays (above,
  "What the view shows when copies of a row cross"). Rule 2 also
  refuses a position already bound to the same id and version once a newer
  version is recorded: a page fetched before an edit but applied after it
  gets the marker for that row, and the view keeps instead the newer version
  it shows or has received for that row (above, "What the view shows when
  copies of a row cross").

  Own messages are read from the cache and never decrypted, so they are
  bound at SEND time: `encryptMessage` / `encryptChannelMessage` read
  `messageIndex()` before `encrypt()` and return the position with the
  envelope; `cacheSentPlaintext` / `cacheSentChannelPlaintext` bind it to the
  id (and, for an edit, the `editedAt`) the POST/PATCH answered with. That
  write is serialised with the decrypt queue; if the socket echo already
  bound the same binding it is left as it is, and if the position is bound
  to ANOTHER id it is overwritten with a warning — the client's own POST /
  PATCH answer is the send-time truth.

  Residuals: bindings are per device (a wiped vault or a new device accepts
  history as it is served, as Matrix clients do); rule 2 says nothing across
  a session rotation (index spaces are unrelated, so a rollback to a version
  sent under an earlier session is accepted); a message-key backup restore
  (§16) brings sessions back, not bindings — restored history binds afresh.
  Legacy `olm1` pairwise history carries no position and is cache-only.

## 10. Supply-chain policy

- **Version pinning:** vodozemac pinned exactly (`=0.11.2`); the built WASM
  artifact is vendored in-repo (`packages/crypto-engine/pkg`) so builds don't
  need a Rust toolchain. Rebuild: `pnpm --filter @voxium/crypto-engine build:wasm`
  (requires rustup target `wasm32-unknown-unknown` + wasm-pack).
- **Entropy on wasm32:** every `getrandom` major in the tree is told to use the
  runtime's `crypto.getRandomValues` — 0.2 with `js` (aes-gcm's `rand_core`)
  and 0.4 with `wasm_js` (vodozemac 0.11, `rand`, `hpke`). Without the feature
  the build FAILS; it never falls back to a weak source. A future bump that
  pulls another major needs the same line, or the WASM build stops.
- **Watch:** `.github/workflows/crypto-deps-watch.yml` runs weekly — checks
  crates.io for newer vodozemac releases and runs `cargo audit` (RustSec)
  against the lockfile; fails loudly so bumps are reviewed deliberately.
- **License:** full crypto dependency tree verified Apache-2.0 / MIT / BSD-2/3
  / Unicode-3.0 / Unlicense-only (snapshot 2026-07-11 via `cargo metadata`;
  vodozemac itself Apache-2.0, dalek crates BSD-3, RustCrypto MIT/Apache).
  **No GPL/AGPL/LGPL anywhere in the tree.** The watch workflow re-checks on
  dependency changes.

## 11. Known limitations

1. ~~Single device per account~~ — shipped in Phase C (§12): up to 5 devices, Megolm group sessions with pairwise key shares. History follows a new device through the message-key backup (§16). (Design: §12.)
2. No post-quantum protection — evaluated and deliberately deferred; designed path + revisit triggers in `docs/e2e-pq-evaluation.md`.
3. ~~Pickle key in localStorage pending OS-keychain wrapping~~ — shipped in Phase C (§7.3); localStorage remains only as the browser-dev / keychain-failure fallback.
4. ~~No edits~~ — shipped in Phase C: edits are fresh ratchet ciphertexts under the same id; the plaintext cache is versioned by `editedAt` (§6, §7.1).
5. ~~No client-side search~~ — shipped in Phase C: encrypted conversations search this device's plaintext cache (coverage = what this device decrypted; §9).
6. ~~No encrypted attachments~~ — shipped in Phase C (§13); the server can still see ciphertext sizes and upload timing (metadata, limitation 8).
7. ~~Group (server-channel) E2E out of scope~~ — shipped as secure channels (§19) and secure voice channels (§21); ordinary channels stay readable by the server.
8. Metadata (participants, timing, sizes) visible to the server, as in Signal-style designs generally.
9. Pairwise Olm sessions that two tabs of one account forked before one page owned the vault (§7.4) are not repaired: nothing starts a new pairwise session after repeated failures from one device yet. The one-time rotation of the outbound group sessions and the rotation of the fallback key (at most once a day, §7.4) repair the rest.

## 12. Multi-device (Phase C, shipped)

Each account may register up to `E2E_LIMITS.MAX_DEVICES` (5) devices. Message
bodies are encrypted **once** with Megolm; the group-session key is distributed
pairwise over Olm to every participating device — the peer's and the sender's
own others.

### 12.1 Identity and registration

- `deviceId` is client-generated (`/^[A-Za-z0-9_-]{8,32}$/`), stable per
  install, stored in the vault. `E2EDevice` is keyed `@@unique([userId, deviceId])`.
- Signature canonicals are **v2** and include the deviceId, so a signature can
  never be replayed onto a different device or user:
  `voxium-e2e-v2|device|<userId>|<deviceId>|<curve>|<ed>` and
  `voxium-e2e-v2|key|<userId>|<deviceId>|<curveIdentity>|<keyId>|<key>`.
- `E2EDeviceRegistry.version` is bumped in the **same transaction** as any
  device add or revoke, and any re-registration with new identity keys; a
  re-registration with the same identity keys changes nothing in the list and
  does not bump it (§4.2). `GET /e2e/devices/:userId` returns `{devices[], listVersion}`.
- Adding a device or giving one new identity keys needs the account password
  or a sign-in minutes old (§4.2). **Revoking** one of the account's devices
  (`DELETE /e2e/devices/me/:deviceId`) needs the account password, always: the
  body is `{ password }`. The server reads it first (missing or empty: 400
  `Password is required`) and checks it against the account before anything
  that depends on the device id, so a wrong password (400
  `Password is incorrect`) is answered the same way, in the same time, for a
  device that exists and one that does not. Only then is the device looked up
  (404 `E2E device not found` when it is gone) and removed. Wrong passwords
  spend the same per-session budget as registration (§4.2). A client asks for
  the password in the confirmation of the revoke and sends it in that one
  request's body.

### 12.2 Envelope

New sends use `{"v":1,"e":"megolm1","sid":"<session id>","b":"<ciphertext>"}`.
`olm1` remains valid: it is the key-share transport, and legacy history keeps
decrypting. Both are validated structurally by `parseE2EEnvelope`.

### 12.3 Key shares (`E2EKeyShare` mailbox)

Share plaintext (inside the pairwise Olm ciphertext):
`{v:2, conversationId, sessionId, sessionKey, senderUserId, senderDeviceId}`.

Server-side rules — every one of these is load-bearing:

- **Sender attribution** must be truthful: the claimed sender device must belong
  to the caller.
- **Conversation gate**: the sender must be a participant of the share's
  `conversationId`, and the recipient must be the sender (own other device) or
  the other participant. Without this, a DM peer could plant inbound-session
  records labelled with a conversation they are not in.
- **Recipient devices must exist**. Rows addressed to fabricated device ids
  would never be claimable and never expire — an unbounded, third-party-writable
  storage sink.
- **The inbox cap is per (sender, recipient device)** and evicts only that
  sender's oldest rows (`KEYSHARE_STORE_CAP_PER_SENDER`). A shared per-recipient
  cap would let anyone who can DM a victim flood the mailbox and evict the
  session keys a legitimate peer had queued — remote, unprivileged censorship of
  an E2E conversation.
- Claiming is **leased, then acknowledged** (below): ownership checked, one
  statement, `FOR UPDATE SKIP LOCKED`, so no two claims hold one share at the
  same time (Olm pre-key bodies are one-shot), and a share is deleted only
  once its device acknowledges it. The legacy claim of desktop 2.1.x still
  deletes on read.
- Bodies are capped at `KEYSHARE_BODY_MAX` (2 KB — a real Olm share is ~600
  bytes; `ENVELOPE_MAX` would allow 50x that), and a sender may hold at most
  `KEYSHARE_SENDER_TOTAL_CAP` (2000) undelivered shares across **all**
  recipients. The per-recipient cap alone is not a bound, because any account
  can open a DM with any user, making "number of conversations" attacker-chosen.
- Recipient-device existence is checked **inside** the write transaction, so a
  concurrent revoke cannot leave orphaned rows.
- Undelivered or unacknowledged shares are swept after `KEYSHARE_MAX_AGE_MS`
  (30 days), whatever their lease says, by `utils/keyShareCleanup.ts`, which
  is indexed on `created_at` (the sweep runs across all recipients; the
  recipient-scoped composite index cannot serve it). The table intentionally
  has no FK to `User`, so the sweep is also what reclaims rows after account
  deletion.
- Claiming drains **every** page, not just the first: the inbox is oldest-first,
  so stopping at one page would let queued older shares delay a live one. A
  page is answered oldest first, ties by id (`RETURNING` keeps no order, and
  the client imports a page in the order it is given).

**The claim, the lease and the acknowledgement.** Three requests:

- `GET /e2e/keyshares?deviceId=<id>&lease=1`, the leasing claim (current
  clients), answers `{ shares: [{ id, senderUserId, senderDeviceId,
  conversationId, sessionId, body, createdAt }], leaseMs }`: up to
  `KEYSHARE_CLAIM_MAX` (100) shares, each now held for this answer until
  `leased_until`, `KEYSHARE_LEASE_MS` (60 s) on, and none deleted. `leaseMs`
  is what tells the client its answer was leased and is to be acknowledged.
- `POST /e2e/keyshares/ack` with `{ deviceId, ids }`, 1 to `KEYSHARE_ACK_MAX`
  (100) ids of the `E2E_ROW_ID_RE` shape, deletes exactly the named shares
  addressed to that device of the caller's account, whatever their lease says
  (an acknowledgement after the lease passed still deletes), and answers
  `{ cleared }`, how many it deleted. An id of another device or account
  counts like an id that names nothing, and a device the caller does not own
  is the same 403 `Unknown device` as on the claim. Share ids only: an
  acknowledgement carries no key material, and nothing the server did not
  hand out.
- `GET /e2e/keyshares?deviceId=<id>` without `lease`, the legacy claim of
  desktop 2.1.x and earlier, still deletes what it hands out, so a client that never
  acknowledges leaves nothing behind against the inbox caps; any other `lease`
  value is a 400. The server tells the two clients apart by that parameter
  alone, never by a user agent.

Deployment order: the migration that adds `leased_until` first, then the
server, then the clients, current and legacy in either order. Server code
running before its migration answers 500 to every claim, the legacy one
included, because the legacy statement reads the new column too.

Both claims are one statement (`utils/keyShareInbox.ts`) and take only shares
no live lease holds. A share another claim is taking at that moment is
skipped (`SKIP LOCKED`, never waited for), and one a claim took and committed
is re-checked against the lease on its new version and left out. So no two
claims, leasing or legacy, hold one share at the same time; a legacy claim
never deletes a share a leasing one is importing (a stale tab beside an
updated one); an acknowledgement racing a claim either deletes the share
before the claim reaches it or waits for the claim and deletes it after, and
the client then recognises the share it got (below); a share stored while a
claim runs is seen by the next claim. The lease is written and compared on the
database clock, in UTC like the table's other timestamps, never a node's. The
claims keep the `e2eShares` budget (30 a minute per user, shared with the
uploads); the acknowledgement has its own (`e2eShareAck`, 60 a minute): an
acknowledgement carries up to 100 ids, and a device sends one per 100 it
owes, what each page of a run settles and whatever earlier runs left owed
(up to 4000, so 40 requests, below), which on the shared budget would starve
the uploads of a rotation, while a refused acknowledgement only means the
share is handed out once more.

Why 60 s. The lease is not a correctness bound: whatever comes back after it,
the client recognises (below), so a lease that runs out while a page is still
being imported costs a second delivery, which the service's claim run
recognises, not a second import (its runs are one at a time, and each page is
done with before the next is asked for). It is how soon
a claim whose answer was lost heals (the client claims again by itself once
it has passed, below), and it covers what a page normally takes:
the answer, the vault write, a sender look-up per unknown device, the
acknowledgement, and the 10 s a logout gives a claim in flight. A share stays
on the server, counted against `KEYSHARE_STORE_CAP_PER_SENDER` and
`KEYSHARE_SENDER_TOTAL_CAP`, until it is acknowledged or swept; a sender over
its cap evicts its oldest rows, leased ones included, and a leased share
evicted while its answer is lost is gone like an unclaimed one.

Client-side, the importer verifies the share's `sessionId` and `conversationId`
match the row, takes sender attribution from the **authenticated Olm session**
(pinned per-device identity) rather than the share body, and re-derives the
session id from the key. On Megolm decrypt, `message.authorId` must equal the
inbound session's `senderUserId`, else the message is treated as undecryptable.
And each message index of a session is bound, on this device, to the one
(message id, version) it was first shown as (`mi:{sessionId}:{messageIndex}`
in the vault, §7): an index served under another id or version, or below the
newest version the id has shown in the same session, is refused (§9.1).

The client claims with `lease=1` and writes every claimed page to the vault
(`pks:{createdAt}|{shareId}`, §7) before it processes any of it: a leasing
server hands a share out again only once its lease has passed, and a server
from before leases deleted it when it answered. It removes a share from the
vault only once it is done with it, which for a leased share is also when it
owes the server its acknowledgement:

- its group session is stored (imported);
- its session is already on the device, checked before any Olm decrypt, on
  every share: one handed out again after a lost acknowledgement carries an
  Olm message already spent, and is acknowledged, not counted as unusable (a
  re-share, a restored backup, a kept copy a cut run left are the same case);
- it is unusable for good: malformed, its Olm layer or payload refused, or
  its sender refused in five starts (below).

The acknowledgements owed are written to the vault (`pka:{shareId}`, share ids
only) before the kept copy is removed, so a run cut in between leaves both and
never neither. A sender of their own sends them, off the service's serial
queue: a claim run starts it before its first claim and after each page, and
neither the run nor a decrypt waiting on the run waits for the server to
answer it. One sender runs at a time; one already running sends what a later
page settled once its request is answered. It sends the oldest first, one
request per 100 owed ids, each with a 15 s deadline. The deadline bounds each transport attempt; a
token renewal before the request and the single retry after a 401 each have
their own. Whether an
acknowledgement or the next claim reaches the server first does not matter: a
share handed out again while its acknowledgement is owed is recognised by its
id and left out of the page. One the server confirmed is done with, whatever
the server counted for it (it may have gone already: acknowledged before,
swept, evicted). One it did not confirm (the request or its answer lost, the
deadline passed, a 429, a 5xx) stays owed: the sender stops there, and it goes
out again after the next page of the same run, or with the next run; the
server counts nothing for one it had deleted already, and that settles it. A
400, 403 or 404 is final for that request (ids the server never takes from
this device; a device that is not the caller's, revoked with its shares; a server from
before leases; or an account the auth gates refuse for now, whose claims are
refused too, so nothing is handed out meanwhile): its ids are dropped with one warning that names
none of them, and the next request goes out, so a refused one never holds
back the rest. A device keeps at most 4000 owed (two full runs' worth: the run
in progress and one before it whose acknowledgements all failed), the oldest
dropped beyond, and drops unsent one owed for longer than the server keeps
shares. A dropped acknowledgement costs a delivery, never a key: its share, if
the server still has it, comes back after its lease, is recognised by its session if it was imported, and acknowledged then; one
discarded as unusable or dropped at the attempt cap has no session and is
processed again. An answer without `leaseMs` (a server from
before leases) is never acknowledged; its shares had their vault copy as their
only copy, as before.

Each claim has a 15 s deadline too. A claim that gets no answer (a network
error, the deadline) may have reached the server, which leased its page all
the same, and no claim gets those shares until the lease passes: the client
claims again by itself once, 65 s later (the lease, and 5 s for the time the
request took to reach the server). A later lost answer replaces that timer, a
dispose clears it, and after three in a row with no answer (a device that
stays offline) none is armed until a run that ends with no lost claim, one at least
answered, starts the count again (a run whose first claim is answered and
second is lost leaves it); a refusal is an answer and arms nothing, and so does a lost answer while the
device is offline, which is not counted either (the fetches of the reconnect
cause the next claim). A run reads at most 20 pages that hold a share the device does not hold yet
or an element it cannot read. A page made only of shares it
holds already (kept here unacknowledged, or done with and owed) does not
count: the server hands those out again, oldest first, after each lease, and
20 pages of them would keep a run from ever reaching a share stored after
them. Each claim leases its page, so the next claim gets the page after it;
every claim counts toward a ceiling of 25 per run, under the 30 a minute of `e2eShares`, which the claims share with the
share uploads, the master-secret transfers and the message-key backup writes. More held shares than one run reaches (about
2500) leave a newer share to a run started within their leases, which starts
past them, or to the held ones being settled.

A passing failure acknowledges nothing. A malformed element of a page is
logged and skipped; the rest of the page is kept. A share whose sender device
is not pinned yet and whose device list cannot be read now (signed out,
offline, refused; an identity change is not this case) is kept and retried by
the next claim, at the latest at the next start of the account. Later shares
from the same sender wait behind it, since they may need the Olm session it
sets up; they are not counted while they wait, and once the first one is
dropped each is counted on its own. A kept share is dropped once its session
reached the device another way, or once the server has refused the look-up of
its sender (403/404) in five starts of the client, one start counting once
however many claims it makes, and acknowledged then. A failure that says
nothing about the sender (401, 429, 5xx, offline) is never counted, so such a
share stays kept until the look-up succeeds. Unacknowledged meanwhile, a kept
share is handed out again by the first claim after each lease: the client
leaves its kept record as it is (written over, its refused look-ups would
count from zero and it would be kept for ever) and lets the kept pass of the
run, which went through it already, be what processes it, so it is neither
imported twice nor counted afresh; each lease it waits costs a delivery of
about 600 bytes. The Olm layer of a share is decrypted first on a copy of
the state it would advance (the pairwise session, or the account for a
pre-key message that opens one), and the live state moves past the message
only once the group session it carries is stored. A storage failure while
that session is written (a full disk) therefore keeps the share, with nothing
consumed and nothing acknowledged: whatever else is written meanwhile, the
account (another sender's pre-key share, a replenishment) or that pairwise
session (a reply, a call signal), the message still decrypts, and the next
claim retries it, its sender's later shares behind it.

Disposing the service (logout, account switch) while a claim is in flight
lets the claim finish the page it holds, for at most 10 s, and nothing else:
from the dispose on no other request of that service goes out, nothing else in
it reads or writes the vault, and the claim itself asks the server nothing
more, so a share whose sender it would still have to look up stays kept,
uncounted, and what it imports is acknowledged by no request of its own: the
acknowledgements it owes stay in the vault, and the next start of the account
sends them (logout has dropped the tokens by then, and after a new sign-in on
the same page a request would carry the next account's bearer). The
acknowledgement sender stops too: one of its requests still on its way is not
confirmed on the device (its answer is dropped), so the next start sends those
ids again, which the server counts as nothing; and the timer of a lost claim
answer is cleared. A service started meanwhile for the same account on this
device (signing back in) opens the vault only once that teardown has run, so it
never loads an account the claim is still advancing. Whatever the claim had
not processed by then stays kept, and a page whose answer only arrives after
that is still written, raw, on the one vault connection the teardown keeps
open for it (released at once on a version change, i.e. an account
deletion): the one write that can still land beside a newer service, only of
kept shares, which that service's next claim lists, imports at once rather
than wait for their lease to pass, and acknowledges. A secure channel that
the claim's sessions reveal is pinned (§19.7) for the account that claimed
them, never for whoever has signed in since.

A key share and the later Olm messages of the same sender device ride one
pairwise session but travel apart: the share through the inbox, a DM call's
signals and a secure-voice key over the socket, decrypted as they arrive. A
newer message decrypted first leaves the share's message only to what
vodozemac (0.11.2) keeps for skipped messages: at most 40 message keys per
receiving chain, none for a message more than 40 behind the one that opened
the gap, and 5 receiving chains per session, so five ratchet turns of the
sender (each a reply of ours followed by one of theirs) put it out of reach.
A kept share is therefore imported before any newer Olm message of its device
is decrypted: the device-sealed decrypt imports that device's kept shares
first, its sender pinned by then. That includes a page an earlier service of
the account wrote late beside the current one (it makes the in-memory index of
kept shares unknown, so the next device-sealed decrypt lists the vault again).
If the import itself fails (reading the kept shares, or a write while one is
processed), the newer message is decrypted anyway rather than dropped, and the
shares wait for the next claim or signal. What this import settles is
acknowledged by the next claim run, never by a request on the way to the
message.

**Residual: a share overtaken while it is still in the inbox, while its
session cannot be stored, or while importing it fails.** Nothing orders a
share the client has not claimed yet against a signal that arrives over the
socket first, short of claiming before every device-sealed decrypt (a request
per call signal); a share whose session store keeps failing, or whose import
in front of a signal fails, is retried, but the signals are decrypted
meanwhile. Each is discarded as unusable at its claim once overtaken beyond
the bounds above. The lease does not change this: a share still on the server,
leased or not, is as far from the device as one never claimed. Decrypting a
share's Olm layer before its sender is pinned,
and leaving only the sender check pending, is not a way out within this
protocol: a session opened by a pre-key message is created against the pinned
identity of its sender (§4.3), and one created before that check would sit in
the device's slot, where every later send to that device reuses it unchecked;
the decrypted payload is a raw Megolm session key, which the vault keeps only
inside a pickle (§7), so holding it pending means an inbound session that
every reader must refuse until the check passes, a new trust state; and the
engine exposes no identity key of a pre-key message to check against later.
Also lost, by design: a kept share sent under an identity the user then
accepts as replaced (`acceptNewIdentity` re-pins and drops the old sessions),
one that continues a pairwise session that is reset, and in principle one
whose one-time key vodozemac has evicted (it keeps the newest 5,000) or whose
fallback key was replaced twice (it keeps the current and the previous one).

### 12.4 Rotation

A new outbound session is created when: none exists, either participant's
**device set** changed, `GROUP_SESSION_MAX_MESSAGES` (100) is reached, or the
session is older than `GROUP_SESSION_MAX_AGE_MS` (7 days).

Ages are read on the device's clock. A cached device list, a session, or the
last attempt behind a share retry, dated after the clock's time now counts as
expired, never as fresh until the clock catches up: the rotation decision's
two device-list reads are never answered from the cache, whatever the clock
reads, and such a session rotates at the next send as one past its age does
(its undelivered shares: below). What a smaller step back leaves is in §12.6.

Rotation keys off the device **set fingerprint**, not the server-supplied
`listVersion` — a server that injects a device while replaying the old version
must still force a re-key. The rotation decision always fetches device lists
with `force: true`, so a revoked device cannot keep receiving keys for the
cache window.

An undelivered share does **not** rotate. The share is retried on the same
session behind a 30s backoff and is dropped after 10 rounds: rotating on every
transient failure would burn peer one-time keys, flood inboxes, and
self-amplify. The retry is lossless — the key is re-derived at the session's
first known index from our own (encrypted) inbound copy via
`exportAtFirstKnownIndex()`, so the recovering device can still read the
messages it missed. Because it travels as an **ExportedSessionKey**, the share
payload carries `keyType: 'exported'` and the importer uses
`fromExportedSessionKey`.

A session rotated by age or message count first retries its undelivered
shares once, past the backoff (the 10 rounds still count): the rotation keeps
only the new session's undelivered shares, and with the device sets unchanged
every target of that retry is a device the fresh lists still name. A rotation
caused by a changed device set (in a secure channel also a changed member set,
§19.4) retries nothing, so the rotation hands the old key to no device or
member that left; the old session's undelivered shares are dropped with it,
and so are the ones the last retry could not deliver.

**Both** device lists are fetched fresh when deciding to rotate. A stale peer
list keeps feeding session keys to a revoked device; a stale *own* list
silently skips the fanout to a device the user just added, leaving those
messages permanently unreadable there (a 15s window was tried and the live
multi-device test caught exactly that). Concurrent fetches for the same user
are coalesced into one request, and `e2eStatus` is budgeted for the resulting
read rate (300/min) because these reads sit on the message-send path.

Revoking a device also clears it from the unacknowledged set — revocation *is*
the user dealing with it, and the warning must not outlive the device.

If **every** device of the peer fails signature verification (or they revoked
them all), sending fails loudly rather than producing ciphertext nobody can
read.

### 12.5 Trust and detection

- Per-device TOFU pinning (`identity:{userId}:{deviceId}`) and per-device safety
  numbers; a pinned device whose keys change is a hard `E2EIdentityChangedError`.
- **The device set — not `listVersion` — drives the new-device warning.** A
  hostile server can replay or roll back the version; it cannot make the set it
  serves match what the user acknowledged.
- **The baseline is the first list that names an identity.** The first time a
  user's list names a device or an account key, it is recorded as seen and
  acknowledged (TOFU, §4.4), with that account key as the acknowledged one
  (§14.3). A list naming neither (the answer for an account that has not
  started the app) records nothing, and a stored state holding neither is
  treated as absent, so the account's first device is never reported as one
  added since. A list naming an account key but no device does record a
  baseline: devices that key signs later are trusted, unsigned ones warn.
- The service emits device-list change events (`onDeviceListChanged`), which the
  store subscribes to, so a device appearing mid-conversation raises the warning
  immediately instead of at the next component mount. The first recorded list
  emits one too: nothing in it is new, but an unsigned device (this device
  itself, on an install nobody has approved yet) is reported from that first
  look, which may be the only one of the session. The store subscribes before
  the service's `initialize()` resolves.
- **This applies to our OWN account too.** A server that registers a device
  under the local user's id would otherwise receive every session key we fan
  out with no signal at all — the mirror image of peer injection. Unrecognised
  own devices raise the same warning badge and are highlighted in the device
  manager until acknowledged.
- Warnings are **sticky**: the set of device ids seen since the last
  acknowledgement is persisted, so a server that adds a device and then
  withdraws it cannot erase the notice — the device keeps whatever session key
  it was already given. Acknowledgement applies only to the exact devices the
  UI displayed, so one confirmation can never bless a change the user was not
  shown.
- Detection is advisory, not blocking: a newly-appeared device still receives
  the session key in the same operation (matching Signal's model). The control
  is that the user is told, verifiably and promptly — not that key delivery is
  withheld.
- `acceptNewIdentity` re-pins every device unverified, drops pairwise sessions,
  drops **inbound group sessions attributed to that user** (otherwise the holder
  of the old keys could keep publishing into a session we still trust), and
  clears outbound sessions to force a re-key.

### 12.6 Known gaps

- ~~Concurrent registrations could exceed `MAX_DEVICES`~~ — closed. The cap
  is still a count followed by an insert, but `PUT /e2e/devices` now locks the
  caller's account row (`FOR NO KEY UPDATE`) as the first statement of its
  transaction, before it reads or counts anything: an account's registrations
  run one after the other, and each count sees every device the ones before it
  committed, so the cap is a hard bound. It is the account row because an
  account's first device has no `E2EDeviceRegistry` row yet; only this route
  adds device rows. Re-registering an existing `deviceId` is never counted, so
  it still succeeds at the cap. An account deleted meanwhile answers 404, and a
  deadlock with an account deletion (which takes the E2E rows before the
  account row) is retried.
- A registration body carries no nonce, so a replay of an earlier same-key
  body (it needs the account's access token) still replaces the device's
  published one-time keys and fallback key with that body's: it can bring back
  one-time keys the device has already consumed and an older fallback key, and
  a peer that claims one fails to build a session with the device. Since a
  same-key registration keeps the cross-signature and the list version (§4.2),
  such a replay is no longer visible as a version bump or a lost
  cross-signature. Accepting only new keys on a same-key registration is not
  done: a second instance of the client over the same local store relies on
  the replacement.
- History reaches a new device only as far as the message-key backup (§16.4)
  covers: a session nobody backed up before every device was lost is gone.
- A key share kept unacknowledged (its sender could not be checked yet, its
  session could not be stored) is handed out again by the first claim after
  each lease until it is imported or dropped, and counts against its sender's
  inbox caps until then, as an unclaimed one does (§12.3). A share acknowledged
  is deleted at once; one never acknowledged is swept after 30 days.
- Ratchet-position bindings (§9.1) are per device and per session: a new
  device or wiped vault binds history as it is served, and an edit rolled
  back to a version sent under an EARLIER session is not detected. The
  same holds, for the messages concerned, for the entries a `gone` answer of
  the cache sweep removed (§9.1): the bindings stay, but the entry that rule
  2 compares with does not, so at the next showing of such a message a
  rollback of an edit to an older version of the same session is not
  detected.
- Ages are read on the device's clock (§12.4), so a clock set back by LESS
  than an entry's age leaves that age at zero or more, and every window
  measured from it runs longer by the size of the step: an unforced
  device-list read (safety numbers, device warnings) reuses a cached list
  longer, and the share-retry backoff and the wait before a message of an
  unknown session claims the inbox again both last longer; a session can
  outlive `GROUP_SESSION_MAX_AGE_MS` by as much, still rotated at
  `GROUP_SESSION_MAX_MESSAGES`. No key-distribution decision reads the cache:
  the DM rotation decision forces both reads (§12.4), and a secure channel's
  lists are fetched at every send (§19.3).
- ~~Cross-signing~~ — shipped, see §14: one safety number per account, and
  device trust is now a signature check rather than a user judgement call.

### 12.7 Pre-release reset

E2E shipped in the same unmerged PR, so the migration
(`20260730120000_e2e_multi_device`) simply `DELETE`s existing `e2e_devices`
rows rather than carrying a compatibility path. Clients re-register their
**existing identity keys** under a deviceId, so pinned identities survive; old
`olm1` history keeps decrypting from pickled sessions and the plaintext cache.

## 13. Encrypted attachments (Phase C, shipped)

- Client encrypts file bytes with a random per-file **AES-256-GCM** key inside
  the Rust binding (`encryptAttachment`/`decryptAttachment`, RustCrypto
  `aes-gcm`, one of the engine's own constructions listed in §3; JS sees the
  key and IV it returns, never the cipher) before the presigned S3 upload;
  the server stores an opaque blob. GCM's auth tag makes a swapped or
  corrupted blob fail decryption, so no separate content hash is needed.
- **Structured plaintext**: messages with attachments encrypt
  `"\u0001" + JSON {v:1, t:text, a:[metas]}`; text-only messages remain raw
  strings (wire-compatible with Phase B). The prefix is the single control character U+0001
  (`E2E_PAYLOAD_PREFIX`, written above as an escape, never as the raw byte);
  it cannot be typed, so raw text and payloads never collide. Each meta carries the real
  `fileName`/`mimeType`/`fileSize` plus `key`/`iv` — peer-authored metas are
  validated like any untrusted input and invalid ones dropped
  (`parseE2EPlaintext`, shared).
- **What the server sees**: presign requests with `encrypted: true`
  (DM-only) are forced to `application/octet-stream`, the S3 key ends in
  `-encrypted.bin` (never the real name), and `MessageAttachment` rows store
  only the key + ciphertext size — a client-supplied fileName is discarded
  server-side. Outer size cap = largest plaintext cap + 16-byte tag; the
  per-type plaintext caps are client-enforced (the server cannot see the real
  type — documented trade-off).
- Rendering: ciphertext is fetched through the existing authenticated proxy,
  decrypted in the binding, displayed via blob URLs (`E2EAttachmentDisplay`);
  retention/cleanup jobs work unchanged on ciphertext.
- The sender caches the **raw structured plaintext** (spec §7.2), so refetch,
  reply previews, and client-side search all recover text + attachment names
  (search matches file names too).

## 14. Cross-signing (Phase C, shipped)

Verifying a contact used to mean comparing a 60-digit number with **every one
of their devices**, and every device they added raised a warning the user had
to judge. Cross-signing replaces that with one number per account, and turns
"an unknown device appeared" from a UX prompt into a cryptographic fact: a
device either carries a valid signature from the account's master key or it
does not.

### 14.1 Keys

Each account has one Ed25519 **master key**. Its public half is published; the
private half never leaves a device unsealed.

```
master binding:  voxium-e2e-v2|master|<userId>|<masterKeyB64>          signed by MSK
device binding:  voxium-e2e-v2|device-cross|<userId>|<deviceId>|<curve25519>|<ed25519>   signed by MSK
```

The self-signature proves possession of the key being published. The device
binding names the user, the device, **and both of that device's public keys**,
so a signature cannot be replayed onto another device, another account, or the
same device after it re-registers with new keys.

There is deliberately **no separate self-signing key** (Matrix's SSK). That
layer exists so a master key can stay offline; ours lives in the same vault as
everything else, so it would add a level of indirection and no isolation. The
master key signs devices directly.

The existing per-device self-signature (§4.1) is unchanged and still verified —
cross-signing is an additional layer, not a replacement.

### 14.2 Trust ordering (the part that matters)

The server is untrusted storage. Every decision follows one precedence:

> **the secret we hold  >  the key we pinned earlier  >  what the server says**

Concretely, on startup (`bootstrapMasterKey`):

- **We hold the secret** → it *is* the account key. If the server publishes a
  different one we neither adopt it nor delete ours; the conflict is surfaced
  (`hasMasterKeyConflict`). If the server has none, we publish ours.
- **No secret but a pin** → we already know our account key. A different
  published key raises the conflict; we never mint a replacement. This device
  stays unsigned until an existing device approves it.
- **No secret, no pin, key published** → trust on first use, pinned
  **unverified**. Marking it verified here would let a server-supplied key
  bless server-injected devices.
- **Nothing at all** → genuinely the first device: mint, seal, publish,
  self-sign. When that publication is refused for want of proof (another
  first device of the account published its key since this start read none,
  §14.6), the key just minted, never published, is let go and the device goes
  on as in the case above: the published key, read again, is pinned
  unverified (§14.7). When that read fails (any error, an answer or none) the
  key is let go all the same and nothing is pinned; the next start reads the
  account key and takes the case above when it verifies then, or this case
  again when it does not. When the key read again does not verify, the minted
  key is kept and the refusal stands.

Two rules follow from this and are load-bearing:

1. **Never delete local key material on the server's assertion.** A server that
   serves a plausible wrong key would otherwise strip every device of its
   approval capability and break sending outright. One exception, and only
   one: the key a first device minted in this very start and never published
   is let go when that publication is refused for want of proof (§14.6:
   nothing was written), unless the published key read again does not verify;
   when that read fails, nothing is pinned. Nothing else holds that key and
   nothing was sealed under it, and the server gains no power by it: a server
   that refuses the publication and then serves a key, or fails the read so
   that the next start pins what it serves then, could already make the
   device pin a key of its choice by serving that key at the first read.
2. **Never mint a replacement for a key we have pinned.** "The account has no
   master key" is the server's word; believing it would wipe every device
   signature and force an identity-change prompt on every peer — a remote,
   repeatable trust reset that also trains users to click through the one
   dialog the whole model depends on.

Two consequences of that ordering are easy to get wrong, and both were:

- **Our own device's keys come from the account, not the response.** We hold
  this device's private halves, so cross-signing what the *server* says its
  public halves are is pure downside: the server would collect a valid account
  signature over an Olm identity it generated, and every peer who compared the
  account safety number would trust it silently.
- **A conflict on our OWN account is a warning, not an exception.** The send
  path re-reads our own device list on every message, so raising the
  peer-facing `E2EIdentityChangedError` there would not inform anyone — it
  would make encrypted DMs permanently unsendable. The pinned key is kept, the
  conflict is surfaced (`hasMasterKeyConflict`), and §14.4's reset is the exit.

**Rollout.** Cross-signing fields are absent from a node that predates them,
which reads exactly like "this account has no master key" — and acting on that
mints a replacement, wiping every signature and prompting every peer. So every
device-list response from a capable node carries `crossSigning: true`, and the
client bootstraps only when it sees that flag. Without it, it defers: no mint,
no pin, no conflict, and previously known cross-signatures are carried forward
rather than being read as "every device just lost its signature".

That grace **expires the moment a capable node answers**. The flag is
server-controlled and unsigned, so an unbounded grace would be a mute button:
withhold one boolean and "these devices are not signed by the account key"
becomes silence. Once this client has seen cross-signing work, a later omission
is read literally and the user is warned. Losing a cross-signature also counts
as a device-list change in its own right — otherwise a withdrawn signature
would leave the stored state calling the device signed forever. So the server
withdraws one only when it has to: a device re-registered with new identity
keys loses its cross-signature (it covers keys that no longer exist), while one
re-registered with the **same** keys keeps it, since the device binding names
the user, the device id and both public keys and all four are unchanged; that
re-registration replaces only the device's published one-time keys and fallback
key and does not bump the device-list version (§4.2). Revoking a
device drops it from the cross-signed set as well as the device set: under the
grace that set stands in for checking a signature, so a stale entry would let a
device re-registering under the same id be trusted without one.

### 14.3 Peer verification and the auto-trust window

`fetchDeviceList` verifies, in order: the master self-signature; the master key
against the TOFU pin (`master:{userId}` — a change raises
`E2EIdentityChangedError`); then each device's self-signature and its
cross-signature **against the pinned key**, never one supplied in the same
response.

Cross-signed devices are acknowledged automatically — no warning, no prompt.
That is the entire UX payoff, and it is gated: auto-trust applies only under a
master key the user has **acknowledged** (`acknowledgedMasterKey`) or verified
out of band. A key that first appears in the same response as the devices it
signs proves nothing, and *seeing* a key twice is not acknowledgement either.
Without that gate, a server could mint a master key for an account that never
had one, sign its own device with it, and have it silently trusted — strictly
worse than the pre-cross-signing warning it replaced.

`acknowledgedMasterKey` advances **only** in `acknowledgeDeviceList`, i.e. from
an explicit user action. Advancing it anywhere else — including on a response
where nothing looks outstanding — restores the same attack in two steps:
publish the forged key alone, then add a device signed by it.

Comparing the account number also does not stamp "verified" on devices the
account key refuses to sign. Cross-signed devices inherit the comparison at
read time; unsigned ones stay unsigned, which is the whole point. (Accounts
with no master key at all keep the per-device behaviour of §12.)

Devices without a valid cross-signature warn, are labelled "not signed by
<name>'s account key" in the badge, the safety-number modal and the device
manager, and cannot be cleared by acknowledgement alone.

### 14.4 Device approval

A device holding the master secret can approve another of its own devices:

1. queue the master secret to the target over the existing pairwise Olm channel
2. publish the target's cross-signature

**That order is deliberate.** The reverse leaves a device everyone treats as
fully trusted but which never received the key — and the approve button
disappears with it, because approval is only offered for unsigned devices.

The secret is assembled, encrypted, parsed and checked **inside the engine**
(`EngineSession.encryptMasterSecret` / `decryptMasterSecret`,
`EngineAccount.createInboundSessionForMasterSecret` for the pre-key case), so
the master secret never becomes a JS value (§3). Keeping it true takes three
guards, not just the absence of a getter:

- the generic `openSecret`/`sealSecret` refuse the `master_secret` context, or
  one call with the (constant, published) context would return the raw key —
  the sealed blob and the pickle key are both reachable from JS;
- the generic `EngineSession.decrypt` refuses any plaintext carrying the
  approval prefix, because Olm has no domain separation of its own and a server
  could otherwise re-file an approval envelope into the key-share mailbox;
- the base64 secret is zeroized after use — WASM linear memory is never
  returned to the OS and is readable from JS.

The importer requires the derived public key to equal the published master key,
and the ciphertext to decrypt under the sending device's pinned Olm identity.

**Claiming is retryable.** The mailbox read does not delete; the claimant acks
the rows it actually used or rejected. A read that consumed them would make
every transient failure permanent — the target is already cross-signed by then,
so it looks fully trusted to every peer, holds no key, and is no longer offered
for approval.

The expected key is what the account **publishes**, not what this device
pinned. The two differ exactly when a sibling has just run the reset above —
the sanctioned recovery — and checking against the stale pin would reject the
approval meant to rescue this device and then discard it. Adopting the secret
re-pins the account key, because holding it is the strongest proof there is.

"Rejected" means *provably* unusable: malformed, or already spent on a ratchet
that has moved past it. A row is never dropped for a failure that says nothing
about the payload — a sender we cannot look up yet, a request that did not
land. Acking on any error at all would rebuild the same dead end with the
client holding the delete button. Unacked rows are bounded by the per-device
cap and the retention sweep, so keeping them is the cheap side of the trade.

**Recovery.** If no approved device is available — a reinstall that lost the
vault, a lost keychain, an account key this device cannot prove — the honest
outcome is a new account identity: `resetAccountIdentity` mints and publishes a
fresh master key, and peers see the safety number change. The person confirms
the reset with the account password, which goes into the key publication and
into the delete of the backup the new key makes useless (§14.6, §15.5), and
nowhere else.

**Holding the key changes the remedy.** If this device still holds the account
key and the server has published something else, the fix is to publish ours
again — same key, same safety number, nobody re-verifies. Minting there would
throw away a working identity to undo a server-side edit.

It is offered **only** when nothing else can help: not while another device of
the account is still cross-signed, since that device may hold the key and
"approve this one from that one" is the answer; and never off a response that
did not advertise cross-signing, because such a node cannot report signatures
at all, so "every device looks unsigned" is absence of evidence rather than
evidence of absence. Otherwise the single
destructive action in the whole feature would appear during ordinary
second-device setup, and taking it would strip the approval from the device
that was about to help. Unlike the mint path it publishes BEFORE sealing: a
reset can be replacing a working key, so a failed publish has to leave the
device exactly as it was. Minting is safe there
precisely because the *user* asked; the danger §14.2 guards against is a
*server* provoking it. The encrypted account-key backup that avoids the reset
is §15.

### 14.5 At rest

The master secret is stored sealed (`sealSecret`, AES-256-GCM under the vault
pickle key) at `master_secret`. Sealed blobs carry the vault field name as
**AAD**, so two sealed fields cannot be swapped by anyone with IndexedDB write
access. `master:{userId}` holds public material only.

### 14.6 Server surface

`PUT /e2e/master-key` (publish + optionally sign devices), `POST
/e2e/devices/:deviceId/signature`, and a self-only master-transfer mailbox:
`POST /e2e/master-transfers` to queue, `GET` to read (non-destructive),
`POST /e2e/master-transfers/ack` to drop rows once used or rejected — all
scoped to the caller's own account and own device, per-device capped, and swept
with the key-share retention job. Every device-list response also carries
`crossSigning: true` (§14.2). The server verifies every signature it stores and
rejects the whole request on any bad one, but it is never the authority on
trust — the client re-verifies everything.

Cross-signing writes use their own rate limiter: sharing the 5/hour device
registration bucket made a normal multi-device setup 429 halfway through an
approval.

#### Replacing the account key

A signed-in session alone does not replace an account's key. `PUT
/e2e/master-key` with a key other than the one the account publishes is
accepted only with one of the two proofs of §4.2: the account password in the
body (`password`, an optional string of `E2EMasterKeyPublication`), or a
session opened by a credential sign-in at most `FRESH_SIGN_IN_PROOF_SECONDS`
ago. Without either the server answers 403
`Your password is required to change your account's encryption key or its backups`
(`KEY_CHANGE_PASSWORD_REQUIRED_MESSAGE`) and writes nothing. The first key, and
the key already published sent again (with or without device signatures),
need no proof and are answered as before, but for two answers they share with
every request of the route: the session is read before the transaction
whatever the request turns out to need, so a read of it that fails answers
500 (neither a refusal nor a proof); and the account row is taken first, so an
account deleted since the request was admitted answers 404 `User`. The key
already published sent again keeps its stored self-signature: Ed25519 signs
deterministically and both strings are canonical (§4), so a stored signature
that verifies is the one sent; only one that does not verify (stored before
the canonical rule) is replaced by the one sent.

- A password in the body is checked whatever the request turns out to need,
  before anything is read: a wrong one is 400 `Password is incorrect`, an
  empty one 400 `Password is required`. Wrong passwords count against the
  per-session budget of §4.2 (`rateLimitPasswordStepUp`); a request refused
  for its password gives its point of the approval limiter back.
- Whether the request replaces the key is decided inside its transaction,
  which takes the caller's account row first: an account's publications and
  its backup writes (§15.5) run one after the other, each deciding on what the
  ones before it committed. The proof is asserted again there: with a
  password, a session whose token version moved since its token was admitted
  is 401 `Session invalidated`; with a session, one no longer recent is the
  403.
- A replacement clears, in the same transaction, every device cross-signature
  the old key made and every message-key backup sealed under it (§16.1).
- The approval limiter (`e2eApprove`) counts per account AND session: a
  request refused for want of proof keeps its point there, so one session
  that spends its hour leaves every other session of the account its own.

A client sends the password only with an action the person confirmed with it
(the identity reset, §14.4), and never stores or logs it. The publications a
device makes by itself (the first key at a start, the published key sent
again) need no proof and never ask; one that a start makes over a key the
server already stores is refused outside the window, and §14.7 says what that
leaves.

### 14.7 Known gaps

- Fanout is unchanged: unsigned devices still receive session keys (warn, don't
  block — §12.5). Blocking would lock a user out of a new device with no way to
  approve it.
- Trust on first use remains for a peer's very first master key, as in any
  system without a prior channel. The safety number is what closes it.
- An account with no approved device online and no recovery key (§15) starts a
  new identity rather than recovering the old one (§14.4 makes that an
  explicit action instead of a dead end).
- A start that holds no account key, has pinned none, and finds none it can
  verify makes one and publishes it (§14.2; a device with a pin makes none).
  Over a key the server already stores, that publication is a replacement
  (§14.6), accepted only within `FRESH_SIGN_IN_PROOF_SECONDS` of a sign-in.
  Two cases reach this:
  - Two devices of an account that holds no key start at once, and the second
    publication arrives after the first. Outside the window the server
    refuses it and nothing is written: the account keeps the first key, so no
    device that pinned it sees a change, and the refused device lets go of
    the key it made (never published, so nothing else holds it), pins the
    published key unverified and waits for an approval like any new device;
    the approval hands it the account key, and no reset is offered. When the
    read of the published key fails, the made key is let go all the same and
    nothing is pinned: the next start reads the account key and pins it then
    (or, for a key that does not verify, makes one again). Only that refusal does this; any other answer to the
    publication leaves the
    device holding the key it made, as before, and so does a published key
    read again that does not verify (the case below). Inside the window (a
    device signed in to minutes ago, the usual case for a new one) the later
    publication is accepted and replaces the first key without asking, as
    it did before this rule: the cross-signatures and message-key backups of
    the first key go, and the device that published first reports from its
    next start that the account publishes a key it did not create.
  - The server stores a key whose signature the device cannot verify, which a
    device reads as no key. Outside the window the device keeps the key it
    made, unpublished and unsigned, with no conflict to report; it holds the
    key, so the reset is not offered, and it publishes the same key again at
    each start: the first start within the window of a sign-in publishes it.
- The engine ships as a committed WASM binary, so CI enforces that
  `pkg/.source-hash` matches the Rust source
  (`pnpm --filter @voxium/crypto-engine check:wasm-fresh`). Without it, a fix
  could live in the repository and in no user's hands: every other check reads
  `pkg/`, not `src/`.


## 15. Encrypted key backup (Phase C, shipped)

Until now, losing every device meant losing the account identity: §14.4's reset
was the only way back, and it cost every contact a re-verification. Backup makes
that recoverable — for the user, and only the user.

### 15.1 What is backed up, and what is not

The **account master secret** (§14.1). That is what a reset destroys and what
peers pin, so restoring it means the safety number never changes and nobody is
prompted.

Message history is **not** backed up. That is a separate mechanism (Megolm
session keys, one per conversation per rotation) with a different retention
question, and conflating the two would put megabytes of key material behind the
same single recovery key. History is covered by the separate message-key backup
(§16).

### 15.2 The recovery key

32 random bytes from the engine's CSPRNG, plus one checksum byte, base32
(RFC 4648 — no case distinction, and none of `0/1/8` to confuse with `O/I/B`),
grouped in fours. Shown once. Never stored, never transmitted, not derivable
from anything.

The checksum byte is `SHA-512("voxium-recovery-key-v1" || secret)[0]`, and the
canonical spelling is exactly 53 base32 characters. Both are part of the format,
not implementation detail: a key minted here has to validate in any other
implementation of it, and accepting a non-canonical length would let several
different strings stand for the same key — so a key with a character appended
would still verify, which is the typo the checksum exists to catch.

**Deliberately not a passphrase.** A passphrase needs a slow KDF, a further
construction the engine would have to take on (§3) — and worse, it would
make a server-held blob guessable offline at whatever entropy the user chose.
A 256-bit random key has no such attack. The cost is that the user must keep it;
that is the honest trade, and it is the same one Matrix's "security key" makes.

The checksum buys nothing cryptographically — GCM already fails closed. It
exists so a typo is reported as "that is not your recovery key" before any
request, instead of "decryption failed" after one, which reads like data loss.

### 15.3 The blob

`voxium-backup-v1|<secret_b64>|<public_b64>`, sealed with AES-256-GCM under the
recovery key, AAD `voxium-backup/master_secret`. Assembled, sealed, opened and
parsed **inside the engine**: the private half never becomes a JS string, and
the context is reserved from the generic `sealSecret`/`openSecret` for the same
reason as the vault's (§14.4) — the blob and the typed recovery key both pass
through JS, so a generic opener would be a complete bypass.

The payload carries the public half so a restore can prove what it recovered.
Versioned so message keys could be added later under the same recovery key
rather than a second one.

### 15.4 Restoring

The recovered secret must derive to the key the account **publishes**, verified
self-signature and all — not to whatever the blob happens to contain. The server
hands back the blob, so without that check it could substitute one of its own
making and the "recovery" would install a key it holds. Failing closed here
costs a user nothing: the honest answer is that this backup is for a different
account identity.

On success the device seals the secret, pins the account key **verified**
(holding it is the proof), clears any conflict, and cross-signs itself — a
recovering device is unsigned by definition, and leaving it that way would have
every peer warning about the device that just recovered.

### 15.5 Server surface

`PUT /e2e/backup` (store or replace), `GET /e2e/backup`, `DELETE /e2e/backup` —
own-account only, one row per account, size-capped (`KEY_BACKUP_MAX`). `PUT`
and `DELETE` are rate limited with the approval limiter (`e2eApprove`, shared
with device approvals and the master-key publication, counted per account and
session, §14.6); `GET` with the status
limiter (`e2eStatus`, shared with the device-list reads and the message-key
backup reads), so the reads that judge a write spend none of the approval
budget. The server stores ciphertext and a timestamp.
There is no server-side recovery, no passphrase hint, and no escrow: an operator
with the whole database learns only that a backup exists.

A signed-in session alone does not replace or delete a stored backup: either
ends the recovery key that opened it. A `PUT` whose blob differs from the
stored one, and a `DELETE` while a blob is stored, are accepted only with one
of the two proofs of §4.2: the account password in the body (`password` in
`E2EKeyBackupWrite`, and in `E2EKeyChangeProof`, the `DELETE`'s body), or a
session opened by a credential sign-in at most `FRESH_SIGN_IN_PROOF_SECONDS`
ago. Without either the answer is the 403 of §14.6
(`KEY_CHANGE_PASSWORD_REQUIRED_MESSAGE`) and nothing is written. The first
blob, the stored blob sent again, and a `DELETE` that finds nothing stored
need none, with the two answers §14.6 names for every request (a failing
session read is 500, an account deleted meanwhile 404 `User`). The password
is checked, the step-up budget charged and the approval limiter's point given
back exactly as for the key (§14.6), and the decision is made on the row the
request overwrites, inside a transaction that takes the caller's account row
first.

The client asks for the password in the confirmation of the actions that need
it, and sends it with that one request: a new recovery key over a backup that
is stored, or that it could not read, and turning recovery off. A first
backup asks nothing; when the server answers it with the 403 (a backup was
stored meanwhile), the client reads the backup again and opens the
confirmation: the one that says the recovery key of the stored backup stops
working, or, while a write of this device is in doubt (§15.7) and may be what
was stored, the one that says a stored backup is replaced. The identity
reset's delete carries the reset's password (§14.4).

A reset that mints a NEW identity deletes the blob, because it could then only
ever fail to open. A reset that merely re-publishes a key this device already
holds (§14.4) leaves it alone.

That second rule is deliberately conservative rather than exact. Re-publishing
changes what the account publishes if the server had published something else,
so the stored blob MAY be orphaned — but it may equally be the backup of the
very key being re-published, and the client cannot tell which without the
recovery key. Deleting would destroy a working recovery to tidy up a possibly
dead one, so the blob stays and a restore that cannot open it says so plainly
("that key may belong to a previous account identity") instead of blaming a
typo. Creating a backup carries a weaker mirror of the restore rule: a key
this device holds is not backed up while the account publishes a different
key the device can verify. With no key published, or one that does not
verify, the key it holds is backed up even when the account does not publish
it (a start whose publication was refused, §14.7): the recovery key shown
then opens a key no peer knows as the account's until it is published.

### 15.6 Retention

A backup is the one piece of E2E material designed to outlive every device, so
no age sweep can ever reclaim it — which makes it the worst row to leave behind.
It therefore has a real foreign key to `User`, cascading on delete, as do the
message-key backups (§16) and the devices (their one-time keys cascade from the
device).

The others (registry, master key, key shares, transfers) have no FK, which
predates this. Account deletion calls `purgeE2EMaterial()` before removing the
user, covering all of them, devices included; adding FKs retroactively needs an
orphan-cleanup migration on a live database and is left as a follow-up.

### 15.7 Known gaps

- Message history is not part of this backup; see §16 and its gaps (§16.4).
- A user who loses the recovery key AND every device is back to §14.4's reset.
  This is a deliberate floor: any mechanism that could rescue them could also
  rescue an attacker who compromises the account.
- The blob is one row per account; there is no versioning or rollback, so a
  replaced backup invalidates the previous recovery key immediately.
- **A write whose answer is lost.** Each write of the backup is judged against
  a BASELINE, identified by its blob (`GET /e2e/backup` returns it; each blob
  is sealed under a fresh nonce, so the string identifies one write;
  timestamps are never compared). The baseline stands for the backup the
  person last held a recovery key for, which is an assumption: with no write
  pending it is simply what the server holds when the write begins (another
  device may have written it), and on a first setup it is "none".
  - **What the vault keeps** (`key_backup_writes`, one value, so each change is
    one fenced write on the serial queue): the record of a write not confirmed
    (the SHA-256 of the baseline blob or "none", and when a check first found
    the baseline still stored), the SHA-256 of every blob this device sealed in
    a write that was never confirmed (the last 32, oldest out first), and that
    of the blob whose key it showed last. Digests only, never a recovery key or
    the master secret. It survives a logout and goes with the vault when the
    account is deleted on this device.
  - **Before the `PUT` leaves**, one write stores the record and adds this
    blob's digest to the list; when it cannot be written, nothing is sent. With
    a record present (an earlier write of the chain was not confirmed), the
    record's baseline is kept, whatever the server holds now. A 4xx is a
    refusal, reported as one, and puts the value back as it was.
  - **Judging.** When the `PUT` gets no usable answer (no response, or a 5xx),
    the client reads the backup again. The blob this attempt sealed means the
    write landed: the new recovery key is shown as after an answered write,
    its digest leaves the list and becomes the confirmed one; only this proves
    the key opens what is stored. Otherwise, and at every later check:
    - a blob whose digest is in the list is `changed`, with or without a
      record and whatever happened since (a settle, recovery turned off and on,
      a later answered write that it overtook): it is this device's own write,
      and its key was never shown;
    - with a record, the baseline is `unchanged`; the confirmed blob ends a
      record left behind by a confirmation the vault could not store (nothing
      to warn about; the blob confirmed in the running session counts too);
      no backup where there was one is `changed`; any other blob is
      `elsewhere`: not written by this device's recent attempts. Another
      device of the account may have written it and shown its key, or not;
      this device cannot tell which;
    - a failed read is `unknown` while a record is pending; without one the
      check fails, since it found nothing out, and gives no outcome;
    - without a record and without a blob from the list there is nothing to
      say.
  - **When it is judged.** After the write, when the account recovery panel
    opens and on "Check again", and at no other time: the backup is read only
    when the panel opens or the person asks. Opening the panel never
    waits on the serial queue for nothing: no record and no digest answer from
    one vault read with no request, digests alone are a read and a comparison
    off the queue, and only a record is judged on the queue, while the panel
    already shows the backup state; the notice joins when the judging answers.
  - **The line that says recovery is set up** shows only once, during the
    panel load under way, a judging (the load's own, a "Check again", or the
    read after a write) has answered from a successful read, or a key was
    shown during that load for what is stored. From the start of each load
    until its judging answers, while that judging waits on the queue, and
    after it failed, the line is absent and nothing else is added; a judging
    that fails keeps the notice there was. A load with no record and no
    digest is judged from one vault read, so its line comes back as soon as
    the backup state is read. Loads and checks apply in the order they were
    asked: what an earlier one read is dropped once a later one was asked.
    The notice of a write that got no usable answer, a dismiss and turning
    recovery off each apply over every load asked before they answered.
  - **What the person is told.** `unchanged`: what was found when this device
    checked, that the write may still land, and to check again in ten minutes
    before counting on the recovery key they saved; never that the key works
    now. `changed`: a recovery key saved before no longer works (or, with no
    backup stored, opens nothing), and a new one should be made now; on a
    first setup, that a backup is stored whose key this device never showed.
    `elsewhere`: the stored backup was not written by this device's recent
    attempts; if another device of the account made it and showed a recovery
    key, that key opens it, and otherwise a new one should be made.
    `unknown`: the outcome is unknown and a saved key may no longer work.
    While the outcome is `changed`, `unknown` or `elsewhere` the panel does
    not say the backup is set up. "Check again" is offered for `unchanged`,
    `unknown` and `elsewhere`; when it ends with nothing pending and a backup
    stored it says recovery is set up. "Make a new recovery key" is offered
    for every outcome, behind the replace confirmation when a key may still
    open what is stored (`unchanged` and `unknown` on a replace, `elsewhere`
    always), at once otherwise. A device that cannot make a key (it does not
    hold the key the account publishes) says so instead. `elsewhere` and a
    backup that is gone can be dismissed, and so can `unchanged` and
    `unknown` on a device that cannot make a key. A `changed` notice while a
    backup is stored can never be dismissed, on any device.
  - **The record is cleared** when a key is shown for the stored backup, when
    recovery is turned off, when the notice is dismissed (which drops the
    record and nothing else), or by a check made at least ten minutes after a
    check first found the baseline still stored (a time read from the record
    that lies ahead of the clock starts that window again; a new write of the
    chain restarts it). None of these empties the list: a key shown moves only
    its own blob out of it, so a landing of this device's own is still
    recognised after any of them.

  What remains: a write still running on the server can land after any check and
  after a later answered write, so a key that write showed can stop opening what
  is stored; only the device that made a write can recognise its landing, and
  another device of the account knows nothing of this one's record. These are
  accepted limits:
  - With no record, a stored backup that is not one of this device's last 32
    unconfirmed writes shows as set up. That is right when its key was shown,
    on this device or another, and wrong for another device's write whose key
    was never shown, for a write of this device older than those 32, and for a
    vault that lost its list.
  - A notice lives only in the settings panel.
  - A confirmation the vault could not store reads as `changed` after a
    restart when no check in the same session stored it (a check right after
    the key was shown does), until the stored backup changes (a new key made,
    recovery turned off).

  The two complete fixes stay unchosen, each trading a worse failure for this
  one: a two-phase write (the new blob staged, then promoted by a confirm call
  once the key was shown, so the old key keeps working until the confirm, which
  is wrong when it leaked), or the key shown before the write and the blob read
  back (the person may write down a key whose upload then fails).

## 16. Message-key backup (Phase 2 of the always-on plan)

§15 backs up the account *identity*. This backs up the ability to *read history*
— the thing that decides whether a newly linked device is useful or a blank
window. It matters more under always-on, because once every DM is encrypted
there is no plaintext history left to fall back on.

### 16.1 The subkey

Session keys are sealed under `SHA-512("voxium-msgbackup-v1" || master_seed)[..32]`,
a domain-separated subkey of the account master key.

**No second secret.** Every approved device already holds the master secret and
recovery already restores it, so deriving from it means: nothing extra to
distribute, no approval-payload version to bump, no envelope handed between
devices, and no second string for the user to keep. Exactly the devices that can
read new messages can read old ones.

It is one of the engine's own constructions (§3 lists them all), and the only
one that derives a secret key. A single domain-separated hash over an
already-uniform 32-byte seed is the
smallest construction that does the job; anything more belongs in vodozemac or
a vetted crate.

**The consequence, documented rather than mitigated:** replacing the master key
makes existing backups unreadable, so the server drops them in the
transaction that replaces it (§14.6). A replacement takes the password or a
sign-in made minutes ago: the identity reset (§14.4), confirmed with the
password (a desktop older than this rule sends none, and is answered only
inside the window of its sign-in), or a start's publication inside the window
of its sign-in, over a key another first device published a moment earlier or
over a stored key the device cannot verify (§14.7).
A reset made because every device was lost loses nothing more, since there
was no local history either, and the recovery-key path preserves both; a
reset made to leave a key conflict while another device still holds the old
key, and the publication inside the window, drop backups that key could
open. A first device whose publication is refused outside the window
replaces nothing and drops nothing: it lets its own key go and waits for an
approval (§14.7).

### 16.2 What is stored

One row per Megolm session: `{ conversationId, sessionId, firstKnownIndex, blob }`.
The blob is AES-256-GCM with the AAD bound to
`voxium-msgbackup/session_key|<conversationId>|<sessionId>`, and it seals the
session key **together with who sent it** — a session restored as our own cannot
decrypt a peer's messages, and the server has no business learning the sender.

`firstKnownIndex` is the one field deliberately left in the clear, because the
SERVER is what has to compare it: a device that joined a session late exports
from a later index and holds strictly less of it, so a last-writer-wins upsert
would let it overwrite a key covering the whole session and destroy the messages
in between. Writes therefore only ever move a session EARLIER in the ratchet;
an equal or later index is a no-op. It reveals only how far into a session a key
begins.

The table is capped per account (`MESSAGE_KEY_STORE_CAP`) and reaching it
**refuses new uploads rather than evicting old ones**. Every other capped table
here can be refilled — a key share can be re-sent — but nothing can regenerate a
Megolm key nobody holds, so eviction destroys history irrecoverably while
refusing costs only keys the client still has locally. Apart from an account
deletion and an identity reset (§16.1), the server removes backups only when
their scope no longer exists (a conversation id that names no conversation,
or `ch:` and an id that names no secure channel), in a nightly job an
administrator switches on: such an id never comes back, so those rows open
nothing for anyone.

`DELETE /e2e/message-keys` deletes an account's stored rows only with one of
the two proofs of §4.2, as a backup delete does (§15.5); without either the
answer is the 403 of §14.6 and nothing is deleted. With no row stored it
deletes nothing and needs none. A client no longer sends it: the replacement
of the account key deletes the rows in its own transaction (§14.6).

That binding is load-bearing. Without it a server could move rows between
conversations, and a restoring client would decrypt one conversation's history
believing it belonged to another.

Keys are exported at their **first known index**, so a restoring device reads the
whole session rather than only the part the uploading device happened to see.

### 16.3 Client behaviour

- `backupMessageKeys()` uploads sessions the account has not stored yet, in
  batches. Already-uploaded ids are remembered locally — losing that record
  re-uploads, and the server upserts, so it is an optimisation and not state
  anything depends on.
- `restoreMessageKeys()` pages through every stored key and imports what is
  missing, through the same path a key share takes — so the session-id check
  that rejects a mislabelled key applies here too. One unreadable row is skipped
  rather than abandoning the rest of someone's history. Each page is one step
  of the client's serial crypto queue: sends, decrypts and call signals run
  between two pages, so restoring thousands of sessions holds none of them up
  for the whole pull. A page that finds the account key replaced since the
  pull began (only another restore can: a reset keeps a key the device
  holds, and a pull runs only under a held key) stops the pull, and so does a
  dispose.
  The pull asks for at most as many pages as the server can store for one
  account plus two (`MESSAGE_KEY_STORE_CAP / MESSAGE_KEY_PAGE_MAX + 2`, 102:
  the server's cap is checked before an insert without a lock, so two devices
  backing up at once can leave an account slightly over it), counting every
  request it makes across starts, failed ones included; at that count it stops
  for good, so a server that never ends its cursor, or fails its last page,
  cannot keep it going.
- A pull that stops before its end (the app closed, a dispose, a failed
  request) goes on at the next start of the account from the page it had not
  read, as long as the device still holds the same account key: before each
  page request the vault records that key's public half, the page's cursor
  and the number of requests made so far, this one included (`history_pull`,
  §7), and the record is dropped once the pull reaches the end or the cap.
  The listing's cursor is a position: a page holds the account's rows whose
  id is greater than the cursor, in id order, so a cursor whose row the
  server removed meanwhile still reads on from where it stood. A
  page that failed is the first, and only, request of the next start until it
  answers. A restore or a device approval that installs an account key
  records a pull from the start in the same step, so a key installed just
  before the app closed still has its history read at the next start. A
  record left under another account key is dropped unread. A newer pull supersedes a running one: it reads from its own start
  and owns the record from then on.
- Only a device holding the master secret can seal or open, which is the same
  condition as being able to approve devices.

### 16.4 Known gaps

- A device backs up what it holds. A session nobody backed up before every
  device was lost is unrecoverable — the backup is a copy of what existed, not
  an escrow.
- Sessions are stored per account, so the server learns how many sessions an
  account has and which conversation each belongs to. That is metadata it
  already has from message routing (§11.8).

## 17. Device linking (Phase 3 of the always-on plan)

Approving a second device used to mean finding it in a list and pressing a
button, with nothing to check it against. Linking replaces that with "type the
code your new device is showing" — which is easier *and* strictly safer.

It is not a new protocol: one digest the engine computes (§3), and a safer
trigger for the approval flow of §14.4.

### 17.1 The code

`base32(first 10 bytes of SHA-512("voxium-link-v1" || userId || 0x00 || deviceId || 0x00 || curve25519 || 0x00 || ed25519))`,
16 characters, grouped `XXXX-XXXX-XXXX-XXXX`. `userId` and `deviceId` enter
as UTF-8, and the two keys as their unpadded base64 text, exactly as the
server serves it, not as raw bytes (the engine parses each key first only to
refuse a malformed one). Public material only, like a safety number. The four
fields are separated by a NUL byte (`0x00`) so no two different tuples can
concatenate to the same input.

### 17.2 Why it is safe

- **It is not a capability.** Knowing the code grants nothing: approval still
  requires the other device to hold the account key and its user to confirm. A
  code read over a shoulder, screenshotted, or shouted across a room is worth
  nothing on its own.
- **It binds approval to published keys.** The approving device recomputes the
  code from the keys the SERVER served for each unsigned device. A device the
  server injected has keys of its own making, so it produces a different code —
  a user typing what their real new device displays can never land on it. That
  is the property the old list-and-press flow could not offer at all.
- **Already-trusted devices are not linkable**, so a second approval of a device
  that is already cross-signed cannot be provoked.

### 17.3 Residual risk

**Phishing.** Someone can be talked into typing an attacker's code. Nothing in
the construction prevents that, so the mitigation is procedural and must not be
skipped: the approving device shows *what it is about to approve* — the device
id and when it registered — and requires a confirmation, and every device of the
account sees the new device afterwards through the existing own-device warning
(§12.5).

**Entropy.** 16 base32 characters is 80 bits. An earlier draft used 8 (40 bits)
on the reasoning that a preimage needs a registered device, so the 5-device cap
and the approval rate limiter bound the attempts. That reasoning was wrong: the
attacker picks `deviceId` and both keys, so they grind the digest *offline* and
register only the one device that already matches. Neither the cap nor the
limiter is reachable from an offline search, and 40 bits falls in minutes on a
GPU. 80 bits puts it out of reach while keeping the code typeable.

Two devices matching one code therefore cannot happen by chance, so the
approving client refuses the lookup outright rather than picking one — the
server chooses the order of that list, and "first match" would let it seat a
decoy ahead of the real device.

### 17.4 Not yet built

QR is the same value in a different wrapper and waits for a client with a
camera; Voxium is desktop-first and neither end has one today. The typed code is
the primary path and is complete on its own.

## 18. Where the controls live

An early version of this feature put everything behind the lock badge of a
single DM: the device list, approvals, the recovery key, the identity reset.
The data model was always account-scoped, but the *surface* was not, and users
read the surface. That is what made a per-account feature look per-conversation.

The split is now by what the control actually governs:

| Control | Where | Because |
|---|---|---|
| Safety number, "mark verified", per-device detail | DM lock badge | it is a statement about **that contact** |
| Device list, approve / revoke, linking | Settings → Security | it is **your account**, identical in every conversation |
| Recovery key, backup, restore, identity reset | Settings → Security | same |

The DM badge keeps a shortcut into Settings → Security, so the path from
"something looks wrong here" to "manage my devices" stays one click — but the
thing being managed is presented as what it is.

The badge itself stays quiet: it renders nothing in the healthy case and names
the most actionable problem when there is one (§14, `badgeState`). A lock shown
on every conversation is noise that teaches people to ignore the one time it
matters.

## 19. Secure channels (group E2E)

Invite-only, end-to-end encrypted text channels inside a server. This is the
"many-member E2E" that the first version of this spec (§1, §11.7) deferred — built as a generalization of the
machinery above, not a second protocol. The crypto engine is unchanged.

### 19.1 Model

- `Channel.secure` marks the channel; `Channel.createdById` names its sole
  manager. `ChannelMember` rows (composite PK `[channelId, userId]`,
  `isCreator`) are the ONLY source of access: visibility and permissions are
  membership-derived, and the owner/ADMINISTRATOR fast paths in the permission
  calculator are pierced — a non-member owner computes to `0n` like anyone
  else. Role overrides do not apply and cannot be created.
- Creation is gated by a new permission bit, `CREATE_SECURE_CHANNELS` (bit 20,
  server-level only — stripped from channel overrides like ADMINISTRATOR).
- **Opacity rule**: every surface a non-member could probe (member list,
  rename, role overrides, reorder, mark-read, search, key-share posting, the
  batch device endpoint) answers exactly as it would for a channel that does
  not exist. The single non-member surface is moderation: a COUNT in server
  settings (MANAGE_SERVER), and delete-by-id (owner/ADMINISTRATOR). The id
  reaches the admin from a MEMBER — the channel context menu offers "Copy
  channel ID" to every member — never from the server: messages in a secure
  channel cannot be reported (the reports endpoint answers exactly like a
  nonexistent message, for members and non-members alike, before any
  membership lookup), so the members deal with each other and escalate by
  handing the id over. Content is never readable; deletion is the only lever.
- Members can leave; only the creator invites/removes/renames/deletes. A
  creator leaving the server (kick, leave, account deletion) deletes their
  channels, with member-scoped events and S3 blob cleanup.
- A `ChannelMember` row exists only while its user is a member of the
  channel's server. Every end of a server membership removes that user's rows
  in the server (and deletes the channels they created) in the SAME
  transaction as the membership row, so the departure commits whole or not at
  all; the events, the voice eviction and the blob cleanup follow the commit.
  Every write of a row (creation, invitation) checks its user's server
  membership inside the writing transaction, under a `FOR KEY SHARE` lock on
  the membership row (the weakest lock the removal's DELETE still waits for;
  an UPDATE of the row does not), so a concurrent removal is ordered before
  or after it.
  A new membership starts with none: every join deletes any row of its user
  in that server in the join's transaction, so a rejoin never restores a
  channel without a new invitation.

### 19.2 Scopes

Group-session state is keyed by a SCOPE string wherever a `conversationId`
used to flow: a bare cuid is a DM, `ch:{channelId}` is a secure channel
(`e2eChannelScope` / `parseE2EScope`, shared). Cuids never contain `:`, so the
namespaces cannot collide — and the message-key-backup AAD embeds the scope,
making the separation cryptographic where it is at rest. `E2EKeySharePayload`
stays `v: 2`; the field name is kept for wire compatibility.

### 19.3 Key distribution

One outbound Megolm session per channel per sender, fanned out pairwise over
Olm to every member device (`E2E_LIMITS.SECURE_CHANNEL_MEMBER_CAP` = 25
members × `MAX_DEVICES` = 125 shares worst case — inside the key-share caps).

- `GET /e2e/channels/:channelId/devices` returns every member's device list in
  one response (member-only, opacity rule). Each per-user payload feeds the
  SAME verification path as the per-user GET (`processDeviceListPayload`):
  signature checks, TOFU pinning, cross-signing, warnings.
- That response is the AUTHORITATIVE member list. Rotation decisions never
  depend on socket events — a missed event fails closed at the next send.
- The key-share write gate is scope-aware: DM scopes keep the pre-transaction
  participant check; channel scopes are verified INSIDE the write transaction
  (sender ∈ members; recipient ∈ members or the sender's own device), so a
  concurrently removed member cannot receive a share that commits after their
  membership row is gone.
- `assertSharesE2EContext` extends the bundle-claim/device-list guard: sharing
  a secure channel is an E2E context, so co-members can build Olm sessions
  without ever opening a DM — while both are members of the channel's server.

### 19.4 Rotation and the product guarantees

`needsChannelRotation` adds ONE trigger to the DM set (device-set fingerprints,
100 messages, 7 days): the member set itself, read from the fingerprint map's
keys. That makes both product guarantees structural rather than policed:

- **Removal**: the next send creates a session the removed member never
  receives. They keep at most the old session — messages they were already
  entitled to read.
- **No history for invitees**: joining changes the member set, so the next
  send rotates; the invitee never receives any earlier session key, and no
  code path re-shares an old session to a new member.

A member with NO published device does not block the room (any invitee could
otherwise freeze a channel by never onboarding); sends report
`notReadyUserIds` and the UI names who cannot read yet. A member whose
published devices all fail verification DOES block the send — that is a
directory problem, not an onboarding state.

### 19.5 Message + attachment enforcement

Secure channels are born encrypted, mirroring §5/§6 exactly: `encrypted: true`
required (400 otherwise, no downgrade), envelope validated, content stored
verbatim (never sanitized), mentions never resolved, excluded from server
search (`encrypted: false` filter + secure channels dropped from the channel
enumeration), edits are fresh ciphertexts under the same id, attachments
presign only as opaque `application/octet-stream` blobs with server-forced
names. The client refuses EVERY unencrypted row in a secure channel, `type: 'system'`
included (channels never carry server notices) — the §9 display gate, with no
notice exception.

Client search over a secure channel runs on this device's plaintext cache,
like encrypted DMs. Unlike encrypted DMs, secure-channel messages are NOT
reportable at all (§19.1): the report button is absent for them and the
endpoint refuses opaquely. The `contentSource: 'reporter'` path applies to
DMs only.

### 19.6 Known gaps

- Metadata: the server sees membership, message timing/sizes and the channel
  NAME (needed for the members' own UI) — same class of leak as §11.8.
- Secure channels have their own per-space cap,
  `maxSecureChannelsPerServer` (default 5; 0 freezes creation), resolved like
  every other limit and counted inside the create transaction under a row lock
  on the space, so concurrent creations cannot overshoot it. They consume real
  resources, so they are capped, but they do NOT count against
  `maxChannelsPerServer`: the plain channel cap counts non-secure channels
  only, and its refusal says nothing about secure ones. Accepted consequence:
  a CREATE_SECURE_CHANNELS holder who reaches the secure cap learns that the
  space holds that many secure channels (the refusal names the cap) — the
  same number MANAGE_SERVER already reads from the count endpoint, never
  which ones or whose.
- The client's `message:new`/`message:update` handlers decrypt asynchronously
  before touching the store — the same shape the DM handlers have — and are
  not serialised: their decrypts can end in another order than their events
  arrived. The view settles what they bring by the rules of §9.1 ("What the
  view shows when copies of a row cross"): rows stand in the order of the
  server's time, a delete that arrived while an insert or an edit of that
  message was decrypting keeps it out, and the newest edit received is what
  the row shows. A handler names the channel its event is about, and the
  view takes nothing for another channel or conversation than its own, nor
  anything gated for an earlier view of it (a row that view's page already
  shows is news as if it had landed, its late copy applied nowhere); a
  channel on screen whose view the store does not record is fetched again
  at once. What remains is bounded by what the view remembers (500 deletes
  and edits at most, 5 minutes each, dropped at every change of view as
  §9.1 defines it): a decrypt that outlives it shows its row as it was sent
  until the next fetch. The cases §9.1 lists as unchanged (a row that a
  newest page or a page around a message replaces while it was on its way,
  a new message after a window opened around an older one, the order of
  versions by the server's edit time, a deleted message that still counts,
  sounds and notifies in a channel not on screen) are not covered either.
- Message-key backup accepts channel scopes transparently, so a device that
  backed up can restore its own history; there is no cross-member history
  transfer (consistent with no-history-on-join).
- ~~Voice is out of scope~~ — shipped as secure VOICE channels (§21):
  encoded-frame E2E audio through the SFU, audio-only in v1.
- Replay and rollback of a secure-channel message share the DM rule (§9.1)
  and its residuals: per device, and blind across a session rotation.
- First contact (§19.7): a device that has never seen a channel as secure
  has nothing to pin against.

### 19.7 The client pin

The server marks `secure` immutable at creation, but every client decision —
the fetch gate, the socket gate, the encrypted send, the lock icon, the
secure-voice join, search — used to read the flag off the server's channel
list. A list that answered `secure: false` would have rendered forged
plaintext unlocked and sent the user's next message in the clear. So the
client pins: once this device has seen a channel as secure, it stays secure
for that account (`utils/securePins.ts`, localStorage
`vox:securePins:{userId}`, validated on load, never networked).

- **Sources of a pin:** a channel record arriving with `secure: true`; the
  secure-channel create response; a successful members fetch (that endpoint
  answers only for secure channels); a key share for a `ch:{channelId}` scope
  — `E2EService.pinSecureScope`, called when an inbound group session is
  imported and when one decrypts, so a new device pins before it has ever
  loaded the channel list.
- **One normalisation point:** `withSecurePins` / `withSecurePin` in
  `serverStore` is the only way a channel record enters the store (server
  detail fetch, `addChannel`, `updateChannelData`). A pinned id arriving
  without the flag is stored as `secure: true`. Consumers that may not have
  the record (a `message:new` for a server not being viewed, the chat fetch
  and send paths) ask `utils/secureChannelGate.ts`: store flag OR pin (OR, for
  a message, its own `encrypted: true` — always a safe reason to decrypt,
  never a reason to skip it).
- **A downgrade is shown, not followed:** a one-time warning toast per
  channel per activation (per login or page load) plus a `console.warn`
  naming the id; the channel keeps its lock, plaintext rows render as the
  refused row, sends are encrypted (a server that also withholds the device
  list makes the send fail, never go out in the clear), and voice takes the
  secure path.
- **Lifetime:** never un-pinned — not on `channel:deleted` (delete-then-
  recreate under the same id is the obvious bypass), not on leave, kick or
  logout. Cleared only by self-service account deletion
  (`forgetSecurePins`), alongside the E2E vault.
- **Residual: first contact.** A fresh install that has never loaded the
  channel as secure and never received one of its keys has nothing to pin
  against; a server that withholds the key shares AND flips the flag still
  wins on that device. Closing it needs a creator-signed channel manifest —
  a later design.

## 20. E2E-authenticated DM call signaling (shipped)

DM calls are P2P WebRTC, so media has always been end-to-end encrypted by
DTLS-SRTP. The gap was the *signaling*: SDP offers/answers and ICE candidates
relayed through the server in plaintext, and the DTLS handshake trusts the
fingerprints exchanged that way — a compromised relay could substitute
fingerprints during setup and silently MITM a call. This section closes that
gap: every `dm:voice:signal` payload now travels as a pairwise-Olm envelope
sealed to the peer's one call device, so the fingerprints ride inside
authenticated ciphertext and a substitution dies against pinned identities.

### 20.1 Threat model

- **In scope:** a relay (compromised server, or anything that can rewrite
  `dm:voice:signal`) substituting or injecting SDP/candidates during call
  setup; replay and reorder of captured signal envelopes; a server inventing a
  device id to route signals somewhere else.
- **Out of scope (unchanged):** call *metadata* — who calls whom, when, for
  how long, ring/joined/left/mute/deaf/speaking events and the 'Voice call
  started/ended' system messages stay plaintext. They are presence, not
  content.

### 20.2 Wire format

The `signal` field of `dm:voice:signal` is an olm1 envelope string
(`buildE2EEnvelope`). Inside the Olm plaintext (`buildCallSignalPlaintext` /
`parseCallSignalPlaintext` in `packages/shared/src/e2e.ts`, strict exact-keys
parser):

```
{ v: 1, conversationId, senderUserId, senderDeviceId,
  epoch,   // random per signaling session — receiver resets seq tracking on change
  seq,     // strictly increasing within an epoch
  signal } // { type: 'offer'|'answer', sdp } | { type: 'ice-candidate', candidate }
```

The receiver verifies every binding field against its OWN pinned state (the
`importKeyShare` pattern): conversation, sender user, sender device. The
`epoch` exists because reconnects re-glare with fresh counters on one side
only — a bare per-call seq would deadlock every reconnect. Exact replay is
already impossible at the Olm layer; the epoch/seq check is ordering hygiene
and defense-in-depth. A superseded epoch is never accepted again (per-call
epoch history): Olm retains skipped message keys, so a relay that WITHHELD an
old-epoch envelope could otherwise inject it — authentic but stale — after
every re-glare. The server relays the payload opaquely
(`dmVoiceHandler` requires string-or-object ≤ `DM_SIGNAL_MAX` and never
parses it).

### 20.3 Device pinning

Calls are device-to-device. `dm:voice:join` announces the joiner's E2E
`deviceId` (validated against `E2E_DEVICE_ID_RE` server-side, stripped if
malformed — it is routing metadata; the binding is cryptographic on the
client). Every `dm:voice:joined` (broadcast, replay, reconnect rebind)
carries it. On the joined event the client pins `{userId, deviceId}` and
`beginCallSignaling` mints a fresh epoch. Before sealing anything, the sender
vets the claimed device against the peer's verified device list
(`fetchDeviceList`, signature-checked + TOFU-pinned) — a server-invented
device id dies as `binding-mismatch` before any session is built. The ring
(`dm:voice:offer`) deliberately does NOT carry a device id: pinning happens
via joined events, which both sides receive before any signal can relay.

If the peer rejoins from a different device the old RTCPeerConnection is torn
down, the new device is pinned (same TOFU/cross-signing checks), and a fresh
epoch re-glares.

### 20.4 Ordering (the critical mechanism)

Async crypto must not reorder signaling. voiceStore serializes both
directions through per-call promise chains: sends append encrypt→emit in
generation order; receives append decrypt→dispatch in socket-arrival order
(the seq check requires it). Signals that arrive before the joined event pins
the device (an offer CAN beat it across the relay) are buffered — capped, and
flushed in arrival order once the pin lands — because dropping them would
deadlock the polite side of glare.

**Olm session-establishment glare** (found in review, live): a call's offer
glare makes BOTH sides create outbound pairwise sessions simultaneously, and
the crossed prekey messages then replaced each side's active session — after
the double swap every follow-up signal failed MAC in both directions, while
the call still LOOKED connected (panel state is socket-driven). Messages
never hit this (no glare), which is why it sat latent until calls. Fix: the
displaced session is DEMOTED to a per-device fallback slot (vault-persisted),
decrypt tries active-then-fallback, and each side simply keeps sending on its
own session — two half-duplex sessions are perfectly valid Olm. The dm-calls
Playwright spec now fails on ANY signal-decrypt failure so this class of
breakage can't hide behind a connected-looking panel again.

### 20.5 Hard cutover

A payload that is not an olm1 envelope string is a `legacy-signal` security
error — the call ABORTS with "peer must update", never downgrades (same
precedent as always-on DMs). Identity changes mid-call flag the existing
warning UX and abort; `peer-not-e2e` (no published devices) aborts.
Transient encrypt failures get exactly one retry, then abort. There is no
plaintext fallback path, and none may ever be added.

The cutover is symmetric: a client whose OWN E2E device is unavailable never
joins a call either. `joinDMCall` waits briefly for E2E initialization (a
call dialed right after app launch can race the WASM/vault/registration
init) and refuses locally with "encryption is still setting up" if no device
id can be resolved — ringing the peer into a guaranteed abort would
misreport an updated client as out of date. Mid-call reconnects that
transiently omit the device id are absorbed server-side: the socket rebind
preserves the stored deviceId rather than erasing it.

### 20.6 UX

No new verification surface: calls ride the same pinned identities as DMs,
and the safety number already covers them. `DMVoicePanel` shows a lock
(`data-testid="dm-call-e2e-lock"`) once the peer device is pinned. Abort
reasons map to four toasts (`e2e.callAbort*`, all 11 locales).

### 20.7 Known gaps

- Group calls would need per-participant pins and per-pair sessions; DM calls
  are 1:1 by construction, so the pin is a single device.
- Plaintext server voice channels are NOT covered — media terminates at
  mediasoup. SECURE voice channels close this with encoded-frame E2E (§21).
- A malicious server can still deny service (drop signals, refuse the relay);
  E2E authenticates, it cannot force delivery.

## 21. Secure voice channels (E2E audio through the SFU)

Secure channels gain a `voice` type whose audio is **end-to-end encrypted at
the encoded-frame level**: every Opus frame is AES-256-GCM-encrypted
client-side (WebRTC encoded transforms) before packetization, so mediasoup
forwards payloads it cannot decrypt. Membership, opacity, and lifecycle are
§19's rules verbatim — ChannelMember-derived access piercing owner/ADMIN,
non-member probes indistinguishable from nonexistent channels, creator-managed
membership. v1 is **audio-only**: screen producers and the share slot are
rejected server-side and hidden client-side.

### 21.1 Threat model

- **In scope:** the SFU (or anything holding its keys) reading, injecting, or
  splicing voice audio; replay of captured frames; a server-invented device id
  routing media keys to an attacker.
- **Out of scope (unchanged):** presence/timing metadata (who is in the
  channel, when, speaking booleans — the speaking indicator is a
  client-reported bit), and the `ssrc-audio-level` RTP header extension,
  which rides OUTSIDE the encrypted payload and lets the SFU see per-packet
  volume hints (mediasoup-client offers no knob to drop it; fix needs router
  capability changes — a documented §11.8-class gap).

### 21.2 Frame format (`voxv1`)

`[1B header: version nibble | keyId mod 16][4B BE seq][AES-256-GCM ct][16B tag]`
— IV = `seq(4) || keyId(1) || 0×7` (unique per generation; fresh key ⇒ seq 0);
AAD = `"voxv1|chv:{channelId}|{senderUserId}"` ‖ header, binding channel,
sender, generation, and sequence into the tag. Per-(sender, keyId) SRTP-style
128-frame replay window. DTX-empty frames encrypt like any other; nothing
passes through unencrypted in either direction, ever. Sender counters force a
fresh rotation long before the u32 ceiling (IV-reuse firewall).

In full, because native clients implement the same construction (§3): `seq` is
big-endian, the IV's `keyId` byte is the generation mod 256, the AAD string is
UTF-8, and AES-256-GCM runs with a 96-bit IV and a 128-bit tag. This is the one
cryptographic construction outside the engine (§3): it runs in JavaScript over
WebCrypto, from `services/e2e/voiceFrameCipher.ts`. The cipher runs in the
frame worker; its ratchet also runs on the main thread, where
`secureVoiceKeys.ts` ratchets its own key on an arrival. It holds these
invariants:

- **No IV twice under one key.** Every generation is a distinct key (a ratchet
  output, or 32 fresh random bytes), and within one the sender's counter starts
  at 0 and only rises: each frame claims its `seq` before the cipher awaits
  anything, so concurrent frames never share one. The cipher refuses to encrypt
  from `seq` 2^32 − 2^16 (`VOICE_FRAME_SEQ_ROTATE_AT`) on, so the 4-byte field
  never wraps, and the frame worker asks for a fresh rotation once fewer than
  1,000,000 frames remain (about five and a half hours of 20 ms frames). The
  counter starts at 0 when the sender installs new key bytes; the key in use,
  installed again, keeps its count. The cipher recognises only the key in use,
  so it relies on the key layer installing every key once and never one that
  has been replaced: it installs only a fresh random key or the ratchet of its
  current one (`secureVoiceKeys.ts`), and a session restart mints a new key
  (§21.5).
- **Replay window.** Per (sender, keyId), a frame whose `seq` is 128 or more
  below the highest that decrypted is refused, a `seq` already seen is
  refused, and any other is accepted once, in any order. The window moves only
  after the tag verifies, so a forged header cannot push it forward. A
  generation that leaves the key ring (the newest three are kept) takes its
  frames with it, and delivering its key again does not bring it back.
- **One-way ratchet.** `next = HKDF-SHA256(IKM = key, salt = "voxium-voice-ratchet",
  info = "voxv1-sender-key", 32 bytes)`, both strings UTF-8: a key received on
  arrival opens no earlier generation (§21.4).
- **Keys stay in memory.** Raw media keys live in JavaScript for the call
  session only and are never persisted (§3, §21.5).

### 21.3 Sender keys and distribution

Each participant has its own AES-256 sender key, generation-counted by
`keyId`. Keys travel sealed in pairwise-Olm envelopes (`chv:{channelId}`
scope — cryptographically distinct from `ch:` message key-shares; the strict
parsers refuse cross-scope material) over the opaque `voice:e2e:key` socket
relay: the server checks co-presence and envelope shape, never the contents,
and no key material is ever stored server-side. Keys go only to voice
PARTICIPANTS' one announced device (`voice:join` carries the E2E `deviceId`,
the §20 precedent) after vetting against BOTH the authoritative member
endpoint (`GET /e2e/channels/:id/devices` — socket events are hints, §19.3)
and the signature-checked verified device list.

That endpoint's answer verifies every member's identity. A sender starting a
session reads it so that a member whose identity changed since it was
accepted is named and flagged rather than failing the start: the session
starts, that member stays on its member list and is keyed only once a vet of
theirs passes, which their unaccepted change refuses. The same holds when a
vet reads the list again for a participant it did not name yet: a change of
the participant's own excludes them, another member's is flagged and the vet
goes on, unless that member is a participant the session has keyed: then the
vet keys nobody, and the membership check it starts (§21.4) excludes that
participant and rotates before it retries the vet.

Both sides' session epochs bind a sealed key to the exact pair of sessions that
are talking. Each participant announces its epoch alongside its `deviceId` at
`voice:join`; a sealed key carries the sender's own epoch AND `recipientEpoch`,
the epoch the recipient announced. Receivers accept a key only when it names
their current epoch *and* the epoch the sender is currently announcing.

Both halves are needed, because a withheld envelope can be replayed after
EITHER side restarts, and a restart legitimately resets replay state:
`recipientEpoch` covers our own restarts, the sender-epoch check covers theirs.
The sender-epoch history is kept per userId for the whole session — NOT inside
the peer record, which is destroyed and rebuilt on each of their reconnects —
so a retired epoch can never be re-accepted. A server that lies about an
announced epoch only breaks the keys of the party it lied about, which both
watchdogs report; it cannot make a dead generation installable.

A secure voice join that announces no usable device+epoch is REFUSED
server-side: there is no plaintext mode to fall back to, so admitting a
participant no one can key would only occupy a slot with someone deaf and
unheard.

### 21.4 Rotation

- **Arrival:** every sender hash-ratchets its key forward (HKDF-SHA256,
  keyId+1) and seals the POST-ratchet key to the joiner — no past audio.
  This holds on every path that first keys a joiner (the arrival, a vet
  retried after a transient failure, a key request): the joiner is only ever
  sealed a generation installed after their arrival, and arrivals announced
  at the same generation share one step. Only occupants listed before the
  sender's encrypt transform is attached (so before its first frame) are not
  arrivals; a participant re-announced in a new session (a new epoch) is a
  departure of the old one (below) and an arrival.
  Existing receivers perform **tag-verified trial-ratchet** on keyId+1
  frames: GCM success proves an arrival ratchet (installed gaplessly, no
  wire flag an attacker could flip); failure means a fresh rotation whose
  sealed key is still in flight. A receiver derives only from the newest
  generation it holds, and only one generation ahead of it, so it never derives
  backward. A receiver that saw no frame of a generation (two arrivals while a
  sender stayed silent) cannot follow the second ratchet; it is healed by the
  key_request watchdog below.
- **Departure / kick / device revocation / identity change:** fresh random
  keys sealed to everyone remaining — no future audio for the leaver.
  Server-side, secure-member removal force-evicts live voice cluster-wide.
  A departure (`voice:user_left`) names the epoch of the session that left
  when it announced one; a sender holding another epoch for that participant
  (a new session of theirs announced before the departure of the previous one
  arrived) ignores it, and a departure without one applies as before.
  Every exclusion of a participant who holds the key in use is a rotation
  trigger, including ones discovered mid-call (an inbound key that fails its
  identity pin, a `legacy-key` payload, an identity change found by the
  periodic check or when a key is sealed to them again): the excluded device
  holds the current key and the server keeps forwarding audio to it, since
  none of these is a membership change. An exclusion takes no rotation of its
  own only when the excluded device does not hold the key in use: a
  participant who was never keyed (excluded at their vet or at their first
  seal), or one excluded while a fresh rotation is sealing, which replaces
  the key they held.
  Revocation has no event of its own, so participants re-ask the authoritative
  endpoint periodically and drop any peer whose PINNED device has left their
  published list — the stolen-device response. The same check excludes a
  participant whose identity changed since it was accepted, and it runs for
  every participant on every pass: one member's unaccepted change is reported
  for that member and does not stop the check for the others. A pass first
  excludes everyone it holds who must go (an identity change, a participant
  no longer a member, a pinned device no longer published), takes one fresh
  rotation for them when one of them had been keyed, and only then keys a
  participant whose vet it retries; one whose retried vet it refuses is
  excluded without ever having been keyed. So nothing it seals derives from
  a key an excluded device holds.
- **Excluded for the session:** a participant excluded during a session is
  not keyed again in it. The sender records the epoch each participant was
  excluded under and refuses a later announcement under that epoch, or under
  none; an announcement with a new epoch (a new session of theirs) is vetted
  like any arrival. A participant who only left is not recorded.
- Receivers hold a 3-generation key ring per sender (rotation races), and
  sealed key messages carry §20-style epoch/seq replay state (superseded
  epochs never return). Re-installing a generation already held preserves its
  replay window — a re-seal must never re-open frames the SFU already sent.
- A lost key heals via one `voice:e2e:key_request` + a decrypt watchdog: the
  frame worker reports a sustained run of undecryptable frames per sender, the
  main thread asks that sender once (rate-limited) for a re-seal, and a sender
  still unheard after the grace period is surfaced in the UI as a member that
  cannot be keyed. Without the requester side, a single lost envelope leaves a
  receiver permanently, silently deaf to that participant.

### 21.5 Hard requirements

No plaintext fallback exists at any layer: no encoded-transform support ⇒
the channel is unjoinable (WebKitGTK/Linux is hard-blocked in v1); a
transform/worker failure mid-call closes the producer and leaves; a
non-envelope key payload excludes its sender (`legacy-key`); reconnects and
transport restarts re-begin the session with a fresh key and epoch, while
another member's identity change is unaccepted too (§21.3) — a sender key
never survives a session restart and seq is never persisted. A session that
has ended rotates nothing: no key is minted for it, and a fresh key it was
still sealing when it ended is never installed.
Server moderation inside secure voice is impossible BY DESIGN: members get
CONNECT+SPEAK only (no mute/deafen/move bits exist for anyone), force-move
in or out is rejected opacity-preservingly, and voice diagnostics are blind
to secure channels.

### 21.6 Known gaps

- `ssrc-audio-level` header-extension leak (see 21.1).
- Screen share (video payload descriptors must stay SFU-readable — needs
  partial-frame encryption, deferred).
- WebKitGTK/Linux support; post-quantum; cross-session key continuity.
- An un-updated client in a secure voice channel is EXCLUDED (never keyed,
  hears nothing) rather than blocking the room.
