import http from "node:http";
import https from "node:https";

export interface HttpResponse {
  ok: boolean;
  status: number;
  text: string;
}

export interface HttpBufferResponse {
  ok: boolean;
  status: number;
  buffer: Buffer;
}

/**
 * IPv4-forced HTTP/HTTPS request helper returning raw Buffer using node:http/node:https (family: 4).
 * Required on Android/Termux Ubuntu chroot where dual-stack fetch() hangs on IPv6.
 */
export function httpRequestBuffer(
  url: string,
  options?: {
    method?: "GET" | "POST";
    headers?: Record<string, string>;
    body?: string;
    timeoutMs?: number;
  }
): Promise<HttpBufferResponse> {
  return new Promise((resolve, reject) => {
    const parsed = new URL(url);
    const mod = parsed.protocol === "http:" ? http : https;
    const timeoutMs = options?.timeoutMs ?? 10_000;
    const headers: Record<string, string> = {
      ...(options?.headers ?? {}),
    };
    if (options?.body !== undefined && !headers["Content-Length"]) {
      headers["Content-Length"] = String(Buffer.byteLength(options.body));
    }

    const req = mod.request(
      parsed,
      {
        method: options?.method ?? "GET",
        family: 4,
        headers,
        timeout: timeoutMs,
      },
      (res) => {
        const chunks: Buffer[] = [];
        res.on("data", (chunk: Buffer) => chunks.push(chunk));
        res.on("end", () => {
          const status = res.statusCode ?? 0;
          resolve({
            ok: status >= 200 && status < 300,
            status,
            buffer: Buffer.concat(chunks),
          });
        });
      }
    );

    req.on("timeout", () => {
      req.destroy(new Error(`HTTP timeout after ${timeoutMs}ms: ${url}`));
    });
    req.on("error", (err) => reject(err));

    if (options?.body !== undefined) {
      req.write(options.body);
    }
    req.end();
  });
}

/**
 * IPv4-forced HTTP/HTTPS request helper returning UTF-8 text.
 */
export async function httpRequest(
  url: string,
  options?: {
    method?: "GET" | "POST";
    headers?: Record<string, string>;
    body?: string;
    timeoutMs?: number;
  }
): Promise<HttpResponse> {
  const resp = await httpRequestBuffer(url, options);
  return {
    ok: resp.ok,
    status: resp.status,
    text: resp.buffer.toString("utf-8"),
  };
}

const YAHOO_HOSTS = [
  "https://query1.finance.yahoo.com",
  "https://query2.finance.yahoo.com",
] as const;

export async function fetchYahooChartJson<T = Record<string, unknown>>(
  symbol: string,
  query: string,
  timeoutMs = 10_000
): Promise<T> {
  let lastStatus = 0;
  let lastErr: unknown = null;

  for (let attempt = 0; attempt < YAHOO_HOSTS.length; attempt++) {
    const host = YAHOO_HOSTS[attempt];
    const url = `${host}/v8/finance/chart/${encodeURIComponent(symbol)}?${query}`;
    try {
      const resp = await httpRequest(url, {
        headers: {
          "User-Agent":
            "Mozilla/5.0 (X11; Linux aarch64) AppleWebKit/537.36 Chrome/131.0.0.0 Safari/537.36",
        },
        timeoutMs,
      });
      if (resp.ok) {
        return JSON.parse(resp.text) as T;
      }
      lastStatus = resp.status;
      if (resp.status === 429) {
        await Bun.sleep(300 * (attempt + 1));
        continue;
      }
      if (resp.status === 404) {
        throw new Error(`HTTP 404 for ${symbol}`);
      }
    } catch (err) {
      lastErr = err;
      if (String(err).includes("HTTP 404")) throw err;
    }
  }

  throw new Error(
    lastStatus ? `HTTP ${lastStatus} for ${symbol}` : `Request failed for ${symbol}: ${String(lastErr)}`
  );
}
