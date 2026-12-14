"use client";

import Link from "next/link";
import type { ReactNode } from "react";
import { INBOX_RETURN_KEY, inboxReturnToStore } from "@/lib/call-center/inbox-return";

/**
 * Fila de la bandeja: abre la conversación y deja guardado en la pestaña de qué bandeja se sale
 * (estado, operador, búsqueda, orden y página), para que "Volver a la bandeja" la reponga.
 * Vale solo para esa conversación y ese usuario (inbox-return.ts).
 */
export default function ConversationRowLink({
  conversationId, userId, inbox, className, children,
}: {
  conversationId: string;
  userId: string;
  /** Enlace de la bandeja como está ahora. */
  inbox: string;
  className: string;
  children: ReactNode;
}) {
  return (
    <Link
      href={`/call-center/${conversationId}`}
      className={className}
      onClick={() => {
        try { window.sessionStorage.setItem(INBOX_RETURN_KEY, inboxReturnToStore({ userId, conversationId }, inbox)); }
        catch { /* sin almacenamiento: se vuelve a la bandeja sin filtros */ }
      }}
    >
      {children}
    </Link>
  );
}
