import { prisma } from "@/lib/prisma";
import { completeQuote, lockQuote, snapshotQuote } from "@/lib/quote-revisions";
import { sendMail } from "@/lib/mailer";
import { downloadBufferFromR2, getSignedUrlForKey } from "@/lib/r2";

// Used for quotes published before versioning was installed and initial admin approval.
export async function initialSignatureVersion(quoteId: string, manual = false) {
  return prisma.$transaction(async (tx) => {
    await lockQuote(tx, quoteId);
    const quote = await tx.quote.findUniqueOrThrow({ where: { id: quoteId }, include: completeQuote });
    const existing = await tx.quoteRevision.findUnique({ where: { quoteId_version: { quoteId, version: 1 } } });
    if (existing) return existing;
    if (quote.status === "ACCEPTED" || quote.status === "REJECTED" || (!manual && (quote.status !== "SUBMITTED" || !quote.pdfUrl))) throw new Error("Ce devis n’est pas disponible pour signature.");
    const sequence = quote.quoteNumber ? null : await tx.numberSequence.upsert({ where: { id: "quote" }, create: { id: "quote", value: 1 }, update: { value: { increment: 1 } } });
    const number = quote.quoteNumber || `DEV-${new Date().getFullYear()}-${String(sequence!.value).padStart(4, "0")}`;
    const version = await tx.quoteRevision.create({ data: { quoteId, version: 1, status: "SUBMITTED", token: quote.token, number, pdfUrl: quote.pdfUrl, publishedAt: new Date(), data: JSON.parse(JSON.stringify(await snapshotQuote(quote, tx))) } });
    await tx.quote.update({ where: { id: quoteId }, data: { status: "SUBMITTED", quoteNumber: number } });
    return version;
  });
}

export async function emailSignedVersion(quoteId: string, reservationId: string, pdf: Buffer) {
  const quote = await prisma.quote.findUniqueOrThrow({ where: { id: quoteId }, include: { client: true } });
  if (!quote.client.email || !quote.pdfUrl) return;
  const attachments = [{ filename: `${quote.quoteNumber || "devis"}-signe.pdf`, content: pdf, contentType: "application/pdf" }];
  try { attachments.push({ filename: "RIB-IBAN.pdf", content: await downloadBufferFromR2({ key: "documents/IBAN.pdf" }), contentType: "application/pdf" }); } catch { /* The RIB remains available from the company. */ }
  const link = await getSignedUrlForKey({ key: quote.pdfUrl, expiresInSeconds: 604800 });
  await sendMail({ to: quote.client.email, kind: "RESERVATION_CONFIRMATION", entityId: reservationId, clientId: quote.clientId,
    dedupeKey: `signed-quote:${quote.id}:v${quote.currentVersion}`,
    subject: `Confirmation de réservation – ${quote.quoteNumber}`,
    text: `Bonjour ${quote.client.name},\n\nVotre devis ${quote.quoteNumber} (version ${quote.currentVersion}) est signé. Cette version est désormais la référence de votre réservation.\n\nDevis signé :\n${link}\n\nRetrait du matériel à Galgon.\n${quote.currentVersion > 1 ? "Si un acompte a déjà été versé, il est conservé. Nous vous contacterons si une régularisation est nécessaire.\n" : "L’acompte de 30 % est à verser sous 7 jours.\n"}\nMerci,\nAlternative Location`,
    attachments,
  });
}
