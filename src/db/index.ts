import { neonConfig } from "@neondatabase/serverless";
import { drizzle } from "drizzle-orm/neon-serverless";
import ws from "ws";

/**
 * Configure Neon serverless so standalone queries continue using HTTP fetch
 * (`poolQueryViaFetch`) while interactive `db.transaction(...)` calls work
 * on both Node 20 (via `ws` fallback) and Node 22+ (native `WebSocket`).
 */
export function configureNeonServerless(options?: {
  globalWebSocket?: unknown;
  fallbackWebSocket?: typeof neonConfig.webSocketConstructor;
}): void {
  neonConfig.poolQueryViaFetch = true;

  const nativeWs =
    options && "globalWebSocket" in options
      ? options.globalWebSocket
      : globalThis.WebSocket;

  if (typeof nativeWs === "undefined") {
    neonConfig.webSocketConstructor =
      options?.fallbackWebSocket ??
      (ws as unknown as typeof neonConfig.webSocketConstructor);
  } else {
    neonConfig.webSocketConstructor = undefined;
  }
}

configureNeonServerless();

export const db = drizzle(process.env.DATABASE_URL!);
