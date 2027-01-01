import assert from "node:assert/strict";
import { createSign, generateKeyPairSync } from "node:crypto";
import https from "node:https";
import { describe, it } from "node:test";

import { isValidHttpsWebhookUrlSyntax } from "../schemas";
import { classifyHttpStatus } from "../server/payload";
import {
  createHttpsTransport,
  dispatchSsrfSafeWebhookRequest,
  isBlockedHostname,
  isBlockedIpAddress,
  parseAndValidateWebhookUrl,
  SSRFError,
  validateWebhookEndpointUrl,
  type ResolvedAddress,
} from "../server/ssrf";

function derLen(len: number): Buffer {
  if (len < 0x80) return Buffer.from([len]);
  const bytes: number[] = [];
  let n = len;
  while (n > 0) {
    bytes.unshift(n & 0xff);
    n >>= 8;
  }
  return Buffer.from([0x80 | bytes.length, ...bytes]);
}

function derTag(tag: number, content: Buffer): Buffer {
  return Buffer.concat([Buffer.from([tag]), derLen(content.length), content]);
}

function derSeq(...items: Buffer[]): Buffer {
  return derTag(0x30, Buffer.concat(items));
}

function derSet(...items: Buffer[]): Buffer {
  return derTag(0x31, Buffer.concat(items));
}

function derInt(bytes: Buffer): Buffer {
  const padded = bytes[0] & 0x80 ? Buffer.concat([Buffer.from([0]), bytes]) : bytes;
  return derTag(0x02, padded);
}

function derBitString(bytes: Buffer): Buffer {
  return derTag(0x03, Buffer.concat([Buffer.from([0]), bytes]));
}

function derOctetString(bytes: Buffer): Buffer {
  return derTag(0x04, bytes);
}

function derOid(oid: number[]): Buffer {
  const encoded: number[] = [oid[0] * 40 + oid[1]];
  for (let i = 2; i < oid.length; i++) {
    let val = oid[i];
    const stack: number[] = [val & 0x7f];
    val >>= 7;
    while (val > 0) {
      stack.unshift((val & 0x7f) | 0x80);
      val >>= 7;
    }
    encoded.push(...stack);
  }
  return derTag(0x06, Buffer.from(encoded));
}

function derUtcTime(date: Date): Buffer {
  const pad = (n: number) => String(n).padStart(2, "0");
  const str =
    String(date.getUTCFullYear()).slice(-2) +
    pad(date.getUTCMonth() + 1) +
    pad(date.getUTCDate()) +
    pad(date.getUTCHours()) +
    pad(date.getUTCMinutes()) +
    pad(date.getUTCSeconds()) +
    "Z";
  return derTag(0x17, Buffer.from(str, "ascii"));
}

function createSelfSignedTestCert(): { key: string; cert: string } {
  const { publicKey, privateKey } = generateKeyPairSync("rsa", {
    modulusLength: 2048,
    publicKeyEncoding: { type: "spki", format: "der" },
    privateKeyEncoding: { type: "pkcs8", format: "pem" },
  });

  const sha256WithRsa = derSeq(
    derOid([1, 2, 840, 113549, 1, 1, 11]),
    Buffer.from([0x05, 0x00])
  );
  const cn = derSeq(
    derSet(
      derSeq(
        derOid([2, 5, 4, 3]),
        derTag(0x0c, Buffer.from("webhooks.test.example", "utf8"))
      )
    )
  );
  const validity = derSeq(
    derUtcTime(new Date(Date.now() - 60_000)),
    derUtcTime(new Date(Date.now() + 86_400_000))
  );

  const sanValue = derSeq(
    derTag(0x82, Buffer.from("webhooks.test.example", "ascii")), // dNSName
    derTag(0x87, Buffer.from([127, 0, 0, 1])), // iPAddress 127.0.0.1
    derTag(0x87, Buffer.from([0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 1])) // iPAddress ::1
  );
  const basicConstraints = derSeq(derTag(0x01, Buffer.from([0xff]))); // CA: TRUE
  const extensions = derTag(
    0xa3,
    derSeq(
      derSeq(derOid([2, 5, 29, 19]), derTag(0x01, Buffer.from([0xff])), derOctetString(basicConstraints)),
      derSeq(derOid([2, 5, 29, 17]), derOctetString(sanValue))
    )
  );

  const tbs = derSeq(
    derTag(0xa0, derInt(Buffer.from([2]))), // v3
    derInt(Buffer.from([1])), // serial
    sha256WithRsa,
    cn,
    validity,
    cn,
    publicKey,
    extensions
  );

  const signer = createSign("sha256");
  signer.update(tbs);
  const signature = signer.sign(privateKey);

  const certDer = derSeq(tbs, sha256WithRsa, derBitString(signature));
  const b64 = certDer.toString("base64").match(/.{1,64}/g)!.join("\n");
  return {
    key: privateKey,
    cert: `-----BEGIN CERTIFICATE-----\n${b64}\n-----END CERTIFICATE-----\n`,
  };
}

describe("webhook SSRF protections", () => {
  it("enforces HTTPS and rejects credentials or local hostnames", async () => {
    const blockedUrls = [
      "http://example.com/hook",
      "ftp://example.com/hook",
      "file:///etc/passwd",
      "https://user:pass@example.com/hook",
      "https://localhost/hook",
      "https://api.localhost/hook",
      "https://printer.local/hook",
      "https://metadata.google.internal/computeMetadata/v1/",
      "https://service.internal/hook",
      "https://host.docker.internal/hook",
      "not-a-url",
    ];

    for (const bad of blockedUrls) {
      await assert.rejects(
        validateWebhookEndpointUrl(bad, {
          lookup: async () => [{ address: "93.184.216.34", family: 4 }],
        }),
        SSRFError
      );
    }

    assert.equal(isBlockedHostname("localhost."), true);
    assert.equal(isBlockedHostname("hooks.partner.example"), false);
  });

  it("blocks private, loopback, link-local, CGNAT, and reserved IPv4/IPv6 addresses", () => {
    const blockedIps = [
      "127.0.0.1",
      "127.255.255.254",
      "10.0.0.1",
      "172.16.0.1",
      "172.31.255.254",
      "192.168.1.10",
      "169.254.169.254",
      "100.64.0.1",
      "0.0.0.0",
      "224.0.0.1",
      "255.255.255.255",
      "::1",
      "::",
      "fc00::1",
      "fd12:3456:789a::1",
      "fe80::1",
      "fe80::1%eth0",
      "ff02::1",
      "::ffff:127.0.0.1",
      "::ffff:169.254.169.254",
      "::ffff:10.0.0.1",
      "64:ff9b::10.0.0.1",
      "2001:db8::1",
    ];

    for (const ip of blockedIps) {
      assert.equal(isBlockedIpAddress(ip), true, `Expected ${ip} to be blocked`);
    }

    const publicIps = [
      "93.184.216.34",
      "1.1.1.1",
      "8.8.8.8",
      "172.32.0.1",
      "192.169.0.1",
      "2606:2800:220:1:248:1893:25c8:1946",
    ];

    for (const ip of publicIps) {
      assert.equal(isBlockedIpAddress(ip), false, `Expected ${ip} to be allowed`);
    }
  });

  it("rejects DNS results that include any private IP", async () => {
    await assert.rejects(
      validateWebhookEndpointUrl("https://rebind.example.com/webhook", {
        lookup: async () => [
          { address: "93.184.216.34", family: 4 },
          { address: "127.0.0.1", family: 4 },
        ],
      }),
      SSRFError
    );

    await assert.rejects(
      validateWebhookEndpointUrl("https://empty.example.com/webhook", {
        lookup: async () => [],
      }),
      SSRFError
    );
  });

  it("pins the validated public IP for allowlist-independent dispatch", async () => {
    let observedPinnedIp: ResolvedAddress | null = null;
    let observedHostname: string | null = null;

    const result = await dispatchSsrfSafeWebhookRequest(
      {
        url: "https://webhooks.arbitrary-customer.example/events",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ ok: true }),
      },
      {
        lookup: async () => [{ address: "93.184.216.34", family: 4 }],
        transport: async (req) => {
          observedPinnedIp = req.pinnedAddress;
          observedHostname = req.url.hostname;
          return { statusCode: 202, bodyPreview: "accepted", durationMs: 12 };
        },
      }
    );

    assert.deepEqual(observedPinnedIp, { address: "93.184.216.34", family: 4 });
    assert.equal(observedHostname, "webhooks.arbitrary-customer.example");
    assert.equal(result.statusCode, 202);
  });

  it("restricts outbound HTTPS ports to 443", async () => {
    for (const badPortUrl of [
      "https://webhooks.example.com:22/hook",
      "https://webhooks.example.com:3306/hook",
      "https://webhooks.example.com:5432/hook",
      "https://webhooks.example.com:6379/hook",
      "https://webhooks.example.com:8443/hook",
    ]) {
      assert.equal(isValidHttpsWebhookUrlSyntax(badPortUrl), false);
      assert.throws(() => parseAndValidateWebhookUrl(badPortUrl), SSRFError);
      await assert.rejects(
        validateWebhookEndpointUrl(badPortUrl, {
          lookup: async () => [{ address: "93.184.216.34", family: 4 }],
        }),
        SSRFError
      );
    }

    assert.equal(
      isValidHttpsWebhookUrlSyntax("https://webhooks.example.com:443/hook"),
      true
    );
    const parsedDefault = parseAndValidateWebhookUrl(
      "https://webhooks.example.com:443/hook"
    );
    assert.equal(parsedDefault.hostname, "webhooks.example.com");
  });

  it("strips IPv6 literal brackets, blocks redirects, enforces total wall-clock timeout, and destroys oversized streams", async (t) => {
    const { key, cert } = createSelfSignedTestCert();
    const transport = createHttpsTransport({ ca: cert });

    // 1. Real IPv6 literal transport test (stripping brackets & omitting IP SNI)
    let ipv6Supported = true;
    const ipv6Server = https.createServer({ key, cert }, (_req, res) => {
      res.writeHead(200, { "Content-Type": "application/json" });
      res.end(JSON.stringify({ ipv6: true }));
    });
    try {
      await new Promise<void>((resolve, reject) => {
        ipv6Server.once("error", reject);
        ipv6Server.listen(0, "::1", resolve);
      });
    } catch {
      ipv6Supported = false;
    }

    if (ipv6Supported) {
      t.after(() => ipv6Server.close());
      const addr = ipv6Server.address() as { port: number };
      const res = await transport({
        url: new URL(`https://[::1]:${addr.port}/hook`),
        pinnedAddress: { address: "::1", family: 6 },
        headers: { "Content-Type": "application/json" },
        body: "{}",
        timeoutMs: 2000,
        maxResponseBytes: 512,
      });
      assert.equal(res.statusCode, 200);
      assert.match(res.bodyPreview, /"ipv6":true/);
    }

    // 2. Real IPv4 TLS server for redirect blocking, slow-drip wall-clock timeout, and oversized body destruction
    let redirectTargetHits = 0;
    let oversizedClosedEarly = false;
    let oversizedBytesWritten = 0;

    const server = https.createServer({ key, cert }, (req, res) => {
      if (req.url === "/redirect") {
        res.writeHead(302, {
          Location: `https://127.0.0.1:${(server.address() as { port: number }).port}/redirect-target`,
        });
        res.end("redirecting");
        return;
      }

      if (req.url === "/redirect-target") {
        redirectTargetHits += 1;
        res.writeHead(200);
        res.end("should never be reached");
        return;
      }

      if (req.url === "/slow-drip") {
        res.writeHead(200, { "Content-Type": "text/plain" });
        res.write("a");
        const interval = setInterval(() => {
          if (res.writableEnded || res.destroyed) {
            clearInterval(interval);
            return;
          }
          res.write("b");
        }, 25);
        req.on("close", () => clearInterval(interval));
        res.on("close", () => clearInterval(interval));
        return;
      }

      if (req.url === "/oversized") {
        res.writeHead(200, { "Content-Type": "text/plain" });
        let sent = 0;
        const totalChunks = 200; // 200 * 1024 = 204.8 KB
        const chunk = Buffer.alloc(1024, "x");
        const timer = setInterval(() => {
          if (res.destroyed || res.writableEnded) {
            oversizedClosedEarly = true;
            clearInterval(timer);
            return;
          }
          res.write(chunk);
          oversizedBytesWritten += chunk.length;
          sent += 1;
          if (sent >= totalChunks) {
            clearInterval(timer);
            res.end();
          }
        }, 5);
        res.on("close", () => {
          if (sent < totalChunks) oversizedClosedEarly = true;
          clearInterval(timer);
        });
        return;
      }

      res.writeHead(200);
      res.end("ok");
    });

    await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
    t.after(() => server.close());
    const port = (server.address() as { port: number }).port;

    // 2a. Redirect is not followed and classifies as permanent failure
    const redirectRes = await transport({
      url: new URL(`https://webhooks.test.example:${port}/redirect`),
      pinnedAddress: { address: "127.0.0.1", family: 4 },
      headers: { "Content-Type": "application/json" },
      body: "{}",
      timeoutMs: 2000,
      maxResponseBytes: 512,
    });
    assert.equal(redirectRes.statusCode, 302);
    assert.equal(redirectTargetHits, 0);
    assert.equal(classifyHttpStatus(redirectRes.statusCode).kind, "permanent_failure");

    // 2b. Slow-drip response hits total wall-clock timeout even though bytes keep arriving every 25ms
    await assert.rejects(
      transport({
        url: new URL(`https://webhooks.test.example:${port}/slow-drip`),
        pinnedAddress: { address: "127.0.0.1", family: 4 },
        headers: { "Content-Type": "application/json" },
        body: "{}",
        timeoutMs: 120,
        maxResponseBytes: 512,
      }),
      /timed out/i
    );

    // 2c. Oversized response stream is destroyed immediately after maxResponseBytes
    const oversizedRes = await transport({
      url: new URL(`https://webhooks.test.example:${port}/oversized`),
      pinnedAddress: { address: "127.0.0.1", family: 4 },
      headers: { "Content-Type": "application/json" },
      body: "{}",
      timeoutMs: 3000,
      maxResponseBytes: 128,
    });
    await new Promise((r) => setTimeout(r, 40));
    assert.equal(oversizedRes.statusCode, 200);
    assert.equal(oversizedRes.bodyPreview.length, 128);
    assert.equal(oversizedClosedEarly, true);
    assert.ok(oversizedBytesWritten < 200 * 1024);
  });
});
