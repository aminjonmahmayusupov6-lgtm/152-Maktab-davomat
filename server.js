const express = require("express");
const session = require("express-session");
const PgSession = require("connect-pg-simple")(session);
const { Pool } = require("pg");
const bcrypt = require("bcryptjs");
const crypto = require("crypto");
const rateLimit = require("express-rate-limit");
const helmet = require("helmet");
const path = require("path");

if (!process.env.DATABASE_URL) throw new Error("DATABASE_URL environment variable is required");
if (!process.env.SESSION_SECRET) throw new Error("SESSION_SECRET environment variable is required");

const app = express();
const pool = new Pool({
  connectionString: process.env.DATABASE_URL,
  ssl: process.env.NODE_ENV === "production" ? { rejectUnauthorized: false } : false
});
app.set("trust proxy", 1);
app.use(helmet({ contentSecurityPolicy: false }));
app.use(express.json({ limit: "2mb" }));
app.use(session({
  store: new PgSession({ pool, tableName: "davomat_pro_sessions", createTableIfMissing: true }),
  name: "davomat.sid",
  secret: process.env.SESSION_SECRET,
  resave: false,
  saveUninitialized: false,
  cookie: { httpOnly: true, sameSite: "lax", secure: process.env.NODE_ENV === "production", maxAge: 8 * 60 * 60 * 1000 }
}));
app.use(express.static(path.join(__dirname, "public")));
const loginLimiter = rateLimit({ windowMs: 15 * 60 * 1000, limit: 10, standardHeaders: true, legacyHeaders: false });

async function initDb() {
  await pool.query(`
    CREATE TABLE IF NOT EXISTS dp_students (
      id BIGSERIAL PRIMARY KEY,
      surname TEXT NOT NULL,
      given_name TEXT NOT NULL,
      class_name TEXT NOT NULL DEFAULT '8-A',
      active BOOLEAN NOT NULL DEFAULT TRUE,
      created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
    );
    CREATE TABLE IF NOT EXISTS dp_users (
      id BIGSERIAL PRIMARY KEY,
      student_id BIGINT UNIQUE REFERENCES dp_students(id) ON DELETE CASCADE,
      username TEXT UNIQUE NOT NULL,
      password_hash TEXT NOT NULL,
      role TEXT NOT NULL CHECK (role IN ('admin','student')),
      must_change_password BOOLEAN NOT NULL DEFAULT FALSE,
      created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
    );
    CREATE TABLE IF NOT EXISTS dp_attendance (
      id BIGSERIAL PRIMARY KEY,
      student_id BIGINT NOT NULL REFERENCES dp_students(id) ON DELETE CASCADE,
      attendance_date DATE NOT NULL,
      lesson_hour SMALLINT NOT NULL CHECK (lesson_hour BETWEEN 1 AND 10),
      status TEXT NOT NULL CHECK (status IN ('Keldi','Kelmagan','Kechikdi','Sababli')),
      note TEXT NOT NULL DEFAULT '',
      marked_by BIGINT REFERENCES dp_users(id),
      updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
      UNIQUE(student_id, attendance_date, lesson_hour)
    );
    CREATE INDEX IF NOT EXISTS dp_attendance_date_idx ON dp_attendance(attendance_date);
  `);
}
const userSafe = u => ({ id: u.id, username: u.username, role: u.role, studentId: u.student_id, mustChangePassword: u.must_change_password });
const requireAuth = (req, res, next) => req.session.user ? next() : res.status(401).json({ error: "Tizimga kiring" });
const requireAdmin = (req, res, next) => req.session.user?.role === "admin" ? next() : res.status(403).json({ error: "Bu amal faqat admin uchun" });
const clean = v => String(v ?? "").trim();
const validDate = v => /^\d{4}-\d{2}-\d{2}$/.test(v);
const makeUsername = async base => {
  let username = base, i = 2;
  while ((await pool.query("SELECT 1 FROM dp_users WHERE username=$1", [username])).rowCount) username = `${base}${i++}`;
  return username;
};
const slug = s => s.toLowerCase().normalize("NFD").replace(/[\u0300-\u036f]/g, "").replace(/[^a-z0-9]+/g, ".").replace(/^\.+|\.+$/g, "");

app.get("/health", (req,res) => res.json({ ok: true, app: "DAVOMAT PRO" }));
app.get("/api/setup-status", async (req,res) => {
  const q = await pool.query("SELECT EXISTS(SELECT 1 FROM dp_users WHERE role='admin') AS ready");
  res.json({ needsSetup: !q.rows[0].ready });
});
app.post("/api/setup", loginLimiter, async (req,res) => {
  if (!process.env.ADMIN_SETUP_KEY || req.body.setupKey !== process.env.ADMIN_SETUP_KEY) return res.status(403).json({ error: "Sozlash kaliti noto‘g‘ri" });
  const exists = await pool.query("SELECT 1 FROM dp_users WHERE role='admin' LIMIT 1");
  if (exists.rowCount) return res.status(409).json({ error: "Admin allaqachon yaratilgan" });
  const username = clean(req.body.username).toLowerCase();
  const password = String(req.body.password || "");
  if (!/^[a-z0-9._-]{3,30}$/.test(username) || password.length < 10) return res.status(400).json({ error: "Login kamida 3, parol kamida 10 belgidan iborat bo‘lsin" });
  const hash = await bcrypt.hash(password, 12);
  const result = await pool.query("INSERT INTO dp_users(username,password_hash,role) VALUES($1,$2,'admin') RETURNING *", [username,hash]);
  req.session.user = userSafe(result.rows[0]);
  res.json({ user: req.session.user });
});
app.post("/api/login", loginLimiter, async (req,res) => {
  const username = clean(req.body.username).toLowerCase();
  const result = await pool.query("SELECT * FROM dp_users WHERE username=$1", [username]);
  if (!result.rowCount || !(await bcrypt.compare(String(req.body.password || ""), result.rows[0].password_hash))) return res.status(401).json({ error: "Login yoki parol noto‘g‘ri" });
  req.session.user = userSafe(result.rows[0]);
  res.json({ user: req.session.user });
});
app.post("/api/logout", requireAuth, (req,res) => req.session.destroy(() => res.json({ ok: true })));
app.get("/api/me", requireAuth, (req,res) => res.json({ user: req.session.user }));
app.post("/api/password", requireAuth, async (req,res) => {
  const password = String(req.body.password || "");
  if (password.length < 10) return res.status(400).json({ error: "Yangi parol kamida 10 belgi bo‘lsin" });
  const hash = await bcrypt.hash(password,12);
  await pool.query("UPDATE dp_users SET password_hash=$1,must_change_password=FALSE WHERE id=$2",[hash,req.session.user.id]);
  req.session.user.mustChangePassword = false;
  res.json({ ok: true });
});
app.get("/api/students", requireAuth, requireAdmin, async (req,res) => {
  const q = await pool.query(`SELECT s.id,s.surname,s.given_name,s.class_name,s.active,u.username,
    (u.id IS NOT NULL) AS has_account
    FROM dp_students s LEFT JOIN dp_users u ON u.student_id=s.id
    ORDER BY s.surname,s.given_name`);
  res.json({ students: q.rows });
});
app.post("/api/students", requireAuth, requireAdmin, async (req,res) => {
  const surname = clean(req.body.surname), givenName = clean(req.body.givenName), className = clean(req.body.className) || "8-A";
  if (!surname || !givenName || surname.length > 80 || givenName.length > 80 || className.length > 20) return res.status(400).json({ error: "Familiya, ism va sinfni to‘g‘ri kiriting" });
  const q = await pool.query("INSERT INTO dp_students(surname,given_name,class_name) VALUES($1,$2,$3) RETURNING *",[surname,givenName,className]);
  res.status(201).json({ student:q.rows[0] });
});
app.patch("/api/students/:id", requireAuth, requireAdmin, async (req,res) => {
  const id = Number(req.params.id), active = Boolean(req.body.active);
  const q = await pool.query("UPDATE dp_students SET active=$1 WHERE id=$2 RETURNING id,active",[active,id]);
  if (!q.rowCount) return res.status(404).json({error:"O‘quvchi topilmadi"});
  res.json({student:q.rows[0]});
});
app.post("/api/students/:id/credentials", requireAuth, requireAdmin, async (req,res) => {
  const id = Number(req.params.id);
  const s = await pool.query("SELECT * FROM dp_students WHERE id=$1 AND active=TRUE",[id]);
  if (!s.rowCount) return res.status(404).json({error:"O‘quvchi topilmadi"});
  if ((await pool.query("SELECT 1 FROM dp_users WHERE student_id=$1",[id])).rowCount) return res.status(409).json({error:"Bu o‘quvchiga login oldin yaratilgan"});
  const username = await makeUsername(slug(`${s.rows[0].surname}.${s.rows[0].given_name}`) || `student${id}`);
  const temporaryPassword = crypto.randomBytes(9).toString("base64url");
  const hash = await bcrypt.hash(temporaryPassword,12);
  await pool.query("INSERT INTO dp_users(student_id,username,password_hash,role,must_change_password) VALUES($1,$2,$3,'student',TRUE)",[id,username,hash]);
  res.json({ username, temporaryPassword });
});
app.get("/api/attendance", requireAuth, requireAdmin, async (req,res) => {
  const date = clean(req.query.date), hour = Number(req.query.hour);
  if (!validDate(date) || !Number.isInteger(hour) || hour < 1 || hour > 10) return res.status(400).json({error:"Sana yoki dars soati noto‘g‘ri"});
  const q = await pool.query(`SELECT s.id,s.surname,s.given_name,s.class_name,a.status,a.note
    FROM dp_students s LEFT JOIN dp_attendance a
    ON a.student_id=s.id AND a.attendance_date=$1 AND a.lesson_hour=$2
    WHERE s.active=TRUE ORDER BY s.surname,s.given_name`,[date,hour]);
  res.json({date,hour,rows:q.rows});
});
app.post("/api/attendance", requireAuth, requireAdmin, async (req,res) => {
  const date = clean(req.body.date), hour = Number(req.body.hour), entries = req.body.entries;
  const allowed = new Set(["Keldi","Kelmagan","Kechikdi","Sababli"]);
  if (!validDate(date) || !Number.isInteger(hour) || hour < 1 || hour > 10 || !Array.isArray(entries)) return res.status(400).json({error:"Davomat ma’lumotlari noto‘g‘ri"});
  const client = await pool.connect();
  try {
    await client.query("BEGIN");
    for (const e of entries) {
      const studentId = Number(e.studentId);
      if (!Number.isSafeInteger(studentId) || !allowed.has(e.status)) throw new Error("O‘quvchi yoki davomat holati noto‘g‘ri");
      await client.query(`INSERT INTO dp_attendance(student_id,attendance_date,lesson_hour,status,note,marked_by)
        SELECT id,$2,$3,$4,$5,$6 FROM dp_students WHERE id=$1 AND active=TRUE
        ON CONFLICT(student_id,attendance_date,lesson_hour) DO UPDATE
        SET status=EXCLUDED.status,note=EXCLUDED.note,marked_by=EXCLUDED.marked_by,updated_at=NOW()`,
        [studentId,date,hour,e.status,clean(e.note).slice(0,200),req.session.user.id]);
    }
    await client.query("COMMIT");
    res.json({saved:entries.length});
  } catch (e) {
    await client.query("ROLLBACK");
    res.status(400).json({error:e.message});
  } finally { client.release(); }
});
app.get("/api/stats", requireAuth, requireAdmin, async (req,res) => {
  const date = clean(req.query.date);
  if (!validDate(date)) return res.status(400).json({error:"Sana noto‘g‘ri"});
  const [totals, students] = await Promise.all([
    pool.query("SELECT status,COUNT(*)::int AS count FROM dp_attendance WHERE attendance_date=$1 GROUP BY status",[date]),
    pool.query("SELECT COUNT(*)::int AS count FROM dp_students WHERE active=TRUE")
  ]);
  res.json({stats:totals.rows,studentCount:students.rows[0].count});
});
app.get("/api/my-attendance", requireAuth, async (req,res) => {
  if (req.session.user.role !== "student") return res.status(403).json({error:"Bu sahifa o‘quvchilar uchun"});
  const q = await pool.query("SELECT attendance_date,lesson_hour,status,note FROM dp_attendance WHERE student_id=$1 ORDER BY attendance_date DESC,lesson_hour",[req.session.user.studentId]);
  res.json({attendance:q.rows});
});

const port = process.env.PORT || 3000;
initDb().then(() => app.listen(port,"0.0.0.0",() => console.log(`DAVOMAT PRO listening on ${port}`)))
  .catch(err => { console.error("Database initialization failed:",err); process.exit(1); });
