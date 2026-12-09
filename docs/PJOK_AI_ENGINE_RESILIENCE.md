# AI report model resilience

## Model selection

Automatic selection is limited to text-generation models returned by discovery and filtered for JSON response support and the report's estimated input/output token requirements. At cold start, a stable compatible Flash-Lite is preferred for batch efficiency; a valid prior success is preferred afterward, including Flash-Lite. Recorded successful latency and temporary model cooldowns inform ranking. A cached discovery result proves neither current availability nor quota. The default model ID is only an unverified fallback when discovery is unavailable; it is not an access or free-tier guarantee.

Manual selection is not changed automatically. Model fallback is available only in Auto mode.

## Retry and fallback

Each report request uses one controller: at most one retry on the same model for HTTP 502/503/504, followed by fallback only for those statuses, a timeout, a model-not-found response, or a model-compatibility error. Model-not-found can refresh discovery once. A request tries at most three distinct models and caps per-attempt time and retry delay to bound the total generation work. A successful alternative becomes the next student's active model. Timeouts and 5xx failures receive a temporary 60-second model-health cooldown; only verified compatibility errors are recorded as incompatibilities.

HTTP 429 does not rotate models. Retry-After is honored, and unclear quota/billing exhaustion pauses the batch. Credential failures and offline/network failures stop the batch; cancellation aborts the active request and retry wait.

## Batch recovery and privacy

The batch breaker counts 5xx responses and timeouts together, pauses when all attempted compatible candidates fail for a student, and does not issue another student's request after a pause. A student is successful only after `saveStudentReport` confirms persistence. Existing successful statuses are skipped when resuming; failed and not-yet-processed students remain available to the existing recovery actions.

The persisted report context remains unchanged. The AI receives a separate compact projection without student name, NIS, date of birth, record IDs, class/report metadata, or unselected rubric levels. Teacher notes, selected rubric evidence, numeric assessment values, and deterministic WHO reference outputs remain available. Growth-specific guidance is omitted when growth is not selected. Diagnostic state and console output contain no student identifiers or names, API keys, prompts, or report payloads.

## Request-size comparison

Using the same synthetic fixture and unchanged prompt instructions, the UTF-8 request size fell from **15,290 bytes** (legacy full context with pretty-printed JSON) to **14,625 bytes** (compact, identity-free projection): **665 bytes / 4.35% smaller**. `test/report-ai-service.test.js` calculates and reports both values.

## Remaining risks

- Discovery membership does not establish current model availability or per-key quota; provider-side changes can still cause a batch pause.
- Temporary health cooldowns are in-memory and reset when the app restarts. Persistent compatibility results and API-key Retry-After cooldowns retain their existing storage behavior.
- Quota categories may be ambiguous; ambiguous 429 responses deliberately pause instead of trying other models.
- Automated tests use mocked HTTP and synthetic fixtures only. They do not prove live Gemini quota behavior or production latency.
