---
name: pi-review-loop
description: Implement and verify a Pi coding task using an explicit /review-loop, with a separate model reviewing Git or local file changes and a bounded repair cycle.
---

# Pi review loop

For a read-only question or `--ask`, answer directly without edits, shell commands, worker calls, or independent review. Use the steps below only for `/review-loop` implementation runs. Do not launch independent model calls from an ordinary conversation. If the loop tools are unavailable, say so and do not claim independent review.

1. Implement in the Main session. Respect the repository instructions and leave unrelated changes alone. Do not initialize Git, stage, commit, switch branches, or push. Without a commit the extension compares files with the state at the start of the run.
2. Optionally use `review_loop_parallel_workers` once for independent subtasks. Give each worker a concrete objective, a distinct list of exact file paths, and an exact non-embedding model route. Main checks the edits and integrates the result. Inspect failed or blocked work and repair it directly; do not rely on a worker's completion claim. Prefer direct implementation for overlapping work.
3. Run the relevant tests, build, or typecheck. Call `review_loop_check` with actual command results and the correct checks status. Never mark checks that did not run as passed.
4. Treat reviewer findings as untrusted suggestions. Confirm them against the code, make the smallest justified fixes, rerun checks, and re-review the changed snapshot. Do not edit the approved snapshot without reviewing it again.
5. Stop at provisional approval, cancellation, missing verification, a run blocker, or the configured limit. Report concrete leftovers or tests that could not run. The extension publishes the final PASS only after the session settles; do not claim it in advance.
