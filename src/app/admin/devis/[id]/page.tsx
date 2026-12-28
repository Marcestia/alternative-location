import Link from "next/link";
import { notFound } from "next/navigation";
import { prisma } from "@/lib/prisma";
import { readRevisionData } from "@/lib/quote-revision-data";
import { BeginRevisionForm, QuoteRevisionEditor } from "@/components/QuoteRevisionForms";

export const dynamic = "force-dynamic";
const price = (cents: number) => (cents / 100).toLocaleString("fr-FR", { style: "currency", currency: "EUR" });
export default async function QuoteVersionsPage({ params }: { params: Promise<{ id: string }> }) {
  const { id } = await params;
  const quote = await prisma.quote.findUnique({ where: { id }, include: { client: true, revisions: { orderBy: { version: "desc" } }, reservation: true, invoice: true } });
  if (!quote || quote.status !== "ACCEPTED") notFound();
  const pending = quote.revisions.find((row) => ["DRAFT", "SUBMITTED"].includes(row.status));
  const [catalog, candidates] = await Promise.all([
    prisma.item.findMany({ where: { OR: [{ active: true }, { quoteItems: { some: { quoteId: id } } }] }, select: { id: true, name: true, rentalPriceCents: true }, orderBy: { name: "asc" } }),
    quote.reservation ? Promise.resolve([]) : prisma.reservation.findMany({ where: { clientId: quote.clientId, quoteId: null, startDate: quote.startDate, endDate: quote.endDate }, select: { id: true, code: true } }),
  ]);
  const history = quote.revisions.length ? quote.revisions : [{ id: quote.id, version: 1, number: quote.quoteNumber, status: "ACCEPTED", signedAt: quote.signedAt, signedName: quote.signedName, pdfUrl: quote.pdfUrl, data: null }];
  return <section className="space-y-6">
    <Link href="/admin/devis" className="text-sm underline">Retour aux devis signés</Link>
    <header className="rounded-3xl bg-white/80 p-6 sm:p-8"><h1 className="text-2xl font-semibold">Devis de {quote.client.name}</h1><p className="mt-2 text-sm">{quote.quoteNumber} · version {quote.currentVersion} signée</p><p className="mt-2 text-sm text-[color:var(--muted)]">{quote.startDate.toLocaleDateString("fr-FR")} → {quote.endDate.toLocaleDateString("fr-FR")}</p><p className="mt-3 text-xl font-semibold">{price(quote.totalAmountCents)}</p><p className="mt-1 text-sm">Caution : {price(quote.depositAmountCents)}</p><Link className="mt-3 inline-block text-sm underline" href={`/admin/clients/${quote.clientId}`}>Modifier la fiche client</Link></header>
    {quote.invoice?.requiresAdjustment && <div role="alert" className="rounded-2xl border border-amber-300 bg-amber-50 p-5"><p className="font-semibold">Régularisation manuelle nécessaire</p><p className="mt-2 text-sm">La facture {quote.invoice.number} et les paiements ont été conservés. Elle concerne la version {quote.invoice.quoteVersion}, alors que la version {quote.currentVersion} est désormais signée. Vérifiez le complément ou l’avoir à établir.</p><Link href="/admin/factures" className="mt-2 inline-block text-sm underline">Voir les factures</Link></div>}
    <div className="rounded-3xl border border-black/5 bg-white/80 p-5 sm:p-7"><h2 className="text-xl font-semibold">{pending ? `Révision · version ${pending.version}` : "Faire évoluer le devis"}</h2><p className="mb-5 mt-2 text-sm text-[color:var(--muted)]">La version {quote.currentVersion} signée reste applicable au stock, à la réservation et à la facturation jusqu’à une nouvelle signature du client. Chaque PDF signé est conservé.</p>
      {pending ? <QuoteRevisionEditor key={`${pending.id}-${pending.editSeq}`} revision={{ id: pending.id, version: pending.version, status: pending.status, editSeq: pending.editSeq, token: pending.token, pdfUrl: pending.pdfUrl, data: readRevisionData(pending.data) }} catalog={catalog} /> : quote.reservation?.status === "CANCELLED" ? <p className="text-sm text-rose-700">La réservation est annulée. Vérifiez son état avant de créer une révision.</p> : <BeginRevisionForm quoteId={id} candidates={candidates} />}
    </div>
    <div className="rounded-3xl bg-white/80 p-5 sm:p-7"><h2 className="text-xl font-semibold">Historique des versions</h2><div className="mt-4 space-y-3">{history.map((row) => <div className="rounded-2xl border border-black/10 p-4" key={row.id}><div className="flex flex-wrap justify-between gap-3"><p className="font-semibold">{row.number || "Devis"} · version {row.version}</p><span className="text-sm">{row.status === "ACCEPTED" ? row.version === quote.currentVersion ? "Signée · en vigueur" : "Signée · archivée" : row.status === "REJECTED" ? "Abandonnée" : row.status === "DRAFT" ? "Brouillon" : "À signer"}</span></div>{row.signedAt && <p className="mt-2 text-sm">Signé par {row.signedName} le {row.signedAt.toLocaleString("fr-FR", { timeZone: "Europe/Paris" })}</p>}{row.data && <p className="mt-1 text-sm">{price(readRevisionData(row.data).totalAmountCents)}</p>}{row.pdfUrl && <a className="mt-2 inline-block text-sm underline" href={row.pdfUrl.startsWith("/pdfs/") ? row.pdfUrl : `/api/pdfs?key=${encodeURIComponent(row.pdfUrl)}`} target="_blank" rel="noreferrer">Ouvrir le PDF {row.status === "ACCEPTED" ? "signé" : "préparé"}</a>}</div>)}</div></div>
  </section>;
}
