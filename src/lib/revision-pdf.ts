import { renderQuotePdf } from "@/lib/quotePdf";
import type { RevisionData } from "@/lib/quote-revision-data";

export function revisionPdf(data: RevisionData, number: string, issuedAt: Date, signedName?: string, signedAt?: Date) {
  return renderQuotePdf({
    quoteNumber: number, issuedAt, validUntil: new Date(data.eventDate || data.startDate),
    companyName: data.company.name, companyAddress: data.company.address, companyCity: data.company.city,
    companyPostal: data.company.postal, companyPhone: data.company.phone, companyEmail: data.company.email, companySiret: data.company.siret,
    clientName: data.client.name, clientEmail: data.client.email, clientPhone: data.client.phone,
    eventLocation: data.eventLocation, eventDate: data.eventDate ? new Date(data.eventDate) : null, notes: data.notes,
    isRevision: Number(number.match(/-R(\d+)$/)?.[1] || 0) > 1,
    period: `${new Date(data.startDate).toLocaleDateString("fr-FR")} – ${new Date(data.endDate).toLocaleDateString("fr-FR")}`,
    lines: [...data.items, ...data.lines], totalCents: data.totalAmountCents, depositCents: data.depositAmountCents,
    signatureName: signedName, signatureDate: signedAt,
  });
}
