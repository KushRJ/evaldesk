// EvalDesk DOM layer. All evaluation logic lives in eval-core.js (pure,
// unit-tested); this file only reads controls, renders results and wires
// export downloads. No network calls anywhere.
import {
  PRESETS, DEFAULT_CONFIG, validateConfig, evaluate, compareRuns,
  formatMetric, generateMarkdownReport, generateJSONReport,
} from "./eval-core.js";
import { CORPUS, TEST_SET } from "./sample-data.js";

const $ = (id) => document.getElementById(id);
const els = {
  corpusSummary: $("corpus-summary"),
  presetDescription: $("preset-description"),
  form: $("config-form"),
  chunkSize: $("chunk-size"),
  topK: $("top-k"),
  topKOut: $("top-k-out"),
  threshold: $("threshold"),
  thresholdOut: $("threshold-out"),
  promptStyle: $("prompt-style"),
  modelTier: $("model-tier"),
  configError: $("config-error"),
  runStatus: $("run-status"),
  metricGrid: $("metric-grid"),
  historyTable: $("history-table"),
  historyBody: $("history-body"),
  historyEmpty: $("history-empty"),
  comparison: $("comparison"),
  filterResult: $("filter-result"),
  filterType: $("filter-type"),
  drilldownSummary: $("drilldown-summary"),
  drilldownTable: $("drilldown-table"),
  drilldownBody: $("drilldown-body"),
  drilldownEmpty: $("drilldown-empty"),
};

const runs = []; // in-session only; never persisted or sent anywhere
let pinnedA = null;
let pinnedB = null;
let latestRun = null;

const typeCounts = TEST_SET.reduce((acc, t) => ((acc[t.type] = (acc[t.type] ?? 0) + 1), acc), {});
els.corpusSummary.textContent =
  `${CORPUS.length} fictional documents · ${TEST_SET.length} labelled questions ` +
  `(${Object.entries(typeCounts).map(([t, n]) => `${n} ${t}`).join(", ")}). ` +
  `Everything runs in this tab — nothing is uploaded.`;

function readConfig() {
  return {
    chunkSize: els.chunkSize.value,
    topK: Number(els.topK.value),
    refusalThreshold: Number(els.threshold.value),
    promptStyle: els.promptStyle.value,
    modelTier: els.modelTier.value,
  };
}

function applyConfig(config) {
  els.chunkSize.value = config.chunkSize;
  els.topK.value = config.topK;
  els.topKOut.textContent = config.topK;
  els.threshold.value = config.refusalThreshold;
  els.thresholdOut.textContent = Number(config.refusalThreshold).toFixed(2);
  els.promptStyle.value = config.promptStyle;
  els.modelTier.value = config.modelTier;
}

function showError(message) {
  els.configError.textContent = message;
  els.configError.hidden = !message;
}

function configSummary(c) {
  return `${c.chunkSize} chunks · k=${c.topK} · thr=${Number(c.refusalThreshold).toFixed(2)} · ${c.promptStyle} · ${c.modelTier} tier`;
}

function runEvaluation(config, label) {
  const errors = validateConfig(config);
  if (errors.length) {
    showError(errors.join(" "));
    return null;
  }
  showError("");
  let run;
  try {
    run = evaluate(config, CORPUS, TEST_SET, label);
  } catch (err) {
    showError(`Evaluation failed: ${err.message}`);
    return null;
  }
  runs.push(run);
  latestRun = run;
  renderMetrics(run);
  renderHistory();
  renderComparison();
  renderDrilldown();
  return run;
}

// ---------- Rendering ----------
const METRIC_CARDS = [
  { key: "passRate", label: "Overall pass rate", format: "pct", bar: true },
  { key: "retrievalHitRate", label: "Retrieval hit-rate (expected source in top-k)", format: "pct", bar: true },
  { key: "citationCorrectness", label: "Citation correctness", format: "pct", bar: true },
  { key: "groundedness", label: "Groundedness (answer tokens supported by cited chunk)", format: "pct", bar: true },
  { key: "refusalAccuracy", label: "Refusal accuracy", format: "pct", bar: true },
  { key: "exactValueAccuracy", label: "Exact-value accuracy", format: "pct", bar: true },
  { key: "simulatedLatencyMs", label: "Simulated latency / query", format: "ms", simulated: true },
  { key: "simulatedCostPer1000", label: "Simulated cost / 1,000 queries", format: "usd", simulated: true },
];

function renderMetrics(run) {
  els.runStatus.textContent =
    `${run.label}: passed ${run.metrics.passed}/${run.metrics.total} · ${configSummary(run.config)} · ${run.metrics.chunkCount} chunks`;
  els.metricGrid.replaceChildren(
    ...METRIC_CARDS.map((card) => {
      const div = document.createElement("div");
      div.className = `metric-card${card.simulated ? " simulated" : ""}`;
      const value = run.metrics[card.key];
      const valueEl = document.createElement("div");
      valueEl.className = "metric-value";
      valueEl.textContent = formatMetric(value, card.format);
      const labelEl = document.createElement("div");
      labelEl.className = "metric-label";
      labelEl.textContent = card.label;
      div.append(valueEl, labelEl);
      if (card.bar && typeof value === "number") {
        const bar = document.createElement("div");
        bar.className = "metric-bar";
        bar.setAttribute("role", "img");
        bar.setAttribute("aria-label", `${card.label}: ${formatMetric(value, "pct")}`);
        const fill = document.createElement("div");
        fill.className = "metric-fill";
        fill.style.width = `${Math.round(value * 100)}%`;
        bar.append(fill);
        div.append(bar);
      }
      return div;
    })
  );
}

function renderHistory() {
  els.historyEmpty.hidden = runs.length > 0;
  els.historyTable.hidden = runs.length === 0;
  els.historyBody.replaceChildren(
    ...runs.map((run) => {
      const tr = document.createElement("tr");
      const cells = [
        run.label,
        configSummary(run.config),
        `${run.metrics.passed}/${run.metrics.total} (${formatMetric(run.metrics.passRate, "pct")})`,
        formatMetric(run.metrics.refusalAccuracy, "pct"),
        formatMetric(run.metrics.simulatedCostPer1000, "usd"),
      ];
      for (const text of cells) {
        const td = document.createElement("td");
        td.textContent = text;
        tr.append(td);
      }
      const pinTd = document.createElement("td");
      const pinRow = document.createElement("div");
      pinRow.className = "pin-row";
      for (const slot of ["A", "B"]) {
        const btn = document.createElement("button");
        btn.type = "button";
        btn.className = "btn btn-pin";
        btn.textContent = `Pin ${slot}`;
        const pinned = slot === "A" ? pinnedA : pinnedB;
        btn.setAttribute("aria-pressed", String(pinned === run));
        btn.setAttribute("aria-label", `Pin ${run.label} as run ${slot} for comparison`);
        btn.addEventListener("click", () => {
          if (slot === "A") pinnedA = pinnedA === run ? null : run;
          else pinnedB = pinnedB === run ? null : run;
          renderHistory();
          renderComparison();
        });
        pinRow.append(btn);
      }
      pinTd.append(pinRow);
      tr.append(pinTd);
      return tr;
    })
  );
}

function renderComparison() {
  if (!pinnedA || !pinnedB) {
    els.comparison.innerHTML = "";
    const p = document.createElement("p");
    p.className = "empty-state";
    p.textContent = !pinnedA && !pinnedB
      ? "Pin two runs above to see the delta table."
      : `Pinned ${pinnedA ? "A: " + pinnedA.label : "B: " + pinnedB.label} — pin one more run to compare.`;
    els.comparison.append(p);
    return;
  }
  const rows = compareRuns(pinnedA, pinnedB);
  const scroll = document.createElement("div");
  scroll.className = "table-scroll";
  const table = document.createElement("table");
  table.className = "data-table";
  const caption = document.createElement("caption");
  caption.className = "visually-hidden";
  caption.textContent = `Comparison of ${pinnedA.label} versus ${pinnedB.label}`;
  table.append(caption);
  const thead = document.createElement("thead");
  const headRow = document.createElement("tr");
  for (const text of ["Metric", `A: ${pinnedA.label}`, `B: ${pinnedB.label}`, "Delta (B − A)"]) {
    const th = document.createElement("th");
    th.scope = "col";
    th.textContent = text;
    headRow.append(th);
  }
  thead.append(headRow);
  table.append(thead);
  const tbody = document.createElement("tbody");
  for (const row of rows) {
    const tr = document.createElement("tr");
    const deltaText = row.delta === null
      ? "n/a"
      : row.delta === 0
        ? "— no change"
        : `${row.delta > 0 ? "▲" : "▼"} ${row.format === "pct"
            ? `${Math.abs(row.delta * 100).toFixed(1)} pts`
            : formatMetric(Math.abs(row.delta), row.format)}`;
    const values = [
      row.label,
      formatMetric(row.a, row.format),
      formatMetric(row.b, row.format),
      deltaText,
    ];
    values.forEach((text, i) => {
      const td = document.createElement("td");
      td.textContent = text;
      if (i === 3) {
        td.className = row.improved === null ? "delta-flat" : row.improved ? "delta-good" : "delta-bad";
      }
      tr.append(td);
    });
    tbody.append(tr);
  }
  table.append(tbody);
  scroll.append(table);
  els.comparison.replaceChildren(scroll);
}

function renderDrilldown() {
  if (!latestRun) {
    els.drilldownSummary.textContent = "No run yet.";
    els.drilldownTable.hidden = true;
    els.drilldownEmpty.hidden = false;
    return;
  }
  const resultFilter = els.filterResult.value;
  const typeFilter = els.filterType.value;
  const visible = latestRun.results.filter(
    (r) =>
      (resultFilter === "all" || (resultFilter === "pass") === r.pass) &&
      (typeFilter === "all" || r.type === typeFilter)
  );
  els.drilldownSummary.textContent =
    `Showing ${visible.length} of ${latestRun.results.length} questions from ${latestRun.label} ` +
    `(${latestRun.failures.length} failures).`;
  els.drilldownTable.hidden = visible.length === 0;
  els.drilldownEmpty.hidden = visible.length > 0;
  els.drilldownBody.replaceChildren(
    ...visible.map((r) => {
      const tr = document.createElement("tr");

      const resultTd = document.createElement("td");
      resultTd.className = r.pass ? "result-pass" : "result-fail";
      resultTd.textContent = r.pass ? "PASS" : "FAIL";

      const qTd = document.createElement("td");
      const qText = document.createElement("div");
      qText.textContent = r.question;
      const pill = document.createElement("span");
      pill.className = "type-pill";
      pill.textContent = `${r.id} · ${r.type}`;
      qTd.append(qText, pill);

      const expectedTd = document.createElement("td");
      expectedTd.textContent = r.shouldRefuse
        ? "Refuse"
        : `Answer from ${r.expectedDocId}${r.expectedValue ? ` containing "${r.expectedValue}"` : ""}`;

      const actualTd = document.createElement("td");
      const actualHead = document.createElement("div");
      actualHead.textContent = r.refused ? "Refused" : `Answered · cited ${r.citedChunkId}`;
      const answerEl = document.createElement("div");
      answerEl.className = "answer-cell";
      answerEl.textContent = r.answer;
      actualTd.append(actualHead, answerEl);

      const confTd = document.createElement("td");
      confTd.textContent = r.confidence.toFixed(3);

      const reasonTd = document.createElement("td");
      reasonTd.textContent = r.failureReason ?? "—";

      tr.append(resultTd, qTd, expectedTd, actualTd, confTd, reasonTd);
      return tr;
    })
  );
}

// ---------- Export ----------
function download(filename, content, mime) {
  const blob = new Blob([content], { type: mime });
  const url = URL.createObjectURL(blob);
  const a = document.createElement("a");
  a.href = url;
  a.download = filename;
  document.body.append(a);
  a.click();
  a.remove();
  URL.revokeObjectURL(url);
}

$("export-md").addEventListener("click", () => {
  if (!latestRun) return showError("Run an evaluation first — there is no report to export yet.");
  showError("");
  download("evaldesk-report.md", generateMarkdownReport(latestRun), "text/markdown");
});
$("export-json").addEventListener("click", () => {
  if (!latestRun) return showError("Run an evaluation first — there is no report to export yet.");
  showError("");
  download("evaldesk-report.json", generateJSONReport(latestRun), "application/json");
});

// ---------- Wiring ----------
els.topK.addEventListener("input", () => { els.topKOut.textContent = els.topK.value; });
els.threshold.addEventListener("input", () => {
  els.thresholdOut.textContent = Number(els.threshold.value).toFixed(2);
});
els.form.addEventListener("submit", (event) => {
  event.preventDefault();
  runEvaluation(readConfig(), `Custom run ${runs.length + 1}`);
});
for (const btn of document.querySelectorAll("[data-preset]")) {
  btn.addEventListener("click", () => {
    const preset = PRESETS[btn.dataset.preset];
    if (!preset) return;
    applyConfig(preset.config);
    els.presetDescription.textContent = `${preset.label}: ${preset.description}`;
    runEvaluation({ ...preset.config }, preset.label);
  });
}
els.filterResult.addEventListener("change", renderDrilldown);
els.filterType.addEventListener("change", renderDrilldown);

// Sensible default: run Baseline on load so metrics are visible immediately.
applyConfig(DEFAULT_CONFIG);
runEvaluation({ ...DEFAULT_CONFIG }, PRESETS.baseline.label);
