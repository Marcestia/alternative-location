"use server";

import { prisma } from "@/lib/prisma";
import { requireAdmin } from "@/lib/adminAuth";
import { createRevision, lockQuote, checkRevisionStock } from "@/lib/quote-revisions";
import { readRevisionData, money, validateRevisionRows, type RevisionActionState, type RevisionItem, type RevisionLine } from "@/lib/quote-revision-data";
import { revisionPdf } from "@/lib/revision-pdf";
import { uploadBufferToR2, downloadBufferFromR2 } from "@/lib/r2";
import { sendMail } from "@/lib/mailer";
import { revalidatePath } from "next/cache";
import { headers } from "next/headers";
import crypto from "node:crypto";

const fail = (error: unknown): RevisionActionState => ({ status: "error", message: error instanceof Error ? error.message : "L’opération a échoué. Réessayez." });
const refresh = (id: string) => { revalidatePath(`/admin/devis/${id}`); revalidatePath("/admin/devis"); };

export async function beginQuoteRevision(_state: RevisionActionState, form: FormData): Promise<RevisionActionState> {
  await requireAdmin();
  try {
    const id = String(form.get("quoteId") || "");
    await createRevision(id, String(form.get("reservationId") || "") || undefined);
    refresh(id);
    return { status: "success", message: "La révision est prête à être modifiée. Le devis signé reste applicable." };
  } catch (error) { return fail(error); }
}

export async function saveQuoteRevision(_state: RevisionActionState, form: FormData): Promise<RevisionActionState> {
  await requireAdmin();
  try {
    const id = String(form.get("revisionId") || "");
    const editSeq = Number(form.get("editSeq"));
    const items = JSON.parse(String(form.get("items") || "[]")) as RevisionItem[];
    const lines = JSON.parse(String(form.get("lines") || "[]")) as RevisionLine[];
    // Decimal strings are converted on the server; submitted totals are never trusted.
    const total = validateRevisionRows(items, lines);
    const date = (key: string, required = false) => {
      const value = String(form.get(key) || "");
      if (!value && !required) return null;
      if (!/^\d{4}-\d{2}-\d{2}$/.test(value) || !Number.isFinite(+new Date(value)) || new Date(value).toISOString().slice(0, 10) !== value) throw new Error("Vérifiez les dates du devis.");
      return new Date(value).toISOString();
    };
    const startDate = date("startDate", true)!;
    const endDate = date("endDate", true)!;
    const eventDate = date("eventDate");
    if (startDate > endDate) throw new Error("La fin de location doit suivre le début.");
    const depositAmountCents = money(form.get("deposit"));
    const revision = await prisma.$transaction(async (tx) => {
      const found = await tx.quoteRevision.findUniqueOrThrow({ where: { id } });
      await lockQuote(tx, found.quoteId);
      const current = await tx.quoteRevision.findUniqueOrThrow({ where: { id }, include: { quote: { include: { client: true } } } });
      if (!["DRAFT", "SUBMITTED"].includes(current.status) || current.version <= current.quote.currentVersion) throw new Error("Cette version ne peut plus être modifiée.");
      if (current.editSeq !== editSeq) throw new Error("Cette révision a changé. Rechargez la page avant de continuer.");
      const catalog = await tx.item.findMany({ where: { id: { in: items.map((row) => row.itemId) } }, select: { id: true, name: true } });
      if (catalog.length !== items.length) throw new Error("Un article n’existe plus dans le catalogue.");
      const data = readRevisionData(current.data);
      return tx.quoteRevision.update({ where: { id }, data: { status: "DRAFT", token: crypto.randomBytes(24).toString("hex"), pdfUrl: null, publishedAt: null, editSeq: { increment: 1 }, data: {
        ...data, startDate, endDate, eventDate, depositAmountCents, totalAmountCents: total,
        eventLocation: String(form.get("eventLocation") || "").trim().slice(0, 500) || null,
        notes: String(form.get("notes") || "").trim().slice(0, 10000) || null,
        items: items.map((row) => ({ ...row, label: catalog.find((item) => item.id === row.itemId)!.name })),
        lines: lines.map((row) => ({ label: row.label.trim(), quantity: row.quantity, unitPriceCents: row.unitPriceCents })),
        client: { name: current.quote.client.name, email: current.quote.client.email, phone: current.quote.client.phone, address: current.quote.client.address },
      } } });
    });
    refresh(revision.quoteId);
    return { status: "success", message: "Révision enregistrée. Générez son PDF avant de l’envoyer à signer. L’ancien lien de cette révision est désactivé." };
  } catch (error) { return fail(error); }
}

export async function publishQuoteRevision(_state: RevisionActionState, form: FormData): Promise<RevisionActionState> {
  await requireAdmin();
  try {
    const revision = await prisma.quoteRevision.findUniqueOrThrow({ where: { id: String(form.get("revisionId") || "") } });
    if (revision.status !== "DRAFT" || revision.editSeq !== Number(form.get("editSeq"))) throw new Error("Rechargez la révision avant de générer son PDF.");
    const data = readRevisionData(revision.data);
    const buffer = await revisionPdf(data, revision.number!, new Date());
    const key = `documents/devis-${revision.quoteId}-v${revision.version}-${crypto.randomUUID()}.pdf`;
    await uploadBufferToR2({ key, body: buffer, contentType: "application/pdf" });
    await prisma.$transaction(async (tx) => {
      await lockQuote(tx, revision.quoteId);
      await checkRevisionStock(tx, revision.quoteId, data);
      const result = await tx.quoteRevision.updateMany({ where: { id: revision.id, status: "DRAFT", editSeq: revision.editSeq }, data: { status: "SUBMITTED", pdfUrl: key, publishedAt: new Date(), token: crypto.randomBytes(24).toString("hex"), editSeq: { increment: 1 } } });
      if (!result.count) throw new Error("La révision a changé pendant la génération. Rechargez la page.");
    });
    refresh(revision.quoteId);
    return { status: "success", message: "PDF prêt. Vous pouvez envoyer cette version au client pour signature." };
  } catch (error) { return fail(error); }
}

export async function sendQuoteRevision(_state: RevisionActionState, form: FormData): Promise<RevisionActionState> {
  await requireAdmin();
  try {
    const revision = await prisma.quoteRevision.findUniqueOrThrow({ where: { id: String(form.get("revisionId") || "") }, include: { quote: { include: { client: true } } } });
    if (revision.status !== "SUBMITTED" || !revision.pdfUrl || revision.editSeq !== Number(form.get("editSeq"))) throw new Error("Enregistrez et générez d’abord le PDF de cette version.");
    const to = revision.quote.client.email;
    if (!to) throw new Error("Renseignez l’adresse e-mail du client dans sa fiche.");
    const h = await headers();
    const origin = process.env.NEXT_PUBLIC_SITE_URL || `${h.get("x-forwarded-proto") || "https"}://${h.get("host")}`;
    const link = `${origin.replace(/\/$/, "")}/devis/accept/${revision.token}`;
    const pdf = await downloadBufferFromR2({ key: revision.pdfUrl });
    await sendMail({ to, kind: "QUOTE_REVISION", entityId: revision.id, clientId: revision.quote.clientId,
      subject: `Votre devis révisé ${revision.number} – Alternative Location`,
      text: `Bonjour ${revision.quote.client.name},\n\nVoici la version ${revision.version} de votre devis (${revision.number}). Merci de la consulter et de la signer ici :\n${link}\n\nVotre dernière version signée reste applicable jusqu’à la signature de cette révision. Après signature, la nouvelle version remplacera la précédente pour votre réservation.\n\nRetrait du matériel à Galgon.\nAlternative Location`,
      attachments: [{ filename: `${revision.number}.pdf`, content: pdf, contentType: "application/pdf" }],
    });
    refresh(revision.quoteId);
    return { status: "success", message: "Révision envoyée pour signature. Son envoi et la copie cachée sont suivis dans E-mails." };
  } catch (error) { return fail(error); }
}

export async function abandonQuoteRevision(_state: RevisionActionState, form: FormData): Promise<RevisionActionState> {
  await requireAdmin();
  try {
    const id = String(form.get("revisionId") || "");
    const revision = await prisma.quoteRevision.findUniqueOrThrow({ where: { id } });
    await prisma.$transaction(async (tx) => {
      await lockQuote(tx, revision.quoteId);
      const result = await tx.quoteRevision.updateMany({ where: { id, status: { in: ["DRAFT", "SUBMITTED"] }, editSeq: Number(form.get("editSeq")) }, data: { status: "REJECTED", editSeq: { increment: 1 } } });
      if (!result.count) throw new Error("Cette révision a changé ou est déjà signée. Rechargez la page.");
    });
    refresh(revision.quoteId);
    return { status: "success", message: "Révision abandonnée. La dernière version signée reste applicable." };
  } catch (error) { return fail(error); }
}
