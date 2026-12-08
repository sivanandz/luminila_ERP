import { clsx, type ClassValue } from "clsx"
import { twMerge } from "tailwind-merge"
import { localDayRange, pbBound } from "./analytics-v2/range"

export function cn(...inputs: ClassValue[]) {
  return twMerge(clsx(inputs))
}

/**
 * Bottom inset (px) that floating popups must keep clear so they never sit
 * under a bottom dock (mobile navigation, bulk action bar). Docks opt in with
 * `data-bottom-dock`; their live rects are read, so a wrapped/taller bar is
 * honoured. Returns just the gap when no dock is on screen.
 */
export function getBottomDockInset(gap = 8): number {
  if (typeof window === "undefined") return gap;
  const vh = window.innerHeight;
  let top = vh;
  document.querySelectorAll<HTMLElement>("[data-bottom-dock]").forEach((el) => {
    const rect = el.getBoundingClientRect();
    if (rect.height > 0 && rect.top > vh * 0.4) top = Math.min(top, rect.top);
  });
  return Math.max(gap, Math.round(vh - top) + gap);
}

// Reused deliberately: constructing an Intl formatter costs ~13µs, and these
// run once per rendered price/date cell.
const priceFormatter = new Intl.NumberFormat("en-IN", {
  style: "currency",
  currency: "INR",
  minimumFractionDigits: 0,
  maximumFractionDigits: 2,
});
const priceFormatterWithPaise = new Intl.NumberFormat("en-IN", {
  style: "currency",
  currency: "INR",
  minimumFractionDigits: 2,
  maximumFractionDigits: 2,
});
const dateFormatter = new Intl.DateTimeFormat('en-IN', {
  day: '2-digit',
  month: 'short',
  year: 'numeric',
});

export function formatPrice(price: number): string {
  if (typeof price !== "number" || !Number.isFinite(price)) return "₹0";
  const rounded = Math.round((price + Number.EPSILON) * 100) / 100;
  const hasPaise = Math.abs(rounded - Math.trunc(rounded)) > 0.001;
  return (hasPaise ? priceFormatterWithPaise : priceFormatter).format(rounded);
}

export function formatDate(date?: string | Date | null): string {
  if (!date) return '-';
  try {
    const d = typeof date === 'string' ? new Date(date) : date;
    if (!d || isNaN(d.getTime()) || d.getFullYear() <= 1971) return '-';
    return dateFormatter.format(d);
  } catch {
    return '-';
  }
}

export function safeFormatDate(
  date: string | Date | null | undefined,
  formatter: (d: Date) => string,
  fallback = "—"
): string {
  if (!date) return fallback;
  try {
    const d = typeof date === "string" ? new Date(date) : date;
    if (!d || isNaN(d.getTime()) || d.getFullYear() <= 1971) return fallback;
    return formatter(d);
  } catch {
    return fallback;
  }
}

export function getInitials(name?: string | null, fallbackEmail?: string | null): string {
  const words = String(name ?? "").trim().split(/\s+/).filter(Boolean);
  if (words.length >= 2) {
    const first = Array.from(words[0])[0] ?? "";
    const last = Array.from(words[words.length - 1])[0] ?? "";
    return (first + last).toUpperCase();
  }
  if (words.length === 1) {
    return Array.from(words[0]).slice(0, 2).join("").toUpperCase();
  }
  const emailClean = String(fallbackEmail ?? "").trim();
  if (emailClean) {
    return (Array.from(emailClean)[0] ?? "U").toUpperCase();
  }
  return "U";
}

export function pluralize(count: number, singular: string, plural = `${singular}s`): string {
  const safeCount = Number.isFinite(count) ? count : 0;
  return `${safeCount.toLocaleString("en-IN")} ${safeCount === 1 ? singular : plural}`;
}

export function sanitizeExternalUrl(url?: string | null): string | null {
  const trimmed = String(url ?? "").trim();
  if (!trimmed) return null;
  if (/^(javascript|data|vbscript):/i.test(trimmed)) return null;
  try {
    const candidate = /^https?:\/\//i.test(trimmed) ? trimmed : `https://${trimmed}`;
    const parsed = new URL(candidate);
    if (parsed.protocol !== "http:" && parsed.protocol !== "https:") return null;
    return parsed.toString();
  } catch {
    return null;
  }
}

export function generateId(): string {
  return crypto.randomUUID ? crypto.randomUUID() : Date.now().toString(36) + Math.random().toString(36).substr(2);
}

/**
 * Normalizes picked YYYY-MM-DD bounds for PocketBase datetime filters. Uses
 * LOCAL calendar-day edges (H-22) so a report for "30 Apr" contains exactly
 * the rows printed as 30 Apr, rather than UTC's 00:00–23:59 of that date.
 * Non-date-only values pass through unchanged.
 */
function normalizeDayBound(value: string | undefined, isEnd: boolean): string | undefined {
  if (!value || !/^\d{4}-\d{2}-\d{2}$/.test(value)) return value;
  const { start, end } = localDayRange(value, value);
  return pbBound((isEnd ? end : start).toISOString());
}

export function normalizeDateBounds(startDate?: string, endDate?: string): { start?: string; end?: string } {
  return { start: normalizeDayBound(startDate, false), end: normalizeDayBound(endDate, true) };
}

export function normalizeDateRange(startDate: string, endDate: string): { start: string; end: string } {
  return { start: normalizeDayBound(startDate, false)!, end: normalizeDayBound(endDate, true)! };
}

export function escapeHtml(str: string | number | null | undefined): string {
  if (str === null || str === undefined) return "";
  return String(str)
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;")
    .replace(/'/g, "&#039;");
}
