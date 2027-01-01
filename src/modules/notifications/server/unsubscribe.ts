import { NextResponse } from "next/server";

import { db } from "@/db";
import { emailNotificationPreferences } from "@/db/schema";
import {
  type EmailNotificationScope,
  verifyUnsubscribeToken,
} from "@/lib/email";

function buildScopeUpdate(scope: EmailNotificationScope, now: Date) {
  switch (scope) {
    case "summary":
      return { meetingSummariesEnabled: false, updatedAt: now };
    case "risk":
      return { riskAlertsEnabled: false, updatedAt: now };
    case "reminder":
      return { upcomingRemindersEnabled: false, updatedAt: now };
    case "all":
    default:
      return { enabled: false, unsubscribedAt: now, updatedAt: now };
  }
}

function getScopeLabel(scope: EmailNotificationScope): string {
  switch (scope) {
    case "summary":
      return "completed meeting summary emails";
    case "risk":
      return "risk alert emails";
    case "reminder":
      return "upcoming meeting reminder emails";
    case "all":
    default:
      return "all email notifications";
  }
}

function escapeHtml(value: string): string {
  return value
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;")
    .replace(/'/g, "&#39;");
}

function renderHtmlPage(title: string, content: string): string {
  return `<!doctype html>
<html lang="en">
  <head>
    <meta charset="utf-8" />
    <meta name="viewport" content="width=device-width, initial-scale=1" />
    <title>${escapeHtml(title)} · Integra.AI</title>
  </head>
  <body style="font-family: -apple-system, BlinkMacSystemFont, 'Segoe UI', sans-serif; max-width: 480px; margin: 64px auto; padding: 0 24px; color: #111827; line-height: 1.6;">
    ${content}
    <p style="margin-top: 24px;">
      <a href="/settings" style="color: #4f46e5; font-weight: 600; text-decoration: none;">Open notification settings →</a>
    </p>
  </body>
</html>`;
}

export interface UnsubscribeStore {
  applyUnsubscribe: (params: {
    userId: string;
    scope: EmailNotificationScope;
    now: Date;
  }) => Promise<void>;
}

const defaultUnsubscribeStore: UnsubscribeStore = {
  async applyUnsubscribe({ userId, scope, now }) {
    const patch = buildScopeUpdate(scope, now);
    await db
      .insert(emailNotificationPreferences)
      .values({
        userId,
        enabled: scope === "all" ? false : true,
        meetingSummariesEnabled: scope !== "summary",
        riskAlertsEnabled: scope !== "risk",
        upcomingRemindersEnabled: scope !== "reminder",
        unsubscribedAt: scope === "all" ? now : null,
        updatedAt: now,
      })
      .onConflictDoUpdate({
        target: emailNotificationPreferences.userId,
        set: patch,
      });
  },
};

export async function handleUnsubscribePost(
  token: string | null,
  options?: {
    store?: UnsubscribeStore;
    acceptHeader?: string | null;
    now?: Date;
    nowMs?: number;
    env?: Record<string, string | undefined>;
  }
): Promise<NextResponse> {
  if (!token) {
    return NextResponse.json(
      { error: "Missing unsubscribe token." },
      { status: 400 }
    );
  }

  const verified = verifyUnsubscribeToken(token, {
    nowMs: options?.nowMs,
    env: options?.env,
  });
  if (!verified) {
    return NextResponse.json(
      { error: "Invalid or expired unsubscribe link." },
      { status: 400 }
    );
  }

  const store = options?.store ?? defaultUnsubscribeStore;
  await store.applyUnsubscribe({
    userId: verified.userId,
    scope: verified.scope,
    now: options?.now ?? new Date(),
  });

  const wantsHtml = (options?.acceptHeader ?? "").includes("text/html");
  if (wantsHtml) {
    const label = getScopeLabel(verified.scope);
    const html = renderHtmlPage(
      "Unsubscribed",
      `<h1 style="font-size: 22px; margin-bottom: 12px;">Unsubscribed</h1>
       <p style="color: #4b5563;">You have been unsubscribed from ${escapeHtml(label)}. You can manage your email notification preferences anytime in Integra.AI Settings.</p>`
    );
    return new NextResponse(html, {
      status: 200,
      headers: { "Content-Type": "text/html; charset=utf-8" },
    });
  }

  return NextResponse.json({
    unsubscribed: true,
    scope: verified.scope,
  });
}

export function handleUnsubscribeGet(
  token: string | null,
  options?: {
    nowMs?: number;
    env?: Record<string, string | undefined>;
  }
): NextResponse {
  if (!token) {
    const html = renderHtmlPage(
      "Unable to unsubscribe",
      `<h1 style="font-size: 22px; margin-bottom: 12px;">Unable to unsubscribe</h1>
       <p style="color: #4b5563;">Missing unsubscribe token.</p>`
    );
    return new NextResponse(html, {
      status: 400,
      headers: { "Content-Type": "text/html; charset=utf-8" },
    });
  }

  const verified = verifyUnsubscribeToken(token, {
    nowMs: options?.nowMs,
    env: options?.env,
  });
  if (!verified) {
    const html = renderHtmlPage(
      "Unable to unsubscribe",
      `<h1 style="font-size: 22px; margin-bottom: 12px;">Unable to unsubscribe</h1>
       <p style="color: #4b5563;">Invalid or expired unsubscribe link.</p>`
    );
    return new NextResponse(html, {
      status: 400,
      headers: { "Content-Type": "text/html; charset=utf-8" },
    });
  }

  // Strictly read-only on GET so automated email link scanners cannot unsubscribe users.
  const label = getScopeLabel(verified.scope);
  const action = `/api/notifications/unsubscribe?token=${encodeURIComponent(token)}`;
  const html = renderHtmlPage(
    "Confirm unsubscribe",
    `<h1 style="font-size: 22px; margin-bottom: 12px;">Confirm unsubscribe</h1>
     <p style="color: #4b5563;">Click below to unsubscribe from ${escapeHtml(label)}.</p>
     <form method="POST" action="${escapeHtml(action)}" style="margin-top: 20px;">
       <button type="submit" style="background: #111827; color: #ffffff; border: none; border-radius: 6px; padding: 10px 18px; font-size: 14px; font-weight: 600; cursor: pointer;">Unsubscribe</button>
     </form>`
  );

  return new NextResponse(html, {
    status: 200,
    headers: { "Content-Type": "text/html; charset=utf-8" },
  });
}
