# Webhook Secret Encryption & Key Rotation Runbook

Outbound webhook signing secrets (`whsec_...`) are encrypted at rest in `webhook_subscription_secrets.secret_encrypted` using AES-256-GCM with a 12-byte random IV (`enc:v1:<iv>:<tag>:<ciphertext>`) and an explicit 16-byte authentication tag.

## Key Isolation Requirements

- **Production (`NODE_ENV=production`)**: `WEBHOOK_ENCRYPTION_KEY` **must** be set to a dedicated high-entropy secret (for example, 32+ random bytes generated with `openssl rand -base64 32`). Production decryption/encryption refuses to fall back to `BETTER_AUTH_SECRET` so auth session secret rotation never breaks stored webhook secrets.
- **Development / Test**: If `WEBHOOK_ENCRYPTION_KEY` is unset outside production, `crypto.ts` falls back to `BETTER_AUTH_SECRET`.

## Rotating `WEBHOOK_ENCRYPTION_KEY` Safely

Because `webhook_subscription_secrets` stores secrets encrypted under the active `WEBHOOK_ENCRYPTION_KEY`, replacing `WEBHOOK_ENCRYPTION_KEY` directly without re-encrypting rows will cause decryption failures during webhook delivery. Follow this zero-downtime procedure:

1. **Generate a new key**:
   ```bash
   openssl rand -base64 32
   ```
2. **Audit or re-encrypt active rows offline/during maintenance**:
   - Read active rows (`WHERE is_active = true AND revoked_at IS NULL`) from `webhook_subscription_secrets`.
   - Decrypt `secret_encrypted` using `decryptWebhookSecret(row.secretEncrypted, oldKey)` and re-encrypt using `encryptWebhookSecret(plaintext, newKey)`.
   - Update `webhook_subscription_secrets.secret_encrypted` atomically inside a database transaction alongside deploying the new `WEBHOOK_ENCRYPTION_KEY`.
3. **Fallback / subscriber self-service**:
   - If an old key was compromised or lost, subscribers can rotate their signing secret from **Settings -> Outbound Webhooks -> Rotate Secret**, which atomically revokes the old secret, cancels queued deliveries signed with it, and issues a newly encrypted `whsec_...` secret.
4. **Verify**:
   - Run a test webhook delivery or verify `decryptWebhookSecret` succeeds on active secrets after deployment.
