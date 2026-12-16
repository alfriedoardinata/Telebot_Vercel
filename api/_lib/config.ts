export const BOT_TOKEN = process.env.BOT_TOKEN || "";
export const WEBHOOK_SECRET = (process.env.WEBHOOK_SECRET || "").trim();
export const SUPABASE_URL = process.env.SUPABASE_URL || "";
export const SUPABASE_KEY = process.env.SUPABASE_KEY || "";

export const ADMIN_ID = Number(process.env.ADMIN_ID || "1294259168");
export const ADMIN_USERNAME = (process.env.ADMIN_USERNAME || "Alfriedo01").replace(/^@/, "");
export const ADMIN_URL = `https://t.me/${ADMIN_USERNAME}`;

export const MIN_QRIS_AMOUNT = 2000;
export const MAX_QRIS_AMOUNT = 10000000;
export const QRIS_EXPIRE_MINUTES = 20;

export function isAdmin(userId?: number): boolean {
  return typeof userId === "number" && userId === ADMIN_ID;
}

export function formatRupiah(amount: number): string {
  return `Rp ${Number(amount || 0).toLocaleString("id-ID")}`;
}

export function escapeHtml(text: string): string {
  return text
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;");
}

export function formatWib(isoOrDate?: string | Date | null): string {
  if (!isoOrDate) return "-";
  const d = typeof isoOrDate === "string" ? new Date(isoOrDate) : isoOrDate;
  if (Number.isNaN(d.getTime())) return "-";
  return (
    new Intl.DateTimeFormat("id-ID", {
      timeZone: "Asia/Jakarta",
      day: "2-digit",
      month: "short",
      year: "numeric",
      hour: "2-digit",
      minute: "2-digit",
      hour12: false,
    }).format(d) + " WIB"
  );
}
