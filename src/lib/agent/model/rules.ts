/**
 * Modelo por reglas, para el simulador sin clave. Determinista y sin red.
 *
 * Clasifica por palabras sobre el último mensaje del cliente, redacta copiando el texto de la
 * primera entrada y da por respaldado un texto que es copia de una entrada. No pretende
 * entender: sirve para recorrer el camino completo sin un modelo de verdad.
 */
import type {
  AgentModel, ClassifyOutput, DraftOutput, ExtractOutput, Intent, Matter, ModelEntry, ModelResult, ModelTask, ModelUsage, Topic, VerifyOutput,
} from "../core/model";
import { PLACEHOLDER_LABELS, readSafeText } from "../core/pii-filter";

export const RULES_MODEL_NAME = "reglas";

const L = "\\p{L}";
const word = (source: string) => new RegExp(`(?<![${L}])(?:${source})`, "iu");

/** En orden: la primera que coincide gana. */
const TOPIC_WORDS: [Topic, RegExp][] = [
  ["atencion_por_chat", word("chat|whatsapp|por ac[aá]|toman pedidos|para pedidos|call center")],
  ["promociones", word("promo|oferta|descuento|2x1")],
  ["obras_sociales", word("obra social|prepaga|cobertura|trabajan con")],
  ["envios", word("env[ií]o|delivery|domicilio")],
  ["retiro", word("retir")],
  ["medios_de_pago", word("pag[oa]|tarjeta|efectivo|transferencia|d[eé]bito|cr[eé]dito")],
  ["tienda_online", word("tienda online|p[aá]gina|sitio|web")],
  ["servicios", word("presi[oó]n|vacuna|inyecci|servicio")],
  ["horarios", word("horario|abren|abierto|cierran|a qu[eé] hora|atienden")],
  ["sucursales", word("direcci[oó]n|d[oó]nde (?:est[aá]n|queda)|sucursal")],
];
/** "Quiero saber…" o "quiero hablar con alguien" no son un pedido. */
const ORDER = word("(?:quiero|necesito)(?!\\s+(?:saber|hablar|consultar|preguntar|que me)(?![\\p{L}]))|me mand[aá]s|pedir|encargar");
/** "¿Y mi pedido?", "¿me atienden?": pregunta por algo que ya pidió o pide que lo atiendan. */
const INSISTS = word("y mi pedido|mi pedido\\?|me (?:atienden|pueden atender|van a atender|responden|contestan)|hay alguien|sigo esperando|me env[ií]an el pedido|novedades");
/** En orden: el primero que coincide gana. */
const MATTER_WORDS: [Matter, RegExp][] = [
  ["pago_realizado", word("ya pagu[eé]|pagu[eé]|ya transfer[ií]|transfer[ií]|hice la transferencia|hice el pago|ya abon[eé]|abon[eé]|comprobante")],
  ["cancelacion", word("cancel[oaá]|cancelar|cancelen|ya no lo (?:necesito|quiero)|dar de baja el pedido")],
  ["magistral", word("magistral(?:es)?")],
  ["tope_obra_social", word("tope|cupo|cajas (?:anuales|por a[nñ]o|al a[nñ]o)")],
];
const GREETING = /^\s*(?:hola|holis|buen(?:as|os)?(?:\s+(?:d[ií]as|tardes|noches))?)[\s.!,]*$/iu;

const KEPT_MARKS: readonly string[] = [PLACEHOLDER_LABELS.OBRA_SOCIAL, PLACEHOLDER_LABELS.COBERTURA];
/** Las marcas exactas del filtro. Unos corchetes que escribió el cliente no son una marca. */
const OTHER_MARKS = new RegExp(
  `\\[(?:${Object.values(PLACEHOLDER_LABELS).filter((l) => !KEPT_MARKS.includes(l)).join("|")}|${PLACEHOLDER_LABELS.RECETA_DIGITAL}: [a-z0-9.-]{1,80})\\]`, "g");

const usage = (task: ModelTask): ModelUsage => ({ task, model: RULES_MODEL_NAME, inputTokens: 0, outputTokens: 0, ms: 0 });
const ok = <T>(task: ModelTask, value: T): ModelResult<T> => ({ ok: true, value, usage: usage(task) });

const sentence = (s: string) => (/[.!?]$/.test(s) ? s : `${s}.`);
/** El texto de una entrada: su campo `texto` si lo tiene; si no, sus campos, uno por oración. */
function entryText(entry: ModelEntry): string {
  if (entry.fields.texto) return readSafeText(entry.fields.texto);
  return Object.values(entry.fields).map((f) => sentence(readSafeText(f))).join(" ");
}

export function rulesModel(): AgentModel {
  return {
    async classify({ messages }) {
      const last = [...messages].reverse().find((m) => m.author === "cliente");
      // Las marcas del filtro ("[DIRECCIÓN]") no son palabras del cliente: no deciden el tema.
      // Las de obra social y cobertura sí se dejan: dicen de qué habla el mensaje.
      const text = last ? readSafeText(last.text).replace(OTHER_MARKS, " ") : "";
      const matter = MATTER_WORDS.find(([, rx]) => rx.test(text))?.[0] ?? null;
      const insists = INSISTS.test(text);
      const topic = matter !== null || insists ? null : TOPIC_WORDS.find(([, rx]) => rx.test(text))?.[0] ?? null;
      const intent: Intent = insists ? "insistencia" : topic !== null && /\?|^\s*(?:hacen|tienen|aceptan|trabajan|abren|cierran)/iu.test(text) ? "consulta"
        : ORDER.test(text) ? "pedido" : GREETING.test(text) ? "saludo" : topic !== null ? "consulta" : "otro";
      return ok<ClassifyOutput>("classify", { topic, intent, clear: topic !== null, matter });
    },
    async draft({ entries }) {
      const first = entries[0];
      return ok<DraftOutput>("draft", first ? { text: entryText(first), citations: [first.key] } : { text: "", citations: [] });
    },
    // No entiende un pedido: no extrae ningún ítem. El resumen sale con los datos del menú y "falta confirmar".
    async extract() {
      return ok<ExtractOutput>("extract", { items: [] });
    },
    async verify({ text, entries }) {
      const said = readSafeText(text);
      return ok<VerifyOutput>("verify", { supported: entries.some((e) => entryText(e) === said) });
    },
  };
}
