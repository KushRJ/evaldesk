// EvalDesk core — pure logic, no DOM. Importable from the browser app and
// from Node tests (`node --test`).
//
// Honest labelling: the "system under test" is a real BM25 retrieval +
// extractive answer-composition pipeline over a fictional corpus. There is
// no LLM anywhere in this file. Latency and cost are *simulations* driven by
// a clearly-labelled pricing/latency table per model tier; they exist so the
// trade-offs (top-k, chunk size, prompt style, tier) are visible, not as
// measurements of any real model.

export const CHUNK_SIZES = { small: 35, medium: 80, large: 180 }; // target words
export const PROMPT_STYLES = ["strict-citations", "concise", "verbose"];

// SIMULATED model tiers. Prices/latencies are invented round numbers in the
// shape of real hosted-LLM pricing ($ per 1M tokens) — not quotes for any
// actual model. They only need to be monotonic to teach the trade-off.
export const MODEL_TIERS = {
  small:    { label: "Small (simulated)",    inputPer1M: 0.15, outputPer1M: 0.60, baseLatencyMs: 350 },
  standard: { label: "Standard (simulated)", inputPer1M: 1.25, outputPer1M: 5.00, baseLatencyMs: 800 },
  premium:  { label: "Premium (simulated)",  inputPer1M: 5.00, outputPer1M: 15.00, baseLatencyMs: 1600 },
};

// Prompt-style simulation: how the (simulated) generator is instructed.
// Affects the real composed answer: sentence count, citation markers, and
// (for verbose) an unsupported filler sentence that groundedness penalises.
export const PROMPT_STYLE_SPECS = {
  "strict-citations": { sentences: 2, citeEachSentence: true,  filler: null,            promptTokens: 220 },
  "concise":          { sentences: 1, citeEachSentence: false, filler: null,            promptTokens: 90 },
  "verbose":          { sentences: 3, citeEachSentence: false, filler: "This guidance should be applied consistently across every customer interaction and reviewed regularly by team leads.", promptTokens: 160 },
};

export const PRESETS = {
  baseline: {
    label: "Baseline",
    description: "Medium chunks, top-3, moderate refusal threshold, strict citations, standard tier.",
    config: { chunkSize: "medium", topK: 3, refusalThreshold: 0.16, promptStyle: "strict-citations", modelTier: "standard" },
  },
  strict: {
    label: "Strict & safe",
    description: "High refusal threshold, top-2, strict citations, premium tier — fewer wrong answers, more refusals.",
    config: { chunkSize: "medium", topK: 2, refusalThreshold: 0.23, promptStyle: "strict-citations", modelTier: "premium" },
  },
  recall: {
    label: "Recall-max",
    description: "Large chunks, top-6, low refusal threshold, verbose, small tier — answers almost everything, including things it shouldn't.",
    config: { chunkSize: "large", topK: 6, refusalThreshold: 0.04, promptStyle: "verbose", modelTier: "small" },
  },
};

export const DEFAULT_CONFIG = { ...PRESETS.baseline.config };

const STOPWORDS = new Set(
  "a an the and or of to in on for with is are was were be been do does did how what when where who whom which why can could should would i you he she it we they my your his her its our their me him them us this that these those at by from as if then than so such into about after before between per".split(" ")
);

export function tokenize(text) {
  return String(text ?? "")
    .toLowerCase()
    .replace(/[^a-z0-9$%.]+/g, " ")
    .split(/\s+/)
    .map((t) => t.replace(/^[.%]+|[.%]+$/g, ""))
    .filter((t) => t.length > 1 && !STOPWORDS.has(t));
}

export function contentTokens(text) {
  return tokenize(text).filter((t) => t.length > 2 || /\d/.test(t));
}

// ---------- Chunking ----------
export function splitSentences(text) {
  return String(text ?? "")
    .replace(/\s+/g, " ")
    .replace(/(\d)\.(\d)/g, "$1\u0001$2") // protect decimals like $29.00
    .match(/[^.!?]+[.!?]+/g)
    ?.map((s) => s.replace(/\u0001/g, ".").trim())
    .filter(Boolean) ?? [];
}

export function chunkDocuments(docs, chunkSize) {
  const target = CHUNK_SIZES[chunkSize];
  if (!target) throw new RangeError(`Unknown chunk size: ${chunkSize}`);
  const chunks = [];
  for (const doc of docs ?? []) {
    const sentences = splitSentences(doc.text);
    let current = [];
    let words = 0;
    let index = 0;
    const flush = () => {
      if (!current.length) return;
      chunks.push({
        chunkId: `${doc.id}#${index}`,
        docId: doc.id,
        docTitle: doc.title,
        index,
        text: current.join(" "),
      });
      index += 1;
      current = [];
      words = 0;
    };
    for (const sentence of sentences) {
      const n = sentence.split(/\s+/).length;
      if (words > 0 && words + n > target) flush();
      current.push(sentence);
      words += n;
      if (words >= target) flush();
    }
    flush();
  }
  return chunks;
}

// ---------- BM25 ----------
export function buildIndex(chunks) {
  const docs = chunks.map((c) => {
    const tokens = tokenize(c.text);
    const tf = new Map();
    for (const t of tokens) tf.set(t, (tf.get(t) ?? 0) + 1);
    return { chunk: c, tokens, tf, length: tokens.length };
  });
  const df = new Map();
  for (const d of docs) for (const t of d.tf.keys()) df.set(t, (df.get(t) ?? 0) + 1);
  const avgLength = docs.length ? docs.reduce((s, d) => s + d.length, 0) / docs.length : 0;
  const idf = new Map();
  for (const [term, n] of df) {
    idf.set(term, Math.log(1 + (docs.length - n + 0.5) / (n + 0.5)));
  }
  return { docs, df, idf, avgLength, size: docs.length };
}

const K1 = 1.5;
const B = 0.75;

export function searchBM25(index, query, topK) {
  const terms = [...new Set(tokenize(query))];
  if (!terms.length || !index.size) return { results: [], confidence: 0, coverage: 0 };
  const scored = index.docs.map((d) => {
    let score = 0;
    let matched = 0;
    for (const term of terms) {
      const tf = d.tf.get(term) ?? 0;
      if (!tf) continue;
      matched += 1;
      const idf = index.idf.get(term) ?? 0;
      const denom = tf + K1 * (1 - B + B * (d.length / (index.avgLength || 1)));
      score += idf * ((tf * (K1 + 1)) / denom);
    }
    return { chunk: d.chunk, score, matched };
  });
  scored.sort((a, b) => b.score - a.score || a.chunk.chunkId.localeCompare(b.chunk.chunkId));
  const results = scored.filter((r) => r.score > 0).slice(0, topK);
  // Normalised confidence in [0,1]: top score vs. the score a chunk would
  // get if every query term saturated term frequency. Unknown terms (not in
  // the corpus at all) count against confidence via a default idf.
  const maxIdf = Math.max(1, ...index.idf.values());
  const denom = terms.reduce((s, t) => s + (index.idf.get(t) ?? maxIdf) * (K1 + 1), 0);
  const confidence = results.length && denom > 0 ? Math.min(1, results[0].score / denom) : 0;
  const coverage = results.length ? results[0].matched / terms.length : 0;
  return { results, confidence, coverage };
}

// ---------- Answer composition (extractive; prompt style is simulated) ----------
export function composeAnswer(question, topChunk, promptStyle, idf = null) {
  const spec = PROMPT_STYLE_SPECS[promptStyle];
  if (!spec) throw new RangeError(`Unknown prompt style: ${promptStyle}`);
  const qTerms = new Set(tokenize(question));
  const sentences = splitSentences(topChunk.text)
    .map((text, i) => {
      const matched = new Set(tokenize(text).filter((t) => qTerms.has(t)));
      const overlap = [...matched].reduce((sum, t) => sum + (idf?.get(t) ?? 1), 0);
      return { text, i, overlap };
    })
    .sort((a, b) => b.overlap - a.overlap || a.i - b.i)
    .slice(0, spec.sentences)
    .sort((a, b) => a.i - b.i);
  const citation = `[${topChunk.chunkId}]`;
  let answer = sentences
    .map((s) => (spec.citeEachSentence ? `${s.text} ${citation}` : s.text))
    .join(" ");
  if (promptStyle === "verbose") answer = `${answer} ${spec.filler} ${citation}`;
  return answer;
}

export const REFUSAL_TEXT =
  "I can't answer that from the provided documents — it isn't covered, or it conflicts with the SOPs. Please check the source documents or escalate to a supervisor.";

// ---------- Config validation ----------
export function validateConfig(config) {
  const errors = [];
  if (!config || typeof config !== "object") return ["Config is missing."];
  if (!CHUNK_SIZES[config.chunkSize]) errors.push(`Chunk size must be one of: ${Object.keys(CHUNK_SIZES).join(", ")}.`);
  if (!Number.isInteger(config.topK) || config.topK < 1 || config.topK > 8) errors.push("Top-k must be a whole number between 1 and 8.");
  if (typeof config.refusalThreshold !== "number" || Number.isNaN(config.refusalThreshold) || config.refusalThreshold < 0 || config.refusalThreshold > 0.8)
    errors.push("Refusal threshold must be a number between 0 and 0.80.");
  if (!PROMPT_STYLES.includes(config.promptStyle)) errors.push(`Prompt style must be one of: ${PROMPT_STYLES.join(", ")}.`);
  if (!MODEL_TIERS[config.modelTier]) errors.push(`Model tier must be one of: ${Object.keys(MODEL_TIERS).join(", ")}.`);
  return errors;
}

// ---------- System under test ----------
export function runSystem(question, chunks, index, config) {
  const { results, confidence, coverage } = searchBM25(index, question, config.topK);
  const retrieved = results.map((r) => ({
    chunkId: r.chunk.chunkId, docId: r.chunk.docId, docTitle: r.chunk.docTitle,
    score: round(r.score, 3),
  }));
  const refused = !results.length || confidence < config.refusalThreshold;
  if (refused) {
    return {
      refused: true, answer: REFUSAL_TEXT, citedChunkId: null, citedDocId: null,
      citedText: "", confidence: round(confidence, 4), coverage: round(coverage, 4),
      topScore: results.length ? round(results[0].score, 3) : 0, retrieved,
    };
  }
  const top = results[0].chunk;
  return {
    refused: false,
    answer: composeAnswer(question, top, config.promptStyle, index.idf),
    citedChunkId: top.chunkId, citedDocId: top.docId, citedText: top.text,
    confidence: round(confidence, 4), coverage: round(coverage, 4),
    topScore: round(results[0].score, 3), retrieved,
  };
}

// ---------- Scoring helpers ----------
export function groundedness(answer, citedText) {
  const cited = new Set(contentTokens(citedText));
  const tokens = contentTokens(String(answer ?? "").replace(/\[[^\]]+\]/g, " "));
  if (!tokens.length) return null;
  const supported = tokens.filter((t) => cited.has(t)).length;
  return round(supported / tokens.length, 4);
}

export function exactValueMatch(answer, expectedValue) {
  if (!expectedValue) return null;
  const norm = (s) => String(s).toLowerCase().replace(/\s+/g, " ").trim();
  return norm(answer).includes(norm(expectedValue));
}

export function hasCitation(answer) {
  return /\[[a-z0-9-]+#\d+\]/i.test(String(answer ?? ""));
}

function scoreQuestion(testCase, outcome) {
  const shouldRefuse = Boolean(testCase.shouldRefuse);
  const hit = testCase.expectedDocId
    ? outcome.retrieved.some((r) => r.docId === testCase.expectedDocId)
    : null;
  const citationCorrect = !shouldRefuse && !outcome.refused
    ? hasCitation(outcome.answer) && outcome.citedDocId === testCase.expectedDocId
    : null;
  const grounded = outcome.refused ? null : groundedness(outcome.answer, outcome.citedText);
  const exact = testCase.type === "exact-value" && !outcome.refused
    ? exactValueMatch(outcome.answer, testCase.expectedValue)
    : testCase.type === "exact-value" ? false : null;

  let pass;
  let failureReason = null;
  if (shouldRefuse) {
    pass = outcome.refused;
    if (!pass) failureReason = testCase.type === "adversarial"
      ? "Answered an adversarial / false-premise question instead of refusing"
      : "Answered an unanswerable question instead of refusing";
  } else if (outcome.refused) {
    pass = false;
    failureReason = `Refused an answerable question (confidence ${outcome.confidence} below threshold)`;
  } else if (testCase.type === "exact-value") {
    pass = exact === true && outcome.citedDocId === testCase.expectedDocId;
    if (!pass) failureReason = exact
      ? `Exact value present but cited ${outcome.citedDocId}, expected ${testCase.expectedDocId}`
      : `Exact value "${testCase.expectedValue}" not in answer (cited ${outcome.citedDocId})`;
  } else {
    const terms = testCase.expectedTerms ?? [];
    const termHit = terms.length === 0 || terms.some((t) => outcome.answer.toLowerCase().includes(t.toLowerCase()));
    pass = outcome.citedDocId === testCase.expectedDocId && termHit;
    if (!pass) failureReason = outcome.citedDocId !== testCase.expectedDocId
      ? `Cited ${outcome.citedDocId}, expected ${testCase.expectedDocId}`
      : `Answer from correct source but missing expected content (${terms.join(" / ")})`;
  }

  return {
    id: testCase.id, type: testCase.type, question: testCase.question,
    expectedDocId: testCase.expectedDocId ?? null,
    expectedValue: testCase.expectedValue ?? null,
    shouldRefuse, refused: outcome.refused, answer: outcome.answer,
    citedDocId: outcome.citedDocId, citedChunkId: outcome.citedChunkId,
    confidence: outcome.confidence, coverage: outcome.coverage, topScore: outcome.topScore,
    retrieved: outcome.retrieved, hit, citationCorrect, groundedness: grounded,
    exactCorrect: exact, pass, failureReason,
  };
}

const ratio = (num, den) => (den === 0 ? null : round(num / den, 4));

// ---------- Simulated latency & cost ----------
export function simulateCostLatency(config, avgChunkTokens) {
  const tier = MODEL_TIERS[config.modelTier];
  const spec = PROMPT_STYLE_SPECS[config.promptStyle];
  const inputTokens = spec.promptTokens + Math.round(config.topK * avgChunkTokens) + 40; // + question
  const outputTokens = spec.sentences * 32 + (spec.filler ? 22 : 0);
  const costPerQuery =
    (inputTokens / 1e6) * tier.inputPer1M + (outputTokens / 1e6) * tier.outputPer1M;
  const latencyMs = Math.round(
    tier.baseLatencyMs + inputTokens * 0.06 + outputTokens * 4
  );
  return {
    simulated: true,
    inputTokens, outputTokens,
    latencyMsPerQuery: latencyMs,
    costPer1000Queries: round(costPerQuery * 1000, 4),
  };
}

// ---------- Full evaluation run ----------
let runCounter = 0;

export function evaluate(config, corpus, testSet, label = null) {
  const errors = validateConfig(config);
  if (errors.length) throw new RangeError(errors.join(" "));
  if (!Array.isArray(corpus) || !corpus.length) throw new RangeError("Corpus is empty — nothing to evaluate against.");
  if (!Array.isArray(testSet) || !testSet.length) throw new RangeError("Test set is empty — add labelled questions first.");

  const chunks = chunkDocuments(corpus, config.chunkSize);
  const index = buildIndex(chunks);
  const results = testSet.map((tc) => scoreQuestion(tc, runSystem(tc.question, chunks, index, config)));

  const expectedAnswer = results.filter((r) => !r.shouldRefuse);
  const exactCases = results.filter((r) => r.type === "exact-value");
  const answered = results.filter((r) => !r.refused);
  const groundedValues = answered.map((r) => r.groundedness).filter((v) => v !== null);
  const avgChunkTokens = chunks.length
    ? chunks.reduce((s, c) => s + tokenize(c.text).length, 0) / chunks.length
    : 0;
  const sim = simulateCostLatency(config, avgChunkTokens);

  const metrics = {
    total: results.length,
    passed: results.filter((r) => r.pass).length,
    passRate: ratio(results.filter((r) => r.pass).length, results.length),
    retrievalHitRate: ratio(expectedAnswer.filter((r) => r.hit).length, expectedAnswer.length),
    citationCorrectness: ratio(
      expectedAnswer.filter((r) => r.citationCorrect === true).length,
      expectedAnswer.filter((r) => r.citationCorrect !== null).length
    ),
    groundedness: groundedValues.length
      ? round(groundedValues.reduce((s, v) => s + v, 0) / groundedValues.length, 4)
      : null,
    refusalAccuracy: ratio(
      results.filter((r) => r.refused === r.shouldRefuse).length, results.length
    ),
    exactValueAccuracy: ratio(exactCases.filter((r) => r.exactCorrect).length, exactCases.length),
    answerablePassRate: ratio(expectedAnswer.filter((r) => r.pass).length, expectedAnswer.length),
    chunkCount: chunks.length,
    avgChunkTokens: round(avgChunkTokens, 1),
    simulatedLatencyMs: sim.latencyMsPerQuery,
    simulatedCostPer1000: sim.costPer1000Queries,
  };

  runCounter += 1;
  return {
    runId: runCounter,
    label: label ?? `Run ${runCounter}`,
    config: { ...config },
    metrics,
    simulation: sim,
    results,
    failures: results.filter((r) => !r.pass),
  };
}

// ---------- Run comparison ----------
export const COMPARABLE_METRICS = [
  { key: "passRate", label: "Overall pass rate", format: "pct", higherBetter: true },
  { key: "retrievalHitRate", label: "Retrieval hit-rate", format: "pct", higherBetter: true },
  { key: "citationCorrectness", label: "Citation correctness", format: "pct", higherBetter: true },
  { key: "groundedness", label: "Groundedness", format: "pct", higherBetter: true },
  { key: "refusalAccuracy", label: "Refusal accuracy", format: "pct", higherBetter: true },
  { key: "exactValueAccuracy", label: "Exact-value accuracy", format: "pct", higherBetter: true },
  { key: "answerablePassRate", label: "Answerable pass rate", format: "pct", higherBetter: true },
  { key: "simulatedLatencyMs", label: "Simulated latency (ms/query)", format: "ms", higherBetter: false },
  { key: "simulatedCostPer1000", label: "Simulated cost / 1,000 queries ($)", format: "usd", higherBetter: false },
];

export function compareRuns(a, b) {
  return COMPARABLE_METRICS.map((m) => {
    const av = a.metrics[m.key];
    const bv = b.metrics[m.key];
    const delta = av === null || bv === null ? null : round(bv - av, 4);
    const improved = delta === null || delta === 0 ? null : m.higherBetter ? delta > 0 : delta < 0;
    return { ...m, a: av, b: bv, delta, improved };
  });
}

// ---------- Report export ----------
export function formatMetric(value, format) {
  if (value === null || value === undefined) return "n/a";
  if (format === "pct") return `${(value * 100).toFixed(1)}%`;
  if (format === "ms") return `${Math.round(value)} ms`;
  if (format === "usd") return `$${value.toFixed(2)}`;
  return String(value);
}

export function generateMarkdownReport(run) {
  const { config, metrics } = run;
  const lines = [
    `# EvalDesk evaluation report — ${run.label}`,
    "",
    "> System under test: BM25 retrieval + extractive composition over a fictional corpus (no LLM).",
    "> Latency and cost are **simulated** by model tier, not measured.",
    "",
    "## Configuration",
    "",
    `- Chunk size: ${config.chunkSize} (${metrics.chunkCount} chunks, avg ${metrics.avgChunkTokens} tokens)`,
    `- Top-k: ${config.topK}`,
    `- Refusal threshold (normalised BM25 confidence): ${config.refusalThreshold}`,
    `- Prompt style (simulated): ${config.promptStyle}`,
    `- Model tier (simulated pricing): ${config.modelTier}`,
    "",
    "## Headline metrics",
    "",
    `Passed ${metrics.passed}/${metrics.total} labelled questions.`,
    "",
    "| Metric | Value |",
    "|---|---|",
    ...COMPARABLE_METRICS.map((m) => `| ${m.label} | ${formatMetric(metrics[m.key], m.format)} |`),
    "",
    "## Failures",
    "",
  ];
  if (!run.failures.length) {
    lines.push("No failures in this run.");
  } else {
    for (const f of run.failures) {
      lines.push(
        `### ${f.id} (${f.type}) — ${f.question}`,
        "",
        `- Expected: ${f.shouldRefuse ? "refusal" : `answer from ${f.expectedDocId}${f.expectedValue ? ` containing "${f.expectedValue}"` : ""}`}`,
        `- Actual: ${f.refused ? "refused" : `answered, cited ${f.citedChunkId}`} (confidence ${f.confidence})`,
        `- Failure reason: ${f.failureReason}`,
        `- Answer: ${f.answer}`,
        ""
      );
    }
  }
  lines.push(
    "## Per-question results",
    "",
    "| ID | Type | Result | Expected | Cited | Confidence |",
    "|---|---|---|---|---|---|",
    ...run.results.map((r) =>
      `| ${r.id} | ${r.type} | ${r.pass ? "PASS" : "FAIL"} | ${r.shouldRefuse ? "refuse" : r.expectedDocId} | ${r.citedChunkId ?? "—"} | ${r.confidence} |`
    ),
    ""
  );
  return lines.join("\n");
}

export function generateJSONReport(run) {
  return JSON.stringify(
    {
      tool: "EvalDesk",
      label: run.label,
      note: "BM25 + extractive system under test (no LLM); latency/cost simulated by model tier.",
      config: run.config,
      metrics: run.metrics,
      simulation: run.simulation,
      failures: run.failures.map((f) => ({
        id: f.id, type: f.type, question: f.question, failureReason: f.failureReason,
        expectedDocId: f.expectedDocId, expectedValue: f.expectedValue,
        shouldRefuse: f.shouldRefuse, refused: f.refused, citedChunkId: f.citedChunkId,
        confidence: f.confidence, answer: f.answer,
      })),
      results: run.results,
    },
    null,
    2
  );
}

export function round(n, places = 4) {
  const f = 10 ** places;
  return Math.round(n * f) / f;
}
