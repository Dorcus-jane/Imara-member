// node --test src/risk (npm test): the portal's ChamaTrust maths against the
// Python model it was exported from, and the inputs it reads from records.
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { MODEL, scoreInputs, loanInputs, loanOutcome, scoreLoan, trainingCsv } from './chamatrust.js'

test('gives the same probabilities as the Python model', () => {
  assert.ok(MODEL.checks.length >= 20)
  for (const check of MODEL.checks) {
    const { probability } = scoreInputs(check.input)
    assert.ok(Math.abs(probability - check.probability) < 1e-9,
      `${probability} vs ${check.probability}`)
  }
})

test('a reliable saver scores higher than a risky borrower', () => {
  const good = scoreInputs({ on_time_rate: 0.95, tenure_months: 48, past_loans_on_time: 3,
    past_loans_late: 0, loan_to_savings: 0.8, guarantor_cover: 1 })
  const risky = scoreInputs({ on_time_rate: 0.4, tenure_months: 2, past_loans_on_time: 0,
    past_loans_late: 3, loan_to_savings: 3, guarantor_cover: 0 })
  assert.ok(good.score > 80 && !good.review, JSON.stringify(good))
  assert.ok(risky.score < 50 && risky.review, JSON.stringify(risky))
  assert.match(good.strengths.join(' '), /repaid on time|guarantors|savings|member/)
  assert.match(risky.concerns.join(' '), /late|savings/)
})

test('missing inputs use the median; out-of-range ones are capped', () => {
  const result = scoreInputs({ on_time_rate: null, tenure_months: 500, past_loans_on_time: 0,
    past_loans_late: 0, loan_to_savings: 1, guarantor_cover: 0 })
  const onTime = result.parts.find((part) => part.name === 'on_time_rate')
  const tenure = result.parts.find((part) => part.name === 'tenure_months')
  assert.equal(onTime.known, false)
  assert.equal(onTime.value, MODEL.medians[0])
  assert.equal(tenure.capped, true)
  assert.equal(tenure.value, MODEL.ranges.tenure_months[1])
})

const at = (iso) => new Date(iso)
const member = { id: 'm1', createdAt: at('2025-01-10') }
const repaidLoan = { id: 'old', memberId: 'm1', status: 'repaid', amount: 200000,
  schedule: [{ number: 1, dueDate: '2025-03-01', payment: 110000 }, { number: 2, dueDate: '2025-04-01', payment: 110000 }] }
const lateLoan = { id: 'late', memberId: 'm1', status: 'repaid', amount: 100000,
  schedule: [{ number: 1, dueDate: '2025-06-01', payment: 105000 }] }
const repayments = [
  { loanId: 'old', amount: 110000, createdAt: at('2025-02-25') },
  { loanId: 'old', amount: 110000, createdAt: at('2025-03-30') },
  { loanId: 'late', amount: 105000, createdAt: at('2025-07-15') },
]
const deposits = [
  { memberId: 'm1', amount: 100000, status: 'confirmed', receivedAt: at('2025-10-05') },
  { memberId: 'm1', amount: 50000, status: 'confirmed', receivedAt: at('2025-11-05') },
  { memberId: 'm1', amount: 999999, status: 'pending', receivedAt: at('2025-12-05') },
  { memberId: 'm1', amount: 999999, status: 'rejected', receivedAt: at('2025-12-06') },
  { memberId: 'm1', amount: 70000, status: 'confirmed', receivedAt: at('2026-02-01') },
  { memberId: 'm2', amount: 5000, status: 'confirmed', receivedAt: at('2025-12-01') },
]

test('inputs come from the member records before the request', () => {
  const loan = { id: 'new', memberId: 'm1', amount: 300000, createdAt: at('2026-01-15'), guarantorName: '' }
  const inputs = loanInputs({ loan, member, deposits, loans: [repaidLoan, lateLoan, loan], repayments })
  // 12 months Jan–Dec 2025; deposits in Oct and Nov count, pending/rejected do not.
  assert.equal(inputs.on_time_rate, 2 / 12)
  assert.ok(Math.abs(inputs.tenure_months - 12.2) < 0.1)
  assert.equal(inputs.past_loans_on_time, 1)
  assert.equal(inputs.past_loans_late, 1)
  assert.equal(inputs.loan_to_savings, 2)
  assert.equal(inputs.guarantor_cover, 0)
})

test('guarantor cover: recorded amount, unknown, or none', () => {
  const base = { id: 'n', memberId: 'm1', amount: 400000, createdAt: at('2026-01-15') }
  const records = { member, deposits, loans: [], repayments: [] }
  assert.equal(loanInputs({ ...records, loan: { ...base, guarantorCover: 100000 } }).guarantor_cover, 0.25)
  assert.equal(loanInputs({ ...records, loan: { ...base, guarantorName: 'Peter' } }).guarantor_cover, null)
  assert.equal(loanInputs({ ...records, loan: base }).guarantor_cover, 0)
})

test('no savings yet gives the riskiest loan-to-savings the model knows', () => {
  const loan = { id: 'n', memberId: 'm9', amount: 50000, createdAt: at('2026-01-15') }
  const result = scoreLoan({ loan, member: { createdAt: at('2026-01-01') }, deposits: [], loans: [], repayments: [] })
  const part = result.parts.find((item) => item.name === 'loan_to_savings')
  assert.equal(part.value, MODEL.ranges.loan_to_savings[1])
  assert.equal(result.inputs.on_time_rate, null)
})

test('a loan defaults when an instalment is more than 90 days late', () => {
  assert.equal(loanOutcome(repaidLoan, repayments), 0)
  assert.equal(loanOutcome(lateLoan, repayments), 0)
  const unpaid = { id: 'u', status: 'active', schedule: [{ dueDate: '2026-01-01', payment: 10 }] }
  assert.equal(loanOutcome(unpaid, [], at('2026-03-01')), null)
  assert.equal(loanOutcome(unpaid, [], at('2026-04-15')), 1)
  const veryLate = { id: 'v', status: 'repaid', schedule: [{ dueDate: '2025-01-01', payment: 10 }] }
  assert.equal(loanOutcome(veryLate, [{ loanId: 'v', amount: 10, createdAt: at('2025-06-01') }]), 1)
  assert.equal(loanOutcome({ status: 'pending' }, []), null)
})

test('training export has finished loans only and no personal data', () => {
  const pending = { id: 'p', memberId: 'm1', status: 'pending', amount: 1, createdAt: at('2026-01-01') }
  const named = { ...repaidLoan, memberName: 'Grace Nakato', createdAt: at('2025-02-01') }
  const { csv, rows, defaults } = trainingCsv({ members: [{ ...member, name: 'Grace Nakato' }], deposits,
    loans: [named, { ...lateLoan, createdAt: at('2025-05-01') }, pending], repayments })
  const lines = csv.trim().split('\n')
  assert.equal(lines[0], `${MODEL.features.join(',')},defaulted`)
  assert.equal(rows, 2)
  assert.equal(defaults, 0)
  assert.doesNotMatch(csv, /Grace|m1|old/)
})
