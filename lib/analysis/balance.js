/**
 * Balance-sheet derivations with an explicit fallback chain.
 *
 * Why this module exists: for a bank, "current liabilities + long-term
 * liabilities" is not the total — TDX's native snapshot reports 流动负债=0 and
 * 长期负债=67.31 亿 for 浦发银行, while the real total liabilities are 9.61 万亿.
 * Using that sum displayed a balance sheet 140× too small. Total assets minus
 * total equity is always the right identity when the direct field is missing.
 */
import { num } from '../core/util.js'

/**
 * @returns {{ value: number|null, source: string|null, approximate: boolean }}
 */
export function totalLiabilities ({ balance, native } = {}) {
  const direct = num(balance?.TOTAL_LIABILITIES)
  if (direct !== null) return { value: direct, source: '资产负债表·负债合计', approximate: false }

  const assets = num(balance?.TOTAL_ASSETS)
  const equity = num(balance?.TOTAL_EQUITY)
  if (assets !== null && equity !== null && assets > equity) {
    return { value: assets - equity, source: '资产负债表·总资产−总权益', approximate: false }
  }

  const nAssets = num(native?.zongzichan)
  const nEquity = num(native?.jingzichan)
  if (nAssets !== null && nEquity !== null && nAssets > nEquity) {
    return { value: nAssets - nEquity, source: '通达信财务·总资产−净资产', approximate: false }
  }

  // Last resort. Labelled as approximate because it omits other liability items
  // (banks have almost none in these two buckets, which is why it used to look
  // plausible while being off by two orders of magnitude).
  const current = num(native?.liudongfuzhai)
  const longTerm = num(native?.changqifuzhai)
  if (current !== null && longTerm !== null && current + longTerm > 0) {
    return { value: current + longTerm, source: '通达信财务·流动负债+长期负债（近似）', approximate: true }
  }
  return { value: null, source: null, approximate: false }
}

/** Debt ratio that follows the same source as `totalLiabilities`. */
export function debtRatio ({ balance, native, liabilities } = {}) {
  const ratio = num(balance?.DEBT_ASSET_RATIO)
  if (ratio !== null) return ratio
  const assets = num(balance?.TOTAL_ASSETS) ?? num(native?.zongzichan)
  const total = num(liabilities) ?? totalLiabilities({ balance, native }).value
  if (assets !== null && assets > 0 && total !== null) return (total / assets) * 100
  return null
}
