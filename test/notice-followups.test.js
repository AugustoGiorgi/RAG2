"use strict";
// Seguimiento a clientes con el servidor real (DATA_DIR temporal, sin Claude; un SMTP falso
// guarda los mails en memoria). La corrida automatica arma el borrador cuando toca y le avisa al
// asignado; al cliente no le llega nada. Despues, por API: editar, descartar, marcar enviado,
// pasar a "Waiting on client" pide el mail, y salir de ese estado aparta los borradores.
// Datos inventados.
const { test, before, after } = require("node:test");
const assert = require("node:assert");
const { spawn } = require("node:child_process");
const crypto = require("node:crypto");
const fs = require("node:fs");
const net = require("node:net");
const os = require("node:os");
const path = require("node:path");
const nt = require("../lib/notice-tracker");

const ROOT = path.join(__dirname, "..");
const PORT = 8239;
const SMTP_PORT = 2537;
const BASE = `http://127.0.0.1:${PORT}`;
let child = null;
let smtp = null;
let dataDir = null;
let cookie = "";
const mails = [];

function hashPassword(pw) {
  const salt = crypto.randomBytes(12).toString("base64url");
  return `pbkdf2$210000$${salt}$${crypto.pbkdf2Sync(pw, salt, 210000, 32, "sha256").toString("base64url")}`;
}

function fakeSmtp() {
  return net.createServer((socket) => {
    let buffer = "";
    let inData = false;
    let current = { to: "", data: "" };
    socket.write("220 fake\r\n");
    socket.on("data", (chunk) => {
      buffer += chunk.toString("utf8");
      let index;
      while ((index = buffer.indexOf("\r\n")) !== -1) {
        const line = buffer.slice(0, index);
        buffer = buffer.slice(index + 2);
        if (inData) {
          if (line === ".") { inData = false; mails.push({ to: current.to, subject: (current.data.match(/^Subject: (.*)$/m) || [])[1] || "" }); current = { to: "", data: "" }; socket.write("250 ok\r\n"); }
          else current.data += `${line}\n`;
          continue;
        }
        const command = line.toUpperCase();
        if (command.startsWith("RCPT TO")) { current.to = (line.match(/<([^>]*)>/) || [])[1] || ""; socket.write("250 ok\r\n"); }
        else if (command === "DATA") { inData = true; socket.write("354 go\r\n"); }
        else if (command === "QUIT") { socket.write("221 bye\r\n"); socket.end(); }
        else socket.write("250 ok\r\n");
      }
    });
  });
}

async function api(method, pathName, body) {
  const res = await fetch(`${BASE}${pathName}`, { method, headers: { "content-type": "application/json", cookie }, ...(body ? { body: JSON.stringify(body) } : {}) });
  return { status: res.status, json: await res.json().catch(() => ({})) };
}

const today = nt.todayIso();
const sixDaysAgo = nt.addDays(today, -6);

before(async () => {
  dataDir = fs.mkdtempSync(path.join(os.tmpdir(), "notice-followups-test-"));
  const hash = hashPassword("FollowUpTest12345!");
  fs.writeFileSync(path.join(dataDir, "users.json"), JSON.stringify({
    users: [
      { username: "prep_a", passwordHash: hash, role: "user", displayName: "Prep A", email: "prep.a@firm-a.example", tenantId: "firm-a", active: true },
      { username: "boss_a", passwordHash: hash, role: "firm_admin", displayName: "Boss A", email: "boss.a@firm-a.example", tenantId: "firm-a", active: true },
    ],
    budgetGroups: [],
  }));
  // A notice waiting on the client for 6 days, due in 25: at more than 20 days left the pace is
  // every 5 days, so a follow-up is due today.
  fs.writeFileSync(path.join(dataDir, "notice_tracker.json"), JSON.stringify({
    tenants: {
      "firm-a": {
        settings: {},
        notices: [{
          id: "n-wait", tenantId: "firm-a", clientName: "Sample Client LLC", noticeType: "CP2000", issuingAuthority: "IRS", taxYear: "2024",
          dueDate: nt.addDays(today, 25), status: "waiting_client", createdBy: "prep_a",
          assignee: { type: "user", username: "prep_a", name: "Prep A" },
          waitingClient: { email: "client@sample-client.example", name: "Sam", request: "The 1099-INT from First Bank.", since: sixDaysAgo },
          followUps: [], reminders: { d30: "x" }, history: [],
        }],
      },
    },
  }));
  smtp = fakeSmtp();
  await new Promise((resolve) => smtp.listen(SMTP_PORT, "127.0.0.1", resolve));
  child = spawn(process.execPath, ["server.js"], {
    cwd: ROOT,
    env: {
      ...process.env, DATA_DIR: dataDir, PORT: String(PORT), HOST: "127.0.0.1", DATABASE_URL: "", ANTHROPIC_API_KEY: "",
      AUTH_SECRET: "followups-test-secret-0123456789-0123456789", TOKEN_ENCRYPTION_KEY: crypto.randomBytes(32).toString("base64"),
      PASSWORD_RESET_TRANSPORT: "smtp", ACCESS_REQUEST_SMTP_HOST: "127.0.0.1", ACCESS_REQUEST_SMTP_PORT: String(SMTP_PORT), ACCESS_REQUEST_SMTP_STARTTLS: "false",
      NOTICE_REMINDERS: "on", NOTICE_REMINDERS_DELAY_MS: "1500",
    },
    stdio: ["ignore", "pipe", "pipe"],
  });
  const deadline = Date.now() + 60000;
  while (Date.now() < deadline) {
    try { if ((await fetch(`${BASE}/login`)).status === 200) break; } catch (_) { /* booting */ }
    await new Promise((r) => setTimeout(r, 300));
  }
  const login = await fetch(`${BASE}/api/login`, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ username: "prep_a", password: "FollowUpTest12345!" }) });
  cookie = (login.headers.get("set-cookie") || "").split(";")[0];
}, { timeout: 75000 });

after(() => {
  if (child) child.kill();
  if (smtp) smtp.close();
  try { if (dataDir) fs.rmSync(dataDir, { recursive: true, force: true }); } catch (_) {}
});

async function waitFor(check, ms = 15000) {
  const deadline = Date.now() + ms;
  while (Date.now() < deadline) {
    const value = await check();
    if (value) return value;
    await new Promise((r) => setTimeout(r, 300));
  }
  return null;
}

test("la corrida automatica arma el borrador y le avisa al asignado; al cliente no le llega nada", async () => {
  const notice = await waitFor(async () => {
    const { json } = await api("GET", "/api/notices/tracker");
    const found = (json.notices || []).find((n) => n.id === "n-wait");
    return found && (found.followUps || []).length ? found : null;
  });
  assert.ok(notice, "aparecio un borrador");
  const draft = notice.followUps[0];
  assert.deepStrictEqual([draft.status, draft.number, draft.auto, draft.to], ["draft", 1, true, "client@sample-client.example"]);
  assert.match(draft.subject, /^Follow-up on your CP2000 - response due /);
  assert.match(draft.body, /^Hello Sam,/);
  assert.match(draft.body, /The 1099-INT from First Bank\./);
  assert.match(draft.body, /Thank you,\nPrep A$/);
  assert.deepStrictEqual(notice.nextFollowUp.pendingDraft, true);
  const told = await waitFor(() => mails.find((mail) => /Follow-up draft ready/.test(mail.subject)));
  assert.ok(told, "llego el aviso");
  assert.strictEqual(told.to, "prep.a@firm-a.example");
  assert.ok(!mails.some((mail) => mail.to === "client@sample-client.example"), "nada al cliente");
});

test("el borrador se edita, se marca enviado y el proximo cuenta desde hoy", async () => {
  const { json } = await api("GET", "/api/notices/tracker");
  const draft = json.notices.find((n) => n.id === "n-wait").followUps[0];
  const edited = await api("PATCH", `/api/notices/tracker/n-wait/followups/${draft.id}`, { subject: "Edited subject", body: "Edited body" });
  assert.strictEqual(edited.status, 200);
  assert.strictEqual(edited.json.notice.followUps[0].subject, "Edited subject");
  assert.strictEqual((await api("PATCH", `/api/notices/tracker/n-wait/followups/${draft.id}`, { to: "not-an-email" })).status, 400);
  const sent = await api("PATCH", `/api/notices/tracker/n-wait/followups/${draft.id}`, { status: "sent" });
  assert.strictEqual(sent.json.notice.followUps[0].status, "sent");
  assert.deepStrictEqual([sent.json.notice.nextFollowUp.date, sent.json.notice.nextFollowUp.interval], [nt.addDays(today, 5), 5]);
  assert.strictEqual((await api("PATCH", `/api/notices/tracker/n-wait/followups/${draft.id}`, { status: "dismissed" })).status, 409, "uno enviado ya no se toca");
});

test("enviar desde una cuenta no conectada no marca nada como enviado", async () => {
  const drafted = await api("POST", "/api/notices/tracker/n-wait/followups");
  assert.strictEqual(drafted.status, 200);
  assert.strictEqual((await api("POST", "/api/notices/tracker/n-wait/followups")).status, 409, "uno por vez");
  const draft = drafted.json.notice.followUps.find((f) => f.status === "draft");
  assert.match(draft.body, /This is our second follow-up/);
  const gmail = await api("POST", `/api/notices/tracker/n-wait/followups/${draft.id}/send`, { provider: "gmail" });
  assert.ok([401, 403].includes(gmail.status), `gmail ${gmail.status}`);
  const outlook = await api("POST", `/api/notices/tracker/n-wait/followups/${draft.id}/send`, { provider: "outlook" });
  assert.ok(outlook.status >= 400, `outlook ${outlook.status}`);
  const { json } = await api("GET", "/api/notices/tracker");
  assert.strictEqual(json.notices.find((n) => n.id === "n-wait").followUps.find((f) => f.id === draft.id).status, "draft");
});

test("salir de Waiting on client aparta los borradores; volver pide el mail del cliente", async () => {
  const replied = await api("PATCH", "/api/notices/tracker/n-wait", { status: "open" });
  assert.strictEqual(replied.status, 200);
  assert.ok(replied.json.notice.followUps.every((f) => f.status !== "draft"));
  assert.strictEqual(replied.json.notice.nextFollowUp, null);
  const created = await api("POST", "/api/notices/tracker", { clientName: "Other Client", analysis: { noticeType: "CP14" } });
  const id = created.json.notice.id;
  assert.strictEqual((await api("PATCH", `/api/notices/tracker/${id}`, { status: "waiting_client" })).status, 400, "sin mail no");
  const waiting = await api("PATCH", `/api/notices/tracker/${id}`, { status: "waiting_client", waitingClient: { email: "Other@Client.example", request: "Signed Form 8821" } });
  assert.strictEqual(waiting.status, 200);
  assert.deepStrictEqual([waiting.json.notice.waitingClient.email, waiting.json.notice.waitingClient.since], ["other@client.example", today]);
  assert.strictEqual((await api("POST", `/api/notices/tracker/${id}/followups/nope/send`, {})).status, 404);
});

test("tres notices guardados seguidos reciben sus tres avisos enseguida, no uno solo", async () => {
  const before = mails.length;
  const cases = [["burst1@example.com", nt.addDays(today, -2)], ["burst2@example.com", today], ["burst3@example.com", nt.addDays(today, 5)]];
  for (const [email, due] of cases) {
    const created = await api("POST", "/api/notices/tracker", { clientName: `Burst ${email}`, assignee: { type: "email", email }, analysis: { noticeType: "CP501", responseDueDate: due } });
    assert.strictEqual(created.status, 200);
  }
  const arrived = await waitFor(() => {
    const to = mails.slice(before).map((mail) => mail.to);
    return cases.every(([email]) => to.includes(email)) ? to : null;
  });
  assert.ok(arrived, `llegaron solo a: ${mails.slice(before).map((mail) => mail.to).join(", ")}`);
});
