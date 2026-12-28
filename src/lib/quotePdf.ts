import path from "node:path";
import PDFDocument from "pdfkit/js/pdfkit.standalone";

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

function parseDataUrl(dataUrl?: string | null) {
  if (!dataUrl) return null;
  const [meta, base64] = dataUrl.split(",");
  if (!base64 || !meta) return null;
  if (!meta.includes("image/png") && !meta.includes("image/jpeg")) {
    return null;
  }
  return Buffer.from(base64, "base64");
}


export async function renderQuotePdf(options: {
  quoteNumber: string;
  issuedAt: Date;
  validUntil: Date;
  companyName: string;
  companyAddress?: string | null;
  companyCity?: string | null;
  companyPostal?: string | null;
  companyPhone?: string | null;
  companyEmail?: string | null;
  companySiret?: string | null;
  clientName: string;
  clientEmail?: string | null;
  clientPhone?: string | null;
  eventLocation?: string | null;
  eventDate?: Date | null;
  notes?: string | null;
  isRevision?: boolean;
  period: string;
  lines: { label: string; quantity: number; unitPriceCents: number }[];
  totalCents: number;
  depositCents?: number;
  signatureName?: string | null;
  signatureDate?: Date | null;
  signatureData?: string | null;
  signatureImagePath?: string | null;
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
      [options.companyPostal, options.companyCity].filter(Boolean).join(" ") || "",
      left
    )
    .text(options.companyPhone || "", left)
    .text(options.companyEmail || "", left)
    .text(options.companySiret ? `SIRET : ${options.companySiret}` : "", left);

  doc
    .fontSize(20)
    .fillColor("#111")
    .text("DEVIS", right - 200, 50, { align: "right", width: 200 });
  doc
    .fontSize(9)
    .fillColor("#555")
    .text(`N° ${options.quoteNumber}`, right - 200, 75, { align: "right", width: 200 })
    .text(`Date : ${formatDate(options.issuedAt)}`, right - 200, 90, { align: "right", width: 200 })
    .text(`Valable jusqu'au : ${formatDate(options.validUntil)}`, right - 200, 105, { align: "right", width: 200 });

  doc.moveDown(4);

  doc
    .fontSize(11)
    .fillColor("#111")
    .text("Client", left)
    .moveDown(0.3);

  doc
    .fontSize(10)
    .fillColor("#333")
    .text(options.clientName, left)
    .text(options.clientEmail ? `Email : ${options.clientEmail}` : "", left)
    .text(options.clientPhone ? `Téléphone : ${options.clientPhone}` : "", left)
    .text(`Période : ${options.period}`, left);
  if (options.eventDate) doc.text(`Événement : ${formatDate(options.eventDate)}`, left);
  if (options.eventLocation) doc.text(`Lieu : ${options.eventLocation}`, left, undefined, { width: right - left });

  doc.moveDown();

  const tableTop = doc.y + 10;
  const colLabel = left;
  const colQty = left + 280;
  const colUnit = left + 340;
  const colTotal = left + 430;

  doc
    .fontSize(10)
    .fillColor("#111")
    .text("Désignation", colLabel, tableTop)
    .text("Qté", colQty, tableTop)
    .text("PU", colUnit, tableTop)
    .text("Total", colTotal, tableTop);

  doc
    .moveTo(left, tableTop + 15)
    .lineTo(right, tableTop + 15)
    .strokeColor("#ddd")
    .stroke();

  let y = tableTop + 25;
  doc.fontSize(9).fillColor("#333");

  options.lines.forEach((line) => {
    const lineTotal = line.quantity * line.unitPriceCents;
    const labelHeight = doc.heightOfString(line.label, { width: 260 });
    if (y + Math.max(labelHeight, 14) + 10 > doc.page.height - 65) {
      doc.addPage();
      doc.fontSize(10).fillColor("#111").text(`${options.quoteNumber} · suite`, left, 45);
      doc.fontSize(9).text("Désignation", colLabel, 70).text("Qté", colQty, 70).text("PU", colUnit, 70).text("Total", colTotal, 70);
      y = 95;
      doc.fontSize(9).fillColor("#333");
    }
    doc.text(line.label, colLabel, y, { width: 260 });
    doc.text(String(line.quantity), colQty, y, { width: 55 });
    doc.text(`${formatPrice(line.unitPriceCents)} €`, colUnit, y, { width: 85 });
    doc.text(`${formatPrice(lineTotal)} €`, colTotal, y, { width: right - colTotal });
    y += Math.max(labelHeight, 14) + 6;
  });

  if (options.notes) {
    if (y + 50 > doc.page.height - 60) { doc.addPage(); y = 50; }
    doc.fontSize(9).fillColor("#333").text(`Notes : ${options.notes}`, left, y + 10, { width: right - left });
    y = doc.y + 16;
  }
  if (y + 300 > doc.page.height - 50) {
    doc.addPage();
    doc.fontSize(10).fillColor("#111").text(`${options.quoteNumber} · total et accord`, left, 45);
    y = 80;
  }

  doc
    .moveTo(left, y)
    .lineTo(right, y)
    .strokeColor("#ddd")
    .stroke();

  y += 10;
  doc
    .fontSize(11)
    .fillColor("#111")
    .text(`Total : ${formatPrice(options.totalCents)} €`, colTotal - 60, y, {
      align: "right",
      width: 120,
    });

  if (options.depositCents && options.depositCents > 0) {
    y += 18;
    doc
      .fontSize(10)
      .fillColor("#333")
      .text(`Caution : ${formatPrice(options.depositCents)} €`, colTotal - 60, y, {
        align: "right",
        width: 120,
      });
  }

  doc.moveDown(3);

  const signatureY = doc.y + 10;
  doc
    .fontSize(10)
    .fillColor("#111")
    .text("Bon pour accord", left, signatureY);

  doc
    .fontSize(9)
    .fillColor("#666")
    .text(
      "En signant, le client accepte le devis et les conditions générales.",
      left,
      signatureY + 15
    );

  const signatureBoxTop = signatureY + 35;
  const signatureBoxWidth = 260;
  const signatureBoxHeight = 110;
  doc
    .rect(left, signatureBoxTop, signatureBoxWidth, signatureBoxHeight)
    .strokeColor("#ccc")
    .stroke();
  doc
    .fontSize(8)
    .fillColor("#999")
    .text("Signature client", left + 6, signatureBoxTop + signatureBoxHeight - 12);

  const signatureImage = parseDataUrl(options.signatureData);
  const signaturePath = options.signatureImagePath;
  if (signaturePath || signatureImage) {
    try {
      if (signaturePath) {
        const normalizedPath = path.resolve(signaturePath);
        doc.image(normalizedPath, left + 10, signatureBoxTop + 10, {
          width: signatureBoxWidth - 20,
          height: signatureBoxHeight - 30,
          fit: [signatureBoxWidth - 20, signatureBoxHeight - 30],
        });
      } else if (signatureImage) {
        doc.image(signatureImage, left + 10, signatureBoxTop + 10, {
          width: signatureBoxWidth - 20,
          height: signatureBoxHeight - 30,
          fit: [signatureBoxWidth - 20, signatureBoxHeight - 30],
        });
      }
    } catch {
      // Ignore signature rendering errors to avoid breaking PDF generation.
    }
  } else if (options.signatureName) {
    doc
    .fontSize(options.signatureName.length > 50 ? 11 : 18)
      .fillColor("#333")
      .font("Helvetica-Oblique")
      .text(
        options.signatureName,
        left + 12,
        signatureBoxTop + 26,
        { width: signatureBoxWidth - 24, align: "left" }
      )
      .font("Helvetica");
  }

  if (options.signatureName) {
    doc
      .fontSize(9)
      .fillColor("#333")
      .text(`Signé par : ${options.signatureName}`, left + signatureBoxWidth + 20, signatureBoxTop);
  }
  if (options.signatureDate) {
    doc
      .fontSize(9)
      .fillColor("#333")
      .text(`Le : ${formatDate(options.signatureDate)}`, left + signatureBoxWidth + 20, signatureBoxTop + 14);
  }

  doc
    .fontSize(8)
    .fillColor("#666")
    .text(
      options.isRevision ? "Cette révision remplace la précédente version signée après acceptation. Les paiements déjà enregistrés sont conservés. Une régularisation peut être nécessaire." : "Conditions : Devis valable jusqu'a la date de location. Reservation confirmee apres acceptation en ligne et acompte de 30% sous 7 jours.",
      left,
      signatureBoxTop + signatureBoxHeight + 20
    )
    .text("Conditions generales disponibles sur le site.", left)
    .text("Aucun paiement en ligne n'est demandé pour le moment.", left);

  doc.end();

  await new Promise<void>((resolve) => doc.on("end", resolve));

  return Buffer.concat(chunks);
}
