import { readPersonalProfile } from './personalProfile.mjs'
import { projectWeeklyAudit } from './weeklyMentor.mjs'

const nonnegative = value => Number.isSafeInteger(value) && value >= 0 ? value : null
const good = value => ['observed','partial'].includes(value)
const goalLabel = value => typeof value === 'string' && value.length > 0 && value.isWellFormed() &&
  !/[\u0000-\u001f\u007f]/.test(value) ? value : null

function focusObservation(focus) {
  const known = focus.status === 'observed'
  const totals = known ? focus.history_totals_ms : null
  const detail = focus.attention?.status === 'observed' ? focus.attention : null
  return {
    id:'focus_categories', axis:'work_style', source:'focus', period:'weekly', unit:'ms',
    status:known && !detail?'partial':focus.status,
    facts:{
      earnMs:nonnegative(totals?.earn), neutralMs:nonnegative(totals?.neutral),
      spendMs:nonnegative(totals?.spend), unclassifiedMs:known?nonnegative(detail?.unclassified_ms):null,
      scope:'economic_categories_not_attendance',
    },
    links:[],
  }
}

function timerObservation(timer) {
  return {
    id:'work_timer_closed', axis:'routine', source:'work_timer', period:'weekly', unit:'s',
    status:timer.status,
    facts:{
      confirmedSeconds:good(timer.status)&&timer.closed_interval_count>0?nonnegative(timer.confirmed_seconds):null,
      closedIntervals:nonnegative(timer.closed_interval_count),
      excludedIntervals:nonnegative(timer.excluded_active_or_interrupted),
      invalidRecords:nonnegative(timer.invalid_record_count),
      scope:'confirmed_closed_intervals_only',
    },
    links:[],
  }
}

function goalsObservation(pyxis, knowledge) {
  const goals=knowledge?.goals
  const completions=knowledge?.completions
  const linksAvailable=good(goals?.status)
  const completionsAvailable=good(completions?.status)
  const goalCount=(linksAvailable?nonnegative(goals.count):null)??nonnegative(pyxis.current_goals?.count)
  const linkedCompletions=linksAvailable&&completionsAvailable?nonnegative(goals.linkedCompletions):null
  const entries=linksAvailable?goals.items.flatMap(entry=>{
    const label=goalLabel(entry.title)
    if (!label) return []
    const linked=nonnegative(entry.linked)
    const completed=completionsAvailable?nonnegative(entry.movements.completed):null
    return [{
      label, linkedTasks:linked, linkedCompletions:completed,
      status:linked===null?'unavailable':completed===null||entry.movements.status!=='observed'?'partial':'observed',
    }]
  }):[]
  const available=goalCount!==null||linkedCompletions!==null||entries.some(row=>row.status!=='unavailable')
  const status=!available?'unavailable':
    goals?.status==='observed'&&goalCount!==null&&completions?.status==='observed'&&linkedCompletions!==null?'observed':'partial'
  return {
    id:'pyxis_goal_links', axis:'goals', source:'pyxis', period:'current_links', unit:'count', status,
    facts:{
      goalCount, linkedCompletions,
      excludedLaterGoalChange:linksAvailable&&completionsAvailable?nonnegative(goals.excludedLaterGoalChange):null,
      goals:entries, scope:'links_at_observation_not_historical_progress',
    },
    links:available&&linksAvailable&&goals.url?[{label:'Objetivos e progresso no Pyxis',url:goals.url}]:[],
  }
}

function vaultObservation(vault) {
  const visible = good(vault.status)
  return {
    id:'vault_notes', source:'vault', period:'weekly', unit:'count',
    status:visible?vault.status:'unavailable',
    facts:{
      createdCount:visible?vault.created:null,
      modifiedCount:visible?vault.modified:null,
      themeStatus:visible?vault.themes.status:'unavailable',
      themes:visible?vault.themes.items:[],
      notes:visible?vault.items.filter(note=>note.created||note.modified):[],
    },
    links:[],
  }
}

function projectAuditInput(raw) {
  // Reuse the cached Auditor projection. Vault titles, explicit descriptions
  // and links are local UI metadata here, never context for the model.
  const {pyxis,vault}=raw?.knowledge??{}
  return projectWeeklyAudit({
    version:raw?.version, window:raw?.window, sources:raw?.sources, observation:raw?.observation,
    ...(pyxis||vault ? {knowledge:{
      ...(vault ? {vault} : {}),
      ...(pyxis ? {pyxis:{
        current_goal_task_links:pyxis.current_goal_task_links,
        task_completion_evidence:{status:pyxis.task_completion_evidence?.status},
      }} : {}),
    }} : {}),
  })
}

export function projectPersonalProfileEvidence(profile, raw) {
  const report=projectAuditInput(raw)
  const hypotheses=profile.axes.filter(axis => axis.source==='inferred'&&typeof axis.text==='string').map(axis=>({
    axis:axis.id, revision:axis.revision, text:axis.text, evidence:axis.evidence,
    updatedAt:axis.updatedAt, evidenceStatus:axis.evidence.length?'local_labels':'unavailable',
  }))
  const observations=report?[
    focusObservation(report.sources.focus), timerObservation(report.sources.work_timer),
    goalsObservation(report.sources.pyxis,report.knowledge),
    ...(raw?.knowledge?.vault&&report.knowledge?.vault?[vaultObservation(report.knowledge.vault)]:[]),
  ]:[]
  const coverage={observed:0,partial:0,unavailable:report?0:3}
  for (const row of observations) {
    // No activity/no closed intervals says nothing about duration or traits.
    ++coverage[row.status==='observed'?'observed':row.status==='partial'?'partial':'unavailable']
  }
  const windowCount=coverage.observed+coverage.partial>0?1:0
  const status=windowCount===0?'unavailable':report.observation?.mode==='previous'?'previous':
    report.observation&&coverage.observed===observations.length?'observed':'partial'
  return {
    ...profile,
    evidence:{
      status, coverage, windowCount, checkedAt:report?.observation?.checked_at??null,
      window:report?{
        from:report.window.from_inclusive,to:report.window.to_exclusive,zone:report.window.zone,
      }:null,
      observations, hypotheses,
    },
  }
}

export async function readPersonalProfileEvidence({dbPath,readWeeklyAudit}) {
  let raw = null
  if (typeof readWeeklyAudit==='function') {
    try { raw=await readWeeklyAudit() }
    catch { /* Keep the local profile usable when weekly evidence is unavailable. */ }
  }
  // Snapshot active revisions after the collector returns: a correction made
  // while evidence was loading must not arrive looking like an active hypothesis.
  return projectPersonalProfileEvidence(readPersonalProfile({dbPath}),raw)
}
