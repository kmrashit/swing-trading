import http from "node:http";
import https from "node:https";

export interface HttpResponse {
  ok: boolean;
  status: number;
  text: string;
}

/**
 * IPv4-forced HTTP/HTTPS request helper using node:http/node:https (family: 4).
 * Required on Android/Termux Ubuntu chroot where dual-stack fetch() hangs on IPv6.
 */
export function httpRequest(
  url: string,
  options?: {
    method?: "GET" | "POST";
    headers?: Record<string, string>;
    body?: string;
    timeoutMs?: number;
  }
): Promise<HttpResponse> {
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
          const text = Buffer.concat(chunks).toString("utf-8");
          resolve({
            ok: status >= 200 && status < 300,
            status,
            text,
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
