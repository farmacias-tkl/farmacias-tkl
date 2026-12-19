/**
 * Por qué una decisión quedó descartada, en palabras, para la pantalla de Operación. Un motivo
 * nuevo en el trabajador sin su texto acá no compila.
 */
import type { Skip } from "./worker";

export const SKIP_TEXT: Record<Skip, string> = {
  LEAK_GATE: "La prueba de fuga no está aprobada y vigente para la lista de obras sociales de ese momento: no se mandó, o se dejó de mandar, al modelo",
  LEAK_GATE_ERROR: "No se pudo comprobar la prueba de fuga: no se mandó, o se dejó de mandar, al modelo",
  STALE: "El mensaje ya era viejo, o entró antes de la configuración vigente (también si Dirección la cambió mientras se decidía): no se decidió",
  UNRECORDED: "Una llamada al modelo no se pudo anotar en el registro de consumo: no se decidió de nuevo; esa llamada cuenta contra el tope del día",
  BUDGET: "Sin margen en el tope de gasto del día: no se decidió",
  SWITCHED_OFF: "El agente se apagó mientras decidía: la decisión no vale",
  ATTEMPTS: "Ese mensaje ya falló tres veces: no se intenta de nuevo",
  GONE: "La conversación dejó de poder leerse mientras se decidía",
  PAUSED: "El operador pausó la conversación mientras se decidía: no se mandó, o se dejó de mandar, al modelo",
  HUMAN_ASSIGNED: "Una persona tiene la conversación: no se mandó, o se dejó de mandar, al modelo",
};
