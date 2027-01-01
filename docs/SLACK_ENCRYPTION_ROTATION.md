# Slack Credential Encryption & Key Rotation

Integra.AI encrypts stored Slack Incoming Webhook URLs and OAuth bot tokens at rest using AES-256-GCM (`v1:<iv>:<authTag>:<ciphertext>`), and signs Slack OAuth `state` tokens using HMAC-SHA256.

## Environment Variables

- `SLACK_ENCRYPTION_KEY` (**required in production**): Primary secret used to derive the AES-256-GCM credential encryption key (`integra-slack-credentials-v1`). In non-production environments, if unset, it falls back to `BETTER_AUTH_SECRET` with a startup warning.
- `SLACK_ENCRYPTION_KEY_PREVIOUS` *(optional)*: Comma-separated list of retired encryption keys accepted read-only during key rotation.
- `SLACK_OAUTH_STATE_SECRET` (**required in production**): Dedicated HMAC secret used to sign Slack OAuth `state` parameters (`integra-slack-oauth-state-v1`). Keeping this separate from `BETTER_AUTH_SECRET` and `SLACK_ENCRYPTION_KEY` isolates session cookies, credential encryption, and OAuth CSRF state rotation lifecycles.

## Zero-Downtime Key Rotation Procedure

1. Generate a new high-entropy secret (e.g. `openssl rand -hex 32`).
2. Set `SLACK_ENCRYPTION_KEY_PREVIOUS` to the current `SLACK_ENCRYPTION_KEY` value.
3. Set `SLACK_ENCRYPTION_KEY` to the newly generated secret and deploy.
   - New webhook/OAuth connections are encrypted with the new `SLACK_ENCRYPTION_KEY`.
   - Existing connections transparently decrypt using `SLACK_ENCRYPTION_KEY_PREVIOUS`.
4. Re-encrypt or re-connect active destinations (or run a maintenance script using `decryptSlackCredentialsWithKeys` + `encryptSlackCredentials`) so all rows use the new primary key.
5. Remove `SLACK_ENCRYPTION_KEY_PREVIOUS` once no active rows rely on the retired key.

## Rotating `SLACK_OAUTH_STATE_SECRET`

Slack OAuth `state` tokens have a 10-minute TTL and are single-use (`slack_oauth_states`). Rotating `SLACK_OAUTH_STATE_SECRET` only invalidates OAuth flows that were started within the last 10 minutes and have not completed yet; users simply click **Connect with Slack OAuth** again.
