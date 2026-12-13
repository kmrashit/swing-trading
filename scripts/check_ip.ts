import { parseArgs } from "node:util";
import { loadEnvFile } from "./common.ts";
import { httpRequest } from "./http.ts";

const IP_ENDPOINTS = ["https://api.ipify.org", "https://ipv4.icanhazip.com"] as const;

export interface StaticIpCheckResult {
  ok: boolean;
  status: "MATCH" | "MISMATCH" | "UNCONFIGURED";
  current_ip: string;
  expected_ip: string | null;
}

export async function fetchPublicIpv4(timeoutMs = 5000): Promise<string> {
  let lastErr: unknown = null;
  for (const url of IP_ENDPOINTS) {
    try {
      const resp = await httpRequest(url, {
        headers: { "User-Agent": "agy-swing/1.0" },
        timeoutMs,
      });
      if (!resp.ok) continue;
      const ip = resp.text.trim();
      if (ip) return ip;
    } catch (err) {
      lastErr = err;
    }
  }
  throw new Error(`Failed to determine public IPv4: ${String(lastErr)}`);
}

export async function verifyStaticIp(
  expectedIp?: string,
  strict = false
): Promise<StaticIpCheckResult> {
  loadEnvFile();
  const configured = (expectedIp ?? process.env.ALLOWED_STATIC_IP ?? "").trim();
  const current = await fetchPublicIpv4();

  if (!configured) {
    return {
      ok: !strict,
      status: "UNCONFIGURED",
      current_ip: current,
      expected_ip: null,
    };
  }
  if (current === configured) {
    return {
      ok: true,
      status: "MATCH",
      current_ip: current,
      expected_ip: configured,
    };
  }
  return {
    ok: false,
    status: "MISMATCH",
    current_ip: current,
    expected_ip: configured,
  };
}

if (import.meta.main) {
  const { values } = parseArgs({
    options: {
      expected: { type: "string" },
      strict: { type: "boolean", default: false },
    },
  });

  try {
    const result = await verifyStaticIp(values.expected, values.strict);
    console.log(JSON.stringify(result, null, 2));
    process.exit(result.ok ? 0 : 1);
  } catch (err) {
    console.log(
      JSON.stringify({ ok: false, status: "ERROR", error: String(err) }, null, 2)
    );
    process.exit(1);
  }
}
