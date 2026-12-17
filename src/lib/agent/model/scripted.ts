/**
 * Modelo guionado, para las pruebas: devuelve lo que la prueba le indica, incluidas salidas
 * inválidas, negativas y errores. Anota qué se le pidió, para comprobar qué llegó al modelo.
 *
 * No toca la red.
 */
import type {
  AgentModel, ClassifyInput, ClassifyOutput, ComposeInput, ComposeOutput, DraftInput, DraftOutput, ExtractInput, ExtractOutput, ModelFailure, ModelResult, ModelTask, ModelUsage, UnderstandInput, UnderstandOutput, VerifyInput, VerifyOutput,
} from "../core/model";

/** Un paso del guion: un valor (válido o no), una falla, o un error que se tira. */
export type ScriptStep<T> = { value: unknown } | { failure: ModelFailure } | { throws: string } | ((input: T) => unknown);

export interface Script {
  classify?: ScriptStep<ClassifyInput>;
  draft?: ScriptStep<DraftInput>;
  verify?: ScriptStep<VerifyInput>;
  extract?: ScriptStep<ExtractInput>;
  /** El modo redactado. */
  understand?: ScriptStep<UnderstandInput>;
  compose?: ScriptStep<ComposeInput>;
}
type AnyInput = ClassifyInput | DraftInput | VerifyInput | ExtractInput | UnderstandInput | ComposeInput;

export interface ScriptedModel extends AgentModel {
  /** Las llamadas, en orden, con lo que recibió cada una. */
  calls: Array<{ task: ModelTask; input: AnyInput }>;
}

export const SCRIPTED_MODEL_NAME = "guionado";

const usage = (task: ModelTask): ModelUsage => ({ task, model: SCRIPTED_MODEL_NAME, inputTokens: 0, outputTokens: 0, ms: 0 });

export function scriptedModel(script: Script): ScriptedModel {
  const calls: ScriptedModel["calls"] = [];
  async function run<I extends AnyInput, O>(task: ModelTask, step: ScriptStep<I> | undefined, input: I): Promise<ModelResult<O>> {
    calls.push({ task, input });
    if (step === undefined) throw new Error(`modelo guionado: no se esperaba la tarea ${task}`);
    if (typeof step === "function") return { ok: true, value: step(input) as O, usage: usage(task) };
    if ("throws" in step) throw new Error(step.throws);
    if ("failure" in step) return { ok: false, failure: step.failure, usage: usage(task) };
    return { ok: true, value: step.value as O, usage: usage(task) };
  }
  return {
    calls,
    classify: (input) => run<ClassifyInput, ClassifyOutput>("classify", script.classify, input),
    draft: (input) => run<DraftInput, DraftOutput>("draft", script.draft, input),
    verify: (input) => run<VerifyInput, VerifyOutput>("verify", script.verify, input),
    extract: (input) => run<ExtractInput, ExtractOutput>("extract", script.extract, input),
    understand: (input) => run<UnderstandInput, UnderstandOutput>("understand", script.understand, input),
    compose: (input) => run<ComposeInput, ComposeOutput>("compose", script.compose, input),
  };
}
