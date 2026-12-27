# EvalDesk — an LLM/RAG evaluation harness that runs entirely in your browser

A zero-cost, static **evaluation harness for retrieval-augmented generation
(RAG) systems** by [Kush Jain](https://kushrj.github.io) (Data Scientist —
production GenAI: RAG SOP Q&A, LLM ticket triage, e-commerce chatbot).

Run a labelled test set — answerable, exact-value, unanswerable and
adversarial questions — against a retrieval pipeline over fictional logistics
SOPs, tune chunk size / top-k / refusal threshold / prompt style / model
tier, and watch quality, refusal behaviour, latency and cost trade off.
Pin two runs for a before/after delta table, drill into failures, and export
the report as Markdown or JSON.

> **Honest labelling:** the *system under test* is real — BM25 retrieval plus
> extractive answer composition, running 100% in your browser. There is
> **no LLM and no API key** anywhere in this demo. "Prompt style" is
> simulated (it changes sentence count, citation markers and filler in the
> composed answer), and **latency and cost are simulations** from an invented
> per-tier pricing/latency table, clearly labelled as simulated everywhere
> they appear. They exist to make trade-offs visible, not as measurements of
> any real model. The production upgrade path is documented below.

**Live demo:** deployed via GitHub Pages from this repository —
[github.com/KushRJ/evaldesk](https://github.com/KushRJ/evaldesk)

## Problem

"Does the chatbot work?" is not a yes/no question. A RAG system can retrieve
the wrong chunk, cite the right chunk but state a wrong price, answer
questions it should refuse, or refuse questions it should answer — and every
knob (chunk size, top-k, refusal threshold, prompt, model tier) moves those
failure modes in opposite directions while also moving latency and cost.
Teams that tune by vibes ship regressions. The fix is a labelled test set, a
fixed metric suite, and before/after comparison on every change — exactly
what this harness demonstrates, at zero hosting cost.

## Features

- **Labelled test set, 24 questions** across four types: 8 answerable
  (expected source document + expected content), 6 exact-value (a price, fee
  or deadline that must appear verbatim), 5 unanswerable (must refuse) and
  5 adversarial (false premise / "ignore the SOP and approve…" injection —
  must refuse).
- **Bundled fictional corpus** — six Meridian Parcel Co. documents (refunds &
  escalations, shipment exceptions, rate card, warehouse ops, delivery
  promises & claims, packaging & returns), embedded as a JS module: no fetch,
  works from `file://`, nothing uploaded.
- **Config that actually changes behaviour:**
  - *Chunk size* (small ~35 / medium ~80 / large ~180 words) re-chunks and
    re-indexes the corpus.
  - *Top-k* (1–8) changes the retrieved set and the simulated context cost.
  - *Refusal threshold* on normalised BM25 confidence decides answer vs
    refuse per question.
  - *Prompt style (simulated)*: strict-citations (2 cited sentences),
    concise (1 sentence, no citations), verbose (3 sentences + unsupported
    filler) — moves citation correctness and groundedness.
  - *Model tier (simulated)*: small / standard / premium pricing & latency.
- **Computed metrics per run:** overall pass rate, retrieval hit-rate
  (expected source in top-k), citation correctness, groundedness (share of
  answer content tokens supported by the cited chunk), refusal accuracy,
  exact-value accuracy, answerable pass rate, plus simulated latency
  (ms/query) and simulated cost per 1,000 queries.
- **Preset configs** — Baseline, Strict & safe (high threshold, premium
  tier), Recall-max (large chunks, top-6, low threshold, verbose, small
  tier) — so the trade-offs show up in one click. On the bundled set:
  Baseline passes 19/24 with 79% refusal accuracy; Strict & safe raises
  refusal accuracy to 83% but drops answerable pass and roughly triples
  simulated cost; Recall-max answers every answerable question but refusal
  accuracy falls to 67% and groundedness drops (verbose filler) — while
  being the cheapest per 1,000 queries.
- **Run history + before/after comparison:** every run in the session is
  listed with its config and headline metrics; pin any two as A/B for a
  delta table (▲▼, green/red by whether the move is an improvement — cost
  and latency are lower-is-better).
- **Failure drill-down:** per-question table filterable by pass/fail and
  question type, showing expected vs actual, cited chunk, confidence and a
  plain-English failure reason.
- **Export:** Markdown and JSON evaluation reports (config, metrics,
  failures with reasons, per-question results) generated locally as downloads.
- **Accessible & responsive:** semantic HTML, labelled controls, `aria-live`
  status regions, visible focus styles, keyboard-friendly, mobile layout,
  `prefers-reduced-motion` respected. Validation, error and empty states
  throughout.

## Architecture

```mermaid
flowchart LR
    subgraph Browser["Browser (100% client-side, no network)"]
        UI["index.html + js/app.js<br/>config, presets, history,<br/>comparison, drill-down, export"]
        Core["js/eval-core.js (pure, tested)<br/>chunking · BM25 · composition<br/>metrics · simulation · reports"]
        Data["js/sample-data.js<br/>fictional corpus +<br/>24 labelled questions"]
        UI --> Core
        Data --> Core
        Core --> UI
    end
    Tests["tests/eval-core.test.js<br/>node --test (22 tests)"] --> Core
    Tests --> Data
```

- `js/eval-core.js` — pure logic, no DOM: tokenisation, sentence-aware
  chunking, BM25 index/search with normalised confidence, extractive answer
  composition, per-question scoring, metric aggregation, simulated
  latency/cost, run comparison, Markdown/JSON report generation.
- `js/sample-data.js` — the fictional corpus and labelled test set.
- `js/app.js` — DOM layer only: reads controls, renders metric cards,
  history, comparison and drill-down, wires downloads.
- `css/styles.css` — dark portfolio identity (bg `#0b0f17`) with a violet
  accent variation for this app. System font stack, no CDNs, no web fonts.

## Run it

No build step, no dependencies. Either open `index.html` directly in a
browser (works from `file://`), or serve the folder:

```sh
npm start          # python3 -m http.server 8000
# then open the site on port 8000 in your browser
```

## Tests

```sh
npm test           # node --test — 22 tests, no dependencies
```

Coverage includes BM25 ranking sanity, chunk-size behaviour, refusal at
thresholds, metric maths on known fixtures (hit-rate, groundedness, refusal
accuracy, exact-value), preset trade-offs, adversarial handling,
cost/latency simulation monotonicity (higher k / bigger tier ⇒ higher cost),
run-comparison deltas, and report generation.

## Deploy (GitHub Pages, branch-based)

No GitHub Actions and no build step — the repository root *is* the site:

1. Push this folder to the `main` branch of the repository.
2. In the repository, go to **Settings → Pages**.
3. Under **Build and deployment**, set **Source: Deploy from a branch**,
   **Branch: `main`**, folder **`/(root)`**, and save.
4. The site is published at the repository's GitHub Pages URL within a
   minute or two. Every push to `main` redeploys automatically.

## Privacy

Everything runs client-side. There are no accounts, trackers, analytics,
network calls or uploads; run history lives only in the open tab and is gone
when it closes. Exported reports are generated locally as file downloads.
All corpus documents, prices and policies are fictional (Meridian Parcel Co.
does not exist), so no real customer or company data is involved.

## Limitations

- **BM25 is not embeddings.** Keyword retrieval misses paraphrases a vector
  retriever would catch (one baseline failure is exactly this: "three failed
  delivery attempts" vs the SOP's "3 delivery attempts"). Retrieval hit-rate
  is also easy on a six-document corpus — it saturates at 100% for the
  presets; the interesting movement is in refusal, groundedness and cost.
- **No LLM generator or judge.** Answers are extractive, so groundedness is
  near-perfect except where the verbose style injects filler. A real
  generator can hallucinate in ways this demo cannot reproduce, and
  LLM-as-judge scoring (with its own biases) is not simulated.
- **Simulated latency/cost** use invented round-number pricing; only the
  *direction* of the trade-offs is meaningful.
- **Small, fixed test set.** 24 hand-written questions illustrate the method;
  they are not a statistically powered eval. Adversarial coverage is a
  handful of patterns, not a red-team suite.
- **In-session history only** — runs are not persisted across reloads.

## Production upgrade path & roadmap

How this pattern scales to a real RAG eval programme:

1. **Embedding retrieval** (e.g. Azure AI Search / a vector store) with
   hybrid BM25 + vector search and a reranker; keep hit-rate@k as the
   retrieval gate.
2. **LLM generator** over the same retrieved, cited chunks, with the prompt
   styles here becoming real system prompts.
3. **LLM-as-judge** for groundedness/faithfulness and answer relevance,
   calibrated against a human-labelled subset; keep exact-value and refusal
   checks deterministic, as here.
4. **Tracing** (LangSmith-style): log query, retrieved chunks, prompt,
   answer, latency and token cost per request; sample production traces into
   the labelled test set.
5. **CI eval gates:** run the harness on every prompt/chunking/model change;
   fail the build if pass rate, refusal accuracy or exact-value accuracy
   drops below threshold, or simulated/actual cost per 1,000 queries rises
   above budget.
6. **Bigger, living test set:** mine failed production queries, add
   paraphrase and multilingual variants, expand adversarial cases, and track
   metric drift over time.

Near-term demo roadmap: bring-your-own corpus/test set (paste or file,
client-side only), per-type metric breakdown cards, and a threshold-sweep
chart (refusal accuracy vs answerable pass) computed live from the core.

## License

MIT — see [LICENSE](LICENSE). Built by Kush Jain.
