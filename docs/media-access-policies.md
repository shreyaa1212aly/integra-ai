# Signed Recording & Transcript Access Policies

Integra.AI protects meeting recordings and transcripts with per-meeting signed access policies, HMAC-SHA256 expiring tokens, response redaction, audit logs, and a server-side proxy route so raw provider URLs are never exposed to clients.

- **Pure helpers & validation:** `src/modules/meetings/server/media-access.ts`
- **Service layer:** `src/modules/meetings/server/media-access-service.ts`
- **Proxy route:** `src/app/api/meetings/[meetingId]/media/[asset]/route.ts`
- **Database tables:** `meeting_access_policies`, `meeting_media_access_logs`
- **UI component:** `MediaAccessPanel` (`src/modules/meetings/ui/components/media-access-panel.tsx`)
- **Tests:** `src/modules/meetings/server/__tests__/media-access.test.ts`

## Policy Fields

Effective policy values are resolved via `resolveEffectiveMediaPolicy()` (with `DEFAULT_MEDIA_POLICY`) and updated via `computeUpdatedMediaPolicy()` (validated by `updateMediaPolicyInputSchema`):

| Field | Default | Range / Notes |
| --- | --- | --- |
| `allowRecording` | `true` | Enables or disables recording access |
| `allowTranscript` | `true` | Enables or disables transcript access |
| `ttlSeconds` | `300` | Clamped to `60`–`3600` seconds (`MIN_MEDIA_URL_TTL_SECONDS` – `MAX_MEDIA_URL_TTL_SECONDS`) |
| `policyVersion` | `1` | Incremented on every policy update, immediately invalidating previously minted tokens |
| `revokedAt` | `null` | When non-null, denies all media access until explicitly unrevoked (`revoked: false`) |

Allowed workspace roles default to `owner`, `admin`, and `member` (`DEFAULT_ALLOWED_WORKSPACE_ROLES`); `viewer` is excluded by default.

## HMAC Token Signing & Secret Rotation

Tokens are minted by `signMediaAccessToken()` and verified in constant time (`timingSafeEqual`) by `verifyMediaAccessToken()`:

- **Format:** `<base64url(payload)>.<base64url(hmac_sha256)>`
- **Payload claims:** `jti` (random 12-byte token ID), `mid` (`meetingId`), `uid` (`userId`), `asset` (`recording` \| `transcript`), `pv` (`policyVersion`), `iat`, and `exp`.
- **Signing secret:** `MEDIA_ACCESS_SIGNING_SECRET` is preferred; if unset, `media-access-service.ts` falls back to `BETTER_AUTH_SECRET` (throwing if neither is configured).
- **Rotation:** Rotating `MEDIA_ACCESS_SIGNING_SECRET` invalidates all previously issued tokens cleanly; clients request a fresh signed proxy path on next access. Updating a meeting's policy also bumps `policyVersion` without rotating the global secret.

## Redacted tRPC Fields (`hasRecording` / `hasTranscript`)

`redactMeetingMediaFields()` strips raw provider `recordingUrl` and `transcriptUrl` values from tRPC responses and replaces them with boolean flags:

- `hasRecording`: `Boolean(meeting.recordingUrl?.trim())`
- `hasTranscript`: `Boolean(meeting.transcriptUrl?.trim())`

Error logs also pass through `redactSignedUrlsInText()` so signed query tokens are never printed.

## Proxy Route & Response Headers

`GET /api/meetings/[meetingId]/media/[asset]?token=<token>&download=1` validates:

1. Valid `meetingId` and supported `asset` (`recording` \| `transcript`).
2. Authenticated session and `authorizeMediaDownload()` (checks token signature, expiration, user match, `policyVersion`, and revocation).
3. Upstream fetch with `cache: "no-store"` and `redirect: "error"` (forwards `Range` header for video seeking; retries once via `refreshStreamProviderUrl()` on `401`, `403`, `404`, or `410`).

Every response sets strict no-cache headers:

```text
Cache-Control: private, no-store, no-cache, must-revalidate
Pragma: no-cache
X-Content-Type-Options: nosniff
```

Unexpected upstream MIME types are forced to `Content-Disposition: attachment` with a sanitized filename (`meeting-<id>-recording.mp4` or `meeting-<id>-transcript.jsonl`).

## Troubleshooting Expired or Revoked Links

| Reason / Status | Cause | Fix |
| --- | --- | --- |
| `invalid_token` (`403`) | Missing, malformed, or wrong-secret token | Re-request a fresh link from the meeting page; verify `MEDIA_ACCESS_SIGNING_SECRET` matches across instances |
| `token_expired` (`403`) | Past `exp` (`ttlSeconds` elapsed) | Request a new signed URL; adjust policy TTL (`60`–`3600`s) if links expire too quickly |
| `policy_changed` (`403`) | Policy updated or revoked (`pv` mismatch) | Expected after policy edits; re-fetch after confirming access is allowed and `revokedAt` is `null` |
| `user_mismatch` (`403`) | Link opened under a different signed-in user | Open the link while signed in as the user it was minted for |
| `404` / `502` from proxy | Provider asset missing/expired or unreachable | Check Stream asset availability and provider URL refresh logs |
