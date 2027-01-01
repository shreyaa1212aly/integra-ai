import dns from "node:dns/promises";
import type { IncomingMessage } from "node:http";
import https from "node:https";
import net from "node:net";
import type { LookupAddress, LookupOptions } from "node:dns";

export class SSRFError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "SSRFError";
  }
}

export interface ResolvedAddress {
  address: string;
  family: 4 | 6;
}

export type DnsLookupFn = (
  hostname: string
) => Promise<ResolvedAddress[]>;

export interface HttpDispatchRequest {
  url: URL;
  pinnedAddress: ResolvedAddress;
  headers: Record<string, string>;
  body: string;
  timeoutMs: number;
  maxResponseBytes: number;
}

export interface HttpDispatchResponse {
  statusCode: number;
  bodyPreview: string;
  durationMs: number;
}

export type HttpsTransportFn = (
  req: HttpDispatchRequest
) => Promise<HttpDispatchResponse>;

const BLOCKED_HOSTNAMES = new Set([
  "localhost",
  "localhost.localdomain",
  "ip6-localhost",
  "ip6-loopback",
  "metadata",
  "metadata.google.internal",
  "metadata.goog",
  "host.docker.internal",
  "gateway.docker.internal",
]);

const BLOCKED_HOSTNAME_SUFFIXES = [
  ".localhost",
  ".local",
  ".internal",
  ".localdomain",
  ".arpa",
];

export const APPROVED_HTTPS_PORTS: ReadonlySet<number> = new Set([443]);

function stripBracketsAndZone(rawHost: string): {
  host: string;
  hasZoneId: boolean;
} {
  let host = rawHost.trim();
  if (host.startsWith("[") && host.endsWith("]")) {
    host = host.slice(1, -1);
  }
  const zoneIdx = host.indexOf("%");
  if (zoneIdx !== -1) {
    return { host: host.slice(0, zoneIdx), hasZoneId: true };
  }
  return { host, hasZoneId: false };
}

function parseIpv4ToInt(ip: string): number | null {
  if (!net.isIPv4(ip)) return null;
  const parts = ip.split(".").map(Number);
  if (parts.length !== 4 || parts.some((n) => !Number.isInteger(n) || n < 0 || n > 255)) {
    return null;
  }
  return (
    ((parts[0] << 24) | (parts[1] << 16) | (parts[2] << 8) | parts[3]) >>> 0
  );
}

function ipv4InCidr(ipInt: number, baseIp: string, prefixLen: number): boolean {
  const baseInt = parseIpv4ToInt(baseIp);
  if (baseInt === null) return false;
  const mask = prefixLen === 0 ? 0 : (~0 << (32 - prefixLen)) >>> 0;
  return (ipInt & mask) === (baseInt & mask);
}

function isBlockedIpv4Int(ipInt: number): boolean {
  return (
    ipv4InCidr(ipInt, "0.0.0.0", 8) || // Current network / unspecified
    ipv4InCidr(ipInt, "10.0.0.0", 8) || // RFC 1918 private
    ipv4InCidr(ipInt, "100.64.0.0", 10) || // RFC 6598 CGNAT
    ipv4InCidr(ipInt, "127.0.0.0", 8) || // Loopback
    ipv4InCidr(ipInt, "169.254.0.0", 16) || // Link-local & cloud IMDS
    ipv4InCidr(ipInt, "172.16.0.0", 12) || // RFC 1918 private
    ipv4InCidr(ipInt, "192.0.0.0", 24) || // IETF protocol assignments
    ipv4InCidr(ipInt, "192.0.2.0", 24) || // TEST-NET-1
    ipv4InCidr(ipInt, "192.88.99.0", 24) || // 6to4 relay anycast
    ipv4InCidr(ipInt, "192.168.0.0", 16) || // RFC 1918 private
    ipv4InCidr(ipInt, "198.18.0.0", 15) || // Benchmarking
    ipv4InCidr(ipInt, "198.51.100.0", 24) || // TEST-NET-2
    ipv4InCidr(ipInt, "203.0.113.0", 24) || // TEST-NET-3
    ipv4InCidr(ipInt, "224.0.0.0", 4) || // Multicast
    ipv4InCidr(ipInt, "240.0.0.0", 4) // Reserved & broadcast
  );
}

function parseIpv6Words(ip: string): number[] | null {
  if (!net.isIPv6(ip)) return null;

  let normalized = ip.toLowerCase();
  const lastColon = normalized.lastIndexOf(":");
  if (lastColon !== -1 && normalized.includes(".")) {
    const ipv4Part = normalized.slice(lastColon + 1);
    const ipv4Int = parseIpv4ToInt(ipv4Part);
    if (ipv4Int === null) return null;
    const hi = ((ipv4Int >>> 16) & 0xffff).toString(16);
    const lo = (ipv4Int & 0xffff).toString(16);
    normalized = `${normalized.slice(0, lastColon + 1)}${hi}:${lo}`;
  }

  const doubleColonParts = normalized.split("::");
  if (doubleColonParts.length > 2) return null;

  const parseSegment = (seg: string): number[] =>
    seg === "" ? [] : seg.split(":").map((h) => Number.parseInt(h, 16));

  if (doubleColonParts.length === 2) {
    const left = parseSegment(doubleColonParts[0]);
    const right = parseSegment(doubleColonParts[1]);
    const missing = 8 - left.length - right.length;
    if (missing < 0) return null;
    return [...left, ...new Array<number>(missing).fill(0), ...right];
  }

  const words = parseSegment(normalized);
  return words.length === 8 ? words : null;
}

function isBlockedIpv6Words(words: number[]): boolean {
  const isAllZeroExceptLast = words.slice(0, 7).every((w) => w === 0);
  // :: (unspecified) and ::1 (loopback)
  if (isAllZeroExceptLast && (words[7] === 0 || words[7] === 1)) {
    return true;
  }

  // ::ffff:0:0/96 (IPv4-mapped) and ::/96 (IPv4-compatible)
  if (
    words[0] === 0 &&
    words[1] === 0 &&
    words[2] === 0 &&
    words[3] === 0 &&
    words[4] === 0 &&
    (words[5] === 0xffff || words[5] === 0)
  ) {
    const embeddedIpv4 = ((words[6] << 16) | words[7]) >>> 0;
    return isBlockedIpv4Int(embeddedIpv4);
  }

  // 64:ff9b::/96 (NAT64)
  if (
    words[0] === 0x0064 &&
    words[1] === 0xff9b &&
    words[2] === 0 &&
    words[3] === 0 &&
    words[4] === 0 &&
    words[5] === 0
  ) {
    const embeddedIpv4 = ((words[6] << 16) | words[7]) >>> 0;
    return isBlockedIpv4Int(embeddedIpv4);
  }

  // 64:ff9b:1::/48 (NAT64 local-use)
  if (words[0] === 0x0064 && words[1] === 0xff9b && words[2] === 0x0001) {
    return true;
  }

  // 100::/64 (discard-only)
  if (words[0] === 0x0100 && words[1] === 0 && words[2] === 0 && words[3] === 0) {
    return true;
  }

  // 2001::/32 (Teredo), 2001:2::/48 (Benchmarking), 2001:db8::/32 (Documentation)
  if (
    words[0] === 0x2001 &&
    (words[1] === 0x0000 || words[1] === 0x0002 || words[1] === 0x0db8)
  ) {
    return true;
  }

  // 2002::/16 (6to4)
  if (words[0] === 0x2002) {
    return true;
  }

  // fc00::/7 (Unique Local Address)
  if ((words[0] & 0xfe00) === 0xfc00) {
    return true;
  }

  // fe80::/10 (Link-local) and fec0::/10 (Deprecated site-local)
  if ((words[0] & 0xffc0) === 0xfe80 || (words[0] & 0xffc0) === 0xfec0) {
    return true;
  }

  // ff00::/8 (Multicast)
  if ((words[0] & 0xff00) === 0xff00) {
    return true;
  }

  return false;
}

export function isBlockedIpAddress(rawIp: string): boolean {
  const { host, hasZoneId } = stripBracketsAndZone(rawIp);
  if (hasZoneId) return true;

  const ipv4Int = parseIpv4ToInt(host);
  if (ipv4Int !== null) {
    return isBlockedIpv4Int(ipv4Int);
  }

  const ipv6Words = parseIpv6Words(host);
  if (ipv6Words !== null) {
    return isBlockedIpv6Words(ipv6Words);
  }

  // Unrecognized IP literal should fail closed.
  return true;
}

export function isBlockedHostname(hostname: string): boolean {
  const normalized = hostname.trim().toLowerCase().replace(/\.+$/, "");
  if (!normalized) return true;
  if (BLOCKED_HOSTNAMES.has(normalized)) return true;
  return BLOCKED_HOSTNAME_SUFFIXES.some((suffix) =>
    normalized.endsWith(suffix)
  );
}

export function parseAndValidateWebhookUrl(
  rawUrl: string,
  options?: { allowedPorts?: ReadonlySet<number> }
): URL {
  let parsed: URL;
  try {
    parsed = new URL(rawUrl.trim());
  } catch {
    throw new SSRFError("Webhook URL is not a valid URL");
  }

  if (parsed.protocol !== "https:") {
    throw new SSRFError("Webhook URL must use HTTPS");
  }

  if (parsed.username !== "" || parsed.password !== "") {
    throw new SSRFError("Webhook URL must not contain embedded credentials");
  }

  const allowedPorts = options?.allowedPorts ?? APPROVED_HTTPS_PORTS;
  const effectivePort = parsed.port ? Number(parsed.port) : 443;
  if (!Number.isInteger(effectivePort) || !allowedPorts.has(effectivePort)) {
    throw new SSRFError(
      `Webhook URL port ${parsed.port || effectivePort} is not permitted`
    );
  }

  const { host, hasZoneId } = stripBracketsAndZone(parsed.hostname);
  if (!host || hasZoneId) {
    throw new SSRFError("Webhook URL hostname is invalid");
  }

  if (isBlockedHostname(host)) {
    throw new SSRFError("Webhook URL hostname is not permitted");
  }

  if (net.isIP(host) !== 0 && isBlockedIpAddress(host)) {
    throw new SSRFError("Webhook URL IP address is in a blocked range");
  }

  return parsed;
}

const defaultDnsLookup: DnsLookupFn = async (hostname) => {
  const results = await dns.lookup(hostname, { all: true, verbatim: true });
  return results.map((entry) => ({
    address: entry.address,
    family: entry.family === 6 ? 6 : 4,
  }));
};

export async function validateWebhookEndpointUrl(
  rawUrl: string,
  deps?: { lookup?: DnsLookupFn }
): Promise<{ url: URL; resolvedIps: ResolvedAddress[] }> {
  const url = parseAndValidateWebhookUrl(rawUrl);
  const { host } = stripBracketsAndZone(url.hostname);

  const ipFamily = net.isIP(host);
  if (ipFamily === 4 || ipFamily === 6) {
    if (isBlockedIpAddress(host)) {
      throw new SSRFError("Webhook URL IP address is in a blocked range");
    }
    return {
      url,
      resolvedIps: [{ address: host, family: ipFamily }],
    };
  }

  const lookup = deps?.lookup ?? defaultDnsLookup;
  let resolvedIps: ResolvedAddress[];
  try {
    resolvedIps = await lookup(host);
  } catch (error) {
    throw new SSRFError(
      `Unable to resolve webhook hostname: ${
        error instanceof Error ? error.message : "DNS lookup failed"
      }`
    );
  }

  if (resolvedIps.length === 0) {
    throw new SSRFError("Webhook hostname did not resolve to any IP address");
  }

  for (const record of resolvedIps) {
    if (isBlockedIpAddress(record.address)) {
      throw new SSRFError(
        "Webhook hostname resolved to a private or reserved IP address"
      );
    }
  }

  return { url, resolvedIps };
}

export interface HttpsTransportOptions {
  ca?: string | Buffer | Array<string | Buffer>;
}

export function createHttpsTransport(
  transportOptions?: HttpsTransportOptions
): HttpsTransportFn {
  return ({
    url,
    pinnedAddress,
    headers,
    body,
    timeoutMs,
    maxResponseBytes,
  }) =>
    new Promise<HttpDispatchResponse>((resolve, reject) => {
      const startMs = Date.now();
      const port = url.port ? Number(url.port) : 443;
      const { host: normalizedHostname } = stripBracketsAndZone(url.hostname);
      const isIpLiteral = net.isIP(normalizedHostname) !== 0;

      const controller = new AbortController();
      let settled = false;
      let activeResponse: IncomingMessage | null = null;
      let req: ReturnType<typeof https.request> | null = null;

      const cleanup = () => {
        clearTimeout(deadlineTimer);
      };

      const finish = (result: HttpDispatchResponse) => {
        if (settled) return;
        settled = true;
        cleanup();
        resolve(result);
      };

      const fail = (err: unknown) => {
        if (settled) return;
        settled = true;
        cleanup();
        reject(err instanceof Error ? err : new Error(String(err)));
      };

      // Enforce a total wall-clock request deadline covering connect, TLS,
      // headers, and response body streaming so slow-drip servers cannot hang workers.
      const deadlineTimer = setTimeout(() => {
        const timeoutError = new Error(
          `Webhook request timed out after ${timeoutMs} ms`
        );
        controller.abort(timeoutError);
        activeResponse?.destroy(timeoutError);
        req?.destroy(timeoutError);
        fail(timeoutError);
      }, timeoutMs);

      req = https.request(
        {
          protocol: "https:",
          hostname: normalizedHostname,
          servername: isIpLiteral ? undefined : normalizedHostname,
          port,
          path: `${url.pathname}${url.search}`,
          method: "POST",
          signal: controller.signal,
          ca: transportOptions?.ca,
          headers: {
            ...headers,
            "Content-Length": String(Buffer.byteLength(body, "utf8")),
          },
          // Pin the DNS result validated immediately prior to socket creation to prevent DNS rebinding.
          lookup: (
            _hostname: string,
            options: LookupOptions,
            callback: (
              err: NodeJS.ErrnoException | null,
              address: string | LookupAddress[],
              family?: number
            ) => void
          ) => {
            if (options && "all" in options && options.all) {
              callback(null, [
                { address: pinnedAddress.address, family: pinnedAddress.family },
              ]);
              return;
            }
            callback(null, pinnedAddress.address, pinnedAddress.family);
          },
        },
        (res) => {
          activeResponse = res;
          const statusCode = res.statusCode ?? 0;
          const chunks: Buffer[] = [];
          let collected = 0;

          res.on("data", (chunk: Buffer) => {
            if (settled) return;
            const remaining = maxResponseBytes - collected;
            if (remaining > 0) {
              const slice = chunk.subarray(0, remaining);
              chunks.push(slice);
              collected += slice.length;
            }
            if (chunk.length > remaining || collected >= maxResponseBytes) {
              // Destroy oversized response streams immediately instead of draining them.
              res.removeAllListeners("data");
              res.removeAllListeners("end");
              res.destroy();
              req?.destroy();
              finish({
                statusCode,
                bodyPreview: Buffer.concat(chunks).toString("utf8"),
                durationMs: Date.now() - startMs,
              });
            }
          });

          res.on("end", () => {
            finish({
              statusCode,
              bodyPreview: Buffer.concat(chunks).toString("utf8"),
              durationMs: Date.now() - startMs,
            });
          });

          res.on("error", (err) => {
            fail(err);
          });
        }
      );

      req.on("error", (err) => {
        fail(err);
      });

      req.write(body, "utf8");
      req.end();
    });
}

const defaultHttpsTransport = createHttpsTransport();

export async function dispatchSsrfSafeWebhookRequest(
  params: {
    url: string;
    headers: Record<string, string>;
    body: string;
    timeoutMs?: number;
    maxResponseBytes?: number;
  },
  deps?: {
    lookup?: DnsLookupFn;
    transport?: HttpsTransportFn;
  }
): Promise<HttpDispatchResponse> {
  const { url, resolvedIps } = await validateWebhookEndpointUrl(params.url, {
    lookup: deps?.lookup,
  });

  // Prefer IPv4 when available for broadest compatibility, falling back to first resolved IP.
  const pinnedAddress =
    resolvedIps.find((ip) => ip.family === 4) ?? resolvedIps[0];

  const transport = deps?.transport ?? defaultHttpsTransport;
  return transport({
    url,
    pinnedAddress,
    headers: params.headers,
    body: params.body,
    timeoutMs: params.timeoutMs ?? 10_000,
    maxResponseBytes: params.maxResponseBytes ?? 512,
  });
}
