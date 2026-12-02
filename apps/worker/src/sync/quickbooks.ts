/**
 * QuickBooks Online → ERP (Otopio Inc., every 15 min)
 *  - Purchase (card / cheque / cash expenses)  → `transaction` kind "expense", paid (bankRef "qbo:Purchase:<id>")
 *  - Bill (supplier invoice)                   → `transaction` kind "expense", to_pay / partial / paid (externalRef "qbo:Bill:<id>")
 *  - Payment (customer payment)                → marks the matching open ERP invoice paid (by number, else amount) or a credit movement
 *  - SalesReceipt, Deposit (lines not linked to a payment) → credit movement (or pays a matching open invoice)
 * QBO Invoices are not imported (invoices are issued from the ERP); they are only read to match payments by number.
 * Incremental on MetaData.LastUpdatedTime; idempotent on bankRef / externalRef. Voided / deleted QBO records are ignored.
 * Auth: OAuth tokens stored (sealed) by the server in sync_state "quickbooks:auth" — see /api/integrations/quickbooks/connect.
 */
import { eq } from "drizzle-orm";
import { db, schema } from "@erp/db";
import { QB_AUTH_KEY, qbAccessToken, qbConfig, qbConfigured, qbGet, qbQueryAll, sealAuth, unsealAuth, type QbAuth } from "@erp/shared/quickbooks";
import { getState, log, setState } from "./common";
import { categorize } from "./qonto";

const cfg = () => qbConfig();
export const quickbooksConfigured = () => qbConfigured(cfg());

type Ref = { value: string; name?: string };
type Linked = { TxnId: string; TxnType: string };
type Line = {
  Amount?: number;
  Description?: string;
  DetailType?: string;
  LinkedTxn?: Linked[];
  AccountBasedExpenseLineDetail?: { AccountRef?: Ref };
  ItemBasedExpenseLineDetail?: { ItemRef?: Ref };
  DepositLineDetail?: { AccountRef?: Ref; Entity?: Ref };
};
type Base = {
  Id: string;
  TxnDate: string;
  TotalAmt: number;
  CurrencyRef?: Ref;
  PrivateNote?: string;
  DocNumber?: string;
  Line?: Line[];
  TxnTaxDetail?: { TotalTax?: number };
  MetaData?: { LastUpdatedTime?: string };
};
type Purchase = Base & { PaymentType?: "Cash" | "Check" | "CreditCard"; Credit?: boolean; EntityRef?: Ref; AccountRef?: Ref };
type Bill = Base & { VendorRef?: Ref; DueDate?: string; Balance?: number };
type Payment = Base & { CustomerRef?: Ref; UnappliedAmt?: number };
type SalesReceipt = Base & { CustomerRef?: Ref };
type Deposit = Base & { DepositToAccountRef?: Ref };

/** QBO expense account name → ERP category (FR + EN chart of accounts), fallback on the vendor rules. */
const ACCOUNT_RULES: [RegExp, string][] = [
  [/logiciel|software|abonnement|subscription|saas/i, "software"],
  [/h[ée]bergement|hosting|cloud|serveur|server/i, "hosting"],
  [/frais bancaires|bank (service )?(charges|fees)|frais de service/i, "bank_fees"],
  [/publicit|advertis|marketing|promotion/i, "marketing"],
  [/d[ée]placement|voyage|travel|transport|kilom/i, "travel"],
  [/loyer|rent|bureau|office|fournitures/i, "office"],
  [/comptab|accounting|tenue de livres|bookkeep/i, "accounting"],
  [/juridique|legal|avocat|honoraires professionnels|professional fees/i, "legal"],
  [/sous-trait|subcontract|contractor|pigiste|freelance/i, "subcontracting"],
  [/imp[ôo]ts|taxes? et permis|taxes and licen/i, "taxes"],
  [/repas|meals|restaurant|divertissement|entertainment/i, "restaurant"],
  [/t[ée]l[ée]phone|telecom|internet/i, "telecom"],
];
function categoryOf(vendor: string, lines: Line[] = []) {
  const byVendor = categorize(`${vendor} ${lines.map((l) => l.Description ?? "").join(" ")}`);
  if (byVendor !== "other") return byVendor;
  for (const l of lines) {
    const acc = l.AccountBasedExpenseLineDetail?.AccountRef?.name ?? "";
    const hit = ACCOUNT_RULES.find(([r]) => r.test(acc));
    if (hit) return hit[1];
  }
  return "other";
}

const PAY_LABEL: Record<string, string> = { CreditCard: "Carte (QuickBooks)", Check: "Chèque (QuickBooks)", Cash: "Comptant / débit (QuickBooks)" };
const r2 = (n: number) => Math.round(n * 100) / 100;
const describe = (lines: Line[] = []) => lines.map((l) => l.Description).filter(Boolean).join(" · ");

async function loadAuth() {
  const sealed = await getState(QB_AUTH_KEY);
  if (!sealed) return null;
  return unsealAuth(cfg().secret, sealed);
}
const saveAuth = async (a: QbAuth) => setState(QB_AUTH_KEY, await sealAuth(cfg().secret, a));

export async function syncQuickbooks(full = false) {
  const c = cfg();
  if (!qbConfigured(c)) return null;
  const auth = await loadAuth();
  if (!auth) return { skipped: "not connected" };
  const [otp] = await db.select().from(schema.legalEntity).where(eq(schema.legalEntity.accountingProvider, "quickbooks"));
  if (!otp) return { skipped: "no legal entity with accountingProvider = quickbooks" };

  let token: string;
  try {
    token = await qbAccessToken(c, auth, saveAuth);
  } catch (e) {
    await setState("quickbooks:lastSync", JSON.stringify({ at: new Date().toISOString(), error: (e as Error).message }));
    throw e;
  }
  const realm = auth.realmId;
  const startedAt = new Date();
  const prev = full ? null : (JSON.parse((await getState("quickbooks:lastSync")) ?? "null") as { cursor?: string } | null);
  // 10 min overlap: QBO timestamps are second-precise and writes can land slightly late
  const where = prev?.cursor ? `MetaData.LastUpdatedTime > '${new Date(Date.parse(prev.cursor) - 10 * 60_000).toISOString()}'` : "";
  const query = <T>(entity: string) => qbQueryAll<T>(c, realm, token, entity, where);

  const [purchases, bills, payments, receipts, deposits] = await Promise.all([
    query<Purchase>("Purchase"),
    query<Bill>("Bill"),
    query<Payment>("Payment"),
    query<SalesReceipt>("SalesReceipt"),
    query<Deposit>("Deposit"),
  ]);

  const existing = await db.select().from(schema.transaction).where(eq(schema.transaction.legalEntityId, otp.id));
  const byBank = new Map(existing.filter((t) => t.bankRef).map((t) => [t.bankRef!, t]));
  const byExt = new Map(existing.filter((t) => t.externalRef).map((t) => [t.externalRef!, t]));
  const openInvoices = existing.filter((t) => t.kind === "invoice" && !["paid", "lost", "cancelled", "draft"].includes(t.status));
  const stats = { expenses: 0, bills: 0, billsUpdated: 0, invoicesPaid: 0, credits: 0, linked: 0, skipped: 0 };
  const cur = (x: Base) => x.CurrencyRef?.value ?? otp.currency;

  /** Attach a QBO money movement to a row entered by hand (same date, amount, direction) instead of duplicating it. */
  const twinOf = (date: string, side: "credit" | "debit", amount: number) =>
    existing.find((x) => !x.bankRef && x.kind !== "invoice" && x.side === side && Math.abs(Number(x.total) - amount) < 0.005 && Math.abs(Date.parse(x.date) - Date.parse(date)) <= 4 * 864e5);

  /* ----------------------------- expenses ----------------------------- */
  for (const p of purchases) {
    const ref = `qbo:Purchase:${p.Id}`;
    if (byBank.has(ref) || !p.TotalAmt) {
      stats.skipped++;
      continue;
    }
    const vendor = p.EntityRef?.name || describe(p.Line) || "Dépense";
    const side = p.Credit ? "credit" : "debit";
    const twin = twinOf(p.TxnDate, side, p.TotalAmt);
    if (twin) {
      await db.update(schema.transaction).set({ bankRef: ref, source: "quickbooks", counterparty: vendor, paidAt: twin.paidAt ?? p.TxnDate }).where(eq(schema.transaction.id, twin.id));
      twin.bankRef = ref;
      byBank.set(ref, twin);
      stats.linked++;
      continue;
    }
    const tax = p.TxnTaxDetail?.TotalTax ?? 0;
    const label = `${vendor}${describe(p.Line) && describe(p.Line) !== vendor ? ` — ${describe(p.Line)}` : ""}`.slice(0, 200);
    const [row] = await db
      .insert(schema.transaction)
      .values(
        p.Credit
          ? { kind: "movement", side: "credit", legalEntityId: otp.id, date: p.TxnDate, paidAt: p.TxnDate, label: `Remboursement — ${label}`.slice(0, 200), counterparty: vendor, total: p.TotalAmt, subtotal: p.TotalAmt, amountPaid: p.TotalAmt, currency: cur(p), source: "quickbooks", bankRef: ref, nature: "operating", status: "paid", notes: p.PrivateNote ?? null }
          : {
              kind: "expense",
              side: "debit",
              label,
              number: p.DocNumber ?? null,
              counterparty: vendor,
              legalEntityId: otp.id,
              category: categoryOf(vendor, p.Line) as never,
              status: "paid",
              date: p.TxnDate,
              paidAt: p.TxnDate,
              currency: cur(p),
              total: p.TotalAmt,
              amountPaid: p.TotalAmt,
              subtotal: r2(p.TotalAmt - tax),
              taxTotal: tax,
              paidBy: "entity",
              paymentMethod: [PAY_LABEL[p.PaymentType ?? ""] ?? "QuickBooks", p.AccountRef?.name].filter(Boolean).join(" · "),
              source: "quickbooks",
              bankRef: ref,
              notes: p.PrivateNote ?? "Importé automatiquement depuis QuickBooks.",
            },
      )
      .returning();
    byBank.set(ref, row!);
    stats.expenses++;
    await log("quickbooks-tx", "transaction", row!.id, `${p.Credit ? "Remboursement" : "Dépense"} QuickBooks ${p.TotalAmt} ${cur(p)} — ${vendor}`);
  }

  /* ------------------------------- bills ------------------------------- */
  for (const b of bills) {
    const ext = `qbo:Bill:${b.Id}`;
    const balance = b.Balance ?? 0;
    const paid = r2(b.TotalAmt - balance);
    const status = balance <= 0.005 ? "paid" : paid > 0 ? "partial" : "to_pay";
    const known = byExt.get(ext);
    if (known) {
      if (known.status !== status || Math.abs(Number(known.amountPaid) - paid) > 0.005) {
        await db.update(schema.transaction).set({ status, amountPaid: paid, paidAt: status === "paid" ? (known.paidAt ?? b.MetaData?.LastUpdatedTime?.slice(0, 10) ?? null) : known.paidAt }).where(eq(schema.transaction.id, known.id));
        stats.billsUpdated++;
      } else stats.skipped++;
      continue;
    }
    const vendor = b.VendorRef?.name ?? "Fournisseur";
    const tax = b.TxnTaxDetail?.TotalTax ?? 0;
    const [row] = await db
      .insert(schema.transaction)
      .values({
        kind: "expense",
        side: "debit",
        label: `${vendor}${b.DocNumber ? ` — facture ${b.DocNumber}` : ""}${describe(b.Line) ? ` — ${describe(b.Line)}` : ""}`.slice(0, 200),
        number: b.DocNumber ?? null,
        counterparty: vendor,
        legalEntityId: otp.id,
        category: categoryOf(vendor, b.Line) as never,
        status,
        date: b.TxnDate,
        dueDate: b.DueDate ?? null,
        paidAt: status === "paid" ? b.TxnDate : null,
        currency: cur(b),
        total: b.TotalAmt,
        amountPaid: paid,
        subtotal: r2(b.TotalAmt - tax),
        taxTotal: tax,
        paidBy: "entity",
        source: "quickbooks",
        externalRef: ext,
        notes: b.PrivateNote ?? "Facture fournisseur importée depuis QuickBooks.",
      })
      .returning();
    byExt.set(ext, row!);
    stats.bills++;
    await log("quickbooks-bill", "transaction", row!.id, `Facture fournisseur QuickBooks ${b.TotalAmt} ${cur(b)} — ${vendor}`);
  }

  /* ------------------------------ incomes ------------------------------ */
  const qboInvoiceNumber = new Map<string, string | null>();
  async function invoiceNumber(id: string) {
    if (!qboInvoiceNumber.has(id)) {
      const r = await qbGet<{ Invoice?: { DocNumber?: string } }>(c, realm, token, `/invoice/${id}`).catch(() => null);
      qboInvoiceNumber.set(id, r?.Invoice?.DocNumber ?? null);
    }
    return qboInvoiceNumber.get(id)!;
  }

  async function credit(ref: string, date: string, amount: number, currency: string, who: string, note: string | undefined, invoiceIds: string[]) {
    if (byBank.has(ref) || amount <= 0) {
      stats.skipped++;
      return;
    }
    // 1) the QBO invoice this payment was applied to has the same number as an ERP invoice
    let inv: (typeof openInvoices)[number] | undefined;
    for (const id of invoiceIds) {
      const num = await invoiceNumber(id);
      inv = num ? openInvoices.find((i) => i.number === num) : undefined;
      if (inv) break;
    }
    // 2) same outstanding amount and currency
    inv ??= openInvoices.find((i) => i.currency === currency && Math.abs(Number(i.total) - Number(i.amountPaid) - amount) < 0.01);
    if (inv) {
      const amountPaid = r2(Number(inv.amountPaid) + amount);
      const full = amountPaid >= Number(inv.total) - 0.01;
      await db.update(schema.transaction).set({ status: full ? "paid" : "partial", paidAt: full ? date : inv.paidAt, amountPaid: full ? inv.total : amountPaid, bankRef: inv.bankRef ?? ref, source: "quickbooks", counterparty: who }).where(eq(schema.transaction.id, inv.id));
      if (inv.bankRef) {
        // invoice already carries a bank ref (earlier partial payment): keep this one as a child movement
        const [row] = await db.insert(schema.transaction).values({ kind: "movement", side: "credit", legalEntityId: otp!.id, parentId: inv.id, date, paidAt: date, label: `Paiement ${inv.number} — ${who}`, counterparty: who, total: amount, subtotal: amount, amountPaid: amount, currency, source: "quickbooks", bankRef: ref, nature: "operating", status: "paid" }).returning();
        byBank.set(ref, row!);
      } else byBank.set(ref, { ...inv, bankRef: ref });
      inv.amountPaid = full ? inv.total : amountPaid;
      if (full) openInvoices.splice(openInvoices.indexOf(inv), 1);
      stats.invoicesPaid++;
      await log("quickbooks-invoice-paid", "transaction", inv.id, `Facture ${inv.number} ${full ? "payée" : "partiellement payée"} (QuickBooks ${amount} ${currency} — ${who})`);
      return;
    }
    const twin = twinOf(date, "credit", amount);
    if (twin) {
      await db.update(schema.transaction).set({ bankRef: ref, source: "quickbooks", counterparty: who, paidAt: twin.paidAt ?? date }).where(eq(schema.transaction.id, twin.id));
      byBank.set(ref, twin);
      stats.linked++;
      return;
    }
    const [row] = await db
      .insert(schema.transaction)
      .values({ kind: "movement", side: "credit", legalEntityId: otp!.id, date, paidAt: date, label: who, counterparty: who, total: amount, subtotal: amount, amountPaid: amount, currency, source: "quickbooks", bankRef: ref, nature: "operating", status: "paid", notes: note ?? null })
      .returning();
    byBank.set(ref, row!);
    stats.credits++;
    await log("quickbooks-tx", "transaction", row!.id, `Encaissement QuickBooks ${amount} ${currency} — ${who} (aucune facture associée)`);
  }

  for (const p of payments) {
    const invIds = (p.Line ?? []).flatMap((l) => l.LinkedTxn ?? []).filter((l) => l.TxnType === "Invoice").map((l) => l.TxnId);
    await credit(`qbo:Payment:${p.Id}`, p.TxnDate, p.TotalAmt, cur(p), p.CustomerRef?.name ?? "Paiement client", p.PrivateNote, invIds);
  }
  for (const s of receipts) await credit(`qbo:SalesReceipt:${s.Id}`, s.TxnDate, s.TotalAmt, cur(s), s.CustomerRef?.name ?? `Reçu de vente ${s.DocNumber ?? ""}`.trim(), s.PrivateNote, []);
  for (const d of deposits) {
    // lines linked to a Payment / SalesReceipt are already counted above (undeposited funds → bank)
    const own = (d.Line ?? []).filter((l) => !l.LinkedTxn?.length && (l.Amount ?? 0) !== 0);
    const amount = r2(own.reduce((a, l) => a + (l.Amount ?? 0), 0));
    if (amount <= 0) continue;
    const who = own.map((l) => l.DepositLineDetail?.Entity?.name ?? l.Description).find(Boolean) ?? "Dépôt QuickBooks";
    await credit(`qbo:Deposit:${d.Id}`, d.TxnDate, amount, cur(d), who, d.PrivateNote ?? describe(own), []);
  }

  /* ------------------------------ balance ------------------------------ */
  const banks = await qbQueryAll<{ CurrentBalance?: number; AccountType: string }>(c, realm, token, "Account", "AccountType = 'Bank' and Active = true").catch(() => []);
  const balance = r2(banks.reduce((a, b) => a + (b.CurrentBalance ?? 0), 0));

  await setState("quickbooks:lastSync", JSON.stringify({ at: new Date().toISOString(), cursor: startedAt.toISOString(), balance, companyName: auth.companyName, ...stats }));
  return { ...stats, balance };
}
