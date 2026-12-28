import { prisma } from "@/lib/prisma";
import { InvoiceStatus, QuoteStatus } from "@/generated/prisma";
import { siteConfig } from "@/lib/site";
import { isFrozenInvoice, readRevisionData } from "@/lib/quote-revision-data";
import { lockQuote, type QuoteTx } from "@/lib/quote-revisions";
import crypto from "node:crypto";
import PDFDocument from "pdfkit/js/pdfkit.standalone";
import { uploadBufferToR2 } from "@/lib/r2";

const ADVANCE_RATE_BPS = 3000;

const formatPrice = (cents: number) =>
  (cents / 100).toLocaleString("fr-FR", {
    minimumFractionDigits: 2,
    maximumFractionDigits: 2,
  });

const formatDate = (date: Date) =>
  date.toLocaleDateString("fr-FR", {
    day: "2-digit",
    month: "2-digit",
    year: "numeric",
  });

const computeAdvanceAmountCents = (totalAmountCents: number) =>
  Math.round((totalAmountCents * ADVANCE_RATE_BPS) / 10000);

export const computeBalanceDueCents = (options: {
  totalAmountCents: number;
  advanceAmountCents: number;
  advanceReceivedAt?: Date | null;
}) =>
  Math.max(
    options.totalAmountCents -
      (options.advanceReceivedAt && options.advanceAmountCents > 0
        ? options.advanceAmountCents
        : 0),
    0
  );

async function getNextInvoiceNumber(db: QuoteTx = prisma) {
  const currentYear = new Date().getFullYear();
  const sequence = await db.numberSequence.upsert({
    where: { id: "invoice" },
    update: { value: { increment: 1 } },
    create: { id: "invoice", value: 1 },
  });
  return `FAC-${currentYear}-${String(sequence.value).padStart(4, "0")}`;
}

export async function renderInvoicePdf(options: {
  invoiceNumber: string;
  issuedAt: Date;
  serviceDate?: Date | null;
  dueDate?: Date | null;
  companyName: string;
  companyAddress?: string | null;
  companyCity?: string | null;
  companyPostal?: string | null;
  companyPhone?: string | null;
  companyEmail?: string | null;
  companySiret?: string | null;
  companySiren?: string | null;
  companyLegalForm?: string | null;
  companyCapital?: string | null;
  companyVatNumber?: string | null;
  clientName: string;
  clientEmail?: string | null;
  clientPhone?: string | null;
  clientAddress?: string | null;
  clientCity?: string | null;
  clientPostal?: string | null;
  lines: { label: string; quantity: number; unitPriceCents: number }[];
  subtotalCents: number;
  taxRateBps: number;
  taxCents: number;
  totalCents: number;
  advanceRateBps?: number;
  advanceAmountCents?: number;
  advanceReceivedAt?: Date | null;
  balanceDueCents?: number;
  paymentTerms?: string | null;
  latePaymentPenalty?: string | null;
  recoveryFeeCents?: number | null;
  vatApplicable: boolean;
}) {
  const doc = new PDFDocument({ margin: 50, size: "A4" });
  const chunks: Buffer[] = [];
  doc.on("data", (chunk) => chunks.push(chunk));

  const pageWidth = doc.page.width;
  const left = doc.page.margins.left;
  const right = pageWidth - doc.page.margins.right;

  doc.fontSize(18).fillColor("#111").text(options.companyName, left, 50);
  doc
    .fontSize(9)
    .fillColor("#555")
    .text(options.companyAddress || "", left)
    .text(
      [options.companyPostal, options.companyCity].filter(Boolean).join(" ") ||
        "",
      left
    )
    .text(options.companyPhone || "", left)
    .text(options.companyEmail || "", left);

  if (options.companySiren || options.companySiret) {
    doc.text(
      options.companySiren
        ? `SIREN : ${options.companySiren}`
        : `SIRET : ${options.companySiret}`,
      left
    );
  }
  if (options.companyLegalForm || options.companyCapital) {
    doc.text(
      [options.companyLegalForm, options.companyCapital]
        .filter(Boolean)
        .join(" - "),
      left
    );
  }
  if (options.companyVatNumber) {
    doc.text(`TVA : ${options.companyVatNumber}`, left);
  }

  doc
    .fontSize(20)
    .fillColor("#111")
    .text("FACTURE", right - 200, 50, { align: "right", width: 200 });
  doc
    .fontSize(9)
    .fillColor("#555")
    .text(`N° ${options.invoiceNumber}`, right - 200, 75, {
      align: "right",
      width: 200,
    })
    .text(`Date : ${formatDate(options.issuedAt)}`, right - 200, 90, {
      align: "right",
      width: 200,
    });

  if (options.serviceDate) {
    doc.text(`Date de prestation : ${formatDate(options.serviceDate)}`,
      right - 200,
      105,
      { align: "right", width: 200 }
    );
  }
  if (options.dueDate) {
    doc.text(
      `Echeance : ${formatDate(options.dueDate)}`,
      right - 200,
      options.serviceDate ? 120 : 105,
      { align: "right", width: 200 }
    );
  }

  doc.moveDown(4);

  doc.fontSize(11).fillColor("#111").text("Client", left).moveDown(0.3);

  doc
    .fontSize(10)
    .fillColor("#333")
    .text(options.clientName, left)
    .text(options.clientEmail ? `Email : ${options.clientEmail}` : "", left)
    .text(options.clientPhone ? `Telephone : ${options.clientPhone}` : "", left)
    .text(options.clientAddress ? options.clientAddress : "", left)
    .text(
      [options.clientPostal, options.clientCity].filter(Boolean).join(" ") || "",
      left
    );

  doc.moveDown();

  const tableTop = doc.y + 10;
  const colLabel = left;
  const colQty = left + 280;
  const colUnit = left + 340;
  const colTotal = left + 430;

  doc
    .fontSize(10)
    .fillColor("#111")
    .text("Designation", colLabel, tableTop)
    .text("Qte", colQty, tableTop)
    .text("PU", colUnit, tableTop)
    .text("Total", colTotal, tableTop);

  doc.moveTo(left, tableTop + 15).lineTo(right, tableTop + 15).strokeColor("#ddd").stroke();

  let y = tableTop + 25;
  doc.fontSize(9).fillColor("#333");

  options.lines.forEach((line) => {
    const lineTotal = line.quantity * line.unitPriceCents;
    const labelHeight = doc.heightOfString(line.label, { width: 260 });
    doc.text(line.label, colLabel, y, { width: 260 });
    doc.text(String(line.quantity), colQty, y);
    doc.text(`${formatPrice(line.unitPriceCents)} EUR`, colUnit, y);
    doc.text(`${formatPrice(lineTotal)} EUR`, colTotal, y);
    y += Math.max(labelHeight, 14) + 6;
  });

  doc.moveTo(left, y).lineTo(right, y).strokeColor("#ddd").stroke();

  y += 10;
  doc
    .fontSize(10)
    .fillColor("#111")
    .text(`Total HT : ${formatPrice(options.subtotalCents)} EUR`, colTotal - 80, y, {
      align: "right",
      width: 150,
    });

  y += 15;
  if (options.vatApplicable) {
    doc
      .fontSize(10)
      .fillColor("#111")
      .text(
        `TVA (${(options.taxRateBps / 100).toFixed(2)} %) : ${formatPrice(
          options.taxCents
        )} EUR`,
        colTotal - 80,
        y,
        { align: "right", width: 150 }
      );
    y += 15;
  } else {
    doc
      .fontSize(9)
      .fillColor("#666")
      .text("TVA non applicable, art. 293 B du CGI.", left, y);
    y += 15;
  }

  doc
    .fontSize(11)
    .fillColor("#111")
    .text(`Total TTC : ${formatPrice(options.totalCents)} EUR`, colTotal - 80, y, {
      align: "right",
      width: 150,
    });

  if (options.advanceReceivedAt && options.advanceAmountCents && options.advanceAmountCents > 0) {
    y += 16;
    doc
      .fontSize(10)
      .fillColor("#111")
      .text(
        `Acompte recu (${((options.advanceRateBps || ADVANCE_RATE_BPS) / 100).toFixed(
          0
        )} %) : - ${formatPrice(options.advanceAmountCents)} EUR`,
        colTotal - 120,
        y,
        {
          align: "right",
          width: 190,
        }
      );

    y += 16;
    doc
      .fontSize(11)
      .fillColor("#111")
      .text(
        `Net a payer : ${formatPrice(
          options.balanceDueCents ?? options.totalCents
        )} EUR`,
        colTotal - 120,
        y,
        {
          align: "right",
          width: 190,
        }
      );
  }

  doc.moveDown(3);

  doc
    .fontSize(9)
    .fillColor("#555")
    .text(
      options.paymentTerms ||
        "Paiement a reception. Merci d'effectuer le reglement dans les delais.",
      left
    );

  if (options.latePaymentPenalty) {
    doc.text(options.latePaymentPenalty, left);
  }

  if (options.recoveryFeeCents && options.recoveryFeeCents > 0) {
    doc.text(
      `Indemnite forfaitaire pour frais de recouvrement (professionnels) : ${formatPrice(
        options.recoveryFeeCents
      )} EUR.`,
      left
    );
  }

  doc.end();
  await new Promise<void>((resolve) => doc.on("end", resolve));
  return Buffer.concat(chunks);
}

async function buildInvoiceDataFromQuote(quoteId: string, db: QuoteTx = prisma) {
  const quote = await db.quote.findUnique({
    where: { id: quoteId },
    include: {
      client: true,
      items: { include: { item: true } },
      lines: true,
      contactRequest: true,
    },
  });

  if (!quote || quote.status !== QuoteStatus.ACCEPTED) {
    return null;
  }

  const frozen = await db.quoteRevision.findUnique({ where: { quoteId_version: { quoteId, version: quote.currentVersion } } });
  const snapshot = frozen?.status === "ACCEPTED" ? readRevisionData(frozen.data) : null;
  const lineItems = snapshot ? [...snapshot.items, ...snapshot.lines].map((row, sortOrder) => ({ label: row.label, quantity: row.quantity, unitPriceCents: row.unitPriceCents, sortOrder })) : [
    ...quote.items.map((entry, index) => ({
      label: entry.item.name,
      quantity: entry.quantity,
      unitPriceCents: entry.unitPriceCents,
      sortOrder: index,
    })),
    ...quote.lines.map((line, index) => ({
      label: line.label,
      quantity: line.quantity,
      unitPriceCents: line.unitPriceCents,
      sortOrder: 100 + index,
    })),
  ];

  const subtotalCents = lineItems.reduce(
    (acc, entry) => acc + entry.quantity * entry.unitPriceCents,
    0
  );

  const company = await db.companySetting.findUnique({
    where: { id: "company" },
  });

  const vatApplicable = company?.vatApplicable ?? false;
  const taxRateBps = vatApplicable ? company?.vatRateBps || 0 : 0;
  const taxAmountCents = vatApplicable
    ? Math.round((subtotalCents * taxRateBps) / 10000)
    : 0;
  const totalAmountCents = subtotalCents + taxAmountCents;
  const advanceAmountCents = computeAdvanceAmountCents(totalAmountCents);

  const serviceDate = quote.eventDate ?? quote.endDate ?? quote.startDate;
  const dueDate = quote.eventDate ?? quote.endDate ?? quote.startDate;

  const reservation = await db.reservation.findFirst({
    where: {
      quoteId: quote.id,
    },
  });

  return {
    quote,
    company,
    lineItems,
    subtotalCents,
    taxRateBps,
    taxAmountCents,
    totalAmountCents,
    advanceAmountCents,
    vatApplicable,
    serviceDate,
    dueDate,
    reservationId: reservation?.id ?? null,
  };
}

export async function createInvoiceForQuoteId(quoteId: string) {
  const prepared = await prisma.$transaction(async (tx) => {
    await lockQuote(tx, quoteId);
    await tx.$queryRaw`SELECT "id" FROM "Invoice" WHERE "quoteId" = ${quoteId} FOR UPDATE`;
    const data = await buildInvoiceDataFromQuote(quoteId, tx);
    if (!data) return null;
    const existing = await tx.invoice.findUnique({ where: { quoteId } });
    if (existing && isFrozenInvoice(existing)) {
      if (existing.quoteVersion !== data.quote.currentVersion && !existing.requiresAdjustment) await tx.invoice.update({ where: { id: existing.id }, data: { requiresAdjustment: true } });
      return { invoice: existing, data, existing, skip: true };
    }
    if (existing?.pdfUrl && existing.quoteVersion === data.quote.currentVersion) return { invoice: existing, data, existing, skip: true };
    const values = {
      quoteVersion: data.quote.currentVersion, requiresAdjustment: false,
      issueDate: existing?.issueDate || new Date(), serviceDate: data.serviceDate, dueDate: data.dueDate,
      subtotalAmountCents: data.subtotalCents, taxRateBps: data.taxRateBps, taxAmountCents: data.taxAmountCents,
      totalAmountCents: data.totalAmountCents, advanceRateBps: ADVANCE_RATE_BPS, advanceAmountCents: data.advanceAmountCents,
      paymentTerms: data.company?.paymentTerms || null, latePaymentPenalty: data.company?.latePaymentPenalty || null,
      recoveryFeeCents: data.company?.recoveryFeeCents ?? 4000, clientId: data.quote.clientId, reservationId: data.reservationId,
    };
    const invoice = existing ? await tx.invoice.update({ where: { id: existing.id }, data: values }) : await tx.invoice.create({ data: { ...values, quoteId, number: await getNextInvoiceNumber(tx), status: InvoiceStatus.DRAFT } });
    await tx.invoiceLine.deleteMany({ where: { invoiceId: invoice.id } });
    if (data.lineItems.length) await tx.invoiceLine.createMany({ data: data.lineItems.map((line) => ({ invoiceId: invoice.id, ...line })) });
    return { invoice, data, existing, skip: false };
  }, { timeout: 20000 });
  if (!prepared) return null;
  const { invoice, existing, data } = prepared;
  if (prepared.skip) return invoice;
  const { quote, company, lineItems, subtotalCents, taxRateBps, taxAmountCents, totalAmountCents, advanceAmountCents, vatApplicable, serviceDate, dueDate } = data;
  const invoiceNumber = invoice.number;
  const issueDate = invoice.issueDate;

  const pdfBuffer = await renderInvoicePdf({
    invoiceNumber,
    issuedAt: issueDate,
    serviceDate,
    dueDate,
    companyName: company?.businessName || siteConfig.name,
    companyAddress: company?.address || siteConfig.address,
    companyCity: company?.city || null,
    companyPostal: company?.postalCode || null,
    companyPhone: company?.phone || siteConfig.phone,
    companyEmail: company?.email || siteConfig.email,
    companySiret: company?.siret || null,
    companySiren: company?.siren || null,
    companyLegalForm: company?.legalForm || null,
    companyCapital: company?.capital || null,
    companyVatNumber: company?.vatNumber || null,
    clientName: quote.client.name,
    clientEmail: quote.client.email,
    clientPhone: quote.client.phone,
    clientAddress: quote.client.address,
    clientCity: null,
    clientPostal: null,
    lines: lineItems,
    subtotalCents,
    taxRateBps,
    taxCents: taxAmountCents,
    totalCents: totalAmountCents,
    advanceRateBps: ADVANCE_RATE_BPS,
    advanceAmountCents,
    advanceReceivedAt: existing?.advanceReceivedAt || null,
    balanceDueCents: computeBalanceDueCents({
      totalAmountCents,
      advanceAmountCents,
      advanceReceivedAt: existing?.advanceReceivedAt || null,
    }),
    paymentTerms: company?.paymentTerms || null,
    latePaymentPenalty: company?.latePaymentPenalty || null,
    recoveryFeeCents: company?.recoveryFeeCents ?? 4000,
    vatApplicable,
  });

  const fileName = `documents/facture-${invoice.id}-v${invoice.quoteVersion}-${crypto.randomUUID()}.pdf`;
  await uploadBufferToR2({
    key: fileName,
    body: pdfBuffer,
    contentType: "application/pdf",
  });

  await prisma.invoice.updateMany({
    where: { id: invoice.id, quoteVersion: invoice.quoteVersion, status: "DRAFT", sentAt: null, paidAt: null, advanceReceivedAt: null, requiresAdjustment: false, updatedAt: invoice.updatedAt },
    data: { pdfUrl: fileName },
  });

  return invoice;
}
