# ChamaTrust credit score

ChamaTrust estimates the chance that a member defaults on a loan, meaning an
instalment paid more than 90 days late or not at all. The credit score is
100 × (1 − that chance), so higher is safer. The IMARA admin portal shows it
on every loan application (Loan management, "Credit score" column) as advice
for the person deciding. It never approves or rejects a loan by itself.

## How it is connected

`train.py` trains a logistic regression and exports it twice:

- `models/risk_v2.joblib`, used by the optional Python service (`api.py`)
- `models/risk_v2.json`, also copied to
  `loan_management_system/web/src/risk/model.json`, which the admin portal
  runs in the browser (`src/risk/chamatrust.js`). No server and no cost.

The portal works out the six inputs from each member's IMARA records as they
stood on the day the loan was requested:

| Input | From IMARA records |
|---|---|
| `on_time_rate` | Share of the last 12 full months (since joining) with at least one confirmed deposit, standing in for "contributions paid on time" |
| `tenure_months` | Months from the member record's creation to the request |
| `past_loans_on_time` | Earlier loans repaid in full with every instalment paid by its due date |
| `past_loans_late` | Earlier loans repaid in full with any instalment late |
| `loan_to_savings` | Amount requested ÷ confirmed savings (no savings counts as the highest ratio) |
| `guarantor_cover` | Guarantor cover entered on the application ÷ amount; 0 with no guarantor; not recorded if a guarantor is named without an amount |

An input that is not recorded gets the training median, as in training.
Inputs outside the range the model has seen are capped to that range.
`node --test` in the web app checks that the browser gives the same
probabilities as scikit-learn.

## Limits: read before relying on it

The model has learned only from 5,000 generated (made-up) loans in
`data/chama_loans.csv`, because IMARA has no finished loans yet. On loans it
had not seen it scores AUC 0.72 (0.5 is guessing, 1 is perfect). That says how
well it fits the generated data, not how well it will predict real members.
Its scores are reasonable in direction (late repayment and borrowing far
above savings lower the score), but the weights are not yet learned from real
people. Retrain it on IMARA's own history as soon as there is enough.

## Retraining on real IMARA loans

1. In the admin portal, open Loan management and click "Export for
   ChamaTrust". It downloads a CSV of finished loans (repaid, or more than 90
   days late): the six inputs and whether it defaulted. No names or IDs.
2. Train and check:

   ```
   python3 -m venv .venv && .venv/bin/pip install -r requirements.txt
   .venv/bin/python train.py --data chamatrust-loans-YYYY-MM-DD.csv
   ```

   It refuses to train on fewer than 200 finished loans or 20 defaults, where
   the result would mostly be noise. It prints cross-validated and held-out
   AUC, calibration, and the share of loans flagged for review.
3. Commit the new `models/risk_v2.*` and the portal's `src/risk/model.json`
   and deploy the portal. The score panel then says it was trained on IMARA
   loans.

`train.py` with no arguments retrains on the generated data. `train.py
--verify` (run in CI) checks the saved model, its export and the portal copy
agree.

## Fairness

The generated data has gender and region columns that are never model
inputs; `train.py` reports the average score and the share flagged by group
for them. IMARA does not record gender or region, so this check runs only on
data that has them. Review it before using the model with real members.

## Files

- `train.py`: training, evaluation, export, `--verify`
- `scoring.py`, `api.py`: optional FastAPI service (`uvicorn api:app`)
- `trrain.ipynb`: the original exploration notebook (v1); `train.py` replaces it
- `data/chama_loans.csv`: the generated training data
