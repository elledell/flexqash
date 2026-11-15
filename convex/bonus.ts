import { ConvexError } from "convex/values";
import { query, mutation } from "./_generated/server";
import { getAuthUserId } from "@convex-dev/auth/server";

const BONUS_MILESTONE = 30;
const BASE_BONUS_KES = 200;

export const getStatus = query({
  args: {},
  handler: async (ctx) => {
    const userId = await getAuthUserId(ctx);
    if (!userId) return null;

    // 1. Get all downlines and count strictly the "active" ones
    const downlines = await ctx.db
      .query("users")
      .withIndex("by_invitedBy", (q) => q.eq("invitedBy", userId))
      .collect();
    
    const activeReferrals = downlines.filter((u) => u.membership === "active").length;

    // 2. Check if they have already claimed the agent bonus (one-time check)
    const claimedBonus = await ctx.db
      .query("earnings")
      .withIndex("by_user_source", (q) => q.eq("userId", userId).eq("source", "agent_bonus"))
      .first();
    
    const hasClaimed = !!claimedBonus;

    // 3. Calculate progress toward the 30-referral goal (capped at 30)
    const currentProgress = Math.min(activeReferrals, BONUS_MILESTONE);
    const progressPercentage = (currentProgress / BONUS_MILESTONE) * 100;
    
    // Can only claim if they haven't claimed yet AND have reached 30 active referrals
    const canClaim = !hasClaimed && activeReferrals >= BONUS_MILESTONE;

    return {
      activeReferrals,
      claimed: hasClaimed ? 1 : 0,
      currentProgress,
      target: BONUS_MILESTONE,
      progressPercentage,
      canClaim,
      hasClaimed,
    };
  },
});

export const claimAgentBonus = mutation({
  args: {},
  handler: async (ctx) => {
    const userId = await getAuthUserId(ctx);
    if (!userId) throw new ConvexError("Not authenticated");

    const user = await ctx.db.get(userId);
    if (!user) throw new ConvexError("Account not found");

    // 1. Check if already claimed previously
    const claimedBonus = await ctx.db
      .query("earnings")
      .withIndex("by_user_source", (q) => q.eq("userId", userId).eq("source", "agent_bonus"))
      .first();

    if (claimedBonus) {
      throw new ConvexError("You have already claimed your one-time agent bonus.");
    }

    // 2. Verify active referrals count strictly on the server
    const downlines = await ctx.db
      .query("users")
      .withIndex("by_invitedBy", (q) => q.eq("invitedBy", userId))
      .collect();
    const activeReferrals = downlines.filter((u) => u.membership === "active").length;

    if (activeReferrals < BONUS_MILESTONE) {
      throw new ConvexError(`You need ${BONUS_MILESTONE - activeReferrals} more active users to claim this bonus.`);
    }

    // 3. Convert 200 KES into the user's local currency
    const userCurrency = user.currency || "KES";
    let payoutAmount = BASE_BONUS_KES;

    if (userCurrency !== "KES") {
      const allRates = await ctx.db.query("exchangeRates").collect();
      const rateDoc = allRates.find((r) => r.currency?.trim().toUpperCase() === userCurrency.toUpperCase());
      
      if (rateDoc) {
        const rate = typeof rateDoc.rateToKES === 'string' ? parseFloat(rateDoc.rateToKES) : rateDoc.rateToKES;
        if (!isNaN(rate) && rate > 0) {
          payoutAmount = Math.round(BASE_BONUS_KES * rate);
        }
      }
    }

    // 4. Issue the funds to the earnings ledger (marked as agent_bonus)
    await ctx.db.insert("earnings", {
      userId: user._id,
      amount: payoutAmount,
      currency: userCurrency,
      source: "agent_bonus",
    });

    return { success: true, amount: payoutAmount, currency: userCurrency };
  },
});