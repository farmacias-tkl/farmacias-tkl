/**
 * Lo que recibe el núcleo del agente: una FOTO de la conversación, no un acceso a la base.
 *
 * El núcleo no conoce al proveedor ni a la base. Quien lo llama arma la foto; el núcleo decide.
 * Este archivo trae lo que usan las compuertas. El conocimiento, el modelo y la salida completa
 * se agregan con los commits que los usan.
 */
import type { ChannelAssignee, ChannelConversationStatus, ChannelScope, ConversationRef } from "../channel/types";

export type MessageAuthor = "customer" | "bot" | "operator" | "agent" | "unknown";

export type AttachmentKind = "image" | "file" | "audio" | "video" | "other";

export interface SnapshotMessage {
  /** Identificador opaco del mensaje. Sale en las decisiones: no puede llevar un nombre, un teléfono ni texto. */
  id: string;
  author: MessageAuthor;
  /** Nota interna entre operadores: el cliente no la ve. */
  isInternalNote: boolean;
  at: Date;
  /** `null` si el mensaje no trae texto (solo un adjunto). */
  text: string | null;
  attachment: AttachmentKind | null;
}

/** Cómo va a recibir el pedido el cliente: lo retira en una sucursal o se lo envían. */
export type OrderMode = "pickup" | "delivery";

/** Apagado, solo sugerir, responder temas habilitados, ampliado (plan, 2.4). */
export type AgentMode = "off" | "suggest" | "reply" | "extended";

/** Los servicios de mapas que se pueden elegir (geo/provider.ts). */
export type GeoProvider = "georef" | "google";

export interface AgentConfig {
  mode: AgentMode;
  enabledTopics: readonly string[];
  /** Dónde puede actuar el agente: proveedor, cuenta, inbox y canal. */
  scopes: readonly ChannelScope[];
  /** Dominios de las plataformas de receta, como fragmentos de expresión (gate-patterns.ts). */
  prescriptionDomains: readonly string[];
  /** Con qué servicio se ubica lo que escribe el cliente (15/12 y 17/12). Sin el campo, apagada: no sale nada. */
  geolocation?: GeoProvider;
  /**
   * Los tres usos del servicio de mapas, cada uno con su interruptor (19/12): la sucursal más cercana, la zona de un pedido con envío y el
   * cálculo del costo. Sin el campo, `geolocation` vale para los tres. Con el campo, cada uso sale solo con el suyo en `true`; con el suyo
   * apagado, ese uso se comporta como con la geolocalización apagada. Sin `geolocation` no sale nada, digan lo que digan.
   */
  geoUses?: { nearness: boolean; zone: boolean; fare: boolean };
  /** Cómo contesta las consultas informativas. Sin el campo, como siempre; "redactado" (17/12): el modelo redacta con los datos que le pasa el código (redacted.ts). */
  replyStyle?: "redactado";
  /**
   * Con conversaciones reales (22/12): un tema que no está habilitado pasa a una persona. No se redacta, no queda como
   * sugerencia y no se consulta el mapa por él. Sin el campo, como Probar: el tema apagado queda como sugerencia.
   */
  draftOnlyEnabledTopics?: boolean;
}

export interface ConversationSnapshot {
  ref: ConversationRef;
  status: ChannelConversationStatus;
  assignee: ChannelAssignee;
  labels: readonly string[];
  /** En orden, del más viejo al más nuevo. */
  messages: readonly SnapshotMessage[];
  /** El mensaje que disparó el trabajo. */
  triggerMessageId: string;
  /**
   * Se decide porque pasó el tiempo (la espera al operador, 12/12), no por un mensaje nuevo. No
   * se llama al modelo ni se vuelve a decidir lo del último mensaje.
   */
  clock?: boolean;
  now: Date;
  /**
   * Dónde empieza el tramo actual: la última reapertura, o el inicio de la conversación. Una
   * reapertura es un cambio de estado y puede no dejar ningún mensaje, así que no se deduce de
   * los mensajes. `null` si quien arma la foto no lo sabe: entonces no hay resumen de pedido.
   */
  segmentStartAt: Date | null;
  pending: {
    /** Hay un envío del agente que no se sabe si salió. */
    unconfirmedAgentSend: boolean;
    /** Un operador marcó como error una respuesta del agente en esta conversación. */
    errorFlagged: boolean;
  };
  /**
   * La sucursal de la conversación, ya resuelta por quien arma la foto (sale de la etiqueta de
   * sucursal). Sin ella no se responde nada que dependa de una sucursal: se deriva.
   */
  branchId?: string | null;
  /**
   * La modalidad del pedido, ya resuelta por quien arma la foto (sale de la etiqueta de modalidad
   * o de la opción del menú). `null` si no se sabe: lo que depende de ella deriva.
   */
  orderMode?: OrderMode | null;
  /** La versión de la configuración de métricas (horarios del call center) con la que se armó la foto. */
  metricsConfigVersion?: number | null;
  /** El nombre del contacto según el canal. Solo lo usa el filtro, para reemplazarlo. */
  contactNames?: readonly string[];
  /** El interruptor general (variable de entorno). Aparte del modo, que está en la configuración. */
  masterSwitch: boolean;
  config: AgentConfig;
}
