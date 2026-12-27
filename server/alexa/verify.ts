import crypto from "crypto";
import tls from "tls";

const MAX_SKEW_MS = 150_000;
const CERT_TTL_MS = 60 * 60 * 1000;
const MAX_CERT_CHARS = 20_000;

export interface VerifyResult {
  ok: boolean;
  status: number;
  reason: string;
}

interface CertCacheEntry {
  pem: string;
  fetchedAt: number;
}

const certCache = new Map<string, CertCacheEntry>();

export function resetCertCache(): void {
  certCache.clear();
}

/**
 * Reglas de Amazon para SignatureCertChainUrl:
 * https, host s3.amazonaws.com, path /echo.api/..., puerto 443 si viene.
 */
export function validateCertUrl(urlStr: string): boolean {
  let url: URL;
  try {
    url = new URL(urlStr);
  } catch {
    return false;
  }
  if (url.protocol !== "https:") return false;
  if (url.hostname !== "s3.amazonaws.com") return false;
  if (!url.pathname.startsWith("/echo.api/")) return false;
  if (url.pathname.includes("..") || url.pathname.includes("\\")) return false;
  if (url.port && url.port !== "443") return false;
  if (url.username || url.password) return false;
  return true;
}

export function timestampFresh(timestamp: string | undefined, now = new Date()): boolean {
  if (!timestamp) return false;
  const when = Date.parse(timestamp);
  if (Number.isNaN(when)) return false;
  return Math.abs(now.getTime() - when) <= MAX_SKEW_MS;
}

export function splitPem(pem: string): string[] {
  const matches = pem.match(/-----BEGIN CERTIFICATE-----[\s\S]+?-----END CERTIFICATE-----/g);
  return matches ?? [];
}

function vigente(cert: crypto.X509Certificate, now: Date): boolean {
  const from = Date.parse(cert.validFrom);
  const to = Date.parse(cert.validTo);
  if (Number.isNaN(from) || Number.isNaN(to)) return false;
  return now.getTime() >= from && now.getTime() <= to;
}

export function certificateUsable(pem: string, now = new Date()): boolean {
  let cert: crypto.X509Certificate;
  try {
    cert = new crypto.X509Certificate(pem);
  } catch {
    return false;
  }
  if (!vigente(cert, now)) return false;
  const san = cert.subjectAltName || "";
  const names = san.split(",").map((part) => part.trim().toLowerCase());
  return names.includes("dns:echo-api.amazon.com");
}

export type SignatureAlgorithm = "RSA-SHA256" | "RSA-SHA1";

export function verifyBodySignature(
  pemOrKey: string | crypto.KeyObject,
  signatureB64: string,
  rawBody: Buffer,
  algorithm: SignatureAlgorithm = "RSA-SHA1",
): boolean {
  if (!signatureB64 || rawBody.length === 0) return false;
  try {
    const verifier = crypto.createVerify(algorithm);
    verifier.update(rawBody);
    verifier.end();
    const key = typeof pemOrKey === "string" ? new crypto.X509Certificate(pemOrKey).publicKey : pemOrKey;
    return verifier.verify(key, signatureB64, "base64");
  } catch {
    return false;
  }
}

/**
 * Elige qué firma comprobar. Signature-256 (SHA-256) es la principal;
 * Signature (SHA-1) solo se usa si no llega Signature-256.
 */
export function elegirFirma(
  signature256: string | undefined,
  signature: string | undefined,
): { value: string; algorithm: SignatureAlgorithm } | null {
  if (signature256) return { value: signature256, algorithm: "RSA-SHA256" };
  if (signature) return { value: signature, algorithm: "RSA-SHA1" };
  return null;
}

function firmadoPor(child: crypto.X509Certificate, parent: crypto.X509Certificate): boolean {
  try {
    return child.checkIssued(parent) && child.verify(parent.publicKey);
  } catch {
    return false;
  }
}

let raicesPorDefecto: crypto.X509Certificate[] | null = null;

function parsearRaices(pems: readonly string[]): crypto.X509Certificate[] {
  const out: crypto.X509Certificate[] = [];
  for (const pem of pems) {
    try {
      out.push(new crypto.X509Certificate(pem));
    } catch {
      // una raíz ilegible no se usa
    }
  }
  return out;
}

function mismoSujetoYClave(a: crypto.X509Certificate, b: crypto.X509Certificate): boolean {
  try {
    if (a.subject !== b.subject) return false;
    const ka = a.publicKey.export({ type: "spki", format: "der" });
    const kb = b.publicKey.export({ type: "spki", format: "der" });
    return ka.equals(kb);
  } catch {
    return false;
  }
}

function raicesConfiables(): crypto.X509Certificate[] {
  if (!raicesPorDefecto) raicesPorDefecto = parsearRaices(tls.rootCertificates);
  return raicesPorDefecto;
}

/**
 * Valida la cadena completa (el primer certificado es el de firma, le siguen
 * los intermedios) hasta una CA raíz confiable. Cada certificado de la cadena
 * debe estar vigente y cada emisor debe ser una CA.
 */
export function chainTrusted(
  pems: string[],
  now = new Date(),
  trustedRoots?: readonly string[],
): boolean {
  if (pems.length === 0) return false;
  let certs: crypto.X509Certificate[];
  try {
    certs = pems.map((pem) => new crypto.X509Certificate(pem));
  } catch {
    return false;
  }
  for (const cert of certs) {
    if (!vigente(cert, now)) return false;
  }
  for (let i = 0; i < certs.length - 1; i++) {
    if (!certs[i + 1].ca) return false;
    if (!firmadoPor(certs[i], certs[i + 1])) return false;
  }
  const roots = trustedRoots ? parsearRaices(trustedRoots) : raicesConfiables();
  const top = certs[certs.length - 1];
  for (const root of roots) {
    if (!vigente(root, now)) continue;
    // La raíz puede venir incluida en la cadena o quedar fuera de ella.
    if (top.fingerprint256 === root.fingerprint256) return true;
    // Raíz cruzada: mismo nombre y misma clave pública que una raíz confiable,
    // aunque la haya firmado otra CA (así llega la cadena real de Alexa).
    if (mismoSujetoYClave(top, root)) return true;
    if (root.ca && firmadoPor(top, root)) return true;
  }
  return false;
}

export async function verifyAlexaRequest(input: {
  certUrl: string | undefined;
  signature: string | undefined;
  signature256?: string | undefined;
  rawBody: Buffer;
  timestamp: string | undefined;
  now?: Date;
  fetchCert?: (url: string) => Promise<string>;
  /** Solo para pruebas: reemplaza las CAs raíz de Node.js. */
  trustedRoots?: readonly string[];
}): Promise<VerifyResult> {
  const now = input.now ?? new Date();
  if (!input.certUrl || !validateCertUrl(input.certUrl)) {
    return { ok: false, status: 400, reason: "url de certificado inválida" };
  }
  const firma = elegirFirma(input.signature256, input.signature);
  if (!firma) {
    return { ok: false, status: 400, reason: "falta la firma" };
  }
  if (!timestampFresh(input.timestamp, now)) {
    return { ok: false, status: 400, reason: "marca de tiempo fuera de rango" };
  }

  let pem: string;
  try {
    pem = await loadCert(input.certUrl, input.fetchCert);
  } catch (err: any) {
    console.error("[alexa] no se pudo descargar el certificado:", err?.message || err);
    return { ok: false, status: 400, reason: "certificado no disponible" };
  }

  const certs = splitPem(pem);
  if (certs.length === 0) return { ok: false, status: 400, reason: "certificado vacío" };
  if (!certificateUsable(certs[0], now)) {
    return { ok: false, status: 400, reason: "certificado no vigente o sin SAN echo-api" };
  }
  if (!chainTrusted(certs, now, input.trustedRoots)) {
    return { ok: false, status: 400, reason: "cadena de certificados no confiable" };
  }
  if (!verifyBodySignature(certs[0], firma.value, input.rawBody, firma.algorithm)) {
    return { ok: false, status: 400, reason: "firma inválida" };
  }
  return { ok: true, status: 200, reason: "ok" };
}

async function loadCert(url: string, fetchCert?: (url: string) => Promise<string>): Promise<string> {
  const cached = certCache.get(url);
  if (cached && Date.now() - cached.fetchedAt < CERT_TTL_MS) return cached.pem;

  const pem = fetchCert ? await fetchCert(url) : await downloadCert(url);
  if (pem.length === 0 || pem.length > MAX_CERT_CHARS) {
    throw new Error("tamaño de certificado inesperado");
  }
  if (!pem.includes("BEGIN CERTIFICATE")) throw new Error("el cuerpo no es un PEM");
  certCache.set(url, { pem, fetchedAt: Date.now() });
  return pem;
}

async function downloadCert(url: string): Promise<string> {
  const res = await fetch(url, { redirect: "manual", signal: AbortSignal.timeout(4000) });
  if (res.status >= 300 && res.status < 400) {
    throw new Error("el certificado no debe redirigir");
  }
  if (!res.ok) throw new Error(`HTTP ${res.status}`);
  return await res.text();
}
