// ChamaTrust credit score in the admin portal. model.json is exported by
// chamatrust-risk/train.py: a logistic regression (median fill, scaling,
// weights) that estimates the chance a member defaults on a loan, meaning an
// instalment more than 90 days late. Score = 100 x (1 - that chance).
// The inputs come from the member's records as they stood on the day the
// loan was requested, so training data exported from here has no hindsight.
import defaultModel from './model.json' with { type: 'json' }

export const MODEL = defaultModel
const DAY = 24 * 60 * 60 * 1000
const DEFAULT_DAYS = 90

const toDate = (value) => {
  if (!value) return null
  if (typeof value.toDate === 'function') return value.toDate()
  const date = new Date(value)
  return Number.isNaN(date.getTime()) ? null : date
}
const endOfDay = (isoDate) => new Date(`${isoDate}T23:59:59.999`)
const percent = (value) => `${Math.round(value * 100)}%`
const confirmed = (deposit) => deposit.status !== 'pending' && deposit.status !== 'rejected'

const DESCRIBE = {
  on_time_rate: (v) => `saved in ${percent(v)} of recent months`,
  tenure_months: (v) => `${Math.round(v)} months as a member`,
  past_loans_on_time: (v) => `${Math.round(v)} past loans repaid on time`,
  past_loans_late: (v) => `${Math.round(v)} past loans repaid late`,
  loan_to_savings: (v) => `loan is ${v.toFixed(1)}× their savings`,
  guarantor_cover: (v) => `guarantors cover ${percent(v)} of the loan`,
}

export const FEATURE_LABELS = {
  on_time_rate: 'Months with savings (last 12)',
  tenure_months: 'Months as a member',
  past_loans_on_time: 'Past loans repaid on time',
  past_loans_late: 'Past loans repaid late',
  loan_to_savings: 'Loan ÷ savings',
  guarantor_cover: 'Guarantor cover',
}

export function describeFeature(name, value) {
  return DESCRIBE[name](value)
}

// inputs: {feature: number | null}. null means not recorded: the model's
// median is used, as in training. Values outside what the model has seen
// are capped to that range.
export function scoreInputs(inputs, model = MODEL) {
  let logit = model.intercept
  const parts = model.features.map((name, index) => {
    const raw = inputs[name]
    const known = typeof raw === 'number' && Number.isFinite(raw)
    const [low, high] = model.ranges[name]
    const value = known ? Math.min(high, Math.max(low, raw)) : model.medians[index]
    const effect = model.coefficients[index] * (value - model.means[index]) / model.scales[index]
    logit += effect
    return { name, value, known, capped: known && value !== raw, effect }
  })
  const probability = 1 / (1 + Math.exp(-logit))
  // Inputs that were not recorded are neither strengths nor concerns.
  const byEffect = parts.filter((part) => part.known).sort((a, b) => a.effect - b.effect)
  const reason = (part) => describeFeature(part.name, part.value)
  return {
    probability,
    score: Math.round((1 - probability) * 100),
    review: probability >= model.reviewThreshold,
    parts,
    strengths: byEffect.filter((part) => part.effect < 0).slice(0, 2).map(reason),
    concerns: byEffect.reverse().filter((part) => part.effect > 0).slice(0, 2).map(reason),
  }
}

function monthIndex(date) {
  return date.getFullYear() * 12 + date.getMonth()
}

// Date by which the loan's repayments reached each instalment's running total,
// or null for instalments not yet covered.
function instalmentPaidDates(loan, repayments) {
  const payments = repayments
    .filter((item) => item.loanId === loan.id)
    .map((item) => ({ date: toDate(item.createdAt), amount: Number(item.amount) || 0 }))
    .filter((item) => item.date)
    .sort((a, b) => a.date - b.date)
  let due = 0
  return (loan.schedule || []).map((item) => {
    due += Number(item.payment) || 0
    let paid = 0
    for (const payment of payments) {
      paid += payment.amount
      if (paid >= due - 1) return { dueDate: item.dueDate, paidOn: payment.date }
    }
    return { dueDate: item.dueDate, paidOn: null }
  })
}

// 1 if an instalment was paid, or is still unpaid, more than 90 days after
// it was due; 0 if the loan was repaid without that; null while unknown.
export function loanOutcome(loan, repayments, now = new Date()) {
  if (!['active', 'repaid'].includes(loan.status) || !loan.schedule?.length) return null
  const instalments = instalmentPaidDates(loan, repayments)
  const defaulted = instalments.some(({ dueDate, paidOn }) =>
    ((paidOn || now) - endOfDay(dueDate)) / DAY > DEFAULT_DAYS)
  if (defaulted) return 1
  return loan.status === 'repaid' ? 0 : null
}

// The model's inputs for one loan request, from IMARA records up to the
// moment it was made. Returns {feature: number | null}.
export function loanInputs({ loan, member, deposits, loans, repayments }) {
  const asOf = toDate(loan.createdAt) || new Date()
  const joined = toDate(member?.createdAt)
  const memberDeposits = deposits.filter((item) => item.memberId === loan.memberId && confirmed(item))
    .map((item) => ({ ...item, date: toDate(item.receivedAt) || toDate(item.createdAt) }))
    .filter((item) => item.date && item.date <= asOf)

  // Regular saving stands in for "contributions paid on time": the share of
  // the last 12 full months (since joining) with at least one deposit.
  let onTimeRate = null
  if (joined) {
    const last = monthIndex(asOf) - 1
    const first = Math.max(monthIndex(joined), last - 11)
    if (last >= first) {
      const months = new Set(memberDeposits.map((item) => monthIndex(item.date)))
      let saved = 0
      for (let month = first; month <= last; month += 1) if (months.has(month)) saved += 1
      onTimeRate = saved / (last - first + 1)
    }
  }

  let onTime = 0
  let late = 0
  for (const other of loans) {
    if (other.id === loan.id || other.memberId !== loan.memberId || other.status !== 'repaid' || !other.schedule?.length) continue
    const instalments = instalmentPaidDates(other, repayments)
    const finished = instalments.at(-1).paidOn
    if (!finished || finished > asOf) continue
    if (instalments.every(({ dueDate, paidOn }) => paidOn && paidOn <= endOfDay(dueDate))) onTime += 1
    else late += 1
  }

  const amount = Number(loan.amount) || 0
  const savings = memberDeposits.reduce((sum, item) => sum + (Number(item.amount) || 0), 0)
  let guarantorCover = 0
  if (typeof loan.guarantorCover === 'number' && amount > 0) guarantorCover = Math.min(1, loan.guarantorCover / amount)
  else if (loan.guarantorName) guarantorCover = null

  return {
    on_time_rate: onTimeRate,
    tenure_months: joined ? Math.max(0, (asOf - joined) / (DAY * 30.44)) : null,
    past_loans_on_time: onTime,
    past_loans_late: late,
    // No savings yet: the riskiest ratio the model knows.
    loan_to_savings: savings > 0 ? amount / savings : Number.MAX_VALUE,
    guarantor_cover: guarantorCover,
  }
}

export function scoreLoan(records, model = MODEL) {
  const inputs = loanInputs(records)
  return { inputs, ...scoreInputs(inputs, model) }
}

// CSV of finished loans for train.py --data: the inputs as they were when
// each loan was requested, and whether it defaulted. No names or IDs.
export function trainingCsv({ members, deposits, loans, repayments, now = new Date() }) {
  const memberById = new Map(members.map((member) => [member.id, member]))
  const header = [...MODEL.features, 'defaulted']
  const rows = []
  for (const loan of loans) {
    const defaulted = loanOutcome(loan, repayments, now)
    if (defaulted === null) continue
    const inputs = loanInputs({ loan, member: memberById.get(loan.memberId), deposits, loans, repayments })
    rows.push([...MODEL.features.map((name) => {
      const value = inputs[name]
      if (value === null) return ''
      return String(value === Number.MAX_VALUE ? MODEL.ranges[name][1] : Math.round(value * 1000) / 1000)
    }), String(defaulted)])
  }
  return { csv: [header, ...rows].map((row) => row.join(',')).join('\n') + '\n', rows: rows.length, defaults: rows.filter((row) => row.at(-1) === '1').length }
}
