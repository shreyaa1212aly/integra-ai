export type OAuthProvider = "google" | "github";

export interface OAuthProviderEnvironment {
  GOOGLE_CLIENT_ID?: string;
  GOOGLE_CLIENT_SECRET?: string;
  GITHUB_CLIENT_ID?: string;
  GITHUB_CLIENT_SECRET?: string;
  [key: string]: string | undefined;
}

interface OAuthCredentials {
  clientId: string;
  clientSecret: string;
}

export type OAuthSocialProviders = Partial<
  Record<OAuthProvider, OAuthCredentials>
>;

export interface OAuthProviderConfiguration {
  socialProviders: OAuthSocialProviders;
  availableProviders: OAuthProvider[];
  warnings: string[];
}

export const getOAuthProviderConfiguration = (
  env: OAuthProviderEnvironment
): OAuthProviderConfiguration => {
  const socialProviders: OAuthSocialProviders = {};
  const availableProviders: OAuthProvider[] = [];
  const warnings: string[] = [];

  const configureProvider = (
    provider: OAuthProvider,
    clientId: string | undefined,
    clientSecret: string | undefined
  ) => {
    const trimmedClientId = clientId?.trim();
    const trimmedClientSecret = clientSecret?.trim();
    const hasClientId = Boolean(trimmedClientId);
    const hasClientSecret = Boolean(trimmedClientSecret);

    if (hasClientId !== hasClientSecret) {
      warnings.push(
        `${provider} OAuth is partially configured. Set both ${provider.toUpperCase()}_CLIENT_ID and ${provider.toUpperCase()}_CLIENT_SECRET; the provider is disabled.`
      );
      return;
    }

    if (trimmedClientId && trimmedClientSecret) {
      socialProviders[provider] = {
        clientId: trimmedClientId,
        clientSecret: trimmedClientSecret,
      };
      availableProviders.push(provider);
    }
  };

  configureProvider("google", env.GOOGLE_CLIENT_ID, env.GOOGLE_CLIENT_SECRET);
  configureProvider("github", env.GITHUB_CLIENT_ID, env.GITHUB_CLIENT_SECRET);

  return { socialProviders, availableProviders, warnings };
};
