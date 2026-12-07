"""Train, evaluate and export the ChamaTrust credit-score model.

    python train.py                    # the generated data in data/chama_loans.csv
    python train.py --data loans.csv   # real loan history exported from the
                                       # admin portal (Loan management >
                                       # Export for ChamaTrust)
    python train.py --verify           # check the saved model and its export

The model estimates the probability that a member defaults on a loan (an
instalment more than 90 days late). The credit score is 100 x (1 - that
probability). The admin portal runs the exported copy (models/risk_v2.json,
also written to the portal's src/risk/model.json), so no server is needed.
"""
import argparse
import json
import sys
from datetime import datetime, timezone
from pathlib import Path

import joblib
import numpy as np
import pandas as pd
from sklearn.ensemble import HistGradientBoostingClassifier
from sklearn.impute import SimpleImputer
from sklearn.linear_model import LogisticRegression
from sklearn.metrics import brier_score_loss, roc_auc_score
from sklearn.model_selection import StratifiedKFold, cross_val_score, train_test_split
from sklearn.pipeline import make_pipeline
from sklearn.preprocessing import StandardScaler

from scoring import FEATURES

HERE = Path(__file__).resolve().parent
SYNTHETIC = HERE / "data" / "chama_loans.csv"
MODEL = HERE / "models" / "risk_v2.joblib"
EXPORT = HERE / "models" / "risk_v2.json"
PORTAL_EXPORT = HERE.parent / "loan_management_system" / "web" / "src" / "risk" / "model.json"
SEED = 42
# Probability of default at which the portal asks the admin to look closely.
REVIEW_THRESHOLD = 0.30
# Below this much real history the result would mostly be noise.
MIN_REAL_ROWS, MIN_REAL_DEFAULTS = 200, 20
# Columns used only to check fairness, never as model inputs.
AUDIT_COLUMNS = ["gender", "region"]


def load(path):
    df = pd.read_csv(path)
    missing = [c for c in FEATURES + ["defaulted"] if c not in df.columns]
    if missing:
        sys.exit(f"{path} is missing columns: {', '.join(missing)}")
    df = df.dropna(subset=["defaulted"])
    df["defaulted"] = df["defaulted"].astype(int)
    if not set(df["defaulted"].unique()) <= {0, 1}:
        sys.exit("defaulted must be 0 or 1")
    return df


def logistic(c):
    return make_pipeline(SimpleImputer(strategy="median"), StandardScaler(),
                         LogisticRegression(C=c, max_iter=1000))


def calibration_table(y, p, bins=5):
    """Average predicted vs actual default rate, by predicted-risk group."""
    order = np.argsort(p)
    rows = []
    for chunk in np.array_split(order, bins):
        rows.append({"predicted": round(float(p[chunk].mean()), 3),
                     "actual": round(float(y[chunk].mean()), 3),
                     "loans": int(len(chunk))})
    return rows


def fairness(df, p):
    """Average score and share flagged for review, by group (if recorded)."""
    out = {}
    for col in AUDIT_COLUMNS:
        if col not in df.columns:
            continue
        audit = df.assign(score=(1 - p) * 100, flagged=p >= REVIEW_THRESHOLD)
        out[col] = (audit.groupby(col)
                    .agg(avg_score=("score", "mean"),
                         actual_default=("defaulted", "mean"),
                         flagged=("flagged", "mean"))
                    .round(3).to_dict(orient="index"))
    return out


def export(model, df, source, metrics):
    imputer, scaler, clf = model.named_steps.values()
    X = df[FEATURES]
    # Parity checks: the portal's JavaScript must give these probabilities.
    sample = X.sample(25, random_state=SEED)
    checks = [{"input": {k: (None if pd.isna(v) else float(v))
                         for k, v in row.items()},
               "probability": float(p)}
              for (_, row), p in zip(sample.iterrows(),
                                     model.predict_proba(sample)[:, 1])]
    return {
        "name": "ChamaTrust",
        "version": "2",
        "trainedAt": datetime.now(timezone.utc).strftime("%Y-%m-%d"),
        "trainingData": {"source": source, "rows": int(len(df)),
                         "defaultRate": round(float(df["defaulted"].mean()), 3)},
        "features": FEATURES,
        "medians": [float(v) for v in imputer.statistics_],
        "means": [float(v) for v in scaler.mean_],
        "scales": [float(v) for v in scaler.scale_],
        "coefficients": [float(v) for v in clf.coef_[0]],
        "intercept": float(clf.intercept_[0]),
        # Inputs are kept inside what the model has seen.
        "ranges": {f: [float(X[f].min()), float(X[f].max())] for f in FEATURES},
        "reviewThreshold": REVIEW_THRESHOLD,
        "metrics": metrics,
        "checks": checks,
    }


def predict_from_export(spec, rows):
    """The same maths as the portal (src/risk/chamatrust.js), in numpy."""
    x = np.array([[np.nan if r[f] is None else r[f] for f in spec["features"]]
                  for r in rows], dtype=float)
    x = np.where(np.isnan(x), spec["medians"], x)
    z = (x - spec["means"]) / spec["scales"]
    logit = z @ np.array(spec["coefficients"]) + spec["intercept"]
    return 1 / (1 + np.exp(-logit))


def verify():
    model = joblib.load(MODEL)
    spec = json.loads(EXPORT.read_text())
    portal = json.loads(PORTAL_EXPORT.read_text())
    if portal != spec:
        sys.exit(f"{PORTAL_EXPORT} differs from {EXPORT}: run train.py again")
    rows = [c["input"] for c in spec["checks"]]
    frame = pd.DataFrame(rows)[FEATURES].astype(float)
    expected = np.array([c["probability"] for c in spec["checks"]])
    if not np.allclose(model.predict_proba(frame)[:, 1], expected, atol=1e-9):
        sys.exit("risk_v2.joblib does not match its export")
    if not np.allclose(predict_from_export(spec, rows), expected, atol=1e-9):
        sys.exit("the exported formula does not match the model")
    print(f"OK: model, export and portal copy agree on {len(rows)} checks")


def main():
    parser = argparse.ArgumentParser(description=__doc__,
                                     formatter_class=argparse.RawDescriptionHelpFormatter)
    parser.add_argument("--data", type=Path, default=SYNTHETIC)
    parser.add_argument("--verify", action="store_true")
    args = parser.parse_args()
    if args.verify:
        return verify()

    source = "generated" if args.data.resolve() == SYNTHETIC else "imara"
    df = load(args.data)
    if source == "imara" and (len(df) < MIN_REAL_ROWS
                              or df["defaulted"].sum() < MIN_REAL_DEFAULTS):
        sys.exit(f"Only {len(df)} finished loans ({int(df['defaulted'].sum())} "
                 f"defaults): wait for at least {MIN_REAL_ROWS} loans and "
                 f"{MIN_REAL_DEFAULTS} defaults before retraining.")
    X, y = df[FEATURES], df["defaulted"]
    X_tr, X_te, y_tr, y_te = train_test_split(
        X, y, test_size=0.2, stratify=y, random_state=SEED)
    folds = StratifiedKFold(5, shuffle=True, random_state=SEED)

    # Choose regularisation by cross-validation on the training part only.
    print("Cross-validated AUC on the training part:")
    cv = {}
    for c in [0.01, 0.1, 1.0, 10.0]:
        cv[c] = cross_val_score(logistic(c), X_tr, y_tr, cv=folds,
                                scoring="roc_auc").mean()
        print(f"  logistic regression, C={c:<5} {cv[c]:.4f}")
    gb = cross_val_score(HistGradientBoostingClassifier(random_state=SEED),
                         X_tr, y_tr, cv=folds, scoring="roc_auc").mean()
    print(f"  gradient boosting (comparison) {gb:.4f}")
    best_c = max(cv, key=cv.get)

    # Held-out test: measured once, on loans the model never saw.
    model = logistic(best_c).fit(X_tr, y_tr)
    p = model.predict_proba(X_te)[:, 1]
    flagged = p >= REVIEW_THRESHOLD
    metrics = {
        "C": best_c,
        "cvAuc": round(float(cv[best_c]), 4),
        "testAuc": round(float(roc_auc_score(y_te, p)), 4),
        "testBrier": round(float(brier_score_loss(y_te, p)), 4),
        "gradientBoostingCvAuc": round(float(gb), 4),
        "flaggedShare": round(float(flagged.mean()), 3),
        "defaultsCaught": round(float(flagged[y_te.values == 1].mean()), 3),
        "flaggedThatDefaulted": round(float(y_te.values[flagged].mean()), 3),
        "calibration": calibration_table(y_te.values, p),
        "fairness": fairness(df.loc[X_te.index], p),
    }
    print(json.dumps({k: v for k, v in metrics.items()
                      if k not in ("calibration", "fairness")}, indent=2))
    print("Calibration (predicted vs actual default rate):",
          metrics["calibration"])
    for col, groups in metrics["fairness"].items():
        print(f"Fairness by {col}:", groups)

    # Final model: the chosen settings, refit on every loan.
    final = logistic(best_c).fit(X, y)
    spec = export(final, df, source, metrics)
    MODEL.parent.mkdir(exist_ok=True)
    joblib.dump(final, MODEL)
    text = json.dumps(spec, indent=1) + "\n"
    EXPORT.write_text(text)
    PORTAL_EXPORT.parent.mkdir(parents=True, exist_ok=True)
    PORTAL_EXPORT.write_text(text)
    print(f"Saved {MODEL.name}, {EXPORT.name} and the portal copy")
    verify()


if __name__ == "__main__":
    main()
