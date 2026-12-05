/**
 * Mengekstrak userid / SPC_U dari baris cookie Shopee (100% offline, tidak menyentuh server Shopee).
 * Jika ditemukan dan baris belum memiliki prefix `... | `, otomatis diformat menjadi `userid | cookie`.
 * Jika baris bukan cookie Shopee (tidak ada userid/SPC_U), dikembalikan apa adanya.
 */
export function extractShopeeUserId(line: string): string | null {
  const useridMatch = line.match(/(?:^|[;\s|])userid=([0-9A-Za-z][0-9A-Za-z_.-]*)/i);
  if (useridMatch && useridMatch[1] !== "0") return useridMatch[1].trim();
  const spcUMatch = line.match(/(?:^|[;\s|])SPC_U=([0-9A-Za-z][0-9A-Za-z_.-]*)/i);
  if (spcUMatch && spcUMatch[1] !== "0") return spcUMatch[1].trim();
  return null;
}

export function formatSingleCookieLine(rawLine: string): { line: string; userId: string | null } {
  const trimmed = rawLine.trim();
  if (!trimmed) return { line: "", userId: null };

  const userId = extractShopeeUserId(trimmed);
  if (!userId) {
    return { line: trimmed, userId: null };
  }

  // Cek apakah sudah memiliki prefix sebelum tanda "|" di bagian awal (mis. "13805530635 | csrftoken=...")
  const pipeIdx = trimmed.indexOf("|");
  if (pipeIdx > 0 && pipeIdx <= 64) {
    const beforePipe = trimmed.slice(0, pipeIdx).trim();
    // Jika sebelum "|" tidak mengandung "=", berarti sudah merupakan label/userid prefix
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

export function summarizeUserIds(userIds: string[], maxDisplay = 10): string {
  if (userIds.length === 0) return "";
  const shown = userIds.slice(0, maxDisplay).map((u) => `<code>${u}</code>`).join(", ");
  const extra = userIds.length > maxDisplay ? ` <i>(+${userIds.length - maxDisplay} lainnya)</i>` : "";
  return `\n🆔 <b>UserID Terdeteksi (${userIds.length}):</b> ${shown}${extra}`;
}
