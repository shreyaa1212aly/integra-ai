import { NextRequest, NextResponse } from "next/server";

import { db } from "@/db";
import { slackIntegrations } from "@/db/schema";
import { auth } from "@/lib/auth";
import {
  encryptSlackCredentials,
  getSlackEncryptionSecret,
  getSlackOAuthStateSecret,
  verifySlackOAuthState,
} from "@/modules/notifications/server/slack-crypto";
import { validateSlackChannelId } from "@/modules/notifications/server/slack-validation";

function settingsRedirect(req: NextRequest, status: string) {
  const target = new URL("/settings", req.url);
  target.searchParams.set("slack", status);
  return NextResponse.redirect(target);
}

export async function GET(req: NextRequest) {
  const session = await auth.api.getSession({
    headers: req.headers,
  });

  if (!session) {
    return NextResponse.redirect(new URL("/sign-in", req.url));
  }

  const oauthError = req.nextUrl.searchParams.get("error");
  if (oauthError) {
    return settingsRedirect(req, "cancelled");
  }

  const code = req.nextUrl.searchParams.get("code")?.trim();
  const state = req.nextUrl.searchParams.get("state")?.trim();
  if (!code || !state) {
    return settingsRedirect(req, "invalid_request");
  }

  let stateCheck;
  try {
    stateCheck = verifySlackOAuthState(state, getSlackOAuthStateSecret());
  } catch {
    return settingsRedirect(req, "server_error");
  }

  if (!stateCheck.ok || stateCheck.payload.userId !== session.user.id) {
    return settingsRedirect(req, "invalid_state");
  }

  const clientId = process.env.SLACK_CLIENT_ID?.trim();
  const clientSecret = process.env.SLACK_CLIENT_SECRET?.trim();
  if (!clientId || !clientSecret) {
    return settingsRedirect(req, "not_configured");
  }

  const redirectUri = `${new URL(req.url).origin}/api/integrations/slack/callback`;

  try {
    const tokenResponse = await fetch("https://slack.com/api/oauth.v2.access", {
      method: "POST",
      headers: {
        "Content-Type": "application/x-www-form-urlencoded",
      },
      body: new URLSearchParams({
        client_id: clientId,
        client_secret: clientSecret,
        code,
        redirect_uri: redirectUri,
      }),
    });

    const data = (await tokenResponse.json().catch(() => null)) as {
      ok?: boolean;
      access_token?: string;
      team?: { id?: string; name?: string };
      incoming_webhook?: { channel_id?: string; channel?: string };
    } | null;

    if (!tokenResponse.ok || !data?.ok || !data.access_token) {
      return settingsRedirect(req, "oauth_failed");
    }

    const channelId =
      data.incoming_webhook?.channel_id &&
      validateSlackChannelId(data.incoming_webhook.channel_id)
        ? data.incoming_webhook.channel_id
        : null;
    const channelName = data.incoming_webhook?.channel?.trim() || null;
    const teamName = data.team?.name?.trim() || "Slack Workspace";
    const maskedDestination = channelName
      ? `${channelName.startsWith("#") ? channelName : `#${channelName}`} (${teamName})`
      : `${teamName} (select channel)`;

    const encryptedCredentials = encryptSlackCredentials(
      { authMode: "oauth", botToken: data.access_token },
      getSlackEncryptionSecret()
    );

    await db.insert(slackIntegrations).values({
      userId: session.user.id,
      authMode: "oauth",
      status: "active",
      teamId: data.team?.id ?? null,
      teamName,
      channelId,
      channelName,
      maskedDestination,
      encryptedCredentials,
      enabledEvents: [],
    });

    return settingsRedirect(req, "connected");
  } catch {
    return settingsRedirect(req, "oauth_failed");
  }
}
