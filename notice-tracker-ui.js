"use strict";

/**
 * Notice Tracker, the second view of the Notices tab. Every analyzed notice is saved by client
 * with its due date, its status and who it is assigned to; the firm sees them all in one table,
 * downloads them as Excel and sets when reminder emails go out. The rules and the emails live on
 * the server (lib/notice-tracker.js and /api/notices/tracker); this file is the screen.
 * Uses API_BASE_URL, escapeHtml and showToast from app.js.
 */
window.NoticeTracker = (() => {
  const STATUS_LABELS = { open: "Open", waiting_client: "Waiting on client", response_sent: "Response sent", resolved: "Resolved" };
  const SOURCE_LABELS = { printed: "printed on the notice", computed: "computed from the notice date", manual: "set by hand", missing: "" };
  const ACTIVE = new Set(["open", "waiting_client"]);
  const state = {
    notices: [], settings: null, canEditSettings: false, remindersReady: true, today: "",
    users: [], clients: [], view: "analyze", expanded: new Set(), editingDue: "", emailFor: "", waitingFor: "", loadedOnce: false,
  };
  const pendingDraft = (n) => (n.followUps || []).find((f) => f.status === "draft") || null;
  const clientEmailOf = (n) => {
    const client = state.clients.find((c) => c.id === n.clientId);
    return client?.email || client?.contactEmail || client?.clientEmail || client?.primaryEmail || "";
  };
  const $ = (id) => document.getElementById(id);
  const esc = (value) => escapeHtml(String(value ?? ""));
  const plural = (n, word) => `${n} ${word}${n === 1 ? "" : "s"}`;

  async function api(path, options = {}) {
    const response = await fetch(`${API_BASE_URL}/api/notices/tracker${path}`, {
      ...options,
      headers: options.body ? { "content-type": "application/json" } : undefined,
    });
    const data = await response.json().catch(() => ({}));
    if (!response.ok) throw new Error(data.error || `Notice Tracker request failed (${response.status}).`);
    return data;
  }

  function usDate(iso) {
    const m = String(iso || "").match(/^(\d{4})-(\d{2})-(\d{2})$/);
    return m ? `${m[2]}/${m[3]}/${m[1]}` : "";
  }

  function assigneeLabel(notice) {
    const a = notice.assignee || {};
    if (a.type === "user") return a.name || a.username;
    if (a.type === "email") return a.email;
    return "Unassigned";
  }

  function assigneeValue(notice) {
    const a = notice.assignee || {};
    if (a.type === "user") return `user:${a.username}`;
    if (a.type === "email") return `email:${a.email}`;
    return "";
  }

  // ---- the analysis form: client and assignee ------------------------------------------

  async function loadOptions() {
    // Both lists come from the tracker, which applies the firm rule: the firm's clients and
    // users, or only one's own without a firm.
    const [clients, users] = await Promise.all([
      api("/clients").catch(() => ({ clients: [] })),
      api("/assignees").catch(() => ({ users: [] })),
    ]);
    state.clients = Array.isArray(clients.clients) ? clients.clients : [];
    state.users = Array.isArray(users.users) ? users.users : [];
    fillAnalyzeForm();
  }

  function userOptions(selected) {
    return state.users.map((user) => {
      const value = `user:${user.username}`;
      return `<option value="${esc(value)}"${selected === value ? " selected" : ""}>${esc(user.name)}${user.email ? "" : " (no email)"}</option>`;
    }).join("");
  }

  function fillAnalyzeForm() {
    const client = $("noticeClient");
    if (client) {
      const current = client.value;
      client.innerHTML = `<option value="">Use the name on the notice</option>${state.clients
        .map((c) => `<option value="${esc(c.id)}">${esc(c.name || "Unnamed client")}</option>`).join("")}`;
      if ([...client.options].some((option) => option.value === current)) client.value = current;
    }
    const assignee = $("noticeAssignee");
    if (assignee) {
      const current = assignee.value;
      assignee.innerHTML = `<option value="">Unassigned</option>${userOptions(current)}<option value="email">Another email...</option>`;
      assignee.value = [...assignee.options].some((option) => option.value === current) ? current : "";
    }
  }

  function analyzeAssignee() {
    const value = $("noticeAssignee")?.value || "";
    if (value.startsWith("user:")) return { type: "user", username: value.slice(5) };
    if (value === "email") return { type: "email", email: ($("noticeAssigneeEmail")?.value || "").trim() };
    return { type: "none" };
  }

  /** Called by the Notices analysis when Claude answers. Saves the notice and returns it. */
  async function saveAnalysis(analysis, preparedFile) {
    const clientId = $("noticeClient")?.value || "";
    const client = state.clients.find((c) => c.id === clientId);
    const binary = preparedFile?.content && /pdf|image\//i.test(String(preparedFile.type || ""));
    const { notice, remindersReady } = await api("", {
      method: "POST",
      body: JSON.stringify({
        clientId,
        clientName: client?.name || "",
        assignee: analyzeAssignee(),
        analysis,
        file: binary ? { name: preparedFile.name, type: preparedFile.type, content: preparedFile.content } : null,
      }),
    });
    state.remindersReady = remindersReady !== false;
    state.notices = [notice, ...state.notices.filter((n) => n.id !== notice.id)];
    renderBadge();
    if (state.view === "tracker") render();
    return notice;
  }

  /** The card the analysis shows once the notice is saved. */
  function savedBanner(notice) {
    const due = notice.dueDate
      ? `Due ${usDate(notice.dueDate)}${SOURCE_LABELS[notice.dueDateSource] ? ` (${SOURCE_LABELS[notice.dueDateSource]})` : ""}`
      : "No due date was found: set it in the Notice Tracker";
    const late = notice.overdueOnArrival && Number.isFinite(notice.daysLeft)
      ? `<strong class="notice-late">It arrived ${plural(-notice.daysLeft, "day")} overdue.</strong> `
      : "";
    const check = notice.dueDateCheck ? `<p class="notice-check">${esc(notice.dueDateCheck)}</p>` : "";
    const cloud = notice.cloudCopy?.url ? ` <a href="${esc(notice.cloudCopy.url)}" target="_blank" rel="noopener">Copy in the firm's cloud folder</a>.` : "";
    return `<article class="notice-saved-banner"><span class="tag success">Saved</span><h3>Saved to the Notice Tracker</h3>
      <p>${late}${esc(notice.clientName || "Unassigned client")} · ${esc(notice.noticeType || "Notice")} · ${esc(due)} · Assigned to ${esc(assigneeLabel(notice))}.${cloud}</p>${check}
      <button type="button" class="ghost-button small-button" data-open-notice-tracker>Open the Notice Tracker</button></article>`;
  }

  // ---- the tracker table -----------------------------------------------------------------

  async function refresh() {
    try {
      const data = await api("");
      Object.assign(state, {
        notices: Array.isArray(data.notices) ? data.notices : [],
        settings: data.settings || null,
        canEditSettings: Boolean(data.canEditSettings),
        remindersReady: data.remindersReady !== false,
        today: data.today || "",
        loadedOnce: true,
      });
      renderBadge();
      if (state.view === "tracker") render();
    } catch (error) {
      const rows = $("noticeTrackerRows");
      if (rows && state.view === "tracker") rows.innerHTML = `<tr><td colspan="6" class="notice-tracker-empty">${esc(error.message)}</td></tr>`;
    }
  }

  function urgentCount() {
    return state.notices.filter((n) => ACTIVE.has(n.status) && (!n.dueDate || (Number.isFinite(n.daysLeft) && n.daysLeft <= 7) || pendingDraft(n))).length;
  }

  function renderBadge() {
    const badge = $("noticeTrackerBadge");
    if (!badge) return;
    const count = urgentCount();
    badge.hidden = !count;
    badge.textContent = String(count);
    badge.title = count ? `${plural(count, "notice")} overdue, due within 7 days, without a due date or with a follow-up to review` : "";
  }

  function matches(notice) {
    const status = $("noticeTrackerStatusFilter")?.value || "active";
    if (status === "active" && !ACTIVE.has(notice.status)) return false;
    if (!["active", "all"].includes(status) && notice.status !== status) return false;
    const due = $("noticeTrackerDueFilter")?.value || "any";
    const days = notice.daysLeft;
    if (due === "overdue" && !(Number.isFinite(days) && days < 0)) return false;
    if (["7", "15", "30"].includes(due) && !(Number.isFinite(days) && days <= Number(due))) return false;
    if (due === "none" && notice.dueDate) return false;
    const search = ($("noticeTrackerSearch")?.value || "").trim().toLowerCase();
    if (search) {
      const haystack = [notice.clientName, notice.taxpayerName, notice.noticeType, notice.issuingAuthority, notice.taxYear, assigneeLabel(notice)].join(" ").toLowerCase();
      if (!haystack.includes(search)) return false;
    }
    return true;
  }

  function dueCell(n) {
    if (state.editingDue === n.id) {
      return `<div class="notice-inline-edit"><input type="date" value="${esc(n.dueDate)}" data-due-input="${esc(n.id)}" aria-label="Due date" />
        <button type="button" class="ghost-button small-button" data-due-save="${esc(n.id)}">Save</button>
        <button type="button" class="ghost-button small-button" data-due-cancel>Cancel</button></div>`;
    }
    const days = n.daysLeft;
    let pill = "";
    if (!n.dueDate) pill = `<span class="notice-pill danger">No due date</span>`;
    else if (ACTIVE.has(n.status) && Number.isFinite(days)) {
      if (days < 0) pill = `<span class="notice-pill danger">${plural(-days, "day")} overdue</span>`;
      else if (days === 0) pill = `<span class="notice-pill danger">Due today</span>`;
      else if (days <= 7) pill = `<span class="notice-pill warn">${plural(days, "day")} left</span>`;
      else pill = `<span class="notice-pill">${plural(days, "day")} left</span>`;
    }
    const source = SOURCE_LABELS[n.dueDateSource] ? `<small>${esc(SOURCE_LABELS[n.dueDateSource])}</small>` : "";
    const check = n.dueDateCheck ? `<small class="notice-check" title="${esc(n.dueDateCheck)}">Check this date</small>` : "";
    return `<div class="notice-due">${n.dueDate ? `<strong>${usDate(n.dueDate)}</strong>` : ""}${pill}</div>${source}${check}
      <button type="button" class="link-button" data-due-edit="${esc(n.id)}">${n.dueDate ? "Change" : "Set date"}</button>`;
  }

  function assigneeCell(n) {
    if (state.emailFor === n.id) {
      return `<div class="notice-inline-edit"><input type="email" placeholder="name@firm.com" data-email-input="${esc(n.id)}" aria-label="Email to assign to" />
        <button type="button" class="ghost-button small-button" data-email-save="${esc(n.id)}">Assign</button>
        <button type="button" class="ghost-button small-button" data-email-cancel>Cancel</button></div>`;
    }
    const current = assigneeValue(n);
    const emailOption = n.assignee?.type === "email" ? `<option value="${esc(current)}" selected>${esc(n.assignee.email)}</option>` : "";
    return `<select data-assignee="${esc(n.id)}" aria-label="Assigned to"><option value="">Unassigned</option>${userOptions(current)}${emailOption}<option value="email">Another email...</option></select>`;
  }

  function detailsRow(n) {
    const list = (items) => (items || []).length ? `<ul>${items.map((item) => `<li>${esc(item)}</li>`).join("")}</ul>` : "<p>None.</p>";
    const history = (n.history || []).slice().reverse().map((h) => `<li>${esc(new Date(h.at).toLocaleString())} · ${esc(h.by)} · ${esc(h.action)}</li>`).join("");
    return `<tr class="notice-details-row"><td colspan="6"><div class="notice-details">
      <div><h4>Summary</h4><p>${esc(n.summary || "No summary.")}</p>
        ${n.analysis ? `<h4>Analysis</h4><p>${esc(n.analysis)}</p>` : ""}
        <h4>Immediate actions</h4>${list(n.immediateActions)}
        <h4>Due date</h4><p>${n.dueDate ? `${usDate(n.dueDate)} — ${esc(n.dueDateBasis || "")}` : "Not set."}${n.responseDeadlineText ? `<br><small>The notice says: ${esc(n.responseDeadlineText)}</small>` : ""}</p>
        ${n.dueDateCheck ? `<p class="notice-check">${esc(n.dueDateCheck)}</p>` : ""}
        ${n.internalNotes ? `<h4>Internal notes</h4><p>${esc(n.internalNotes)}</p>` : ""}</div>
      <div><h4>Response letter</h4>${n.responseLetter ? `<pre class="notice-letter">${esc(n.responseLetter)}</pre><button type="button" class="ghost-button small-button" data-copy-letter="${esc(n.id)}">Copy letter</button>` : "<p>No letter drafted.</p>"}
        <h4>Enclosures</h4>${list(n.enclosures)}
        ${n.cloudCopy?.url ? `<p><a href="${esc(n.cloudCopy.url)}" target="_blank" rel="noopener">Copy in the firm's cloud folder</a></p>` : n.cloudCopyError ? `<p class="notice-check">Cloud copy failed: ${esc(n.cloudCopyError)}</p>` : ""}
        <h4>History</h4><ul class="notice-history">${history}</ul></div>
      <div class="notice-followups">${followUpsSection(n)}</div>
    </div></td></tr>`;
  }

  function row(n) {
    const badges = [
      n.urgent ? `<span class="notice-pill danger">Urgent</span>` : "",
      n.overdueOnArrival ? `<span class="notice-pill danger">Arrived overdue</span>` : "",
      pendingDraft(n) ? `<span class="notice-pill info">Follow-up to review</span>` : "",
    ].join("");
    const facts = [n.issuingAuthority, n.taxYear ? `TY ${n.taxYear}` : "", n.amount].filter(Boolean).map(esc).join(" · ");
    const open = state.expanded.has(n.id);
    return `<tr data-notice-row="${esc(n.id)}">
      <td><strong>${esc(n.clientName || "Unassigned client")}</strong>${n.taxpayerName && n.taxpayerName !== n.clientName ? `<small>On the notice: ${esc(n.taxpayerName)}</small>` : ""}</td>
      <td><strong>${esc(n.noticeType || "Notice")}</strong>${facts ? `<small>${facts}</small>` : ""}${badges ? `<div class="notice-badges">${badges}</div>` : ""}</td>
      <td>${dueCell(n)}</td>
      <td><select data-status="${esc(n.id)}" aria-label="Status">${Object.entries(STATUS_LABELS).map(([value, label]) => `<option value="${value}"${n.status === value ? " selected" : ""}>${label}</option>`).join("")}</select></td>
      <td>${assigneeCell(n)}</td>
      <td class="notice-row-actions">
        <button type="button" class="ghost-button small-button" data-toggle-details="${esc(n.id)}">${open ? "Hide" : "Details"}</button>
        ${n.file?.stored ? `<a class="ghost-button small-button" href="${API_BASE_URL}/api/notices/tracker/${encodeURIComponent(n.id)}/file" target="_blank" rel="noopener">File</a>` : ""}
        <button type="button" class="link-button danger" data-delete="${esc(n.id)}">Delete</button>
      </td>
    </tr>${state.waitingFor === n.id ? waitingFormRow(n) : ""}${open ? detailsRow(n) : ""}`;
  }

  /** Asked when a notice moves to "Waiting on client": who we wait for and what we asked. */
  function waitingFormRow(n) {
    const waiting = n.waitingClient || {};
    return `<tr class="notice-details-row"><td colspan="6"><div class="notice-waiting-form" data-waiting-form="${esc(n.id)}">
      <strong>Waiting on the client</strong>
      <p>Follow-up emails are drafted for review while the client has not answered, more often as the due date gets closer.</p>
      <div class="notice-waiting-fields">
        <label><span>Client email</span><input type="email" data-waiting-email value="${esc(waiting.email || clientEmailOf(n))}" placeholder="client@example.com" /></label>
        <label><span>Name to greet</span><input type="text" data-waiting-name value="${esc(waiting.name || n.clientName || "")}" /></label>
        <label class="wide"><span>What we asked the client for</span><textarea rows="3" data-waiting-request placeholder="e.g. The 1099-INT from First Bank and the brokerage statement for 2024.">${esc(waiting.request || "")}</textarea></label>
      </div>
      <div class="notice-tracker-actions">
        <button type="button" class="primary-button small-button" data-waiting-save="${esc(n.id)}">Save</button>
        <button type="button" class="ghost-button small-button" data-waiting-cancel>Cancel</button>
      </div>
    </div></td></tr>`;
  }

  function usDateTime(value) {
    const date = new Date(value);
    return Number.isNaN(date.getTime()) ? "" : date.toLocaleDateString("en-US", { month: "2-digit", day: "2-digit", year: "numeric" });
  }

  /** The client follow-ups block inside Details: the wait, the next draft and every draft. */
  function followUpsSection(n) {
    const waiting = n.waitingClient || {};
    const followUps = (n.followUps || []).slice().reverse();
    if (n.status !== "waiting_client" && !followUps.length) {
      return `<h4>Client follow-ups</h4><p>Set the status to Waiting on client to start follow-ups.</p>`;
    }
    const next = n.nextFollowUp;
    const status = n.status === "waiting_client"
      ? `<p>Waiting on <strong>${esc(waiting.email)}</strong> since ${usDate(waiting.since)}.${waiting.request ? ` We asked for: ${esc(waiting.request)}` : ""}</p>
        ${next && !next.pendingDraft ? `<p>Next follow-up draft: ${usDate(next.date)} (every ${plural(next.interval, "day")} at this point).</p>` : ""}
        <div class="notice-tracker-actions">
          ${pendingDraft(n) ? "" : `<button type="button" class="ghost-button small-button" data-followup-draft="${esc(n.id)}">Draft a follow-up now</button>`}
          <button type="button" class="ghost-button small-button" data-edit-request="${esc(n.id)}">Edit request</button>
          <button type="button" class="ghost-button small-button" data-client-replied="${esc(n.id)}">Client replied</button>
        </div>`
      : "";
    const items = followUps.map((f) => {
      if (f.status === "draft") {
        return `<div class="notice-followup draft" data-followup="${esc(f.id)}">
          <span class="notice-pill info">Draft ${f.number ? `#${f.number}` : ""} · ready for review</span>
          <label><span>To</span><input type="email" data-fu-to value="${esc(f.to)}" /></label>
          <label><span>Subject</span><input type="text" data-fu-subject value="${esc(f.subject)}" /></label>
          <label><span>Message</span><textarea rows="9" data-fu-body>${esc(f.body)}</textarea></label>
          <div class="notice-tracker-actions">
            <button type="button" class="primary-button small-button" data-fu-send="gmail" data-notice="${esc(n.id)}" data-fu="${esc(f.id)}">Send from Gmail</button>
            <button type="button" class="primary-button small-button" data-fu-send="outlook" data-notice="${esc(n.id)}" data-fu="${esc(f.id)}">Send from Outlook</button>
            <button type="button" class="ghost-button small-button" data-fu-save data-notice="${esc(n.id)}" data-fu="${esc(f.id)}">Save changes</button>
            <button type="button" class="ghost-button small-button" data-fu-copy data-notice="${esc(n.id)}" data-fu="${esc(f.id)}">Copy</button>
            <button type="button" class="ghost-button small-button" data-fu-manual data-notice="${esc(n.id)}" data-fu="${esc(f.id)}">I sent it another way</button>
            <button type="button" class="link-button danger" data-fu-discard data-notice="${esc(n.id)}" data-fu="${esc(f.id)}">Discard</button>
          </div></div>`;
      }
      const label = f.status === "sent"
        ? `Sent ${usDateTime(f.sentAt)}${f.sentVia ? ` via ${f.sentVia === "outlook" ? "Outlook" : f.sentVia === "gmail" ? "Gmail" : f.sentVia}` : ""}${f.sentBy ? ` by ${f.sentBy}` : ""}`
        : `Discarded ${usDateTime(f.dismissedAt)}${f.dismissedReason ? ` (${f.dismissedReason})` : ""}`;
      return `<details class="notice-followup ${esc(f.status)}"><summary>${esc(label)} · ${esc(f.subject)}</summary><pre class="notice-letter">${esc(f.body)}</pre></details>`;
    }).join("");
    return `<h4>Client follow-ups</h4>${status}${items}`;
  }

  function render() {
    const active = state.notices.filter((n) => ACTIVE.has(n.status));
    const overdue = active.filter((n) => Number.isFinite(n.daysLeft) && n.daysLeft < 0).length;
    const soon = active.filter((n) => Number.isFinite(n.daysLeft) && n.daysLeft >= 0 && n.daysLeft <= 7).length;
    const noDate = active.filter((n) => !n.dueDate).length;
    const drafts = state.notices.filter(pendingDraft).length;
    const summary = $("noticeTrackerSummary");
    if (summary) {
      summary.textContent = state.notices.length
        ? [`${active.length} active`, overdue ? `${overdue} overdue` : "", soon ? `${soon} due within 7 days` : "", noDate ? `${noDate} without a due date` : "", drafts ? `${plural(drafts, "follow-up")} to review` : ""].filter(Boolean).join(" · ")
        : "Every analyzed notice is saved here with its due date.";
    }
    const mailOff = $("noticeTrackerMailOff");
    if (mailOff) mailOff.hidden = state.remindersReady;
    const settingsButton = $("noticeTrackerSettingsButton");
    if (settingsButton) settingsButton.hidden = !state.canEditSettings;
    const rows = $("noticeTrackerRows");
    if (!rows) return;
    const visible = state.notices.filter(matches).sort((a, b) => String(a.dueDate || "9999-99-99").localeCompare(String(b.dueDate || "9999-99-99")));
    rows.innerHTML = visible.length
      ? visible.map(row).join("")
      : `<tr><td colspan="6" class="notice-tracker-empty">${state.notices.length ? "No notices match these filters." : "No notices yet. Analyze a notice and it is saved here."}</td></tr>`;
  }

  async function update(id, changes) {
    try {
      const { notice } = await api(`/${encodeURIComponent(id)}`, { method: "PATCH", body: JSON.stringify(changes) });
      state.notices = state.notices.map((n) => (n.id === id ? notice : n));
      return notice;
    } catch (error) {
      showToast(error.message, "error");
      return null;
    } finally {
      renderBadge();
      render();
    }
  }

  function assigneeFromValue(value) {
    if (value.startsWith("user:")) return { type: "user", username: value.slice(5) };
    if (value.startsWith("email:")) return { type: "email", email: value.slice(6) };
    return { type: "none" };
  }

  function bindTable() {
    const rows = $("noticeTrackerRows");
    if (!rows || rows.dataset.bound) return;
    rows.dataset.bound = "true";
    rows.addEventListener("change", async (event) => {
      const target = event.target;
      if (target.dataset.status) {
        // Waiting on the client needs the client's email and what was asked: ask first.
        if (target.value === "waiting_client") {
          state.waitingFor = target.dataset.status;
          render();
          rows.querySelector("[data-waiting-email]")?.focus();
          return;
        }
        await update(target.dataset.status, { status: target.value });
      }
      if (target.dataset.assignee) {
        if (target.value === "email") { state.emailFor = target.dataset.assignee; render(); rows.querySelector("[data-email-input]")?.focus(); return; }
        await update(target.dataset.assignee, { assignee: assigneeFromValue(target.value) });
      }
    });
    rows.addEventListener("click", async (event) => {
      const target = event.target.closest("button");
      if (!target) return;
      const data = target.dataset;
      if (data.toggleDetails) {
        if (state.expanded.has(data.toggleDetails)) state.expanded.delete(data.toggleDetails); else state.expanded.add(data.toggleDetails);
        render();
      } else if (data.dueEdit) {
        state.editingDue = data.dueEdit; render(); rows.querySelector("[data-due-input]")?.focus();
      } else if (data.dueCancel !== undefined) {
        state.editingDue = ""; render();
      } else if (data.dueSave) {
        const value = rows.querySelector(`[data-due-input="${CSS.escape(data.dueSave)}"]`)?.value || "";
        state.editingDue = "";
        await update(data.dueSave, { dueDate: value });
      } else if (data.emailCancel !== undefined) {
        state.emailFor = ""; render();
      } else if (data.emailSave) {
        const email = (rows.querySelector(`[data-email-input="${CSS.escape(data.emailSave)}"]`)?.value || "").trim();
        state.emailFor = "";
        await update(data.emailSave, { assignee: { type: "email", email } });
      } else if (data.waitingCancel !== undefined) {
        state.waitingFor = ""; render();
      } else if (data.waitingSave) {
        const form = rows.querySelector(`[data-waiting-form="${CSS.escape(data.waitingSave)}"]`);
        const waitingClient = {
          email: form?.querySelector("[data-waiting-email]")?.value.trim() || "",
          name: form?.querySelector("[data-waiting-name]")?.value.trim() || "",
          request: form?.querySelector("[data-waiting-request]")?.value.trim() || "",
        };
        if (!/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(waitingClient.email)) { showToast("Enter the client's email so the follow-ups know where to go.", "warning"); return; }
        const notice = await update(data.waitingSave, { status: "waiting_client", waitingClient });
        if (notice) { state.waitingFor = ""; state.expanded.add(notice.id); render(); showToast("Waiting on the client. Follow-up drafts will be ready for review as the due date approaches.", "success"); }
      } else if (data.editRequest) {
        state.waitingFor = data.editRequest; render();
      } else if (data.clientReplied) {
        await update(data.clientReplied, { status: "open" });
        showToast("Marked as answered. Pending follow-up drafts were set aside.", "success");
      } else if (data.followupDraft) {
        try {
          const { notice } = await api(`/${encodeURIComponent(data.followupDraft)}/followups`, { method: "POST" });
          state.notices = state.notices.map((n) => (n.id === notice.id ? notice : n));
        } catch (error) { showToast(error.message, "error"); }
        renderBadge(); render();
      } else if (data.fuSend || data.fuSave !== undefined || data.fuCopy !== undefined || data.fuManual !== undefined || data.fuDiscard !== undefined) {
        await followUpAction(target);
      } else if (data.copyLetter) {
        const notice = state.notices.find((n) => n.id === data.copyLetter);
        try { await navigator.clipboard.writeText(notice?.responseLetter || ""); showToast("Response letter copied.", "success"); }
        catch (_) { showToast("The letter could not be copied. Select it and copy it by hand.", "warning"); }
      } else if (data.delete) {
        const notice = state.notices.find((n) => n.id === data.delete);
        if (!window.confirm(`Delete the ${notice?.noticeType || "notice"} of ${notice?.clientName || "this client"} from the Notice Tracker? Its saved file is deleted too. This cannot be undone.`)) return;
        try {
          await api(`/${encodeURIComponent(data.delete)}`, { method: "DELETE" });
          state.notices = state.notices.filter((n) => n.id !== data.delete);
          showToast("Notice deleted from the tracker.", "success");
        } catch (error) { showToast(error.message, "error"); }
        renderBadge();
        render();
      }
    });
  }

  /** What the reviewer sees in a draft right now (they may have edited it). */
  function draftFields(noticeId, followUpId) {
    const box = $("noticeTrackerRows")?.querySelector(`[data-followup="${CSS.escape(followUpId)}"]`);
    return {
      to: box?.querySelector("[data-fu-to]")?.value.trim() || "",
      subject: box?.querySelector("[data-fu-subject]")?.value.trim() || "",
      body: box?.querySelector("[data-fu-body]")?.value || "",
    };
  }

  async function followUpCall(noticeId, followUpId, suffix, method, body) {
    const { notice } = await api(`/${encodeURIComponent(noticeId)}/followups/${encodeURIComponent(followUpId)}${suffix}`, { method, body: JSON.stringify(body || {}) });
    state.notices = state.notices.map((n) => (n.id === notice.id ? notice : n));
    renderBadge();
    render();
    return notice;
  }

  async function followUpAction(button) {
    const { notice: noticeId, fu: followUpId } = button.dataset;
    const fields = draftFields(noticeId, followUpId);
    try {
      if (button.dataset.fuCopy !== undefined) {
        await navigator.clipboard.writeText(`Subject: ${fields.subject}\n\n${fields.body}`);
        showToast("Follow-up copied.", "success");
        return;
      }
      if (button.dataset.fuSave !== undefined) {
        await followUpCall(noticeId, followUpId, "", "PATCH", fields);
        showToast("Draft saved.", "success");
        return;
      }
      if (button.dataset.fuManual !== undefined) {
        await followUpCall(noticeId, followUpId, "", "PATCH", { status: "sent" });
        showToast("Marked as sent. The next follow-up counts from today.", "success");
        return;
      }
      if (button.dataset.fuDiscard !== undefined) {
        if (!window.confirm("Discard this follow-up draft? The next one is drafted on the usual schedule.")) return;
        await followUpCall(noticeId, followUpId, "", "PATCH", { status: "dismissed" });
        return;
      }
      const provider = button.dataset.fuSend === "outlook" ? "outlook" : "gmail";
      const service = provider === "outlook" ? "Outlook" : "Gmail";
      if (!window.confirm(`Send this follow-up to ${fields.to} from your ${service} account?`)) return;
      const send = async () => {
        button.disabled = true;
        try {
          await followUpCall(noticeId, followUpId, "/send", "POST", { ...fields, provider });
          showToast(`Follow-up sent from ${service}.`, "success");
        } catch (error) {
          showToast(error.message, "error");
          if (provider === "outlook") window.MicrosoftConnection?.refresh();
        } finally { button.disabled = false; }
      };
      // Connect the account first when needed, like the Deliverable does.
      if (provider === "outlook" && window.MicrosoftConnection) await window.MicrosoftConnection.run("mail", send);
      else if (provider === "gmail" && typeof runWithGooglePermission === "function") await runWithGooglePermission("gmail", send);
      else await send();
    } catch (error) {
      showToast(error.message || "The follow-up could not be updated.", "error");
    }
  }

  // ---- settings ----------------------------------------------------------------------------

  function openSettings() {
    const form = $("noticeTrackerSettings");
    if (!form || !state.settings) return;
    $("noticeSettingsDays").value = (state.settings.reminderDays || []).join(", ");
    $("noticeSettingsOverdue").value = String(state.settings.overdueEveryDays ?? 7);
    $("noticeSettingsAssignee").checked = Boolean(state.settings.notifyAssignee);
    $("noticeSettingsAdmins").checked = Boolean(state.settings.notifyFirmAdmins);
    $("noticeSettingsFollowUps").checked = state.settings.followUpsEnabled !== false;
    $("noticeSettingsFarDays").value = String(state.settings.followUpFarDays ?? 20);
    $("noticeSettingsNearDays").value = String(state.settings.followUpNearDays ?? 10);
    $("noticeSettingsEveryFar").value = String(state.settings.followUpEveryFar ?? 5);
    $("noticeSettingsEveryMid").value = String(state.settings.followUpEveryMid ?? 3);
    $("noticeSettingsEveryNear").value = String(state.settings.followUpEveryNear ?? 1);
    form.hidden = false;
  }

  async function saveSettings(event) {
    event.preventDefault();
    try {
      const { settings } = await api("/settings", {
        method: "PUT",
        body: JSON.stringify({
          ...(state.settings || {}),
          reminderDays: $("noticeSettingsDays").value,
          overdueEveryDays: Number($("noticeSettingsOverdue").value || 0),
          notifyAssignee: $("noticeSettingsAssignee").checked,
          notifyFirmAdmins: $("noticeSettingsAdmins").checked,
          followUpsEnabled: $("noticeSettingsFollowUps").checked,
          followUpFarDays: Number($("noticeSettingsFarDays").value || 0),
          followUpNearDays: Number($("noticeSettingsNearDays").value || 0),
          followUpEveryFar: Number($("noticeSettingsEveryFar").value || 0),
          followUpEveryMid: Number($("noticeSettingsEveryMid").value || 0),
          followUpEveryNear: Number($("noticeSettingsEveryNear").value || 0),
        }),
      });
      state.settings = settings;
      $("noticeTrackerSettings").hidden = true;
      const reminders = settings.reminderDays.length
        ? `Reminders: ${settings.reminderDays.join(", ")} days before the due date${settings.overdueEveryDays ? `, then every ${settings.overdueEveryDays} days once overdue` : ""}.`
        : "Reminders before the due date are off.";
      const followUps = settings.followUpsEnabled
        ? ` Follow-ups: every ${settings.followUpEveryFar} days with more than ${settings.followUpFarDays} days left, every ${settings.followUpEveryMid} in between, every ${settings.followUpEveryNear} with ${settings.followUpNearDays} or less.`
        : " Follow-up drafts are off.";
      showToast(reminders + followUps, "success");
      refresh();
    } catch (error) { showToast(error.message, "error"); }
  }

  // ---- views and wiring ----------------------------------------------------------------------

  function showView(view) {
    state.view = view === "tracker" ? "tracker" : "analyze";
    const tracker = state.view === "tracker";
    document.querySelectorAll("#noticesPanel .notice-analyze-view").forEach((el) => { el.hidden = tracker; });
    const panel = $("noticeTrackerView");
    if (panel) panel.hidden = !tracker;
    $("noticeViewAnalyze")?.classList.toggle("active", !tracker);
    $("noticeViewTracker")?.classList.toggle("active", tracker);
    $("noticeViewAnalyze")?.setAttribute("aria-selected", String(!tracker));
    $("noticeViewTracker")?.setAttribute("aria-selected", String(tracker));
    if (tracker) {
      bindTable();
      render();
      refresh();
      if (!state.users.length) loadOptions().then(render).catch(() => null);
    }
  }

  function onNoticesOpened() {
    loadOptions().catch(() => null);
    refresh();
  }

  function setup() {
    $("noticeViewAnalyze")?.addEventListener("click", () => showView("analyze"));
    $("noticeViewTracker")?.addEventListener("click", () => showView("tracker"));
    $("noticeAssignee")?.addEventListener("change", (event) => {
      const field = $("noticeAssigneeEmailField");
      if (field) field.hidden = event.target.value !== "email";
    });
    ["noticeTrackerSearch", "noticeTrackerStatusFilter", "noticeTrackerDueFilter"].forEach((id) => {
      $(id)?.addEventListener(id === "noticeTrackerSearch" ? "input" : "change", render);
    });
    $("noticeTrackerExport")?.addEventListener("click", () => { window.location.href = `${API_BASE_URL}/api/notices/tracker/export.xlsx`; });
    $("noticeTrackerSettingsButton")?.addEventListener("click", openSettings);
    $("noticeSettingsCancel")?.addEventListener("click", () => { $("noticeTrackerSettings").hidden = true; });
    $("noticeTrackerSettings")?.addEventListener("submit", saveSettings);
    $("noticesModeButton")?.addEventListener("click", onNoticesOpened);
    document.addEventListener("click", (event) => {
      if (event.target.closest("[data-open-notice-tracker]")) showView("tracker");
    });
    // The reminder emails link to /?tab=notices.
    try {
      if (new URLSearchParams(window.location.search).get("tab") === "notices" && typeof setWorkspaceMode === "function") {
        setTimeout(() => { setWorkspaceMode("notices"); onNoticesOpened(); showView("tracker"); }, 0);
      }
    } catch (_) { /* no deep link */ }
  }

  document.addEventListener("DOMContentLoaded", setup);
  return { saveAnalysis, savedBanner, refresh, showView, loadOptions };
})();
