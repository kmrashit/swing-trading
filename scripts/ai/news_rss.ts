import { normalizeNseSymbol } from "../common.ts";
import { httpRequest } from "../http.ts";

function decodeXmlEntities(raw: string): string {
  return raw
    .replace(/<!\[CDATA\[([\s\S]*?)\]\]>/g, "$1")
    .replace(/&amp;/g, "&")
    .replace(/&lt;/g, "<")
    .replace(/&gt;/g, ">")
    .replace(/&quot;/g, '"')
    .replace(/&#39;/g, "'")
    .replace(/\s+/g, " ")
    .trim();
}

/**
 * Fetches recent NSE stock news headlines via Google News RSS (fast, zero-quota).
 * Returns [] on timeout/failure so trading pipelines remain resilient.
 */
export async function fetchStockNewsHeadlines(
  symbol: string,
  limit = 4,
  httpFn: typeof httpRequest = httpRequest
): Promise<string[]> {
  const base = normalizeNseSymbol(symbol).replace(/\.NS$/, "");
  const url =
    `https://news.google.com/rss/search?q=${encodeURIComponent(`${base} NSE stock when:7d`)}` +
    "&hl=en-IN&gl=IN&ceid=IN:en";

  try {
    const resp = await httpFn(url, {
      headers: {
        "User-Agent":
          "Mozilla/5.0 (X11; Linux aarch64) AppleWebKit/537.36 Chrome/131.0.0.0 Safari/537.36",
      },
      timeoutMs: 3500,
    });
    if (!resp.ok) return [];
    const items = [...resp.text.matchAll(/<item>[\s\S]*?<title>([\s\S]*?)<\/title>[\s\S]*?<\/item>/g)];
    return items
      .slice(0, limit)
      .map((m) => decodeXmlEntities(m[1]))
      .filter(Boolean);
  } catch {
    return [];
  }
}
