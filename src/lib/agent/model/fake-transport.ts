/**
 * Un transporte falso para el cliente del SDK, para las pruebas: recibe el pedido HTTP que arma
 * el SDK y contesta sin salir a la red. Con esto las pruebas corren el cliente REAL (el mismo
 * código que en producción) sin llamar al servicio.
 *
 * `reply` recibe la tarea (la deduce de las instrucciones del pedido) y el cuerpo, y devuelve
 * qué contestar: una salida, un estado HTTP de error, o un error de conexión.
 */
import type { ModelTask } from "../core/model";
import { REDACTED_PROMPTS, SYSTEM_PROMPTS } from "./anthropic";

export type FakeReply =
  | { output: unknown; stopReason?: string; inputTokens?: number; outputTokens?: number }
  | { status: number; message?: string }
  | { throws: string };

export interface FakeRequest {
  task: ModelTask | null;
  url: string;
  headers: Record<string, string>;
  body: { model?: string; system?: unknown; messages?: unknown; [key: string]: unknown };
}

export interface FakeTransport {
  fetch: typeof fetch;
  requests: FakeRequest[];
}

const taskOf = (system: unknown): ModelTask | null => {
  const text = typeof system === "string" ? system : JSON.stringify(system ?? "");
  const prompts: Record<ModelTask, string> = { ...SYSTEM_PROMPTS, ...REDACTED_PROMPTS };
  return (Object.keys(prompts) as ModelTask[]).find((t) => text.includes(prompts[t].slice(0, 60))) ?? null;
};

export function fakeTransport(reply: (request: FakeRequest) => FakeReply): FakeTransport {
  const requests: FakeRequest[] = [];
  const fake = async (input: unknown, init?: { headers?: unknown; body?: unknown }): Promise<Response> => {
    const headers: Record<string, string> = {};
    new Headers(init?.headers as never).forEach((value, name) => { headers[name] = value; });
    const body = JSON.parse(typeof init?.body === "string" ? init.body : "{}") as FakeRequest["body"];
    const request: FakeRequest = { task: taskOf(body.system), url: String(input instanceof Request ? input.url : input), headers, body };
    requests.push(request);
    const r = reply(request);
    if ("throws" in r) throw new Error(r.throws);
    const json = (status: number, value: unknown) => new Response(JSON.stringify(value), { status, headers: { "content-type": "application/json", "request-id": "req_falso" } });
    if ("status" in r) return json(r.status, { type: "error", error: { type: "api_error", message: r.message ?? "error falso" } });
    return json(200, {
      id: "msg_falso", type: "message", role: "assistant", model: body.model ?? "modelo-falso",
      content: [{ type: "text", text: typeof r.output === "string" ? r.output : JSON.stringify(r.output) }],
      stop_reason: r.stopReason ?? "end_turn", stop_sequence: null,
      usage: { input_tokens: r.inputTokens ?? 900, output_tokens: r.outputTokens ?? 200 },
    });
  };
  return { fetch: fake as unknown as typeof fetch, requests };
}
