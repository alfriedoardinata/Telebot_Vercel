import dns from "node:dns";
import crypto from "node:crypto";
import QRCode from "qrcode";

if (typeof dns.setDefaultResultOrder === "function") {
  dns.setDefaultResultOrder("ipv4first");
}

export const CASHI_BASE_URL = "https://cashi.id";
export const CASHI_MIN_AMOUNT_IDR = 2000;
export const CASHI_MAX_AMOUNT_IDR = 10_000_000;
export const CASHI_QR_TTL_MS = 20 * 60 * 1000; // 20 menit sesuai batas QRIS Cashi.id
export const DEFAULT_CASHI_FEE_PERCENT = 0.7;

const sleep = (ms: number) => new Promise(resolve => setTimeout(resolve, ms));

function requireEnvApiKey(override?: string): string {
  const key = (override ?? process.env.CASHI_API_KEY ?? "").trim();
  if (!key) throw new Error("CASHI_API_KEY belum dikonfigurasi di Environment Variables");
  return key;
}

export function getCashiFeeConfig(): { passFeeToBuyer: boolean; feePercent: number } {
  const passRaw = (process.env.CASHI_PASS_FEE_TO_BUYER ?? "true").trim().toLowerCase();
  const passFeeToBuyer = passRaw !== "false" && passRaw !== "0";
  const pctRaw = Number(process.env.CASHI_FEE_PERCENT ?? DEFAULT_CASHI_FEE_PERCENT);
  const feePercent = Number.isFinite(pctRaw) && pctRaw >= 0 && pctRaw < 20 ? pctRaw : DEFAULT_CASHI_FEE_PERCENT;
  return { passFeeToBuyer, feePercent };
}

async function fetchWithRetry(
  url: string,
  options: RequestInit = {},
  { retries = 2, timeoutMs = 20_000 }: { retries?: number; timeoutMs?: number } = {}
): Promise<Response> {
  let lastErr: unknown;
  for (let attempt = 0; attempt <= retries; attempt += 1) {
    try {
      return await fetch(url, {
        ...options,
        signal: AbortSignal.timeout(timeoutMs)
      });
    } catch (err) {
      lastErr = err;
      if (attempt < retries) await sleep(1000 * (attempt + 1));
    }
  }
  const errObj = lastErr as { cause?: { code?: string; message?: string }; message?: string } | undefined;
  const cause = errObj?.cause?.code || errObj?.cause?.message || errObj?.message || "Network Error";
  throw new Error(`Koneksi ke Cashi.id gagal (${cause})`);
}

function findValueByPattern(
  obj: unknown,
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
    for (const [k, v] of Object.entries(obj as Record<string, unknown>)) {
      if ((typeof v === "string" || typeof v === "number") && predicate(v, k)) return v;
    }
    for (const v of Object.values(obj as Record<string, unknown>)) {
      const found = findValueByPattern(v, predicate, depth + 1);
      if (found !== null) return found;
    }
  }
  return null;
}

export type CashiCreatedPayment = {
  orderId: string;
  paymentId: string;
  baseAmount: number;
  requestAmount: number;
  totalAmount: number;
  feeAndUnique: number;
  qrBuffer: Buffer;
  qrString: string | null;
  paymentUrl: string | null;
  expiresInMs: number;
  expiresAt: Date;
};

export async function createCashiPayment(params: {
  amount: number;
  orderId?: string;
  passFeeToBuyer?: boolean;
  feePercent?: number;
  apiKey?: string;
}): Promise<CashiCreatedPayment> {
  const apiKey = requireEnvApiKey(params.apiKey);
  const feeCfg = getCashiFeeConfig();
  const passFeeToBuyer = params.passFeeToBuyer ?? feeCfg.passFeeToBuyer;
  const feePercent = params.feePercent ?? feeCfg.feePercent;
  const orderId = params.orderId ?? `INV-${Date.now()}`;

  const baseAmount = Math.round(Number(params.amount));
  if (!Number.isSafeInteger(baseAmount) || baseAmount < CASHI_MIN_AMOUNT_IDR || baseAmount > CASHI_MAX_AMOUNT_IDR) {
    throw new Error("Nominal transaksi harus antara Rp2.000 s/d Rp10.000.000");
  }

  const rate = Number(feePercent) / 100;
  const requestAmount =
    passFeeToBuyer && rate > 0 && rate < 1
      ? Math.ceil(baseAmount / (1 - rate))
      : baseAmount;

  const res = await fetchWithRetry(`${CASHI_BASE_URL}/api/create-order`, {
    method: "POST",
    headers: {
      "x-api-key": apiKey,
      "Content-Type": "application/json",
      Accept: "application/json",
      "User-Agent": "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36"
    },
    body: JSON.stringify({
      amount: requestAmount,
      order_id: String(orderId)
    })
  });

  const text = await res.text();
  let json: Record<string, unknown>;
  try {
    json = text ? (JSON.parse(text) as Record<string, unknown>) : {};
  } catch {
    throw new Error(`Respon Cashi.id tidak valid (HTTP ${res.status})`);
  }

  if (!res.ok || json.success === false) {
    const msg = typeof json.message === "string"
      ? json.message
      : typeof json.error === "string"
        ? json.error
        : `HTTP ${res.status}`;
    throw new Error(msg);
  }

  const root = (json.data && typeof json.data === "object" ? json.data : json) as Record<string, unknown>;
  const rawTotal =
    root.total_amount ??
    root.totalAmount ??
    root.pay_amount ??
    root.amount ??
    json.total_amount ??
    json.amount ??
    requestAmount;
  const totalAmount = Number(rawTotal) > 0 ? Math.round(Number(rawTotal)) : requestAmount;

  const qrStringVal = findValueByPattern(
    json,
    (val) => typeof val === "string" && val.trim().startsWith("000201")
  );
  const qrString = typeof qrStringVal === "string" ? qrStringVal : null;

  const qrImageVal = findValueByPattern(
    json,
    (val, key) =>
      typeof val === "string" &&
      (val.startsWith("data:image/") ||
        (/^https?:\/\//i.test(val) &&
          /(qr|qris|barcode|image|\.png|\.jpg|\.webp)/i.test(`${key} ${val}`)))
  );
  const qrImageSrc = typeof qrImageVal === "string" ? qrImageVal : null;

  const paymentUrlVal = findValueByPattern(
    json,
    (val, key) =>
      typeof val === "string" &&
      /^https?:\/\//i.test(val) &&
      !/(qr|qris|barcode|image|\.png|\.jpg|\.webp)/i.test(`${key} ${val}`)
  );
  const paymentUrl = typeof paymentUrlVal === "string" ? paymentUrlVal : null;

  let qrBuffer: Buffer | null = null;
  if (qrString) {
    qrBuffer = await QRCode.toBuffer(qrString.trim(), { width: 400, margin: 2 });
  } else if (qrImageSrc) {
    if (qrImageSrc.startsWith("data:image/")) {
      qrBuffer = Buffer.from(qrImageSrc.split(",")[1] || "", "base64");
    } else {
      const imgRes = await fetchWithRetry(qrImageSrc, {}, { retries: 1, timeoutMs: 15_000 });
      if (!imgRes.ok) throw new Error(`Gagal mengunduh gambar QRIS (${imgRes.status})`);
      qrBuffer = Buffer.from(await imgRes.arrayBuffer());
    }
  } else if (paymentUrl) {
    qrBuffer = await QRCode.toBuffer(paymentUrl.trim(), { width: 400, margin: 2 });
  } else {
    throw new Error("Data QRIS tidak ditemukan pada respon Cashi.id");
  }

  return {
    orderId: String(root.order_id || orderId),
    paymentId: String(root.trx_id || root.transaction_id || root.id || root.order_id || orderId),
    baseAmount,
    requestAmount,
    totalAmount,
    feeAndUnique: Math.max(0, totalAmount - baseAmount),
    qrBuffer,
    qrString,
    paymentUrl,
    expiresInMs: CASHI_QR_TTL_MS,
    expiresAt: new Date(Date.now() + CASHI_QR_TTL_MS)
  };
}

export type CashiStatusResult = {
  orderId: string;
  status: string;
  isPaid: boolean;
  isExpiredOrFailed: boolean;
  amount: number;
};

export async function checkCashiStatus(
  orderId: string,
  { apiKey, timeoutMs = 10_000 }: { apiKey?: string; timeoutMs?: number } = {}
): Promise<CashiStatusResult> {
  if (!/^[a-zA-Z0-9_-]{1,128}$/.test(orderId)) {
    throw new Error("Order ID tidak valid");
  }
  const key = requireEnvApiKey(apiKey);
  const res = await fetchWithRetry(
    `${CASHI_BASE_URL}/api/check-status/${encodeURIComponent(String(orderId))}`,
    {
      method: "GET",
      headers: {
        "x-api-key": key,
        Accept: "application/json",
        "User-Agent": "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36"
      }
    },
    { retries: 1, timeoutMs }
  );

  const text = await res.text();
  let json: Record<string, unknown>;
  try {
    json = text ? (JSON.parse(text) as Record<string, unknown>) : {};
  } catch {
    throw new Error(`Respon status Cashi.id tidak valid (HTTP ${res.status})`);
  }
  if (!res.ok) {
    const msg = typeof json.message === "string" ? json.message : `Cashi HTTP ${res.status}`;
    throw new Error(msg);
  }

  const nested = (json.data && typeof json.data === "object" ? json.data : {}) as Record<string, unknown>;
  const status = String(json.status ?? nested.status ?? "PENDING").trim().toUpperCase();

  return {
    orderId: String(json.order_id ?? nested.order_id ?? orderId),
    status,
    isPaid: ["SETTLED", "PAID", "SUCCESS", "COMPLETED"].includes(status),
    isExpiredOrFailed: ["EXPIRED", "FAILED", "CANCELLED", "CANCELED", "VOID"].includes(status),
    amount: Math.round(Number(json.amount ?? nested.amount ?? 0)) || 0
  };
}

export type CashiWebhookVerification =
  | { valid: false; reason: string }
  | {
      valid: true;
      isTest: boolean;
      isPaid: boolean;
      isExpiredOrFailed: boolean;
      event: string;
      orderId: string;
      status: string;
      amount: number;
    };

export function verifyCashiWebhook(
  body: string | Record<string, unknown>,
  signatureHeader: string | undefined,
  webhookKey = process.env.CASHI_WEBHOOK_KEY
): CashiWebhookVerification {
  const key = (webhookKey ?? "").trim();
  if (!key) return { valid: false, reason: "CASHI_WEBHOOK_KEY not configured" };
  if (!signatureHeader || !signatureHeader.trim()) return { valid: false, reason: "Missing signature" };

  const cleanedSig = signatureHeader.trim().replace(/^sha256=/i, "");
  const payload = typeof body === "string" ? body : JSON.stringify(body || {});
  const expected = crypto.createHmac("sha256", key).update(payload).digest("hex");

  const sigBuf = Buffer.from(cleanedSig, "utf8");
  const expBuf = Buffer.from(expected, "utf8");
  if (sigBuf.length !== expBuf.length || !crypto.timingSafeEqual(sigBuf, expBuf)) {
    return { valid: false, reason: "Invalid signature" };
  }

  let parsed: Record<string, unknown>;
  try {
    parsed = (typeof body === "string" ? JSON.parse(body) : body) as Record<string, unknown>;
  } catch {
    return { valid: false, reason: "Invalid JSON payload" };
  }

  const event = String(parsed?.event ?? "").trim().toUpperCase();
  const data = (parsed?.data && typeof parsed.data === "object" ? parsed.data : parsed) as Record<string, unknown>;
  const orderId = String(data.order_id ?? "").trim();
  const status = String(data.status ?? "").trim().toUpperCase();

  return {
    valid: true,
    isTest: orderId.startsWith("TEST-"),
    isPaid:
      (event === "PAYMENT_SETTLED" && status === "SETTLED") ||
      (["SETTLED", "PAID", "SUCCESS", "COMPLETED"].includes(status) && event !== "PAYMENT_FAILED"),
    isExpiredOrFailed: ["EXPIRED", "FAILED", "CANCELLED", "CANCELED", "VOID"].includes(status),
    event,
    orderId,
    status,
    amount: Math.round(Number(data.amount ?? 0)) || 0
  };
}
