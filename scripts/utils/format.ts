import { getIstParts } from "../common.ts";

/** Escapes HTML special characters for Telegram HTML parse mode. */
export const escHtml = (s: unknown): string =>
  String(s ?? "")
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;");

/** Formats a number as INR with 2 decimal places (e.g. ₹1234.50). */
export const fmtInr = (n: number): string => `₹${n.toFixed(2)}`;

/** Formats a signed INR delta (e.g. +₹120.00 or -₹45.50). */
export const fmtSignedInr = (n: number): string =>
  `${n >= 0 ? "+" : "-"}₹${Math.abs(n).toFixed(2)}`;

/** Formats a signed percentage (e.g. +3.40% or -1.25%). */
export const fmtSignedPct = (n: number): string =>
  `${n >= 0 ? "+" : ""}${n.toFixed(2)}%`;

/** Formats an ISO/Date timestamp into `YYYY-MM-DD HH:MM:SS IST`. */
export function formatIstDisplay(input?: string | Date | null): string {
  if (input === null || input === undefined || input === "") return "";
  const d = input instanceof Date ? input : new Date(input);
  if (Number.isNaN(d.getTime())) {
    return String(input).replace("T", " ").replace(/\+05:30$/, " IST");
  }
  const p = getIstParts(d);
  return `${p.date} ${p.iso.slice(11, 19)} IST`;
}
