// Adapter untuk endpoint donasi QRIS Sibagi (memerlukan SIBAGI_USERNAME & SIBAGI_EMAIL di env).
const BASE = "https://sibagi.com";
const HEADERS = { "Content-Type": "application/json", Accept: "application/json" };

export interface SibagiPayment {
  paymentId: string;
  totalAmount: number;
  qrValue: string;
  expiredAt: string | null;
}

async function request(path: string, method: "GET" | "POST", body?: unknown, timeoutMs = 15000) {
  const response = await fetch(BASE + path, {
    method,
    headers: HEADERS,
    body: body ? JSON.stringify(body) : undefined,
    signal: AbortSignal.timeout(timeoutMs),
  });
  if (!response.ok) throw new Error(`Sibagi HTTP ${response.status}`);
  const json: unknown = await response.json();
  if (!json || typeof json !== "object" || !("data" in json)) throw new Error("Invalid Sibagi response");
  return (json as { data: any }).data;
}

export async function createSibagiPayment(amount: number, name: string, invoice: string): Promise<SibagiPayment> {
  if (!Number.isSafeInteger(amount) || amount < 1000 || amount > 1000000) throw new Error("Invalid amount");
  const beneficiaryUsername = process.env.SIBAGI_USERNAME;
  const email = process.env.SIBAGI_EMAIL;
  if (!beneficiaryUsername || !email) throw new Error("SIBAGI_USERNAME/SIBAGI_EMAIL missing");

  const donation = await request("/backend/gift/user/donation", "POST", {
    amount,
    beneficiaryUsername,
    email,
    message: invoice,
    name: name.slice(0, 100),
    showEmail: false,
  });
  if (!donation?.id) throw new Error("Missing donation ID");

  const payment = await request("/backend/gift/user/payment", "POST", {
    donationId: donation.id,
    guestEmail: email,
    paymentMethodId: "QRIS",
  });
  if (!payment?.id || typeof payment.value !== "string" || !payment.value.trim()) {
    throw new Error("Invalid QRIS response");
  }

  const totalAmount = Number(payment.amount);
  if (!Number.isSafeInteger(totalAmount) || totalAmount < amount) throw new Error("Invalid payment total");

  return {
    paymentId: String(payment.id),
    totalAmount,
    qrValue: payment.value,
    expiredAt: payment.expiredAt ?? null,
  };
}

export async function getSibagiPaymentStatus(paymentId: string, timeoutMs = 10000) {
  if (!/^[a-zA-Z0-9_-]{1,128}$/.test(paymentId)) throw new Error("Invalid payment ID");
  return request(`/backend/gift/user/payment/${encodeURIComponent(paymentId)}`, "GET", undefined, timeoutMs);
}

export function evaluateSibagiStatus(
  statusRes: any,
  expectedPaymentId: string,
  expectedTotalAmount: number
): { isPaid: boolean; isExpiredOrFailed: boolean; rawStatus: string } {
  const rawStatus = String(statusRes?.status ?? "").toUpperCase();
  const isPaid =
    String(statusRes?.id) === expectedPaymentId &&
    Number(statusRes?.amount) === expectedTotalAmount &&
    ["SUCCESS", "PAID", "SETTLED", "COMPLETED"].includes(rawStatus);

  const isExpiredOrFailed = ["EXPIRED", "FAILED", "CANCELLED", "CANCELED", "REJECTED"].includes(rawStatus);

  return { isPaid, isExpiredOrFailed, rawStatus };
}
