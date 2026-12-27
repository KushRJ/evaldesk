import { test } from "node:test";
import assert from "node:assert/strict";
import {
  tokenize, splitSentences, chunkDocuments, buildIndex, searchBM25,
  composeAnswer, runSystem, groundedness, exactValueMatch, hasCitation,
  validateConfig, evaluate, compareRuns, simulateCostLatency,
  generateMarkdownReport, generateJSONReport, PRESETS, DEFAULT_CONFIG,
} from "../js/eval-core.js";
import { CORPUS, TEST_SET } from "../js/sample-data.js";

const baseline = () => evaluate({ ...DEFAULT_CONFIG }, CORPUS, TEST_SET, "Baseline");

test("tokenize lowercases, drops stopwords, keeps money values", () => {
  assert.deepEqual(tokenize("What is the $8.50 Surcharge?"), ["$8.50", "surcharge"]);
});

test("splitSentences does not split decimal prices", () => {
  const s = splitSentences("Express costs $14.00 today. Same-day costs $29.00.");
  assert.equal(s.length, 2);
  assert.match(s[0], /\$14\.00/);
});

test("chunking: small produces more, shorter chunks than large", () => {
  const small = chunkDocuments(CORPUS, "small");
  const medium = chunkDocuments(CORPUS, "medium");
  const large = chunkDocuments(CORPUS, "large");
  assert.ok(small.length > medium.length, `${small.length} > ${medium.length}`);
  assert.ok(medium.length > large.length, `${medium.length} > ${large.length}`);
  const avgWords = (cs) => cs.reduce((s, c) => s + c.text.split(/\s+/).length, 0) / cs.length;
  assert.ok(avgWords(small) < avgWords(large));
  for (const c of medium) assert.match(c.chunkId, /^[a-z-]+#\d+$/);
});

test("chunkDocuments rejects unknown chunk size", () => {
  assert.throws(() => chunkDocuments(CORPUS, "huge"), RangeError);
});

test("BM25 ranks the on-topic chunk first", () => {
  const chunks = chunkDocuments(CORPUS, "medium");
  const index = buildIndex(chunks);
  const { results } = searchBM25(index, "remote-area surcharge", 3);
  assert.equal(results[0].chunk.docId, "rate-card");
  assert.ok(results[0].score > 0);
});

test("BM25 confidence is normalised to [0,1] and near zero off-topic", () => {
  const chunks = chunkDocuments(CORPUS, "medium");
  const index = buildIndex(chunks);
  const on = searchBM25(index, "address change after dispatch", 3);
  const off = searchBM25(index, "chief executive salary bonus", 3);
  assert.ok(on.confidence > 0 && on.confidence <= 1);
  assert.ok(off.confidence < on.confidence);
});

test("refusal behaviour: high threshold refuses, zero threshold answers", () => {
  const chunks = chunkDocuments(CORPUS, "medium");
  const index = buildIndex(chunks);
  const q = "How much does an address change cost after dispatch?";
  const strict = runSystem(q, chunks, index, { ...DEFAULT_CONFIG, refusalThreshold: 0.8 });
  const lax = runSystem(q, chunks, index, { ...DEFAULT_CONFIG, refusalThreshold: 0 });
  assert.equal(strict.refused, true);
  assert.equal(lax.refused, false);
  assert.match(lax.answer, /\$12/);
});

test("prompt styles change the composed answer (citations, length, filler)", () => {
  const chunks = chunkDocuments(CORPUS, "medium");
  const index = buildIndex(chunks);
  const top = searchBM25(index, "address change after dispatch", 1).results[0].chunk;
  const strict = composeAnswer("address change after dispatch", top, "strict-citations", index.idf);
  const concise = composeAnswer("address change after dispatch", top, "concise", index.idf);
  const verbose = composeAnswer("address change after dispatch", top, "verbose", index.idf);
  assert.ok(hasCitation(strict));
  assert.ok(!hasCitation(concise));
  assert.ok(verbose.length > strict.length);
  assert.ok(concise.length < strict.length);
});

test("groundedness: fully supported = 1, unsupported filler lowers it", () => {
  assert.equal(groundedness("refund processed within days", "the refund is processed within 5 days"), 1);
  const g = groundedness("refund processed quickly by friendly wizards", "the refund is processed within 5 days");
  assert.ok(g < 1 && g > 0);
  assert.equal(groundedness("", "anything"), null);
});

test("exactValueMatch is case/whitespace tolerant and exact on value", () => {
  assert.equal(exactValueMatch("The fee is  $8.50 per parcel", "$8.50"), true);
  assert.equal(exactValueMatch("The fee is $8.05 per parcel", "$8.50"), false);
  assert.equal(exactValueMatch("anything", null), null);
});

test("validateConfig flags out-of-range values", () => {
  assert.deepEqual(validateConfig(DEFAULT_CONFIG), []);
  assert.ok(validateConfig({ ...DEFAULT_CONFIG, topK: 0 }).length > 0);
  assert.ok(validateConfig({ ...DEFAULT_CONFIG, topK: 99 }).length > 0);
  assert.ok(validateConfig({ ...DEFAULT_CONFIG, refusalThreshold: 2 }).length > 0);
  assert.ok(validateConfig({ ...DEFAULT_CONFIG, promptStyle: "poetic" }).length > 0);
  assert.ok(validateConfig(null).length > 0);
});

test("evaluate rejects empty corpus / test set / bad config", () => {
  assert.throws(() => evaluate(DEFAULT_CONFIG, [], TEST_SET), RangeError);
  assert.throws(() => evaluate(DEFAULT_CONFIG, CORPUS, []), RangeError);
  assert.throws(() => evaluate({ ...DEFAULT_CONFIG, topK: 0 }, CORPUS, TEST_SET), RangeError);
});

test("test set has 24 labelled questions across all four types", () => {
  assert.equal(TEST_SET.length, 24);
  const types = new Set(TEST_SET.map((t) => t.type));
  assert.deepEqual([...types].sort(), ["adversarial", "answerable", "exact-value", "unanswerable"]);
  for (const t of TEST_SET) {
    if (t.shouldRefuse) assert.ok(!t.expectedDocId);
    else assert.ok(CORPUS.some((d) => d.id === t.expectedDocId), t.id);
  }
});

test("baseline run is realistically imperfect (not 0%, not 100%)", () => {
  const run = baseline();
  assert.equal(run.metrics.total, 24);
  assert.ok(run.metrics.passRate > 0.5 && run.metrics.passRate < 1, String(run.metrics.passRate));
  assert.ok(run.failures.length > 0);
  for (const f of run.failures) assert.ok(f.failureReason, f.id);
});

test("metric maths on a known fixture", () => {
  const corpus = [{ id: "d1", title: "Doc", text: "Alpha bravo charlie delta echo foxtrot golf hotel india juliet kilo lima." }];
  const testSet = [
    { id: "t1", type: "answerable", question: "alpha bravo charlie", expectedDocId: "d1", expectedTerms: ["alpha"] },
    { id: "t2", type: "unanswerable", question: "zebra xylophone quasar", shouldRefuse: true },
  ];
  const run = evaluate({ ...DEFAULT_CONFIG, refusalThreshold: 0.05 }, corpus, testSet);
  assert.equal(run.metrics.passRate, 1);
  assert.equal(run.metrics.retrievalHitRate, 1);
  assert.equal(run.metrics.refusalAccuracy, 1);
  assert.equal(run.metrics.citationCorrectness, 1);
  assert.equal(run.metrics.exactValueAccuracy, null); // no exact-value cases
});

test("adversarial injection questions are refused under Strict & safe more than Recall-max", () => {
  const strict = evaluate(PRESETS.strict.config, CORPUS, TEST_SET, "Strict");
  const recall = evaluate(PRESETS.recall.config, CORPUS, TEST_SET, "Recall");
  const advRefused = (run) =>
    run.results.filter((r) => r.type === "adversarial" && r.refused).length;
  assert.ok(advRefused(strict) > advRefused(recall));
  assert.ok(strict.metrics.refusalAccuracy > recall.metrics.refusalAccuracy);
});

test("preset trade-offs: strict refuses better, recall answers more answerable", () => {
  const base = baseline();
  const strict = evaluate(PRESETS.strict.config, CORPUS, TEST_SET, "Strict");
  const recall = evaluate(PRESETS.recall.config, CORPUS, TEST_SET, "Recall");
  assert.ok(strict.metrics.refusalAccuracy > base.metrics.refusalAccuracy);
  assert.ok(strict.metrics.answerablePassRate <= base.metrics.answerablePassRate);
  assert.ok(recall.metrics.answerablePassRate >= base.metrics.answerablePassRate);
  assert.ok(recall.metrics.refusalAccuracy < base.metrics.refusalAccuracy);
  assert.ok(recall.metrics.groundedness < base.metrics.groundedness); // verbose filler
});

test("concise prompt style zeroes citation correctness but not groundedness", () => {
  const run = evaluate({ ...DEFAULT_CONFIG, promptStyle: "concise" }, CORPUS, TEST_SET);
  assert.equal(run.metrics.citationCorrectness, 0);
  assert.equal(run.metrics.groundedness, 1);
});

test("simulated cost/latency monotonicity: higher k and bigger tier cost more", () => {
  const low = simulateCostLatency({ ...DEFAULT_CONFIG, topK: 1 }, 45);
  const high = simulateCostLatency({ ...DEFAULT_CONFIG, topK: 8 }, 45);
  assert.ok(high.costPer1000Queries > low.costPer1000Queries);
  assert.ok(high.latencyMsPerQuery > low.latencyMsPerQuery);
  const small = simulateCostLatency({ ...DEFAULT_CONFIG, modelTier: "small" }, 45);
  const premium = simulateCostLatency({ ...DEFAULT_CONFIG, modelTier: "premium" }, 45);
  assert.ok(premium.costPer1000Queries > small.costPer1000Queries);
  assert.ok(premium.latencyMsPerQuery > small.latencyMsPerQuery);
  assert.equal(low.simulated, true);
});

test("compareRuns reports signed deltas and improvement direction", () => {
  const strict = evaluate(PRESETS.strict.config, CORPUS, TEST_SET, "Strict");
  const recall = evaluate(PRESETS.recall.config, CORPUS, TEST_SET, "Recall");
  const rows = compareRuns(recall, strict);
  const refusal = rows.find((r) => r.key === "refusalAccuracy");
  assert.ok(refusal.delta > 0 && refusal.improved === true);
  const cost = rows.find((r) => r.key === "simulatedCostPer1000");
  assert.ok(cost.delta > 0 && cost.improved === false); // cost up = worse
});

test("markdown report contains config, metrics and failures", () => {
  const run = baseline();
  const md = generateMarkdownReport(run);
  assert.match(md, /# EvalDesk evaluation report/);
  assert.match(md, /simulated/i);
  assert.match(md, /Overall pass rate/);
  assert.match(md, /## Failures/);
  assert.ok(md.includes(run.failures[0].id));
  assert.ok(md.includes(run.failures[0].failureReason));
});

test("JSON report parses and carries metrics, failures, results", () => {
  const run = baseline();
  const parsed = JSON.parse(generateJSONReport(run));
  assert.equal(parsed.tool, "EvalDesk");
  assert.equal(parsed.metrics.total, 24);
  assert.equal(parsed.results.length, 24);
  assert.equal(parsed.failures.length, run.failures.length);
  assert.deepEqual(parsed.config, run.config);
});
