"use client";

import { useActionState, useState, type ReactNode } from "react";
import { beginQuoteRevision, saveQuoteRevision, publishQuoteRevision, sendQuoteRevision, abandonQuoteRevision } from "@/app/actions/quote-revisions";
import type { RevisionActionState, RevisionData } from "@/lib/quote-revision-data";

const idle: RevisionActionState = { status: "idle" };
const field = "w-full rounded-xl border border-black/15 bg-white px-3 py-2 text-sm";
const button = "rounded-full bg-[color:var(--ink)] px-5 py-2.5 text-sm font-semibold text-white disabled:opacity-50";
type Action = (state: RevisionActionState, form: FormData) => Promise<RevisionActionState>;

function Feedback({ state }: { state: RevisionActionState }) {
  return state.message ? <p role={state.status === "error" ? "alert" : "status"} className={`mt-3 text-sm ${state.status === "error" ? "text-rose-700" : "text-emerald-800"}`}>{state.message}</p> : null;
}
function Operation({ action, id, seq, label, disabled, children }: { action: Action; id: string; seq: number; label: string; disabled?: boolean; children?: ReactNode }) {
  const [state, submit, pending] = useActionState(action, idle);
  return <form action={submit} data-managed-submit="true">
    <input type="hidden" name="revisionId" value={id} /><input type="hidden" name="editSeq" value={seq} />
    {children}<button type="submit" disabled={pending || disabled} className={button}>{pending ? "En cours…" : label}</button><Feedback state={state} />
  </form>;
}
export function BeginRevisionForm({ quoteId, candidates }: { quoteId: string; candidates: { id: string; code: string }[] }) {
  const [state, submit, pending] = useActionState(beginQuoteRevision, idle);
  return <form action={submit} className="mt-4 space-y-3" data-managed-submit="true">
    <input type="hidden" name="quoteId" value={quoteId} />
    {candidates.length > 1 && <label className="block text-sm">Réservation à mettre à jour<select name="reservationId" required className={`${field} mt-2`} defaultValue=""><option value="" disabled>Choisir la réservation correspondante</option>{candidates.map((row) => <option key={row.id} value={row.id}>{row.code}</option>)}</select></label>}
    <button type="submit" className={button} disabled={pending}>{pending ? "Création…" : "Créer une révision"}</button><Feedback state={state} />
  </form>;
}

type EditorRow = { itemId?: string; label: string; quantity: string; price: string };
export function QuoteRevisionEditor({ revision, catalog }: {
  revision: { id: string; version: number; status: string; editSeq: number; token: string; pdfUrl: string | null; data: RevisionData };
  catalog: { id: string; name: string; rentalPriceCents: number }[];
}) {
  const data = revision.data;
  const [items, setItems] = useState<EditorRow[]>(data.items.map((row) => ({ ...row, quantity: String(row.quantity), price: (row.unitPriceCents / 100).toFixed(2) })));
  const [lines, setLines] = useState<EditorRow[]>(data.lines.map((row) => ({ ...row, quantity: String(row.quantity), price: (row.unitPriceCents / 100).toFixed(2) })));
  const [dirty, setDirty] = useState(false);
  const [selected, setSelected] = useState("");
  const [state, submit, pending] = useActionState(saveQuoteRevision, idle);
  const serialize = (rows: EditorRow[], isItem: boolean) => JSON.stringify(rows.map((row) => ({ ...(isItem ? { itemId: row.itemId } : {}), label: row.label, quantity: Number(row.quantity), unitPriceCents: Math.round(Number(row.price.replace(",", ".")) * 100) })));
  const total = [...items, ...lines].reduce((sum, row) => sum + Number(row.quantity) * Number(row.price.replace(",", ".")), 0);
  const update = (index: number, patch: Partial<EditorRow>, isItem: boolean) => {
    (isItem ? setItems : setLines)((rows) => rows.map((row, i) => i === index ? { ...row, ...patch } : row)); setDirty(true);
  };
  const rowFields = (row: EditorRow, index: number, isItem: boolean) => <div key={`${isItem ? row.itemId : "line"}-${index}`} className="grid items-end gap-3 rounded-2xl bg-white/70 p-3 sm:grid-cols-[minmax(0,1fr)_90px_120px_auto]">
    <label className="min-w-0 text-xs">{isItem ? "Article" : "Libellé"}{isItem ? <span className="mt-2 block py-2 text-sm font-medium">{row.label}</span> : <input className={`${field} mt-1`} value={row.label} maxLength={500} required onChange={(e) => update(index, { label: e.target.value }, false)} />}</label>
    <label className="text-xs">Quantité<input className={`${field} mt-1`} type="number" min="1" max="100000" step="1" required value={row.quantity} onChange={(e) => update(index, { quantity: e.target.value }, isItem)} /></label>
    <label className="text-xs">Prix unitaire (€)<input className={`${field} mt-1`} type="number" step="0.01" min={isItem ? "0" : undefined} required value={row.price} onChange={(e) => update(index, { price: e.target.value }, isItem)} /></label>
    <button className="px-2 py-2 text-xs text-rose-700" type="button" aria-label={`Retirer ${row.label || "la ligne"}`} onClick={() => { (isItem ? setItems : setLines)((rows) => rows.filter((_, i) => i !== index)); setDirty(true); }}>Retirer</button>
  </div>;
  return <div className="space-y-5">
    <form action={submit} className="space-y-4" data-managed-submit="true" onChange={() => setDirty(true)}>
      <input type="hidden" name="revisionId" value={revision.id} /><input type="hidden" name="editSeq" value={revision.editSeq} />
      <input type="hidden" name="items" value={serialize(items, true)} /><input type="hidden" name="lines" value={serialize(lines, false)} />
      <div className="grid gap-3 sm:grid-cols-3">
        <label className="text-sm">Début<input type="date" name="startDate" className={`${field} mt-1`} defaultValue={data.startDate.slice(0, 10)} required /></label>
        <label className="text-sm">Fin<input type="date" name="endDate" className={`${field} mt-1`} defaultValue={data.endDate.slice(0, 10)} required /></label>
        <label className="text-sm">Événement<input type="date" name="eventDate" className={`${field} mt-1`} defaultValue={data.eventDate?.slice(0, 10) || ""} /></label>
      </div>
      <label className="block text-sm">Lieu de l’événement<input name="eventLocation" className={`${field} mt-1`} maxLength={500} defaultValue={data.eventLocation || ""} /></label>
      <div className="space-y-2">{items.map((row, i) => rowFields(row, i, true))}{lines.map((row, i) => rowFields(row, i, false))}</div>
      <div className="flex flex-wrap gap-2">
        <select className={`${field} sm:max-w-sm`} aria-label="Article à ajouter" value={selected} onChange={(e) => setSelected(e.target.value)}><option value="">Choisir un article</option>{catalog.filter((row) => !items.some((item) => item.itemId === row.id)).map((row) => <option key={row.id} value={row.id}>{row.name}</option>)}</select>
        <button type="button" className="rounded-full border border-black/15 px-4 py-2 text-sm" disabled={!selected} onClick={() => { const item = catalog.find((row) => row.id === selected); if (item) { setItems([...items, { itemId: item.id, label: item.name, quantity: "1", price: (item.rentalPriceCents / 100).toFixed(2) }]); setSelected(""); setDirty(true); } }}>Ajouter l’article</button>
        <button type="button" className="rounded-full border border-black/15 px-4 py-2 text-sm" onClick={() => { setLines([...lines, { label: "", quantity: "1", price: "0.00" }]); setDirty(true); }}>Ajouter une ligne / remise</button>
      </div>
      <p className="text-xs text-[color:var(--muted)]">Pour une remise, ajoutez une ligne avec un montant négatif.</p>
      <label className="block max-w-xs text-sm">Caution (€)<input type="number" step="0.01" min="0" name="deposit" required defaultValue={(data.depositAmountCents / 100).toFixed(2)} className={`${field} mt-1`} /></label>
      <label className="block text-sm">Notes<textarea name="notes" maxLength={10000} defaultValue={data.notes || ""} className={`${field} mt-1 min-h-20`} /></label>
      <p className="text-lg font-semibold">Total de la révision : {Number.isFinite(total) ? total.toLocaleString("fr-FR", { style: "currency", currency: "EUR" }) : "À vérifier"}</p>
      <button type="submit" className={button} disabled={pending}>{pending ? "Enregistrement…" : "Enregistrer la révision"}</button><Feedback state={state} />
    </form>
    {dirty && <p className="text-sm text-amber-800" role="status">Des modifications sont en cours. Enregistrez avant de générer ou d’envoyer le PDF.</p>}
    <div className="flex flex-wrap items-start gap-4 border-t border-black/10 pt-5">
      {revision.status === "DRAFT" ? <Operation action={publishQuoteRevision} id={revision.id} seq={revision.editSeq} label="Générer le PDF à signer" disabled={dirty} /> : <>
        <a className="rounded-full border border-black/15 px-5 py-2.5 text-sm font-semibold" href={`/api/pdfs?key=${encodeURIComponent(revision.pdfUrl!)}`} target="_blank" rel="noreferrer">Voir le PDF préparé</a>
        <Operation action={sendQuoteRevision} id={revision.id} seq={revision.editSeq} label="Envoyer au client pour signature" disabled={dirty} />
        <a className="py-2.5 text-sm underline" href={`/devis/accept/${revision.token}`} target="_blank" rel="noreferrer">Ouvrir la page de signature</a>
      </>}
      <Operation action={abandonQuoteRevision} id={revision.id} seq={revision.editSeq} label="Abandonner la révision" />
    </div>
  </div>;
}
