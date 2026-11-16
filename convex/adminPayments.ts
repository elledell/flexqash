import { v, ConvexError } from "convex/values";
import { query, mutation } from "./_generated/server";
import { internal } from "./_generated/api";
import { requireAdmin } from "./access";
import { COUNTRIES } from "./countries";
import { distributeCommissions } from "./affiliate"; 

const METHOD_LABEL: Record<string, string> = {
  mpesa: "M-Pesa (Kenya)",
  manual: "Mobile Money (Manual)",
  selar: "Selar Gateway",
  paystack: "Paystack",
};

export const list = query({
  args: {
    status: v.optional(
      v.union(
        v.literal("pending"),
        v.literal("paid"),
        v.literal("failed"),
        v.literal("review")
      )
    ),
  },
  handler: async (ctx, { status }) => {
    await requireAdmin(ctx);

    const rows = await ctx.db.query("payments").order("desc").take(300);

    const paidTotals: Record<string, number> = {};
    const counts = { pending: 0, paid: 0, failed: 0, review: 0 };
    for (const r of rows) {
      counts[r.status] += 1;
      if (r.status === "paid") {
        paidTotals[r.currency] = (paidTotals[r.currency] ?? 0) + r.amount;
      }
    }

    const shown = status ? rows.filter((r) => r.status === status) : rows;

    const userCache = new Map<string, { name?: string; email?: string; country?: string } | null>();
    const items = [];
    for (const r of shown) {
      let u = userCache.get(r.userId);
      if (u === undefined) {
        const doc = await ctx.db.get(r.userId);
        u = doc ? { name: doc.name, email: doc.email, country: doc.country } : null;
        userCache.set(r.userId, u);
      }
      items.push({
        _id: r._id,
        createdAt: r._creationTime,
        name: u?.name ?? "(deleted)",
        email: u?.email ?? "",
        countryCode: u?.country ?? "",
        countryName: COUNTRIES.find((c) => c.code === u?.country)?.name ?? "",
        phone: r.phone,
        purpose: r.purpose ?? "membership",
        method: r.methodTitle ?? METHOD_LABEL[r.provider] ?? r.provider,
        amount: r.amount,
        currency: r.currency,
        status: r.status,
        receipt: r.receipt ?? "",
        resultDesc: r.resultDesc ?? "",
      });
    }

    return { items, counts, paidTotals };
  },
});

export const approvePayment = mutation({
  args: { paymentId: v.id("payments") },
  handler: async (ctx, { paymentId }) => {
    await requireAdmin(ctx);

    const payment = await ctx.db.get(paymentId);
    if (!payment) throw new ConvexError("Payment record not found.");
    if (payment.status === "paid") throw new ConvexError("Payment is already approved.");

    // 1. Mark payment as paid
    await ctx.db.patch(paymentId, {
      status: "paid",
      resultDesc: "Approved by Admin",
    });

    // 2. Route based on payment purpose
    if (payment.purpose === "deposit") {
      const existingWallet = await ctx.db
        .query("depositWallets")
        .withIndex("by_user", (q) => q.eq("userId", payment.userId))
        .first();

      if (existingWallet) {
        await ctx.db.patch(existingWallet._id, {
          balance: existingWallet.balance + payment.amount,
        });
      } else {
        await ctx.db.insert("depositWallets", {
          userId: payment.userId,
          balance: payment.amount,
          currency: payment.currency,
        });
      }
    } else {
      // Activate membership
      await ctx.db.patch(payment.userId, {
        membership: "active",
        membershipPaidAt: Date.now(),
      });

      // Distribute Level 1, 2, and 3 Referral Commissions
      await distributeCommissions(ctx, payment.userId);

      // 📩 FIRE THE ACTIVATION EMAIL
      const user = await ctx.db.get(payment.userId);
      if (user?.email) {
        await ctx.scheduler.runAfter(0, internal.emails.sendActivationEmail, {
          email: user.email,
          name: user.name || user.username || "Member",
        });
      }
    }

    return { success: true };
  },
});

export const rejectPayment = mutation({
  args: { paymentId: v.id("payments"), reason: v.string() },
  handler: async (ctx, { paymentId, reason }) => {
    await requireAdmin(ctx);

    const payment = await ctx.db.get(paymentId);
    if (!payment) throw new ConvexError("Payment record not found.");

    await ctx.db.patch(paymentId, {
      status: "failed",
      resultDesc: reason,
    });

    return { success: true };
  },
});

// ONE-CLICK SYNC
export const syncMissingCommissions = mutation({
  args: {},
  handler: async (ctx) => {
    const activeUsers = await ctx.db
      .query("users")
      .filter((q) => q.eq(q.field("membership"), "active"))
      .collect();

    for (const u of activeUsers) {
      if (u.invitedBy) {
        await distributeCommissions(ctx, u._id);
      }
    }
    return { syncedUsers: activeUsers.length };
  },
});