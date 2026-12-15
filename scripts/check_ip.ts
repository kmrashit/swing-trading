import { networkInterfaces } from "node:os";
import { parseArgs } from "node:util";
import { loadEnvFile } from "./common.ts";
import { httpRequest } from "./http.ts";

const IP_ENDPOINTS = ["https://api.ipify.org", "https://ipv4.icanhazip.com"] as const;

export interface LocalIpInfo {
  interface: string;
  address: string;
}

export interface StaticIpCheckResult {
  ok: boolean;
  status: "MATCH" | "MISMATCH" | "UNCONFIGURED";
  current_ip: string;
  expected_ip: string | null;
  local_ips?: LocalIpInfo[];
}

/** Returns non-internal local IPv4 addresses across active network interfaces. */
export function getLocalIpv4s(): LocalIpInfo[] {
  const nets = networkInterfaces();
  const results: LocalIpInfo[] = [];
  for (const [iface, entries] of Object.entries(nets)) {
    if (!entries) continue;
    for (const entry of entries) {
      const family = String(entry.family);
      if (!entry.internal && (family === "IPv4" || family === "4") && entry.address) {
        results.push({ interface: iface, address: entry.address });
      }
    }
  }
  return results;
}

export function formatLocalIps(localIps: LocalIpInfo[]): string {
  return localIps.length > 0
    ? localIps.map((x) => `${x.address} (${x.interface})`).join(", ")
    : "Unavailable";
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
  const local_ips = getLocalIpv4s();

  if (!configured) {
    return {
      ok: !strict,
      status: "UNCONFIGURED",
      current_ip: current,
      expected_ip: null,
      local_ips,
    };
  }
  if (current === configured) {
    return {
      ok: true,
      status: "MATCH",
      current_ip: current,
      expected_ip: configured,
      local_ips,
    };
  }
  return {
    ok: false,
    status: "MISMATCH",
    current_ip: current,
    expected_ip: configured,
    local_ips,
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
