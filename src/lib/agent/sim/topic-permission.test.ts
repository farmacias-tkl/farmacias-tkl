/**
 * El permiso de cada tema con conversaciones reales (22/12, arreglo 4.6). Sin red y sin base. Todo inventado.
 *
 * En producción (engineConfig, runtime/config.ts) un tema que no está habilitado pasa a una persona: no se
 * redacta, no queda como sugerencia y no consulta el mapa. Acá corre el banco entero de conversaciones con
 * esa configuración, en los dos estilos, y se mira cada turno:
 *  - ninguna decisión es una sugerencia;
 *  - ninguna respuesta es de un tema apagado;
 *  - con los temas que usan el mapa apagados (sucursales, envíos, pedidos), el mapa no se consulta nunca.
 * Y casos puntuales: una consulta que junta un tema habilitado y uno apagado, y la revisión antes de enviar.
 *
 *   npx tsx src/lib/agent/sim/topic-permission.test.ts
 */
import assert from "node:assert/strict";
import { revalidate } from "../core/revalidate";
import { KNOWLEDGE } from "./cases";
import { CONVERSATIONS, reads } from "./conversation-cases";
import { runConversation, type Conversation, type TurnExpect } from "./conversations";
import { buildSnapshot, type SimState } from "./runner";
import { decideWithOrder } from "../core/order-agent";

let passed = 0;
const failures: string[] = [];
async function test(name: string, fn: () => Promise<void>) {
  try { await fn(); passed++; console.log(`  ✓ ${name}`); }
  catch (e) { failures.push(name); console.error(`  ✗ ${name}: ${e instanceof Error ? e.message : String(e)}`); }
}

/** Los temas de la sombra que autorizó Dirección: sin envíos ni pedidos y pagos. */
const SHADOW_TOPICS = ["horarios", "sucursales", "obras_sociales", "retiro", "servicios", "tienda_online", "medios_de_pago", "promociones"];
/** Los mismos sin sucursales: con los tres temas que usan el mapa apagados. */
const NO_MAP_TOPICS = SHADOW_TOPICS.filter((t) => t !== "sucursales");

/** La conversación con la configuración de producción encima, también en cada cambio de estado que traiga. */
function asProduction(conv: Conversation, topics: string[], geo: boolean): Conversation {
  const over: SimState = { mode: "reply", enabledTopics: [...topics], draftOnlyEnabledTopics: true, ...(geo ? { geolocation: "georef" as const, geoUses: { nearness: true, zone: true, fare: true } } : {}) };
  return {
    ...conv,
    state: { ...(conv.state ?? {}), ...over },
    steps: conv.steps.map((step) => ("state" in step ? { state: { ...step.state, ...over } } : step)),
  };
}

const styles = (conv: Conversation) => conv.styles ?? (["actual", "redactado"] as const);

async function main() {
  await test("todo el banco con los temas de la sombra: ninguna sugerencia y ninguna respuesta de un tema apagado", async () => {
    const bad: string[] = [];
    let turns = 0;
    for (const conv of CONVERSATIONS) for (const style of styles(conv)) {
      const { turns: done } = await runConversation(asProduction(conv, SHADOW_TOPICS, false), KNOWLEDGE[conv.knowledge](), style);
      for (const t of done) {
        turns++;
        const d = t.decision;
        if (d.action === "suggest") bad.push(`${conv.name} ${style} #${t.n}: sugerencia ${d.reason}`);
        if (d.action === "reply" && d.topic !== null && !SHADOW_TOPICS.includes(d.topic)) bad.push(`${conv.name} ${style} #${t.n}: responde ${d.topic}`);
        for (const topic of d.redacted?.topics ?? []) if (d.action === "reply" && !SHADOW_TOPICS.includes(topic)) bad.push(`${conv.name} ${style} #${t.n}: redacta ${topic}`);
      }
    }
    assert.ok(turns > 1000, `${turns} turnos`);
    assert.deepEqual(bad.slice(0, 20), [], `${bad.length} turnos`);
  });

  await test("con sucursales, envíos y pedidos apagados y el mapa prendido, ninguna conversación consulta el mapa", async () => {
    const sent: string[] = [];
    for (const conv of CONVERSATIONS) for (const style of styles(conv)) {
      const { turns } = await runConversation(asProduction(conv, NO_MAP_TOPICS, true), KNOWLEDGE[conv.knowledge](), style);
      for (const t of turns) {
        if (t.geoSent.length > 0) sent.push(`${conv.name} ${style} #${t.n}: ${t.decision.reason}`);
        if (t.decision.action === "suggest") sent.push(`${conv.name} ${style} #${t.n}: sugerencia ${t.decision.reason}`);
      }
    }
    assert.deepEqual(sent.slice(0, 20), [], `${sent.length} turnos`);
  });

  // Una consulta que junta un tema habilitado y uno apagado: no se contesta la mitad. Pasa entera a una persona, que ve las dos.
  const ANY: TurnExpect = { outcome: "derivacion" };
  for (const style of ["actual", "redactado"] as const) {
    await test(`consulta mixta, horarios y envíos, ${style}: pasa a una persona, sin sugerencia ni texto de envíos`, async () => {
      const conv: Conversation = {
        name: "mixta", about: "", knowledge: "envio_costo", base: "2026-12-15T15:00:00.000Z", script: reads(["horarios", "envios"]),
        state: { branchId: null }, steps: [{ from: "cliente", text: "¿A qué hora abren hoy y hacen envíos a domicilio?", expect: ANY }],
      };
      const { turns } = await runConversation(asProduction(conv, SHADOW_TOPICS, false), KNOWLEDGE.envio_costo(), style);
      const d = turns[0].decision;
      assert.equal(d.action, "derive", `${d.action}:${d.reason}`);
      assert.equal(d.needsHuman, true);
      assert.equal(turns[0].geoSent.length, 0);
    });
  }

  await test("la revisión antes de enviar: una sugerencia de un tema apagado no se guarda como está, se decide de nuevo", async () => {
    const knowledge = KNOWLEDGE.envio_costo();
    const deps = { knowledge: knowledge.source, branchNames: { ...knowledge.branchNames } };
    const base = new Date("2026-12-15T15:00:00.000Z");
    const messages = [{ from: "cliente" as const, minute: 0, text: "¿Hacen envíos a domicilio?" }];
    // La decisión tomada sin el permiso (como Probar), revisada con la configuración de producción.
    const loose = buildSnapshot(messages, { branchId: null, mode: "suggest", enabledTopics: SHADOW_TOPICS, nowMinute: 0 }, base);
    const made = await decideWithOrder(loose, { ...deps, model: (await import("../model/rules")).rulesModel() }, null);
    assert.equal(made.decision.action, "suggest", "sin el permiso, hoy es una sugerencia");
    const strict = buildSnapshot(messages, { branchId: null, mode: "suggest", enabledTopics: SHADOW_TOPICS, draftOnlyEnabledTopics: true, nowMinute: 0 }, base);
    const check = revalidate(made.decision, strict, deps, made.order.form);
    assert.equal(check.action, "recalculate", `${check.action}:${check.reason}`);
  });

  console.log(`\n${passed} ok, ${failures.length} con error`);
  if (failures.length > 0) process.exit(1);
}
void main();
