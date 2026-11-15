import { v, ConvexError } from "convex/values";
import { mutation } from "./_generated/server";
import { getAuthUserId } from "@convex-dev/auth/server";
import { distributeCommissions } from "./affiliate";

export const activateUserWithBalance = mutation({
  args: { 
    targetUsername: v.string(),
    amount: v.number(), // Amount in payer's currency that they want to pay
  },
  handler: async (ctx, { targetUsername, amount }) => {
    const payerId = await getAuthUserId(ctx);
    if (!payerId) throw new ConvexError("Not authenticated");

    const payer = await ctx.db.get(payerId);
    if (!payer) throw new ConvexError("Account not found");

    // 1. Locate the Target Client
    const cleanUsername = targetUsername.trim().toLowerCase();
    let targetUser = await ctx.db
      .query("users")
      .withIndex("username", (q) => q.eq("username", cleanUsername))
      .first();

    if (!targetUser) {
      const allUsers = await ctx.db.query("users").collect();
      targetUser = allUsers.find((u) => (u.username || "").toLowerCase() === cleanUsername) ?? null;
    }

    // 2. Strict Validations
    if (!targetUser) {
      throw new ConvexError("This username does not exist.");
    }
    if (targetUser.membership === "active") {
      throw new ConvexError("This user is already active.");
    }
    if (targetUser._id === payerId) {
      throw new ConvexError("You cannot use this feature to pay for yourself.");
    }
    if (!amount || amount <= 0) {
      throw new ConvexError("Please enter a valid amount to pay.");
    }

    // 3. Determine Total Activation Cost & Exchange Rates
    const targetCountry = targetUser.country || "KE";
    const targetPriceDoc = await ctx.db
      .query("membershipPrices")
      .withIndex("by_country", (q) => q.eq("country", targetCountry))
      .first();

    if (!targetPriceDoc) {
      throw new ConvexError(`Activation fee for ${targetCountry} is not set by admin.`);
    }

    const targetFee = targetPriceDoc.amount;
    const targetCurrency = targetPriceDoc.currency;
    const payerCurrency = payer.currency || "KES";

    // Fetch exchange rates (Base KES = 1)
    const allRates = await ctx.db.query("exchangeRates").collect();
    const rateMap: Record<string, number> = { KES: 1 };
    
    for (const r of allRates) {
      if (r.currency) {
        rateMap[r.currency.trim().toUpperCase()] = typeof r.rateToKES === 'string' ? parseFloat(r.rateToKES) : r.rateToKES;
      }
    }

    const fromRate = rateMap[targetCurrency.toUpperCase()];
    const toRate = rateMap[payerCurrency.toUpperCase()];

    if (!fromRate || !toRate) {
      throw new ConvexError("Exchange rates not configured for this cross-border transaction.");
    }

    // Convert total fee to KES for normalized tracking
    const feeInKES = targetCurrency === "KES" ? targetFee : targetFee / fromRate;

    // Calculate how much has already been paid for this user in KES
    const alreadyPaidKES = targetUser.membershipPaidKES || 0;
    const remainingKES = Math.max(0, feeInKES - alreadyPaidKES);

    // Convert remaining fee to payer's currency
    const remainingInPayerCurrency = Math.round(payerCurrency === "KES" ? remainingKES : remainingKES * toRate);

    if (amount > remainingInPayerCurrency) {
      throw new ConvexError(`Amount exceeds the remaining activation balance. Only ${payerCurrency} ${remainingInPayerCurrency.toLocaleString()} is left to pay.`);
    }

    // 4. Calculate Payer's Available Balance
    const earnings = await ctx.db.query("earnings").withIndex("by_user", (q) => q.eq("userId", payerId)).collect();
    const withdrawals = await ctx.db.query("withdrawals").withIndex("by_user", (q) => q.eq("userId", payerId)).collect();

    const totalEarnings = earnings.reduce((sum, e) => sum + e.amount, 0);
    const withdrawn = withdrawals.filter(w => w.status === "approved").reduce((sum, w) => sum + w.amount, 0);
    const pendingWith = withdrawals.filter(w => w.status === "pending").reduce((sum, w) => sum + w.amount, 0);

    const balance = totalEarnings - withdrawn - pendingWith;

    if (balance < amount) {
      throw new ConvexError(`Insufficient balance. You have ${payerCurrency} ${balance.toLocaleString()}, but tried to pay ${payerCurrency} ${amount.toLocaleString()}.`);
    }

    // 5. Deduct Balance (Logged as an approved withdrawal/transfer)
    await ctx.db.insert("withdrawals", {
      userId: payerId,
      amount: amount,
      fee: 0,
      netAmount: amount,
      currency: payerCurrency,
      method: "wallet_transfer",
      paymentDetails: `Partial activation payment (${payerCurrency} ${amount}) for client: @${targetUser.username}`,
      status: "approved",
      processedAt: Date.now(),
    });

    // 6. Update Target User's Accumulated Paid Amount
    const amountInKES = payerCurrency === "KES" ? amount : amount / toRate;
    const newTotalPaidKES = alreadyPaidKES + amountInKES;
    
    // Check if fully paid (allowing 1 KES tolerance for rounding)
    const isFullyPaid = newTotalPaidKES >= feeInKES - 1;

    await ctx.db.patch(targetUser._id, {
      membershipPaidKES: newTotalPaidKES,
      membership: isFullyPaid ? "active" : targetUser.membership,
      ...(isFullyPaid ? { membershipPaidAt: Date.now() } : {}),
    });

    // If fully paid via partial contributions, trigger network commissions!
    if (isFullyPaid) {
      await distributeCommissions(ctx, targetUser._id);
    }

    const newRemainingKES = Math.max(0, feeInKES - newTotalPaidKES);
    const remainingAfterPayment = Math.round(payerCurrency === "KES" ? newRemainingKES : newRemainingKES * toRate);

    return { 
      success: true, 
      targetUsername: targetUser.username, 
      amountPaid: amount, 
      currency: payerCurrency, 
      isActivated: isFullyPaid,
      remainingBalance: remainingAfterPayment,
    };
  },
});