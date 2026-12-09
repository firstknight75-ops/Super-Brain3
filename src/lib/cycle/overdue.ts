import type { DatabaseSync } from "node:sqlite";
import type { AppUser } from "@/lib/dcb/types";
import type { OverdueNotice, Role } from "./domain";

/** تنبيه عند تجاوز الموعد بيوم، وتصعيد أول بعد يومين، وتصعيد نهائي بعد ٧ أيام. */
export const overdueEscalationDays = { notice: 1, first: 2, final: 7 } as const;
export const overdueLevelLabels: Record<1 | 2 | 3, string> = { 1: "تنبيه", 2: "تصعيد أول", 3: "تصعيد نهائي" };

export function overdueLevel(daysLate: number): 1 | 2 | 3 {
  if (daysLate >= overdueEscalationDays.final) return 3;
  if (daysLate >= overdueEscalationDays.first) return 2;
  return 1;
}

type LateTask = { caseId: string; seq: number; role: Role; owner: string; ownerId: string | null; action: string; due: string };

function daysBetween(from: string, to: string) {
  return Math.max(0, Math.floor((Date.parse(to) - Date.parse(from)) / 86400000));
}

function permissions(user: AppUser) {
  return (user as AppUser & { permissions?: string[] }).permissions ?? [];
}

/** The assigned account, or the active holders of the task's role when no account is named. */
function assigneeOf(task: LateTask, accounts: AppUser[]) {
  const active = accounts.filter(user => user.active);
  const direct = (task.ownerId && active.find(user => user.id === task.ownerId)) ||
    active.find(user => user.username.toLowerCase() === task.owner.trim().toLowerCase());
  if (direct) return direct.id;
  const role = task.role === "operations" || task.role === "marketing" ? "commercial" : task.role;
  return active.filter(user => user.role === role && permissions(user).includes("tasks"))
    .map(user => user.id).sort()[0] ?? "";
}

/**
 * The escalation owner is the accountability holder of the linked work when the
 * case is bound to governance, otherwise the owner's account. Escalation is
 * addressed only when the task actually escalates, never on the first notice.
 */
function escalationOwners(d: DatabaseSync, task: LateTask, accounts: AppUser[], today: string) {
  const active = accounts.filter(user => user.active);
  const holders = d.prepare(`SELECT DISTINCT h.user_id AS id FROM raid_owner o
    JOIN role_holder h ON h.role_id = o.role_id
    WHERE o.scope = 'action_completion' AND h.starts <= ? AND h.ends >= ? AND o.node_id IN (
      SELECT kr_id FROM funded_impact_share WHERE case_id = ?
      UNION
      SELECT i.node_id FROM raid_source s JOIN raid_item i ON i.id = s.item_id WHERE s.case_id = ?
    )`).all(today, today, task.caseId, task.caseId).map(row => String(row.id));
  const held = active.filter(user => holders.includes(user.id)).map(user => user.id);
  if (held.length) return held.sort();
  return active.filter(user => user.role === "gm" && permissions(user).includes("approvals"))
    .map(user => user.id).sort();
}

function syncRecipients(d: DatabaseSync, notificationId: string, kind: "assignee" | "escalation", ids: string[]) {
  const desired = [...new Set(ids)].sort();
  const existing = d.prepare("SELECT account_id AS id FROM notification_recipients WHERE notification_id = ? AND kind = ? ORDER BY account_id")
    .all(notificationId, kind).map(row => String(row.id));
  if (existing.length === desired.length && existing.every((id, index) => id === desired[index])) return;
  d.prepare("DELETE FROM notification_recipients WHERE notification_id = ? AND kind = ?").run(notificationId, kind);
  const insert = d.prepare("INSERT OR IGNORE INTO notification_recipients(notification_id, account_id, kind) VALUES (?, ?, ?)");
  for (const id of desired) insert.run(notificationId, id, kind);
}

/**
 * Each overdue task keeps exactly one notification row: the unique key
 * (case_id, task_seq) is the duplicate guard, so re-reading the state, retrying
 * the sweep or sweeping concurrently never appends another notice. Escalations
 * are written to the immutable decision log with a deterministic event id, so a
 * replay of the same level cannot log twice either. Recipients are refreshed on
 * every sweep, so a reassignment moves the notice to the new account.
 */
export function sweepOverdue(d: DatabaseSync, today: string, at = new Date().toISOString(), accounts: AppUser[] = []) {
  const late = d.prepare(`SELECT t.case_id AS caseId, t.seq, t.role, t.owner, t.ownerId, t.action, t.due
    FROM case_tasks t JOIN cases c ON c.id = t.case_id
    WHERE c.stage IN ('assigned','impact') AND t.proof IS NULL AND t.completedAt IS NULL AND t.due < ?
    ORDER BY t.case_id, t.seq`).all(today) as unknown as LateTask[];
  const insert = d.prepare(`INSERT INTO task_notifications
    (id, case_id, task_seq, role, owner, action, due, days_late, level, assignee_id, created_at, escalated_at)
    VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?) ON CONFLICT(case_id, task_seq) DO NOTHING`);
  const find = d.prepare("SELECT level FROM task_notifications WHERE case_id = ? AND task_seq = ?");
  const refresh = d.prepare(`UPDATE task_notifications SET role = ?, owner = ?, action = ?, due = ?, days_late = ?,
    assignee_id = ?, resolved_at = NULL WHERE case_id = ? AND task_seq = ?`);
  const raise = d.prepare(`UPDATE task_notifications SET level = ?, days_late = ?, assignee_id = ?, escalated_at = ?,
    resolved_at = NULL WHERE case_id = ? AND task_seq = ?`);
  let created = 0, escalated = 0;
  for (const task of late) {
    const daysLate = daysBetween(task.due, today);
    const level = overdueLevel(daysLate);
    const assignee = assigneeOf(task, accounts);
    const owners = level > 1 ? escalationOwners(d, task, accounts, today) : [];
    const id = `task-overdue:${task.caseId}:${task.seq}`;
    const prior = find.get(task.caseId, task.seq);
    if (!prior) {
      const result = insert.run(id, task.caseId, task.seq, task.role, task.owner, task.action, task.due,
        daysLate, level, assignee || null, at, level > 1 ? at : null);
      if (!result.changes) continue;
      created++;
      if (level > 1) { logEscalation(d, task, level, daysLate, at); escalated++; }
    } else {
      refresh.run(task.role, task.owner, task.action, task.due, daysLate, assignee || null, task.caseId, task.seq);
      if (level > Number(prior.level)) {
        raise.run(level, daysLate, assignee || null, at, task.caseId, task.seq);
        logEscalation(d, task, level, daysLate, at);
        escalated++;
      }
    }
    syncRecipients(d, id, "assignee", assignee ? [assignee] : []);
    syncRecipients(d, id, "escalation", owners);
  }
  // A task that received its proof, or whose case left execution, stops being overdue.
  d.prepare(`UPDATE task_notifications SET resolved_at = ?
    WHERE resolved_at IS NULL AND NOT EXISTS (
      SELECT 1 FROM case_tasks t JOIN cases c ON c.id = t.case_id
      WHERE t.case_id = task_notifications.case_id AND t.seq = task_notifications.task_seq
        AND c.stage IN ('assigned','impact') AND t.proof IS NULL AND t.completedAt IS NULL AND t.due < ?
    )`).run(at, today);
  return { created, escalated };
}

function logEscalation(d: DatabaseSync, task: LateTask, level: 1 | 2 | 3, daysLate: number, at: string) {
  d.prepare(`INSERT INTO decision_log(case_id, seq, action, actor, at, note, actor_id, payload_hash, event_id)
    SELECT ?, COALESCE(MAX(seq), 0) + 1, ?, ?, ?, ?, NULL, NULL, ? FROM decision_log WHERE case_id = ?
    ON CONFLICT(event_id) DO NOTHING`).run(task.caseId, "تصعيد مهمة متأخرة", "النظام", at,
    `${overdueLevelLabels[level]}: ${task.owner} · ${task.action} — الموعد ${task.due}، متأخرة ${daysLate} يومًا.`,
    `task-overdue:${task.caseId}:${task.seq}:${level}`, task.caseId);
}

export function overdueNotices(d: DatabaseSync): OverdueNotice[] {
  const recipients = new Map<string, string[]>();
  for (const row of d.prepare("SELECT notification_id AS id, account_id AS account FROM notification_recipients").all()) {
    const list = recipients.get(String(row.id)) ?? [];
    list.push(String(row.account));
    recipients.set(String(row.id), list);
  }
  return (d.prepare(`SELECT n.id, n.case_id AS caseId, n.task_seq AS taskSeq, n.role, n.owner, n.action, n.due,
      n.days_late AS daysLate, n.level, n.created_at AS createdAt, n.escalated_at AS escalatedAt, c.title
    FROM task_notifications n JOIN cases c ON c.id = n.case_id
    WHERE n.resolved_at IS NULL
    ORDER BY n.level DESC, n.due, n.created_at`).all() as unknown as Record<string, unknown>[]).map(row => ({
      id: String(row.id), caseId: String(row.caseId), taskSeq: Number(row.taskSeq), role: row.role as Role,
      owner: String(row.owner), action: String(row.action), due: String(row.due),
      daysLate: Number(row.daysLate), level: Number(row.level) as 1 | 2 | 3,
      createdAt: String(row.createdAt), escalatedAt: row.escalatedAt ? String(row.escalatedAt) : undefined,
      recipientIds: recipients.get(String(row.id)) ?? [], title: String(row.title),
    }));
}
