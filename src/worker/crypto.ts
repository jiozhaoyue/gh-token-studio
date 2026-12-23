const te = new TextEncoder();
const td = new TextDecoder();

function b64urlEncode(bytes: Uint8Array): string {
  let bin = "";
  for (let i = 0; i < bytes.length; i++) bin += String.fromCharCode(bytes[i]);
  return btoa(bin).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");
}

function b64urlDecode(str: string): Uint8Array {
  const pad = str.length % 4 === 0 ? "" : "=".repeat(4 - (str.length % 4));
  const bin = atob(str.replace(/-/g, "+").replace(/_/g, "/") + pad);
  const out = new Uint8Array(bin.length);
  for (let i = 0; i < bin.length; i++) out[i] = bin.charCodeAt(i);
  return out;
}

function encodeAsn1Len(len: number): Uint8Array {
  if (len < 128) return new Uint8Array([len]);
  const bytes: number[] = [];
  let n = len;
  while (n > 0) {
    bytes.unshift(n & 0xff);
    n >>= 8;
  }
  return new Uint8Array([0x80 | bytes.length, ...bytes]);
}

function wrapPkcs1ToPkcs8(pkcs1: Uint8Array): Uint8Array {
  // RFC 5208 PrivateKeyInfo wrapping RSAPrivateKey (OID 1.2.840.113549.1.1.1)
  const version = new Uint8Array([0x02, 0x01, 0x00]);
  const algId = new Uint8Array([
    0x30, 0x0d,
    0x06, 0x09, 0x2a, 0x86, 0x48, 0x86, 0xf7, 0x0d, 0x01, 0x01, 0x01,
    0x05, 0x00,
  ]);
  const octLen = encodeAsn1Len(pkcs1.length);
  const oct = new Uint8Array(1 + octLen.length + pkcs1.length);
  oct[0] = 0x04;
  oct.set(octLen, 1);
  oct.set(pkcs1, 1 + octLen.length);

  const innerLen = version.length + algId.length + oct.length;
  const seqLen = encodeAsn1Len(innerLen);
  const out = new Uint8Array(1 + seqLen.length + innerLen);
  let off = 0;
  out[off++] = 0x30;
  out.set(seqLen, off);
  off += seqLen.length;
  out.set(version, off);
  off += version.length;
  out.set(algId, off);
  off += algId.length;
  out.set(oct, off);
  return out;
}

export async function sha256Hex(input: string): Promise<string> {
  const buf = await crypto.subtle.digest("SHA-256", te.encode(input));
  const arr = new Uint8Array(buf);
  let hex = "";
  for (let i = 0; i < arr.length; i++) {
    hex += arr[i].toString(16).padStart(2, "0");
  }
  return hex;
}

export async function signGitHubAppJwt(clientId: string, pem: string, durationMin = 5): Promise<string> {
  const trimmedId = clientId.trim();
  if (!trimmedId) {
    throw new Error("缺少 GitHub App Client ID 或 App ID");
  }
  const trimmed = pem.trim();
  const isPkcs1 = trimmed.includes("BEGIN RSA PRIVATE KEY");
  const isPkcs8 = trimmed.includes("BEGIN PRIVATE KEY");
  if (!isPkcs1 && !isPkcs8) {
    throw new Error("无效的 PEM 私钥格式，需要 RSA PRIVATE KEY 或 PRIVATE KEY");
  }
  const b64 = trimmed.replace(/-----BEGIN [^-]+-----/g, "").replace(/-----END [^-]+-----/g, "").replace(/\s+/g, "");
  const bin = atob(b64);
  const raw = new Uint8Array(bin.length);
  for (let i = 0; i < bin.length; i++) raw[i] = bin.charCodeAt(i);
  const pkcs8 = isPkcs1 ? wrapPkcs1ToPkcs8(raw) : raw;

  const key = await crypto.subtle.importKey(
    "pkcs8",
    pkcs8 as BufferSource,
    { name: "RSASSA-PKCS1-v1_5", hash: "SHA-256" },
    false,
    ["sign"]
  );

  const now = Math.floor(Date.now() / 1000);
  const dur = Math.max(1, Math.min(10, durationMin));
  const header = b64urlEncode(te.encode(JSON.stringify({ alg: "RS256", typ: "JWT" })));
  const payload = b64urlEncode(te.encode(JSON.stringify({ iat: now - 60, exp: now + dur * 60, iss: trimmedId })));
  const data = `${header}.${payload}`;
  const sig = await crypto.subtle.sign("RSASSA-PKCS1-v1_5", key, te.encode(data));
  return `${data}.${b64urlEncode(new Uint8Array(sig))}`;
}

async function deriveLegacyAesKey(secret: string): Promise<CryptoKey> {
  const hash = await crypto.subtle.digest("SHA-256", te.encode(secret));
  return crypto.subtle.importKey("raw", hash, { name: "AES-GCM" }, false, ["encrypt", "decrypt"]);
}

const HKDF_SALT = te.encode("gh-token-studio:tenant-hkdf:v2");

async function deriveTenantAesKey(masterSecret: string, tenantId: string, purpose: string): Promise<CryptoKey> {
  const baseKey = await crypto.subtle.importKey(
    "raw",
    te.encode(masterSecret),
    { name: "HKDF" },
    false,
    ["deriveKey"]
  );
  return crypto.subtle.deriveKey(
    {
      name: "HKDF",
      hash: "SHA-256",
      salt: HKDF_SALT,
      info: te.encode(`${purpose}:${tenantId}`),
    },
    baseKey,
    { name: "AES-GCM", length: 256 },
    false,
    ["encrypt", "decrypt"]
  );
}

export async function encryptSecret(plain: string, secret: string): Promise<string> {
  const key = await deriveLegacyAesKey(secret);
  const iv = crypto.getRandomValues(new Uint8Array(12));
  const ct = await crypto.subtle.encrypt({ name: "AES-GCM", iv }, key, te.encode(plain));
  return `${b64urlEncode(iv)}.${b64urlEncode(new Uint8Array(ct))}`;
}

export async function decryptSecret(cipher: string, secret: string): Promise<string> {
  const [ivStr, ctStr] = cipher.split(".");
  if (!ivStr || !ctStr) throw new Error("密文格式损坏");
  const key = await deriveLegacyAesKey(secret);
  const pt = await crypto.subtle.decrypt(
    { name: "AES-GCM", iv: b64urlDecode(ivStr) as BufferSource },
    key,
    b64urlDecode(ctStr) as BufferSource
  );
  return td.decode(pt);
}

export async function encryptTenantSecret(
  plain: string,
  masterSecret: string,
  tenantId: string,
  purpose: string
): Promise<string> {
  const key = await deriveTenantAesKey(masterSecret, tenantId, purpose);
  const iv = crypto.getRandomValues(new Uint8Array(12));
  const aad = te.encode(`${purpose}:${tenantId}`);
  const ct = await crypto.subtle.encrypt(
    { name: "AES-GCM", iv, additionalData: aad },
    key,
    te.encode(plain)
  );
  return `v2.${b64urlEncode(iv)}.${b64urlEncode(new Uint8Array(ct))}`;
}

export async function decryptTenantSecret(
  cipher: string,
  masterSecret: string,
  tenantId: string,
  purpose: string
): Promise<string> {
  if (!cipher.startsWith("v2.")) {
    // Legacy v1 compatibility for migrated records
    return decryptSecret(cipher, masterSecret);
  }
  const parts = cipher.split(".");
  if (parts.length !== 3 || !parts[1] || !parts[2]) throw new Error("租户密文格式损坏");
  const key = await deriveTenantAesKey(masterSecret, tenantId, purpose);
  const aad = te.encode(`${purpose}:${tenantId}`);
  const pt = await crypto.subtle.decrypt(
    { name: "AES-GCM", iv: b64urlDecode(parts[1]) as BufferSource, additionalData: aad },
    key,
    b64urlDecode(parts[2]) as BufferSource
  );
  return td.decode(pt);
}

export async function signSession(payload: Record<string, unknown>, secret: string): Promise<string> {
  const key = await crypto.subtle.importKey("raw", te.encode(secret), { name: "HMAC", hash: "SHA-256" }, false, ["sign"]);
  const body = b64urlEncode(te.encode(JSON.stringify(payload)));
  const sig = await crypto.subtle.sign("HMAC", key, te.encode(body));
  return `${body}.${b64urlEncode(new Uint8Array(sig))}`;
}

export async function verifySession<T>(token: string, secret: string): Promise<T | null> {
  try {
    const parts = token.split(".");
    if (parts.length !== 2 || !parts[0] || !parts[1]) return null;
    const [body, sig] = parts;
    const key = await crypto.subtle.importKey("raw", te.encode(secret), { name: "HMAC", hash: "SHA-256" }, false, ["verify"]);
    const ok = await crypto.subtle.verify("HMAC", key, b64urlDecode(sig) as BufferSource, te.encode(body));
    if (!ok) return null;
    const parsed = JSON.parse(td.decode(b64urlDecode(body)));
    if (!parsed || typeof parsed !== "object") return null;
    if (typeof parsed.exp === "number" && parsed.exp > 0 && Date.now() > parsed.exp) return null;
    return parsed as T;
  } catch {
    return null;
  }
}
