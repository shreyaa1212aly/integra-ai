import assert from "node:assert/strict";
import test from "node:test";

import { getOAuthProviderConfiguration } from "../oauth-providers";

test("configures both OAuth providers when both credential pairs are complete", () => {
  const configuration = getOAuthProviderConfiguration({
    GOOGLE_CLIENT_ID: "google-id",
    GOOGLE_CLIENT_SECRET: "google-secret",
    GITHUB_CLIENT_ID: "github-id",
    GITHUB_CLIENT_SECRET: "github-secret",
  });

  assert.deepEqual(configuration.socialProviders, {
    google: { clientId: "google-id", clientSecret: "google-secret" },
    github: { clientId: "github-id", clientSecret: "github-secret" },
  });
  assert.deepEqual(configuration.availableProviders, ["google", "github"]);
  assert.deepEqual(configuration.warnings, []);
});

test("omits OAuth providers when neither credential pair is configured", () => {
  const configuration = getOAuthProviderConfiguration({});

  assert.deepEqual(configuration.socialProviders, {});
  assert.deepEqual(configuration.availableProviders, []);
  assert.deepEqual(configuration.warnings, []);
});

test("configures Google without registering GitHub when only Google is configured", () => {
  const configuration = getOAuthProviderConfiguration({
    GOOGLE_CLIENT_ID: "google-id",
    GOOGLE_CLIENT_SECRET: "google-secret",
  });

  assert.deepEqual(configuration.socialProviders, {
    google: { clientId: "google-id", clientSecret: "google-secret" },
  });
  assert.deepEqual(configuration.availableProviders, ["google"]);
  assert.deepEqual(configuration.warnings, []);
});

test("configures GitHub without registering Google when only GitHub is configured", () => {
  const configuration = getOAuthProviderConfiguration({
    GITHUB_CLIENT_ID: "github-id",
    GITHUB_CLIENT_SECRET: "github-secret",
  });

  assert.deepEqual(configuration.socialProviders, {
    github: { clientId: "github-id", clientSecret: "github-secret" },
  });
  assert.deepEqual(configuration.availableProviders, ["github"]);
  assert.deepEqual(configuration.warnings, []);
});

test("disables providers with partial credentials and returns clear warnings", () => {
  const partialCredentials = [
    {
      env: { GOOGLE_CLIENT_ID: "google-id" },
      warning:
        "google OAuth is partially configured. Set both GOOGLE_CLIENT_ID and GOOGLE_CLIENT_SECRET; the provider is disabled.",
    },
    {
      env: { GOOGLE_CLIENT_SECRET: "google-secret" },
      warning:
        "google OAuth is partially configured. Set both GOOGLE_CLIENT_ID and GOOGLE_CLIENT_SECRET; the provider is disabled.",
    },
    {
      env: { GITHUB_CLIENT_ID: "github-id" },
      warning:
        "github OAuth is partially configured. Set both GITHUB_CLIENT_ID and GITHUB_CLIENT_SECRET; the provider is disabled.",
    },
    {
      env: { GITHUB_CLIENT_SECRET: "github-secret" },
      warning:
        "github OAuth is partially configured. Set both GITHUB_CLIENT_ID and GITHUB_CLIENT_SECRET; the provider is disabled.",
    },
  ];

  for (const { env, warning } of partialCredentials) {
    const configuration = getOAuthProviderConfiguration(env);

    assert.deepEqual(configuration.socialProviders, {});
    assert.deepEqual(configuration.availableProviders, []);
    assert.deepEqual(configuration.warnings, [warning]);
  }
});

test("trims whitespace-padded OAuth credentials before storing them", () => {
  const configuration = getOAuthProviderConfiguration({
    GOOGLE_CLIENT_ID: "  google-id\n",
    GOOGLE_CLIENT_SECRET: "\tgoogle-secret  ",
    GITHUB_CLIENT_ID: " github-id ",
    GITHUB_CLIENT_SECRET: "  github-secret\r\n",
  });

  assert.deepEqual(configuration.socialProviders, {
    google: { clientId: "google-id", clientSecret: "google-secret" },
    github: { clientId: "github-id", clientSecret: "github-secret" },
  });
  assert.deepEqual(configuration.availableProviders, ["google", "github"]);
  assert.deepEqual(configuration.warnings, []);
});
