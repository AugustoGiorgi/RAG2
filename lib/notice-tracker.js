"use strict";

/**
 * notice-tracker.js — the firm's register of IRS and state notices, by client.
 *
 * The Notices tab analyzed a notice and drafted the response, then forgot it: nothing kept the
 * due date, who owned it, or whether it had been answered. This module holds the rules of the
 * register; server.js stores the records (data/notice_tracker.json, one list per firm), sends
 * the reminders and builds the Excel.
 *
 * Everything here is plain logic with no I/O, so it can be tested on its own.
 */

/**
 * Response windows printed on common IRS notices, in calendar days from the notice date. The
 * model reads the due date when the notice prints one; this table computes it when it does not,
 * and flags the notice when the two disagree. Only windows that are fixed for the notice type
 * are listed; anything else needs the printed date or a date set by hand.
 */
const RESPONSE_WINDOWS = [
  { pattern: /\bCP\s*-?\s*3219\s*A?\b|\bLetter\s*3219\b|notice\s+of\s+deficiency/i, days: 90, label: "Notice of Deficiency: 90 days to petition the Tax Court" },
  { pattern: /\bCP\s*-?\s*2000\b/i, days: 30, label: "CP2000: respond within 30 days of the notice date" },
  { pattern: /\bCP\s*-?\s*2501\b/i, days: 30, label: "CP2501: respond within 30 days of the notice date" },
  { pattern: /\bCP\s*-?\s*1[12]\b/i, days: 60, label: "CP11/CP12: 60 days to dispute the change" },
  { pattern: /\bCP\s*-?\s*14\b/i, days: 21, label: "CP14: pay within 21 days of the notice date" },
  { pattern: /\bLetter\s*525\b/i, days: 30, label: "Letter 525: respond within 30 days" },
  { pattern: /\bLetter\s*950\b/i, days: 30, label: "Letter 950: 30 days to appeal" },
  { pattern: /\bLT\s*-?\s*11\b|\bLetter\s*1058\b|\bCP\s*-?\s*90\b|\bCP\s*-?\s*297\b/i, days: 30, label: "Final notice of intent to levy: 30 days to request a hearing" },
];

/** Notices that mean money is about to be taken or a lien filed: always flagged urgent. */
const URGENT_NOTICE = /\bLT\s*-?\s*1[16]\b|\bLetter\s*(?:1058|3172|11)\b|\bCP\s*-?\s*(?:90|297|504|523)\b|\blevy\b|\blien\b/i;

const STATUSES = ["open", "waiting_client", "response_sent", "resolved"];
const ACTIVE_STATUSES = new Set(["open", "waiting_client"]);

/**
 * Client follow-ups follow the notice's urgency: the closer the due date, the more often. With
 * the defaults, more than 20 days left → every 5 days; 11 to 20 → every 3; 10 or less, or
 * overdue → every day. A notice with no due date uses the far pace.
 */
const DEFAULT_SETTINGS = Object.freeze({
  reminderDays: [15, 7, 3, 1],
  overdueEveryDays: 7,
  notifyAssignee: true,
  notifyFirmAdmins: true,
  followUpsEnabled: true,
  followUpFarDays: 20,
  followUpNearDays: 10,
  followUpEveryFar: 5,
  followUpEveryMid: 3,
  followUpEveryNear: 1,
});

const MONTHS = { jan: 1, feb: 2, mar: 3, apr: 4, may: 5, jun: 6, jul: 7, aug: 8, sep: 9, sept: 9, oct: 10, nov: 11, dec: 12 };
const DAY_MS = 24 * 60 * 60 * 1000;

const pad = (n) => String(n).padStart(2, "0");
const isoOf = (y, m, d) => `${y}-${pad(m)}-${pad(d)}`;

function validIso(y, m, d) {
  if (!(y >= 1990 && y <= 2100 && m >= 1 && m <= 12 && d >= 1 && d <= 31)) return "";
  const date = new Date(Date.UTC(y, m - 1, d));
  return date.getUTCMonth() === m - 1 && date.getUTCDate() === d ? isoOf(y, m, d) : "";
}

/** "2026-12-15", "12/15/2026", "December 15, 2026" or "15 Dec 2026" → "2026-12-15"; else "". */
function parseDate(value) {
  const text = String(value || "").trim();
  if (!text) return "";
  let m = text.match(/^(\d{4})-(\d{1,2})-(\d{1,2})/);
  if (m) return validIso(+m[1], +m[2], +m[3]);
  m = text.match(/\b(\d{1,2})\/(\d{1,2})\/(\d{4})\b/);
  if (m) return validIso(+m[3], +m[1], +m[2]);
  m = text.match(/\b([A-Za-z]{3,9})\.?\s+(\d{1,2}),?\s+(\d{4})\b/);
  if (m && MONTHS[m[1].slice(0, 4).toLowerCase()] !== undefined) return validIso(+m[3], MONTHS[m[1].slice(0, 4).toLowerCase()], +m[2]);
  if (m && MONTHS[m[1].slice(0, 3).toLowerCase()]) return validIso(+m[3], MONTHS[m[1].slice(0, 3).toLowerCase()], +m[2]);
  m = text.match(/\b(\d{1,2})\s+([A-Za-z]{3,9})\.?,?\s+(\d{4})\b/);
  if (m && MONTHS[m[2].slice(0, 3).toLowerCase()]) return validIso(+m[3], MONTHS[m[2].slice(0, 3).toLowerCase()], +m[1]);
  return "";
}

function addDays(iso, days) {
  const [y, m, d] = iso.split("-").map(Number);
  const date = new Date(Date.UTC(y, m - 1, d) + days * DAY_MS);
  return isoOf(date.getUTCFullYear(), date.getUTCMonth() + 1, date.getUTCDate());
}

/** Whole days from `fromIso` to `toIso` (negative when `toIso` is earlier). */
function daysBetween(fromIso, toIso) {
  const toUtc = (iso) => { const [y, m, d] = iso.split("-").map(Number); return Date.UTC(y, m - 1, d); };
  return Math.round((toUtc(toIso) - toUtc(fromIso)) / DAY_MS);
}

/** Today's date for a US tax firm, as "YYYY-MM-DD" (Eastern time, not the server's clock zone). */
function todayIso(now = new Date(), timeZone = "America/New_York") {
  const parts = Object.fromEntries(new Intl.DateTimeFormat("en-US", { timeZone, year: "numeric", month: "2-digit", day: "2-digit" })
    .formatToParts(now).map((part) => [part.type, part.value]));
  return `${parts.year}-${parts.month}-${parts.day}`;
}

function responseWindowFor(noticeType) {
  const text = String(noticeType || "");
  return RESPONSE_WINDOWS.find((rule) => rule.pattern.test(text)) || null;
}

/**
 * The due date of a notice and where it came from.
 *   printed  — the date the notice itself prints (read by the model).
 *   computed — notice date + the fixed window for that notice type.
 *   manual   — set by a person (handled by the caller).
 *   missing  — neither: the notice needs a date set by hand.
 * `check` explains a disagreement or a gap, for the preparer to confirm.
 */
function computeDueDate({ noticeType, noticeDate, printedDueDate } = {}) {
  const printed = parseDate(printedDueDate);
  const issued = parseDate(noticeDate);
  const rule = responseWindowFor(noticeType);
  const computed = rule && issued ? addDays(issued, rule.days) : "";
  if (printed) {
    const gap = computed ? Math.abs(daysBetween(printed, computed)) : 0;
    return {
      dueDate: printed,
      source: "printed",
      basis: "Date printed on the notice",
      check: gap > 3 ? `The notice prints ${printed}, but ${rule.label} from ${issued} gives ${computed}. Confirm the due date.` : "",
    };
  }
  if (computed) return { dueDate: computed, source: "computed", basis: `${rule.label} (notice dated ${issued})`, check: "" };
  return {
    dueDate: "",
    source: "missing",
    basis: "",
    check: issued
      ? "No due date is printed and this notice type has no fixed response window here. Set the due date by hand."
      : "No due date or notice date was found on the notice. Set the due date by hand.",
  };
}

function isUrgentNotice(noticeType, urgencyLevel) {
  return URGENT_NOTICE.test(String(noticeType || "")) || /^critical$/i.test(String(urgencyLevel || "").trim());
}

function normalizeSettings(input = {}) {
  const source = input && typeof input === "object" ? input : {};
  const days = (Array.isArray(source.reminderDays) ? source.reminderDays : String(source.reminderDays ?? "").split(/[,\s]+/))
    .map((value) => Math.round(Number(value)))
    .filter((value) => Number.isFinite(value) && value >= 1 && value <= 120);
  const unique = [...new Set(days)].sort((a, b) => b - a).slice(0, 6);
  const int = (value, min, max, fallback) => {
    const number = Math.round(Number(value));
    return Number.isFinite(number) && number >= min && number <= max ? number : fallback;
  };
  const bool = (value, fallback) => (typeof value === "boolean" ? value : fallback);
  const far = int(source.followUpFarDays, 2, 180, DEFAULT_SETTINGS.followUpFarDays);
  const near = Math.min(int(source.followUpNearDays, 1, 179, DEFAULT_SETTINGS.followUpNearDays), far - 1);
  return {
    reminderDays: source.reminderDays === undefined ? [...DEFAULT_SETTINGS.reminderDays] : unique,
    overdueEveryDays: int(source.overdueEveryDays, 0, 30, DEFAULT_SETTINGS.overdueEveryDays),
    notifyAssignee: bool(source.notifyAssignee, DEFAULT_SETTINGS.notifyAssignee),
    notifyFirmAdmins: bool(source.notifyFirmAdmins, DEFAULT_SETTINGS.notifyFirmAdmins),
    followUpsEnabled: bool(source.followUpsEnabled, DEFAULT_SETTINGS.followUpsEnabled),
    followUpFarDays: far,
    followUpNearDays: near,
    followUpEveryFar: int(source.followUpEveryFar, 1, 60, DEFAULT_SETTINGS.followUpEveryFar),
    followUpEveryMid: int(source.followUpEveryMid, 1, 60, DEFAULT_SETTINGS.followUpEveryMid),
    followUpEveryNear: int(source.followUpEveryNear, 1, 60, DEFAULT_SETTINGS.followUpEveryNear),
  };
}

// ---- client follow-ups --------------------------------------------------------------------

/** Days between follow-ups for a notice with `daysLeft` until its due date (NaN = no date). */
function followUpInterval(daysLeft, settings) {
  if (!Number.isFinite(daysLeft) || daysLeft > settings.followUpFarDays) return settings.followUpEveryFar;
  if (daysLeft > settings.followUpNearDays) return settings.followUpEveryMid;
  return settings.followUpEveryNear;
}

/**
 * When the next follow-up is due: counted from the last contact (when the client was asked, or
 * the last follow-up sent or discarded), at the pace the notice's urgency sets today.
 * Null when the notice is not waiting on the client, has no client email or follow-ups are off.
 */
function nextFollowUp(notice, settings, today) {
  if (!settings.followUpsEnabled || !notice || notice.status !== "waiting_client") return null;
  const waiting = notice.waitingClient || {};
  if (!validEmail(waiting.email) || !parseDate(waiting.since)) return null;
  const followUps = Array.isArray(notice.followUps) ? notice.followUps : [];
  const contacts = [waiting.since, ...followUps.map((f) => String(f.sentAt || f.dismissedAt || "").slice(0, 10))]
    .map(parseDate).filter(Boolean).sort();
  const last = contacts[contacts.length - 1];
  const due = parseDate(notice.dueDate);
  const daysLeft = due ? daysBetween(today, due) : NaN;
  const interval = followUpInterval(daysLeft, settings);
  const date = addDays(last, interval);
  return {
    date,
    interval,
    last,
    daysLeft: Number.isFinite(daysLeft) ? daysLeft : null,
    pendingDraft: followUps.some((f) => f.status === "draft"),
    number: followUps.filter((f) => f.status === "sent").length + 1,
  };
}

/** The follow-up a notice is owed today, or null (one draft at a time: none while one waits). */
function followUpDue(notice, settings, today) {
  const next = nextFollowUp(notice, settings, today);
  if (!next || next.pendingDraft || daysBetween(next.date, today) < 0) return null;
  return next;
}

const ORDINALS = ["", "", "second", "third", "fourth", "fifth", "sixth", "seventh", "eighth", "ninth", "tenth"];

/**
 * The draft for the client: what the notice is, what we still need, the deadline, and a firmer
 * tone as the deadline gets close or passes. The preparer reviews and edits it before sending.
 */
function followUpDraft(notice, plan, sender = {}) {
  const waiting = notice.waitingClient || {};
  const name = String(waiting.name || notice.clientName || "").trim();
  const authority = notice.issuingAuthority || "IRS";
  const what = `the ${notice.noticeType || "tax"} notice from the ${authority}${notice.taxYear ? ` for tax year ${notice.taxYear}` : ""}`;
  const due = parseDate(notice.dueDate) ? formatUsDate(notice.dueDate) : "";
  const daysLeft = plan?.daysLeft;
  const close = Number.isFinite(daysLeft) && daysLeft <= 10;
  const subject = `${close ? "Urgent: " : ""}Follow-up on your ${notice.noticeType || "tax notice"}${due ? ` - response due ${due}` : ""}`;
  const number = plan?.number || 1;
  const opening = number > 1
    ? `This is our ${ORDINALS[number] || `${number}th`} follow-up on ${what}. We have not received the information we asked for yet.`
    : `We are following up on ${what}. To prepare the response, we still need the information below.`;
  let urgency = "";
  if (Number.isFinite(daysLeft) && daysLeft < 0) urgency = "The response deadline has already passed. Please send it today so we can respond right away.";
  else if (daysLeft === 0) urgency = "The response is due today. Please send it as soon as possible.";
  else if (close) urgency = `The response is due in ${daysLeft} day${daysLeft === 1 ? "" : "s"}, so please send it as soon as possible.`;
  const signature = [sender.name, sender.firm].map((value) => String(value || "").trim()).filter(Boolean).join("\n");
  const body = [
    `Hello${name ? ` ${name}` : ""},`,
    opening,
    waiting.request ? `What we need:\n${waiting.request}` : "",
    due ? `The ${authority} expects the response by ${due}.` : "",
    urgency,
    "Please reply to this email or send the documents when you can. If you already sent them, let us know and we will check.",
    `Thank you,${signature ? `\n${signature}` : ""}`,
  ].filter(Boolean).join("\n\n");
  return { subject, body };
}

/** Tells the assignee a follow-up draft is ready for review. */
function followUpReadyEmail(notice, followUp, appUrl) {
  const subject = `Follow-up draft ready: ${noticeTitle(notice)}`;
  const bodyText = [
    subject,
    `A follow-up email to ${followUp.to} is ready for your review. Nothing has been sent to the client.`,
    `Client: ${notice.clientName || "Unassigned client"}\nNotice: ${notice.noticeType || "Not identified"}\nDue date: ${formatUsDate(notice.dueDate)}\nWaiting on the client since: ${formatUsDate(notice.waitingClient?.since)}`,
    `Review and send it from the Notice Tracker: ${String(appUrl || "").replace(/\/$/, "")}/?tab=notices`,
  ].join("\n\n");
  return { subject, bodyText };
}

/**
 * The reminder a notice is owed today, or null. One reminder per run at most:
 *   - before the due date, the closest threshold not yet sent ("d7" = due within 7 days), so a
 *     notice that arrives with 5 days left gets one reminder at once, not 15, 7 and 3 together;
 *   - on the due date, "due-today";
 *   - after it, "overdue", then again every `overdueEveryDays` (0 = only once).
 * `notice.reminders` maps keys already sent to when they went out.
 */
function reminderFor(notice, settings, today) {
  if (!notice || !ACTIVE_STATUSES.has(notice.status) || !parseDate(notice.dueDate)) return null;
  const sent = notice.reminders && typeof notice.reminders === "object" ? notice.reminders : {};
  const days = daysBetween(today, notice.dueDate);
  if (days < 0) {
    const late = -days;
    const every = Number(settings.overdueEveryDays) || 0;
    const round = every > 0 ? Math.floor((late - 1) / every) : 0;
    const key = round ? `overdue-${round}` : "overdue";
    return sent[key] ? null : { key, kind: "overdue", days };
  }
  if (days === 0) return sent["due-today"] ? null : { key: "due-today", kind: "due-today", days };
  const thresholds = [...(settings.reminderDays || [])].sort((a, b) => a - b);
  const threshold = thresholds.find((limit) => days <= limit);
  if (threshold === undefined) return null;
  const key = `d${threshold}`;
  return sent[key] ? null : { key, kind: "upcoming", days, threshold };
}

/** Marks a reminder as sent, and every larger threshold with it (they are already past). */
function markReminderSent(notice, reminder, sentAtIso, settings) {
  const reminders = { ...(notice.reminders || {}) };
  reminders[reminder.key] = sentAtIso;
  if (reminder.kind === "upcoming") {
    for (const limit of settings.reminderDays || []) if (limit >= reminder.threshold) reminders[`d${limit}`] = reminders[`d${limit}`] || sentAtIso;
  }
  return { ...notice, reminders };
}

const validEmail = (value) => /^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(String(value || "").trim());

/**
 * Who gets a notice's reminders: the person it is assigned to (a user of the firm or any email)
 * and the firm's administrators, as the firm's settings say. Falls back to whoever saved the
 * notice when nobody else has an email. Lowercase, once each.
 */
function reminderRecipients(notice, settings, users, tenantId) {
  const list = Array.isArray(users) ? users : [];
  const sameFirm = (user) => String(user.tenantId || "") === String(tenantId || "") && user.active !== false;
  const out = [];
  const assignee = notice.assignee || {};
  if (settings.notifyAssignee) {
    if (assignee.type === "email" && validEmail(assignee.email)) out.push(assignee.email);
    if (assignee.type === "user") {
      const user = list.find((candidate) => candidate.username === assignee.username && sameFirm(candidate));
      if (user && validEmail(user.email)) out.push(user.email);
    }
  }
  if (settings.notifyFirmAdmins) {
    for (const user of list) if (user.role === "firm_admin" && sameFirm(user) && validEmail(user.email)) out.push(user.email);
  }
  if (!out.length) {
    const creator = list.find((candidate) => candidate.username === notice.createdBy);
    if (creator && validEmail(creator.email)) out.push(creator.email);
  }
  return [...new Set(out.map((email) => email.trim().toLowerCase()))];
}

function formatUsDate(iso) {
  const parsed = parseDate(iso);
  if (!parsed) return "not set";
  const [y, m, d] = parsed.split("-");
  return `${m}/${d}/${y}`;
}

function noticeTitle(notice) {
  return [notice.noticeType || "Notice", notice.clientName || "Unassigned client", notice.taxYear ? `(${notice.taxYear})` : ""].filter(Boolean).join(" - ").replace(/ - \(/, " (");
}

/** The reminder email: subject and plain-text body, with a link back to the tracker. */
function reminderEmail(notice, reminder, appUrl) {
  const title = noticeTitle(notice);
  const subject = reminder.kind === "overdue"
    ? `OVERDUE notice (${-reminder.days} day${reminder.days === -1 ? "" : "s"} late): ${title}`
    : reminder.kind === "due-today"
      ? `Notice due TODAY: ${title}`
      : `Notice due in ${reminder.days} day${reminder.days === 1 ? "" : "s"}: ${title}`;
  const assignee = notice.assignee?.name || notice.assignee?.email || notice.assignee?.username || "Unassigned";
  const details = [
    `Client: ${notice.clientName || "Unassigned client"}`,
    `Notice: ${notice.noticeType || "Not identified"}${notice.issuingAuthority ? ` from ${notice.issuingAuthority}` : ""}`,
    notice.taxYear ? `Tax year: ${notice.taxYear}` : "",
    notice.amount ? `Amount: ${notice.amount}` : "",
    `Due date: ${formatUsDate(notice.dueDate)}${notice.dueDateBasis ? ` (${notice.dueDateBasis})` : ""}`,
    `Status: ${String(notice.status || "open").replace(/_/g, " ")}`,
    `Assigned to: ${assignee}`,
  ].filter(Boolean).join("\n");
  const sections = [
    subject,
    details,
    notice.summary || "",
    `Open the Notice Tracker: ${String(appUrl || "").replace(/\/$/, "")}/?tab=notices`,
    "You receive this because you are assigned to this notice or administer your firm in RAG Tax AI.",
  ].filter(Boolean);
  return { subject, bodyText: sections.join("\n\n") };
}

/** One row per notice for the Excel export, soonest due first; links are absolute URLs. */
function exportRows(notices, today, appUrl) {
  const base = String(appUrl || "").replace(/\/$/, "");
  return [...(Array.isArray(notices) ? notices : [])]
    .sort((a, b) => String(a.dueDate || "9999").localeCompare(String(b.dueDate || "9999")))
    .map((notice) => {
      const due = parseDate(notice.dueDate);
      return {
        client: notice.clientName || "",
        notice: notice.noticeType || "",
        authority: notice.issuingAuthority || "",
        taxYear: notice.taxYear || "",
        amount: notice.amount || "",
        noticeDate: formatUsDate(notice.noticeDate),
        dueDate: due ? formatUsDate(due) : "",
        daysLeft: due ? daysBetween(today, due) : "",
        dueDateSource: notice.dueDateSource || "",
        status: String(notice.status || "open").replace(/_/g, " "),
        assignedTo: notice.assignee?.name || notice.assignee?.email || notice.assignee?.username || "",
        overdueOnArrival: notice.overdueOnArrival ? "Yes" : "",
        urgent: notice.urgent ? "Yes" : "",
        summary: notice.summary || "",
        fileLink: notice.file?.stored ? `${base}/api/notices/tracker/${encodeURIComponent(notice.id)}/file` : "",
        cloudLink: notice.cloudCopy?.url || "",
      };
    });
}

module.exports = {
  RESPONSE_WINDOWS, STATUSES, ACTIVE_STATUSES, DEFAULT_SETTINGS,
  parseDate, addDays, daysBetween, todayIso, responseWindowFor, computeDueDate, isUrgentNotice,
  normalizeSettings, reminderFor, markReminderSent, reminderRecipients, reminderEmail, exportRows,
  formatUsDate, validEmail,
  followUpInterval, nextFollowUp, followUpDue, followUpDraft, followUpReadyEmail,
};
