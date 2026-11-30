"use strict";
// Notice Tracker por API, con el servidor real (DATA_DIR temporal, sin Claude ni mail): un
// notice guardado por una firma no lo ve, baja, edita ni borra otra; el archivo queda cifrado;
// solo un firm_admin cambia los recordatorios. Datos inventados.
const { test, before, after } = require("node:test");
const assert = require("node:assert");
const { spawn } = require("node:child_process");
const crypto = require("node:crypto");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");

const ROOT = path.join(__dirname, "..");
const PORT = 8237;
const BASE = `http://127.0.0.1:${PORT}`;
let child = null;
let dataDir = null;
const jars = {};

function hashPassword(pw) {
  const salt = crypto.randomBytes(12).toString("base64url");
  return `pbkdf2$210000$${salt}$${crypto.pbkdf2Sync(pw, salt, 210000, 32, "sha256").toString("base64url")}`;
}

async function login(username) {
  const res = await fetch(`${BASE}/api/login`, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ username, password: "NoticeTest12345!" }) });
  assert.strictEqual(res.status, 200, `login ${username}`);
  jars[username] = (res.headers.get("set-cookie") || "").split(";")[0];
}

async function api(user, method, pathName, body) {
  const res = await fetch(`${BASE}${pathName}`, { method, headers: { "content-type": "application/json", cookie: jars[user] }, ...(body ? { body: JSON.stringify(body) } : {}) });
  const text = await res.text();
  let json = {};
  try { json = JSON.parse(text); } catch (_) { /* binary */ }
  return { status: res.status, json, text, type: res.headers.get("content-type") };
}

before(async () => {
  dataDir = fs.mkdtempSync(path.join(os.tmpdir(), "notice-api-test-"));
  const hash = hashPassword("NoticeTest12345!");
  fs.writeFileSync(path.join(dataDir, "users.json"), JSON.stringify({
    users: [
      { username: "prep_a", passwordHash: hash, role: "user", displayName: "Prep A", email: "prep.a@firm-a.example", tenantId: "firm-a", active: true },
      { username: "boss_a", passwordHash: hash, role: "firm_admin", displayName: "Boss A", email: "boss.a@firm-a.example", tenantId: "firm-a", active: true },
      { username: "prep_b", passwordHash: hash, role: "user", displayName: "Prep B", email: "prep.b@firm-b.example", tenantId: "firm-b", active: true },
      // Sin firma (tenant por defecto): gente de distintas empresas que no se tiene que ver.
      { username: "solo_1", passwordHash: hash, role: "user", displayName: "Solo One", email: "one@solo.example", tenantId: "rag-tax-ai", active: true },
      { username: "solo_2", passwordHash: hash, role: "user", displayName: "Solo Two", email: "two@solo.example", tenantId: "rag-tax-ai", active: true },
      { username: "solo_admin", passwordHash: hash, role: "firm_admin", displayName: "Default Firm Admin", email: "fa@solo.example", tenantId: "rag-tax-ai", active: true },
    ],
    budgetGroups: [],
  }));
  child = spawn(process.execPath, ["server.js"], {
    cwd: ROOT,
    env: { ...process.env, DATA_DIR: dataDir, PORT: String(PORT), HOST: "127.0.0.1", AUTH_SECRET: "notice-api-test-secret-0123456789-0123456789", DATABASE_URL: "", ANTHROPIC_API_KEY: "", TOKEN_ENCRYPTION_KEY: crypto.randomBytes(32).toString("base64"), ACCESS_REQUEST_SMTP_HOST: "", NOTICE_REMINDERS: "off" },
    stdio: ["ignore", "pipe", "pipe"],
  });
  let log = "";
  child.stdout.on("data", (d) => { log += d; });
  child.stderr.on("data", (d) => { log += d; });
  const deadline = Date.now() + 60000;
  while (Date.now() < deadline) {
    try { if ((await fetch(`${BASE}/login`)).status === 200) break; } catch (_) { /* booting */ }
    await new Promise((r) => setTimeout(r, 300));
  }
  for (const user of ["prep_a", "boss_a", "prep_b", "solo_1", "solo_2", "solo_admin"]) await login(user);
}, { timeout: 75000 });

after(() => {
  if (child) child.kill();
  try { if (dataDir) fs.rmSync(dataDir, { recursive: true, force: true }); } catch (_) {}
});

let noticeId = "";

test("una firma guarda un notice con vencimiento calculado y archivo cifrado", async () => {
  const created = await api("prep_a", "POST", "/api/notices/tracker", {
    clientName: "Sample Client LLC",
    assignee: { type: "user", username: "prep_a" },
    analysis: { noticeType: "CP2000", issuingAuthority: "IRS", taxYearAtIssue: "2024", noticeDate: "2026-11-02", responseDeadline: "30 days from the notice date", summary: "Unreported interest." },
    file: { name: "cp2000.pdf", type: "application/pdf", content: Buffer.from("%PDF-1.4 sample").toString("base64") },
  });
  assert.strictEqual(created.status, 200, created.text);
  const notice = created.json.notice;
  noticeId = notice.id;
  assert.deepStrictEqual([notice.dueDate, notice.dueDateSource, notice.status, notice.assignee.name], ["2026-12-02", "computed", "open", "Prep A"]);
  const stored = JSON.parse(fs.readFileSync(path.join(dataDir, "notice-files", `${noticeId}.json`), "utf8"));
  assert.strictEqual(stored.encrypted, true);
  assert.doesNotMatch(JSON.stringify(stored), /PDF-1\.4|JVBERi0/);
  const file = await api("prep_a", "GET", `/api/notices/tracker/${noticeId}/file`);
  assert.strictEqual(file.status, 200);
  assert.strictEqual(file.text, "%PDF-1.4 sample");
});

test("otra firma no lo ve, no lo baja, no lo edita ni lo borra", async () => {
  assert.strictEqual((await api("prep_b", "GET", "/api/notices/tracker")).json.notices.length, 0);
  assert.strictEqual((await api("prep_b", "GET", `/api/notices/tracker/${noticeId}/file`)).status, 404);
  assert.strictEqual((await api("prep_b", "PATCH", `/api/notices/tracker/${noticeId}`, { status: "resolved" })).status, 404);
  assert.strictEqual((await api("prep_b", "DELETE", `/api/notices/tracker/${noticeId}`)).status, 404);
  assert.deepStrictEqual((await api("prep_b", "GET", "/api/notices/tracker/assignees")).json.users.map((u) => u.username), ["prep_b"]);
  // Y tampoco puede asignarle un notice propio a alguien de otra firma.
  const foreign = await api("prep_b", "POST", "/api/notices/tracker", { assignee: { type: "user", username: "prep_a" }, analysis: { noticeType: "CP14" } });
  assert.strictEqual(foreign.status, 400);
  assert.strictEqual((await api("prep_a", "GET", "/api/notices/tracker")).json.notices.length, 1, "la firma A sigue con su notice");
});

test("los de la firma lo editan: estado, vencimiento a mano y asignacion a un mail", async () => {
  const changed = await api("boss_a", "PATCH", `/api/notices/tracker/${noticeId}`, { status: "waiting_client", waitingClient: { email: "client@sample.example" }, dueDate: "12/20/2026", assignee: { type: "email", email: "Partner@Outside.example" } });
  assert.strictEqual(changed.status, 200, changed.text);
  const notice = changed.json.notice;
  assert.deepStrictEqual([notice.status, notice.dueDate, notice.dueDateSource, notice.assignee.email], ["waiting_client", "2026-12-20", "manual", "partner@outside.example"]);
  assert.strictEqual((await api("boss_a", "PATCH", `/api/notices/tracker/${noticeId}`, { dueDate: "not a date" })).status, 400);
  assert.strictEqual((await api("boss_a", "PATCH", `/api/notices/tracker/${noticeId}`, { status: "lost" })).status, 400);
});

test("solo un firm_admin cambia los recordatorios de su firma", async () => {
  assert.strictEqual((await api("prep_a", "PUT", "/api/notices/tracker/settings", { reminderDays: [1] })).status, 403);
  const saved = await api("boss_a", "PUT", "/api/notices/tracker/settings", { reminderDays: "10, 5", overdueEveryDays: 2 });
  assert.strictEqual(saved.status, 200);
  assert.deepStrictEqual(saved.json.settings.reminderDays, [10, 5]);
  assert.deepStrictEqual((await api("prep_b", "GET", "/api/notices/tracker")).json.settings.reminderDays, [15, 7, 3, 1], "la otra firma conserva los suyos");
});

test("el Excel sale con la firma correcta y el link al archivo", async () => {
  const excel = await api("prep_a", "GET", "/api/notices/tracker/export.xlsx");
  assert.strictEqual(excel.status, 200);
  assert.match(excel.type, /spreadsheetml/);
  const empty = await api("prep_b", "GET", "/api/notices/tracker/export.xlsx");
  assert.strictEqual(empty.status, 200);
  assert.ok(empty.text.length < excel.text.length, "el de la otra firma no trae filas");
});

test("borrar quita el notice y su archivo", async () => {
  assert.strictEqual((await api("boss_a", "DELETE", `/api/notices/tracker/${noticeId}`)).status, 200);
  assert.strictEqual(fs.existsSync(path.join(dataDir, "notice-files", `${noticeId}.json`)), false);
  assert.strictEqual((await api("prep_a", "GET", "/api/notices/tracker")).json.notices.length, 0);
});

test("sin firma, cada uno trabaja solo: sus notices, sus clientes y solo el en Assign to", async () => {
  const clientOf2 = await api("solo_2", "POST", "/api/clients", { name: "Solo Two Client" });
  assert.strictEqual(clientOf2.status, 200, clientOf2.text);
  const client2 = clientOf2.json.client || clientOf2.json;
  const clientOf1 = await api("solo_1", "POST", "/api/clients", { name: "Solo One Client" });
  assert.deepStrictEqual((await api("solo_1", "GET", "/api/notices/tracker/clients")).json.clients.map((c) => c.name), ["Solo One Client"]);
  assert.deepStrictEqual((await api("solo_1", "GET", "/api/notices/tracker/assignees")).json.users.map((u) => u.username), ["solo_1"]);
  // No puede guardar un notice con el cliente de otro ni asignarselo a otro.
  assert.ok([403, 404].includes((await api("solo_1", "POST", "/api/notices/tracker", { clientId: client2.id, analysis: { noticeType: "CP14" } })).status));
  assert.strictEqual((await api("solo_1", "POST", "/api/notices/tracker", { assignee: { type: "user", username: "solo_2" }, analysis: { noticeType: "CP14" } })).status, 400);
  const mine = await api("solo_1", "POST", "/api/notices/tracker", { clientId: (clientOf1.json.client || clientOf1.json).id, assignee: { type: "user", username: "solo_1" }, analysis: { noticeType: "CP2000", noticeDate: "2026-11-02" } });
  assert.strictEqual(mine.status, 200, mine.text);
  const id = mine.json.notice.id;
  // El otro usuario sin firma, y el firm_admin del tenant por defecto, no lo ven ni lo tocan.
  for (const other of ["solo_2", "solo_admin"]) {
    assert.strictEqual((await api(other, "GET", "/api/notices/tracker")).json.notices.length, 0, other);
    assert.strictEqual((await api(other, "PATCH", `/api/notices/tracker/${id}`, { status: "resolved" })).status, 404, other);
    assert.strictEqual((await api(other, "GET", `/api/notices/tracker/${id}/file`)).status, 404, other);
  }
  assert.strictEqual((await api("solo_admin", "PUT", "/api/notices/tracker/settings", { reminderDays: [1] })).status, 403, "sin firma no hay administrador de firma");
  assert.strictEqual((await api("solo_1", "GET", "/api/notices/tracker")).json.notices.length, 1);
});

test("sin firma, un firm_admin es un usuario comun: no lista ni crea usuarios, no ve el uso ni arma el Drive de la firma", async () => {
  assert.strictEqual((await api("solo_admin", "GET", "/api/auth/status")).json.role, "user");
  assert.strictEqual((await api("solo_admin", "GET", "/api/admin/users")).status, 403);
  assert.strictEqual((await api("solo_admin", "POST", "/api/admin/users", { username: "intruso", email: "x@solo.example", password: "IntrusoTest12345!" })).status, 403);
  assert.strictEqual((await api("solo_admin", "PUT", "/api/admin/users/solo_1/password", { password: "OtraClave12345678!" })).status, 403);
  assert.strictEqual((await api("solo_admin", "GET", "/api/usage/summary")).status, 403);
  assert.strictEqual((await api("solo_admin", "GET", "/api/firm-drive")).json.canManage, false);
  assert.strictEqual((await api("solo_1", "GET", "/api/notices/tracker")).status, 200, "solo_1 sigue entrando con su clave");
  // Con firma de verdad, el firm_admin sigue administrando la suya.
  assert.strictEqual((await api("boss_a", "GET", "/api/auth/status")).json.role, "firm_admin");
  assert.deepStrictEqual((await api("boss_a", "GET", "/api/admin/users")).json.users.map((u) => u.username).sort(), ["boss_a", "prep_a"]);
});
