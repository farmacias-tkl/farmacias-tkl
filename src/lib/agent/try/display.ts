/**
 * Página "Agente IA → Probar": los textos con que se explica una decisión.
 *
 * PURO.
 */
import type { DecisionAction, DecisionReason } from "../core/decide";

export const ACTION_LABELS: Readonly<Record<DecisionAction, string>> = {
  reply: "Responde",
  suggest: "Sugiere (no le escribe al cliente)",
  derive: "Deriva a una persona",
  silent: "No interviene",
};

export const REASON_LABELS: Readonly<Record<DecisionReason, string>> = {
  INVALID_SNAPSHOT: "La conversación llegó mal armada",
  MASTER_SWITCH_OFF: "El agente está apagado (interruptor general)",
  MODE_OFF: "El agente está en modo apagado",
  OUT_OF_SCOPE: "La conversación es de otro canal o bandeja",
  PAUSED: "La conversación tiene la etiqueta de pausa",
  RESOLVED: "La conversación está resuelta",
  UNKNOWN_PARTY: "Hay un mensaje de un autor que no se reconoce",
  ERROR_FLAGGED: "Un operador marcó un error del agente en esta conversación",
  HUMAN_ASSIGNED: "La conversación está asignada a una persona",
  HUMAN_WROTE: "Ya escribió una persona del equipo",
  PAYMENT_LINK: "Hay un link de pago: es una venta en curso",
  UNCONFIRMED_SEND: "Hay un envío del agente sin confirmar",
  MENU_ACTIVE: "El menú del bot todavía está en curso",
  NO_CUSTOMER_MESSAGE: "No hay un mensaje del cliente para responder",
  URGENT: "El cliente dice que es urgente o pide por una persona",
  INSISTING: "El cliente está insistiendo",
  PAYMENT_IN_MENU: "Habla de un pago mientras el menú del bot sigue en curso: se marca para el operador, sin escribirle",
  WINDOW_CLOSED: "La ventana de WhatsApp está cerrada",
  PRESCRIPTION_LINK: "Mandó un link de receta electrónica",
  ATTACHMENT: "Mandó un adjunto",
  CLAIM: "Es un reclamo",
  ORDER_FLOW_CLOSED: "Terminó el recorrido del menú con un pedido: corresponde el resumen para el operador",
  SHIPPING_COST: "Consulta de costo de envío",
  SHIPPING_FARE: "Costo de envío calculado por el código",
  SHIPPING_COST_DOUBT: "Costo de envío: cae en la franja de duda de la distancia",
  SHIPPING_IN_PROGRESS: "Envío en curso: pregunta cuándo llega un pedido ya hecho",
  SHIPPING_QUERY: "Pide o pregunta por un envío",
  SHIPPING_INFO: "Consulta general de envío: las zonas, y que pase la dirección para que una persona confirme el costo",
  INSURER_NOT_LISTED: "Nombra una obra social o un programa que no está en la lista",
  INSURER_NO_DATA: "No hay dato cargado de esa obra social para esa sucursal",
  INSURER_NOT_ACCEPTED: "Esa obra social no se trabaja: lo contesta una persona",
  INSURER_MODE_UNKNOWN: "No se sabe si retira o es con envío",
  CLOSING_AFTER_OPERATOR: "Solo agradece o cierra después de que lo atendió un operador: el cierre lo hace el operador",
  ORDER_REQUESTED: "Quiere hacer un pedido: lo toma una persona",
  ORDER_QUESTION: "Toma de pedido: pregunta lo que falta",
  ORDER_TAKEN: "Toma de pedido: el pedido pasó al equipo",
  ORDER_UPDATED: "Toma de pedido: anotó lo nuevo en un pedido ya pasado",
  WAIT_NOTICE: "Espera al operador: el pedido está recibido y lo toma una persona",
  ORDER_HANDED: "El pedido ya está en manos del equipo: no hace falta responder",
  CUSTOMER_INSISTS: "Pregunta por su pedido o pide que lo atiendan: pasa a una persona, con prioridad",
  CLINICAL_QUESTION: "Hace una consulta clínica (qué tomar, cuánto, con qué): pasa a una persona",
  FAREWELL: "Solo agradece después de una respuesta del agente: se despide, una vez",
  FAREWELL_ALREADY_SAID: "Vuelve a agradecer después de la despedida: no hace falta contestar",
  PAYMENT_REPORTED: "Dice que pagó: se le pide el comprobante y lo confirma el operador",
  CANCELLATION: "Quiere cancelar: lo resuelve el operador",
  COMPOUNDED: "Pide un preparado magistral: la receta pasa al laboratorio y lo sigue el operador",
  INSURER_CAP: "Pregunta por un tope de su obra social: lo resuelve el operador",
  PROGRAM_AMOUNT_ASKED: "Pregunta cuánto descuenta un programa",
  FINAL_CHECK: "El control final encontró algo con forma de dato: no se le manda nada al modelo",
  KNOWLEDGE_NOT_LOADED: "No hay conocimiento cargado",
  IDENTITY_QUESTION: "Pregunta si habla con un bot o con una persona",
  MODEL_REFUSAL: "El modelo se negó a responder",
  MODEL_INVALID_OUTPUT: "La respuesta del modelo llegó cortada o no cumple el formato",
  MODEL_ERROR: "La llamada al modelo falló",
  NO_CLEAR_TOPIC: "No hay un tema claro, o hay más de uno",
  INTENT_NOT_HANDLED: "No es una consulta que el agente responda",
  GREETING: "Solo saluda, sin decir qué necesita: el agente saluda y pregunta en qué puede ayudar, una sola vez",
  DECISION_EXPIRED: "La respuesta dejó de valer dos veces antes de mandarse: pasa a una persona",
  NO_BRANCH: "El tema depende de la sucursal y no se sabe cuál es",
  SERVICE_PRODUCT_ASKED: "Pregunta si le aplican un medicamento o producto puntual: lo confirma una persona",
  BRANCH_ASKED: "El tema depende de la sucursal y no se sabe cuál es: le pregunta al cliente, una sola vez",
  BRANCH_NOT_IDENTIFIED: "Se le preguntó la sucursal y lo que contestó no identifica ninguna",
  NO_ENTRY: "No hay nada cargado de ese tema para esa sucursal",
  OUT_OF_CALENDAR: "La fecha cae en un año sin feriados cargados",
  HOLIDAY_WITHOUT_ROW: "Es feriado y la sucursal no tiene su horario cargado",
  TOPIC_NOT_DRAFTED: "Ese tema no lo redacta el agente",
  KNOWLEDGE_ENTRY_REJECTED: "Una entrada del conocimiento no pasó el filtro",
  DAY_CHANGED: "Cambió el día mientras se decidía",
  DRAFT_REJECTED: "El texto del modelo no pasó las reglas",
  NOT_SUPPORTED: "La segunda lectura no encontró respaldo en el conocimiento",
  INSURER_ACCEPTED: "La obra social se trabaja",
  INSURER_OTHER_BRANCHES: "La obra social se trabaja en otras sucursales",
  PROGRAM_ACCEPTED: "El programa se trabaja",
  ANSWERED: "Respondió con el conocimiento cargado",
  ANSWERED_BY_CODE: "Respondió con un texto que arma el código con el conocimiento cargado",
  REDACTED: "Modo redactado: el modelo redactó la respuesta con los datos de la planilla, y el código la comprobó",
  PRICE_ASKED: "Pregunta un precio sin decir de qué: se le pregunta el producto, una vez",
  PRICE_TO_PERSON: "Pregunta un precio: lo confirma una persona",
};

export const SUMMARY_REASON_LABELS: Readonly<Record<string, string>> = {
  NOT_DUE: "No corresponde un resumen de pedido",
  NO_ORDER: "No se encontró ningún producto pedido",
  INVALID_SNAPSHOT: "La conversación llegó mal armada",
  KNOWLEDGE_NOT_LOADED: "No hay conocimiento cargado",
  EXTRACTION_FAILED: "El modelo no pudo leer el pedido",
  FINAL_CHECK: "El control final encontró algo con forma de dato: no se le manda nada al modelo",
};

export const SECOND_READING_LABELS: Readonly<Record<string, string>> = {
  supported: "la segunda lectura encontró respaldo",
  unsupported: "la segunda lectura no encontró respaldo",
  failed: "la segunda lectura falló",
  not_run: "no hubo segunda lectura",
};

export const TASK_LABELS: Readonly<Record<string, string>> = { classify: "Clasificar", draft: "Redactar", verify: "Verificar", extract: "Leer el pedido", understand: "Entender la consulta", compose: "Redactar con los datos" };

/** El lugar que eligió el modelo, con qué es: "Inventada A (sucursal)". */
export const placeLabel = (place: { kind: "sucursal" | "localidad" | "barrio"; name: string }): string => `${place.name} (${place.kind})`;
/** Una línea con lo que eligió el modelo de las listas de la planilla, para Probar y para Evaluación. */
export const choiceLabel = (choice: { services: readonly string[]; place: string | null }): string =>
  `Servicio: ${choice.services.length > 0 ? choice.services.join(", ") : "ninguno"} · Sucursal o zona: ${choice.place ?? "ninguna"}`;
