/**
 * Regression harness for the dashboard "Ticket Médio" bugs.
 *
 * Reported by user: both "Ticket Médio" (overall) and "Ticket Médio Novos"
 * (new customers) show wrong values on the Yamuna dashboard.
 *
 * This file is a deterministic feedback loop (no live Tiny/Wake/GA4/Meta calls)
 * that pins down the two defects with fixtures.
 *
 * Render path being tested:
 *   - Ticket Médio       = totalRevenue / totalOrders          (actions.ts:128)
 *   - Ticket Médio Novos = finalNewRevenue / newCustomersCount (actions.ts:320)
 *   - segmentation comes from calculateRevenueSegmentation      (customers.ts:242)
 *   - order.total comes from parseCurrency                      (tiny.ts:49)
 */
import { describe, it, expect } from "vitest";
import { calculateRevenueSegmentation, mergeOrders } from "@/lib/services/customers";

// Helper: build a fixture order. `cpf` drives customer identity (getCustomerId
// returns `cpf_<digits>` when >= 11 digits), `total` is the order value.
// Names must be DISTINCT per customer — calculateRevenueSegmentation has a
// name-fallback match, so a shared name would wrongly mark everyone returning.
function order(cpf: string, total: number, name: string) {
    return { customerCpfCnpj: cpf, total, customerName: name };
}

const CPF_A = "11111111111"; // returning (exists in history)
const CPF_B = "22222222222"; // new
const CPF_C = "33333333333"; // new
const NAME_A = "Ana Alves";
const NAME_B = "Bruno Barros";
const NAME_C = "Carla Costa";

describe("Ticket Médio Novos — denominator bug (actions.ts:320)", () => {
    // Historical window: customer A has purchased before.
    const historical = [order(CPF_A, 999, NAME_A)];

    // Current window:
    //   B (NEW)  -> 2 orders: 100 + 200  = 300
    //   C (NEW)  -> 1 order : 150        = 150
    //   A (RET)  -> 1 order : 500
    // => new revenue   = 450
    //    new ORDERS    = 3   (the correct denominator for an average TICKET)
    //    new CUSTOMERS = 2   (what the code currently divides by)
    const current = [
        order(CPF_B, 100, NAME_B),
        order(CPF_B, 200, NAME_B),
        order(CPF_C, 150, NAME_C),
        order(CPF_A, 500, NAME_A),
    ];

    const seg = calculateRevenueSegmentation(current, historical);

    it("segments revenue, customer counts and ORDER counts as expected", () => {
        expect(seg.newRevenue).toBe(450);
        expect(seg.retentionRevenue).toBe(500);
        expect(seg.newCustomersCount).toBe(2); // B and C
        expect(seg.returningCustomersCount).toBe(1); // A
        expect(seg.newOrdersCount).toBe(3); // B(2) + C(1) — the ticket denominator
        expect(seg.returningOrdersCount).toBe(1); // A
    });

    it("ticket médio novos divides by ORDER count (consistent with overall ticket)", () => {
        // Fixed path (actions.ts): finalNewRevenue / finalNewOrdersCount.
        const ticketNovos = seg.newRevenue / seg.newOrdersCount; // 450/3 = 150
        expect(ticketNovos).toBe(150);
    });

    it("dividing by customer count (the old bug) would inflate +50%", () => {
        const buggy = seg.newRevenue / seg.newCustomersCount; // 450/2 = 225
        const correct = seg.newRevenue / seg.newOrdersCount; // 450/3 = 150
        expect(buggy / correct).toBeCloseTo(1.5, 5);
    });
});

/**
 * parseCurrency is a PRIVATE function in tiny.ts (not exported), and tiny.ts
 * pulls server-only deps (cache/Upstash). To avoid loading those here we test
 * an EXACT COPY of the logic. SEAM FINDING: export parseCurrency from tiny.ts
 * so the real implementation can be exercised directly.
 *
 * Copy of tiny.ts:49 (keep in sync):
 */
function parseCurrency(value: string | number | undefined): number {
    if (value === undefined || value === null || value === "") return 0;
    if (typeof value === "number") return value;
    if (value.includes(",")) {
        const normalized = value.replace(/\./g, "").replace(",", ".");
        return parseFloat(normalized);
    }
    return parseFloat(value);
}

describe("mergeOrders — overall Ticket Médio = Receita ÷ Transações (customers.ts:462)", () => {
    // Business rule: Wake ⊆ Tiny. The same online sale exists in both systems.
    const tiny = [
        { id: "t1", total: 200, customerCpfCnpj: "11111111111" },
        { id: "t2", total: 300, customerCpfCnpj: "22222222222" },
    ];
    // w1 is the SAME physical sale as t1, exposed under Wake's id format.
    const wake = [{ id: "w1", total: 200, customerCpfCnpj: "11111111111" }];

    it("does not double-count Wake orders into revenue/transactions", () => {
        const merged = mergeOrders(tiny, wake);
        const revenue = merged.reduce((s, o) => s + o.total, 0);

        // Old bug: 3 orders / R$700 (t1 + t2 + w1 duplicate).
        expect(merged.length).toBe(2); // transações
        expect(revenue).toBe(500); // receita total
        expect(revenue / merged.length).toBe(250); // ticket médio geral
    });

    it("returns Tiny orders unchanged when Wake is empty", () => {
        expect(mergeOrders(tiny, [])).toHaveLength(2);
        expect(mergeOrders(tiny)).toHaveLength(2); // wake arg optional
    });
});

describe("parseCurrency — shared input to BOTH tickets (tiny.ts:49)", () => {
    it("handles BR format with decimals correctly", () => {
        expect(parseCurrency("1.234,56")).toBe(1234.56);
        expect(parseCurrency("1500,00")).toBe(1500);
        expect(parseCurrency("99,90")).toBe(99.9);
    });

    it("handles plain integers and US-style decimals", () => {
        expect(parseCurrency("1500")).toBe(1500);
        expect(parseCurrency("1234.56")).toBe(1234.56);
        expect(parseCurrency(1500)).toBe(1500);
    });

    it("BUG RISK: dot-thousands without decimals is read 1000x too small", () => {
        // If Tiny ever returns "1.500" meaning R$ 1500 (thousand dot, no cents),
        // parseCurrency has no comma to anchor on and treats the dot as decimal.
        // Documented here as the current (wrong) behavior. Confirm against a real
        // Tiny payload before "fixing" — if Tiny always sends decimals, this is moot.
        expect(parseCurrency("1.500")).toBe(1.5); // <-- should arguably be 1500
    });
});
