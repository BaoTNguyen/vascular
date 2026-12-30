const STATUS_LABELS: Record<string, string> = {
  pre_land: 'Before merge',
  mid: 'In progress',
  awaiting_approval: 'Needs your call',
  awaiting_review: 'Ready for review',
  needs_review: 'Needs review',
  running: 'Working',
  queued: 'Queued',
  completed: 'Done',
  passed: 'Passed',
  pass: 'Passed',
  failed: 'Needs attention',
  fail: 'Needs attention',
  error: 'Needs attention',
  stalled: 'Paused',
  blocked: 'Waiting',
  pending: 'Pending',
  open: 'Open',
  resolved: 'Decided',
  declined: 'Declined',
  put_off: 'Put aside',
  accepted: 'Accepted',
  superseded: 'Superseded',
};

const SCOPE_LABELS: Record<string, string> = {
  per_task: 'This task only',
  until_quota_reset: 'Until quota resets',
  until_task_ships: 'Until task ships',
  permanent: 'Always',
  global: 'All projects',
  project: 'This project',
  task: 'Single task',
};

const ROLE_LABELS: Record<string, string> = {
  builder: 'Builder',
  reviewer: 'Reviewer',
  verifier: 'Verifier',
  refactor: 'Refactor',
  planner: 'Planner',
  chief: 'Chief of Staff',
};

function fallbackTitle(raw: string): string {
  return raw
    .replace(/[_-]+/g, ' ')
    .trim()
    .replace(/^\w/, (c) => c.toUpperCase());
}

export function vendorLabel(vendor?: string | null): string {
  const v = (vendor ?? '').trim().toLowerCase();
  if (v === 'claude-code' || v === 'claude') return 'Claude';
  if (v === 'codex' || v === 'openai') return 'Codex';
  if (v === 'agy' || v === 'antigravity') return 'Antigravity';
  if (v === 'local') return 'Local';
  return vendor ? vendor.charAt(0).toUpperCase() + vendor.slice(1) : 'Auto';
}

export function humanStatus(status?: string | null): string {
  if (!status) return 'Unknown';
  const key = status.toLowerCase().trim();
  return STATUS_LABELS[key] ?? fallbackTitle(status);
}

export function humanScope(scope?: string | null): string {
  if (!scope) return 'Always';
  const key = scope.toLowerCase().trim();
  return SCOPE_LABELS[key] ?? fallbackTitle(scope);
}

export function humanRole(role?: string | null): string {
  if (!role) return 'General';
  const key = role.toLowerCase().trim();
  return ROLE_LABELS[key] ?? fallbackTitle(role);
}

export function translateTerm(raw?: string | null): string {
  if (!raw) return '';
  const key = raw.toLowerCase().trim();
  return STATUS_LABELS[key] ?? SCOPE_LABELS[key] ?? ROLE_LABELS[key] ?? fallbackTitle(raw);
}
