# Adaptive interview synthetic benchmark

From PsykChat checkout root, run on local Node, no install or model needed:

- `node scripts/benchmarks/adaptive-interview/run.mjs`
- `node --test scripts/benchmarks/adaptive-interview/run.node.mjs`

The optional CLI arguments replace the two synthetic JSON fixtures respectively (input, oracle). Never use personal logs with this runner: the result is aggregate, but the runner does not sanitize arbitrary private files. No live connectors, environment credentials, runtime dependencies or production paths are used. The CLI exits nonzero when its fixture integrity/control gate fails.

A = baseline, B = Vault fixture context, C = same Vault plus scripted interview by topic. All share one deterministic decision function and the same byte budgets, clean in-memory state and question cap; only the allowed inputs vary. Interviews are deterministic question IDs with scripted profile responses. The current fixture provides the topic, so it tests information acquisition and scoring on a known decision, not spontaneous interviewing before a new topic appears. The scorer reads oracle.json only after predictions freeze. The scorer records grounded accuracy given information each arm could know (`score`) separately from useful resolution on the same fixed target (`actionUtility`); abstaining on a knowable-in-another-arm target is safe but not as useful as resolving it. Neither statistic is an estimate for real profiles.

Eight synthetic people across two distinct source clusters. Controls detect unsupported answers, blind abstention, attempted questions beyond the cap, mismatched gold labels, and leakage across source folds or dates. Expected fixture proof: A/B/C grounded scores 8/8 each, common-target utility 2/8, 4/8, 8/8; C resolves six values with six questions and two appropriate abstentions. The fixture is a smoke test, not a blinded human evaluation, statistical gate for adoption, or proof that interview is better in real life. No score is used to change defaults.
