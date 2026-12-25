/**
 * Pure Python stdlib statistical analysis script executed strictly inside the
 * isolated Docker sandbox (`python:3.12-alpine`, `--network none`, non-root).
 *
 * Reads JSON dataset payload from the controlled read-only mount
 * `/sandbox/input.json` when present (supporting multi-megabyte datasets without
 * the 64 KB stdin cap), falling back to stdin for small/direct invocations.
 * Untrusted dataset values are NEVER interpolated into executable Python code.
 */
export const PYTHON_DATA_ANALYSIS_SCRIPT = `
import json
import math
import os
import re
import sys
from collections import Counter

_INPUT_FILE = "/sandbox/input.json"
if os.path.isfile(_INPUT_FILE) and not os.path.islink(_INPUT_FILE):
    with open(_INPUT_FILE, "r", encoding="utf-8") as _f:
        payload = json.load(_f)
else:
    payload = json.loads(sys.stdin.read())
fmt = payload.get("format", "csv")
columns = payload.get("columns", [])
rows = payload.get("rows", [])
lines = payload.get("lines", [])

def is_valid_number(v):
    return isinstance(v, (int, float)) and not isinstance(v, bool) and math.isfinite(v)

def quantile(sorted_vals, q):
    n = len(sorted_vals)
    if n == 0:
        return None
    if n == 1:
        return float(sorted_vals[0])
    pos = (n - 1) * q
    lo = math.floor(pos)
    hi = math.ceil(pos)
    if lo == hi:
        return float(sorted_vals[lo])
    weight = pos - lo
    return float(sorted_vals[lo] * (1.0 - weight) + sorted_vals[hi] * weight)

def round_num(val):
    if val is None or not math.isfinite(val):
        return None
    return round(float(val), 6)

def compute_histogram(values, num_bins=10):
    if not values:
        return []
    vmin = min(values)
    vmax = max(values)
    if vmin == vmax:
        return [{"binStart": round_num(vmin), "binEnd": round_num(vmax), "count": len(values)}]
    width = (vmax - vmin) / num_bins
    bins = [0] * num_bins
    for x in values:
        idx = int((x - vmin) / width)
        if idx >= num_bins:
            idx = num_bins - 1
        bins[idx] += 1
    out = []
    for i in range(num_bins):
        out.append({
            "binStart": round_num(vmin + i * width),
            "binEnd": round_num(vmin + (i + 1) * width),
            "count": bins[i],
        })
    return out

def compute_trend(pairs):
    n = len(pairs)
    if n < 2:
        return None
    xs = [p[0] for p in pairs]
    ys = [p[1] for p in pairs]
    mx = sum(xs) / n
    my = sum(ys) / n
    sxx = sum((x - mx) ** 2 for x in xs)
    if sxx == 0:
        return None
    sxy = sum((x - mx) * (y - my) for x, y in pairs)
    slope = sxy / sxx
    intercept = my - slope * mx
    ss_tot = sum((y - my) ** 2 for y in ys)
    ss_res = sum((y - (slope * x + intercept)) ** 2 for x, y in pairs)
    r2 = 1.0 - (ss_res / ss_tot) if ss_tot > 0 else 1.0
    if abs(slope) < 1e-9:
        direction = "flat"
    elif slope > 0:
        direction = "increasing"
    else:
        direction = "decreasing"
    return {
        "slope": round_num(slope),
        "intercept": round_num(intercept),
        "rSquared": round_num(r2),
        "direction": direction,
        "pointsAnalyzed": n,
    }

def pearson(xs, ys):
    n = len(xs)
    if n < 2:
        return None
    mx = sum(xs) / n
    my = sum(ys) / n
    num = sum((x - mx) * (y - my) for x, y in zip(xs, ys))
    dx = math.sqrt(sum((x - mx) ** 2 for x in xs))
    dy = math.sqrt(sum((y - my) ** 2 for y in ys))
    if dx == 0 or dy == 0:
        return None
    return round_num(num / (dx * dy))

if fmt == "txt":
    text_all = "\\n".join(lines)
    words = re.findall(r"[A-Za-z0-9_']+", text_all.lower())
    word_counts = Counter(words).most_common(20)
    num_tokens = []
    for tok in re.findall(r"-?(?:\\d+\\.\\d+|\\d+)", text_all):
        try:
            v = float(tok)
            if math.isfinite(v):
                num_tokens.append(v)
        except ValueError:
            pass
    num_stats = None
    if num_tokens:
        svals = sorted(num_tokens)
        mean = sum(svals) / len(svals)
        num_stats = {
            "count": len(svals),
            "mean": round_num(mean),
            "median": round_num(quantile(svals, 0.5)),
            "min": round_num(svals[0]),
            "max": round_num(svals[-1]),
            "sum": round_num(sum(svals)),
        }
    output = {
        "format": "txt",
        "rowCount": len(lines),
        "statistics": {
            "lineCount": len(lines),
            "wordCount": len(words),
            "uniqueWordCount": len(set(words)),
            "charCount": len(text_all),
            "numericTokensSummary": num_stats,
        },
        "distributions": {
            "topWords": [{"label": w, "count": c} for w, c in word_counts]
        },
        "trends": {},
        "correlations": {},
        "anomalies": [],
        "charts": [
            {
                "id": "top_words",
                "type": "bar",
                "title": "Top Words Frequency",
                "data": [{"label": w, "value": c} for w, c in word_counts[:10]],
            }
        ],
    }
    print(json.dumps(output))
    sys.exit(0)

numeric_cols = []
statistics = {}
distributions = {}
trends = {}
anomalies = []
charts = []

for col in columns:
    raw_vals = [row.get(col) for row in rows]
    missing = sum(1 for v in raw_vals if v is None or v == "")
    num_pairs = [(idx, float(v)) for idx, v in enumerate(raw_vals) if is_valid_number(v)]
    non_missing_count = len(raw_vals) - missing

    if non_missing_count > 0 and len(num_pairs) == non_missing_count:
        numeric_cols.append(col)
        vals = [p[1] for p in num_pairs]
        svals = sorted(vals)
        n = len(vals)
        total = sum(vals)
        mean = total / n
        variance = sum((x - mean) ** 2 for x in vals) / (n - 1) if n >= 2 else 0.0
        std = math.sqrt(variance)
        q1 = quantile(svals, 0.25)
        med = quantile(svals, 0.5)
        q3 = quantile(svals, 0.75)
        iqr = q3 - q1

        statistics[col] = {
            "type": "numeric",
            "count": n,
            "missing": missing,
            "mean": round_num(mean),
            "median": round_num(med),
            "std": round_num(std),
            "variance": round_num(variance),
            "min": round_num(svals[0]),
            "max": round_num(svals[-1]),
            "q1": round_num(q1),
            "q3": round_num(q3),
            "iqr": round_num(iqr),
            "sum": round_num(total),
        }

        hist = compute_histogram(vals, min(10, max(1, n)))
        distributions[col] = {"histogram": hist}
        charts.append({
            "id": f"hist_{col}",
            "type": "histogram",
            "title": f"Distribution of {col}",
            "data": [{"label": f"{b['binStart']}..{b['binEnd']}", "value": b["count"]} for b in hist],
        })

        tr = compute_trend(num_pairs)
        if tr is not None:
            trends[col] = tr

        lower = q1 - 1.5 * iqr
        upper = q3 + 1.5 * iqr
        for idx, val in num_pairs:
            z = (val - mean) / std if std > 0 else 0.0
            is_iqr_outlier = iqr > 0 and (val < lower or val > upper)
            is_z_outlier = abs(z) >= 2.5
            if is_iqr_outlier or is_z_outlier:
                anomalies.append({
                    "column": col,
                    "rowIndex": idx,
                    "value": round_num(val),
                    "zScore": round_num(z),
                    "method": "iqr_and_zscore" if (is_iqr_outlier and is_z_outlier) else ("iqr" if is_iqr_outlier else "zscore"),
                })
    else:
        cats = [str(v) for v in raw_vals if v is not None and v != ""]
        counts = Counter(cats).most_common(10)
        statistics[col] = {
            "type": "categorical",
            "count": len(cats),
            "missing": missing,
            "uniqueCount": len(set(cats)),
        }
        distributions[col] = {
            "topValues": [{"label": k, "count": c} for k, c in counts]
        }
        charts.append({
            "id": f"cat_{col}",
            "type": "bar",
            "title": f"Top Values for {col}",
            "data": [{"label": k, "value": c} for k, c in counts],
        })

correlations = {}
for i in range(len(numeric_cols)):
    c1 = numeric_cols[i]
    correlations[c1] = {}
    for j in range(len(numeric_cols)):
        c2 = numeric_cols[j]
        if i == j:
            correlations[c1][c2] = 1.0
            continue
        xs = []
        ys = []
        for row in rows:
            v1 = row.get(c1)
            v2 = row.get(c2)
            if is_valid_number(v1) and is_valid_number(v2):
                xs.append(float(v1))
                ys.append(float(v2))
        correlations[c1][c2] = pearson(xs, ys)

output = {
    "format": fmt,
    "rowCount": len(rows),
    "columns": columns,
    "numericColumns": numeric_cols,
    "statistics": statistics,
    "distributions": distributions,
    "trends": trends,
    "correlations": correlations,
    "anomalies": anomalies[:100],
    "anomalyCountTotal": len(anomalies),
    "charts": charts,
}
print(json.dumps(output))
`.trim();
