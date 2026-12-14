import { NextRequest, NextResponse } from 'next/server';
import { supabaseAdmin } from '@/lib/supabase-admin';
import {
  sendEmail,
  weeklyReportEmailHtml,
  type WeeklyTargetRow,
  type WeeklyPipelineStage,
  type WeeklyBlocker,
} from '@/lib/email';
import {
  computeTargetStatus,
  aggregateScopeData,
  type TargetRow,
  type RawActivityRow,
} from '@/lib/target-engine';

const DASHBOARD_URL = 'https://finishpro-dev.vercel.app/login';

const PIPELINE_STAGES = [
  'Pre-Tiling',
  'Tiling',
  'Post Tiling',
  'Pre Paint Activities',
  '1st coat paint',
];

/**
 * GET /api/cron/weekly-report
 *
 * Sends a weekly management report email for each active project.
 * One email per project → TO all active management users, CC all active admins.
 *
 * Content:
 *  - Executive summary (on track / at risk / behind)
 *  - Monthly target pace with progress bars
 *  - Current blockers (delay reasons from non-completed activities)
 *
 * Protected by CRON_SECRET. Vercel Cron triggers every Tuesday 7 AM IST.
 */
export async function GET(req: NextRequest) {
  // ---- Auth ----
  const authHeader = req.headers.get('authorization');
  const cronSecret = process.env.CRON_SECRET;

  if (!cronSecret) {
    console.error('[cron/weekly-report] CRON_SECRET not configured');
    return NextResponse.json({ error: 'Server misconfigured' }, { status: 500 });
  }

  if (authHeader !== `Bearer ${cronSecret}`) {
    return NextResponse.json({ error: 'Unauthorized' }, { status: 401 });
  }

  try {
    // Test override: ?to=email@example.com sends only to that address
    const testEmail = req.nextUrl.searchParams.get('to');

    // 1. Fetch active management users (or use test override)
    let mgmtEmails: string[];

    if (testEmail) {
      mgmtEmails = [testEmail];
      console.log(`[cron/weekly-report] TEST MODE: sending to ${testEmail} only`);
    } else {
      const { data: mgmtUsers } = await supabaseAdmin
        .from('profiles')
        .select('email')
        .eq('role', 'management')
        .eq('is_active', true);

      mgmtEmails = (mgmtUsers || [])
        .map(u => u.email)
        .filter((e): e is string => !!e);
    }

    if (mgmtEmails.length === 0) {
      return NextResponse.json({ message: 'No active management users', sent: 0 });
    }

    // 1b. Fetch active admin users for CC
    let adminEmails: string[] = [];
    if (!testEmail) {
      const { data: adminUsers } = await supabaseAdmin
        .from('profiles')
        .select('email')
        .eq('role', 'admin')
        .eq('is_active', true);

      adminEmails = (adminUsers || [])
        .map(u => u.email)
        .filter((e): e is string => !!e);
    }

    // 2. Fetch all projects
    const { data: projects } = await supabaseAdmin
      .from('projects')
      .select('id, name')
      .order('name');

    if (!projects || projects.length === 0) {
      return NextResponse.json({ message: 'No projects found', sent: 0 });
    }

    // Week range label
    const now = new Date();
    const weekEnd = new Date(now);
    weekEnd.setDate(weekEnd.getDate() - 1); // yesterday (Sunday)
    const weekStart = new Date(weekEnd);
    weekStart.setDate(weekStart.getDate() - 6); // 7-day window

    const fmt = (d: Date) => d.toLocaleDateString('en-GB', { day: 'numeric', month: 'short' });
    const weekRange = `Week of ${fmt(weekStart)} – ${fmt(weekEnd)} ${weekEnd.getFullYear()}`;

    let totalSent = 0;
    const results: { project: string; sent: boolean; targets: number; pipelineStages: number; blockers: number }[] = [];

    // 3. For each project, build and send the report
    for (const project of projects) {
      // 3a. Check if project has any activity data — skip empty projects
      const { count: activityCount } = await supabaseAdmin
        .from('activities')
        .select('id', { count: 'exact', head: true })
        .eq('project_id', project.id);

      if (!activityCount || activityCount === 0) {
        console.log(`[cron/weekly-report] ${project.name}: no activities, skipping`);
        results.push({ project: project.name, sent: false, targets: 0, pipelineStages: 0, blockers: 0 });
        continue;
      }

      // 3b. Fetch targets
      const { data: rawTargets } = await supabaseAdmin
        .from('project_milestones')
        .select('*')
        .eq('project_id', project.id)
        .order('target_date', { ascending: true });

      const targetRows: WeeklyTargetRow[] = [];
      const completedThisWeek: WeeklyTargetRow[] = [];

      if (rawTargets && rawTargets.length > 0) {
        for (const target of rawTargets as TargetRow[]) {
          const activities = await fetchScopeActivities(
            project.id,
            target.stage,
            target.floor_from,
            target.floor_to,
            target.stage_gate,
          );
          const scopeData = aggregateScopeData(activities);
          const result = computeTargetStatus(target, scopeData, now);

          const isComplete = result.status === 'achieved' || result.status === 'delayed';

          if (isComplete) {
            const completionDate = scopeData.lastCompletionDate
              ? new Date(scopeData.lastCompletionDate)
              : null;
            const completedInWindow = completionDate && completionDate >= weekStart && completionDate <= weekEnd;

            if (completedInWindow) {
              completedThisWeek.push({
                stage: target.stage,
                stageGate: target.stage_gate || null,
                floorFrom: target.floor_from,
                floorTo: target.floor_to,
                totalFlats: result.totalFlats,
                completedFlats: result.completedFlats,
                progressPct: result.progressPct,
                activityPct: result.activityPct,
                daysRemaining: result.daysRemaining,
                status: result.status,
              });
            }
            // Completed before this week → skip entirely
            continue;
          }

          targetRows.push({
            stage: target.stage,
            stageGate: target.stage_gate || null,
            floorFrom: target.floor_from,
            floorTo: target.floor_to,
            totalFlats: result.totalFlats,
            completedFlats: result.completedFlats,
            progressPct: result.progressPct,
            activityPct: result.activityPct,
            daysRemaining: result.daysRemaining,
            status: result.status,
          });
        }
      }

      // 3b. Fetch pipeline data (per-stage flat completion + pending floors)
      const pipeline = await fetchPipelineData(project.id);

      // 3c. Fetch current blockers (exclude material store units)
      const storeKeys = await fetchActiveStoreKeys(project.id);
      const blockers = await fetchBlockers(project.id, storeKeys);

      // 3d. Build email
      const html = weeklyReportEmailHtml(
        project.name,
        weekRange,
        targetRows,
        pipeline,
        blockers,
        DASHBOARD_URL,
        completedThisWeek,
      );

      // 3e. Send (TO management, CC admins)
      const sent = await sendEmail({
        to: mgmtEmails,
        cc: adminEmails.length > 0 ? adminEmails : undefined,
        subject: `Finishing Pro Weekly — ${project.name} (${fmt(weekStart)} – ${fmt(weekEnd)})`,
        html,
      });

      if (sent) totalSent++;

      results.push({
        project: project.name,
        sent,
        targets: targetRows.length,
        pipelineStages: pipeline.length,
        blockers: blockers.length,
      });

      console.log(
        `[cron/weekly-report] ${project.name}: ${targetRows.length} targets, ${pipeline.length} pipeline stages, ${blockers.length} blockers, sent=${sent}`,
      );
    }

    return NextResponse.json({
      message: `Sent ${totalSent} of ${projects.length} project reports`,
      sent: totalSent,
      details: results,
    });
  } catch (err) {
    console.error('[cron/weekly-report] Unexpected error:', err);
    return NextResponse.json({ error: 'Internal error' }, { status: 500 });
  }
}

// ---- Helpers ----

/**
 * Fetch activity rows for a target's scope (stage + floor range).
 * Paginates to handle >1000 rows.
 */
async function fetchScopeActivities(
  projectId: string,
  stage: string,
  floorFrom: number,
  floorTo: number,
  stageGate?: string | null,
): Promise<RawActivityRow[]> {
  const PAGE = 1000;
  const all: RawActivityRow[] = [];
  let from = 0;

  while (true) {
    let query = supabaseAdmin
      .from('activities')
      .select('floor, flat_number, status, actual_end, delay_reason, stage_gate')
      .eq('project_id', projectId)
      .eq('stage', stage)
      .gte('floor', floorFrom)
      .lte('floor', floorTo)
      .neq('status', 'not_applicable');
    if (stageGate) query = query.eq('stage_gate', stageGate);
    const { data, error } = await query.range(from, from + PAGE - 1);

    if (error || !data || data.length === 0) break;
    all.push(...(data as RawActivityRow[]));
    if (data.length < PAGE) break;
    from += PAGE;
  }

  return all;
}

/**
 * Fetch floor:flat keys of currently active material store units.
 */
async function fetchActiveStoreKeys(projectId: string): Promise<Set<string>> {
  const { data } = await supabaseAdmin
    .from('unit_stores')
    .select('floor, flat_number')
    .eq('project_id', projectId)
    .is('unmarked_at', null);

  if (!data || data.length === 0) return new Set();
  return new Set(data.map(r => `${r.floor}:${r.flat_number}`));
}

/**
 * Fetch top 5 blockers: delay reasons from activities that are NOT completed.
 * Groups by reason, counts activities and distinct floors.
 * Excludes activities belonging to material store units.
 */
async function fetchBlockers(projectId: string, storeKeys: Set<string>): Promise<WeeklyBlocker[]> {
  const PAGE = 1000;
  const all: { delay_reason: string; floor: number; flat_number: number }[] = [];
  let from = 0;

  while (true) {
    const { data, error } = await supabaseAdmin
      .from('activities')
      .select('delay_reason, floor, flat_number')
      .eq('project_id', projectId)
      .not('delay_reason', 'is', null)
      .neq('delay_reason', '')
      .not('status', 'in', '("completed","completed_delayed")')
      .range(from, from + PAGE - 1);

    if (error || !data || data.length === 0) break;
    all.push(...(data as { delay_reason: string; floor: number; flat_number: number }[]));
    if (data.length < PAGE) break;
    from += PAGE;
  }

  // Filter out generic dependency statuses — these are normal pipeline flow,
  // not actionable blockers for management
  const DEPENDENCY_REASONS = new Set(['Previous Activity Pending']);

  // Group by reason (only real blockers, excluding store units)
  const grouped = new Map<string, { count: number; floors: Set<number> }>();
  for (const row of all) {
    if (storeKeys.has(`${row.floor}:${row.flat_number}`)) continue;
    const reason = row.delay_reason.trim();
    if (!reason || DEPENDENCY_REASONS.has(reason)) continue;
    const entry = grouped.get(reason) || { count: 0, floors: new Set() };
    entry.count++;
    entry.floors.add(row.floor);
    grouped.set(reason, entry);
  }

  return [...grouped.entries()]
    .map(([reason, { count, floors }]) => ({
      reason,
      activityCount: count,
      floorCount: floors.size,
      floors: [...floors],
    }))
    .sort((a, b) => b.activityCount - a.activityCount)
    .slice(0, 5);
}

/**
 * Fetch pipeline data: per-stage flat completion counts and pending floors.
 *
 * A flat is "completed" for a stage when ALL its activities for that stage
 * are completed or completed_delayed (matching floor-rollup.ts logic).
 * A floor is "pending" when at least one flat on that floor is not completed.
 */
async function fetchPipelineData(projectId: string): Promise<WeeklyPipelineStage[]> {
  const stages: WeeklyPipelineStage[] = [];
  let maxDrop = 0;
  let bottleneckIdx = -1;

  for (let si = 0; si < PIPELINE_STAGES.length; si++) {
    const stage = PIPELINE_STAGES[si];

    // Fetch all non-NA activities for this stage
    const PAGE = 1000;
    const all: { floor: number; flat_number: number; status: string | null }[] = [];
    let from = 0;

    while (true) {
      const { data, error } = await supabaseAdmin
        .from('activities')
        .select('floor, flat_number, status')
        .eq('project_id', projectId)
        .eq('stage', stage)
        .neq('status', 'not_applicable')
        .range(from, from + PAGE - 1);

      if (error || !data || data.length === 0) break;
      all.push(...data);
      if (data.length < PAGE) break;
      from += PAGE;
    }

    // Group by flat (floor:flat_number) — a flat is completed when ALL activities are done
    const flatMap = new Map<string, { floor: number; allCompleted: boolean }>();
    for (const row of all) {
      const key = `${row.floor}:${row.flat_number}`;
      const entry = flatMap.get(key) || { floor: row.floor, allCompleted: true };
      if (row.status !== 'completed' && row.status !== 'completed_delayed') {
        entry.allCompleted = false;
      }
      flatMap.set(key, entry);
    }

    const totalFlats = flatMap.size;
    let completedFlats = 0;
    const pendingFloorSet = new Set<number>();

    for (const [, info] of flatMap) {
      if (info.allCompleted) {
        completedFlats++;
      } else {
        pendingFloorSet.add(info.floor);
      }
    }

    const pct = totalFlats > 0 ? Math.round((completedFlats / totalFlats) * 100) : 0;

    stages.push({
      stage,
      completedFlats,
      totalFlats,
      pct,
      pendingFloors: [...pendingFloorSet].sort((a, b) => a - b),
      isBottleneck: false, // set below
    });

    // Detect bottleneck: largest sequential drop-off
    if (si > 0) {
      const drop = stages[si - 1].completedFlats - completedFlats;
      if (drop > maxDrop) {
        maxDrop = drop;
        bottleneckIdx = si;
      }
    }
  }

  // Mark bottleneck stage
  if (bottleneckIdx >= 0 && maxDrop > 0) {
    stages[bottleneckIdx].isBottleneck = true;
  }

  return stages;
}
