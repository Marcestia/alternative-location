import fs from "node:fs";
import nextEnv from "@next/env";
import generatedPrisma from "../src/generated/prisma/index.js";
nextEnv.loadEnvConfig(process.cwd());
const { PrismaClient } = generatedPrisma;
const db = new PrismaClient({ log: [] });
try {
  const sql = fs.readFileSync(new URL("../prisma/migrations/20261228120000_quote_revisions/migration.sql", import.meta.url), "utf8");
  await db.$transaction(async (tx) => {
    for (const statement of sql.split(/\r?\n-- statement-break\r?\n/).map((value) => value.trim()).filter(Boolean)) await tx.$executeRawUnsafe(statement);
  }, { timeout: 30000 });
  console.log("Quote revision storage is ready.");
} catch (error) {
  console.error("Quote revision setup failed:", error.code || error.name);
  process.exitCode = 1;
} finally { await db.$disconnect(); }
