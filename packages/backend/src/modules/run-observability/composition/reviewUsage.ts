import { createReviewUsage, createReviewPricing } from '../infrastructure/reviewUsage'
export function composeReviewUsage(db: Parameters<typeof createReviewUsage>[0]) {
  return createReviewUsage(db)
}
export function composeReviewPricing(db: Parameters<typeof createReviewPricing>[0]) {
  return createReviewPricing(db)
}
