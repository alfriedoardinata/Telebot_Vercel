import dns from "node:dns";
import { escapeHtml } from "./config.js";

if (typeof dns.setDefaultResultOrder === "function") {
  dns.setDefaultResultOrder("ipv4first");
}

const SHOPEE_ACCOUNT_INFO_URL = "https://mall.shopee.co.id/api/v4/account/basic/get_account_info";
const SHOPEE_NATIVE_UA =
  "Android app Shopee appver=38130 app_type=1 platform=native_android os_ver=30";
const SHOPEE_NATIVE_HEADERS: Record<string, string> = {
  accept: "application/json",
  "user-agent": SHOPEE_NATIVE_UA,
  "x-api-source": "rn",
  "x-sap-type": "2",
  "x-shopee-client-timezone": "Asia/Jakarta",
  "x-requested-with": "XMLHttpRequest",
};

export interface ShopeeAccountFetchResult {
  state: "OK" | "DEAD" | "FALLBACK";
  http: number;
  userid: string;
  username: string;
  phone: string;
  phoneVerified: boolean;
  reason: string;
}

export interface EnrichedAccountMeta {
  username: string;
  phone: string;
  userId: string | null;
}

export interface EnrichStockResult {
  formattedLines: string[];
  extractedUserIds: string[];
  enrichedAccounts: EnrichedAccountMeta[];
  enrichedOkCount: number;
  withPhoneCount: number;
  withoutPhoneCount: number;
  fallbackCount: number;
  nonShopeeCount: number;
  skippedDead: Array<{ label: string; reason: string }>;
  timedOutBudget: boolean;
}

export interface ParsedStockLine {
  username: string | null;
  phone: string | null;
  userId: string | null;
  cookie: string;
  isShopeeCookie: boolean;
}

/**
 * Mengekstrak userid / SPC_U dari baris cookie Shopee (100% offline).
 */
export function extractShopeeUserId(line: string): string | null {
  const useridMatch = line.match(/(?:^|[;\s|])userid=([0-9A-Za-z][0-9A-Za-z_.-]*)/i);
  if (useridMatch && useridMatch[1] !== "0") return useridMatch[1].trim();
  const spcUMatch = line.match(/(?:^|[;\s|])SPC_U=([0-9A-Za-z][0-9A-Za-z_.-]*)/i);
  if (spcUMatch && spcUMatch[1] !== "0") return spcUMatch[1].trim();
  return null;
}

function extractShopeeCsrf(cookie: string): string {
  const m = cookie.match(/(?:^|[;\s])csrftoken=([^;\s]+)/i);
  return m ? m[1].trim() : "";
}

export function looksLikeShopeeCookie(line: string): boolean {
  return /(?:^|[;\s|])(?:SPC_ST|SPC_EC|SPC_U|SPC_SI|userid)=/i.test(line);
}

/**
 * Mengambil bagian cookie mentah dari baris stok (baik cookie murni, `userid | cookie`, maupun `username | hp | cookie`).
 */
export function extractRawCookieFromLine(rawLine: string): string {
  const trimmed = String(rawLine || "").trim();
  if (!trimmed) return "";
  if (!trimmed.includes("|")) return trimmed;

  const parts = trimmed.split("|").map((p) => p.trim());
  const cookieIdx = parts.findIndex((p) => p.includes("=") && looksLikeShopeeCookie(p));
  if (cookieIdx >= 0) {
    return parts.slice(cookieIdx).join(" | ").trim();
  }
  return trimmed;
}

/**
 * Mem-parsing baris stok yang sudah tersimpan:
 * - `username | no_hp | cookie`
 * - `userid | cookie`
 * - `cookie` mentah
 */
export function parseFormattedStockLine(rawLine: string): ParsedStockLine {
  const trimmed = String(rawLine || "").trim();
  const isShopeeCookie = looksLikeShopeeCookie(trimmed);
  const userId = extractShopeeUserId(trimmed);

  if (!trimmed.includes("|")) {
    return {
      username: null,
      phone: null,
      userId,
      cookie: trimmed,
      isShopeeCookie,
    };
  }

  const parts = trimmed.split("|").map((p) => p.trim());
  if (parts.length >= 3 && !parts[0].includes("=") && !parts[1].includes("=") && parts[2].includes("=")) {
    return {
      username: parts[0] || null,
      phone: parts[1] || null,
      userId,
      cookie: parts.slice(2).join(" | ").trim(),
      isShopeeCookie,
    };
  }

  if (parts.length >= 2 && !parts[0].includes("=") && parts[1].includes("=")) {
    return {
      username: parts[0] || null,
      phone: null,
      userId,
      cookie: parts.slice(1).join(" | ").trim(),
      isShopeeCookie,
    };
  }

  return {
    username: null,
    phone: null,
    userId,
    cookie: trimmed,
    isShopeeCookie,
  };
}

/**
 * Cek profil akun Shopee secara native (username asli & nomor HP) via endpoint:
 * GET https://mall.shopee.co.id/api/v4/account/basic/get_account_info
 *
 * Membedakan secara tegas:
 * - DEAD     : error=19 ("failed to authenticate") -> benar-benar cookie mati / akun F02
 * - FALLBACK : HTTP 403/418/429/5xx atau timeout -> kemungkinan IP limit/gangguan jaringan (jangan dibuang)
 */
export async function fetchShopeeAccountInfo(
  rawCookie: string,
  timeoutMs = 6500
): Promise<ShopeeAccountFetchResult> {
  const cookie = String(rawCookie || "").trim();
  if (!cookie) {
    return {
      state: "FALLBACK",
      http: 0,
      userid: "",
      username: "",
      phone: "",
      phoneVerified: false,
      reason: "Cookie kosong",
    };
  }

  const headers: Record<string, string> = {
    ...SHOPEE_NATIVE_HEADERS,
    cookie,
  };
  const csrf = extractShopeeCsrf(cookie);
  if (csrf) headers["x-csrftoken"] = csrf;

  try {
    const resp = await fetch(SHOPEE_ACCOUNT_INFO_URL, {
      method: "GET",
      headers,
      signal: AbortSignal.timeout(Math.max(3000, timeoutMs)),
    });

    const text = await resp.text();
    let payload: any = null;
    try {
      payload = text ? JSON.parse(text) : null;
    } catch {
      payload = null;
    }

    if (payload && typeof payload === "object") {
      const errCode = Number(payload.error);
      const errMsg = String(payload.error_msg || "").trim();

      if (errCode === 19 || /failed\s+to\s+authenticate/i.test(errMsg)) {
        return {
          state: "DEAD",
          http: resp.status,
          userid: "",
          username: "",
          phone: "",
          phoneVerified: false,
          reason: `Cookie mati / Banned F02 (error=${errCode || 19})`,
        };
      }

      if (resp.status === 200 && errCode === 0 && payload.data && typeof payload.data === "object") {
        const d = payload.data;
        return {
          state: "OK",
          http: resp.status,
          userid: d.userid ? String(d.userid) : "",
          username: String(d.username || d.nickname || "").trim(),
          phone: String(d.phone || "").trim(),
          phoneVerified: Boolean(d.phone_verified),
          reason: "OK",
        };
      }
    }

    if (resp.status === 401) {
      return {
        state: "DEAD",
        http: 401,
        userid: "",
        username: "",
        phone: "",
        phoneVerified: false,
        reason: "Sesi tidak valid / Unauthorized (HTTP 401)",
      };
    }

    // 403 / 418 / 429 / 5xx bisa berupa pembatasan IP server Vercel -> fallback aman agar stok tidak hilang
    return {
      state: "FALLBACK",
      http: resp.status,
      userid: "",
      username: "",
      phone: "",
      phoneVerified: false,
      reason: `HTTP ${resp.status}`,
    };
  } catch (err: any) {
    return {
      state: "FALLBACK",
      http: 0,
      userid: "",
      username: "",
      phone: "",
      phoneVerified: false,
      reason: err?.name === "TimeoutError" ? "Timeout" : String(err?.message || "Network error"),
    };
  }
}

export function formatSingleCookieLine(rawLine: string): { line: string; userId: string | null } {
  const trimmed = rawLine.trim();
  if (!trimmed) return { line: "", userId: null };

  const userId = extractShopeeUserId(trimmed);
  if (!userId) {
    return { line: trimmed, userId: null };
  }

  const pipeIdx = trimmed.indexOf("|");
  if (pipeIdx > 0 && pipeIdx <= 64) {
    const beforePipe = trimmed.slice(0, pipeIdx).trim();
    if (beforePipe.length > 0 && !beforePipe.includes("=")) {
      const afterPipe = trimmed.slice(pipeIdx + 1).trim();
      return { line: `${beforePipe} | ${afterPipe}`, userId };
    }
  }

  return { line: `${userId} | ${trimmed}`, userId };
}

export function formatCookieStockLines(rawLines: string[]): {
  formattedLines: string[];
  extractedUserIds: string[];
} {
  const formattedLines: string[] = [];
  const extractedUserIds: string[] = [];

  for (const raw of rawLines) {
    const { line, userId } = formatSingleCookieLine(raw);
    if (!line) continue;
    formattedLines.push(line);
    if (userId) extractedUserIds.push(userId);
  }

  return { formattedLines, extractedUserIds };
}

/**
 * Memperkaya baris cookie Shopee secara paralel saat restok / kirim garansi:
 * - Cookie Shopee -> cek API native -> format `username | no_hp | cookie` (atau `TANPA_HP` jika belum ada HP).
 * - Cookie mati / Banned F02 (`error=19`) -> otomatis dilewati (`skipDead = true`) dan dilaporkan ke Admin.
 * - Jika timeout/rate-limit/habis budget waktu Vercel -> fallback aman ke `userid | cookie`.
 * - Baris non-Shopee -> disimpan apa adanya tanpa menyentuh server Shopee.
 */
export async function enrichCookieStockLines(
  rawLines: string[],
  options: {
    concurrency?: number;
    timeoutMs?: number;
    maxTotalMs?: number;
    skipDead?: boolean;
  } = {}
): Promise<EnrichStockResult> {
  const concurrency = Math.max(1, Math.min(10, Number(options.concurrency || 6)));
  const timeoutMs = Math.max(3000, Number(options.timeoutMs || 6500));
  const maxTotalMs = Math.max(10000, Number(options.maxTotalMs || 42000));
  const skipDead = options.skipDead !== false;
  const startedAt = Date.now();

  const cleaned = rawLines.map((l) => String(l || "").trim()).filter(Boolean);

  type SlotOutcome = {
    formattedLine: string | null;
    userId: string | null;
    account: EnrichedAccountMeta | null;
    kind: "ENRICHED" | "PREFORMATTED" | "FALLBACK" | "NON_SHOPEE" | "DEAD";
    deadEntry?: { label: string; reason: string };
  };

  const outcomes: Array<SlotOutcome | null> = new Array(cleaned.length).fill(null);
  const toCheckIndices: number[] = [];

  for (let i = 0; i < cleaned.length; i++) {
    const line = cleaned[i];
    if (!looksLikeShopeeCookie(line)) {
      outcomes[i] = {
        formattedLine: line,
        userId: null,
        account: null,
        kind: "NON_SHOPEE",
      };
      continue;
    }

    // Jika baris sudah berformat lengkap `username | no_hp | cookie`, tidak perlu hit API lagi
    const parsed = parseFormattedStockLine(line);
    if (parsed.username && parsed.phone && parsed.cookie) {
      outcomes[i] = {
        formattedLine: `${parsed.username} | ${parsed.phone} | ${parsed.cookie}`,
        userId: parsed.userId,
        account: {
          username: parsed.username,
          phone: parsed.phone,
          userId: parsed.userId,
        },
        kind: "PREFORMATTED",
      };
      continue;
    }

    toCheckIndices.push(i);
  }

  let cursor = 0;
  let timedOutBudget = false;

  const worker = async () => {
    while (true) {
      const idxPos = cursor++;
      if (idxPos >= toCheckIndices.length) break;

      const lineIdx = toCheckIndices[idxPos];
      const originalLine = cleaned[lineIdx];
      const rawCookie = extractRawCookieFromLine(originalLine);
      const fallbackUid = extractShopeeUserId(rawCookie);

      if (Date.now() - startedAt >= maxTotalMs) {
        timedOutBudget = true;
        const fb = formatSingleCookieLine(rawCookie);
        outcomes[lineIdx] = {
          formattedLine: fb.line,
          userId: fb.userId,
          account: null,
          kind: "FALLBACK",
        };
        continue;
      }

      const info = await fetchShopeeAccountInfo(rawCookie, timeoutMs);

      if (info.state === "OK") {
        const finalUser = info.username || info.userid || fallbackUid || "UNKNOWN";
        const finalPhone = info.phone || "TANPA_HP";
        const resolvedUid = info.userid || fallbackUid;
        outcomes[lineIdx] = {
          formattedLine: `${finalUser} | ${finalPhone} | ${rawCookie}`,
          userId: resolvedUid,
          account: {
            username: finalUser,
            phone: finalPhone,
            userId: resolvedUid,
          },
          kind: "ENRICHED",
        };
        continue;
      }

      if (info.state === "DEAD" && skipDead) {
        const label = fallbackUid ? `UID ${fallbackUid}` : `Baris #${lineIdx + 1}`;
        outcomes[lineIdx] = {
          formattedLine: null,
          userId: null,
          account: null,
          kind: "DEAD",
          deadEntry: { label, reason: info.reason },
        };
        continue;
      }

      const fb = formatSingleCookieLine(rawCookie);
      outcomes[lineIdx] = {
        formattedLine: fb.line,
        userId: fb.userId,
        account: null,
        kind: "FALLBACK",
      };
    }
  };

  if (toCheckIndices.length > 0) {
    const workers = Array.from({ length: Math.min(concurrency, toCheckIndices.length) }, () => worker());
    await Promise.all(workers);
  }

  const formattedLines: string[] = [];
  const extractedUserIds: string[] = [];
  const enrichedAccounts: EnrichedAccountMeta[] = [];
  const skippedDead: Array<{ label: string; reason: string }> = [];
  let enrichedOkCount = 0;
  let withPhoneCount = 0;
  let withoutPhoneCount = 0;
  let fallbackCount = 0;
  let nonShopeeCount = 0;

  for (const out of outcomes) {
    if (!out) continue;
    if (out.kind === "DEAD") {
      if (out.deadEntry) skippedDead.push(out.deadEntry);
      continue;
    }
    if (out.formattedLine) formattedLines.push(out.formattedLine);
    if (out.userId) extractedUserIds.push(out.userId);

    if (out.kind === "ENRICHED" || out.kind === "PREFORMATTED") {
      enrichedOkCount++;
      if (out.account) {
        enrichedAccounts.push(out.account);
        if (out.account.phone && out.account.phone !== "TANPA_HP" && out.account.phone !== "-") {
          withPhoneCount++;
        } else {
          withoutPhoneCount++;
        }
      }
    } else if (out.kind === "FALLBACK") {
      fallbackCount++;
    } else if (out.kind === "NON_SHOPEE") {
      nonShopeeCount++;
    }
  }

  return {
    formattedLines,
    extractedUserIds,
    enrichedAccounts,
    enrichedOkCount,
    withPhoneCount,
    withoutPhoneCount,
    fallbackCount,
    nonShopeeCount,
    skippedDead,
    timedOutBudget,
  };
}

export function summarizeUserIds(userIds: string[], maxDisplay = 10): string {
  if (userIds.length === 0) return "";
  const shown = userIds.slice(0, maxDisplay).map((u) => `<code>${escapeHtml(u)}</code>`).join(", ");
  const extra = userIds.length > maxDisplay ? ` <i>(+${userIds.length - maxDisplay} lainnya)</i>` : "";
  return `\n🆔 <b>UserID Terdeteksi (${userIds.length}):</b> ${shown}${extra}`;
}

/**
 * Ringkasan hasil pengecekan otomatis Shopee untuk pesan konfirmasi Admin.
 */
export function summarizeEnrichResult(res: EnrichStockResult, maxDisplay = 8): string {
  const lines: string[] = [];

  if (res.enrichedOkCount > 0) {
    lines.push(
      `\n🔍 <b>Cek Akun Shopee OK:</b> ${res.enrichedOkCount} akun (📱 ${res.withPhoneCount} ada HP • 📵 ${res.withoutPhoneCount} tanpa HP)`
    );
    const preview = res.enrichedAccounts
      .slice(0, maxDisplay)
      .map((a) => {
        const hp =
          a.phone && a.phone !== "TANPA_HP" && a.phone !== "-"
            ? `📱 <code>${escapeHtml(a.phone)}</code>`
            : "📵 <i>Tanpa HP</i>";
        return `• <code>${escapeHtml(a.username)}</code> — ${hp}`;
      })
      .join("\n");
    const extra =
      res.enrichedAccounts.length > maxDisplay
        ? `\n<i>(+${res.enrichedAccounts.length - maxDisplay} akun lainnya)</i>`
        : "";
    lines.push(`${preview}${extra}`);
  }

  if (res.skippedDead.length > 0) {
    const deadPreview = res.skippedDead
      .slice(0, maxDisplay)
      .map((d) => `<code>${escapeHtml(d.label)}</code>`)
      .join(", ");
    const extraDead =
      res.skippedDead.length > maxDisplay
        ? ` <i>(+${res.skippedDead.length - maxDisplay} lainnya)</i>`
        : "";
    lines.push(
      `\n⛔ <b>Dilewati — Cookie Mati / F02 (${res.skippedDead.length}):</b> ${deadPreview}${extraDead}`
    );
  }

  if (res.fallbackCount > 0) {
    const note = res.timedOutBudget
      ? "batas waktu Vercel 42 dtk tercapai"
      : "timeout/limit Shopee";
    lines.push(
      `\n⚠️ <b>Fallback UserID (${res.fallbackCount}):</b> tetap masuk stok dengan format <code>userid | cookie</code> <i>(${note})</i>`
    );
  }

  if (res.enrichedOkCount === 0 && res.extractedUserIds.length > 0) {
    lines.push(summarizeUserIds(res.extractedUserIds));
  }

  return lines.join("\n");
}

/**
 * Ringkasan username & nomor HP untuk ditampilkan di caption struk pembeli (khusus pembelian <= maxItems).
 */
export function buildBuyerAccountSummaryHtml(rawLines: string[], maxItems = 5): string {
  if (!rawLines || rawLines.length === 0 || rawLines.length > maxItems) return "";

  const rows: string[] = [];
  for (let i = 0; i < rawLines.length; i++) {
    const parsed = parseFormattedStockLine(rawLines[i]);
    if (!parsed.username && !parsed.phone) continue;

    const userPart = parsed.username ? `<code>${escapeHtml(parsed.username)}</code>` : "-";
    const hasPhone =
      Boolean(parsed.phone) && parsed.phone !== "TANPA_HP" && parsed.phone !== "-";
    const phonePart = hasPhone
      ? `📱 <code>${escapeHtml(parsed.phone!)}</code>`
      : parsed.phone === "TANPA_HP"
        ? "📵 <i>Tanpa HP</i>"
        : "";

    rows.push(
      phonePart ? `${i + 1}. ${userPart} • ${phonePart}` : `${i + 1}. ${userPart}`
    );
  }

  if (rows.length === 0) return "";
  return `👤 <b>Info Akun:</b>\n${rows.join("\n")}\n`;
}
