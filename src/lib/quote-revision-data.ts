export type RevisionItem = { itemId: string; label: string; quantity: number; unitPriceCents: number };
export type RevisionLine = { label: string; quantity: number; unitPriceCents: number };
export type RevisionData = {
  startDate: string; endDate: string; eventDate: string | null; eventLocation: string | null;
  notes: string | null; depositAmountCents: number; totalAmountCents: number;
  items: RevisionItem[]; lines: RevisionLine[];
  client: { name: string; email: string | null; phone: string | null; address: string | null };
  company: { name: string; address: string | null; city: string | null; postal: string | null; phone: string | null; email: string | null; siret: string | null };
};
export type RevisionActionState = { status: "idle" | "error" | "success"; message?: string };
export function readRevisionData(value: unknown): RevisionData {
  if (!value || typeof value !== "object") throw new Error("Version de devis illisible.");
  const data = value as RevisionData;
  if (!Array.isArray(data.items) || !Array.isArray(data.lines) || !data.client || !data.company || !Number.isSafeInteger(data.totalAmountCents)) throw new Error("Version de devis incomplète.");
  return data;
}
export function money(value: unknown, negative = false) {
  const text = String(value ?? "").trim().replace(",", ".");
  if (!/^-?\d+(\.\d{1,2})?$/.test(text)) throw new Error("Saisissez des prix valides, avec deux décimales au maximum.");
  const cents = Math.round(Number(text) * 100);
  if (!Number.isSafeInteger(cents) || (!negative && cents < 0) || Math.abs(cents) > 100000000) throw new Error("Montant hors limites.");
  return cents;
}
export function validateRevisionRows(items: RevisionItem[], lines: RevisionLine[]) {
  if (!Array.isArray(items) || !Array.isArray(lines) || [...items, ...lines].some((row) => !row || typeof row !== "object")) throw new Error("Les lignes du devis sont invalides.");
  if (!items.length && !lines.length) throw new Error("Ajoutez au moins un article ou une ligne.");
  if (items.length + lines.length > 200) throw new Error("Le devis comporte trop de lignes.");
  const ids = new Set<string>();
  for (const item of items) {
    if (typeof item.itemId !== "string" || !item.itemId || ids.has(item.itemId)) throw new Error("Un article est absent ou apparaît plusieurs fois.");
    ids.add(item.itemId);
    if (item.unitPriceCents < 0) throw new Error("Le prix d’un article ne peut pas être négatif.");
  }
  for (const row of [...items, ...lines]) {
    if (typeof row.label !== "string" || !row.label.trim() || row.label.length > 500 || !Number.isSafeInteger(row.quantity) || row.quantity <= 0 || row.quantity > 100000 || !Number.isSafeInteger(row.unitPriceCents) || Math.abs(row.unitPriceCents) > 100000000) throw new Error("Vérifiez les libellés, quantités et prix.");
  }
  const total = [...items, ...lines].reduce((sum, row) => sum + row.quantity * row.unitPriceCents, 0);
  if (!Number.isSafeInteger(total) || total < 0 || total > 2000000000) throw new Error("Le total du devis est hors limites.");
  return total;
}
export function isFrozenInvoice(invoice: { status: string; sentAt: Date | null; paidAt: Date | null; advanceReceivedAt: Date | null }) {
  return invoice.status !== "DRAFT" || !!invoice.sentAt || !!invoice.paidAt || !!invoice.advanceReceivedAt;
}
