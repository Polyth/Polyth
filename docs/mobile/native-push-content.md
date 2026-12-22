# Native push content (sealed end to end)

A phone notification shows the same title and body as the notification-centre
record, while Polyth's push service, APNs and FCM see only the generic text
("Polyth / A task completed"). The host seals the text for one device key; only
that device can open it. This document is the contract the host, the push
service and both native apps implement; change it here first.

The device's content key is registered with its server alongside its token
over Polyth Link ([notifications](platform-behavior.md#notifications)); a
server with its own APNs key seals the same way. A Live Activity push cannot be sealed
(iOS hands its `content-state` to the widget unopened), so it carries no text
at all, only a state, counts and times; the widget draws the words from the
App's own copy. See [Live Activity](platform-behavior.md#live-activity-dynamic-island).

## Device content key

- One key per registration, generated natively in `enable`: a P-256 ECDH
  key pair and a 16-byte random auth secret (the Web Push key shape).
- Public half, sent to the host: `p256dh` = the uncompressed point
  `0x04 ‖ X ‖ Y` (65 bytes) and `auth` (16 bytes), both base64url without
  padding (87 and 22 characters).
- The private key and auth never leave native secure storage and never cross
  into JavaScript:
  - Android: inside the subscription's mapping in `SecureStore` (already
    AndroidKeyStore-wrapped), private key as PKCS#8.
  - iOS: a Keychain generic password, service
    `com.polyth.mobile.native-push.content`, account = subscription id, access
    group `$(AppIdentifierPrefix)com.polyth.mobile.push-content` (shared with the
    Notification Service Extension), accessibility
    `kSecAttrAccessibleAfterFirstUnlockThisDeviceOnly`. The app keeps
    `$(AppIdentifierPrefix)com.polyth.mobile` first in `keychain-access-groups`
    so every existing item keeps its default group.
- Lifetime: created by `enable`, replaced by a re-enable, deleted with its
  mapping (disable, forgotten connection, fresh-install wipe). It belongs to
  its subscription id: `getStatus` returns the public half with the
  registration (iOS reads it back from the Keychain, Android from the
  mapping), so the foreground re-send carries it, and the host keeps a stored
  key when the same subscription id is re-sent without one (an older app's
  status omitted it, and each foreground re-send used to wipe the key, so
  every phone showed the generic text).

## Bridge and claim

- `PolythPush.enable()` resolves `{ subscriptionId, claimToken, claimExpiresAt,
  contentKey?: { p256dh, auth } }`. A build without sealed content omits
  `contentKey`.
- The app redeems the claim with `POST /api/native-push { claimToken,
  contentKey? }`. The host validates `contentKey` (p256dh decodes to 65 bytes,
  starts with `0x04` and is a point on P-256; auth decodes to 16 bytes) and
  answers `invalid-input` otherwise. It stores the key with the subscription in
  `native-push.json` (mode 0600). No key for a new subscription id means the
  generic text, as before; no key for the stored subscription id keeps the
  stored one.

## Sealing (host)

- Plaintext: UTF-8 JSON `{"v":1,"title":T,"body":B}` with the centre record's
  title and body (already redacted and capped).
- `sealed` = base64url of RFC 8291 `aes128gcm`: header `salt (16) ‖ rs (4, =
  4096) ‖ idlen (1, = 65) ‖ keyid (65, ephemeral public key)`, then one record:
  AES-128-GCM of `plaintext ‖ 0x02` followed by its 16-byte tag
  (`encryptWebPush` in `packages/server/src/push.ts`).
- At most 3072 base64url characters; a longer body is shortened before
  sealing, never dropped.
- A notification with unexpired, unanswered buttons and/or a body tap seals
  `{"v":1,"title":T,"body":B,"actions":[{"id","title","mode"}],"noticeTap":id}`
  ([buttons](#notification-buttons-ios)); there is no `actions` key for a tap
  alone. If the text still does not fit after the body is shortened, the
  actions are dropped, not the text; `noticeTap` is cut last.

## Push service

- `POST /v1/send` takes the alert with an optional `sealed` (base64url,
  ≤ 3072). The service never inspects it.
- APNs, only with `sealed`: `aps["mutable-content"] = 1` and a top-level
  `sealed`; the alert stays generic.
- FCM, only with `sealed` (or `sound`, [below](#notification-sounds)): a
  data-only message (no `notification`, no `android.notification`) with `android.priority = "high"`, `ttl` and
  `data.sealed`; the app posts the notification itself.
- Lifetime (APNs `apns-expiration`, FCM `ttl`, `pushTtlSeconds` in
  `packages/push-relay/src/providers.ts`): 12 hours for what a person must act
  on (`question`, `permission`, `failed`, `mention`, `message`), 1 hour for
  `completed`, 5 minutes for `subagent`. The server retries an alert no longer
  than this. Both people kinds alert on the
  Android attention channel; their generic text is "Someone mentioned you" /
  "New message" until the device opens `sealed`. The push service, the Android plugin
  (`pushKind`) and the iOS delegate (`payloadKind`) each refuse a kind they do
  not list, so a new host notification kind must join all three.
- A provider payload over 4096 bytes is delivered without `sealed`.

## Notification buttons (iOS)

- Buttons exist only inside the seal: the push service and APNs never see their
  text, and a subscription without a content key gets none. The host adds them
  only while the record has 1..2 valid actions (`id` `^[a-z0-9][a-z0-9-]{0,31}$`,
  title 1..24 characters, `mode` `open` or `background`), is not past
  `actionsExpireAt` and has no `acted`.
- Dynamic categories: the Notification Service Extension validates the list
  again, registers a category `polyth.notice.<hash of the list>` (identical
  sets share one; at most 48 `polyth.notice.*` categories are kept, other apps'
  and non-Polyth categories are never touched) and sets `categoryIdentifier`
  only after `getNotificationCategories` reads the registration back. Any
  failure, or `serviceExtensionTimeWillExpire`, shows the text with no buttons;
  a plain tap still works. `userInfo.polythActions` carries `[{id, mode}]`.
- `open` buttons are `.foreground`: the press stores a pending open with the
  `actionId` (older stored entries decode without it). The page that claims it
  (`claimPendingOpen`, or `nativePushAction` in the hub's landing URL) performs
  the action.
- `background` buttons are `.authenticationRequired`: the app posts
  `/api/notifications/<id>/actions/<actionId>` through Polyth Link as the paired
  device, inside a background task. Only the connection the phone opened last
  can be used. On any failure the notification is posted again once as a local
  one (`polythRetry: 1`, same text, category and `userInfo`); a failed retry
  returns without a category.
- The host's action route needs full access for a remote device, so a phone
  without full access cannot press background buttons.
- Android reads the same sealed `actions` with the same validation
  (`PolythSealedPush.parseActions`) and adds each as a
  `NotificationCompat.Action` with an immutable `PendingIntent` that launches
  `MainActivity` with the notification id and `actionId`. Every button opens
  the app, `background` ones included: the Link request exists only in the
  native core behind the Capacitor plugin instance, and there is no
  process-independent client for a receiver to use. The pending open stores the
  optional `actionId` (an older stored open has none), `claimPendingOpen` /
  `consumePendingOpen` return it, and the page performs the action as on iOS
  (`nativePushAction`). Auto-cancel covers only a tap on the notification
  itself, so `recordTap` cancels a pressed button's notification (by its tag and
  id, before the seen check, so a leftover one pressed again is cleared too).
  The unlock requirement for background actions does not apply. CI's Android
  debug APK job is the only compile check for the Java.

## Notification sounds

A person may approve a spoken phrase per notification kind (a voice cue). The
server keeps the phrase and its WAV per Space and person
(`packages/server/src/notificationSounds.ts`; 16-bit PCM, mono or stereo,
8-48 kHz, at most 29.5 s and 2 MiB) and serves them only to that person
(`/api/notification-sounds`). A cue may start with an intro (a built-in sound
or one of the person's uploads) and then needs no phrase; the client mixes both
into the one WAV. Each person may also keep up to 24 uploaded sounds per Space,
stored and served the same way. A push still carries only the opaque name of the
final mixed clip, never the intro, an upload's label or any audio.

The person makes them in Settings → Notifications → Voice on phone
(`apps/web/src/components/settings/VoiceCuesSection.tsx`). For each of
completed, failed, question and permission they choose a sound (none, a
built-in one, or one of their uploads, which the same section adds, plays and
deletes) and write a phrase, or leave it empty. The built-in sounds are synthesized in the
browser from sine partials, plus the app's own completion ding, so no recorded
asset ships. **Listen** asks the server voice from Settings → Voice for the
phrase (`api.ttsSpeak`, so a phrase needs a configured speech provider; the
package's built-in local voices are not offered here yet). The browser decodes
every part to mono 24 kHz, trims silent ends, brings both to one peak level,
puts the sound first with a 0.15 s pause, cuts the result at 29 s and encodes
16-bit WAV (`apps/web/src/notificationCueAudio.ts`). An uploaded file goes
through the same decoding, so any format the browser plays becomes the cue
format before it is stored. **Approve** uploads exactly the clip that was heard. Drafts never leave the browser; besides uploaded sounds, only
approved clips exist on the server. The phone installs them as described in
[platform behavior](platform-behavior.md#voice-cues-on-the-phone).

- **What leaves the server with a push** is only the opaque file name,
  `polyth-cue-<first 20 hex of the WAV's SHA-256>.wav`
  (`NOTIFICATION_SOUND_NAME`). The push service, APNs and FCM never get the
  phrase or the audio. The same clip keeps the same name, so they can tell that
  two alerts name the same one. The phone downloads the bytes from its own
  server.
- `POST /v1/send` takes the alert with an optional `sound`. The push service
  accepts only that name shape (`PUSH_SOUND_NAME`).
- APNs: `aps.sound` is the name, otherwise `"default"`.
- FCM, with `sound`: the data-only high-priority message used for `sealed`,
  with `data.sound` (and `data.sealed` when there is one), so the app chooses
  the notification channel and posts the notification itself. A payload over
  4096 bytes drops `sealed` and keeps `sound`.
- A push service older than this field or than the `reminder` kind refuses the
  alert with HTTP 400, before any provider call. The host sends it once more
  without `sound` and with `reminder` as `message`; when that is accepted, it
  does the same to every alert for 6 hours and logs the reason once. Phones get
  the default sound meanwhile. A server with its own APNs key needs no push
  service update.
- A phone that does not hold the named file plays its default sound.

A **one-shot** is a clip prepared for one scheduled spoken reminder
(`server.voice-notices`, `packages/server/src/voiceNotices.ts`): kept for one
person and Space until it expires (at most 8 days ahead, at most 50 waiting),
listed soonest first in `oneShots` of `GET /api/notification-sounds`, served by
the same audio route, and deleted after expiry on that person's next sound read
or write. Preparing one, and every cue or upload write, sends
`notification-sounds/changed` over `/ws` to that person's open apps in that
Space so they install it. The notice itself has kind `reminder` (generic push
text "Reminder"), carries the clip's name as its own `sound`, which overrides a
cue, names a chat or project only when the person can open it in that Space,
and replaces an earlier reminder with the same key in the inbox.

**Buttons on a notice.** `deliver` may carry one or two `actions` (`{id, title,
mode}`; id `/^[a-z0-9][a-z0-9-]{0,31}$/`, title 1–24 characters, mode
`background` or `open`) and an `expiresAt` (default 24 h, clamped to 60 s–7 d
ahead). They are kept only when valid and when a package registered
`onAction(namespace, handler)` for the key's prefix before its first `:`;
otherwise the notice goes out without buttons. `deliver` may also carry a
`tap` action id (valid id, always mode `open`, never drawn as a button): a tap
on the notice itself performs it, while it is unexpired; an expired, answered or
refused tap falls back to its chat, else its project. The row stores `actions`,
`noticeTap`, `actionsExpireAt` and, once decided, `acted`. Every inbox-backed
Web Push payload names its row (`notificationId`) and, while unexpired, carries
`actions` and `noticeTap`; the service worker shows the buttons as
`polyth:notice:<id>` and a body tap performs `noticeTap` through the same
action path. A tap never stamps `acted`, keeps the buttons and marks the row
read. A press is
`POST /api/notifications/:id/actions/:actionId` (the recipient's own row in the
caller's Space, else 404; a paired device or token without full access gets
403 because handlers change package data): expired, answered (the earlier
press's outcome), unavailable (no handler) or the handler's `done` / `answered` /
`stale` with an optional message and an `open` target the host validates
(project openable, chat readable) and tags with the package id. Concurrent
presses share one dispatch; a handler error or 10 s timeout is 500
`action-failed` and leaves the row retryable. A decided row is read and is
broadcast again to the recipient's clients. A `background` button posts from
the service worker; an `open` button hands the press to a Polyth window
(`polyth:notice-action`) or starts Polyth at `/?notice=<id>&noticeAction=<id>`;
a project-only notice opens its project (`polyth:open-target`, `/?project=<id>`).
Native push buttons are not part of this contract.

## Opening (device)

RFC 8291 §3.4, receiver side, with `ua` = this device and `as` = the host's
ephemeral key:

1. `salt = b[0..16]`, `rs = u32be(b[16..20])` (≥ 18), `idlen = b[20]` (= 65),
   `as_public = b[21..86]` (starts with `0x04`), `record = b[86..]`
   (17 ≤ length ≤ rs).
2. `ecdh_secret = ECDH(ua_private, as_public)` (32 bytes).
3. `PRK_key = HMAC-SHA256(key = auth, data = ecdh_secret)`.
4. `key_info = "WebPush: info" ‖ 0x00 ‖ ua_public ‖ as_public`.
5. `IKM = HMAC-SHA256(key = PRK_key, data = key_info ‖ 0x01)`.
6. `PRK = HMAC-SHA256(key = salt, data = IKM)`.
7. `CEK = HMAC-SHA256(key = PRK, data = "Content-Encoding: aes128gcm" ‖ 0x00 ‖ 0x01)[0..16]`.
8. `NONCE = HMAC-SHA256(key = PRK, data = "Content-Encoding: nonce" ‖ 0x00 ‖ 0x01)[0..12]`.
9. `padded = AES-128-GCM-open(CEK, NONCE, record[..-16], tag = record[-16..])`,
   no additional data.
10. Drop trailing `0x00` bytes; the last remaining byte must be `0x02`; drop it.
11. Parse the JSON: `v` must be 1, `title` and `body` strings. Remove control
    characters, cap the title at 120 and the body at 400 characters.

Any failure shows the generic text; a sealed notification is never dropped.

Known-answer vector (RFC 8291 Appendix A), verified against step 1–10:

| Value | base64url |
| --- | --- |
| UA private key | `q1dXpw3UpT5VOmu_cf_v6ih07Aems3njxI-JWgLcM94` |
| UA public key | `BCVxsr7N_eNgVRqvHtD0zTZsEc6-VV-JvLexhqUzORcxaOzi6-AYWXvTBHm4bjyPjs7Vd8pZGH6SRpkNtoIAiw4` |
| Auth secret | `BTBZMqHH6r4Tts7J_aSIgg` |
| AS private key | `yfWPiYE-n46HLnH0KqZOF1fJJU3MYrct3AELtAQ-oRw` |
| Salt | `DGv6ra1nlYgDCS1FRnbzlw` |
| Message | `DGv6ra1nlYgDCS1FRnbzlwAAEABBBP4z9KsN6nGRTbVYI_c7VJSPQTBtkgcy27mlmlMoZIIgDll6e3vCYLocInmYWAmS6TlzAC8wEqKK6PBru3jl7A_yl95bQpu6cVPTpK4Mqgkf1CXztLVBSt2Ks3oZwbuwXPXLWyouBWLVWGNWQexSgSxsj_Qulcy4a-fN` |
| Plaintext | `When I grow up, I want to be a watermelon` |

## Compatibility

| Host | Push service | App | Result |
| --- | --- | --- | --- |
| new | new | new | sealed text on the phone |
| new | any | old | no content key, no `sealed`: generic text |
| old | any | new | host ignores `contentKey`: generic text |

## Verification status

**Tested in Node:** host and push-service sealing, the registration, the RFC vector, and the
Xcode project patch (`apps/mobile/test/iosNotificationService.test.ts`: idempotent,
no dangling object ids, App depends on and embeds the extension, switch `0`
leaves the file byte-identical).

**Implemented, source-only (never compiled: the development host has no JDK,
Android SDK, Swift or Xcode):**

- Android: `PolythSealedPush` (steps 1-11; JVM unit test with the RFC vector in
  `PolythSealedPushTest`), the content key in the subscription mapping, and the
  sealed path in `receiveMessage` (generic text on any failure).
- iOS: the content key in the shared Keychain group (value = 32-byte raw private
  key ‖ 16-byte auth, account = subscription id), the `keychain-access-groups`
  entitlements, and the `NotificationService` extension. The Xcode target is
  added at build time by `scripts/configure-ios-notification-service.mjs`
  (run from `native:ios`), so unsigned simulator builds include it. For signed
  builds `scripts/ci/remote-build.mjs` fetches the extension's signing files and,
  if that fails — or if the archive with the extension fails — logs a
  `WITHOUT the Notification Service Extension` warning and ships the app
  without it (`POLYTH_IOS_NOTIFICATION_SERVICE=0`), so TestFlight never breaks
  over the extension. The IPA check logs whether
  `NotificationService.appex` is embedded.

**A person must confirm once:**

1. The first signed build creates the `com.polyth.mobile.NotificationService`
   App ID and App Store profile (`fetch-signing-files --create`); check the
   build log has no "WITHOUT the Notification Service Extension" warning and that the IPA's
   `Payload/App.app/PlugIns/NotificationService.appex` exists and is signed.
2. The Firebase/Apple side needs nothing extra for the extension; the push
   service's FCM project must accept data-only high-priority messages.
3. On a physical iPhone and Android phone: enable push, trigger a notification
   and confirm the real title/body appears (and that a build or key mismatch
   shows the generic text rather than nothing). The iOS Keychain access group
   sharing and the Android background data-message delivery are unverified until
   then.
