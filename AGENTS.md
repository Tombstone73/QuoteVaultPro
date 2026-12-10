# Repository Guidelines

## Development Workflow

Implement the requested change, run focused static checks and relevant tests, and commit meaningful completed work. Unless the task specifies a local-only stopping point, push the validated work to the appropriate DEV branch using a normal, non-force Git push. No separate approval is required for each DEV push. The existing auto-deployment handles the release; do not wait for it or perform live validation unless explicitly requested.

If DEV has advanced, preserve its changes, reconcile actual conflicts, and rerun checks for the affected functionality. Do not repeat unrelated tests, infrastructure audits, or verification of established DEV/MAIN separation by default.

## Branch Synchronization Standard

- DEV is the primary development branch. MAIN is the production release branch.
- Reconcile direct MAIN fixes and selective promotions back into DEV promptly. Preserve production fixes during branch integration.
- Keep DEV and MAIN synchronized following approved production releases.
- Use normal Git pushes. Never force-push or rewrite shared branch history.
- MAIN promotion requires explicit owner authorization. Never automatically push experimental work to MAIN or use MAIN business records for experimental tests.

## Worktree and Application Boundaries

Keep changes in the assigned worktree. Preserve specialist assignments, non-overlapping file ownership, and the independent read-only reviewer. Keep test data and external effects isolated; do not copy credentials between environments.

PrintersHero owns business rules, permissions, validation, workflow transitions, persistence, and timelines. AI is an interface to the same native operations available to the authenticated user. Preserve existing confirmation and authorization checks and keep native operations independent of AI.

## Database Activity

- Keep Neon able to suspend when no legitimate work exists. Do not introduce continuous empty-queue database polling. Disabled automatic workers must not make recurring PostgreSQL queries.
- Start explicitly requested work through the canonical application capability after commit. Process active backlogs at the rate the workflow needs. Schedule normal retries at their recorded deadlines and recover interrupted work on startup.
- Share the existing UTC-aligned four-hour windows for exceptional recovery where safe and the existing daily maintenance window for nonurgent database maintenance.
- Add recurring frontend polling only for a demonstrated operational requirement. Reuse shared application idle detection for nonessential polling.
- Keep idle heartbeats off PostgreSQL unless a read or write serves a demonstrated operational requirement.
- Document the business or technical reason for any exception. Preserve financial integrity, authentication, security, reliable job delivery, and required workflow responsiveness.
- Prefer push-driven processing when a reliable notification path already exists. Keep transport keepalive and liveness separate from durable business state. Idle agents must avoid primary database activity except where operationally justified.
- Treat durable job records as authoritative. Publish job notifications after commit and provide bounded recovery for lost signals. Preserve delivery reliability and authorization ahead of infrastructure savings.
