import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import vm from "node:vm";
import crypto from "node:crypto";
import { createRequire } from "node:module";
import { spawnSync } from "node:child_process";
import ts from "typescript";

const root = process.cwd();
const require = createRequire(import.meta.url);
function loader(overrides = {}) {
  const cache = new Map();
  function load(file) {
    if (cache.has(file)) return cache.get(file);
    const module = { exports: {} };
    cache.set(file, module.exports);
    const code = ts.transpileModule(fs.readFileSync(path.join(root, file), "utf8"), { compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2022, esModuleInterop: true } }).outputText;
    vm.runInNewContext(code, { module, exports: module.exports, process, console, Buffer, Date, Error, FormData, URL, setTimeout, clearTimeout, fetch,
      require(name) {
        if (name in overrides) return overrides[name];
        if (name === "@/generated/prisma") return require("../src/generated/prisma/index.js");
        if (name.startsWith("@/")) return load(`src/${name.slice(2)}.ts`);
        return require(name);
      },
    }, { filename: file });
    return module.exports;
  }
  return load;
}
const dataLib = loader()("src/lib/quote-revision-data.ts");
const idle = { status: "idle" };
const form = (data) => { const f = new FormData(); for (const [k,v] of Object.entries(data)) f.set(k, String(v)); return f; };

test("revision totals and monetary inputs reject invalid quantities, duplicates and negative totals", () => {
  const row = { itemId: "plate", label: "Assiettes", quantity: 20, unitPriceCents: 50 };
  assert.equal(dataLib.validateRevisionRows([row], [{ label: "Remise", quantity: 1, unitPriceCents: -100 }]), 900);
  for (const items of [[row, row], [{ ...row, quantity: 1.5 }], [{ ...row, unitPriceCents: -1 }], [{ ...row, quantity: NaN }]]) assert.throws(() => dataLib.validateRevisionRows(items, []));
  assert.throws(() => dataLib.validateRevisionRows([row], [{ label: "Remise", quantity: 1, unitPriceCents: -1001 }]));
  assert.equal(dataLib.money("12,50"), 1250);
  for (const value of ["", "-1", "1.234", "Infinity", "1e3"]) assert.throws(() => dataLib.money(value));
});

test("every revision mutation authenticates before reading or writing anything", async () => {
  const denied = new Error("admin required");
  const db = new Proxy({}, { get() { throw new Error("Database accessed without authentication"); } });
  const actions = loader({ "@/lib/prisma": { prisma: db }, "@/lib/adminAuth": { requireAdmin: async () => { throw denied; } }, "next/cache": { revalidatePath() {} }, "next/headers": { headers() {} } })("src/app/actions/quote-revisions.ts");
  for (const action of Object.values(actions)) await assert.rejects(action(idle, new FormData()), (error) => error === denied);
  const load = loader({ "@/lib/prisma": { prisma: db }, "@/lib/adminAuth": { requireAdmin: async () => { throw denied; } }, "next/cache": { revalidatePath() {} }, "next/headers": { headers() {} }, "next/navigation": { redirect() { throw new Error("Unexpected redirect before auth"); } } });
  for (const [file, names] of [["quotes", ["approveQuote", "rejectQuote", "updateQuoteAdmin", "generateQuotePdf"]], ["invoices", ["createInvoiceFromQuote", "markInvoiceSent", "markInvoiceSentAndEmail", "markInvoicePaid", "markInvoiceAdvanceReceived", "regenerateInvoicePdf", "deleteInvoice"]], ["reservations", ["addReservation", "deleteReservation", "markConfirmationSent"]], ["demandes", ["createQuoteLink", "markQuoteSent", "reopenQuote", "refuseContact", "markContacted", "createManualDemand"]]]) {
    const module = load(`src/app/actions/${file}.ts`);
    for (const name of names) await assert.rejects(module[name](new FormData()), (error) => error === denied);
  }
});

test("sent, paid and advance-bearing invoices are frozen, including a draft with a payment", () => {
  const draft = { status: "DRAFT", sentAt: null, paidAt: null, advanceReceivedAt: null };
  assert.equal(dataLib.isFrozenInvoice(draft), false);
  for (const patch of [{ status: "SENT" }, { status: "PAID" }, { sentAt: new Date() }, { paidAt: new Date() }, { advanceReceivedAt: new Date() }]) assert.equal(dataLib.isFrozenInvoice({ ...draft, ...patch }), true);
});

test("PostgreSQL revisions preserve signatures and payments and activate only the version signed by the client", { skip: process.env.QUOTE_REVISION_INTEGRATION !== "1", timeout: 240000 }, async (t) => {
  const { default: nextEnv } = await import("@next/env");
  nextEnv.loadEnvConfig(root);
  const { PrismaClient } = require("../src/generated/prisma/index.js");
  const schema = `qa_quote_revision_${crypto.randomBytes(10).toString("hex")}`;
  assert.match(schema, /^qa_quote_revision_[a-f0-9]{20}$/);
  const url = new URL(process.env.DATABASE_URL);
  url.searchParams.set("schema", schema);
  assert.equal(url.searchParams.get("schema"), schema);
  const admin = new PrismaClient({ log: [] });
  const db = new PrismaClient({ datasources: { db: { url: url.href } }, log: [] });
  const files = new Map();
  const mails = [];
  const load = loader({
    "@/lib/prisma": { prisma: db },
    "@/lib/adminAuth": { requireAdmin: async () => {} },
    "next/cache": { revalidatePath() {} },
    "next/navigation": { redirect(location) { throw Object.assign(new Error("redirect"), { location }); } },
    "next/headers": { headers: async () => new Headers({ host: "localhost:3297", "user-agent": "Quote revision regression test", "x-forwarded-for": "127.0.0.1" }) },
    "@/lib/mailer": { sendMail: async (mail) => { mails.push(mail); return `test-mail-${mails.length}`; } },
    "@/lib/r2": { uploadBufferToR2: async ({ key, body }) => { assert(!files.has(key), "PDF keys must never be overwritten"); files.set(key, body); return key; }, downloadBufferFromR2: async ({ key }) => files.get(key) || Buffer.from("test-rib"), getSignedUrlForKey: async ({ key }) => `https://files.example.test/${key}` },
  });
  try {
    await admin.$executeRawUnsafe(`CREATE SCHEMA "${schema}"`);
    const push = spawnSync(process.execPath, ["node_modules/prisma/build/index.js", "db", "push", "--skip-generate"], { cwd: root, env: { ...process.env, DATABASE_URL: url.href }, encoding: "utf8", windowsHide: true, timeout: 60000 });
    assert.equal(push.status, 0, "Could not initialize the isolated test schema");
    const sql = fs.readFileSync("prisma/migrations/20261228120000_quote_revisions/migration.sql", "utf8");
    for (const statement of sql.split(/\r?\n-- statement-break\r?\n/).map((value) => value.trim()).filter(Boolean)) await db.$executeRawUnsafe(statement);
    await db.companySetting.create({ data: { id: "company", businessName: "Alternative Test", email: "test@example.test", vatApplicable: false } });
    const item = await db.item.create({ data: { name: "Assiettes test", totalQty: 100, rentalPriceCents: 100 } });
    async function fixture(invoicePatch = {}) {
      const client = await db.client.create({ data: { name: "Client test", email: "client@example.test" } });
      const request = await db.contactRequest.create({ data: { name: client.name, email: client.email, clientId: client.id, message: "Demande de test isolée", status: "CONFIRMED", startDate: new Date("2031-06-01"), endDate: new Date("2031-06-03"), eventLocation: "Galgon" } });
      const quote = await db.quote.create({ data: { clientId: client.id, contactRequestId: request.id, token: crypto.randomUUID(), status: "ACCEPTED", startDate: request.startDate, endDate: request.endDate, totalAmountCents: 2000, depositAmountCents: 3000, signedAt: new Date("2030-01-01"), signedName: "Client original", quoteNumber: `DEV-${crypto.randomBytes(4).toString("hex")}`, pdfUrl: `original-${client.id}.pdf`, items: { create: { itemId: item.id, quantity: 20, unitPriceCents: 100 } } } });
      const reservation = await db.reservation.create({ data: { code: crypto.randomUUID(), clientId: client.id, quoteId: quote.id, status: "CONFIRMED", startDate: quote.startDate, endDate: quote.endDate, confirmationSentAt: new Date("2030-01-01"), items: { create: { itemId: item.id, quantity: 20, unitPriceCents: 100 } } } });
      const invoice = await db.invoice.create({ data: { number: `FAC-${client.id}`, clientId: client.id, quoteId: quote.id, reservationId: reservation.id, status: "DRAFT", issueDate: new Date("2030-01-01"), subtotalAmountCents: 2000, totalAmountCents: 2000, advanceAmountCents: 600, pdfUrl: `original-invoice-${client.id}.pdf`, paymentMethod: "Virement", notes: "Paiements à conserver", lines: { create: { label: item.name, quantity: 20, unitPriceCents: 100 } }, ...invoicePatch } });
      return { client, request, quote, reservation, invoice };
    }
    const service = load("src/lib/quote-revisions.ts");
    const actions = load("src/app/actions/quote-revisions.ts");
    const quotesActions = load("src/app/actions/quotes.ts");
    async function saveAndPublish(revision, { quantity = 25, price = 120, start = "2031-07-01" } = {}) {
      const result = await actions.saveQuoteRevision(idle, form({ revisionId: revision.id, editSeq: revision.editSeq, items: JSON.stringify([{ itemId: item.id, label: "Untrusted label", quantity, unitPriceCents: price }]), lines: JSON.stringify([{ label: "Remise", quantity: 1, unitPriceCents: -100 }]), startDate: start, endDate: start, eventDate: start, eventLocation: "Libourne", notes: "Retrait à Galgon", deposit: "50.00" }));
      assert.equal(result.status, "success", result.message);
      let updated = await db.quoteRevision.findUniqueOrThrow({ where: { id: revision.id } });
      const pub = await actions.publishQuoteRevision(idle, form({ revisionId: updated.id, editSeq: updated.editSeq }));
      assert.equal(pub.status, "success", pub.message);
      updated = await db.quoteRevision.findUniqueOrThrow({ where: { id: revision.id } });
      assert.equal(updated.status, "SUBMITTED");
      return updated;
    }
    const first = await fixture();
    let revision = await service.createRevision(first.quote.id);
    assert.equal(revision.version, 2);
    const old = await db.quoteRevision.findUniqueOrThrow({ where: { quoteId_version: { quoteId: first.quote.id, version: 1 } } });
    assert.equal(old.pdfUrl, first.quote.pdfUrl);
    const unchanged = await db.quote.findUniqueOrThrow({ where: { id: first.quote.id } });
    assert.equal(unchanged.totalAmountCents, 2000);
    assert.equal((await db.reservationItem.findFirst({ where: { reservationId: first.reservation.id } })).quantity, 20);
    assert.equal((await db.invoice.findUnique({ where: { id: first.invoice.id } })).totalAmountCents, 2000);
    await assert.rejects(db.quoteRevision.update({ where: { id: old.id }, data: { signedName: "Changed" } }), /cannot be changed/);
    await assert.rejects(db.quoteRevision.delete({ where: { id: old.id } }), /cannot be changed/);
    revision = await saveAndPublish(revision);
    const sent = await actions.sendQuoteRevision(idle, form({ revisionId: revision.id, editSeq: revision.editSeq }));
    assert.equal(sent.status, "success", sent.message);
    assert.equal(mails[0].kind, "QUOTE_REVISION");
    assert(mails[0].text.includes(`/devis/accept/${revision.token}`));
    assert(mails[0].attachments[0].content.equals(files.get(revision.pdfUrl)));
    await db.item.update({ where: { id: item.id }, data: { name: "Nom catalogue modifié après publication" } });
    const signedPdf = await load("src/lib/revision-pdf.ts").revisionPdf(dataLib.readRevisionData(revision.data), revision.number, revision.publishedAt, "Client révisé", new Date());
    assert(signedPdf.subarray(0, 4).equals(Buffer.from("%PDF")));
    const qaDir = path.join(process.env.TEMP || root, "alt-quote-revision-qa");
    fs.mkdirSync(qaDir, { recursive: true });
    fs.writeFileSync(path.join(qaDir, "revision-signee.pdf"), signedPdf);
    const signing = { revisionId: revision.id, token: revision.token, pdfUrl: "signed-v2.pdf", signedName: "Client révisé", signedAt: new Date(), ip: "127.0.0.1", userAgent: "test" };
    const concurrent = await Promise.all([service.activateRevision(signing), service.activateRevision(signing)]);
    assert.equal(concurrent.filter((result) => !result.duplicate).length, 1);
    assert.equal(await db.reservation.count({ where: { quoteId: first.quote.id } }), 1);
    const active = await db.quote.findUniqueOrThrow({ where: { id: first.quote.id }, include: { items: true, reservation: { include: { items: true } }, invoice: { include: { lines: true } } } });
    assert.equal(active.currentVersion, 2);
    assert.equal(active.totalAmountCents, 2900);
    assert.equal(active.depositAmountCents, 5000);
    assert.equal(active.reservation.items[0].quantity, 25);
    assert.equal(+active.reservation.startDate, +new Date("2031-07-01"));
    assert.equal(active.reservation.confirmationSentAt, null);
    assert.equal(active.invoice.totalAmountCents, 2900);
    assert.equal(active.invoice.quoteVersion, 2);
    assert.equal(active.invoice.pdfUrl, null);
    assert.equal(active.invoice.paymentMethod, "Virement");
    assert.equal(active.invoice.lines[0].label, "Assiettes test");
    assert.equal((await db.quoteRevision.findUniqueOrThrow({ where: { id: old.id } })).pdfUrl, first.quote.pdfUrl);
    const storedBefore = await db.quote.findUniqueOrThrow({ where: { id: first.quote.id } });
    const fileCount = files.size;
    for (const action of [quotesActions.updateQuoteAdmin, quotesActions.generateQuotePdf]) await assert.rejects(action(form({ quoteId: first.quote.id })), (error) => error.location === `/admin/devis/${first.quote.id}`);
    await assert.rejects(quotesActions.rejectQuote(form({ id: first.quote.id })), /ne peut pas être refusé/);
    assert.equal(files.size, fileCount);
    assert.deepEqual(await db.quote.findUniqueOrThrow({ where: { id: first.quote.id } }), storedBefore);
    const signedRevision = await db.quoteRevision.findUniqueOrThrow({ where: { id: revision.id } });
    assert.equal((await actions.saveQuoteRevision(idle, form({ revisionId: revision.id, editSeq: signedRevision.editSeq, items: "[]", lines: "[]" }))).status, "error");
    assert.equal((await actions.abandonQuoteRevision(idle, form({ revisionId: revision.id, editSeq: signedRevision.editSeq }))).status, "error");

    // Every protected invoice shape retains all original financial fields and payment dates.
    for (const patch of [{ status: "SENT", sentAt: new Date("2030-01-02") }, { status: "PAID", paidAt: new Date("2030-01-03") }, { advanceReceivedAt: new Date("2030-01-04") }]) {
      const current = await fixture(patch);
      const before = await db.invoice.findUniqueOrThrow({ where: { id: current.invoice.id }, include: { lines: true } });
      const pending = await saveAndPublish(await service.createRevision(current.quote.id), { quantity: 5, start: `2032-0${mails.length + 1}-01` });
      await service.activateRevision({ ...signing, revisionId: pending.id, token: pending.token, pdfUrl: `signed-${pending.id}.pdf` });
      const after = await db.invoice.findUniqueOrThrow({ where: { id: current.invoice.id }, include: { lines: true } });
      assert.equal(after.requiresAdjustment, true);
      const { requiresAdjustment: a, updatedAt: b, ...financialAfter } = after;
      const { requiresAdjustment: c, updatedAt: d, ...financialBefore } = before;
      assert.deepEqual(financialAfter, financialBefore);
      await load("src/lib/invoice-service.ts").createInvoiceForQuoteId(current.quote.id);
      assert.equal((await db.invoice.findUniqueOrThrow({ where: { id: current.invoice.id } })).pdfUrl, before.pdfUrl);
      mails.push({ test: "separate-fixture-month" });
    }
    // Correcting a submitted revision invalidates its token and leaves the signed version in force.
    const next = await service.createRevision(first.quote.id);
    const submitted = await saveAndPublish(next, { quantity: 10, start: "2033-01-01" });
    const edited = await actions.saveQuoteRevision(idle, form({ revisionId: submitted.id, editSeq: submitted.editSeq, items: JSON.stringify([{ itemId: item.id, label: item.name, quantity: 10, unitPriceCents: 100 }]), lines: "[]", startDate: "2033-01-01", endDate: "2033-01-01", deposit: "0" }));
    assert.equal(edited.status, "success");
    assert.equal(await db.quoteRevision.findUnique({ where: { token: submitted.token } }), null);
    await assert.rejects(service.activateRevision({ ...signing, revisionId: submitted.id, token: submitted.token }), /ne correspond plus/);
    const draft = await db.quoteRevision.findUniqueOrThrow({ where: { id: submitted.id } });
    await actions.abandonQuoteRevision(idle, form({ revisionId: draft.id, editSeq: draft.editSeq }));
    assert.equal((await db.quote.findUniqueOrThrow({ where: { id: first.quote.id } })).currentVersion, 2);
    const again = await service.createRevision(first.quote.id);
    assert.equal(again.version, 4, "Abandoned version numbers must never be reused");
    // A competing booking appearing after publication must prevent activation, without partial writes.
    const scarce = await saveAndPublish(again, { quantity: 10, start: "2034-01-01" });
    await db.reservation.create({ data: { code: crypto.randomUUID(), clientId: first.client.id, status: "CONFIRMED", startDate: new Date("2034-01-01"), endDate: new Date("2034-01-01"), items: { create: { itemId: item.id, quantity: 95, unitPriceCents: 100 } } } });
    await assert.rejects(service.activateRevision({ ...signing, revisionId: scarce.id, token: scarce.token }), /Stock insuffisant/);
    assert.equal((await db.quoteRevision.findUniqueOrThrow({ where: { id: scarce.id } })).status, "SUBMITTED");
    assert.equal((await db.quote.findUniqueOrThrow({ where: { id: first.quote.id } })).currentVersion, 2);

    // The existing first-signature action now follows the same atomic path.
    const fresh = await fixture();
    await db.reservationItem.deleteMany({ where: { reservationId: fresh.reservation.id } });
    await db.invoiceLine.deleteMany({ where: { invoiceId: fresh.invoice.id } });
    await db.invoice.delete({ where: { id: fresh.invoice.id } });
    await db.reservation.delete({ where: { id: fresh.reservation.id } });
    await db.quote.update({ where: { id: fresh.quote.id }, data: { status: "SUBMITTED", signedAt: null, signedName: null, startDate: new Date("2035-01-01"), endDate: new Date("2035-01-01") } });
    await assert.rejects(quotesActions.acceptQuoteByToken(form({ token: fresh.quote.token, signatureName: "Premier client", acceptTerms: "on" })), (error) => error.location === "/devis/merci");
    assert.equal((await db.quote.findUniqueOrThrow({ where: { id: fresh.quote.id } })).status, "ACCEPTED");
    assert.equal(await db.reservation.count({ where: { quoteId: fresh.quote.id } }), 1);
    assert.equal(await db.invoice.count({ where: { quoteId: fresh.quote.id } }), 1);
    assert(mails.some((mail) => mail.kind === "RESERVATION_CONFIRMATION"));
    // Multi-page rendering is checked visually from this artifact as well.
    const multi = dataLib.readRevisionData(revision.data);
    const lines = Array.from({ length: 60 }, (_, i) => ({ label: `Ligne ${i + 1} – mobilier et vaisselle de réception`, quantity: 2, unitPriceCents: 150 }));
    fs.writeFileSync(path.join(qaDir, "revision-longue.pdf"), await load("src/lib/revision-pdf.ts").revisionPdf({ ...multi, items: [], lines, totalAmountCents: 18000 }, "DEV-TEST-R3", new Date(), "Client Test", new Date()));
    t.diagnostic("Isolated PostgreSQL schema: immutable snapshots, atomic duplicate signature, draft invoice update, protected financial history, stale tokens, abandonment, stock conflict and initial signing verified. No external emails or object-storage writes.");
    if (process.env.QUOTE_REVISION_BROWSER_SCRIPT) {
      const browser = require(process.env.QUOTE_REVISION_BROWSER_SCRIPT);
      await browser({ databaseUrl: url.href, db, quoteId: first.quote.id, revisionId: scarce.id, clientId: first.client.id, originalToken: old.token });
    }
  } finally {
    await db.$disconnect();
    assert.match(schema, /^qa_quote_revision_[a-f0-9]{20}$/);
    await admin.$executeRawUnsafe(`DROP SCHEMA IF EXISTS "${schema}" CASCADE`);
    await admin.$disconnect();
  }
});
