/**
 * Campaign Analytics Service & Helpers
 * Business logic for campaign analytics calculations
 * 
 * Aggregates donation data, share data, and engagement metrics
 * Used by campaignController.getAnalytics endpoint
 */

const mongoose = require('mongoose');
const Campaign = require('../models/Campaign');
const { findCampaignByAnyId } = require('../utils/resolveCampaign');
const Transaction = require('../models/Transaction');
const { ShareRecord } = require('../models/Share');
const CampaignUpdate = require('../models/CampaignUpdate');
const feeEngine = require('../utils/feeEngine');

const CampaignAnalyticsService = {
  /**
   * Get comprehensive campaign analytics
   * Aggregates: donations, shares, views, engagement
   * 
   * @param {string} campaignId - Campaign MongoDB ID
   * @returns {Object} Complete analytics object
   */
  async getCampaignAnalytics(campaignId) {
    const startTime = Date.now();
    try {

      // Get campaign details
      const campaign = await findCampaignByAnyId(campaignId, { lean: true });
      if (!campaign) {
        console.error('❌ [Service] Campaign not found', { campaignId });
        throw new Error('Campaign not found');
      }
      // The route may hand us either identifier. Downstream aggregations query
      // Transaction / ShareRecord by `campaign_id`, which stores the ObjectId —
      // leaving a human ref in place would silently return zeroes rather than
      // failing loudly.
      campaignId = campaign._id;

      // Aggregate donation data
      const donationStats = await this.getDonationStats(campaignId);

      // Aggregate sharing data
      const shareStats = await this.getShareStats(campaignId);

      // Get engagement metrics
      const engagement = await this.getEngagementMetrics(campaignId);

      // Get update metrics
      const updateStats = await this.getUpdateStats(campaignId);

      // Calculate conversion rate
      const uniqueDonors = donationStats.uniqueDonorCount || campaign.total_donors || 0;
      const viewCount = campaign.view_count || 0;
      const conversionRate = viewCount > 0 ? (uniqueDonors / viewCount) * 100 : 0;

      // Get daily/weekly trends
      const trends = await this.getTrends(campaignId);

      // Calculate goal progress from goals array (sum all target amounts)
      let goalProgress = 0;
      let goalTarget = 0;
      
      // Log goals array for debugging
      
      if (campaign.goals && campaign.goals.length > 0) {
        // Sum all goal target amounts with sanity check for corrupted values
        // Sanity check: if any goal is > $500M (50000000000 cents), it's likely corrupted
        // Supports large international campaigns up to half a billion dollars
        const MAX_REASONABLE_GOAL = 50000000000; // $500M in cents - supports major capital campaigns
        
        const validGoals = campaign.goals.filter(goal => {
          // Other goals count shares or helpers, not money
          if (goal.goal_type !== 'fundraising') return false;
          const amount = goal.target_amount || 0;
          if (amount > MAX_REASONABLE_GOAL) {
            return false; // Filter out corrupted goals
          }
          return true;
        });
        
        
        // Calculate goal target from valid goals
        goalTarget = validGoals.reduce((sum, goal) => sum + (goal.target_amount || 0), 0);
        
        if (goalTarget === 0 && campaign.goals.length > validGoals.length) {
          // Use a default goal if all were corrupted
          goalTarget = 0;
        }
        
        // Use actual raised amount divided by goal
        goalProgress = goalTarget > 0 ? (donationStats.totalAmount / goalTarget) * 100 : 0;
      }
      

      const analyticsResult = {
        campaignId: campaignId,
        title: campaign.title,
        status: campaign.status,
        createdAt: campaign.created_at,
        publishedAt: campaign.published_at,

        // Financial metrics
        financial: {
          totalRaised: donationStats.totalAmount,
          goalAmount: goalTarget,
          goalProgress: Math.min(goalProgress, 100),
          averageDonation: donationStats.averageAmount,
          largestDonation: donationStats.maxAmount,
          smallestDonation: donationStats.minAmount,
          platformFee: feeEngine.calculateDonationFee(donationStats.totalAmount).feeCents,
          donorNetAmount: feeEngine.calculateDonationFee(donationStats.totalAmount).netCents,
        },

        // Donation metrics
        donations: {
          totalDonations: donationStats.totalCount,
          totalRaised: donationStats.totalAmount,
          uniqueDonors: uniqueDonors,
          averageDonation: donationStats.averageAmount,
          averageDonorsPerDay: donationStats.donorsPerDay,
          donationsByDate: donationStats.byDate,
        },

        // Share metrics
        shares: {
          totalShares: shareStats.totalCount,
          sharesByChannel: shareStats.byChannel,
          averageSharesPerDay: shareStats.sharesPerDay,
          topChannel: shareStats.topChannel,
          shareGrowth: shareStats.growthTrend,
        },

        // Engagement metrics
        engagement: {
          totalViews: viewCount,
          viewsPerDay: engagement.viewsPerDay,
          conversionRate: parseFloat(conversionRate.toFixed(2)),
        },

        // Update metrics
        updates: {
          totalUpdates: updateStats.totalCount,
          averageUpdateEngagement: updateStats.averageEngagement,
          latestUpdateDate: updateStats.latestDate,
          updatesByType: updateStats.byType,
        },

        // Trending data
        trends: {
          dailyDonations: trends.dailyDonations,
          dailyShares: trends.dailyShares,
          dailyViews: trends.dailyViews,
          donationTrend: trends.donationTrend,
          shareTrend: trends.shareTrend,
          engagementTrend: trends.engagementTrend,
        },

        // Summary
        summary: {
          momentum: this.calculateMomentum(trends),
          health: this.calculateCampaignHealth(campaign, donationStats, shareStats, engagement),
          recommendations: this.generateRecommendations(campaign, donationStats, shareStats),
        },

        // Generated timestamp
        generatedAt: new Date(),
      };

      const totalElapsedTime = Date.now() - startTime;

      return analyticsResult;
    } catch (error) {
      const totalElapsedTime = Date.now() - startTime;
      console.error('❌ [Service] getCampaignAnalytics failed', {
        campaignId,
        error: error.message,
        elapsedTime: `${totalElapsedTime}ms`,
        stack: error.stack,
      });
      throw new Error(`Failed to get campaign analytics: ${error.message}`);
    }
  },

  /**
   * Get donation statistics
   * IMPORTANT: Uses campaign built-in fields as primary source of truth
   * Falls back to Transaction queries if needed
   */
  async getDonationStats(campaignId) {
    // Counted from the confirmed gifts themselves, so every figure agrees
    const match = { campaign_id: campaignId, transaction_type: 'donation', status: 'verified' };
    const [[totals], byDate] = await Promise.all([
      Transaction.aggregate([
        { $match: match },
        {
          $group: {
            _id: null,
            amount: { $sum: '$amount_cents' },
            count: { $sum: 1 },
            most: { $max: '$amount_cents' },
            least: { $min: '$amount_cents' },
            donors: { $addToSet: '$supporter_id' },
          },
        },
      ]),
      Transaction.aggregate([
        { $match: match },
        { $group: { _id: { $dateToString: { format: '%Y-%m-%d', date: '$created_at' } }, amount: { $sum: '$amount_cents' }, count: { $sum: 1 } } },
        { $sort: { _id: 1 } },
      ]),
    ]);
    const { amount = 0, count = 0, most = 0, least = 0, donors = [] } = totals || {};
    return {
      totalAmount: amount,
      totalCount: count,
      averageAmount: count ? Math.round(amount / count) : 0,
      maxAmount: most,
      minAmount: least,
      uniqueDonorCount: donors.length,
      donorsPerDay: byDate.length ? parseFloat((count / byDate.length).toFixed(2)) : 0,
      byDate: byDate.map((d) => ({ date: d._id, amount: d.amount, count: d.count })),
    };
  },

  /**
   * Get share statistics
   * IMPORTANT: Uses campaign built-in fields as primary source of truth
   * Falls back to ShareRecord queries if needed
   */
  async getShareStats(campaignId) {
    try {
      // Get campaign data to use as primary source
      const campaign = await findCampaignByAnyId(campaignId, { lean: true });
      if (!campaign) {
        throw new Error('Campaign not found');
      }
      // The route may hand us either identifier. Downstream aggregations query
      // Transaction / ShareRecord by `campaign_id`, which stores the ObjectId —
      // leaving a human ref in place would silently return zeroes rather than
      // failing loudly.
      campaignId = campaign._id;


      // SF-2: ShareRecord is the authoritative source for both the total and the
      // per-channel breakdown, so the two can never disagree. Earlier bugs:
      //   (a) per-channel read campaign.shares_by_channel (data is at
      //       campaign.metrics.shares_by_channel),
      //   (b) the aggregation grouped by $platform but the field is $channel,
      //   (c) campaign_id was matched as a raw string vs an ObjectId.
      const campaignObjectId = mongoose.Types.ObjectId.isValid(campaignId)
        ? new mongoose.Types.ObjectId(campaignId)
        : campaign._id;

      // Full union of valid channels so every platform renders (0 if unused).
      let byChannel = {
        facebook: 0, twitter: 0, instagram: 0, linkedin: 0, tiktok: 0,
        whatsapp: 0, telegram: 0, reddit: 0, sms: 0, email: 0, other: 0,
      };

      const thirtyDaysAgo = new Date(Date.now() - 30 * 24 * 60 * 60 * 1000);
      let sharesByDate = [];
      let recordTotal = 0;

      try {
        // Authoritative per-channel counts from the share records themselves.
        const recordsByChannel = await ShareRecord.aggregate([
          { $match: { campaign_id: campaignObjectId } },
          { $group: { _id: '$channel', count: { $sum: 1 } } },
        ]);
        recordsByChannel.forEach((r) => {
          if (r._id) {
            byChannel[r._id] = (byChannel[r._id] || 0) + r.count;
            recordTotal += r.count;
          }
        });

        // Shares-by-date trend (last 30 days).
        sharesByDate = await ShareRecord.aggregate([
          { $match: { campaign_id: campaignObjectId, created_at: { $gte: thirtyDaysAgo } } },
          { $group: { _id: { $dateToString: { format: '%Y-%m-%d', date: '$created_at' } }, count: { $sum: 1 } } },
          { $sort: { _id: 1 } },
        ]);
      } catch (shareError) {
        console.warn('⚠️ [Analytics] Could not fetch share details from ShareRecord:', shareError.message);
      }

      // Fallback to the denormalized campaign metrics only if there are no share
      // records yet (keeps the panel populated on legacy/denormalized-only data).
      const metricsByChannel = campaign.metrics?.shares_by_channel || {};
      if (recordTotal === 0 && metricsByChannel && typeof metricsByChannel === 'object') {
        for (const [ch, n] of Object.entries(metricsByChannel)) {
          if (typeof n === 'number') byChannel[ch] = (byChannel[ch] || 0) + n;
        }
      }

      // Total reconciles with the breakdown: prefer the record count, then the
      // denormalized metric counters, then the top-level share_count.
      const metricsShares =
        (campaign.metrics?.shares_paid || 0) + (campaign.metrics?.shares_free || 0);
      const totalShares = recordTotal || metricsShares || campaign.share_count || 0;

      // Find top channel
      let topChannel = 'facebook';
      let topCount = 0;
      Object.entries(byChannel).forEach(([channel, count]) => {
        if (count > topCount) {
          topCount = count;
          topChannel = channel;
        }
      });

      const sharesPerDay = sharesByDate.length > 0 ? totalShares / sharesByDate.length : 0;
      const growthTrend = this.calculateTrend(sharesByDate.map((s) => s.count));


      return {
        totalCount: totalShares,
        byChannel,
        topChannel,
        sharesPerDay: parseFloat(sharesPerDay.toFixed(2)),
        growthTrend,
        byDate: sharesByDate,
      };
    } catch (error) {
      console.error('❌ Error getting share stats:', error);
      return {
        totalCount: 0,
        byChannel: {
          facebook: 0,
          twitter: 0,
          linkedin: 0,
          email: 0,
          whatsapp: 0,
          link: 0,
        },
        topChannel: 'facebook',
        sharesPerDay: 0,
        growthTrend: 'stable',
        byDate: [],
      };
    }
  },

  /**
   * Get engagement metrics
   */
  async getEngagementMetrics(campaignId) {
    const campaign = await findCampaignByAnyId(campaignId, { lean: true });
    if (!campaign) {
      return {
        viewsPerDay: 0,
      };
    }

    // Estimate metrics based on campaign data
    const daysActive = campaign.published_at
      ? Math.ceil((Date.now() - new Date(campaign.published_at)) / (1000 * 60 * 60 * 24))
      : 1;

    const viewsPerDay = (campaign.view_count || 0) / Math.max(daysActive, 1);

    return {
      viewsPerDay: parseFloat(viewsPerDay.toFixed(2)),
    };
  },

  /**
   * Get update metrics
   */
  async getUpdateStats(campaignId) {
    try {
      const updates = await CampaignUpdate.find({
        campaign_id: campaignId,
        is_deleted: false,
        status: 'published',
      }).lean();

      if (updates.length === 0) {
        return {
          totalCount: 0,
          averageEngagement: 0,
          latestDate: null,
          byType: {},
        };
      }

      const latestDate = updates.reduce((latest, current) => {
        return new Date(current.created_at) > new Date(latest.created_at) ? current : latest;
      }).created_at;

      const totalEngagement = updates.reduce((sum, update) => {
        return (
          sum +
          (update.engagement.view_count +
            update.engagement.share_count +
            update.engagement.like_count +
            update.engagement.comment_count)
        );
      }, 0);

      const averageEngagement = Math.round(totalEngagement / updates.length);

      const byType = {};
      updates.forEach((update) => {
        byType[update.update_type] = (byType[update.update_type] || 0) + 1;
      });

      return {
        totalCount: updates.length,
        averageEngagement,
        latestDate,
        byType,
      };
    } catch (error) {
      console.error('Error getting update stats:', error);
      return {
        totalCount: 0,
        averageEngagement: 0,
        latestDate: null,
        byType: {},
      };
    }
  },

  /**
   * Get trends over time
   */
  async getTrends(campaignId) {
    try {
      // Get last 30 days of data
      const thirtyDaysAgo = new Date(Date.now() - 30 * 24 * 60 * 60 * 1000);

      // Donation trend
      const donationTrend = await Transaction.aggregate([
        {
          $match: {
            campaign_id: campaignId,
            transaction_type: 'donation',
            status: 'verified',
            created_at: { $gte: thirtyDaysAgo },
          },
        },
        {
          $group: {
            _id: {
              $dateToString: { format: '%Y-%m-%d', date: '$created_at' },
            },
            amount: { $sum: '$amount_cents' },
          },
        },
        { $sort: { _id: 1 } },
      ]);

      // Share trend
      const shareTrend = await ShareRecord.aggregate([
        {
          $match: {
            campaign_id: campaignId,
            created_at: { $gte: thirtyDaysAgo },
          },
        },
        {
          $group: {
            _id: {
              $dateToString: { format: '%Y-%m-%d', date: '$created_at' },
            },
            count: { $sum: 1 },
          },
        },
        { $sort: { _id: 1 } },
      ]);

      return {
        dailyDonations: donationTrend.map((d) => ({ date: d._id, amount: d.amount })),
        dailyShares: shareTrend.map((s) => ({ date: s._id, count: s.count })),
        dailyViews: [], // Would be populated from analytics service
        donationTrend: this.calculateTrend(donationTrend.map((d) => d.amount)),
        shareTrend: this.calculateTrend(shareTrend.map((s) => s.count)),
        engagementTrend: 'stable',
      };
    } catch (error) {
      console.error('Error getting trends:', error);
      return {
        dailyDonations: [],
        dailyShares: [],
        dailyViews: [],
        donationTrend: 'stable',
        shareTrend: 'stable',
        engagementTrend: 'stable',
      };
    }
  },

  /**
   * Calculate trend direction
   */
  calculateTrend(values) {
    if (values.length < 2) return 'stable';

    const mid = Math.floor(values.length / 2);
    const firstHalf = values.slice(0, mid);
    const secondHalf = values.slice(mid);

    const avgFirst = firstHalf.reduce((a, b) => a + b, 0) / firstHalf.length;
    const avgSecond = secondHalf.reduce((a, b) => a + b, 0) / secondHalf.length;

    const percentChange = ((avgSecond - avgFirst) / avgFirst) * 100;

    if (percentChange > 20) return 'increasing';
    if (percentChange < -20) return 'decreasing';
    return 'stable';
  },

  /**
   * Calculate campaign momentum
   */
  calculateMomentum(trends) {
    const donationTrend = trends.donationTrend === 'increasing' ? 1 : trends.donationTrend === 'decreasing' ? -1 : 0;
    const shareTrend = trends.shareTrend === 'increasing' ? 1 : trends.shareTrend === 'decreasing' ? -1 : 0;

    const momentum = (donationTrend + shareTrend) / 2;

    if (momentum > 0.3) return 'strong_positive';
    if (momentum > 0) return 'positive';
    if (momentum < -0.3) return 'strong_negative';
    if (momentum < 0) return 'negative';
    return 'stable';
  },

  /**
   * Calculate overall campaign health
   */
  calculateCampaignHealth(campaign, donations, shares, engagement) {
    let healthScore = 50; // Base score

    // Factor in goal progress
    if (campaign.goals && campaign.goals.length > 0) {
      const fundraisingGoal = campaign.goals.find((g) => g.goal_type === 'fundraising');
      if (fundraisingGoal) {
        const progress = (fundraisingGoal.current_amount / fundraisingGoal.target_amount) * 100;
        healthScore += Math.min(progress / 2, 20); // Max +20 points
      }
    }

    // Factor in engagement
    if (engagement.conversionRate > 5) {
      healthScore += 15;
    } else if (engagement.conversionRate > 2) {
      healthScore += 10;
    } else if (engagement.conversionRate > 1) {
      healthScore += 5;
    }

    // Factor in shares
    if (shares.totalCount > 50) {
      healthScore += 15;
    } else if (shares.totalCount > 20) {
      healthScore += 10;
    } else if (shares.totalCount > 5) {
      healthScore += 5;
    }

    healthScore = Math.min(healthScore, 100);

    if (healthScore >= 75) return 'excellent';
    if (healthScore >= 50) return 'good';
    if (healthScore >= 25) return 'fair';
    return 'needs_improvement';
  },

  /**
   * Generate recommendations
   */
  generateRecommendations(campaign, donations, shares) {
    const recommendations = [];

    if (donations.totalCount === 0) {
      recommendations.push('No donations yet. Consider sharing on social media to increase visibility.');
    }

    if (shares.totalCount < 10) {
      recommendations.push('Low share count. Try posting campaign updates to boost engagement.');
    }

    if (shares.byChannel.facebook === 0 && shares.byChannel.twitter === 0) {
      recommendations.push('Not reaching Facebook/Twitter audiences. Consider targeting these platforms.');
    }

    if (donations.averageAmount < 5000) {
      // assuming in cents, so $50
      recommendations.push('Average donation is low. Try highlighting the impact of larger donations.');
    }

    if (!campaign.published_at) {
      recommendations.push('Campaign not published yet. Publish to reach potential donors.');
    }

    return recommendations;
  },
};

module.exports = CampaignAnalyticsService;
