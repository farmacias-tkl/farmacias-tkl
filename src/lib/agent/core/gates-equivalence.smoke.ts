/**
 * EQUIVALENCIA de las reglas de texto del agente con las del tablero, contra una base Postgres
 * LOCAL y EFÍMERA (nunca Neon). Todos los textos son inventados.
 *
 * El tablero evalúa sus reglas dentro de consultas SQL; el agente, sobre mensajes en memoria y
 * con las expresiones traducidas a JavaScript. Acá corren los mismos casos por los dos lados y
 * tienen que dar lo mismo:
 *
 *  A. Cada expresión de la lista contra cada texto de un conjunto de frases: Postgres (`~*`) y
 *     la traducción tienen que coincidir en todas las combinaciones.
 *  B. Conversaciones enteras, con autor, privacidad y hora: los motivos de reclamo que da el
 *     tablero (loadClaimMotives, con sus reglas combinadas), y "urgente" e "insistiendo" de la
 *     cola (loadWaitingRows), contra las funciones del agente.
 *  C. La regla vieja de palabras sueltas, que el tablero ya no tiene: se evalúa en Postgres con
 *     el mismo armado de consulta del tablero y se compara con el agente.
 *
 * Un límite conocido: Postgres decide qué es una letra o un dígito según la configuración
 * regional de la base, y la de esta máquina no es la de producción. Difieren en los
 * superíndices (², ³) y en los dígitos de otras escrituras: acá son parte de la palabra y en
 * producción no. La traducción sigue a
 * producción (comprobado allá con comparaciones de constantes, sin tocar tablas), y por eso
 * esos caracteres no están en el conjunto de frases.
 *
 *   npx tsx src/lib/agent/core/gates-equivalence.smoke.ts
 */
import assert from "node:assert/strict";
import { Prisma, type ConversationMessageAuthor, type PrismaClient } from "@prisma/client";
import { withEphemeralDb } from "../../call-center/metrics/smoke-db";
import {
  BOARD_CLAIM_PATTERNS, DEFAULT_PRESCRIPTION_DOMAINS, LEGACY_CLAIM_MOTIVES, LEGACY_CLAIM_PATTERNS, NOTHING_ARRIVED, PAYMENT_LINK_REGEX,
  SHIPPING_QUERY_PATTERNS, URGENT_REGEX, prescriptionLinkRegex, prescriptionMentionRegex, type MessagePattern,
} from "./gate-patterns";
import { pgToRegExp } from "./pg-regex";
import { claimSignals, isInsisting, isUrgent } from "./text-rules";
import type { MessageAuthor, SnapshotMessage } from "./types";

let pass = 0;
const fails: string[] = [];
async function check(name: string, fn: () => void | Promise<void>) {
  try { await fn(); pass++; console.log(`  ✓ ${name}`); }
  catch (e) { fails.push(name); console.error(`  ✗ ${name}: ${e instanceof Error ? e.message : String(e)}`); }
}

// ── A. Frases ────────────────────────────────────────────────────────────────────────

const PHRASES = [
  // Sin reclamo.
  "Hola, buen día", "¿A qué hora cierran hoy?", "Gracias", "Quiero pedir un ibuprofeno", "¿Tienen stock de paracetamol?", "Dale, perfecto",
  "¿Hacen envíos?", "Paso a retirar a la tarde", "¿Aceptan mercado pago?", "Necesito una factura A", "¿Cuál es la dirección?",
  // Demora y espera.
  "Sigo esperando", "hace horas que espero", "Hace días escribí y nada", "hace rato que mando mensajes", "nadie me responde", "Nadie contesta",
  "no me contestaron", "No me atienden", "¿Cuánto demora?", "demoran mucho", "se demoraron", "¿cuánto tarda el envío?", "tardan demasiado", "tardaron",
  "la demorada", "tardanza", "retardan",
  // Novedades.
  "sin novedad del pedido", "no tengo novedades", "del pedido que hice ayer no hay ninguna novedad", "pedido | novedad", "novedades de la semana",
  // Incorrecto, equivocado, vencido.
  "el producto es incorrecto", "incorrectas", "me mandaron otro", "me trajeron de menos", "me dieron mal el vuelto", "no es lo que pedí", "no es el que pedi",
  "faltó una caja", "falto el jarabe", "vino roto", "vino otra marca", "se olvidaron de la crema", "falta un producto en mi pedido", "faltan cosas en el pedido",
  "me mandaron el equivocado", "equivocadas", "perdón, me había equivocado", "me equivoqué de sucursal", "estaba equivocado", "fue mi error, estoy equivocada",
  "está vencido", "vencidas", "¿está vencido?", "la receta está vencida", "tengo la orden vencida", "el cupón vencido", "desvencido", "vencidos_2",
  // Stock (regla vieja).
  "no hay stock", "no tienen stock", "no tenían stock", "no queda stock", "sin stock", "está en falta", "en faltante", "no lo tienen", "no las tienen",
  // Factura.
  "la factura todavía no me llegó", "no me llegó la factura", "sigo esperando la factura", "falta la factura", "factura: aún no", "nunca mandaron la factura",
  "facturación", "me falta facturar", "necesito la factura por favor",
  // Precio.
  "me cobraron de más", "me cobraron mas", "me cobraron mal", "no me hicieron el descuento", "no me aplicaron el descuento", "no me tomaron el descuento",
  "en otro lado está más caro", "mas caro", "mi obra social no lo cubre", "no me cubre", "no la cubre", "la cobertura debería ser del 100", "cobertura no aplica",
  "debería salir menos", "deberia tener descuento", "¿tienen cobertura?", "descubre",
  // Pago.
  "me cobraron dos veces", "hubo un doble cobro", "no me llegó la devolución", "no me llega el reintegro", "no me hicieron el reembolso", "no me devolvieron la plata",
  "no me acreditaron el dinero", "me debitaron dos veces", "quiero pedir una devolución", "¿hacen reintegro?", "devuelvan la plata", "lo quiero devolver",
  "debitaron", "reembolsos",
  // Trato y otros.
  "qué mala atención", "MALA ATENCIÓN", "me maltrataron", "un mal trato", "una falta de respeto", "es una vergüenza", "verguenza", "pésimo servicio", "pesima",
  "un desastre", "inaceptable", "esto es una burla", "quiero hacer un reclamo", "voy a hacer una queja", "una denuncia", "defensa del consumidor",
  "pido el libro de quejas", "reclamos", "quejarme", "reclamó",
  // Envíos.
  "no me llegó el pedido", "no llegaron los medicamentos", "nunca vino la moto", "nunca llegó el envío", "todavía no llegó el remedio", "todavia no lo recibi, el pedido",
  "no me llegaron las pastillas hoy", "no me llegaron hoy", "no me llegó la devolución todavía", "hoy no me llegó el reintegro", "no llegaron los pañales", "todavía no llegó lo que pedí", "no llegó lo que pedi", "no me llegó la compra", "no me llegó todavía",
  "aun no me llegaron", "hoy no me llegó", "no llegó nunca", "¿no les llegó el pedido?", "¿todavía no llegó?", "todavía no me llegó el mail", "no me llegó", "no llegaron las cosas", "hoyo no llegó",
  "nunca me llegó el pedido", "el pedido nunca me llegó", "nunca nos llegaron los medicamentos", "nunca me llego la compra", "nunca llegaron las pastillas", "nunca me vino el pedido", "tomo las pastillas y nunca me vino la regla",
  "nunca me llegó", "nunca nos llegaron", "el mail del pedido nunca me llegó", "nunca  me llegó el pedido", "nuncame llegó el pedido", "nunca menos llegó el pedido",
  "sigo esperando el delivery", "no me llegó el mail del pedido", "no llego a retirar el pedido", "si llegó el pedido aviso", "nunca vino", "nunca vinoteca",
  "lo mandaron a otra dirección", "lo enviaron a otro domicilio", "lo llevaron a otra dirección", "mandó el pedido a otro domicilio", "es el domicilio anterior",
  "la dirección vieja", "dirección equivocada", "el repartidor se fue", "el cadete no vino", "la moto no pasó", "el delivery tardó y no vino",
  "mando una moto y no vino", "mi moto no pasó", "voy a mandar una moto a retirar",
  // Tienda online.
  "no me llegó el mail", "no me llego la confirmación", "no llegó ningún correo", "la confirmación nunca me llegó", "el mail no llegó", "no tengo el número de pedido",
  "no tengo numero de pedido", "solo tengo el pago", "la página no me deja pagar", "la web da error", "el sitio no funciona", "la tienda online no carga",
  "el carrito no anda", "no puedo pagar", "no pude pagar", "el cupón no funciona", "cupon no aplica", "la página es linda", "telaraña web", "webinar no anda",
  // No me llegó nada.
  "no me llegó nada", "no llego nada", "aún no llegó", "todavía no me llegó", "ayer no llegó", "no me llegó ningún aviso", "no me llegó nada al mail",
  "no llego a tiempo", "A mi domicilio", "a mi domicilio",
  // Urgente.
  "es urgente", "URGENTE por favor", "si no me llaman lo cancelo", "si no llaman me voy", "voy a otro lado", "compro en otra farmacia", "¿puede alguien atenderme?",
  "¿hay alguien?", "nadie responde", "urgentemente", "lo necesito ya", "las necesito ya mismo", "necesito ya saber",
  // Receta y pago.
  "https://app.receto.com.ar/r/abc", "http://qbitos.com/x", "https://cdn.meducar.com/receta/1", "https://www.misrx.com.ar/r", "https://drapp.la/abc", "https://rcta.me/zz",
  "https://consultoriodigital3.osde.com.ar/rx", "https://consultoriodigital.osde.com.ar/rx", "https://sitio-inventado.example/receto.com.ar", "receto.com.ar",
  "https://sitio-inventado.example qbitos.com", "https://mpago.la/abc", "mpago.la/abc", "www.mercadopago.com.ar/checkout", "xmpago.la", "mi_mpago.la",
  // Consultas de envío (compuerta 14).
  "¿Cuánto sale el envío?", "cuanto cuesta el delivery", "¿cuánto cobran por la moto?", "cuánto está el cadete", "¿cuánto es hasta mi casa el envio?",
  "cuánto sale la crema", "costo del envío", "precio de envio", "valor del delivery", "el costo de la crema", "¿el envío es gratis?", "envio sin cargo",
  "envío bonificado", "gratis el envío", "¿Hacen envíos?", "tienen delivery", "¿hay reparto?", "realizan envios", "hacen descuentos", "¿llegan a mi barrio?",
  "envían hasta el centro", "¿mandan a zona norte?", "llevan en el día", "reparten por acá", "entregan a domicilio", "llegan ahora", "llegan aviso",
  "zona de envío", "zona de entrega", "zona de reparto", "zona de cobertura", "zona norte", "Quiero un ibuprofeno a domicilio", "a domicilios",
  "¿cuándo llega?", "a qué hora lo traen", "¿en cuánto llegaría el pedido?", "cuando lo mandan", "a que hora entregan", "¿cuándo abren?",
  "¿cuánto tarda el pedido?", "cuanto demora en llegar", "cuánto tarda el delivery", "¿llega hoy?", "lo traen mañana", "lo mandan en el día", "llega manana",
  "llega el lunes", "cuánto sale | el envío", "ENVÍO GRATIS", "¿CUÁNDO LLEGA?",
  // Formas raras.
  "", " ", "?", "|", "pedido\ncon salto\nsin ninguna novedad", "(reclamo)", "reclamo.", "reclamo_formal", "1reclamo", "el-reclamo", "«queja»", "queja🙂", "🙂queja",
  "NO ME LLEGÓ EL PEDIDO", "No Me Cobraron De Más", "ME COBRARON DE MÁS", "ESTÁ VENCIDO", "PÉSIMO", "DIRECCIÓN EQUIVOCADA", "VERGÜENZA", "FALTÓ UNA", "NÚMERO DE PEDIDO: no tengo el número de pedido",
  "sigo\tesperando", "sigo  esperando", "sigo\nesperando", "nadie responde", "ófalta la factura todavía", "faltaó factura nunca", "queja¼", "reclamo½ formal", "quejaⅠ", "www.pami.org.ar/receta-electronica", "https://www.pami.org.ar/r", "xpami.org.ar",
] as const;

/** Además de cada frase, la misma en mayúsculas y con el primer espacio cambiado por un salto de línea. */
function corpus(): string[] {
  const out = new Set<string>();
  for (const p of PHRASES) {
    out.add(p);
    out.add(p.toUpperCase());
    out.add(p.replace(" ", "\n"));
    out.add(`¡${p}!`);
  }
  return [...out];
}

/**
 * Expresiones que no son de ninguna regla: ejercitan lo que el traductor promete y la lista
 * de hoy no usa (el punto con un salto de línea, las clases con nombre).
 */
const PROBES = ["sigo.esperando", "\\mfalta\\M", "\\mfalt[oó]\\M", "[[:alpha:]]+[[:digit:]]", "[[:alnum:]]+ñ", "sigo[[:space:]]+esperando"];

function allExpressions(): string[] {
  const out = new Set<string>([...Object.values(SHIPPING_QUERY_PATTERNS).flat(), URGENT_REGEX, PAYMENT_LINK_REGEX, prescriptionLinkRegex(DEFAULT_PRESCRIPTION_DOMAINS), prescriptionMentionRegex(DEFAULT_PRESCRIPTION_DOMAINS), ...PROBES]);
  for (const group of [BOARD_CLAIM_PATTERNS, LEGACY_CLAIM_PATTERNS, { NOTHING_ARRIVED }]) {
    for (const patterns of Object.values(group) as ReadonlyArray<readonly MessagePattern[]>) {
      for (const p of patterns) for (const rx of [...p.all, ...(p.none ?? [])]) out.add(rx);
    }
  }
  return [...out];
}

// ── B y C. Conversaciones ────────────────────────────────────────────────────────────

type Line = [author: MessageAuthor, minute: number, text: string | null, isInternalNote?: boolean];
const CLOSING = "✅ ¡Listo! En breve te atiende una persona";

const CONVERSATIONS: Record<string, Line[]> = {
  consulta: [["customer", 0, "Hola, ¿a qué hora cierran hoy?"], ["bot", 1, "Elegí una opción"]],
  reclamoSimple: [["customer", 0, "Me cobraron de más"], ["operator", 5, "Lo revisamos"]],
  reclamoViejoYDespuesConsulta: [["customer", 0, "Esto es una vergüenza"], ["operator", 5, "Disculpe"], ["customer", 9, "¿Tienen ibuprofeno?"]],
  reclamoSoloEnElOperador: [["customer", 0, "Hola"], ["operator", 5, "Hubo una demora y un reclamo, disculpe"], ["bot", 6, "sin stock, me cobraron de más"]],
  dosMensajes: [["customer", 0, "A mi domicilio"], ["bot", 1, CLOSING], ["customer", 200, "no me llegó nada"]],
  dosMensajesAlReves: [["customer", 0, "Todavía no llegó"], ["customer", 30, "A mi domicilio"]],
  nadaSinDomicilio: [["customer", 0, "No me llegó nada"]],
  pastillasHoy: [["customer", 0, "no me llegaron las pastillas hoy"]],
  llegaronHoy: [["customer", 0, "no me llegaron hoy"]],
  nuncaMeLlego: [["customer", 0, "Compré en la tienda online y el pedido nunca me llegó"]],
  nuncaNosLlegaron: [["customer", 0, "nunca nos llegaron los medicamentos"]],
  nuncaMeLlegoSolo: [["customer", 0, "nunca me llegó"]],
  nuncaMeLlegoElMail: [["customer", 0, "el mail del pedido nunca me llegó"]],
  preguntaNoLlego: [["customer", 0, "¿no les llegó el pedido?"]],
  mailDeConfirmacion: [["customer", 0, "no me llegó el mail de confirmación"]],
  domicilioNoExacto: [["customer", 0, "Lo quiero a mi domicilio"], ["customer", 30, "No me llegó nada"]],
  domicilioDelBot: [["bot", 0, "A mi domicilio"], ["customer", 30, "No me llegó nada"]],
  nadaConConfirmacionWeb: [["customer", 0, "A mi domicilio"], ["customer", 5, "No me llegó nada"], ["customer", 6, "No me llegó el mail de confirmación"]],
  variosMotivos: [["customer", 0, "Quiero hacer un reclamo: vino roto y me cobraron dos veces"], ["customer", 2, "y falta la factura"]],
  palabrasSueltas: [["customer", 0, "¿Cuánto tarda?"], ["customer", 1, "Me dijeron que no tienen stock"], ["customer", 2, "quiero una devolución"], ["customer", 3, "está más caro"]],
  equivocadoPropio: [["customer", 0, "Perdón, me había equivocado de sucursal"]],
  sinTexto: [["customer", 0, null], ["customer", 1, ""]],
  mayusculas: [["customer", 0, "ES UNA VERGÜENZA, NO ME LLEGÓ EL PEDIDO"]],
  urgente: [["customer", 0, "Hola, es urgente"]],
  urgenteYaRespondido: [["customer", 0, "Es urgente por favor"], ["operator", 5, "Ya lo veo"]],
  urgenteRespondidoYSigue: [["customer", 0, "Es urgente"], ["operator", 5, "Ya lo veo"], ["customer", 6, "Gracias"]],
  // "¿Hay alguien?" es urgente para el tablero y una insistencia para el agente (14/12): acá va una urgencia para los dos.
  urgenteDespuesDeLaRespuesta: [["customer", 0, "Hola"], ["operator", 5, "Ya lo veo"], ["customer", 6, "Es urgente"]],
  urgenteConNotaInterna: [["customer", 0, "Es urgente"], ["operator", 5, "nota para el equipo", true]],
  urgenteConBot: [["customer", 0, "Es urgente"], ["bot", 5, "Elegí una opción"]],
  urgenteALaMismaHora: [["operator", 5, "Ya lo veo"], ["customer", 5, "Es urgente"]],
  urgenteConRespuestaDelBotYSigue: [["customer", 0, "Es urgente"], ["bot", 5, "Te paso con una persona"], ["customer", 6, "Hola"]],
  urgenteEnElOperador: [["customer", 0, "Hola"], ["operator", 5, "Es urgente que venga"], ["customer", 6, "Dale"]],
  insisteMasDeDiez: [["customer", -5, "Hola"], ["bot", 0, CLOSING], ["customer", 1, "Hola?"], ["customer", 12, "Sigo acá"]],
  insisteDiezJustos: [["bot", 0, CLOSING], ["customer", 1, "Hola?"], ["customer", 11, "Sigo acá"]],
  insisteUnSoloMensaje: [["customer", -30, "Hola"], ["bot", 0, CLOSING], ["customer", 12, "Sigo acá"]],
  insisteSinCierre: [["customer", 1, "Hola?"], ["customer", 30, "Sigo acá"]],
  insisteOperadorEnElMedio: [["bot", 0, CLOSING], ["customer", 1, "Hola?"], ["operator", 5, "Ya lo veo"], ["customer", 20, "Gracias"]],
  insisteDespuesDelOperador: [["bot", 0, CLOSING], ["customer", 1, "Hola?"], ["operator", 5, "Ya lo veo"], ["customer", 6, "Dale"], ["customer", 20, "¿Y?"]],
  insisteConNotaInterna: [["bot", 0, CLOSING], ["customer", 1, "Hola?"], ["operator", 5, "nota", true], ["customer", 20, "¿Y?"]],
  insisteDosCierres: [["bot", 0, CLOSING], ["customer", 1, "Hola?"], ["customer", 20, "¿Y?"], ["bot", 30, CLOSING]],
  insisteCierreEnElMedio: [["customer", 0, "Hola"], ["customer", 5, "Hola?"], ["bot", 6, CLOSING], ["customer", 20, "¿Y?"]],
  insisteCierreQueNoEmpiezaAsi: [["bot", 0, `Perfecto. ${CLOSING}`], ["customer", 1, "Hola?"], ["customer", 20, "¿Y?"]],
  insisteCierreDelOperador: [["operator", 0, CLOSING, true], ["customer", 1, "Hola?"], ["customer", 20, "¿Y?"]],
  insisteALaHoraDelCierre: [["bot", 0, CLOSING], ["customer", 0, "Hola?"], ["customer", 11, "¿Y?"]],
  insisteTresMensajes: [["bot", 0, CLOSING], ["customer", 1, "a"], ["customer", 4, "b"], ["customer", 11.5, "c"]],
};

const T0 = new Date("2026-11-10T15:00:00.000Z").getTime();
const DB_AUTHOR: Record<string, ConversationMessageAuthor> = { customer: "CUSTOMER", bot: "BOT", operator: "OPERATOR" };

function snapshotMessages(key: string): SnapshotMessage[] {
  return CONVERSATIONS[key]
    .map(([author, minute, text, note], i) => ({ id: `${key}-${i}`, author, isInternalNote: note === true, at: new Date(T0 + minute * 60_000), text, attachment: null }))
    .sort((a, b) => a.at.getTime() - b.at.getTime());
}

async function seed(prisma: PrismaClient): Promise<Record<string, string>> {
  const ids: Record<string, string> = {};
  let n = 0;
  for (const [key, lines] of Object.entries(CONVERSATIONS)) {
    const customer = await prisma.customer.create({ data: { phone: `telefono-inventado-${++n}` } });
    const c = await prisma.conversation.create({
      data: { customerId: customer.id, status: "SIN_ASIGNAR", source: "EMOZION", externalConversationId: `eq-${key}`, createdAt: new Date(T0 - 3_600_000) },
    });
    ids[key] = c.id;
    await prisma.conversationMessage.createMany({
      data: lines.map(([author, minute, text, note], i) => ({
        conversationId: c.id, author: DB_AUTHOR[author], body: text, isPrivate: note === true,
        sentAt: new Date(T0 + minute * 60_000), externalMessageId: `eq-${key}-${i}`,
      })),
    });
  }
  return ids;
}

async function main() {
  await withEphemeralDb("tkl_agent_gates_equivalence_smoke", async (prisma) => {
    const { loadClaimMotives, messageMatches } = await import("../../call-center/metrics/detected");
    const { loadWaitingRows } = await import("../../call-center/metrics/queue");

    const expressions = allExpressions();
    const texts = corpus();
    let boardHits = 0;

    await check(`A. ${expressions.length} expresiones por ${texts.length} textos: Postgres y la traducción coinciden`, async () => {
      const rows = await prisma.$queryRaw<Array<{ i: number; j: number }>>(Prisma.sql`
        SELECT p.i::int AS i, b.j::int AS j
        FROM unnest(${expressions}::text[]) WITH ORDINALITY AS p(rx, i)
        CROSS JOIN unnest(${texts}::text[]) WITH ORDINALITY AS b(body, j)
        WHERE b.body ~* p.rx`);
      const inPostgres = new Set(rows.map((r) => `${r.i - 1}|${r.j - 1}`));
      boardHits = inPostgres.size;
      const differences: string[] = [];
      expressions.forEach((rx, i) => {
        const js = pgToRegExp(rx);
        texts.forEach((text, j) => {
          const a = inPostgres.has(`${i}|${j}`), b = js.test(text);
          // Solo los números de expresión y de texto: el texto no va al registro.
          if (a !== b) differences.push(`expresión ${i}, texto ${j}: Postgres ${a}, JavaScript ${b}`);
        });
      });
      assert.deepEqual(differences.slice(0, 15), []);
    });

    await check("A. el conjunto de frases ejercita las reglas: toda expresión coincide con algún texto", async () => {
      assert.ok(boardHits > 300, `solo ${boardHits} coincidencias`);
      for (const rx of expressions) assert.ok(texts.some((t) => pgToRegExp(rx).test(t)), `ningún texto coincide con ${rx.slice(0, 30)}…`);
    });

    const ids = await seed(prisma);
    const keys = Object.keys(CONVERSATIONS);

    await check("B. motivos de reclamo por conversación, con las reglas combinadas del tablero", async () => {
      const board = await loadClaimMotives(Object.values(ids));
      for (const key of keys) {
        assert.deepEqual(claimSignals(snapshotMessages(key)).board, board.get(ids[key]) ?? [], key);
      }
      // Los casos esperados, para que la comparación no pase por dar todo vacío de los dos lados.
      assert.deepEqual(board.get(ids.dosMensajes), ["ENVIO_NO_LLEGO"]);
      assert.deepEqual(board.get(ids.dosMensajesAlReves), ["ENVIO_NO_LLEGO"]);
      assert.deepEqual([board.get(ids.pastillasHoy), board.get(ids.llegaronHoy)], [["ENVIO_NO_LLEGO"], ["ENVIO_NO_LLEGO"]]);
      assert.deepEqual([board.get(ids.nuncaMeLlego), board.get(ids.nuncaNosLlegaron)], [["ENVIO_NO_LLEGO"], ["ENVIO_NO_LLEGO"]]);
      assert.equal(board.has(ids.nuncaMeLlegoSolo), false);
      assert.deepEqual(board.get(ids.nuncaMeLlegoElMail), ["WEB_SIN_CONFIRMACION"]);
      assert.equal(board.has(ids.preguntaNoLlego), false);
      assert.deepEqual(board.get(ids.mailDeConfirmacion), ["WEB_SIN_CONFIRMACION"]);
      assert.deepEqual(board.get(ids.nadaConConfirmacionWeb), ["WEB_SIN_CONFIRMACION"]);
      assert.deepEqual(board.get(ids.variosMotivos), ["INCORRECTO", "FACTURA", "PAGO", "OTROS", "WEB_PAGINA"]);
      for (const none of ["consulta", "nadaSinDomicilio", "domicilioNoExacto", "domicilioDelBot", "reclamoSoloEnElOperador", "equivocadoPropio", "sinTexto", "palabrasSueltas"]) {
        assert.equal(board.has(ids[none]), false, none);
      }
    });

    await check("B. urgente e insistiendo por conversación, contra la cola del tablero", async () => {
      const rows = await loadWaitingRows(new Date(T0 - 86_400_000));
      const byId = new Map(rows.map((r) => [r.conversationId, r]));
      for (const key of keys) {
        const row = byId.get(ids[key]);
        const messages = snapshotMessages(key);
        assert.equal(isUrgent(messages), row?.urgent ?? false, `urgente: ${key}`);
        assert.equal(isInsisting(messages), row?.insisting ?? false, `insistiendo: ${key}`);
      }
      const urgent = keys.filter((k) => byId.get(ids[k])?.urgent).sort();
      assert.deepEqual(urgent, ["urgente", "urgenteConBot", "urgenteConNotaInterna", "urgenteConRespuestaDelBotYSigue", "urgenteDespuesDeLaRespuesta"]);
      const insisting = keys.filter((k) => byId.get(ids[k])?.insisting).sort();
      assert.deepEqual(insisting, ["insisteConNotaInterna", "insisteDespuesDelOperador", "insisteDosCierres", "insisteMasDeDiez", "insisteTresMensajes"]);
    });

    await check("C. la regla vieja de palabras sueltas, por conversación", async () => {
      const columns = LEGACY_CLAIM_MOTIVES.map((m) => Prisma.sql`coalesce(bool_or(${messageMatches(LEGACY_CLAIM_PATTERNS[m])}), false) AS ${Prisma.raw(`"${m}"`)}`);
      const rows = await prisma.$queryRaw<Array<{ conversationId: string } & Record<string, unknown>>>(Prisma.sql`
        SELECT m."conversationId" AS "conversationId", ${Prisma.join(columns, ", ")}
        FROM "ConversationMessage" m
        WHERE m.author = 'CUSTOMER' AND m.body IS NOT NULL
        GROUP BY 1`);
      const byId = new Map(rows.map((r) => [r.conversationId, LEGACY_CLAIM_MOTIVES.filter((m) => r[m] === true)]));
      for (const key of keys) {
        assert.deepEqual(claimSignals(snapshotMessages(key)).legacy, byId.get(ids[key]) ?? [], key);
      }
      assert.deepEqual(byId.get(ids.palabrasSueltas), ["DEMORA_SUELTA", "STOCK", "PRECIO_SUELTO", "PAGO_SUELTO"]);
      assert.deepEqual(byId.get(ids.equivocadoPropio), ["INCORRECTO_SUELTO"]);
    });
  });

  console.log(`\ngates-equivalence smoke: ${pass} ok, ${fails.length} fail`);
  if (fails.length) process.exit(1);
}

main().catch((e) => { console.error(e instanceof Error ? e.message : String(e)); process.exit(1); });
