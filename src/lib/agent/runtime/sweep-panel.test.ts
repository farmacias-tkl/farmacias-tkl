/**
 * El recuadro del barrido en Operación (23/12): qué estado muestra con cada combinación, y que solo lee. Sin red y sin base.
 *
 *   npx tsx src/lib/agent/runtime/sweep-panel.test.ts
 */
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import path from "node:path";
import { loadSweepPanel, sweepPanel, type PanelInput } from "./sweep-panel";

let passed = 0;
const failures: string[] = [];
const pending: Promise<void>[] = [];
function test(name: string, fn: () => void | Promise<void>) {
  pending.push(Promise.resolve().then(fn).then(() => { passed++; console.log(`  ✓ ${name}`); }, (e) => { failures.push(name); console.error(`  ✗ ${name}: ${e instanceof Error ? e.message : String(e)}`); }));
}

const NOW = new Date("2026-12-28T14:00:00Z");
const ago = (minutes: number) => new Date(NOW.getTime() - minutes * 60_000);
const done = { startedAt: ago(3), by: "WEBHOOK", status: "SUCCESS", durationMs: 4_000, counts: { pending: 2, ran: 2, turns: 2, failed: 0, purged: 0, recovered: 1, behind: 0, left: 0 } };
const base: PanelInput = { envMode: "sombra", effective: "sombra", sweep: done, alert: null, lastEventAt: ago(1), now: NOW };
const at = (input: Partial<PanelInput>) => sweepPanel({ ...base, ...input });

test("barrido reciente y completo, sin fallas pendientes: funcionando", () => {
  const v = at({});
  assert.equal(v.level, "ok");
  assert.deepEqual(v.reasons, []);
  assert.equal(v.sweep?.origin, "Evento de Emozion");
  assert.equal(v.sweep?.result, "Completo");
  assert.equal(v.sweep?.minutesAgo, 3);
  assert.equal(v.alert.count, 0);
});

test("el origen distingue la tarea programada de un evento", () => {
  assert.equal(at({ sweep: { ...done, by: "CRON" } }).sweep?.origin, "Tarea programada (GitHub)");
  assert.equal(at({ sweep: { ...done, by: "MANUAL" } }).sweep?.origin, "Otro");
});

test("interruptor del servidor apagado: no hay barridos y es lo esperado, aunque el último sea viejo y lleguen eventos", () => {
  for (const sweep of [null, { ...done, startedAt: ago(60 * 24 * 3) }]) {
    const v = at({ envMode: "apagado", effective: "apagado", sweep });
    assert.equal(v.level, "info");
    assert.match(v.title, /apagado/i);
  }
});

test("llegan eventos pero hace más de 15 minutos que no hay barrido: problema con el agente prendido", () => {
  const v = at({ sweep: { ...done, startedAt: ago(40) }, lastEventAt: ago(2) });
  assert.equal(v.level, "problema");
  assert.ok(v.reasons.some((r) => /40 minutos/.test(r)), v.reasons.join(" | "));
});

test("lo mismo con el agente apagado por la configuración: atención, no problema, y dice que no afecta a clientes", () => {
  const v = at({ effective: "apagado", sweep: { ...done, startedAt: ago(40) }, lastEventAt: ago(2) });
  assert.equal(v.level, "atencion");
  assert.ok(v.reasons.some((r) => /ningún cliente/.test(r)), v.reasons.join(" | "));
});

test("sin eventos recientes un barrido viejo no es una falla: de noche no hay actividad", () => {
  for (const lastEventAt of [null, ago(20), ago(300)]) {
    const v = at({ sweep: { ...done, startedAt: ago(240) }, lastEventAt });
    assert.equal(v.level, "info", String(lastEventAt));
    assert.match(v.title, /sin actividad/i);
  }
});

test("el último barrido falló: problema (atención con el agente apagado)", () => {
  assert.equal(at({ sweep: { ...done, status: "ERROR", counts: null } }).level, "problema");
  assert.equal(at({ sweep: { ...done, status: "ERROR", counts: null } }).sweep?.result, "Falló");
  assert.equal(at({ effective: "apagado", sweep: { ...done, status: "ERROR", counts: null } }).level, "atencion");
});

test("un barrido sin terminar: en curso los primeros dos minutos, después se cortó", () => {
  const running = at({ sweep: { ...done, startedAt: ago(1), status: "PARTIAL", durationMs: null, counts: null } });
  assert.equal(running.sweep?.result, "En curso");
  assert.equal(running.level, "ok");
  const cut = at({ sweep: { ...done, startedAt: ago(4), status: "PARTIAL", durationMs: null, counts: null } });
  assert.equal(cut.sweep?.result, "Se cortó antes de terminar");
  assert.equal(cut.level, "atencion");
});

test("terminó con pendientes: informa cuántas quedan; con fallos técnicos, atención", () => {
  const left = at({ sweep: { ...done, status: "PARTIAL", counts: { ...done.counts, left: 3 } } });
  assert.equal(left.level, "info");
  assert.equal(left.sweep?.result, "Terminó con pendientes para el siguiente");
  assert.ok(left.reasons.some((r) => /3 conversaciones/.test(r)), left.reasons.join(" | "));
  const failed = at({ sweep: { ...done, status: "PARTIAL", counts: { ...done.counts, failed: 2 } } });
  assert.equal(failed.level, "atencion");
  assert.ok(failed.reasons.some((r) => /2 fallos técnicos/.test(r)), failed.reasons.join(" | "));
});

test("fallas pendientes de confirmación: cantidad y hora de la última registrada, nunca «pendiente desde»", () => {
  const v = at({ alert: { pending: true, count: 3, lastAt: ago(25) } });
  assert.equal(v.level, "atencion");
  assert.equal(v.alert.count, 3);
  assert.equal(v.alert.lastAt?.getTime(), ago(25).getTime());
  assert.ok(v.reasons.some((r) => /3 fallas/.test(r) && /última/.test(r)), v.reasons.join(" | "));
  assert.ok(!JSON.stringify(v).includes("desde"), "la fila guarda la hora de la última falla, no la de la primera");
});

test("un aviso ya confirmado no cuenta", () => {
  const v = at({ alert: { pending: false, count: 3, lastAt: ago(25) } });
  assert.equal(v.level, "ok");
  assert.equal(v.alert.count, 0);
  assert.equal(v.alert.lastAt, null);
});

test("una falla pendiente se muestra también con el servidor apagado, aclarando que no afecta a clientes", () => {
  const v = at({ envMode: "apagado", effective: "apagado", sweep: null, alert: { pending: true, count: 1, lastAt: ago(600) } });
  assert.equal(v.level, "atencion");
  assert.ok(v.reasons.some((r) => /ningún cliente/.test(r)), v.reasons.join(" | "));
});

test("sin ningún barrido registrado con el servidor prendido: atención solo si llegan eventos", () => {
  assert.equal(at({ sweep: null, lastEventAt: ago(2) }).level, "atencion");
  assert.equal(at({ sweep: null, lastEventAt: null }).level, "info");
});

test("el nivel es el peor de los motivos", () => {
  const v = at({ sweep: { ...done, status: "ERROR", counts: null }, alert: { pending: true, count: 1, lastAt: ago(5) } });
  assert.equal(v.level, "problema");
  assert.equal(v.reasons.length, 2);
});

test("la carga lee las dos filas y la actividad, y convierte lo que viene de la base", async () => {
  const seen: string[] = [];
  const db = {
    $queryRawUnsafe: async (sql: string) => {
      seen.push(sql);
      if (sql.includes("agent-runtime-sweep")) return [{ startedAt: ago(3), by: "CRON", status: "SUCCESS", durationMs: 1200, counts: { ran: 1, left: 0 } }];
      if (sql.includes("agent-runtime-alert")) return [{ status: "PARTIAL", count: 2, lastAt: ago(9) }];
      return [{ at: ago(1) }];
    },
  };
  const r = await loadSweepPanel(db as never);
  assert.equal(seen.length, 3);
  assert.equal(r.sweep?.by, "CRON");
  assert.deepEqual(r.alert, { pending: true, count: 2, lastAt: ago(9) });
  assert.equal(r.lastEventAt?.getTime(), ago(1).getTime());
});

test("la carga sin filas: nada registrado", async () => {
  const r = await loadSweepPanel({ $queryRawUnsafe: async (sql: string) => (sql.includes("WebhookEvent") ? [{ at: null }] : []) } as never);
  assert.deepEqual(r, { sweep: null, alert: null, lastEventAt: null });
});

test("el módulo solo lee: ninguna escritura ni cambio de estructura", () => {
  const src = readFileSync(path.join(__dirname, "sweep-panel.ts"), "utf8");
  assert.ok(!/\b(INSERT|UPDATE|DELETE|UPSERT|ALTER|CREATE|DROP|TRUNCATE)\b/i.test(src.replace(/\/\*[\s\S]*?\*\/|\/\/.*$/gm, "")), "solo SELECT");
  assert.ok(!/\$executeRaw/.test(src), "no usa $executeRaw");
});

test("la pantalla lee el recuadro sin escribir y sin que una falla de la lectura tumbe la página", () => {
  const page = readFileSync(path.join(__dirname, "../../../app/(call-center)/call-center/agente/operacion/page.tsx"), "utf8");
  assert.match(page, /loadSweepPanel\(/);
  assert.match(page, /sweepPanel\(/);
  assert.ok(!/\$executeRaw|\.(create|update|upsert|delete)(Many)?\(/.test(page), "la pantalla no escribe");
});

void Promise.all(pending).then(() => {
  console.log(`\n${passed} ok, ${failures.length} con falla`);
  if (failures.length > 0) process.exit(1);
});
