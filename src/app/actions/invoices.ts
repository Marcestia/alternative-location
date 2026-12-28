"use server";

import { prisma } from "@/lib/prisma";
import { InvoiceStatus } from "@/generated/prisma";
import { redirect } from "next/navigation";
import { headers } from "next/headers";
import { sendMail } from "@/lib/mailer";
import { siteConfig } from "@/lib/site";
import { requireAdmin } from "@/lib/adminAuth";
import { lockQuote } from "@/lib/quote-revisions";
import { isFrozenInvoice } from "@/lib/quote-revision-data";
import crypto from "node:crypto";
import { downloadBufferFromR2, getSignedUrlForKey, uploadBufferToR2 } from "@/lib/r2";

import { createInvoiceForQuoteId, renderInvoicePdf, computeBalanceDueCents } from "@/lib/invoice-service";
const SIGNED_URL_TTL = 604800;

export async function createInvoiceFromQuote(formData: FormData) {
  await requireAdmin();
  const quoteId = String(formData.get("quoteId") || "").trim();
  if (!quoteId) {
    redirect("/admin/factures?saved=0");
  }

  const invoice = await createInvoiceForQuoteId(quoteId);
  if (!invoice) {
    redirect("/admin/factures?saved=0");
  }

  redirect("/admin/factures?saved=1");
}

export async function markInvoiceSent(formData: FormData) {
  await requireAdmin();
  const current = await prisma.invoice.findUnique({ where: { id: String(formData.get("id") || "") } });
  if (current?.requiresAdjustment) redirect("/admin/factures?error=adjustment");
  const id = String(formData.get("id") || "").trim();
  if (!id) {
    redirect("/admin/factures");
  }
  await prisma.invoice.updateMany({
    where: { id, status: { in: ["DRAFT", "SENT"] }, requiresAdjustment: false },
    data: { status: InvoiceStatus.SENT, sentAt: new Date() },
  });
  redirect("/admin/factures");
}

export async function markInvoiceSentAndEmail(formData: FormData) {
  await requireAdmin();
  const id = String(formData.get("id") || "").trim();
  if (!id) {
    redirect("/admin/factures");
  }

  const invoice = await prisma.invoice.findUnique({
    where: { id },
    include: { client: true },
  });

  if (!invoice?.client?.email || !invoice.pdfUrl) {
    redirect("/admin/factures?error=email");
  }

  if (invoice.requiresAdjustment) redirect("/admin/factures?error=adjustment");
  const headerList = await headers();
  const host = headerList.get("host") || "localhost:3001";
  const proto = headerList.get("x-forwarded-proto") || "http";
  const baseUrl = `${proto}://${host}`;

  const ribUrl = process.env.R2_PUBLIC_BASE_URL
    ? `${process.env.R2_PUBLIC_BASE_URL.replace(/\/$/, "")}/documents/IBAN.pdf`
    : `${baseUrl}/rib-placeholder.pdf`;

  const attachments = [];
  try {
    if (invoice.pdfUrl.startsWith("/pdfs/")) {
      // legacy local PDF
    } else {
      const pdfBuffer = await downloadBufferFromR2({ key: invoice.pdfUrl });
      if (pdfBuffer.length) {
        attachments.push({
          filename: "facture.pdf",
          content: pdfBuffer,
          contentType: "application/pdf",
        });
      }
    }
  } catch {
    // ignore
  }

  try {
    const ribResponse = await fetch(ribUrl);
    if (ribResponse.ok) {
      const ribBuffer = Buffer.from(await ribResponse.arrayBuffer());
      attachments.push({
        filename: "RIB-IBAN.pdf",
        content: ribBuffer,
        contentType: "application/pdf",
      });
    }
  } catch {
    // ignore
  }

  const subject = "Votre facture - Alternative Location";
  const pdfLink =
    invoice.pdfUrl && !invoice.pdfUrl.startsWith("/pdfs/")
      ? await getSignedUrlForKey({ key: invoice.pdfUrl, expiresInSeconds: SIGNED_URL_TTL })
      : `${baseUrl}${invoice.pdfUrl}`;
  const text = `Bonjour ${invoice.client.name},\n\nAlternative Location vous contacte pour votre facture.\n\nFacture (PDF) :\n${pdfLink}\n\nRIB / IBAN :\n${ribUrl}\n\nPaiement possible par cheque, espece ou virement, et en plusieurs fois si necessaire, avant la remise du materiel.\n\nBien a vous,\nAlternative Location`;
  const html = `
    <p>Bonjour ${invoice.client.name},</p>
    <p>Alternative Location vous contacte pour votre facture.</p>
    <p><strong>Facture (PDF)</strong> : <a href="${pdfLink}">Facture</a></p>
    <p><strong>RIB / IBAN</strong> : <a href="${ribUrl}">RIB / IBAN</a></p>
    <p>Paiement possible par cheque, espece ou virement, et en plusieurs fois si necessaire, avant la remise du materiel.</p>
    <p>Bien a vous,<br/>Alternative Location</p>
  `;

  await sendMail({
    to: invoice.client.email,
    kind: "INVOICE", entityId: invoice.id, clientId: invoice.clientId,
    subject,
    text,
    html,
    attachments,
  });

  await prisma.invoice.update({
    where: { id },
    data: { status: InvoiceStatus.SENT, sentAt: new Date() },
  });

  redirect("/admin/factures");
}

export async function markInvoicePaid(formData: FormData) {
  await requireAdmin();
  const id = String(formData.get("id") || "").trim();
  if (!id) {
    redirect("/admin/factures");
  }
  await prisma.invoice.update({
    where: { id },
    data: { status: InvoiceStatus.PAID, paidAt: new Date() },
  });
  redirect("/admin/factures");
}

export async function markInvoiceAdvanceReceived(formData: FormData) {
  await requireAdmin();
  const id = String(formData.get("id") || "").trim();
  if (!id) {
    redirect("/admin/factures");
  }

  await prisma.invoice.update({
    where: { id },
    data: { advanceReceivedAt: new Date() },
  });

  const invoice = await prisma.invoice.findUnique({
    where: { id },
    include: { client: true, lines: { orderBy: { sortOrder: "asc" } } },
  });

  if (invoice?.requiresAdjustment) redirect("/admin/factures?advance=1");
  if (invoice) {
    const company = await prisma.companySetting.findUnique({
      where: { id: "company" },
    });

    const pdfBuffer = await renderInvoicePdf({
      invoiceNumber: invoice.number,
      issuedAt: invoice.issueDate,
      serviceDate: invoice.serviceDate,
      dueDate: invoice.dueDate,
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
      clientName: invoice.client.name,
      clientEmail: invoice.client.email,
      clientPhone: invoice.client.phone,
      clientAddress: invoice.client.address,
      clientCity: null,
      clientPostal: null,
      lines: invoice.lines.map((line) => ({
        label: line.label,
        quantity: line.quantity,
        unitPriceCents: line.unitPriceCents,
      })),
      subtotalCents: invoice.subtotalAmountCents,
      taxRateBps: invoice.taxRateBps,
      taxCents: invoice.taxAmountCents,
      totalCents: invoice.totalAmountCents,
      advanceRateBps: invoice.advanceRateBps,
      advanceAmountCents: invoice.advanceAmountCents,
      advanceReceivedAt: invoice.advanceReceivedAt,
      balanceDueCents: computeBalanceDueCents({
        totalAmountCents: invoice.totalAmountCents,
        advanceAmountCents: invoice.advanceAmountCents,
        advanceReceivedAt: invoice.advanceReceivedAt,
      }),
      paymentTerms: invoice.paymentTerms,
      latePaymentPenalty: invoice.latePaymentPenalty,
      recoveryFeeCents: invoice.recoveryFeeCents,
      vatApplicable: (company?.vatApplicable ?? false) && invoice.taxRateBps > 0,
    });

    const fileName = `documents/facture-${invoice.id}-v${invoice.quoteVersion}-${crypto.randomUUID()}.pdf`;
    await uploadBufferToR2({
      key: fileName,
      body: pdfBuffer,
      contentType: "application/pdf",
    });

    await prisma.invoice.updateMany({
      where: { id: invoice.id, quoteVersion: invoice.quoteVersion, updatedAt: invoice.updatedAt, requiresAdjustment: false },
      data: { pdfUrl: fileName },
    });
  }

  redirect("/admin/factures?advance=1");
}

export async function regenerateInvoicePdf(formData: FormData) {
  await requireAdmin();
  const id = String(formData.get("id") || "").trim();
  if (!id) {
    redirect("/admin/factures");
  }

  const invoice = await prisma.invoice.findUnique({
    where: { id },
    include: { client: true, lines: { orderBy: { sortOrder: "asc" } }, quote: true },
  });
  if (!invoice) {
    redirect("/admin/factures");
  }

  if (isFrozenInvoice(invoice) || invoice.requiresAdjustment) redirect("/admin/factures?error=adjustment");
  const company = await prisma.companySetting.findUnique({
    where: { id: "company" },
  });

  const pdfBuffer = await renderInvoicePdf({
    invoiceNumber: invoice.number,
    issuedAt: invoice.issueDate,
    serviceDate: invoice.serviceDate,
    dueDate: invoice.dueDate,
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
    clientName: invoice.client.name,
    clientEmail: invoice.client.email,
    clientPhone: invoice.client.phone,
    clientAddress: invoice.client.address,
    clientCity: null,
    clientPostal: null,
    lines: invoice.lines.map((line) => ({
      label: line.label,
      quantity: line.quantity,
      unitPriceCents: line.unitPriceCents,
    })),
    subtotalCents: invoice.subtotalAmountCents,
    taxRateBps: invoice.taxRateBps,
    taxCents: invoice.taxAmountCents,
    totalCents: invoice.totalAmountCents,
    advanceRateBps: invoice.advanceRateBps,
    advanceAmountCents: invoice.advanceAmountCents,
    advanceReceivedAt: invoice.advanceReceivedAt,
    balanceDueCents: computeBalanceDueCents({
      totalAmountCents: invoice.totalAmountCents,
      advanceAmountCents: invoice.advanceAmountCents,
      advanceReceivedAt: invoice.advanceReceivedAt,
    }),
    paymentTerms: invoice.paymentTerms,
    latePaymentPenalty: invoice.latePaymentPenalty,
    recoveryFeeCents: invoice.recoveryFeeCents,
    vatApplicable: (company?.vatApplicable ?? false) && invoice.taxRateBps > 0,
  });

  const fileName = `documents/facture-${invoice.id}-v${invoice.quoteVersion}-${crypto.randomUUID()}.pdf`;
  await uploadBufferToR2({
    key: fileName,
    body: pdfBuffer,
    contentType: "application/pdf",
  });

  await prisma.invoice.updateMany({
    where: { id, quoteVersion: invoice.quoteVersion, updatedAt: invoice.updatedAt, status: "DRAFT", sentAt: null, paidAt: null, advanceReceivedAt: null, requiresAdjustment: false },
    data: { pdfUrl: fileName },
  });

  redirect("/admin/factures");
}

export async function deleteInvoice(formData: FormData) {
  await requireAdmin();
  const id = String(formData.get("id") || "").trim();
  if (!id) {
    redirect("/admin/factures");
  }

  await prisma.$transaction(async (tx) => {
    const found = await tx.invoice.findUnique({ where: { id } });
    if (!found) return;
    if (found.quoteId) await lockQuote(tx, found.quoteId);
    await tx.$queryRaw`SELECT "id" FROM "Invoice" WHERE "id" = ${id} FOR UPDATE`;
    const invoice = await tx.invoice.findUnique({ where: { id } });
    if (!invoice) return;
    if (isFrozenInvoice(invoice)) throw new Error("Cette facture et ses paiements doivent être conservés.");
    await tx.invoiceLine.deleteMany({ where: { invoiceId: id } });
    await tx.invoice.delete({ where: { id } });
  });
  redirect("/admin/factures");
}
