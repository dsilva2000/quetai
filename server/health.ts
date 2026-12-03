import { modeloPrincipal } from "./llm";
import { storeActivo, supabaseConfig } from "./store-kind";

/** Marker baked into dist/index.cjs. /api/health must show this after a real deploy. */
export const APP_RELEASE = "alexa-v3.5";

export type HealthBase = {
  status: "ok" | "degraded";
  time: string;
  tz: string;
  version: string;
  commit: string | null;
  model: string;
  store: "supabase" | "sqlite";
};

export type HealthCompleto = HealthBase & {
  store_ok: boolean;
  store_ms: number;
  store_error?: string;
};

export function healthPayload(now = new Date(), env: NodeJS.ProcessEnv = process.env): HealthBase {
  return {
    status: "ok",
    time: now.toISOString(),
    tz: env.TZ || "UTC",
    version: APP_RELEASE,
    commit: env.RENDER_GIT_COMMIT || env.GIT_COMMIT || null,
    model: modeloPrincipal(env),
    store: storeActivo(env),
  };
}

/** Lectura corta a Supabase (o ok inmediato si el almacén es SQLite). No lanza. */
export async function comprobarStore(
  env: NodeJS.ProcessEnv = process.env,
  fetchImpl: typeof fetch = fetch,
  timeoutMs = 2000,
): Promise<{ store_ok: boolean; store_ms: number; store_error?: string }> {
  const inicio = Date.now();
  if (storeActivo(env) !== "supabase") {
    return { store_ok: true, store_ms: 0 };
  }
  const cfg = supabaseConfig(env);
  if (!cfg) return { store_ok: false, store_ms: 0, store_error: "faltan variables" };

  const ctrl = new AbortController();
  const t = setTimeout(() => ctrl.abort(), timeoutMs);
  try {
    const res = await fetchImpl(`${cfg.url}/rest/v1/usuarios?select=id&limit=1`, {
      method: "GET",
      headers: {
        apikey: cfg.key,
        Authorization: `Bearer ${cfg.key}`,
        Accept: "application/json",
        Prefer: "count=exact",
        Range: "0-0",
      },
      signal: ctrl.signal,
    });
    const ms = Date.now() - inicio;
    if (!res.ok) {
      return { store_ok: false, store_ms: ms, store_error: `http ${res.status}` };
    }
    return { store_ok: true, store_ms: ms };
  } catch (err: any) {
    const ms = Date.now() - inicio;
    const nombre = err?.name === "AbortError" ? "timeout" : "red";
    return { store_ok: false, store_ms: ms, store_error: nombre };
  } finally {
    clearTimeout(t);
  }
}

export async function healthPayloadCompleto(
  now = new Date(),
  env: NodeJS.ProcessEnv = process.env,
  fetchImpl: typeof fetch = fetch,
): Promise<HealthCompleto> {
  const base = healthPayload(now, env);
  const chequeo = await comprobarStore(env, fetchImpl);
  return {
    ...base,
    status: chequeo.store_ok ? "ok" : "degraded",
    store_ok: chequeo.store_ok,
    store_ms: chequeo.store_ms,
    ...(chequeo.store_error ? { store_error: chequeo.store_error } : {}),
  };
}
