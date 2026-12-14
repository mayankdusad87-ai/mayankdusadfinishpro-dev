/**
 * Target Achievement Engine — pure functions for computing target status.
 *
 * ZERO side-effects, ZERO DB calls. Takes data in, returns status out.
 * Every edge case is handled here so the UI never needs to think.
 *
 * Status definitions:
 *  - achieved:     100% done on/before target date
 *  - delayed:      100% done but AFTER target date
 *  - missed:       target date passed, < 100% done
 *  - on_track:     target date in future, pace is healthy (velocity proves it)
 *  - at_risk:      target date in future, pace too slow to finish on time
 *  - not_started:  0% progress, < 15% time elapsed — work hasn't begun yet
 *  - behind:       0% progress, > 30% time elapsed — no work and time is running out
 */

// ---- Types ----

export type TargetStatus = 'achieved' | 'delayed' | 'missed' | 'on_track' | 'at_risk' | 'not_started' | 'behind';

export interface TargetRow {
  id: string;
  project_id: string;
  stage: string;
  stage_gate: string | null;
  floor_from: number;
  floor_to: number;
  target_date: string;     // ISO date, e.g. '2026-09-15'
  created_by: string | null;
  created_at: string;
  updated_at: string;
  notes: string | null;
  title: string;
}

/** Flat-level status counts for a target's scope */
export interface StatusBreakdown {
  notStarted: number;
  inProgress: number;
  completed: number;
  onHold: number;
}

/** Sub-detail for "Previous Activity Pending" — what the supervisor typed */
export interface RemarkDetail {
  remark: string;
  count: number;
}

/** Aggregated flat-level data for a single target's scope */
export interface TargetScopeData {
  totalFlats: number;          // distinct (floor, flat_number) combos
  completedFlats: number;      // flats where ALL activities are completed
  lastCompletionDate: string | null;  // latest actual_end across completed activities
  delayReasons: { reason: string; count: number; remarkDetails?: RemarkDetail[] }[];  // top 3 reasons
  statusBreakdown: StatusBreakdown;  // flat-level status counts
  activityPct: number;         // 0-100 — activity-level completion % (more granular than flat-level)
  onHoldStageGates: string[];  // distinct stage_gate names that are on hold
}

/** Computed result for one target */
export interface TargetAchievementResult {
  id: string;
  stage: string;
  stageGate: string | null;
  floorFrom: number;
  floorTo: number;
  targetDate: string;
  notes: string | null;
  // Computed
  totalFlats: number;
  completedFlats: number;
  progressPct: number;         // 0-100 integer
  status: TargetStatus;
  daysRemaining: number;       // negative = overdue
  daysLate: number | null;     // only for 'delayed' status: how many days late
  delayReasons: { reason: string; count: number; remarkDetails?: RemarkDetail[] }[];
  statusBreakdown: StatusBreakdown;  // flat-level status counts
  activityPct: number;         // 0-100 — activity-level completion %
  onHoldStageGates: string[];  // distinct stage_gate names that are on hold
}

/** Summary across all targets for a project */
export interface TargetSummary {
  total: number;
  achieved: number;
  delayed: number;
  missed: number;
  onTrack: number;
  atRisk: number;
  notStarted: number;
  behind: number;
}

// ---- Core computation ----

/**
 * Compute status for a single target given its scope data.
 *
 * @param target  - The target definition (from DB)
 * @param scope   - Aggregated activity data for this target's stage+floor range
 * @param now     - Current date (injectable for testing)
 */
export function computeTargetStatus(
  target: TargetRow,
  scope: TargetScopeData,
  now: Date = new Date(),
): TargetAchievementResult {
  const today = stripTime(now);
  const targetDate = stripTime(new Date(target.target_date));
  const daysRemaining = diffDays(today, targetDate);

  const { totalFlats, completedFlats, lastCompletionDate, delayReasons, statusBreakdown, activityPct, onHoldStageGates } = scope;

  // Guard: no flats in scope → 0%
  const progressPct = totalFlats > 0
    ? Math.round((completedFlats / totalFlats) * 100)
    : 0;

  let status: TargetStatus;
  let daysLate: number | null = null;

  if (totalFlats === 0) {
    // No data for this scope — treat as at risk if future, missed if past
    status = daysRemaining >= 0 ? 'at_risk' : 'missed';
  } else if (completedFlats >= totalFlats) {
    // 100% complete — check if on time or late
    if (lastCompletionDate) {
      const completionDate = stripTime(new Date(lastCompletionDate));
      const diff = diffDays(targetDate, completionDate);
      if (diff <= 0) {
        // Finished on or before target date
        status = 'achieved';
      } else {
        // Finished after target date
        status = 'delayed';
        daysLate = diff;
      }
    } else {
      // All completed but no actual_end dates → assume achieved
      status = 'achieved';
    }
  } else if (daysRemaining < 0) {
    // Target date passed, not 100% complete
    status = 'missed';
  } else {
    // Target date in future, still in progress
    status = assessPace(completedFlats, totalFlats, daysRemaining, target);
  }

  return {
    id: target.id,
    stage: target.stage,
    stageGate: target.stage_gate || null,
    floorFrom: target.floor_from,
    floorTo: target.floor_to,
    targetDate: target.target_date,
    notes: target.notes,
    totalFlats,
    completedFlats,
    progressPct,
    status,
    daysRemaining,
    daysLate,
    delayReasons,
    statusBreakdown,
    activityPct,
    onHoldStageGates,
  };
}

/**
 * Assess if pace is "on_track" or "at_risk".
 *
 * Logic:
 *  1. Compute how many days have elapsed since the target was created
 *  2. Compute velocity = completedFlats / elapsed days
 *  3. If velocity > 0: project remaining days = remainingFlats / velocity
 *  4. If projected finish is before target date → on_track, else → at_risk
 *  5. Special case: velocity is 0 but >50% time remains → on_track (just started)
 *  6. Special case: <30% time left and <50% done → at_risk
 */
function assessPace(
  completedFlats: number,
  totalFlats: number,
  daysRemaining: number,
  target: TargetRow,
): TargetStatus {
  const created = stripTime(new Date(target.created_at));
  const targetDate = stripTime(new Date(target.target_date));
  const totalDuration = Math.max(1, diffDays(created, targetDate));
  const elapsed = totalDuration - daysRemaining;

  const progressRatio = completedFlats / totalFlats;
  const timeRatio = elapsed / totalDuration;  // 0 = just started, 1 = target date

  // No progress at all — escalate with time
  if (completedFlats === 0) {
    if (timeRatio < 0.15) return 'not_started';   // < 15% time: work hasn't begun
    if (timeRatio < 0.30) return 'at_risk';        // 15–30% time: should've started by now
    return 'behind';                                // > 30% time: no work, time running out
  }

  // Velocity-based projection
  const velocity = elapsed > 0 ? completedFlats / elapsed : 0;
  if (velocity > 0) {
    const remainingFlats = totalFlats - completedFlats;
    const daysNeeded = remainingFlats / velocity;
    // Buffer: need to finish with at least 0 days to spare
    if (daysNeeded <= daysRemaining) return 'on_track';
    return 'at_risk';
  }

  // Edge case: velocity is 0 (elapsed = 0 but some flats done — same-day creation)
  // If progress > 50%, probably on track
  if (progressRatio >= 0.5) return 'on_track';

  // Fallback: less than 50% done, can't compute velocity
  return 'at_risk';
}

/**
 * Compute summary counts across all target results.
 */
export function computeTargetSummary(results: TargetAchievementResult[]): TargetSummary {
  const summary: TargetSummary = {
    total: results.length,
    achieved: 0,
    delayed: 0,
    missed: 0,
    onTrack: 0,
    atRisk: 0,
    notStarted: 0,
    behind: 0,
  };

  for (const r of results) {
    switch (r.status) {
      case 'achieved': summary.achieved++; break;
      case 'delayed': summary.delayed++; break;
      case 'missed': summary.missed++; break;
      case 'on_track': summary.onTrack++; break;
      case 'at_risk': summary.atRisk++; break;
      case 'not_started': summary.notStarted++; break;
      case 'behind': summary.behind++; break;
    }
  }

  return summary;
}

// ---- Flat-level aggregation from raw activity rows ----

export interface RawActivityRow {
  floor: number;
  flat_number: number;
  status: string;
  actual_end: string | null;
  delay_reason: string | null;
  stage_gate?: string | null;
  remarks: string | null;
}

/**
 * Aggregate raw activity rows into TargetScopeData.
 *
 * A flat is "complete" when ALL its activities (for the given stage+floor range)
 * have status 'completed' or 'completed_delayed'.
 *
 * Excludes 'not_applicable' rows (they should already be filtered before calling).
 */
export function aggregateScopeData(rows: RawActivityRow[]): TargetScopeData {
  if (rows.length === 0) {
    return { totalFlats: 0, completedFlats: 0, lastCompletionDate: null, delayReasons: [], statusBreakdown: { notStarted: 0, inProgress: 0, completed: 0, onHold: 0 }, activityPct: 0, onHoldStageGates: [] };
  }

  const PREV_PENDING = 'Previous Activity Pending';

  // Group by flat key — track per-flat activity statuses + reasons
  const flatMap = new Map<string, {
    total: number;
    completed: number;
    inProgress: number;
    onHold: number;
    latestEnd: string | null;
    reasons: Map<string, number>; // reason → count of incomplete activities with this reason
    noReasonCount: number;        // incomplete activities with no reason
    prevPendingRemarks: string[]; // remarks for "Previous Activity Pending" activities
  }>();

  for (const row of rows) {
    const key = `${row.floor}-${row.flat_number}`;
    let entry = flatMap.get(key);
    if (!entry) {
      entry = { total: 0, completed: 0, inProgress: 0, onHold: 0, latestEnd: null, reasons: new Map(), noReasonCount: 0, prevPendingRemarks: [] };
      flatMap.set(key, entry);
    }

    entry.total++;

    const s = row.status;
    if (s === 'completed' || s === 'completed_delayed') {
      entry.completed++;
      if (row.actual_end) {
        if (!entry.latestEnd || row.actual_end > entry.latestEnd) {
          entry.latestEnd = row.actual_end;
        }
      }
    } else {
      if (s === 'in_progress' || s === 'in_progress_delayed') {
        entry.inProgress++;
      } else if (s === 'on_hold') {
        entry.onHold++;
      }
      // Track delay reason for incomplete activities
      const reason = row.delay_reason?.trim();
      if (reason) {
        entry.reasons.set(reason, (entry.reasons.get(reason) || 0) + 1);
        // Collect remarks for "Previous Activity Pending"
        if (reason === PREV_PENDING && row.remarks?.trim()) {
          entry.prevPendingRemarks.push(row.remarks.trim());
        }
      } else {
        entry.noReasonCount++;
      }
    }
  }

  let totalFlats = 0;
  let completedFlats = 0;
  let lastCompletionDate: string | null = null;

  // Flat-level status breakdown
  const statusBreakdown: StatusBreakdown = { notStarted: 0, inProgress: 0, completed: 0, onHold: 0 };

  for (const entry of flatMap.values()) {
    totalFlats++;

    if (entry.completed === entry.total) {
      // ALL activities completed → flat is "completed"
      completedFlats++;
      statusBreakdown.completed++;
      if (entry.latestEnd) {
        if (!lastCompletionDate || entry.latestEnd > lastCompletionDate) {
          lastCompletionDate = entry.latestEnd;
        }
      }
    } else if (entry.onHold > 0) {
      // ANY activity on hold → flat is "on hold"
      statusBreakdown.onHold++;
    } else if (entry.inProgress > 0) {
      // ANY activity in progress → flat is "in progress"
      statusBreakdown.inProgress++;
    } else {
      // All remaining activities are not started
      statusBreakdown.notStarted++;
    }
  }

  // Top delay reasons — flat level (each incomplete flat counted once under its dominant reason)
  const NO_REASON = 'No reason captured';
  const flatReasonCounts = new Map<string, number>();
  // Collect unique remarks per flat (not per activity) for "Previous Activity Pending"
  const remarkFlatCounts = new Map<string, number>();

  for (const entry of flatMap.values()) {
    // Skip completed flats
    if (entry.completed === entry.total) continue;

    if (entry.reasons.size === 0) {
      // No reasons on any incomplete activity → "No reason captured"
      flatReasonCounts.set(NO_REASON, (flatReasonCounts.get(NO_REASON) || 0) + 1);
    } else {
      // Pick dominant reason: most frequent across this flat's incomplete activities
      // Tie-break: prefer an explicit reason over no-reason
      let dominant = '';
      let maxCount = 0;
      for (const [r, c] of entry.reasons) {
        if (c > maxCount) { dominant = r; maxCount = c; }
      }
      flatReasonCounts.set(dominant, (flatReasonCounts.get(dominant) || 0) + 1);
      // If dominant is "Previous Activity Pending", count unique remarks at flat level
      if (dominant === PREV_PENDING) {
        const uniqueRemarks = new Set(entry.prevPendingRemarks);
        for (const remark of uniqueRemarks) {
          remarkFlatCounts.set(remark, (remarkFlatCounts.get(remark) || 0) + 1);
        }
      }
    }
  }

  // Build remark details for "Previous Activity Pending" — flat-level counts
  const remarkCounts = remarkFlatCounts;
  const prevRemarkDetails: RemarkDetail[] = [...remarkCounts.entries()]
    .map(([remark, count]) => ({ remark, count }))
    .sort((a, b) => b.count - a.count)
    .slice(0, 5); // top 5 blocking remarks

  const delayReasons = [...flatReasonCounts.entries()]
    .map(([reason, count]) => ({
      reason,
      count,
      ...(reason === PREV_PENDING && prevRemarkDetails.length > 0
        ? { remarkDetails: prevRemarkDetails }
        : {}),
    }))
    .sort((a, b) => {
      // "No reason captured" always last
      if (a.reason === NO_REASON && b.reason !== NO_REASON) return 1;
      if (b.reason === NO_REASON && a.reason !== NO_REASON) return -1;
      return b.count - a.count;
    })
    .slice(0, 3);

  // Activity-level completion % (more granular than flat-level)
  let totalActivities = 0;
  let completedActivities = 0;
  const onHoldGateSet = new Set<string>();

  for (const row of rows) {
    totalActivities++;
    const s = row.status;
    if (s === 'completed' || s === 'completed_delayed') {
      completedActivities++;
    } else if (s === 'on_hold' && row.stage_gate) {
      onHoldGateSet.add(row.stage_gate);
    }
  }

  const activityPct = totalActivities > 0
    ? Math.round((completedActivities / totalActivities) * 100)
    : 0;
  const onHoldStageGates = [...onHoldGateSet].sort();

  return { totalFlats, completedFlats, lastCompletionDate, delayReasons, statusBreakdown, activityPct, onHoldStageGates };
}

// ---- Helpers ----

/** Strip time from a Date, return midnight copy */
function stripTime(d: Date): Date {
  const copy = new Date(d);
  copy.setHours(0, 0, 0, 0);
  return copy;
}

/** Positive = b is after a. Days between two dates. */
function diffDays(a: Date, b: Date): number {
  return Math.round((b.getTime() - a.getTime()) / 86_400_000);
}

// ---- Display helpers (for UI) ----

export const TARGET_STATUS_CONFIG: Record<TargetStatus, {
  label: string;
  bg: string;
  text: string;
  dot: string;
  border: string;
}> = {
  achieved: {
    label: 'Achieved',
    bg: 'bg-emerald-50',
    text: 'text-emerald-700',
    dot: 'bg-emerald-500',
    border: 'border-emerald-200',
  },
  delayed: {
    label: 'Achieved (Delayed)',
    bg: 'bg-amber-50',
    text: 'text-amber-700',
    dot: 'bg-amber-500',
    border: 'border-amber-200',
  },
  missed: {
    label: 'Missed',
    bg: 'bg-red-50',
    text: 'text-red-700',
    dot: 'bg-red-500',
    border: 'border-red-200',
  },
  on_track: {
    label: 'On Track',
    bg: 'bg-green-50',
    text: 'text-green-700',
    dot: 'bg-green-500',
    border: 'border-green-200',
  },
  at_risk: {
    label: 'At Risk',
    bg: 'bg-orange-50',
    text: 'text-orange-700',
    dot: 'bg-orange-500',
    border: 'border-orange-200',
  },
  not_started: {
    label: 'Not Started',
    bg: 'bg-gray-50',
    text: 'text-gray-600',
    dot: 'bg-gray-400',
    border: 'border-gray-200',
  },
  behind: {
    label: 'Behind',
    bg: 'bg-red-50',
    text: 'text-red-700',
    dot: 'bg-red-500',
    border: 'border-red-200',
  },
};

/** Format floor range for display: "Floor 3" or "Floors 3–8" */
export function formatFloorRange(from: number, to: number): string {
  if (from === to) return `Floor ${from}`;
  return `Floors ${from}–${to}`;
}
