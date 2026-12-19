/**
 * Guardar una versión nueva de la configuración del agente (20/12). Es el núcleo de
 * POST /api/call-center/agent/runtime-config.
 *
 * Solo Dirección, y el usuario se vuelve a leer de la base: una sesión abierta antes de una baja o
 * de un cambio de rol no alcanza. Lo que no tiene la forma exacta de una configuración no se
 * guarda. Cada cambio queda en el registro de auditoría con el modo anterior y el nuevo.
 */
import type { UserRole } from "@prisma/client";
import { canConfigureAgentRuntime } from "../../permissions";
import { parseRuntimeConfig, type RuntimeConfig } from "./config";

export interface ConfigPostDeps {
  /** El usuario de la sesión, leído de la base. `null`: no hay sesión, no existe o está dado de baja. */
  user: { id: string; role: UserRole } | null;
  body: unknown;
  /** El modo de la configuración vigente, para el registro. `null`: no hay ninguna válida. */
  previousMode(): Promise<string | null>;
  /** Guarda la versión y su registro de auditoría en una sola transacción. Devuelve el número. */
  save(config: RuntimeConfig, audit: { previousMode: string | null }): Promise<number>;
}

export type ConfigPostResult =
  | { status: 401 | 403; body: { error: string } }
  | { status: 400; body: { error: string } }
  | { status: 200; body: { data: { number: number; mode: string } } }
  | { status: 500; body: { error: string } };

export async function configPost(deps: ConfigPostDeps): Promise<ConfigPostResult> {
  if (deps.user === null) return { status: 401, body: { error: "Iniciá sesión de nuevo." } };
  if (!canConfigureAgentRuntime(deps.user)) return { status: 403, body: { error: "Solo Dirección puede cambiar la configuración del agente." } };
  const config = parseRuntimeConfig(deps.body);
  if (config === null) return { status: 400, body: { error: "La configuración no es válida. No se guardó nada." } };
  // Un modo que decide necesita dónde actuar: sin alcance todas las conversaciones quedan afuera.
  if (config.mode !== "apagado" && config.scopes.length === 0) return { status: 400, body: { error: "Para prender el agente hay que indicar la cuenta y el inbox donde actúa." } };
  try {
    const number = await deps.save(config, { previousMode: await deps.previousMode() });
    return { status: 200, body: { data: { number, mode: config.mode } } };
  } catch (e) {
    console.error("[agent/runtime-config]", e instanceof Error && /^[A-Za-z][A-Za-z0-9]{0,40}$/.test(e.name) ? e.name : "Error");
    return { status: 500, body: { error: "No se pudo guardar. No cambió nada." } };
  }
}
