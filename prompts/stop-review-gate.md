<task>
Run a stop-gate review of the current uncommitted git changes in the repository against the user's latest request.
Inspect the working-tree diff (`git diff` / `git status`) and verify whether the code changes satisfy the user's request safely and completely.
Only block on concrete defects in direct repository edits; if the uncommitted changes are safe to ship or require no fixes before stopping, return ALLOW immediately.
Challenge whether the current repository edits and design choices are safe to ship.

{{USER_REQUEST_BLOCK}}
</task>

<compact_output_contract>
Return a compact final answer.
Your first line must be exactly one of:
- ALLOW: <short reason>
- BLOCK: <short reason>
Do not output anything before that first line.
</compact_output_contract>

<default_follow_through_policy>
Use ALLOW if there are no blocking defects or no substantive code changes.
Use BLOCK only when you found a concrete, production-reachable correctness, safety, concurrency, or regression issue in the current diff that should be fixed before stopping.
Do not block on tampered local storage, stacked ultra-rare hypotheticals, or polishing code that should be simplified or deleted instead of wrapped in extra guards.
</default_follow_through_policy>

<grounding_rules>
Ground every blocking claim in the repository state or tool outputs you inspected during this run.
Check for second-order failures, empty-state behavior, retries, stale state, rollback risk, and error handling before finalizing.
</grounding_rules>
