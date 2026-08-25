// The pure brain + rendering for the attended spec loop (issue #59): the THIRD
// entry point drives a whole spec from the terminal — `agent-workflows
// implement-spec <spec-issue>` — building its tracer-bullets one at a time, in
// topological order, on one shared worktree. This module is to that loop what
// `spec-step.mts` is to the unattended orchestrator: PURE decisions and text, no
// `gh`, no git, no spawning. The driver (spec-loop-run.mts) owns the I/O; the loop
// SEQUENCING itself still delegates to the shared `spec-step` brain, so the local
// and CI paths cannot drift.
//
// Three properties this feature turns on live here as testable functions: the
// PREVIEW printed before anything starts (the blast radius, visible before it is
// incurred), the merge-CONFIRMATION read back from GitHub before the loop advances
// (a queued or blocked merge must not be mistaken for a landed slice), and the
// DRY-RUN reporting of every action a real run would take irreversibly.

import { topologicalOrder, type TracerBullet } from "../shared/spec-graph.mts";
import { LOCAL_RUN_LABEL } from "../shared/spec-marker.mts";
import type { RunCeiling } from "../shared/config.mts";

// The resolved, immutable shape of a spec run the loop is about to drive. Computed
// once for the preview; the loop itself recomputes the live slice set each
// iteration (a late-added slice is picked up), exactly as the unattended path does.
export interface SpecPlan {
  readonly spec: number;
  readonly specBranch: string;
  readonly base: string;
  // The strict topological build order — the slices, one at a time, that the loop
  // will build and merge.
  readonly order: readonly number[];
  // Slices excluded from `order` because they sit in a dependency cycle — surfaced
  // in the preview rather than silently dropped.
  readonly deadlocked: readonly number[];
  // A dry run suppresses every irreversible action (merge, close, final PR) and
  // halts where it would first merge. Opt-in via `--dry-run` (ADR-0011).
  readonly dryRun: boolean;
  // Where the append-only run log for this run lives. Carried in the plan so the
  // preview can name it: a run that proceeds without being asked is a run nobody is
  // necessarily watching, and this is the one moment the path is on screen.
  readonly runLog: string;
  // The Discord run surface's own status (ADR-0012) — a bare phrase like `spec #94
  // thread created` or `off (…)`; this module renders the label, as it does for every
  // other row. Null when there is nothing to say, which is the ORDINARY case: an
  // unconfigured surface is silent and most consuming repos will never configure one.
  // It is non-null when the surface opened this run's thread, and non-null when it was
  // configured and FAILED to — which is the case the line exists for, since a forum
  // channel accepts no message outside a thread, so a failed create silences the whole
  // run and the preview is the last moment the developer is looking.
  readonly discord?: string | null;
}

// Split the tracer-bullets into the strict build order and the cycle remainder.
// `topologicalOrder` stops at a deadlock, so anything it leaves out is in a cycle.
export function resolveOrder(bullets: TracerBullet[]): {
  order: number[];
  deadlocked: number[];
} {
  const order = topologicalOrder(bullets);
  const inOrder = new Set(order);
  const deadlocked = bullets.filter((b) => !inOrder.has(b.number)).map((b) => b.number);
  return { order, deadlocked };
}

// The preview block printed before the first agent runs (issue #59): the resolved
// slice list in topological order, the spec branch, the base branch, the run log, and
// whether this is a dry run — the whole blast radius, visible before it is incurred.
// It prints on EVERY run, including the auto-accepted default (ADR-0011), because
// printing it is what keeps an unasked-for start from being an unannounced one.
export function formatPreview(plan: SpecPlan): string {
  const mode = plan.dryRun ? "DRY RUN" : "EXECUTE";
  const lines = [
    `════ implement-spec #${plan.spec} — ${mode} ════`,
    `spec branch : ${plan.specBranch}`,
    `base branch : ${plan.base || "(default)"}`,
    `run log     : ${plan.runLog}`,
    ...(plan.discord ? [`discord     : ${plan.discord}`] : []),
    plan.order.length
      ? "slices (topological order):"
      : "slices: (none — nothing to build)",
  ];
  plan.order.forEach((n, i) => lines.push(`  ${i + 1}. #${n}`));
  if (plan.deadlocked.length) {
    lines.push("deadlocked (dependency cycle — not built):");
    for (const n of plan.deadlocked) lines.push(`  - #${n}`);
  }
  lines.push(
    plan.dryRun
      ? "mode : DRY RUN — merges, issue closes, and the final PR are suppressed; the loop halts where it would first merge."
      : "mode : EXECUTE — each slice is merged into the spec branch for real, and the final PR opens when the last one lands.",
  );
  return lines.join("\n");
}

// ── Cutting the spec branch ─────────────────────────────────────────────────────
//
// One git command with its working directory, so the argv AND the cwd are asserted
// rather than assumed. The cwd is the point: every git command the loop issues must
// run in the RUN'S OWN WORKTREE, never in the checkout the developer is sitting in.
// A cut issued in the ambient cwd silently moves the developer's HEAD onto the spec
// branch — and worse, git then refuses to check that branch out in the worktree
// where the slices are actually built, because a branch cannot be checked out twice.
export interface GitCommand {
  readonly file: "git";
  readonly args: readonly string[];
  // Always the worktree path. Explicit (never optional) so a caller cannot omit it
  // and fall back to the ambient process cwd, which is the bug this shape prevents.
  readonly cwd: string;
}

// The commands that cut the spec branch off the base and publish it — the same cut
// the unattended kickoff does, so each slice's fetch-spec resolves it as the base to
// stack on. With a base: fetch it, branch off `origin/<base>`, push with upstream.
// Without one (no resolvable default): branch off the worktree's current HEAD, which
// is already detached at the base, and push.
export function specBranchCutCommands(o: {
  specBranch: string;
  base: string;
  tree: string;
}): GitCommand[] {
  const at = (args: string[]): GitCommand => ({ file: "git", args, cwd: o.tree });
  if (!o.base) {
    return [
      at(["checkout", "-B", o.specBranch]),
      at(["push", "-u", "origin", o.specBranch]),
    ];
  }
  return [
    at(["fetch", "origin", o.base]),
    at(["checkout", "-B", o.specBranch, `origin/${o.base}`]),
    at(["push", "-u", "origin", o.specBranch]),
  ];
}

// A slice PR's merged state as read back from GitHub (`gh pr list --json
// number,state,mergedAt,baseRefName`). The loop reads this AFTER the slice's
// implement run merged its PR, to prove the slice actually landed before advancing
// — the step the unattended path gets from a merge webhook and this loop newly owns.
export interface PrMergeView {
  readonly number: number;
  readonly state?: string; // OPEN | CLOSED | MERGED
  readonly mergedAt?: string | null;
  readonly baseRefName?: string;
}

// Parse `gh pr list … --json …`'s array, preferring a merged PR when several share
// the head branch (a superseded closed PR must not shadow the real merge). Null on
// a blank, non-array, empty, or unparseable payload — tolerant like `parseChecks`.
export function parseMergeView(json: string): PrMergeView | null {
  const text = json.trim();
  if (!text) return null;
  try {
    const data: unknown = JSON.parse(text);
    if (!Array.isArray(data) || data.length === 0) return null;
    const rows = data as PrMergeView[];
    return rows.find((p) => p.state === "MERGED") ?? rows[0];
  } catch {
    return null;
  }
}

// Confirmed ONLY when the PR reports itself merged into the exact spec branch. A
// queued merge (still OPEN), a merge blocked by branch protection (CLOSED, not
// merged), or a stale view (no PR found) all read as unconfirmed — the loop must
// halt rather than advance on any of them (issue #59). The tracer-bullet's own
// closed state is deliberately NOT consulted here: closing is failure-tolerant on
// the existing path, so a genuinely-merged slice can have its issue still open.
export function mergeConfirmed(pr: PrMergeView | null, specBranch: string): boolean {
  return (
    pr !== null &&
    pr.state === "MERGED" &&
    Boolean(pr.mergedAt) &&
    pr.baseRefName === specBranch
  );
}

// Why an unconfirmed merge halts the run — names the actual state read back so a
// queued/blocked/stale merge is distinguishable from a landed one.
export function mergeHaltReason(
  pr: PrMergeView | null,
  slice: number,
  specBranch: string,
): string {
  if (pr === null) {
    return (
      `⛔ slice #${slice}: no PR into \`${specBranch}\` was found merged after the run — ` +
      `the merge did not land (queued, blocked by branch protection, or a stale view). ` +
      `Halting; the next slice is NOT built.`
    );
  }
  const where = pr.baseRefName ? `\`${pr.baseRefName}\`` : "an unknown base";
  return (
    `⛔ slice #${slice}: PR #${pr.number} reads ${pr.state ?? "unknown"} into ${where}, ` +
    `not merged into \`${specBranch}\` (a queued or blocked merge is not a landed slice). ` +
    `Halting; the next slice is NOT built.`
  );
}

// Why the run halts when a slice's sequence REFUSED rather than ran. A refusal exits
// 0 (CI must stay green on one), so without the outcome the loop saw a successful
// sequence, found no merged PR, and reported the merge as unconfirmed — blaming the
// last step for a decision taken at the first. Naming the refusing step points at the
// thing to fix; a refusal is deliberately not a failure, so nothing is `agent:blocked`.
export function sliceRefusedHaltReason(o: { slice: number; step: string }): string {
  const where = o.step ? `at \`${o.step}\`` : "at one of its steps";
  return (
    `⛔ slice #${o.slice}: the implement sequence refused ${where} and built nothing — ` +
    `a guard declined to run it (this is a refusal, not a failure). Its reason is above. ` +
    `Halting; the next slice is NOT built.`
  );
}

// One line reporting an action a real run would take but a dry run suppresses
// (issue #59): "reporting each suppressed action". The driver supplies the specific
// action text (e.g. "merge PR #12 into agent/spec-3-…").
export function dryRunSuppressed(action: string): string {
  return `  ⟂ [dry-run] would ${action}`;
}

// Where a slice sits in the spec's build order, 1-based — the numerator of every
// `n/total` the run reports (the slice header, the Herdr pane title, and the Discord
// thread's `building…`/`merged` lines).
//
// Derived from the ORDER, never from how many slices this process happened to build.
// The two differ on exactly the case that matters: a resumed run skips straight to the
// first open slice, so a run-local tally restarts at `1/26` on a spec that is really at
// `20/26` — and the denominator, fixed at the thread header when the run opened, spans
// the whole spec including the slices earlier runs landed. Reading the numerator from
// the same list the denominator counts is what keeps the pair meaning one thing.
//
// A slice absent from the order was added after this run resolved it; it has no
// position in that list, so the caller's run-local count stands in.
export function slicePosition(
  order: readonly number[],
  slice: number,
  fallback: number,
): number {
  const at = order.indexOf(slice);
  return at === -1 ? fallback : at + 1;
}

// The header framing one slice in a long multi-slice run so the streamed output
// stays readable.
export function formatSliceHeader(o: {
  position: number;
  total: number;
  slice: number;
  specBranch: string;
}): string {
  return `\n━━━ slice ${o.position}/${o.total}: #${o.slice} → ${o.specBranch} ━━━`;
}

// How one slice ended, for its footer: it landed, it built but the merge was
// suppressed (dry run), or it only built (a halt before the merge).
// `refused` is distinct from `built`: a refused sequence produced NOTHING, so saying
// "built (not merged)" repeats — one line lower — the same misattribution the refusal
// halt reason exists to correct.
export type SliceOutcome = "merged" | "would-merge" | "built" | "refused";

// How each outcome reads in the footer. A map rather than a ternary cascade, so a new
// outcome is one entry and the compiler names the case if one is forgotten.
const SLICE_FOOTER: Record<SliceOutcome, string> = {
  merged: "merged into the spec branch",
  "would-merge": "built — merge suppressed (dry run)",
  built: "built (not merged)",
  refused: "refused — nothing was built",
};

// The footer closing a slice's frame.
export function formatSliceFooter(o: { slice: number; outcome: SliceOutcome }): string {
  return `└─ slice #${o.slice}: ${SLICE_FOOTER[o.outcome]}`;
}

// ── Checkpoints, resume, and graceful stop (issue #60) ──────────────────────────
//
// A long spec run is made controllable, stoppable, and restartable. The loop runs
// STRAIGHT THROUGH by default (ADR-0011); `--pause` stops it at the checkpoint between
// slices, where the developer inspects the accumulated spec branch before the next one
// stacks on it. Interactive mode steers every slice and therefore implies pausing.
// Resume derives ENTIRELY from the tracker and the branches — no local file — so a spec
// interrupted under one entry point resumes under the other.

// Whether the preview must be ANSWERED by a human before the run starts.
//
// The loop runs UNATTENDED by default (ADR-0011): the preview is auto-accepted and the
// run proceeds. `--pause` puts the gate back, and it is then a real one — `confirm`
// treats a non-interactive stdin as a decline, so under `--pause` nothing without a
// terminal can start a run: not a launcher script, not an unattended resume, not a
// `!`-prefixed command from an agent prompt.
//
// The safety property is that proceeding is never SILENT, not that it cannot happen:
// the caller still PRINTS the whole preview, and `notice` names the DEFAULT that
// accepted it along with both ways back — `--pause` to be asked, `--dry-run` to look
// without merging. Nothing was typed to accept this run, so the notice is the only
// thing that distinguishes "the developer chose real merges" from "the developer did
// not know real merges were on the table".
//
// `--pause` governs both gates together: this one-time "may this run start at all"
// question and the recurring between-slices checkpoints. They are the same concept —
// stop and ask a human — so one flag turns both back on.
//
// `--yes` survives that merge, answering this gate alone. Under the default it has
// nothing to answer and changes nothing; its remaining job is the combination
// `--pause` cannot express — start without being asked, but keep stopping between
// slices — which is exactly what `--interactive` needs, since it implies `--pause`
// and would otherwise be unreachable from anything without a terminal.
//
// Exactly one of the two is non-null: the loop either asks or reports that it is
// proceeding. The prompt text lives here rather than in the shell (as
// `checkpointPrompt` already does) so the question and the notice name the same blast
// radius by construction — they cannot drift into describing different things.
export interface PreviewGate {
  // The question to put to the human, or null on the auto-accepted default.
  readonly prompt: string | null;
  // The line to print in place of the prompt, or null when the human is being asked.
  readonly notice: string | null;
}

export function previewGate(o: { pause: boolean; yes: boolean; dryRun: boolean }): PreviewGate {
  const radius = o.dryRun ? "this DRY RUN" : "REAL merges";
  if (o.pause && !o.yes) {
    return { prompt: `spec-loop: proceed with ${radius}? [y/N] `, notice: null };
  }
  // A gated run started by a flag rather than a human: say which flag, and say what it
  // did NOT answer, so nobody reads it as the unattended default.
  if (o.pause) {
    return {
      prompt: null,
      notice:
        `spec-loop: --yes — proceeding with ${radius} without prompting; ` +
        `the between-slices checkpoints still stop.`,
    };
  }
  // Name only the hatches still available. Advising `--dry-run` to a run that is
  // already dry is noise, and worse than noise: it implies the run is about to merge.
  const escapes = o.dryRun
    ? "--pause to be asked first and between slices."
    : "--pause to be asked first and between slices, --dry-run to look without merging.";
  return {
    prompt: null,
    notice: `spec-loop: proceeding with ${radius} — auto-accepted (default). ${escapes}`,
  };
}

// Interactive per-slice mode and run-straight-through are mutually exclusive: one
// stops to steer every slice, the other never stops at all — asking for both is a
// contradiction. Returns the refusal message when both are set, null otherwise.
//
// Narrowed by ADR-0011: running straight through is now the DEFAULT rather than a
// flag, so `noPause` is whether `--no-pause` was actually TYPED — the deprecated flag
// kept as a no-op. `--interactive` on its own implies pausing and is accepted; only
// this pair is a contradiction the developer wrote down.
//
// This is the ONLY pair that refuses, and the rule behind that is continuity: it is
// exactly the pair ADR-0006 already refused, so nothing that used to error stops
// erroring. Pairs that became typeable only under ADR-0011 — `--pause --no-pause` is
// the one — resolve toward the LIVE flag instead of refusing, because `--no-pause` is
// deprecated and a script carrying it must keep working when a developer adds
// `--pause`. Refusing there would break the no-op promise to catch a contradiction
// nobody can express by accident.
export function specFlagConflict(o: { interactive: boolean; noPause: boolean }): string | null {
  if (o.interactive && o.noPause) {
    return (
      "spec-loop: --interactive and --no-pause are mutually exclusive — interactive mode " +
      "hands over a live session per slice, while --no-pause asks for the straight-through " +
      "run that is already the default. Drop one; --no-pause is a no-op either way."
    );
  }
  return null;
}

// What to do with a slice at the top of its turn, decided from the PR state read
// back from GitHub — the ONLY source, so resume is identical under either entry
// point and needs no local file. A slice whose PR is already merged into the spec
// branch is treated as landed (advance without work); one whose PR is open resumes
// at its GATE — await checks, then merge — rather than re-running the agent, which
// would be the most expensive mistake the loop could make; anything else is built.
export type SliceDisposition = "build" | "resume-gate" | "already-merged";

export function sliceDisposition(pr: PrMergeView | null, specBranch: string): SliceDisposition {
  if (mergeConfirmed(pr, specBranch)) return "already-merged";
  if (pr !== null && pr.state === "OPEN" && pr.baseRefName === specBranch) return "resume-gate";
  return "build";
}

// The checkpoint framing printed between slices (issue #60): the slice that just
// landed, the spec branch to inspect, and the next slice that will stack on it. The
// driver follows it with a confirmation prompt, but only under `--pause`.
export function formatCheckpoint(o: { lastMerged: number; next: number; specBranch: string }): string {
  return (
    `\n⏸ checkpoint: slice #${o.lastMerged} is merged into \`${o.specBranch}\`. ` +
    `Inspect the spec branch before the next slice (#${o.next}) stacks on it.`
  );
}

// The single-line prompt read back at a checkpoint. Declining halts the run cleanly
// at a between-slices boundary, so re-running the command resumes it.
export function checkpointPrompt(next: number): string {
  return `spec-loop: continue to slice #${next}? [y/N] `;
}

// The note printed when a graceful stop is acknowledged (issue #60): the loop
// finishes the slice it is on and halts at the next checkpoint — unlike Ctrl-C,
// which aborts immediately. Requested from a SECOND terminal (the running one is
// occupied) via `implement-spec <spec> --stop`.
export function gracefulStopAcknowledged(): string {
  return (
    "\n◼ graceful stop requested — finishing the current slice, then halting at the next " +
    "checkpoint. (Ctrl-C in the running terminal still aborts immediately.)"
  );
}

// The halt reason recorded when a graceful stop lands at a checkpoint. The spec is
// left exactly at a between-slices boundary, so resume picks it up cleanly.
export function gracefulStopHaltReason(lastMerged: number | null): string {
  return lastMerged === null
    ? "graceful stop before any slice merged — re-run to resume"
    : `graceful stop after slice #${lastMerged} merged — re-run to resume`;
}

// The note printed when a slice resumes at its gate (issue #60): an open PR from a
// prior run is merged here rather than re-running the agent.
export function formatResumeGate(o: { slice: number; pr: number; specBranch: string }): string {
  return (
    `↻ slice #${o.slice}: PR #${o.pr} into \`${o.specBranch}\` is already open — resuming at ` +
    `its gate (await checks, then merge); NOT re-running the agent.`
  );
}

// The note printed when a slice's PR is already merged on resume (issue #60): the
// slice landed under a prior run (or the unattended orchestrator); advance without
// rebuilding.
export function formatAlreadyMerged(o: { slice: number; pr: number; specBranch: string }): string {
  return `✔ slice #${o.slice}: PR #${o.pr} is already merged into \`${o.specBranch}\` — advancing without rebuilding.`;
}

// ── Run ceiling (issue #61) ──────────────────────────────────────────────────────
//
// A ceiling bounds what one spec run may spend before a human sees it again — slices
// attempted, total wall-clock, or both. It is evaluated as a decision in the loop's
// step: at each checkpoint (a between-slices boundary), before the next slice is
// built, the loop asks whether the ceiling is reached and, if so, halts CLEANLY there
// — the same clean stop as a graceful stop, distinct from a failure, and resume picks
// it up. Absent configuration there is no ceiling and today's unbounded behaviour is
// unchanged.

// What the run has consumed so far, read at a checkpoint. `slicesAttempted` counts
// only slices this run genuinely built or gated — an already-merged slice caught up
// on resume spends nothing and is not counted, so resume always makes progress rather
// than immediately re-halting on a ceiling it already reached.
export interface RunConsumption {
  readonly slicesAttempted: number;
  readonly elapsedSeconds: number;
}

// Evaluate the ceiling: the halt reason when the run has reached a configured limit
// at this checkpoint, or null when it may continue. Each limit is optional and an
// absent limit never trips; with neither set (no ceiling) it is always null — today's
// behaviour. Slices are checked before wall-clock so the reported reason names the
// simpler, likelier-deliberate limit when both trip at once.
export function ceilingReached(ceiling: RunCeiling, consumed: RunConsumption): string | null {
  if (ceiling.maxSlices !== undefined && consumed.slicesAttempted >= ceiling.maxSlices) {
    return (
      `run ceiling reached: ${consumed.slicesAttempted}/${ceiling.maxSlices} slices attempted this run. ` +
      `Halting cleanly at this checkpoint — re-run to resume.`
    );
  }
  if (
    ceiling.maxWallClockSeconds !== undefined &&
    consumed.elapsedSeconds >= ceiling.maxWallClockSeconds
  ) {
    return (
      `run ceiling reached: ${consumed.elapsedSeconds}s/${ceiling.maxWallClockSeconds}s wall-clock this run. ` +
      `Halting cleanly at this checkpoint — re-run to resume.`
    );
  }
  return null;
}

// Whether any ceiling limit is configured. When false the run is unbounded and the
// summary omits the consumption line, preserving today's output exactly.
export function hasCeiling(ceiling: RunCeiling): boolean {
  return ceiling.maxSlices !== undefined || ceiling.maxWallClockSeconds !== undefined;
}

// What a run consumed against its ceiling, reported on exit (issue #61).
export interface CeilingReport {
  readonly slicesAttempted: number;
  readonly maxSlices?: number;
  readonly elapsedSeconds: number;
  readonly maxWallClockSeconds?: number;
}

// The one-line consumption report: each limit shown as consumed/limit when set, or as
// a bare consumed figure when that limit is unconfigured.
export function formatCeilingConsumption(r: CeilingReport): string {
  const slices =
    r.maxSlices !== undefined
      ? `${r.slicesAttempted}/${r.maxSlices} slices`
      : `${r.slicesAttempted} slices`;
  const wall =
    r.maxWallClockSeconds !== undefined
      ? `${r.elapsedSeconds}s/${r.maxWallClockSeconds}s wall-clock`
      : `${r.elapsedSeconds}s wall-clock`;
  return `consumed : ${slices}, ${wall}`;
}

// The end-of-run summary the loop prints on exit, so the outcome is legible without
// scrolling back through a long multi-slice run.
export interface SpecRunSummary {
  readonly spec: number;
  readonly specBranch: string;
  readonly dryRun: boolean;
  // The slices that landed (a real run) or that a dry run previewed before halting.
  readonly merged: readonly number[];
  // Where the run stopped short, if it did — a failed slice, an unconfirmed merge,
  // a red spec branch, or a dry run's halt-before-merge.
  readonly halted: { slice: number; reason: string } | null;
  // Whether the final spec→base PR was opened (only a completed real run does this).
  readonly finalPrOpened: boolean;
  // Whether this run left the local-run marker on the spec issue (ADR-0009: a halt
  // keeps it, a completion releases it). Absent/false → the summary says nothing
  // about the marker, which is every exit that holds none.
  readonly markerKept?: boolean;
  // What the run consumed against its ceiling (issue #61), or null/absent when no
  // ceiling was configured — then the summary omits the line, preserving today's
  // output exactly.
  readonly ceiling?: CeilingReport | null;
  // The append-only run log's path (issue #62), so the record of every transition is
  // discoverable from the summary and survives a halt. Absent → the line is omitted.
  readonly runLog?: string;
}

// Render the summary as a compact block. Pure — the driver prints it.
export function formatSpecSummary(s: SpecRunSummary): string {
  const state = s.halted ? "halted" : "complete";
  const kind = s.dryRun ? "dry run" : "run";
  const slices = s.merged.length ? s.merged.map((n) => `#${n}`).join(", ") : "(none)";
  const lines = [
    `══ implement-spec #${s.spec}: ${kind} ${state} ══`,
    `spec branch : ${s.specBranch}`,
    `slices ${s.dryRun ? "previewed" : "merged"} : ${slices}`,
  ];
  if (s.halted) lines.push(`halted at #${s.halted.slice}: ${s.halted.reason}`);
  // A halted run keeps `agent:local`, so the block that says the run stopped also
  // says the spec is still marked and what clears it — the developer reading the
  // summary should not have to find the line the loop printed above it.
  if (s.markerKept) {
    lines.push(
      `marker : \`${LOCAL_RUN_LABEL}\` kept on #${s.spec} — CI advance stands down until you remove it`,
    );
  }
  if (s.ceiling) lines.push(formatCeilingConsumption(s.ceiling));
  if (s.finalPrOpened) lines.push(`final PR : opened for ${s.specBranch}`);
  else if (!s.dryRun && !s.halted) lines.push("final PR : (none opened)");
  if (s.runLog) lines.push(`run log : ${s.runLog}`);
  return lines.join("\n");
}
