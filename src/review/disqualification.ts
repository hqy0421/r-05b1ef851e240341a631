import { requireRule } from "../tournament/model.ts";
import type { Disqualification, State, Stage } from "../tournament/model.ts";
import { label } from "../evidence/timing.ts";

/** Active post-race rulings for a stage, keyed by entrant. */
export function activeRulings(state: State, stageId: string): Map<string, Disqualification> {
  const rulings = new Map<string, Disqualification>();
  for (const item of state.disqualifications ?? []) {
    if (item.stage !== stageId || item.reinstated) continue;
    rulings.set(item.entrant, item);
  }
  return rulings;
}

export function disqualifyEntrant(state: State, stage: Stage, input: Record<string, unknown>, actor: string) {
  requireRule(stage.state !== "scheduled", "Rulings require a recorded starter");
  const entrant = label(input.entrant, "Entrant");
  requireRule(stage.starters.includes(entrant), "Entrant did not start this stage");
  requireRule(!activeRulings(state, stage.rule.id).has(entrant), "Entrant is already disqualified");
  const reason = label(input.reason, "Disqualification reason", 500);
  const ruling: Disqualification = {
    id: `D${state.version + 1}`,
    stage: stage.rule.id,
    entrant,
    reason,
    by: actor,
    version: state.version + 1,
  };
  (state.disqualifications ??= []).push(ruling);
  return ruling;
}

export function reinstateEntrant(state: State, stage: Stage, input: Record<string, unknown>, actor: string) {
  const id = label(input.id, "Disqualification");
  const ruling = state.disqualifications.find((item) =>
    item.id === id && item.stage === stage.rule.id);
  requireRule(ruling, "Unknown disqualification", 404);
  requireRule(!ruling.reinstated, "Disqualification was already withdrawn");
  const reason = label(input.reason, "Reinstatement reason", 500);
  ruling.reinstated = { by: actor, reason, version: state.version + 1 };
  return ruling;
}

export type RulingTrailRow = {
  ruling: Disqualification;
  active: boolean;
  carriedEditions: number[];
};

export function disqualificationTrail(state: State, stageId: string, options: {
  entrant?: string;
  status?: "active" | "withdrawn";
} = {}) {
  const stage = state.stages.find((item) => item.rule.id === stageId);
  requireRule(stage, "Unknown stage", 404);
  const rows: RulingTrailRow[] = state.disqualifications
    .filter((item) => item.stage === stageId && (!options.entrant || item.entrant === options.entrant))
    .map((ruling) => ({
      ruling,
      active: !ruling.reinstated,
      carriedEditions: stage.history
        .filter((edition) => edition.rows.some((row) =>
          row.entrant === ruling.entrant && row.disqualificationId === ruling.id))
        .map((edition) => edition.number),
    }));
  const visible = options.status
    ? rows.filter((row) => (options.status === "active" ? row.active : !row.active))
    : rows;
  return {
    stage: stageId,
    version: state.version,
    rows: visible,
    counts: {
      active: rows.filter((row) => row.active).length,
      withdrawn: rows.filter((row) => !row.active).length,
    },
  };
}
