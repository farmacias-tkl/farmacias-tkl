/**
 * Un turno del agente: decidir, revalidar justo antes de mandar y, si la decisión dejó de valer
 * por algo que cambió, decidir de nuevo EN EL MISMO TURNO (Dirección, 16/12). Antes, una decisión
 * vencida dejaba al cliente sin respuesta hasta su próximo mensaje.
 *
 *   sigue valiendo                     se ejecuta.
 *   un freno (la tomó una persona…)    no sale nada: es el único silencio.
 *   cambió algo                        se decide otra vez, una sola. Si vuelve a vencer, deriva.
 *   se cerró la ventana de 24 horas    deriva.
 *
 * Releer la conversación y el conocimiento es de quien llama: acá no hay canal ni base. Lo usa la
 * página Probar, y es el que va a usar el canal real.
 *
 * PURO.
 */
import type { Decision, DecisionReason } from "./decide";
import type { OrderForm } from "./order-form";
import type { Revalidation, RevalidationReason } from "./revalidate";

export interface TurnRound<T> { decision: Decision; form: OrderForm | null; value: T }
export interface TurnSteps<T> {
  /** Decide con la conversación como está en ese momento. La segunda vuelta la relee. */
  decide(round: 1 | 2): Promise<TurnRound<T>>;
  /** Revalida contra la conversación y el conocimiento de ahora. */
  check(decision: Decision, form: OrderForm | null): Promise<Revalidation>;
  /** Si hay margen para otra vuelta. Sin esto, sí. */
  mayDecideAgain?(): Promise<boolean>;
}
export interface TurnResult<T> extends TurnRound<T> {
  /** La última revalidación. `discard`: no se ejecuta nada. */
  check: Revalidation;
  /** Por qué hubo que decidir de nuevo. `null`: alcanzó con la primera vuelta. */
  redecided: RevalidationReason | null;
}

/** La misma decisión, sin nada para el cliente: pasa a una persona. */
const toPerson = (d: Decision, reason: DecisionReason): Decision =>
  ({ ...d, action: "derive", reason, needsHuman: true, text: null, template: null, usedKeys: [], usedBranchNames: {}, branchSet: null });

export async function runTurn<T>(steps: TurnSteps<T>): Promise<TurnResult<T>> {
  let round = await steps.decide(1);
  let check = await steps.check(round.decision, round.form);
  let redecided: RevalidationReason | null = null;
  if (check.action === "recalculate" && (await steps.mayDecideAgain?.()) !== false) {
    redecided = check.reason;
    round = await steps.decide(2);
    check = await steps.check(round.decision, round.form);
  }
  if (check.action === "recalculate") return { ...round, decision: toPerson(round.decision, "DECISION_EXPIRED"), check, redecided };
  if (check.action === "derive") return { ...round, decision: toPerson(round.decision, check.reason === "WINDOW_CLOSED" ? "WINDOW_CLOSED" : "DECISION_EXPIRED"), check, redecided };
  return { ...round, check, redecided };
}
