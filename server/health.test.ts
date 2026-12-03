import assert from "node:assert/strict";
import { test } from "node:test";
import { APP_RELEASE, comprobarStore, healthPayload, healthPayloadCompleto } from "./health.ts";

test("health incluye versión y el commit de Render", () => {
  const body = healthPayload(new Date("2026-10-18T03:15:00.000Z"), {
    TZ: "America/Lima",
    RENDER_GIT_COMMIT: "4fed567abc",
  });
  assert.equal(body.status, "ok");
  assert.equal(body.time, "2026-10-18T03:15:00.000Z");
  assert.equal(body.tz, "America/Lima");
  assert.equal(body.version, APP_RELEASE);
  assert.equal(body.commit, "4fed567abc");
});

test("sin variables de git el commit es null", () => {
  const body = healthPayload(new Date("2026-10-18T03:15:00.000Z"), { TZ: "" });
  assert.equal(body.tz, "UTC");
  assert.equal(body.commit, null);
  assert.equal(body.version, "alexa-v3.5");
  assert.equal(body.store, "sqlite");
});

test("health dice supabase solo si están las dos variables", () => {
  const conClave = healthPayload(new Date("2026-10-18T03:15:00.000Z"), {
    SUPABASE_URL: "https://enypjatzskpnupiqfaoa.supabase.co",
    SUPABASE_SERVICE_KEY: "sb_secret_test",
  });
  assert.equal(conClave.version, "alexa-v3.5");
  assert.equal(conClave.store, "supabase");
  const soloUrl = healthPayload(new Date("2026-10-18T03:15:00.000Z"), {
    SUPABASE_URL: "https://enypjatzskpnupiqfaoa.supabase.co",
  });
  assert.equal(soloUrl.store, "sqlite");
});

test("comprobarStore en sqlite no llama a la red", async () => {
  let llamadas = 0;
  const fetchImpl = (async () => {
    llamadas += 1;
    return new Response("[]", { status: 200 });
  }) as typeof fetch;
  const r = await comprobarStore({}, fetchImpl);
  assert.equal(r.store_ok, true);
  assert.equal(r.store_ms, 0);
  assert.equal(llamadas, 0);
});

test("comprobarStore marca ok si Supabase responde 200", async () => {
  const fetchImpl = (async () => new Response("[]", { status: 200 })) as typeof fetch;
  const r = await comprobarStore(
    {
      SUPABASE_URL: "https://enypjatzskpnupiqfaoa.supabase.co",
      SUPABASE_SERVICE_KEY: "sb_secret_test",
    },
    fetchImpl,
  );
  assert.equal(r.store_ok, true);
  assert.equal(r.store_error, undefined);
});

test("comprobarStore marca fallo si Supabase responde error", async () => {
  const fetchImpl = (async () => new Response("no", { status: 401 })) as typeof fetch;
  const r = await comprobarStore(
    {
      SUPABASE_URL: "https://enypjatzskpnupiqfaoa.supabase.co",
      SUPABASE_SERVICE_KEY: "sb_secret_test",
    },
    fetchImpl,
  );
  assert.equal(r.store_ok, false);
  assert.equal(r.store_error, "http 401");
});

test("health completo queda degraded si la lectura falla, sin romper el json", async () => {
  const fetchImpl = (async () => new Response("no", { status: 503 })) as typeof fetch;
  const body = await healthPayloadCompleto(
    new Date("2026-12-03T10:00:00.000Z"),
    {
      TZ: "America/Lima",
      SUPABASE_URL: "https://enypjatzskpnupiqfaoa.supabase.co",
      SUPABASE_SERVICE_KEY: "sb_secret_test",
    },
    fetchImpl,
  );
  assert.equal(body.status, "degraded");
  assert.equal(body.store_ok, false);
  assert.equal(body.store, "supabase");
  assert.equal(body.version, "alexa-v3.5");
});
