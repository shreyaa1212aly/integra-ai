import { headers } from "next/headers";
import { redirect } from "next/navigation";

import { auth } from "@/lib/auth";
import {
  SessionRecord,
  SettingsView,
} from "@/modules/settings/ui/views/settings-view";

const Page = async ({
  searchParams,
}: {
  searchParams: Promise<{ slack?: string }>;
}) => {
  const requestHeaders = await headers();
  const session = await auth.api.getSession({
    headers: requestHeaders,
  });

  if (!session) {
    redirect("/sign-in");
  }

  const resolvedSearchParams = await searchParams;

  let activeSessions: SessionRecord[] = [];
  try {
    const listed = await auth.api.listSessions({
      headers: requestHeaders,
    });
    if (Array.isArray(listed)) {
      activeSessions = listed;
    }
  } catch {
    activeSessions = [];
  }

  return (
    <SettingsView
      user={session.user}
      currentSessionToken={session.session.token}
      initialSessions={activeSessions}
      initialSlackStatus={resolvedSearchParams.slack}
    />
  );
};

export default Page;
