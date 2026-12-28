"use server";

import { prisma } from "@/lib/prisma";
import { ContactStatus, QuoteStatus, ReservationStatus } from "@/generated/prisma";
import { redirect } from "next/navigation";

import { createInvoiceForQuoteId } from "@/lib/invoice-service";
import { headers } from "next/headers";
import { requireAdmin } from "@/lib/adminAuth";
import { activateRevision, lockQuote, snapshotQuote, completeQuote } from "@/lib/quote-revisions";
import { initialSignatureVersion, emailSignedVersion } from "@/lib/sign-quote";
import { revisionPdf } from "@/lib/revision-pdf";
import { readRevisionData, validateRevisionRows } from "@/lib/quote-revision-data";
import { revalidatePath } from "next/cache";
import crypto from "node:crypto";
import { uploadBufferToR2 } from "@/lib/r2";

const parseEuroToCents = (value: FormDataEntryValue | null) => {
  const raw = String(value || "").trim().replace(",", ".");
  const parsed = Number(raw);
  if (!Number.isFinite(parsed)) return 0;
  return Math.round(parsed * 100);
};

async function getNextQuoteNumber() {
  const currentYear = new Date().getFullYear();
  const sequence = await prisma.numberSequence.upsert({
    where: { id: "quote" },
    update: { value: { increment: 1 } },
    create: { id: "quote", value: 1 },
  });
  return `DEV-${currentYear}-${String(sequence.value).padStart(4, "0")}`;
}

export async function submitQuote(formData: FormData) {
  const token = String(formData.get("token") || "").trim();
  if (!token) {
    redirect("/devis/invalid");
  }

  const quote = await prisma.quote.findUnique({
    where: { token },
    include: { contactRequest: true },
  });

  if (!quote || quote.status !== QuoteStatus.DRAFT) {
    redirect("/devis/merci");
  }

  const items = await prisma.item.findMany({
    where: { active: true },
  });

  const selected = items
    .map((item) => {
      const raw = formData.get(`item_${item.id}`);
      const qty = Number(raw || 0);
      return {
        item,
        quantity: Number.isFinite(qty)
          ? Math.min(Math.max(0, Math.floor(qty)), item.totalQty)
          : 0,
      };
    })
    .filter((entry) => entry.quantity > 0);

  if (selected.length === 0) {
    redirect(`/devis/${token}?error=1`);
  }

  await prisma.$transaction(async (tx) => {
    await lockQuote(tx, quote.id);
    const fresh = await tx.quote.findUniqueOrThrow({ where: { id: quote.id } });
    if (fresh.status !== "DRAFT" || fresh.token !== token) throw new Error("Ce devis a déjà été soumis.");
  await tx.quoteItem.deleteMany({ where: { quoteId: quote.id } });

  let total = 0;
  for (const entry of selected) {
    total += entry.quantity * entry.item.rentalPriceCents;
    await tx.quoteItem.create({
      data: {
        quoteId: quote.id,
        itemId: entry.item.id,
        quantity: entry.quantity,
        unitPriceCents: entry.item.rentalPriceCents,
      },
    });
  }

  await tx.quote.update({
    where: { id: quote.id },
    data: {
      status: QuoteStatus.SUBMITTED,
      totalAmountCents: total,
    },
  });

  await tx.contactRequest.update({
    where: { id: quote.contactRequestId },
    data: { status: ContactStatus.QUOTE_RECEIVED },
  });

  });

  redirect("/devis/merci");
}

export async function approveQuote(formData: FormData) {
  await requireAdmin();
  const id = String(formData.get("id") || "").trim();
  const quote = await prisma.quote.findUnique({ where: { id } });
  if (!quote) redirect("/admin/demandes");
  if (quote.status === "ACCEPTED") redirect(`/admin/devis/${id}`);
  if (quote.status === "REJECTED") redirect("/admin/demandes");
  const revision = await initialSignatureVersion(id, true);
  const signedAt = new Date();
  const pdf = await revisionPdf(readRevisionData(revision.data), revision.number!, revision.publishedAt || revision.createdAt, "Validation manuelle", signedAt);
  const key = `documents/devis-${id}-v1-signed-${crypto.randomUUID()}.pdf`;
  await uploadBufferToR2({ key, body: pdf, contentType: "application/pdf" });
  const result = await activateRevision({ revisionId: revision.id, token: revision.token, pdfUrl: key, signedName: "Validation manuelle", signedAt, ip: null, userAgent: "Validation manuelle admin" });
  if (!result.duplicate) await createInvoiceForQuoteId(id);
  redirect("/admin/reservations");
}

export async function acceptQuoteByToken(formData: FormData) {
  const token = String(formData.get("token") || "").trim();
  const signatureName = String(formData.get("signatureName") || "").trim();
  if (!token || token.length > 200) redirect("/devis/invalid");
  if (!signatureName || signatureName.length > 150 || formData.get("acceptTerms") !== "on") redirect(`/devis/accept/${token}?error=1`);
  let revision = await prisma.quoteRevision.findUnique({ where: { token } });
  if (!revision) {
    const quote = await prisma.quote.findUnique({ where: { token } });
    if (!quote) redirect("/devis/invalid");
    if (quote.status === "ACCEPTED") redirect("/devis/merci");
    if (quote.status !== "SUBMITTED" || !quote.pdfUrl) redirect("/devis/invalid");
    revision = await initialSignatureVersion(quote.id);
  }
  if (revision.status === "ACCEPTED") redirect("/devis/merci");
  if (revision.status !== "SUBMITTED" || !revision.pdfUrl) redirect("/devis/invalid");
  const h = await headers();
  const signedAt = new Date();
  let result;
  let pdf: Buffer;
  try {
    pdf = await revisionPdf(readRevisionData(revision.data), revision.number!, revision.publishedAt || revision.createdAt, signatureName, signedAt);
    const key = `documents/devis-${revision.quoteId}-v${revision.version}-signed-${crypto.randomUUID()}.pdf`;
    await uploadBufferToR2({ key, body: pdf, contentType: "application/pdf" });
    result = await activateRevision({ revisionId: revision.id, token, pdfUrl: key, signedName: signatureName, signedAt, ip: (h.get("x-forwarded-for") || "").split(",")[0]?.trim() || h.get("x-real-ip"), userAgent: h.get("user-agent") });
  } catch (error) {
    const message = error instanceof Error ? error.message : "La signature a échoué. Réessayez.";
    redirect(`/devis/accept/${token}?error=2&message=${encodeURIComponent(message)}`);
  }
  if (!result.duplicate) {
    try { await createInvoiceForQuoteId(result.quoteId); } catch { console.error("Signed quote: invoice generation requires retry", result.quoteId); }
    try { if (result.reservationId) await emailSignedVersion(result.quoteId, result.reservationId, pdf!); } catch { console.error("Signed quote: confirmation email requires retry", result.quoteId); }
  }
  revalidatePath("/admin/devis");
  revalidatePath("/admin/reservations");
  revalidatePath("/admin/factures");
  redirect("/devis/merci");
}

export async function rejectQuote(formData: FormData) {
  await requireAdmin();
  const id = String(formData.get("id") || "").trim();
  if (!id) {
    redirect("/admin/demandes");
  }

  const quote = await prisma.quote.findUnique({
    where: { id },
  });

  if (!quote) {
    redirect("/admin/demandes");
  }

  await prisma.$transaction(async (tx) => {
  await lockQuote(tx, quote.id);
  const fresh = await tx.quote.findUniqueOrThrow({ where: { id: quote.id } });
  if (fresh.status === "ACCEPTED") throw new Error("Un devis signé ne peut pas être refusé. Créez une révision.");
  await tx.quote.update({
    where: { id: quote.id },
    data: { status: QuoteStatus.REJECTED },
  });

  await tx.quoteRevision.updateMany({ where: { quoteId: quote.id, status: { in: ["DRAFT", "SUBMITTED"] } }, data: { status: "REJECTED" } });
  await tx.contactRequest.update({
    where: { id: quote.contactRequestId },
    data: { status: ContactStatus.REFUSED },
  });

  });

  const [reservations, invoices] = await Promise.all([
    prisma.reservation.count({ where: { clientId: quote.clientId } }),
    prisma.invoice.count({ where: { clientId: quote.clientId } }),
  ]);

  if (reservations === 0 && invoices === 0) {
    await prisma.client.delete({ where: { id: quote.clientId } });
  }

  redirect("/admin/demandes");
}

export async function updateQuoteAdmin(formData: FormData) {
  await requireAdmin();
  const quoteId = String(formData.get("quoteId") || "").trim();
  if (!quoteId) {
    redirect("/admin/demandes");
  }

  const quote = await prisma.quote.findUnique({
    where: { id: quoteId },
    select: { startDate: true, endDate: true, status: true, updatedAt: true },
  });

  if (!quote) {
    redirect("/admin/demandes");
  }

  if (quote.status === "ACCEPTED") redirect(`/admin/devis/${quoteId}`);
  const itemIds = formData.getAll("itemId").map((value) => String(value));
  const itemQtys = formData.getAll("itemQty");
  const itemPrices = formData.getAll("itemPrice");
  const newItemIds = formData.getAll("newItemId").map((value) => String(value));
  const newItemQtys = formData.getAll("newItemQty");
  const newItemPrices = formData.getAll("newItemPrice");
  const depositAmountCents = parseEuroToCents(formData.get("depositAmount"));
  const discountAmountCents = parseEuroToCents(formData.get("discountAmount"));

  const lineLabels = formData.getAll("lineLabel").map((value) => String(value));
  const lineQtys = formData.getAll("lineQty");
  const linePrices = formData.getAll("linePrice");

  const allItemIds = Array.from(
    new Set(
      [...itemIds, ...newItemIds]
        .map((id) => id.trim())
        .filter((id) => id.length > 0)
    )
  );

  const [reservations, heldQuotes] = await Promise.all([
    prisma.reservationItem.findMany({
      where: {
        reservation: {
          status: {
            in: [
              ReservationStatus.PENDING,
              ReservationStatus.CONFIRMED,
              ReservationStatus.IN_PROGRESS,
            ],
          },
          startDate: { lte: quote.endDate },
          endDate: { gte: quote.startDate },
        },
      },
    }),
    prisma.quote.findMany({
      where: {
        status: QuoteStatus.SUBMITTED,
        id: { not: quoteId },
        startDate: { lte: quote.endDate },
        endDate: { gte: quote.startDate },
      },
      include: { items: true },
    }),
  ]);

  const reservedMap = reservations.reduce<Record<string, number>>(
    (acc, entry) => {
      acc[entry.itemId] = (acc[entry.itemId] || 0) + entry.quantity;
      return acc;
    },
    {}
  );
  heldQuotes.forEach((held) => {
    held.items.forEach((entry) => {
      reservedMap[entry.itemId] = (reservedMap[entry.itemId] || 0) + entry.quantity;
    });
  });

  const items = await prisma.item.findMany({
    where: { id: { in: allItemIds } },
  });
  const priceById = items.reduce<Record<string, number>>((acc, item) => {
    acc[item.id] = item.rentalPriceCents;
    return acc;
  }, {});
  const availableById = items.reduce<Record<string, number>>((acc, item) => {
    const reserved = reservedMap[item.id] || 0;
    acc[item.id] = Math.max(0, item.totalQty - reserved);
    return acc;
  }, {});

  const byItemId = new Map<string, { quantity: number; unitPriceCents: number }>();
  const addItemEntry = (id: string, qtyRaw: FormDataEntryValue | undefined, priceRaw: FormDataEntryValue | undefined) => {
    const qty = Number(qtyRaw || 0);
    if (!id || !Number.isFinite(qty) || qty <= 0) return;
    const available = availableById[id] ?? 0;
    if (available <= 0) return;
    const priceInput = parseEuroToCents(priceRaw ?? null);
    const unitPriceCents = priceInput > 0 ? priceInput : priceById[id] || 0;
    const existing = byItemId.get(id);
    if (!existing) {
      byItemId.set(id, { quantity: qty, unitPriceCents });
      return;
    }
    byItemId.set(id, {
      quantity: existing.quantity + qty,
      unitPriceCents: existing.unitPriceCents || unitPriceCents,
    });
  };

  itemIds.forEach((id, index) => {
    addItemEntry(id, itemQtys[index], itemPrices[index]);
  });
  newItemIds.forEach((id, index) => {
    addItemEntry(id, newItemQtys[index], newItemPrices[index]);
  });

  const quoteItems: { itemId: string; quantity: number; unitPriceCents: number }[] = [];
  byItemId.forEach((entry, itemId) => {
    const available = availableById[itemId] ?? 0;
    const finalQty = Math.min(entry.quantity, available);
    if (finalQty <= 0) return;
    quoteItems.push({
      itemId,
      quantity: finalQty,
      unitPriceCents: entry.unitPriceCents,
    });
  });

  const quoteLines: { label: string; quantity: number; unitPriceCents: number }[] =
    [];

  lineLabels.forEach((label, index) => {
    const cleanLabel = label.trim();
    if (!cleanLabel) return;
    const qty = Number(lineQtys[index] || 0);
    const priceInput = parseEuroToCents(linePrices[index] ?? null);
    if (!Number.isFinite(qty) || qty <= 0) return;
    quoteLines.push({
      label: cleanLabel,
      quantity: qty,
      unitPriceCents: priceInput,
    });
  });

  if (discountAmountCents > 0) {
    quoteLines.push({
      label: "Remise",
      quantity: 1,
      unitPriceCents: -Math.abs(discountAmountCents),
    });
  }

  const total = quoteItems.reduce((acc, entry) => acc + entry.quantity * entry.unitPriceCents, 0) +
    quoteLines.reduce((acc, entry) => acc + entry.quantity * entry.unitPriceCents, 0);

  await prisma.$transaction(async (tx) => {
    await lockQuote(tx, quoteId);
    const fresh = await tx.quote.findUniqueOrThrow({ where: { id: quoteId } });
    if (fresh.status === "ACCEPTED" || fresh.updatedAt.getTime() !== quote.updatedAt.getTime()) throw new Error("Ce devis a changé. Rechargez la page.");
    await tx.quoteRevision.deleteMany({ where: { quoteId, status: { in: ["DRAFT", "SUBMITTED"] } } });
    await tx.quoteItem.deleteMany({ where: { quoteId } });
    await tx.quoteLine.deleteMany({ where: { quoteId } });

    if (quoteItems.length > 0) {
      await tx.quoteItem.createMany({
        data: quoteItems.map((entry) => ({
          quoteId,
          itemId: entry.itemId,
          quantity: entry.quantity,
          unitPriceCents: entry.unitPriceCents,
        })),
      });
    }

    if (quoteLines.length > 0) {
      await tx.quoteLine.createMany({
        data: quoteLines.map((entry) => ({
          quoteId,
          label: entry.label,
          quantity: entry.quantity,
          unitPriceCents: entry.unitPriceCents,
        })),
      });
    }

    await tx.quote.update({
      where: { id: quoteId },
      data: { totalAmountCents: total, depositAmountCents, pdfUrl: null, token: fresh.pdfUrl ? crypto.randomBytes(24).toString("hex") : fresh.token },
    });
  });

  redirect("/admin/demandes");
}

export async function generateQuotePdf(formData: FormData) {
  await requireAdmin();
  const quoteId = String(formData.get("quoteId") || "").trim();
  if (!quoteId) redirect("/admin/demandes");
  const quote = await prisma.quote.findUnique({ where: { id: quoteId }, include: completeQuote });
  if (!quote) redirect("/admin/demandes");
  if (quote.status === "ACCEPTED") redirect(`/admin/devis/${quoteId}`);
  if (quote.status === "REJECTED") redirect("/admin/demandes");
  const snapshot = await snapshotQuote(quote);
  const total = validateRevisionRows(snapshot.items, snapshot.lines);
  const data = { ...snapshot, totalAmountCents: total };
  const quoteNumber = quote.quoteNumber || await getNextQuoteNumber();
  const pdf = await revisionPdf(data, quoteNumber, quote.updatedAt);
  const key = `documents/devis-${quote.id}-${crypto.randomUUID()}.pdf`;
  await uploadBufferToR2({ key, body: pdf, contentType: "application/pdf" });
  await prisma.$transaction(async (tx) => {
    await lockQuote(tx, quote.id);
    const fresh = await tx.quote.findUniqueOrThrow({ where: { id: quote.id } });
    if (fresh.status === "ACCEPTED" || fresh.status === "REJECTED" || fresh.updatedAt.getTime() !== quote.updatedAt.getTime()) throw new Error("Ce devis a changé. Rechargez la page.");
    const token = fresh.pdfUrl ? crypto.randomBytes(24).toString("hex") : fresh.token;
    await tx.quote.update({ where: { id: quote.id }, data: { pdfUrl: key, totalAmountCents: total, quoteNumber, status: QuoteStatus.SUBMITTED, token } });
    await tx.quoteRevision.deleteMany({ where: { quoteId: quote.id, status: { in: ["DRAFT", "SUBMITTED"] } } });
    await tx.quoteRevision.create({ data: { quoteId: quote.id, version: 1, status: "SUBMITTED", token, number: quoteNumber, pdfUrl: key, publishedAt: new Date(), data: JSON.parse(JSON.stringify(data)) } });
  });
  redirect("/admin/demandes");
}
