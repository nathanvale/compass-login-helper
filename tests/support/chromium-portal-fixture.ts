import { X509Certificate } from "node:crypto";
import {
  chmodSync,
  existsSync,
  mkdirSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import type { IncomingMessage, Server, ServerResponse } from "node:http";
import { createServer } from "node:https";
import { join } from "node:path";
import { testFolder } from "./test-folder.ts";

export type ChromiumPortalFixture = {
  readonly suiteRoot: string;
  readonly chromeWrapperPath: string;
  readonly portalOriginText: string;
  readonly crossOriginText: string;
  readonly spkiHash: string;
  readonly getCrossOriginHits: () => number;
  readonly resetCrossOriginHits: () => void;
  readonly close: () => Promise<void>;
};

function findChromiumBinary(): string {
  const envPath = process.env.CHROME_EXECUTABLE_PATH;
  const macChrome = join(
    "/",
    "Applications",
    "Google Chrome.app",
    "Contents",
    "MacOS",
    "Google Chrome",
  );
  const candidates = [
    ...(envPath === undefined ? [] : [envPath]),
    macChrome,
    join("/", "usr", "bin", "google-chrome"),
    join("/", "usr", "bin", "google-chrome-stable"),
    join("/", "usr", "bin", "chromium"),
    join("/", "usr", "bin", "chromium-browser"),
  ];
  for (const candidate of candidates) {
    if (existsSync(candidate)) return candidate;
  }
  throw new Error(
    "No Chromium binary found for integration tests. Repair: install Google Chrome or set CHROME_EXECUTABLE_PATH to a Chromium executable.",
  );
}

export function readRequestBody(req: IncomingMessage): Promise<string> {
  return new Promise((resolve) => {
    const chunks: Buffer[] = [];
    req.on("data", (chunk: Buffer) => chunks.push(chunk));
    req.on("end", () => resolve(Buffer.concat(chunks).toString("utf8")));
  });
}

async function startHttpsLoopback(
  key: Buffer,
  cert: Buffer,
  onRequest: (req: IncomingMessage, res: ServerResponse) => void,
): Promise<{ readonly server: Server; readonly origin: string }> {
  const server = createServer({ key, cert }, onRequest);
  await new Promise<void>((resolve) => {
    server.listen(0, "127.0.0.1", resolve);
  });
  const address = server.address();
  if (address === null || typeof address === "string") {
    throw new Error("Expected TCP loopback server address.");
  }
  return { server, origin: `https://127.0.0.1:${String(address.port)}` };
}

export async function createChromiumPortalFixture(
  onPortalRequest: (req: IncomingMessage, res: ServerResponse) => Promise<void>,
): Promise<ChromiumPortalFixture> {
  const realChrome = findChromiumBinary();
  const suiteRoot = testFolder("pw-integration-");
  const binDir = join(suiteRoot, "bin");
  mkdirSync(binDir, { recursive: true, mode: 0o700 });
  const chromeWrapperPath = join(binDir, "chromium-wrapper");
  writeFileSync(
    chromeWrapperPath,
    `#!/bin/sh\nexec ${JSON.stringify(realChrome)} "$@"\n`,
  );
  chmodSync(chromeWrapperPath, 0o500);

  const keyPath = join(suiteRoot, "key.pem");
  const certPath = join(suiteRoot, "cert.pem");
  const opensslPath = join("/", "usr", "bin", "openssl");
  const gen = Bun.spawnSync([
    opensslPath,
    "req",
    "-x509",
    "-newkey",
    "rsa:2048",
    "-keyout",
    keyPath,
    "-out",
    certPath,
    "-days",
    "1",
    "-nodes",
    "-subj",
    "/CN=127.0.0.1",
  ]);
  if (gen.exitCode !== 0)
    throw new Error(`openssl failed: ${gen.stderr.toString()}`);

  const certPem = readFileSync(certPath);
  const keyPem = readFileSync(keyPath);
  const x509 = new X509Certificate(certPem);
  const der = x509.publicKey.export({ type: "spki", format: "der" });
  const spkiHash = new Bun.CryptoHasher("sha256").update(der).digest("base64");

  let crossOriginHits = 0;
  const portal = await startHttpsLoopback(keyPem, certPem, (req, res) => {
    void onPortalRequest(req, res);
  });
  const crossOrigin = await startHttpsLoopback(keyPem, certPem, (_req, res) => {
    crossOriginHits += 1;
    res.writeHead(200, { "Content-Type": "text/plain" });
    res.end("cross-origin-hit");
  });

  return {
    suiteRoot,
    chromeWrapperPath,
    portalOriginText: portal.origin,
    crossOriginText: crossOrigin.origin,
    spkiHash,
    getCrossOriginHits: () => crossOriginHits,
    resetCrossOriginHits: () => {
      crossOriginHits = 0;
    },
    close: async () => {
      await new Promise<void>((resolve) =>
        portal.server.close(() => resolve()),
      );
      await new Promise<void>((resolve) =>
        crossOrigin.server.close(() => resolve()),
      );
      rmSync(suiteRoot, { recursive: true, force: true });
    },
  };
}
