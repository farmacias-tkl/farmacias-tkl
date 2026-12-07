import type { PrismaClient } from "@prisma/client";
import { buildPrismaClient } from "./prisma-log";

const globalForPrisma = globalThis as unknown as { prisma: PrismaClient | undefined };

// Qué se registra cuando una consulta falla, y por qué, está en prisma-log.ts.
export const prisma = globalForPrisma.prisma ?? buildPrismaClient(process.env.NODE_ENV);

if (process.env.NODE_ENV !== "production") globalForPrisma.prisma = prisma;
