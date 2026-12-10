import { createHash, randomUUID } from "node:crypto";
import { readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { logger } from "../lib/logger";

export interface UpstreamResult {
  status: number;
  statusText: string;
  headers: Headers;
  body: Uint8Array;
}

const FORWARD_HEADERS = new Set([
  "accept",
  "accept-language",
  "cache-control",
  "content-type",
  "cookie",
  "origin",
  "pragma",
  "referer",
  "user-agent",
]);

const DEFAULT_UA =
  "Mozilla/5.0 (X11; Linux x86_64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/124.0 Safari/537.36";

const GATEWAY_PATH = "/__gateway/challenge";
const MAX_SOLVE_RANGE = 50_000_000;

/**
 * www.themoviedb.org protects the site with a proof-of-work gateway: a 403
 * "Checking your browser..." page carrying a salt, a target SHA-256 digest and
 * a signature. Finding the number whose `sha256(salt + number)` equals the
 * digest and trading it for a pass cookie at /__gateway/challenge gets the
 * request through. Cookies from the gateway (fingerprint, ALB stickiness and
 * the pass itself) are kept server side and replayed, like a browser would.
 */
interface GatewayChallenge {
  salt: string;
  challenge: string;
  signature: string;
  max: number;
}

const cookieJar = new Map<string, { value: string; expiresAt: number }>();
let challengeSolve: Promise<boolean> | null = null;

function cookieJarHeader(): string {
  const now = Date.now();
  const parts: string[] = [];
  for (const [name, entry] of cookieJar) {
    if (entry.expiresAt <= now) {
      cookieJar.delete(name);
      continue;
    }
    parts.push(`${name}=${entry.value}`);
  }
  return parts.join("; ");
}

function rememberCookies(values: string[]): void {
  const now = Date.now();
  for (const raw of values) {
    const end = raw.indexOf(";");
    const pair = (end === -1 ? raw : raw.slice(0, end)).trim();
    const separator = pair.indexOf("=");
    if (separator <= 0) continue;
    const name = pair.slice(0, separator).trim();
    const value = pair.slice(separator + 1).trim();
    if (!name || name.length > 128) continue;
    let expiresAt = now + 12 * 60 * 60 * 1000;
    if (end !== -1) {
      for (const attribute of raw.slice(end + 1).split(";")) {
        const eq = attribute.indexOf("=");
        const key = (eq === -1 ? attribute : attribute.slice(0, eq)).trim().toLowerCase();
        const attrValue = (eq === -1 ? "" : attribute.slice(eq + 1)).trim();
        if (key === "max-age" && /^\d+$/.test(attrValue)) {
          expiresAt = now + Number(attrValue) * 1000;
        } else if (key === "expires") {
          const parsed = Date.parse(attrValue);
          if (!Number.isNaN(parsed)) expiresAt = parsed;
        }
      }
    }
    if (!value || value === "_remove_" || expiresAt <= now) {
      cookieJar.delete(name);
      continue;
    }
    cookieJar.delete(name);
    cookieJar.set(name, { value: value.slice(0, 4096), expiresAt });
  }
  while (cookieJar.size > 64) {
    const oldest = cookieJar.keys().next().value as string | undefined;
    if (!oldest) break;
    cookieJar.delete(oldest);
  }
}

/** Merges the server-side gateway cookies into the browser's cookie header. */
function applyCookies(headers: Headers, clientCookie: string | null): void {
  const jar = cookieJarHeader();
  if (!jar) return;
  const jarNames = new Set(jar.split("; ").map((part) => part.slice(0, part.indexOf("="))));
  const kept = (clientCookie ?? "")
    .split(/;\s*/)
    .filter((part) => {
      if (!part) return false;
      const eq = part.indexOf("=");
      return eq > 0 && !jarNames.has(part.slice(0, eq));
    });
  headers.set("cookie", [...kept, jar].join("; "));
}

function parseChallenge(body: Uint8Array): GatewayChallenge | null {
  if (body.byteLength < 512 || body.byteLength > 512 * 1024) return null;
  const html = new TextDecoder().decode(body);
  if (!html.includes(GATEWAY_PATH)) return null;
  const attribute = (name: string): string | null => {
    const match = html.match(new RegExp(`data-${name}="([^"]*)"`));
    return match ? match[1] : null;
  };
  const salt = attribute("salt");
  const challenge = attribute("challenge");
  const signature = attribute("signature");
  const max = Number(attribute("max"));
  if (!salt || !challenge || !signature || !Number.isFinite(max) || max <= 0) return null;
  return { salt, challenge, signature, max };
}

const SOLVE_CHUNK = 250_000;

/** Searches the range in slices so a hard challenge does not block the event loop. */
async function findChallengeNumber(page: GatewayChallenge): Promise<number> {
  const target = Buffer.from(page.challenge, "hex");
  if (target.length !== 32) return -1;
  const limit = Math.min(page.max, MAX_SOLVE_RANGE);
  let n = 0;
  while (n <= limit) {
    const end = Math.min(n + SOLVE_CHUNK, limit + 1);
    for (; n < end; n++) {
      if (createHash("sha256").update(page.salt).update(String(n)).digest().equals(target)) return n;
    }
    await new Promise((resolve) => setTimeout(resolve, 0));
  }
  return -1;
}

async function solveChallenge(
  origin: string,
  page: GatewayChallenge,
  userAgent: string,
  referer: string,
): Promise<boolean> {
  const started = Date.now();
  const number = await findChallengeNumber(page);
  if (number < 0) {
    logger.warn("TMDB gateway challenge could not be solved", { max: page.max });
    return false;
  }

  const url = new URL(GATEWAY_PATH, origin);
  url.searchParams.set("salt", page.salt);
  url.searchParams.set("challenge", page.challenge);
  url.searchParams.set("signature", page.signature);
  url.searchParams.set("number", String(number));

  const headers = new Headers({
    "user-agent": userAgent,
    accept: "*/*",
    referer,
    // The gateway rejects an XHR-shaped request without these, so mimic the
    // fetch the challenge page itself performs.
    "sec-fetch-site": "same-origin",
    "sec-fetch-mode": "cors",
    "sec-fetch-dest": "empty",
  });
  applyCookies(headers, null);

  let result: UpstreamResult;
  try {
    result = await curlRequest(url.toString(), "GET", headers, null);
  } catch (error) {
    logger.warn("TMDB gateway challenge submission failed", { error: String(error) });
    return false;
  }
  rememberCookies(result.headers.getSetCookie());
  if (result.status !== 200) {
    logger.warn("TMDB gateway rejected the challenge", { status: result.status });
    return false;
  }

  let payload: { cookie?: unknown; token?: unknown; max_age?: unknown };
  try {
    payload = JSON.parse(new TextDecoder().decode(result.body));
  } catch {
    logger.warn("TMDB gateway returned an unreadable challenge response");
    return false;
  }
  if (typeof payload.cookie !== "string" || typeof payload.token !== "string") {
    logger.warn("TMDB gateway returned an unexpected challenge response");
    return false;
  }

  const maxAge = Number(payload.max_age);
  cookieJar.set(payload.cookie, {
    value: payload.token,
    expiresAt: Date.now() + (Number.isFinite(maxAge) && maxAge > 0 ? maxAge * 1000 : 12 * 60 * 60 * 1000),
  });
  logger.info("TMDB gateway pass acquired", { number, milliseconds: Date.now() - started });
  return true;
}

/** Shares one solve between concurrent requests instead of solving in parallel. */
function solveChallengeOnce(
  origin: string,
  page: GatewayChallenge,
  userAgent: string,
  referer: string,
): Promise<boolean> {
  if (challengeSolve) return challengeSolve;
  let run: Promise<boolean>;
  run = solveChallenge(origin, page, userAgent, referer).finally(() => {
    if (challengeSolve === run) challengeSolve = null;
  });
  challengeSolve = run;
  return run;
}

const assetCache = new Map<string, { at: number; result: UpstreamResult }>();
let assetCacheBytes = 0;
const ASSET_CACHE_MAX_BYTES = 32 * 1024 * 1024;
const ASSET_CACHE_TTL = 60 * 60 * 1000;

function cacheAsset(key: string, result: UpstreamResult): void {
  const contentType = result.headers.get("content-type") ?? "";
  if (contentType.includes("text/html") || result.status !== 200) return;
  if (result.headers.get("set-cookie")) return;
  if (result.body.byteLength > 5 * 1024 * 1024) return;
  if (assetCache.has(key)) {
    const previous = assetCache.get(key)!;
    assetCacheBytes -= previous.result.body.byteLength;
  }
  assetCache.set(key, { at: Date.now(), result });
  assetCacheBytes += result.body.byteLength;
  while (assetCacheBytes > ASSET_CACHE_MAX_BYTES || assetCache.size > 200) {
    const oldestKey = assetCache.keys().next().value as string | undefined;
    if (!oldestKey) break;
    const oldest = assetCache.get(oldestKey);
    assetCache.delete(oldestKey);
    if (oldest) assetCacheBytes -= oldest.result.body.byteLength;
  }
}

function parseHeaderFile(source: string): { status: number; statusText: string; headers: Headers } {
  const blocks = source.split(/\r?\n\r?\n/).filter((block) => /^HTTP\/\S+\s+\d+/i.test(block.trim()));
  const block = blocks.at(-1) ?? source;
  const lines = block.split(/\r?\n/);
  const statusLine = lines.shift() ?? "HTTP/1.1 502 Bad Gateway";
  const match = statusLine.match(/^HTTP\/\S+\s+(\d{3})\s*(.*)$/i);
  const status = match ? Number(match[1]) : 502;
  const statusText = match?.[2] ?? "Bad Gateway";
  const headers = new Headers();
  for (const line of lines) {
    const separator = line.indexOf(":");
    if (separator <= 0) continue;
    const key = line.slice(0, separator).trim();
    const value = line.slice(separator + 1).trim();
    if (!key || /^content-length$/i.test(key)) continue;
    try {
      headers.append(key, value);
    } catch {
      // ignore malformed headers
    }
  }
  return { status, statusText, headers };
}

async function curlRequest(
  target: string,
  method: string,
  headers: Headers,
  body: Uint8Array | null,
): Promise<UpstreamResult> {
  const id = randomUUID();
  const headerFile = path.join(tmpdir(), `see-curl-${id}.headers`);
  const bodyFile = body ? path.join(tmpdir(), `see-curl-${id}.body`) : null;

  if (bodyFile && body) await writeFile(bodyFile, body);

  const args = [
    "-sS",
    "--compressed",
    "--max-time",
    "45",
    "--connect-timeout",
    "12",
    "--request",
    method,
    "--dump-header",
    headerFile,
    "--output",
    "-",
    "--url",
    target,
  ];

  headers.forEach((value, name) => {
    args.push("--header", `${name}: ${value}`);
  });
  if (bodyFile) args.push("--data-binary", `@${bodyFile}`);

  try {
    const proc = Bun.spawn([process.env.CURL_BIN || "curl", ...args], {
      stdout: "pipe",
      stderr: "pipe",
    });
    const [stdout, stderr, exitCode] = await Promise.all([
      new Response(proc.stdout).arrayBuffer(),
      new Response(proc.stderr).text(),
      proc.exited,
    ]);
    let headerSource = "";
    try {
      headerSource = await readFile(headerFile, "utf8");
    } catch {
      headerSource = "";
    }
    if (exitCode !== 0 && !headerSource) {
      throw new Error(stderr.trim() || `curl exited with ${exitCode}`);
    }
    const parsed = parseHeaderFile(headerSource);
    return {
      ...parsed,
      body: new Uint8Array(stdout),
    };
  } finally {
    await Promise.all([
      rm(headerFile, { force: true }).catch(() => undefined),
      bodyFile ? rm(bodyFile, { force: true }).catch(() => undefined) : Promise.resolve(),
    ]);
  }
}

/**
 * Cloudflare in front of www.themoviedb.org rejects Bun/Node's TLS
 * fingerprint with a challenge. curl's fingerprint is accepted, so the proxy
 * uses a small curl transport. Static assets are cached in memory. When TMDB
 * answers with its proof-of-work gateway page instead, the puzzle is solved,
 * the pass cookie is stored and the request is retried once.
 */
export async function requestTmdb(request: Request, target: string): Promise<UpstreamResult> {
  const method = request.method.toUpperCase();
  const cacheKey = `${method}:${target}`;
  if (method === "GET") {
    const cached = assetCache.get(cacheKey);
    if (cached && Date.now() - cached.at < ASSET_CACHE_TTL) return cached.result;
  }

  const headers = new Headers();
  headers.forEach((value, name) => {
    if (!FORWARD_HEADERS.has(name.toLowerCase())) return;
    headers.set(name, value);
  });
  if (!headers.has("user-agent")) headers.set("user-agent", DEFAULT_UA);
  if (!headers.has("accept")) {
    headers.set("accept", "text/html,application/xhtml+xml,application/xml;q=0.9,*/*;q=0.8");
  }
  const referer = headers.get("referer");
  if (referer) {
    try {
      const url = new URL(referer);
      headers.set("referer", `https://www.themoviedb.org${url.pathname}${url.search}`);
    } catch {
      headers.delete("referer");
    }
  }
  const origin = headers.get("origin");
  if (origin) headers.set("origin", "https://www.themoviedb.org");

  const clientCookie = headers.get("cookie");
  applyCookies(headers, clientCookie);

  let body: Uint8Array | null = null;
  if (!["GET", "HEAD"].includes(method) && request.body) {
    body = new Uint8Array(await new Response(request.body).arrayBuffer());
  }

  const send = async (): Promise<UpstreamResult> => {
    try {
      return await curlRequest(target, method, headers, body);
    } catch (error) {
      logger.warn("TMDB curl transport failed", {
        target,
        error: error instanceof Error ? error.message : String(error),
      });
      // Last resort: Bun fetch. Usually challenged by Cloudflare, but keep a
      // fallback for environments where curl is missing.
      const response = await fetch(target, {
        method,
        headers,
        body: body ? new Blob([body as unknown as BlobPart]) : undefined,
        redirect: "manual",
        signal: AbortSignal.timeout(45_000),
      });
      return {
        status: response.status,
        statusText: response.statusText,
        headers: new Headers(response.headers),
        body: new Uint8Array(await response.arrayBuffer()),
      };
    }
  };

  let result = await send();
  for (let attempt = 0; attempt < 2; attempt++) {
    const page = parseChallenge(result.body);
    if (!page) break;
    rememberCookies(result.headers.getSetCookie());
    const solved = await solveChallengeOnce(
      new URL(target).origin,
      page,
      headers.get("user-agent") ?? DEFAULT_UA,
      target,
    );
    if (!solved) break;
    applyCookies(headers, clientCookie);
    result = await send();
  }

  result.headers.delete("content-encoding");
  result.headers.delete("content-length");
  result.headers.delete("transfer-encoding");
  if (method === "GET") cacheAsset(cacheKey, result);
  return result;
}

export function clearAssetCache(): void {
  assetCache.clear();
  assetCacheBytes = 0;
}

export function clearChallengeCookies(): void {
  cookieJar.clear();
}
