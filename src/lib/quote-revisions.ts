import { prisma } from "@/lib/prisma";
import { Prisma } from "@/generated/prisma";
import { siteConfig } from "@/lib/site";
import { readRevisionData, isFrozenInvoice, validateRevisionRows, type RevisionData } from "@/lib/quote-revision-data";
import { CG_VERSION } from "@/lib/conditions";
import crypto from "node:crypto";

export type QuoteTx = Prisma.TransactionClient;
export const completeQuote = { client: true, contactRequest: true, items: { include: { item: true } }, lines: true, reservation: true, invoice: true } as const;
type CompleteQuote = Prisma.QuoteGetPayload<{ include: typeof completeQuote }>;
const json = (data: RevisionData) => JSON.parse(JSON.stringify(data)) as Prisma.InputJsonValue;

export async function lockQuote(tx: QuoteTx, id: string) {
  await tx.$queryRaw`SELECT "id" FROM "Quote" WHERE "id" = ${id} FOR UPDATE`;
}
export async function snapshotQuote(quote: CompleteQuote, db: QuoteTx = prisma, useSignedSnapshot = true): Promise<RevisionData> {
  const existing = useSignedSnapshot ? await db.quoteRevision.findUnique({ where: { quoteId_version: { quoteId: quote.id, version: quote.currentVersion } } }) : null;
  if (existing?.status === "ACCEPTED") return readRevisionData(existing.data);
  const company = await db.companySetting.findUnique({ where: { id: "company" } });
  return {
    startDate: quote.startDate.toISOString(), endDate: quote.endDate.toISOString(), eventDate: quote.eventDate?.toISOString() || null,
    eventLocation: quote.contactRequest.eventLocation, notes: quote.notes, totalAmountCents: quote.totalAmountCents, depositAmountCents: quote.depositAmountCents,
    items: quote.items.map((row) => ({ itemId: row.itemId, label: row.item.name, quantity: row.quantity, unitPriceCents: row.unitPriceCents })),
    lines: quote.lines.map((row) => ({ label: row.label, quantity: row.quantity, unitPriceCents: row.unitPriceCents })),
    client: { name: quote.client.name, email: quote.client.email, phone: quote.client.phone, address: quote.client.address },
    company: { name: company?.businessName || siteConfig.name, address: company?.address || siteConfig.address, city: company?.city || null, postal: company?.postalCode || null, phone: company?.phone || siteConfig.phone, email: company?.email || siteConfig.email, siret: company?.siret || null },
  };
}
export async function preserveSignedQuote(tx: QuoteTx, quote: CompleteQuote) {
  if (quote.status !== "ACCEPTED") throw new Error("Ce devis n’est pas encore signé.");
  const existing = await tx.quoteRevision.findUnique({ where: { quoteId_version: { quoteId: quote.id, version: quote.currentVersion } } });
  if (existing) return existing;
  return tx.quoteRevision.create({ data: {
    quoteId: quote.id, version: quote.currentVersion, status: "ACCEPTED", token: quote.token, number: quote.quoteNumber,
    data: json(await snapshotQuote(quote, tx)), pdfUrl: quote.pdfUrl, signedAt: quote.signedAt, signedName: quote.signedName,
    cgAcceptedAt: quote.cgAcceptedAt, cgAcceptedIp: quote.cgAcceptedIp, cgAcceptedUserAgent: quote.cgAcceptedUserAgent, cgAcceptedVersion: quote.cgAcceptedVersion,
  } });
}
export async function createRevision(quoteId: string, reservationId?: string) {
  return prisma.$transaction(async (tx) => {
    await lockQuote(tx, quoteId);
    const quote = await tx.quote.findUnique({ where: { id: quoteId }, include: completeQuote });
    if (!quote || quote.status !== "ACCEPTED") throw new Error("Seul un devis signé peut être révisé.");
    const pending = await tx.quoteRevision.findFirst({ where: { quoteId, status: { in: ["DRAFT", "SUBMITTED"] } } });
    if (pending) return pending;
    if (!quote.reservation) {
      const candidates = await tx.reservation.findMany({ where: { clientId: quote.clientId, startDate: quote.startDate, endDate: quote.endDate, quoteId: null } });
      const selected = reservationId ? candidates.find((row) => row.id === reservationId) : candidates.length === 1 ? candidates[0] : null;
      if (candidates.length > 1 && !selected) throw new Error("Plusieurs réservations correspondent. Choisissez celle à mettre à jour avant de créer la révision.");
      if (reservationId && !selected) throw new Error("Cette réservation ne correspond pas au devis.");
      if (selected) {
        if (selected.status === "CANCELLED") throw new Error("La réservation est annulée. Vérifiez son état avant de créer une révision.");
        await tx.reservation.update({ where: { id: selected.id }, data: { quoteId } });
      }
    } else if (quote.reservation.status === "CANCELLED") throw new Error("La réservation est annulée.");
    await preserveSignedQuote(tx, quote);
    const last = await tx.quoteRevision.aggregate({ where: { quoteId }, _max: { version: true } });
    const version = Math.max(quote.currentVersion, last._max.version || 1) + 1;
    const original = await tx.quoteRevision.findUnique({ where: { quoteId_version: { quoteId, version: 1 } } });
    const baseNumber = original?.number || quote.quoteNumber || `DEV-${quote.id}`;
    const signed = await snapshotQuote(quote, tx);
    const current = await snapshotQuote(quote, tx, false);
    return tx.quoteRevision.create({ data: { quoteId, version, status: "DRAFT", token: crypto.randomBytes(24).toString("hex"), number: `${baseNumber}-R${version}`, data: json({ ...signed, client: current.client, company: current.company }) } });
  }, { timeout: 15000 });
}
export async function checkRevisionStock(tx: QuoteTx, quoteId: string, data: RevisionData) {
  validateRevisionRows(data.items, data.lines);
  const reservation = await tx.reservation.findUnique({ where: { quoteId } });
  const [items, reserved, held] = await Promise.all([
    tx.item.findMany({ where: { id: { in: data.items.map((row) => row.itemId) } }, select: { id: true, totalQty: true, name: true } }),
    tx.reservationItem.findMany({ where: { reservation: { id: reservation ? { not: reservation.id } : undefined, status: { in: ["PENDING", "CONFIRMED", "IN_PROGRESS"] }, startDate: { lte: new Date(data.endDate) }, endDate: { gte: new Date(data.startDate) } } } }),
    tx.quoteItem.findMany({ where: { quote: { id: { not: quoteId }, status: "SUBMITTED", startDate: { lte: new Date(data.endDate) }, endDate: { gte: new Date(data.startDate) } } } }),
  ]);
  for (const row of data.items) {
    const item = items.find((entry) => entry.id === row.itemId);
    const busy = [...reserved, ...held].filter((entry) => entry.itemId === row.itemId).reduce((sum, entry) => sum + entry.quantity, 0);
    if (!item || row.quantity > Math.max(0, item.totalQty - busy)) throw new Error(`Stock insuffisant pour « ${row.label} ». Faites ajuster le devis avant de signer.`);
  }
}

// Quote is the operational mirror of the latest signed immutable version.
// Pending drafts never replace that mirror or the booked quantities.
export async function activateRevision(input: { revisionId: string; token: string; pdfUrl: string; signedName: string; signedAt: Date; ip: string | null; userAgent: string | null }) {
  return prisma.$transaction(async (tx) => {
    await tx.$queryRaw`SELECT pg_advisory_xact_lock(28122026, 1)::text`;
    const initial = await tx.quoteRevision.findUnique({ where: { id: input.revisionId } });
    if (!initial) throw new Error("Version introuvable.");
    await lockQuote(tx, initial.quoteId);
    const revision = await tx.quoteRevision.findUniqueOrThrow({ where: { id: input.revisionId } });
    const quote = await tx.quote.findUniqueOrThrow({ where: { id: revision.quoteId }, include: completeQuote });
    if (revision.token !== input.token) throw new Error("Ce lien ne correspond plus à la version à signer.");
    if (revision.status === "ACCEPTED") return { quoteId: quote.id, reservationId: quote.reservation?.id, duplicate: true };
    const firstSignature = revision.version === 1 && quote.currentVersion === 1 && quote.status === "SUBMITTED";
    if (revision.status !== "SUBMITTED" || revision.token !== input.token || (!firstSignature && revision.version <= quote.currentVersion)) throw new Error("Ce lien ne correspond plus à la version à signer.");
    if (quote.reservation?.status === "CANCELLED") throw new Error("Cette réservation a été annulée.");
    const data = readRevisionData(revision.data);
    await checkRevisionStock(tx, quote.id, data);
    await tx.quoteRevision.update({ where: { id: revision.id }, data: { status: "ACCEPTED", pdfUrl: input.pdfUrl, signedAt: input.signedAt, signedName: input.signedName, cgAcceptedAt: input.signedAt, cgAcceptedIp: input.ip, cgAcceptedUserAgent: input.userAgent, cgAcceptedVersion: CG_VERSION } });
    await tx.quoteItem.deleteMany({ where: { quoteId: quote.id } });
    await tx.quoteLine.deleteMany({ where: { quoteId: quote.id } });
    if (data.items.length) await tx.quoteItem.createMany({ data: data.items.map((row) => ({ quoteId: quote.id, itemId: row.itemId, quantity: row.quantity, unitPriceCents: row.unitPriceCents })) });
    if (data.lines.length) await tx.quoteLine.createMany({ data: data.lines.map((row) => ({ quoteId: quote.id, ...row })) });
    await tx.quote.update({ where: { id: quote.id }, data: { status: "ACCEPTED", currentVersion: revision.version, startDate: new Date(data.startDate), endDate: new Date(data.endDate), eventDate: data.eventDate ? new Date(data.eventDate) : null, notes: data.notes, totalAmountCents: data.totalAmountCents, depositAmountCents: data.depositAmountCents, quoteNumber: revision.number, pdfUrl: input.pdfUrl, signedAt: input.signedAt, signedName: input.signedName, signatureData: null, cgAcceptedAt: input.signedAt, cgAcceptedIp: input.ip, cgAcceptedUserAgent: input.userAgent, cgAcceptedVersion: CG_VERSION } });
    const reservationValues = { startDate: new Date(data.startDate), endDate: new Date(data.endDate), eventDate: data.eventDate ? new Date(data.eventDate) : null, eventLocation: data.eventLocation, confirmationSentAt: null };
    const reservation = await tx.reservation.upsert({ where: { quoteId: quote.id }, create: { ...reservationValues, notes: quote.contactRequest.message, quoteId: quote.id, clientId: quote.clientId, status: "CONFIRMED", code: `RES-${crypto.randomUUID()}` }, update: reservationValues });
    await tx.reservationItem.deleteMany({ where: { reservationId: reservation.id } });
    if (data.items.length) await tx.reservationItem.createMany({ data: data.items.map((row) => ({ reservationId: reservation.id, itemId: row.itemId, quantity: row.quantity, unitPriceCents: row.unitPriceCents })) });
    await tx.contactRequest.update({ where: { id: quote.contactRequestId }, data: { status: "CONFIRMED", startDate: new Date(data.startDate), endDate: new Date(data.endDate), eventDate: data.eventDate ? new Date(data.eventDate) : null, eventLocation: data.eventLocation } });
    if (quote.invoice) {
      if (isFrozenInvoice(quote.invoice)) await tx.invoice.update({ where: { id: quote.invoice.id }, data: { requiresAdjustment: true } });
      else {
        const subtotal = data.totalAmountCents;
        const tax = Math.round(subtotal * quote.invoice.taxRateBps / 10000);
        const total = subtotal + tax;
        await tx.invoiceLine.deleteMany({ where: { invoiceId: quote.invoice.id } });
        const lines = [...data.items, ...data.lines].map((row, sortOrder) => ({ invoiceId: quote.invoice!.id, label: row.label, quantity: row.quantity, unitPriceCents: row.unitPriceCents, sortOrder }));
        if (lines.length) await tx.invoiceLine.createMany({ data: lines });
        await tx.invoice.update({ where: { id: quote.invoice.id }, data: { quoteVersion: revision.version, requiresAdjustment: false, reservationId: reservation.id, subtotalAmountCents: subtotal, taxAmountCents: tax, totalAmountCents: total, advanceAmountCents: Math.round(total * quote.invoice.advanceRateBps / 10000), serviceDate: data.eventDate ? new Date(data.eventDate) : new Date(data.endDate), dueDate: data.eventDate ? new Date(data.eventDate) : new Date(data.endDate), pdfUrl: null } });
      }
    }
    return { quoteId: quote.id, reservationId: reservation.id, duplicate: false };
  }, { timeout: 20000 });
}
