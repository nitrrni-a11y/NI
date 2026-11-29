# Narrative Intelligence (`NI`)

**Narrative Intelligence (`NI`)** is a multi-tenant, domain-agnostic intelligence ingestion, NLP processing, and narrative tracking platform. It ingests unstructured text from heterogeneous public and offline sources (CSV datasets, Google News RSS, GDELT DOC 2.0, LinkedIn posts/comments, and YouTube video transcripts/comments), deduplicates and normalizes documents per entity in MongoDB, and processes them through a local-first hybrid NLP + dual-LLM pipeline to synthesize **evidence-backed, multi-claim narratives**, canonical subject topics, temporal trajectories, and actionable executive intelligence.

---

## 1. System Architecture & Design Rationale ("Why")

`NI` is organized as a 4-layer decoupled monorepo backed by MongoDB Atlas:

```
NI/
├── frontend/    # Consumer Intelligence Portal (React + Vite, Port 5173 -> Vercel)
├── admin/       # Operations, Ingestion & Moderation Portal (React + Vite, Port 5174 -> Vercel)
├── backend/     # Node.js / Express REST API, Scrapers & Background Worker (Port 5000 -> Render)
└── ai/          # Python 3.11 / FastAPI Local-First NLP & LLM Orchestrator (Port 8000 -> Render)
```

### Key Architectural Decisions

1. **Why Local-First Hybrid AI (`ONNX Runtime` + `VADER` + `scikit-learn`):**
   - Running `sentence-transformers` with PyTorch requires **2 GB+ RAM**, exceeding Render's 512 MB Free Tier and causing OOM crashes.
   - Replacing PyTorch with **`ONNXMiniLMEmbedder`** (`onnxruntime` + HuggingFace `tokenizers` running `sentence-transformers/all-MiniLM-L6-v2` with attention-masked mean pooling and L2 normalization) reduces the AI container's memory footprint to **~120–180 MB RAM** while preserving identical 384-d embeddings.
   - Preprocessing, atomic claim splitting, VADER sentiment scoring, 384-d embedding, and Agglomerative Clustering all execute **locally at zero API cost**; only compressed claim clusters are sent to cloud LLMs.

2. **Why Dual-LLM Orchestration (`Gemini` + `Groq`):**
   - **Google Gemini (`gemini-3.5-flash-lite`):** Handles high-context batched narrative synthesis (5 clusters per API call), matched narrative updates, and non-English chunk translation.
   - **Groq (`openai/gpt-oss-20b`):** Handles fast, low-latency structured JSON classification for canonical topic assignment and LinkedIn opinion filtering (~2s/batch), with **automatic fallback to Gemini** on any Groq error (`404`, `429`, timeout, or invalid JSON).

3. **Why Claim-Level Clustering & Multi-Claim Filtering (`>= 2` Claims):**
   - Long documents—especially YouTube review transcripts—frequently mix unrelated subjects (e.g., hostel food, placements, and faculty) within a single document. Clustering at the **atomic claim sentence level** prevents cross-topic contamination.
   - A true narrative represents a recurring theme corroborated by multiple observations, not an isolated mention. Both the backend query layer (`analysis.claim_count >= 2` or `supportingEvidence.claim_ids.length >= 2`) and the `admin/` + `frontend/` UIs strictly enforce **`>= 2` supporting claims** for displayed narratives and KPI counts.

4. **Why Strict 3-Step Consumer Flow & Human-Readable Admin Queues:**
   - **Consumer UI (`frontend/`):** Enforces a clean `Domains -> Entities -> Entity Dashboard` drill-down so users explore intelligence within a clear institutional context without cross-entity clutter.
   - **Admin UI (`admin/`):** Converts raw internal `batchId` values into human-readable labels (`YouTube • 0/41 processed • 28 Nov, 12:18 pm • READY`) while keeping `batchId` intact for backend processing calls.

---

## 2. Data Collection, Sources & Deduplication

| Channel | Mechanism & Key Files | Why Designed This Way |
| :--- | :--- | :--- |
| **CSV Upload** | `documentController.js -> uploadCsv` + FastAPI `/process/csv` (`insertMany` bulk write) | Supports bulk offline survey/feedback datasets with intra-batch and DB deduplication. |
| **Google News RSS** | `scraperService.js` (`rss-parser` + `google-news-url-decoder` + `articleExtractor.js`) | Multi-page date-bounded scraping; falls back cleanly to RSS `title + contentSnippet` (`extractionStatus: 'partial'`) when publisher sites block Axios (`403`/`429`/timeout). |
| **GDELT DOC 2.0** | `gdeltService.js` (paginated `artlist` API + concurrent extraction + friendly `429` retry guidance) | Broadens global news coverage beyond RSS limits with strict timeframe boundaries. |
| **LinkedIn Discovery & Post Scraper** | `linkedinDiscoveryService.js` + `linkedinService.js` + `linkedin_classifier.py` | Apify scrapes posts/comments; **Groq `openai/gpt-oss-20b`** (4 posts/batch, 380 chars, Gemini fallback) filters out PR/news and irrelevant mentions; deterministic `filterCommentNoise` strips `#CFBR`, URL-only, and spam comments. |
| **YouTube Reviews Discovery & Extractor** | `youtubeDiscoveryService.js` + `youtubeService.js` + `youtube_extractor.py` | Zero-LLM heuristic (`classifyReviewVideoHeuristic`) isolates genuine reviews; **Apify-first** transcript extraction (`pintostudio~youtube-transcript-scraper`, concurrency = 4) avoids cloud IP `HTTP 429` blocks, falling back to Python (`youtube-transcript-api` + `yt-dlp`) with a per-batch `pythonBlocked` circuit breaker. |

### 4-Layer Entity-Scoped Deduplication
Every ingestion channel scopes deduplication strictly by `entityId` (enforced both in MongoDB queries and via startup index reconciliation in `backend/config/db.js`, which drops legacy global unique indexes on `documents` and stale `analysisId_1_name_1` on `topics`):
1. **Normalized URL** (strips `utm_*`, `fbclid`, `gclid`, fragments, `www.`, trailing slashes)
2. **Canonical URL** (extracted from `<link rel="canonical">` / `og:url` / `#comment_<id>`)
3. **SHA-256 `contentHash`** (first 500 characters)
4. **Unicode-Aware NFKC `contentFingerprint`** (`title::text` supporting English, Telugu, Hindi, and all scripts)

---

## 3. End-to-End AI Processing Pipeline

Triggered asynchronously in `backend/controllers/aiDataController.js` (`processDocumentsBackground` in chunks of 10 documents) $\rightarrow$ FastAPI `POST /process/batch` (`ai/app/pipeline/pipeline.py`):

1. **Preprocessing & HTML Cleaning** (`text_preprocessing.py`): Strips HTML/boilerplate and normalizes whitespace.
2. **Language Detection & Translation** (`translation.py`): Uses `langdetect` + Unicode script heuristics; translates non-English text via Gemini (skipping re-translation when pre-translated YouTube transcripts are already cached).
3. **Atomic Claim Extraction** (`claim_extraction.py`): Splits documents into standalone, attributable claim sentences.
4. **Sentiment Enrichment & ONNX Embeddings** (`claim_enrichment.py` + `embedding_utils.py`): Assigns VADER polarity (`>= 0.05` positive, `<= -0.05` negative, else neutral) and 384-d L2-normalized `all-MiniLM-L6-v2` embeddings.
5. **Agglomerative Clustering** (`claim_grouping.py`): Clusters claims via `AgglomerativeClustering(metric="cosine", linkage="average", distance_threshold=0.76)`.
6. **Deterministic Pre-Analysis** (`narrative_analysis.py`): Computes `claim_count`, `source_count`, `strength`, display eligibility, and temporal trajectory (`np.polyfit` linear slope + early/recent rate ratio $\rightarrow$ `Rising`, `Declining`, `Stable`, or `Insufficient Data`).
7. **Batched Gemini Narrative Synthesis** (`narrative_intelligence.py`): Synthesizes 5 clusters per Gemini call into broad, high-level narrative statements, grounded intelligence briefs, and concrete actionable recommendations.
8. **Groq Topic Assignment** (`topic_assignment.py`): Assigns canonical reusable topics via `openai/gpt-oss-20b` (with entity/domain prefix stripping and `0.82` cosine topic deduplication).
9. **Identity Resolution & Intra-Batch Merging** (`narrative_intelligence.py`): Matches against historical entity narratives (`0.72` cosine similarity, or `0.68` when sharing the same `topic`), performs batched updates, and runs an intra-batch same-topic merge pass (`>= 0.68`).
10. **Priority & Security Risk Classification** (`aiDataController.js` + `narrative_analysis.py`): Runs `detectSecurityRisk` (with suicide/violence prevention-workshop suppression) and `classifyNarrative` across direction, negative priority (`critical`/`high`/`medium`/`low`), and positive significance (`significant`/`notable`/`general`).

---

## 4. Rate-Limit Handling, Batching & Fault Tolerance

- **Dual Sliding-Window Rate Limiters:** Separate thread-safe limiters for Gemini (`GEMINI_MAX_RPM=15`) and Groq (`GROQ_MAX_RPM=30`, `GROQ_MAX_TPM=7500` with `0.25s` cancellable wait slices), plus `Retry-After` honoring and fast-fail on daily quota (`TPD`/`RPD`) exhaustion.
- **Sub-Batching & Call Reduction:** 10 documents per backend sub-batch and 5 claim clusters per Gemini synthesis call reduce LLM API calls by **33.86% overall** (up to **45.0% peak**; `254` items in `168` calls, `1.51` items/call).
- **Graceful Degradation:** Automatic Groq $\rightarrow$ Gemini fallback in `linkedin_classifier.py`; RSS snippet fallback in `scraperService.js`; Apify-first + Python fallback + `pythonBlocked` circuit breaker in `youtubeService.js`; `"General"` topic fallback on Groq errors.
- **Cooperative Cancellation & Job Reconciliation:** `AbortController` (`backend/`) + `CancellationManager` (`ai/`) allow instant safe stops without orphaned `"processing"` documents; startup reconciliation recovers interrupted jobs and cleans stale MongoDB indexes.

---

## 5. Testing Methodology & Final Verified Results

### Verification Suites
- **Online Live Telemetry (`evalLogger.js` / `eval_logger.py` $\rightarrow$ `evaluation_results.log`):** Records per-batch `PIPELINE_BATCH_EXECUTION` latency, API call reduction %, `scikit-learn` Cosine Silhouette & Davies-Bouldin scores, and `np.polyfit` $R^2$/RMSE.
  - Across **22 live batches**: **22 / 22 (`100% 200 OK`)**, **`33.86%` overall (`45.0%` peak)** LLM API call reduction (`254` items in `168` calls; `1.51` items/call), **`19.08s`** avg standard batch latency, **`0.204` median (`0.288` peak)** Cosine Silhouette, **`1.138` median (`0.559` best)** Davies-Bouldin (14 scored batches, `threshold=0.76`), live trend peak **$R^2 = 0.9984$**, and **`<180 MB`** ONNX RAM footprint.
- **Offline Deterministic Benchmarks (`node backend/test_classification.mjs` & `ai/evaluate_offline_metrics.py`):**
  - **Rule-Based Classification & Safety Risk (`test_classification.mjs`):** **100.0% accuracy** (`14/14`), **100.0% critical safety recall**, **0.0% prevention-workshop false positive rate**.
  - **VADER Sentiment Benchmark (25 domain claims):** **84.0% accuracy**, **0.8231 Macro F1** (`0.900` Negative F1, `0.842` Positive F1, `0.727` Neutral F1).
  - **YouTube Review Filter (`classifyReviewVideoHeuristic`, 36 videos):** **80.6% accuracy** (`29 / 36` correct).
  - **ONNX Clustering & Trend Polyfit:** Offline Davies-Bouldin **`0.9788`** (`<1.0`), Silhouette **`0.2274`**; Linear Trend $R^2 = \mathbf{0.918}$ (Rising, RMSE `1.637`) and $\mathbf{0.946}$ (Declining, RMSE `1.531`).

### Final Overall Corpus Results — NIT Raipur (`TestDomain1`, `entityId=ENT_1e200841`, `>= 2` Claims Enforced)

| Metric | Value |
| :--- | :--- |
| **Total Ingested & Processed Documents** | **263 / 263** (`100%` processed) |
| **Source Breakdown** | YouTube: **160** (`60.8%`) \| CSV: **69** (`26.2%`) \| Google News RSS / Web: **20** (`7.6%`) \| LinkedIn: **13** (`4.9%`) \| GDELT: **1** (`0.4%`) |
| **Total Claims Extracted (Multi-Claim Narratives)** | **1,186** |
| **Total Final Narratives (`>= 2` Claims) & Unique Topics** | **122** narratives across **33** unique topics |
| **Document-to-Narrative Compression Ratio** | **2.16 : 1** |
| **Claim-to-Narrative Compression Ratio** | **9.72 : 1** |
| **Avg Claims / Avg Sources per Narrative** | **9.72** claims \| **1.33** sources |
| **Evidence Traceability Rate** | **100.0%** (`122 / 122` linked to source docs/claims) |
| **Direction Breakdown** | Positive: **71** (`58.2%`) \| Mixed: **32** (`26.2%`) \| Negative: **18** (`14.8%`) \| Neutral: **1** (`0.8%`) |
| **Priority Breakdown** | Medium: **18** (`14.8%`) \| None (Pos/Mixed/Neutral): **104** (`85.2%`) |
| **Trend Breakdown** | Insufficient Data: **82** (`67.2%`) \| Declining: **17** (`13.9%`) \| Rising: **16** (`13.1%`) \| Stable: **7** (`5.7%`) |

---

## 6. Quick Start & Deployment

See [DOCUMENTATION.md](./DOCUMENTATION.md) for the full API reference, MongoDB schemas, and environment variable catalog.

```powershell
# 1. Start AI Microservice (Port 8000)
cd ai
.\venv\Scripts\Activate.ps1
pip install -r requirements.txt
python -m uvicorn app.main:app --reload --port 8000

# 2. Start Backend API (Port 5000)
cd backend
npm install
npm run seed-data
npm run dev

# 3. Start Admin (Port 5174) & Consumer Frontend (Port 5173)
npm --prefix admin run dev
npm --prefix frontend run dev
```

- **Production Deployment:** `frontend/` & `admin/` on **Vercel** (`VITE_API_URL` pointing to Render backend); `backend/` & `ai/` on **Render** (`ai/Dockerfile` with pre-cached ONNX `all-MiniLM-L6-v2` and upgraded `yt-dlp`).
