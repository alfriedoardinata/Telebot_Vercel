import dns from "node:dns";
import crypto from "node:crypto";
import QRCode from "qrcode";

if (typeof dns.setDefaultResultOrder === "function") {
  dns.setDefaultResultOrder("ipv4first");
}

const CASHI_BASE_URL = "https://cashi.id";
export const CASHI_EXPIRES_IN_MS = 20 * 60 * 1000; // 20 menit sesuai Cashi.id

export interface CashiPayment {
  orderId: string;
  paymentId: string;
  baseAmount: number;
  totalAmount: number;
  feeAndUnique: number;
  qrBuffer: Buffer;
  qrString: string | null;
  paymentUrl: string | null;
  expiresInMs: number;
  expiredAt: string;
  raw: any;
}

export interface CashiStatusResult {
  orderId: string;
  status: string;
  isPaid: boolean;
  isExpiredOrFailed: boolean;
  amount: number;
  raw: any;
}

export interface CashiWebhookResult {
  valid: boolean;
  reason?: string;
  isTest?: boolean;
  isPaid?: boolean;
  orderId?: string;
  status?: string;
  amount?: number;
  raw?: any;
}

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

function getApiKey(override?: string): string {
  const key = (override || process.env.CASHI_API_KEY || "").trim();
  if (!key) throw new Error("CASHI_API_KEY belum diatur di Environment Variables");
  return key;
}

function getWebhookKey(override?: string): string {
  const key = (override || process.env.CASHI_WEBHOOK_KEY || "").trim();
  if (!key) throw new Error("CASHI_WEBHOOK_KEY belum diatur di Environment Variables");
  return key;
}

async function fetchWithRetry(
  url: string,
  options: RequestInit = {},
  { retries = 2, timeoutMs = 20000 } = {}
): Promise<Response> {
  let lastErr: any;
  for (let attempt = 0; attempt <= retries; attempt++) {
    try {
      return await fetch(url, {
        ...options,
        signal: AbortSignal.timeout(timeoutMs),
      });
    } catch (err) {
      lastErr = err;
      if (attempt < retries) await sleep(1000 * (attempt + 1));
    }
  }
  const cause =
    lastErr?.cause?.code || lastErr?.cause?.message || lastErr?.message || "Network Error";
  throw new Error(`Koneksi gateway QRIS gagal (${cause})`);
}

function findValueByPattern(
  obj: any,
  predicate: (val: string | number, key: string) => boolean,
  depth = 0
): string | number | null {
  if (!obj || depth > 4) return null;
  if (typeof obj === "string" || typeof obj === "number") {
    return predicate(obj, "") ? obj : null;
  }
  if (Array.isArray(obj)) {
    for (const item of obj) {
      const found = findValueByPattern(item, predicate, depth + 1);
      if (found !== null) return found;
    }
    return null;
  }
  if (typeof obj === "object") {
    for (const [k, v] of Object.entries(obj)) {
      if ((typeof v === "string" || typeof v === "number") && predicate(v, k)) return v;
    }
    for (const v of Object.values(obj)) {
      const found = findValueByPattern(v, predicate, depth + 1);
      if (found !== null) return found;
    }
  }
  return null;
}

/**
 * Buat tagihan QRIS Cashi.id (Batas waktu 20 menit, min Rp 2.000, max Rp 10.000.000)
 */
export async function createCashiPayment({
  amount,
  orderId = `INV-${Date.now()}`,
  passFeeToBuyer = true,
  feePercent = 0.7,
  apiKey,
}: {
  amount: number;
  orderId?: string;
  passFeeToBuyer?: boolean;
  feePercent?: number;
  apiKey?: string;
}): Promise<CashiPayment> {
  const resolvedApiKey = getApiKey(apiKey);
  const baseAmount = Math.round(Number(amount));
  if (!Number.isSafeInteger(baseAmount) || baseAmount < 2000 || baseAmount > 10000000) {
    throw new Error("Nominal transaksi harus antara Rp 2.000 s/d Rp 10.000.000");
  }

  const rate = Number(feePercent) / 100;
  const requestAmount =
    passFeeToBuyer && rate > 0 && rate < 1 ? Math.ceil(baseAmount / (1 - rate)) : baseAmount;

  const res = await fetchWithRetry(`${CASHI_BASE_URL}/api/create-order`, {
    method: "POST",
    headers: {
      "x-api-key": resolvedApiKey,
      "Content-Type": "application/json",
      Accept: "application/json",
      "User-Agent": "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36",
    },
    body: JSON.stringify({
      amount: requestAmount,
      order_id: String(orderId),
    }),
  });

  const text = await res.text();
  let json: any;
  try {
    json = text ? JSON.parse(text) : {};
  } catch {
    throw new Error(`Respon gateway QRIS tidak valid (HTTP ${res.status})`);
  }

  if (!res.ok || json?.success === false) {
    throw new Error(json?.message || json?.error || `HTTP ${res.status}`);
  }

  const root = json?.data && typeof json.data === "object" ? json.data : json;
  const rawTotal =
    root.total_amount ??
    root.totalAmount ??
    root.pay_amount ??
    root.amount ??
    json.total_amount ??
    json.amount ??
    requestAmount;
  const totalAmount = Number(rawTotal) > 0 ? Number(rawTotal) : requestAmount;

  const qrString = findValueByPattern(
    json,
    (val) => typeof val === "string" && val.trim().startsWith("000201")
  );
  const qrImageSrc = findValueByPattern(
    json,
    (val, key) =>
      typeof val === "string" &&
      (val.startsWith("data:image/") ||
        (/^https?:\/\//i.test(val) &&
          /(qr|qris|barcode|image|\.png|\.jpg|\.webp)/i.test(`${key} ${val}`)))
  );
  const paymentUrl = findValueByPattern(
    json,
    (val, key) =>
      typeof val === "string" &&
      /^https?:\/\//i.test(val) &&
      !/(qr|qris|barcode|image|\.png|\.jpg|\.webp)/i.test(`${key} ${val}`)
  );

  let qrBuffer: Buffer | null = null;
  if (typeof qrString === "string") {
    qrBuffer = await QRCode.toBuffer(qrString.trim(), { width: 400, margin: 2 });
  } else if (typeof qrImageSrc === "string") {
    if (qrImageSrc.startsWith("data:image/")) {
      qrBuffer = Buffer.from(qrImageSrc.split(",")[1] || "", "base64");
    } else {
      const imgRes = await fetchWithRetry(qrImageSrc, {}, { retries: 1, timeoutMs: 15000 });
      if (!imgRes.ok) throw new Error(`Gagal mengunduh gambar QRIS (${imgRes.status})`);
      qrBuffer = Buffer.from(await imgRes.arrayBuffer());
    }
  } else if (typeof paymentUrl === "string") {
    qrBuffer = await QRCode.toBuffer(paymentUrl.trim(), { width: 400, margin: 2 });
  } else {
    throw new Error("Data QRIS tidak ditemukan pada respon gateway");
  }

  const resolvedOrderId = String(root.order_id || orderId);
  const expiredAt = new Date(Date.now() + CASHI_EXPIRES_IN_MS).toISOString();

  return {
    orderId: resolvedOrderId,
    paymentId: resolvedOrderId,
    baseAmount,
    totalAmount,
    feeAndUnique: Math.max(0, totalAmount - baseAmount),
    qrBuffer,
    qrString: typeof qrString === "string" ? qrString : null,
    paymentUrl: typeof paymentUrl === "string" ? paymentUrl : null,
    expiresInMs: CASHI_EXPIRES_IN_MS,
    expiredAt,
    raw: json,
  };
}

/**
 * Cek status pembayaran berdasarkan orderId (Polling tombol Cek Status)
 */
export async function checkCashiStatus(
  orderId: string,
  { apiKey, timeoutMs = 15000 }: { apiKey?: string; timeoutMs?: number } = {}
): Promise<CashiStatusResult> {
  const resolvedApiKey = getApiKey(apiKey);
  const res = await fetchWithRetry(
    `${CASHI_BASE_URL}/api/check-status/${encodeURIComponent(String(orderId))}`,
    {
      method: "GET",
      headers: {
        "x-api-key": resolvedApiKey,
        Accept: "application/json",
        "User-Agent": "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36",
      },
    },
    { retries: 1, timeoutMs }
  );

  const text = await res.text();
  let json: any;
  try {
    json = text ? JSON.parse(text) : {};
  } catch {
    throw new Error(`Respon status gateway tidak valid (HTTP ${res.status})`);
  }

  const status = String(json?.status || json?.data?.status || "PENDING")
    .trim()
    .toUpperCase();

  return {
    orderId: String(json?.order_id || json?.data?.order_id || orderId),
    status,
    isPaid: ["SETTLED", "PAID", "SUCCESS", "COMPLETED"].includes(status),
    isExpiredOrFailed: ["EXPIRED", "FAILED", "CANCELLED", "CANCELED", "VOID"].includes(status),
    amount: Number(json?.amount || json?.data?.amount || 0),
    raw: json,
  };
}

/**
 * Verifikasi Webhook Callback dari Cashi.id (HMAC-SHA256)
 */
export function verifyCashiWebhook(
  body: string | Record<string, any>,
  signatureHeader?: string | string[],
  webhookKey?: string
): CashiWebhookResult {
  const rawSig = Array.isArray(signatureHeader) ? signatureHeader[0] : signatureHeader;
  if (!rawSig) return { valid: false, reason: "Missing signature" };

  let resolvedKey: string;
  try {
    resolvedKey = getWebhookKey(webhookKey);
  } catch (err: any) {
    return { valid: false, reason: err.message };
  }

  const payload = typeof body === "string" ? body : JSON.stringify(body || {});
  const expected = crypto.createHmac("sha256", resolvedKey).update(payload).digest("hex");

  const sigBuf = Buffer.from(String(rawSig).trim(), "utf8");
  const expBuf = Buffer.from(expected, "utf8");
  if (sigBuf.length !== expBuf.length || !crypto.timingSafeEqual(sigBuf, expBuf)) {
    return { valid: false, reason: "Invalid signature" };
  }

  const parsed = typeof body === "string" ? JSON.parse(body) : body;
  const event = String(parsed?.event || "").toUpperCase();
  const data = parsed?.data || {};
  const orderId = String(data.order_id || "");
  const status = String(data.status || "").toUpperCase();

  return {
    valid: true,
    isTest: orderId.startsWith("TEST-"),
    isPaid: event === "PAYMENT_SETTLED" && ["SETTLED", "PAID", "SUCCESS", "COMPLETED"].includes(status),
    orderId,
    status,
    amount: Number(data.amount || 0),
    raw: parsed,
  };
}
