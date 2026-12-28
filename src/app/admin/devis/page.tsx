import Link from "next/link";
import { prisma } from "@/lib/prisma";

export const dynamic = "force-dynamic";
export default async function SignedQuotesPage({ searchParams }: { searchParams: Promise<{ q?: string }> }) {
  const q = ((await searchParams).q || "").trim().slice(0, 150);
  const quotes = await prisma.quote.findMany({ where: { status: "ACCEPTED", ...(q ? { OR: [{ client: { name: { contains: q, mode: "insensitive" } } }, { quoteNumber: { contains: q, mode: "insensitive" } }] } : {}) }, include: { client: true, invoice: true, revisions: { where: { status: { in: ["DRAFT", "SUBMITTED"] } }, select: { version: true, status: true } } }, orderBy: { signedAt: "desc" }, take: 100 });
  return <section className="space-y-6">
    <header className="rounded-3xl bg-white/80 p-6 sm:p-8"><h1 className="text-3xl font-semibold">Devis signés</h1><p className="mt-3 text-sm text-[color:var(--muted)]">Préparez une révision sans modifier l’accord en cours. Seule une nouvelle signature met à jour la réservation.</p></header>
    <form className="flex gap-2" action="/admin/devis"><input className="min-w-0 flex-1 rounded-full border border-black/15 bg-white px-4 py-3" name="q" defaultValue={q} aria-label="Rechercher un client ou un numéro de devis" placeholder="Client ou numéro de devis" /><button className="rounded-full bg-[color:var(--ink)] px-5 text-white">Rechercher</button></form>
    <div className="space-y-3">{quotes.map((quote) => <Link key={quote.id} href={`/admin/devis/${quote.id}`} className="block rounded-2xl border border-black/5 bg-white/80 p-5 hover:bg-white">
      <div className="flex flex-wrap items-center justify-between gap-3"><div><p className="font-semibold">{quote.client.name}</p><p className="mt-1 text-sm">{quote.quoteNumber || "Devis"} · version {quote.currentVersion} signée</p><p className="mt-1 text-xs text-[color:var(--muted)]">{quote.startDate.toLocaleDateString("fr-FR")} → {quote.endDate.toLocaleDateString("fr-FR")}</p></div><strong>{(quote.totalAmountCents / 100).toLocaleString("fr-FR", { style: "currency", currency: "EUR" })}</strong></div>
      {quote.revisions[0] && <p className="mt-3 text-sm text-amber-800">Version {quote.revisions[0].version} : {quote.revisions[0].status === "DRAFT" ? "en préparation" : "en attente de signature"}</p>}
      {quote.invoice?.requiresAdjustment && <p className="mt-2 text-sm text-rose-700">Facture : régularisation manuelle nécessaire</p>}
    </Link>)}{!quotes.length && <p className="rounded-2xl bg-white/80 p-6 text-sm">Aucun devis signé trouvé.</p>}</div>
    {quotes.length === 100 && <p className="text-sm">Les 100 résultats les plus récents sont affichés. Utilisez la recherche pour retrouver un ancien devis.</p>}
  </section>;
}
