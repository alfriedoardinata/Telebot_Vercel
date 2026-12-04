import { createCipheriv, createDecipheriv, createHmac } from 'node:crypto';

/** Klien eksperimental; search diuji pada satu sesi, alur tag lengkap belum terverifikasi. */
export type GetcontactResult = Record<string, unknown>;

export class GetcontactError extends Error {
  constructor(
    public readonly httpStatus: number,
    public readonly errorCode: string,
    public readonly quotaLimited = false
  ) {
    super(`GetContact HTTP ${httpStatus} (${errorCode})`);
    this.name = 'GetcontactError';
  }
}

function errorCode(meta: Record<string, unknown> | undefined): string {
  const value = meta?.errorCode;
  if (typeof value === 'number' && Number.isSafeInteger(value)) return String(value);
  return typeof value === 'string' && /^[\w-]{1,32}$/.test(value) ? value : 'UNKNOWN';
}

function explicitQuotaLimit(value: Record<string, unknown>, meta: Record<string, unknown> | undefined, status: number): boolean {
  const reportedStatus = Number(meta?.httpStatusCode);
  if (status === 429 || reportedStatus === 429) return true;
  const code = errorCode(meta);
  if (/^(?:429|QUOTA|RATE[_-]?LIMIT|SEARCH[_-]?LIMIT)/i.test(code)) return true;

  for (const source of [value, meta]) {
    if (!source) continue;
    if (source.quotaExceeded === true || source.limitReached === true || source.searchLimitReached === true) return true;
    for (const field of ['quotaRemaining', 'remainingSearches', 'searchesRemaining']) {
      if (typeof source[field] === 'number' && source[field] <= 0) return true;
    }
  }

  const fields = ['errorCode', 'code', 'error', 'message', 'errorMessage', 'description', 'reason'];
  const text = [value, meta].flatMap(source => source
    ? fields.flatMap(field => typeof source[field] === 'string' ? [source[field] as string] : [])
    : []).join(' ');
  return /\b(?:quota|rate[ -]?limit|monthly.{0,24}(?:search|tag|limit)|(?:search|tag).{0,24}limit|limit.{0,32}(?:reached|exceeded|exhausted)|(?:reached|exceeded|exhausted).{0,32}limit)\b/i.test(text);
}

function assertAccepted(value: Record<string, unknown>, status: number): void {
  const meta = object(value.meta) ? value.meta : undefined;
  const code = errorCode(meta);
  const reportedStatus = Number(meta?.httpStatusCode);
  if (explicitQuotaLimit(value, meta, status)) {
    throw new GetcontactError(reportedStatus >= 400 ? reportedStatus : status, code, true);
  }
  // A successful HTTP envelope can still contain a rejected application response.
  if (status >= 400 || reportedStatus >= 400 || (code !== 'UNKNOWN' && code !== '0')) {
    throw new GetcontactError(reportedStatus >= 400 ? reportedStatus : status, code);
  }
}

export function normalizeIndonesianPhone(input: string): string {
  const cleaned = input.trim().replace(/[\s()-]/g, '');
  const phone = cleaned.startsWith('+62') ? cleaned : cleaned.startsWith('62') ? `+${cleaned}` : cleaned.startsWith('0') ? `+62${cleaned.slice(1)}` : '';
  if (!/^\+628\d{7,11}$/.test(phone)) throw new Error('Nomor tidak valid. Gunakan 08..., 628..., atau +628...');
  return phone;
}

function aesKey(hex: string): Buffer {
  if (!/^(?:[\da-f]{32}|[\da-f]{48}|[\da-f]{64})$/i.test(hex)) throw new Error('GETCONTACT_FINAL_KEY harus 32/48/64 karakter hex');
  return Buffer.from(hex, 'hex');
}

function encrypt(text: string, key: Buffer): string {
  const cipher = createCipheriv(`aes-${key.length * 8}-ecb`, key, null);
  return Buffer.concat([cipher.update(text, 'utf8'), cipher.final()]).toString('base64');
}

function decrypt(value: string, key: Buffer): string {
  const decipher = createDecipheriv(`aes-${key.length * 8}-ecb`, key, null);
  return Buffer.concat([decipher.update(Buffer.from(value, 'base64')), decipher.final()]).toString('utf8');
}

function object(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

async function requestGetcontact(
  input: string,
  path: '/v2.8/search' | '/v2.8/number-detail',
  source: 'search' | 'detail',
  countryCode: 'id' | 'ID'
): Promise<GetcontactResult> {
  const phone = normalizeIndonesianPhone(input);
  const key = aesKey(process.env.GETCONTACT_FINAL_KEY ?? '');
  const token = process.env.GETCONTACT_TOKEN ?? '';
  const hmacHex = process.env.GETCONTACT_HMAC_KEY ?? '';
  const deviceId = process.env.GETCONTACT_DEVICE_ID ?? '';
  if (!token || !deviceId || !/^(?:[\da-f]{2})+$/i.test(hmacHex)) throw new Error('Konfigurasi GetContact belum lengkap');

  const base = new URL(process.env.GETCONTACT_API_BASE_URL ?? 'https://pbssrv-centralevents.com');
  if (base.protocol !== 'https:' || base.username || base.password || base.search || base.hash || base.pathname !== '/') {
    throw new Error('GETCONTACT_API_BASE_URL harus URL HTTPS origin');
  }

  // JSON.stringify menghasilkan bentuk ringkas yang sepadan dengan json.dumps(..., separators=(',', ':')).
  const body = JSON.stringify({ countryCode, phoneNumber: phone, source, token });
  const timestamp = String(Date.now());
  const signature = createHmac('sha256', Buffer.from(hmacHex, 'hex'))
    .update(`${timestamp}-${body}`, 'utf8').digest('base64');
  const headers = {
    'Content-Type': 'application/json',
    'x-os': process.env.GETCONTACT_ANDROID_OS ?? 'android 11',
    'x-app-version': process.env.GETCONTACT_APP_VERSION ?? '7.3.1',
    'x-client-device-id': deviceId,
    'x-lang': process.env.GETCONTACT_LANG ?? 'in_ID',
    'x-token': token,
    'x-req-timestamp': timestamp,
    'x-country-code': countryCode,
    'x-encrypted': '1',
    'x-req-signature': signature,
  };

  const response = await fetch(new URL(path, base), {
    method: 'POST', headers, body: JSON.stringify({ data: encrypt(body, key) }),
    redirect: 'error', signal: AbortSignal.timeout(12000),
  });

  // Tidak pernah mencatat atau mengembalikan token, key, signature, atau isi payload.
  let outer: unknown;
  try { outer = await response.json(); }
  catch {
    if (response.status === 429) throw new GetcontactError(429, 'HTTP_429', true);
    throw new Error(`GetContact HTTP ${response.status}: respons bukan JSON`);
  }
  if (!object(outer)) throw new Error('Respons GetContact bukan objek');

  assertAccepted(outer, response.status);

  let result: unknown = outer;
  if (typeof outer.data === 'string') {
    try { result = JSON.parse(decrypt(outer.data, key)); }
    catch { throw new Error('Gagal mendekripsi respons GetContact'); }
  }
  if (!object(result)) throw new Error('Format hasil GetContact tidak valid');
  assertAccepted(result, response.status);
  // Respons JSON kosong atau metadata saja tidak boleh dianggap pencarian berhasil.
  if (!object(result.result) && !Array.isArray(result.result)) {
    throw new Error('GetContact belum mengembalikan hasil pencarian terverifikasi');
  }
  return result;
}

export async function searchGetcontact(input: string): Promise<GetcontactResult> {
  return requestGetcontact(input, '/v2.8/search', 'search', 'id');
}

export type GetcontactTags = { phone: string; tags: string[] };

export async function getGetcontactTags(input: string): Promise<GetcontactTags> {
  // Endpoint, source and country casing verified against the user's full HAR.
  const response = await requestGetcontact(input, '/v2.8/number-detail', 'detail', 'ID');
  const result = response.result;
  if (!object(result) || !Array.isArray(result.tags)) {
    throw new Error('GetContact belum mengembalikan daftar tag terverifikasi');
  }
  if (result.isBlockedBySearchedUser === true || result.verify) {
    throw new Error('GetContact membatasi hasil atau memerlukan verifikasi');
  }
  const tags: string[] = [];
  for (const item of result.tags) {
    if (!object(item) || typeof item.tag !== 'string' || !item.tag.trim()) {
      throw new Error('Format tag GetContact tidak valid');
    }
    tags.push(item.tag.trim());
  }
  return { phone: normalizeIndonesianPhone(input), tags };
}
