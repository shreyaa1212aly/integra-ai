import { eq } from "drizzle-orm";

import { db } from "@/db";
import { piiRedactionPreferences } from "@/db/schema";
import { isPiiRedactionEnabled } from "@/lib/pii-redaction";

export async function getPiiRedactionEnabledForUser(
  userId: string
): Promise<boolean> {
  const [preference] = await db
    .select({ enabled: piiRedactionPreferences.enabled })
    .from(piiRedactionPreferences)
    .where(eq(piiRedactionPreferences.userId, userId));

  return isPiiRedactionEnabled(preference);
}
