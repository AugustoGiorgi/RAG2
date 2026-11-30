"use strict";
// Registro de notices por cliente: vencimiento leido o calculado, recordatorios, destinatarios,
// el mail y las filas del Excel. Datos inventados.
const { test } = require("node:test");
const assert = require("node:assert");
const nt = require("../lib/notice-tracker");

test("las fechas se leen en los formatos de un notice", () => {
  assert.strictEqual(nt.parseDate("2026-12-15"), "2026-12-15");
  assert.strictEqual(nt.parseDate("12/15/2026"), "2026-12-15");
  assert.strictEqual(nt.parseDate("Respond by December 15, 2026."), "2026-12-15");
  assert.strictEqual(nt.parseDate("Sept 3, 2026"), "2026-09-03");
  assert.strictEqual(nt.parseDate("15 Dec 2026"), "2026-12-15");
  assert.strictEqual(nt.parseDate("30 days from notice date"), "");
  assert.strictEqual(nt.parseDate("02/30/2026"), "", "una fecha que no existe no se acepta");
});

test("vence la fecha impresa; si no hay, la calcula por tipo de notice", () => {
  const printed = nt.computeDueDate({ noticeType: "CP2000", noticeDate: "2026-11-02", printedDueDate: "December 2, 2026" });
  assert.deepStrictEqual([printed.dueDate, printed.source, printed.check], ["2026-12-02", "printed", ""]);
  const computed = nt.computeDueDate({ noticeType: "CP2000 Underreporter", noticeDate: "11/02/2026", printedDueDate: "30 days from notice date" });
  assert.deepStrictEqual([computed.dueDate, computed.source], ["2026-12-02", "computed"]);
  assert.match(computed.basis, /CP2000: respond within 30 days.*notice dated 2026-11-02/);
  const deficiency = nt.computeDueDate({ noticeType: "CP3219A Notice of Deficiency", noticeDate: "2026-10-01" });
  assert.strictEqual(deficiency.dueDate, "2026-12-30", "90 dias para ir a Tax Court");
  assert.strictEqual(nt.computeDueDate({ noticeType: "CP14", noticeDate: "2026-11-02" }).dueDate, "2026-11-23");
  assert.strictEqual(nt.computeDueDate({ noticeType: "LT11", noticeDate: "2026-11-02" }).dueDate, "2026-12-02");
  assert.strictEqual(nt.responseWindowFor("CP14I"), null, "CP14I no es CP14");
});

test("si la fecha impresa y la calculada no coinciden, se marca para confirmar", () => {
  const result = nt.computeDueDate({ noticeType: "CP2000", noticeDate: "2026-11-02", printedDueDate: "2026-11-15" });
  assert.strictEqual(result.dueDate, "2026-11-15", "manda la impresa");
  assert.match(result.check, /prints 2026-11-15.*gives 2026-12-02.*Confirm/);
});

test("sin fecha impresa ni regla, queda para cargar a mano", () => {
  const result = nt.computeDueDate({ noticeType: "State audit letter", noticeDate: "2026-11-02" });
  assert.deepStrictEqual([result.dueDate, result.source], ["", "missing"]);
  assert.match(result.check, /Set the due date by hand/);
});

test("los de embargo o gravamen son urgentes", () => {
  assert.strictEqual(nt.isUrgentNotice("LT11 Final Notice of Intent to Levy"), true);
  assert.strictEqual(nt.isUrgentNotice("CP504"), true);
  assert.strictEqual(nt.isUrgentNotice("CP2000"), false);
  assert.strictEqual(nt.isUrgentNotice("CP2000", "CRITICAL"), true);
});

test("la configuracion de la firma se limpia y tiene valores por defecto", () => {
  assert.deepStrictEqual(nt.normalizeSettings({}).reminderDays, [15, 7, 3, 1]);
  const custom = nt.normalizeSettings({ reminderDays: "10, 5, 5, 1, 500, x", overdueEveryDays: 3, notifyFirmAdmins: false, followUpEveryFar: 4 });
  assert.deepStrictEqual(custom.reminderDays, [10, 5, 1]);
  assert.strictEqual(custom.overdueEveryDays, 3);
  assert.strictEqual(custom.notifyFirmAdmins, false);
  assert.strictEqual(custom.notifyAssignee, true);
  assert.strictEqual(custom.followUpEveryFar, 4);
  assert.strictEqual(nt.normalizeSettings({ followUpFarDays: 10, followUpNearDays: 15 }).followUpNearDays, 9, "el tramo cercano queda por debajo del lejano");
  assert.deepStrictEqual(nt.normalizeSettings({ reminderDays: [] }).reminderDays, [], "una firma puede apagar los avisos previos");
});

const settings = nt.normalizeSettings({});
const notice = (dueDate, extra = {}) => ({ id: "n1", status: "open", dueDate, reminders: {}, ...extra });

test("un solo recordatorio por vez: el umbral mas cercano", () => {
  assert.strictEqual(nt.reminderFor(notice("2026-12-31"), settings, "2026-11-27"), null, "faltan 34 dias");
  assert.deepStrictEqual(nt.reminderFor(notice("2026-12-10"), settings, "2026-11-27"), { key: "d15", kind: "upcoming", days: 13, threshold: 15 });
  // Llega con 5 dias: un aviso ya ("d7"), no 15 y 7 juntos.
  const arrived = notice("2026-12-02");
  const first = nt.reminderFor(arrived, settings, "2026-11-27");
  assert.strictEqual(first.key, "d7");
  const marked = nt.markReminderSent(arrived, first, "2026-11-27T12:00:00Z", settings);
  assert.ok(marked.reminders.d15 && marked.reminders.d7, "el de 15 queda cubierto");
  assert.strictEqual(nt.reminderFor(marked, settings, "2026-11-28"), null, "al dia siguiente no repite");
  assert.strictEqual(nt.reminderFor(marked, settings, "2026-11-29").key, "d3");
  assert.strictEqual(nt.reminderFor(marked, settings, "2026-12-02").key, "due-today");
});

test("vencido: aviso al vencer y despues cada N dias", () => {
  const late = notice("2026-11-20");
  assert.strictEqual(nt.reminderFor(late, settings, "2026-11-21").key, "overdue");
  const sent = nt.markReminderSent(late, { key: "overdue", kind: "overdue" }, "x", settings);
  assert.strictEqual(nt.reminderFor(sent, settings, "2026-11-25"), null);
  assert.strictEqual(nt.reminderFor(sent, settings, "2026-11-28").key, "overdue-1", "una semana despues");
  assert.strictEqual(nt.reminderFor(sent, nt.normalizeSettings({ overdueEveryDays: 0 }), "2026-12-20"), null, "0 = una sola vez");
});

test("respondidos, resueltos o sin fecha no reciben recordatorios", () => {
  assert.strictEqual(nt.reminderFor(notice("2026-11-28", { status: "response_sent" }), settings, "2026-11-27"), null);
  assert.strictEqual(nt.reminderFor(notice("2026-11-28", { status: "resolved" }), settings, "2026-11-27"), null);
  assert.strictEqual(nt.reminderFor(notice(""), settings, "2026-11-27"), null);
  assert.strictEqual(nt.reminderFor(notice("2026-11-28", { status: "waiting_client" }), settings, "2026-11-27").key, "d1");
});

test("destinatarios: el asignado y los administradores de la firma", () => {
  const users = [
    { username: "ana", email: "Ana@firm.example", tenantId: "firm-a", role: "user" },
    { username: "boss", email: "boss@firm.example", tenantId: "firm-a", role: "firm_admin" },
    { username: "other-boss", email: "boss@other.example", tenantId: "firm-b", role: "firm_admin" },
    { username: "gone", email: "gone@firm.example", tenantId: "firm-a", role: "firm_admin", active: false },
  ];
  assert.deepStrictEqual(nt.reminderRecipients({ assignee: { type: "user", username: "ana" } }, settings, users, "firm-a"), ["ana@firm.example", "boss@firm.example"]);
  assert.deepStrictEqual(nt.reminderRecipients({ assignee: { type: "email", email: "partner@outside.example" } }, settings, users, "firm-a"), ["partner@outside.example", "boss@firm.example"]);
  const onlyAdmins = nt.normalizeSettings({ notifyAssignee: false });
  assert.deepStrictEqual(nt.reminderRecipients({ assignee: { type: "user", username: "ana" } }, onlyAdmins, users, "firm-a"), ["boss@firm.example"]);
  const nobody = nt.normalizeSettings({ notifyAssignee: false, notifyFirmAdmins: false });
  assert.deepStrictEqual(nt.reminderRecipients({ createdBy: "ana" }, nobody, users, "firm-a"), ["ana@firm.example"], "si no hay nadie, quien lo cargo");
  // Un usuario de otra firma no recibe nada aunque se lo asigne.
  assert.deepStrictEqual(nt.reminderRecipients({ assignee: { type: "user", username: "other-boss" } }, onlyAdmins, users, "firm-a"), ["boss@firm.example"]);
});

test("el mail dice cuanto falta, a quien y como entrar", () => {
  const record = { noticeType: "CP2000", issuingAuthority: "IRS", clientName: "Sample Client LLC", taxYear: "2024", amount: "$1,250", dueDate: "2026-12-02", dueDateBasis: "Date printed on the notice", status: "open", assignee: { type: "user", name: "Ana Preparer" }, summary: "Unreported interest income." };
  const upcoming = nt.reminderEmail(record, { kind: "upcoming", days: 5 }, "https://app.example.com/");
  assert.strictEqual(upcoming.subject, "Notice due in 5 days: CP2000 - Sample Client LLC (2024)");
  assert.match(upcoming.bodyText, /Due date: 12\/02\/2026 \(Date printed on the notice\)/);
  assert.match(upcoming.bodyText, /Assigned to: Ana Preparer/);
  assert.match(upcoming.bodyText, /Open the Notice Tracker: https:\/\/app\.example\.com\/\?tab=notices/);
  assert.match(upcoming.bodyText, /\n\nClient: Sample Client LLC\n/);
  assert.strictEqual(nt.reminderEmail(record, { kind: "overdue", days: -1 }, "").subject, "OVERDUE notice (1 day late): CP2000 - Sample Client LLC (2024)");
  assert.strictEqual(nt.reminderEmail(record, { kind: "due-today", days: 0 }, "").subject, "Notice due TODAY: CP2000 - Sample Client LLC (2024)");
});

test("las filas del Excel van por vencimiento, con links", () => {
  const rows = nt.exportRows([
    { id: "b", clientName: "Later Co", noticeType: "CP14", dueDate: "2026-12-20", status: "open", file: { stored: true } },
    { id: "a", clientName: "Sooner Co", noticeType: "CP2000", dueDate: "2026-12-01", status: "waiting_client", overdueOnArrival: true, assignee: { type: "email", email: "x@y.example" }, cloudCopy: { url: "https://drive.example/file" } },
    { id: "c", clientName: "No Date Co", noticeType: "Letter", dueDate: "", status: "open" },
  ], "2026-11-27", "https://app.example.com");
  assert.deepStrictEqual(rows.map((row) => row.client), ["Sooner Co", "Later Co", "No Date Co"]);
  assert.deepStrictEqual([rows[0].dueDate, rows[0].daysLeft, rows[0].status, rows[0].assignedTo, rows[0].overdueOnArrival], ["12/01/2026", 4, "waiting client", "x@y.example", "Yes"]);
  assert.strictEqual(rows[1].fileLink, "https://app.example.com/api/notices/tracker/b/file");
  assert.strictEqual(rows[0].cloudLink, "https://drive.example/file");
  assert.strictEqual(rows[2].daysLeft, "");
});

test("el dia de hoy es el de la costa este, no el del reloj del servidor", () => {
  // 2026-11-28 03:00 UTC todavia es 27 de noviembre en Nueva York.
  assert.strictEqual(nt.todayIso(new Date("2026-11-28T03:00:00Z")), "2026-11-27");
  assert.strictEqual(nt.todayIso(new Date("2026-11-28T15:00:00Z")), "2026-11-28");
});

// ---- seguimiento a clientes ----------------------------------------------------------------

test("el seguimiento va segun la urgencia: 30 dias → cada 5, 10 o menos → todos los dias", () => {
  assert.strictEqual(nt.followUpInterval(30, settings), 5);
  assert.strictEqual(nt.followUpInterval(21, settings), 5);
  assert.strictEqual(nt.followUpInterval(20, settings), 3);
  assert.strictEqual(nt.followUpInterval(11, settings), 3);
  assert.strictEqual(nt.followUpInterval(10, settings), 1);
  assert.strictEqual(nt.followUpInterval(-4, settings), 1, "vencido: todos los dias");
  assert.strictEqual(nt.followUpInterval(NaN, settings), 5, "sin fecha: el ritmo lejano");
});

const waiting = (extra = {}) => ({
  id: "n1", status: "waiting_client", clientName: "Sample Client LLC", noticeType: "CP2000", issuingAuthority: "IRS", taxYear: "2024",
  dueDate: "2026-12-27", waitingClient: { email: "client@example.com", since: "2026-11-27", request: "The 1099-INT from First Bank." },
  followUps: [], ...extra,
});

test("un notice que vence en 30 dias: el primer seguimiento a los 5 dias, y despues se acelera", () => {
  const notice = waiting();
  assert.strictEqual(nt.followUpDue(notice, settings, "2026-12-01"), null, "a los 4 dias todavia no");
  const first = nt.followUpDue(notice, settings, "2026-12-02");
  assert.deepStrictEqual([first.date, first.interval, first.number, first.daysLeft], ["2026-12-02", 5, 1, 25]);
  // Mientras hay un borrador sin revisar no se arma otro.
  const pending = waiting({ followUps: [{ id: "f1", status: "draft", createdAt: "2026-12-02T12:00:00Z" }] });
  assert.strictEqual(nt.followUpDue(pending, settings, "2026-12-09"), null);
  // Enviado el 2 de diciembre: quedan 25 dias → el siguiente a los 5.
  const sent = waiting({ followUps: [{ id: "f1", status: "sent", sentAt: "2026-12-02T15:00:00Z" }] });
  assert.strictEqual(nt.followUpDue(sent, settings, "2026-12-06"), null);
  assert.strictEqual(nt.followUpDue(sent, settings, "2026-12-07").number, 2);
  // Ya con 9 dias de margen, todos los dias.
  const late = waiting({ followUps: [{ id: "f2", status: "sent", sentAt: "2026-12-17T15:00:00Z" }] });
  assert.strictEqual(nt.followUpDue(late, settings, "2026-12-18").interval, 1);
});

test("descartar un borrador tambien cuenta como contacto: no se rearma enseguida", () => {
  const dismissed = waiting({ followUps: [{ id: "f1", status: "dismissed", dismissedAt: "2026-12-02T15:00:00Z" }] });
  assert.strictEqual(nt.followUpDue(dismissed, settings, "2026-12-03"), null);
  assert.ok(nt.followUpDue(dismissed, settings, "2026-12-07"));
});

test("sin esperar al cliente, sin mail o con el seguimiento apagado, no hay borradores", () => {
  assert.strictEqual(nt.followUpDue(waiting({ status: "open" }), settings, "2026-12-20"), null);
  assert.strictEqual(nt.followUpDue(waiting({ waitingClient: { since: "2026-11-27" } }), settings, "2026-12-20"), null);
  assert.strictEqual(nt.followUpDue(waiting(), nt.normalizeSettings({ followUpsEnabled: false }), "2026-12-20"), null);
});

test("el borrador nombra el notice, lo que falta y se pone firme cerca del vencimiento", () => {
  const notice = waiting();
  const calm = nt.followUpDraft(notice, { number: 1, daysLeft: 25 }, { name: "Dana Preparer", firm: "Demo Firm CPA" });
  assert.strictEqual(calm.subject, "Follow-up on your CP2000 - response due 12/27/2026");
  assert.match(calm.body, /^Hello Sample Client LLC,\n\nWe are following up on the CP2000 notice from the IRS for tax year 2024\./);
  assert.match(calm.body, /What we need:\nThe 1099-INT from First Bank\./);
  assert.match(calm.body, /expects the response by 12\/27\/2026\./);
  assert.match(calm.body, /Thank you,\nDana Preparer\nDemo Firm CPA$/);
  assert.doesNotMatch(calm.body, /as soon as possible/);
  const urgent = nt.followUpDraft(notice, { number: 3, daysLeft: 4 }, {});
  assert.match(urgent.subject, /^Urgent: /);
  assert.match(urgent.body, /This is our third follow-up/);
  assert.match(urgent.body, /due in 4 days, so please send it as soon as possible/);
  assert.match(nt.followUpDraft(notice, { number: 2, daysLeft: -2 }, {}).body, /deadline has already passed/);
});

test("el aviso al asignado dice que no se mando nada al cliente", () => {
  const mail = nt.followUpReadyEmail(waiting(), { to: "client@example.com" }, "https://app.example.com");
  assert.strictEqual(mail.subject, "Follow-up draft ready: CP2000 - Sample Client LLC (2024)");
  assert.match(mail.bodyText, /ready for your review\. Nothing has been sent to the client\./);
  assert.match(mail.bodyText, /\?tab=notices/);
});
