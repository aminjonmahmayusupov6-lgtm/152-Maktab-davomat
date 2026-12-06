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
const CLASSES = ["5-A","5-B","6-A","6-B","7-A","7-B","8-A","8-B","9-A","9-B","10-A","10-B","11-A","11-B"];
const LESSONS = [
  ["08:30","09:15"],["09:20","10:05"],["10:10","10:55"],
  ["11:10","11:55"],["12:00","12:45"],["12:50","13:35"],["13:40","14:25"]
];
const ROLES = ["director","zavuch","teacher","homeroom","student","parent"];
const STATUSES = ["Keldi","Kelmagan","Kechikdi","Sababli"];
const userSafe = u => ({ id: u.id, username: u.username, role: u.role === "admin" ? "director" : u.role, studentId: u.student_id, mustChangeCredentials: u.must_change_password });
const requireAuth = (req,res,next) => { if(!req.session.user)return res.status(401).json({error:"Tizimga kiring"}); if(req.session.user.mustChangePassword&&!["/api/me","/api/credentials","/api/logout"].includes(req.path))return res.status(428).json({error:"Avval bir martalik login va parolni almashtiring"}); next(); };
const allow = (...roles) => (req,res,next) => roles.includes(req.session.user?.role) ? next() : res.status(403).json({error:"Bu amal uchun ruxsat yo‘q"});
const clean = v => String(v ?? "").trim();
const validDate = v => /^\d{4}-\d{2}-\d{2}$/.test(v);
const weekdayOf = date => new Date(date+"T12:00:00+05:00").getUTCDay();
const isTeachingDay = date => { const day=weekdayOf(date); return day>=1&&day<=6; };
const slug = s => s.toLowerCase().normalize("NFD").replace(/[\u0300-\u036f]/g,"").replace(/[^a-z0-9]+/g,".").replace(/^\.+|\.+$/g,"");
const makeUsername = async base => { let u=base,i=2; while((await pool.query("SELECT 1 FROM dp_users WHERE username=$1",[u])).rowCount) u=base+i++; return u; };
const localDate = () => new Intl.DateTimeFormat("en-CA",{timeZone:"Asia/Tashkent",year:"numeric",month:"2-digit",day:"2-digit"}).format(new Date());
const localClock = () => new Intl.DateTimeFormat("en-GB",{timeZone:"Asia/Tashkent",hour:"2-digit",minute:"2-digit",hourCycle:"h23"}).format(new Date());
const minutes = t => Number(t.slice(0,2))*60+Number(t.slice(3,5));
const currentLesson = () => { const now=minutes(localClock()); return LESSONS.findIndex(([a,b])=>now>=minutes(a)&&now<minutes(b))+1; };
const audit = (actor,action,details={}) => pool.query("INSERT INTO dp_audit(actor_id,action,details) VALUES($1,$2,$3)",[actor,action,JSON.stringify(details)]);

async function initDb() {
  await pool.query(`
    CREATE TABLE IF NOT EXISTS dp_students (
      id BIGSERIAL PRIMARY KEY, surname TEXT NOT NULL, given_name TEXT NOT NULL,
      class_name TEXT NOT NULL, active BOOLEAN NOT NULL DEFAULT TRUE, created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
    );
    CREATE TABLE IF NOT EXISTS dp_users (
      id BIGSERIAL PRIMARY KEY, student_id BIGINT UNIQUE REFERENCES dp_students(id) ON DELETE CASCADE,
      username TEXT UNIQUE NOT NULL, password_hash TEXT NOT NULL, role TEXT NOT NULL DEFAULT 'student',
      must_change_password BOOLEAN NOT NULL DEFAULT FALSE, created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
    );
    ALTER TABLE dp_users DROP CONSTRAINT IF EXISTS dp_users_role_check;
    UPDATE dp_users SET role='director' WHERE role IN ('admin','creator');
    ALTER TABLE dp_users ADD CONSTRAINT dp_users_role_check CHECK (role IN ('director','zavuch','teacher','homeroom','student','parent'));
    CREATE TABLE IF NOT EXISTS dp_attendance (
      id BIGSERIAL PRIMARY KEY, student_id BIGINT NOT NULL REFERENCES dp_students(id) ON DELETE CASCADE,
      attendance_date DATE NOT NULL, lesson_hour SMALLINT NOT NULL CHECK (lesson_hour BETWEEN 1 AND 7),
      status TEXT NOT NULL CHECK (status IN ('Keldi','Kelmagan','Kechikdi','Sababli')),
      note TEXT NOT NULL DEFAULT '', marked_by BIGINT REFERENCES dp_users(id),
      updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW(), UNIQUE(student_id,attendance_date,lesson_hour)
    );
    ALTER TABLE dp_attendance DROP CONSTRAINT IF EXISTS dp_attendance_lesson_hour_check;
    ALTER TABLE dp_attendance ADD CONSTRAINT dp_attendance_lesson_hour_check CHECK (lesson_hour BETWEEN 1 AND 7);
    CREATE INDEX IF NOT EXISTS dp_attendance_date_idx ON dp_attendance(attendance_date);
    CREATE TABLE IF NOT EXISTS dp_schedule (
      id BIGSERIAL PRIMARY KEY, class_name TEXT NOT NULL, weekday SMALLINT NOT NULL CHECK(weekday BETWEEN 1 AND 6),
      lesson_hour SMALLINT NOT NULL CHECK(lesson_hour BETWEEN 1 AND 7),
      teacher_id BIGINT NOT NULL REFERENCES dp_users(id), UNIQUE(class_name,weekday,lesson_hour)
    );
    CREATE TABLE IF NOT EXISTS dp_subjects (
      id BIGSERIAL PRIMARY KEY, name TEXT NOT NULL UNIQUE,
      teacher_id BIGINT NOT NULL REFERENCES dp_users(id), created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
    );
    ALTER TABLE dp_schedule DROP CONSTRAINT IF EXISTS dp_schedule_weekday_check;
    ALTER TABLE dp_schedule ADD CONSTRAINT dp_schedule_weekday_check CHECK(weekday BETWEEN 1 AND 6);
    ALTER TABLE dp_schedule ADD COLUMN IF NOT EXISTS subject_id BIGINT REFERENCES dp_subjects(id);
    CREATE TABLE IF NOT EXISTS dp_homerooms (
      class_name TEXT PRIMARY KEY, teacher_id BIGINT NOT NULL REFERENCES dp_users(id)
    );
    CREATE TABLE IF NOT EXISTS dp_daily_attendance (
      id BIGSERIAL PRIMARY KEY, student_id BIGINT NOT NULL REFERENCES dp_students(id) ON DELETE CASCADE,
      attendance_date DATE NOT NULL, status TEXT NOT NULL CHECK(status IN ('Keldi','Kelmagan','Kechikdi','Sababli')),
      note TEXT NOT NULL DEFAULT '', marked_by BIGINT REFERENCES dp_users(id), updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
      UNIQUE(student_id,attendance_date)
    );
    CREATE TABLE IF NOT EXISTS dp_unlocks (
      id BIGSERIAL PRIMARY KEY, attendance_date DATE NOT NULL, class_name TEXT NOT NULL, lesson_hour SMALLINT NOT NULL,
      unlocked_by BIGINT NOT NULL REFERENCES dp_users(id), unlocked_until TIMESTAMPTZ NOT NULL, reason TEXT NOT NULL DEFAULT '',
      created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
    );
    CREATE TABLE IF NOT EXISTS dp_alert_tasks (
      id BIGSERIAL PRIMARY KEY, student_id BIGINT NOT NULL REFERENCES dp_students(id) ON DELETE CASCADE,
      month_key TEXT NOT NULL, alert_type TEXT NOT NULL CHECK(alert_type IN ('absence','late')),
      count_value INTEGER NOT NULL, created_by BIGINT NOT NULL REFERENCES dp_users(id),
      assigned_to BIGINT REFERENCES dp_users(id), status TEXT NOT NULL DEFAULT 'pending' CHECK(status IN ('pending','delivered')),
      delivered_at TIMESTAMPTZ, created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
      UNIQUE(student_id,month_key,alert_type)
    );
    CREATE TABLE IF NOT EXISTS dp_parent_links (
      parent_id BIGINT NOT NULL REFERENCES dp_users(id) ON DELETE CASCADE,
      student_id BIGINT NOT NULL REFERENCES dp_students(id) ON DELETE CASCADE,
      PRIMARY KEY(parent_id,student_id)
    );
    CREATE TABLE IF NOT EXISTS dp_audit (
      id BIGSERIAL PRIMARY KEY, actor_id BIGINT REFERENCES dp_users(id), action TEXT NOT NULL,
      details JSONB NOT NULL DEFAULT '{}'::jsonb, created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
    );
  `);
  // 1–4-sinflar qamrovga kirmaydi; eski yozuvlar nofaol qilinadi, davomat tarixi saqlanadi.
  await pool.query("UPDATE dp_students SET active=FALSE WHERE NOT (class_name = ANY($1))",[CLASSES]);
}

// DAVOMAT PRO AI yordamchisi — Google Gemini 3 Flash.
const aiLimiter = rateLimit({ windowMs: 60 * 1000, limit: 12, standardHeaders: true, legacyHeaders: false });
app.post("/api/help/chat", requireAuth, aiLimiter, async (req,res) => {
  const apiKey = process.env.GEMINI_API_KEY;
  if (!apiKey) return res.status(503).json({ error: "AI hozircha ulanmagan. Administrator Render Environment bo‘limiga GEMINI_API_KEY ni kiritsin." });
  const incoming = Array.isArray(req.body.messages) ? req.body.messages.slice(-10) : [];
  const systemInstruction =
    "Sen DAVOMAT PRO platformasining o‘zbek tilida javob beradigan yordamchi AI botisan. " +
    "Faqat platformadan foydalanish, login/parol, davomat belgilash, dars jadvali, hisobotlar va texnik muammolar bo‘yicha sodda, aniq ko‘rsatma ber. " +
    "Platforma 152-maktab uchun, 5–11-sinflar, dushanbadan shanbagacha, 7 ta dars. Rollar: direktor, zavuch, fan o‘qituvchisi, sinf rahbari, o‘quvchi, ota-ona. " +
    "Soatlik davomatni fan o‘qituvchisi, kunlik davomatni sinf rahbari belgilaydi. Sababli qoldirish sababsiz hisoblanmaydi. " +
    "Foydalanuvchidan parol, bir martalik kod, maxfiy kalit yoki shaxsiy ma’lumotlarni so‘rama. Davomatdagi aniq o‘quvchi ma’lumotlariga kirishing yo‘q; bunday ma’lumotlarni ko‘ra olishingni da’vo qilma. " +
    "Noma’lum narsani to‘qima; zarur bo‘lsa direktor yoki zavuchga murojaat qilishni ayt. Javoblarni qisqa, xushmuomala va o‘zbek lotin yozuvida ber.";
  const contents = [];
  for (const m of incoming) {
    const content = clean(m.text).slice(0, 2000);
    if (!content) continue;
    contents.push({ role: m.role === "model" || m.role === "assistant" ? "model" : "user", parts: [{ text: content }] });
  }
  if (contents.length < 1 || contents[contents.length-1].role !== "user") {
    return res.status(400).json({ error: "Savolingizni yozing." });
  }
  try {
    const response = await fetch("https://generativelanguage.googleapis.com/v1beta/models/gemini-3-flash-preview:generateContent", {
      method: "POST",
      headers: {
        "x-goog-api-key": apiKey,
        "Content-Type": "application/json"
      },
      body: JSON.stringify({
        systemInstruction: { parts: [{ text: systemInstruction }] },
        contents,
        generationConfig: { maxOutputTokens: 700 }
      })
    });
    const data = await response.json();
    if (!response.ok) {
      console.error("Gemini API error:", data?.error?.message || response.status);
      return res.status(502).json({ error: "Gemini 3 Flash so‘rovni bajara olmadi. Administrator API kaliti va limitlarini tekshirsin." });
    }
    const answer = data.candidates?.[0]?.content?.parts
      ?.map(part => part.text || "")
      .join("")
      .trim();
    if (!answer) return res.status(502).json({ error: "Gemini 3 Flash javob qaytarmadi. Qayta urinib ko‘ring." });
    res.json({ answer });
  } catch (err) {
    console.error("Gemini connection error:", err.message);
    return res.status(502).json({ error: "Gemini bilan bog‘lanib bo‘lmadi. Keyinroq urinib ko‘ring." });
  }
});

app.get("/health",(req,res)=>res.json({ok:true,app:"DAVOMAT PRO",school:"152-maktab"}));
app.get("/api/setup-status",async(req,res)=>{const q=await pool.query("SELECT EXISTS(SELECT 1 FROM dp_users WHERE role='director') AS ready");res.json({needsSetup:!q.rows[0].ready});});
app.post("/api/setup",loginLimiter,async(req,res)=>{
  if(!process.env.ADMIN_SETUP_KEY||req.body.setupKey!==process.env.ADMIN_SETUP_KEY)return res.status(403).json({error:"Sozlash kaliti noto‘g‘ri"});
  if((await pool.query("SELECT 1 FROM dp_users WHERE role='director' LIMIT 1")).rowCount)return res.status(409).json({error:"Direktor hisobi allaqachon yaratilgan"});
  const username=await makeUsername("dir-"+crypto.randomBytes(5).toString("hex"));
  const temporaryPassword=crypto.randomBytes(12).toString("base64url");
  const hash=await bcrypt.hash(temporaryPassword,12);
  const q=await pool.query("INSERT INTO dp_users(username,password_hash,role,must_change_password) VALUES($1,$2,'director',TRUE) RETURNING *",[username,hash]);
  req.session.user=userSafe(q.rows[0]);await audit(q.rows[0].id,"director_setup");
  res.status(201).json({user:req.session.user,username,temporaryPassword});
});
app.post("/api/login",loginLimiter,async(req,res)=>{
  const username=clean(req.body.username).toLowerCase(),q=await pool.query("SELECT * FROM dp_users WHERE username=$1",[username]);
  if(!q.rowCount||!(await bcrypt.compare(String(req.body.password||""),q.rows[0].password_hash)))return res.status(401).json({error:"Login yoki parol noto‘g‘ri"});
  req.session.user=userSafe(q.rows[0]);res.json({user:req.session.user});
});
app.post("/api/logout",requireAuth,(req,res)=>req.session.destroy(()=>res.json({ok:true})));
app.get("/api/me",requireAuth,(req,res)=>res.json({user:req.session.user}));
app.post("/api/credentials",requireAuth,async(req,res)=>{
  const username=clean(req.body.username).toLowerCase(),password=String(req.body.password||"");
  if(!/^[a-z0-9._-]{3,30}$/.test(username))return res.status(400).json({error:"Yangi login 3–30 ta belgi: lotin harflari, raqam, nuqta, _ yoki -"});
  if(password.length<10)return res.status(400).json({error:"Yangi parol kamida 10 belgi bo‘lsin"});
  const taken=await pool.query("SELECT 1 FROM dp_users WHERE username=$1 AND id<>$2",[username,req.session.user.id]);
  if(taken.rowCount)return res.status(409).json({error:"Bu login band. Boshqasini tanlang."});
  const hash=await bcrypt.hash(password,12);
  const q=await pool.query("UPDATE dp_users SET username=$1,password_hash=$2,must_change_password=FALSE WHERE id=$3 RETURNING *",[username,hash,req.session.user.id]);
  req.session.user=userSafe(q.rows[0]);await audit(q.rows[0].id,"first_login_credentials_changed");res.json({user:req.session.user});
});
app.get("/api/classes",requireAuth,(req,res)=>res.json({classes:CLASSES,lessons:LESSONS.map((t,i)=>({hour:i+1,start:t[0],end:t[1]}))}));
app.get("/api/my-class",requireAuth,async(req,res)=>{
  if(req.session.user.role==="homeroom"){const q=await pool.query("SELECT class_name FROM dp_homerooms WHERE teacher_id=$1",[req.session.user.id]);return res.json({className:q.rows[0]?.class_name||null});}
  if(req.session.user.role==="student"){const q=await pool.query("SELECT class_name FROM dp_students WHERE id=$1",[req.session.user.studentId]);return res.json({className:q.rows[0]?.class_name||null});}
  res.json({className:null});
});
app.get("/api/students",requireAuth,allow("director","zavuch"),async(req,res)=>{
  const q=await pool.query(`SELECT s.id,s.surname,s.given_name,s.class_name,s.active,u.username,(u.id IS NOT NULL) AS has_account
  FROM dp_students s LEFT JOIN dp_users u ON u.student_id=s.id WHERE s.class_name=ANY($1) ORDER BY s.class_name,s.surname,s.given_name`,[CLASSES]);
  res.json({students:q.rows});
});
app.post("/api/students",requireAuth,allow("director","zavuch"),async(req,res)=>{
  const surname=clean(req.body.surname),given=clean(req.body.givenName),cls=clean(req.body.className);
  if(!surname||!given||!CLASSES.includes(cls)||surname.length>80||given.length>80)return res.status(400).json({error:"Familiya, ism yoki sinf noto‘g‘ri"});
  const count=await pool.query("SELECT COUNT(*)::int AS n FROM dp_students WHERE class_name=$1 AND active=TRUE",[cls]);if(count.rows[0].n>=30)return res.status(409).json({error:"Bu sinfda 30 nafar o‘quvchi limiti to‘lgan"});
  const q=await pool.query("INSERT INTO dp_students(surname,given_name,class_name) VALUES($1,$2,$3) RETURNING *",[surname,given,cls]);await audit(req.session.user.id,"student_created",{studentId:q.rows[0].id,className:cls});res.status(201).json({student:q.rows[0]});
});
app.patch("/api/students/:id",requireAuth,allow("director","zavuch"),async(req,res)=>{
  const q=await pool.query("UPDATE dp_students SET active=$1 WHERE id=$2 RETURNING id,active",[Boolean(req.body.active),Number(req.params.id)]);
  if(!q.rowCount)return res.status(404).json({error:"O‘quvchi topilmadi"});await audit(req.session.user.id,"student_status_changed",{studentId:Number(req.params.id),active:Boolean(req.body.active)});res.json({student:q.rows[0]});
});
app.post("/api/accounts",requireAuth,allow("director","zavuch"),async(req,res)=>{
  const role=clean(req.body.role),name=clean(req.body.name),base=slug(clean(req.body.username)||name),cls=clean(req.body.className);
  if(!["director","zavuch","teacher","homeroom","parent"].includes(role)||!base)return res.status(400).json({error:"Hisob turi yoki login noto‘g‘ri"});
  if(role==="homeroom"&&!CLASSES.includes(cls))return res.status(400).json({error:"Sinf rahbari uchun sinfni tanlang"});
  if(req.session.user.role==="zavuch"&&role==="zavuch")return res.status(403).json({error:"Zavuch boshqa zavuch hisobi yarata olmaydi"});
  const rolePrefix={director:"dir",zavuch:"zav",teacher:"tch",homeroom:"hr",parent:"par"}[role];const username=await makeUsername(rolePrefix+"-"+crypto.randomBytes(5).toString("hex")),temporaryPassword=crypto.randomBytes(12).toString("base64url"),hash=await bcrypt.hash(temporaryPassword,12);
  const q=await pool.query("INSERT INTO dp_users(username,password_hash,role,must_change_password) VALUES($1,$2,$3,TRUE) RETURNING id,username,role",[username,hash,role]);
  if(role==="homeroom"){await pool.query("INSERT INTO dp_homerooms(class_name,teacher_id) VALUES($1,$2) ON CONFLICT(class_name) DO UPDATE SET teacher_id=EXCLUDED.teacher_id",[cls,q.rows[0].id]);}
  if(role==="parent"&&Number(req.body.studentId))await pool.query("INSERT INTO dp_parent_links(parent_id,student_id) VALUES($1,$2) ON CONFLICT DO NOTHING",[q.rows[0].id,Number(req.body.studentId)]);
  await audit(req.session.user.id,"account_created",{role,accountId:q.rows[0].id});res.status(201).json({username,temporaryPassword,role});
});
app.post("/api/students/:id/credentials",requireAuth,allow("director","zavuch"),async(req,res)=>{
  const id=Number(req.params.id),s=await pool.query("SELECT * FROM dp_students WHERE id=$1 AND active=TRUE",[id]);if(!s.rowCount)return res.status(404).json({error:"O‘quvchi topilmadi"});
  if((await pool.query("SELECT 1 FROM dp_users WHERE student_id=$1",[id])).rowCount)return res.status(409).json({error:"Bu o‘quvchiga login oldin yaratilgan"});
  const username=await makeUsername("stu-"+crypto.randomBytes(5).toString("hex")),temporaryPassword=crypto.randomBytes(12).toString("base64url"),hash=await bcrypt.hash(temporaryPassword,12);
  await pool.query("INSERT INTO dp_users(student_id,username,password_hash,role,must_change_password) VALUES($1,$2,$3,'student',TRUE)",[id,username,hash]);await audit(req.session.user.id,"student_login_created",{studentId:id});res.json({username,temporaryPassword});
});
app.get("/api/accounts",requireAuth,allow("director","zavuch"),async(req,res)=>{
  const q=await pool.query("SELECT id,username,role,created_at FROM dp_users WHERE role<>'student' ORDER BY role,username");res.json({accounts:q.rows});
});
app.get("/api/subjects",requireAuth,allow("director","zavuch","teacher"),async(req,res)=>{
  const q=await pool.query("SELECT s.id,s.name,s.teacher_id,u.username FROM dp_subjects s JOIN dp_users u ON u.id=s.teacher_id ORDER BY s.name");
  res.json({subjects:q.rows});
});
app.post("/api/subjects",requireAuth,allow("director","zavuch"),async(req,res)=>{
  const name=clean(req.body.name),teacher=Number(req.body.teacherId);
  if(!name||name.length>80)return res.status(400).json({error:"Fan nomi 1–80 belgi bo‘lsin"});
  const t=await pool.query("SELECT id FROM dp_users WHERE id=$1 AND role='teacher'",[teacher]);
  if(!t.rowCount)return res.status(400).json({error:"Fan o‘qituvchisi hisobi topilmadi"});
  try{
    const q=await pool.query("INSERT INTO dp_subjects(name,teacher_id) VALUES($1,$2) RETURNING id,name,teacher_id",[name,teacher]);
    await audit(req.session.user.id,"subject_teacher_assigned",{subjectId:q.rows[0].id,name,teacherId:teacher});
    res.status(201).json({subject:q.rows[0]});
  }catch(e){if(e.code==="23505")return res.status(409).json({error:"Bu fan allaqachon yaratilgan. Har bir fanga faqat bitta o‘qituvchi biriktiriladi."});throw e;}
});
app.get("/api/schedule",requireAuth,allow("director","zavuch","teacher"),async(req,res)=>{
  const weekday=Number(req.query.weekday)||1;
  if(!Number.isInteger(weekday)||weekday<1||weekday>6)return res.status(400).json({error:"Hafta kuni 1–6 oralig‘ida bo‘lishi kerak"});
  const params=[weekday],where="s.weekday=$1";
  let extra="";
  if(req.session.user.role==="teacher"){params.push(req.session.user.id);extra=" AND s.teacher_id=$2";}
  const q=await pool.query(`SELECT s.id,s.class_name,s.weekday,s.lesson_hour,s.teacher_id,u.username,s.subject_id,sub.name AS subject_name
    FROM dp_schedule s JOIN dp_users u ON u.id=s.teacher_id LEFT JOIN dp_subjects sub ON sub.id=s.subject_id
    WHERE ${where}${extra} ORDER BY s.class_name,s.lesson_hour`,params);
  res.json({schedule:q.rows,weekday});
});
app.post("/api/schedule",requireAuth,allow("director","zavuch"),async(req,res)=>{
  const cls=clean(req.body.className),weekday=Number(req.body.weekday),hour=Number(req.body.lessonHour),subjectId=Number(req.body.subjectId);
  if(!CLASSES.includes(cls)||!Number.isInteger(weekday)||weekday<1||weekday>6||!Number.isInteger(hour)||hour<1||hour>7||!Number.isSafeInteger(subjectId))return res.status(400).json({error:"Jadval ma’lumotlari noto‘g‘ri"});
  const subject=await pool.query("SELECT id,name,teacher_id FROM dp_subjects WHERE id=$1",[subjectId]);
  if(!subject.rowCount)return res.status(400).json({error:"Fan va unga biriktirilgan o‘qituvchini avval yarating"});
  const teacher=subject.rows[0].teacher_id;
  const q=await pool.query(`INSERT INTO dp_schedule(class_name,weekday,lesson_hour,teacher_id,subject_id) VALUES($1,$2,$3,$4,$5)
    ON CONFLICT(class_name,weekday,lesson_hour) DO UPDATE SET teacher_id=EXCLUDED.teacher_id,subject_id=EXCLUDED.subject_id RETURNING *`,[cls,weekday,hour,teacher,subjectId]);
  await audit(req.session.user.id,"schedule_assigned",{className:cls,weekday,lessonHour:hour,subjectId,subjectName:subject.rows[0].name,teacherId:teacher});
  res.json({schedule:q.rows[0]});
});
app.get("/api/attendance",requireAuth,allow("director","zavuch","teacher"),async(req,res)=>{
  const date=clean(req.query.date),hour=Number(req.query.hour),cls=clean(req.query.className);
  if(!validDate(date)||!Number.isInteger(hour)||hour<1||hour>7||!CLASSES.includes(cls))return res.status(400).json({error:"Sana, sinf yoki dars soati noto‘g‘ri"});
  if(!isTeachingDay(date))return res.status(400).json({error:"Yakshanba dam olish kuni. Davomat kiritilmaydi."});
  if(req.session.user.role==="teacher"){
    const wd=new Date(date+"T12:00:00+05:00").getUTCDay();const day=wd===0?7:wd;
    const a=await pool.query("SELECT 1 FROM dp_schedule WHERE class_name=$1 AND weekday=$2 AND lesson_hour=$3 AND teacher_id=$4",[cls,day,hour,req.session.user.id]);
    if(!a.rowCount)return res.status(403).json({error:"Bu dars sizga biriktirilmagan"});
  }
  const q=await pool.query(`SELECT s.id,s.surname,s.given_name,s.class_name,a.status,a.note FROM dp_students s
    LEFT JOIN dp_attendance a ON a.student_id=s.id AND a.attendance_date=$1 AND a.lesson_hour=$2
    WHERE s.active=TRUE AND s.class_name=$3 ORDER BY s.surname,s.given_name`,[date,hour,cls]);
  const lesson=LESSONS[hour-1],now=minutes(localClock()),today=date===localDate(),inWindow=today&&currentLesson()===hour&&now>=minutes(lesson[0])&&now<minutes(lesson[1]);
  const unlocked=await pool.query("SELECT 1 FROM dp_unlocks WHERE attendance_date=$1 AND class_name=$2 AND lesson_hour=$3 AND unlocked_until>NOW() ORDER BY id DESC LIMIT 1",[date,cls,hour]);
  res.json({date,hour,className:cls,rows:q.rows,editable:req.session.user.role==="teacher"&&(inWindow||unlocked.rowCount>0),inWindow,unlocked:unlocked.rowCount>0});
});
app.post("/api/attendance",requireAuth,allow("teacher"),async(req,res)=>{
  const date=clean(req.body.date),hour=Number(req.body.hour),cls=clean(req.body.className),entries=req.body.entries;
  if(!validDate(date)||!Number.isInteger(hour)||hour<1||hour>7||!CLASSES.includes(cls)||!Array.isArray(entries))return res.status(400).json({error:"Davomat ma’lumotlari noto‘g‘ri"});
  if(!isTeachingDay(date))return res.status(400).json({error:"Yakshanba dam olish kuni. Davomat saqlanmaydi."});
  const wd=new Date(date+"T12:00:00+05:00").getUTCDay(),day=wd===0?7:wd;
  const assignment=await pool.query("SELECT 1 FROM dp_schedule WHERE class_name=$1 AND weekday=$2 AND lesson_hour=$3 AND teacher_id=$4",[cls,day,hour,req.session.user.id]);
  if(!assignment.rowCount)return res.status(403).json({error:"Bu dars sizga biriktirilmagan"});
  const lesson=LESSONS[hour-1],now=minutes(localClock()),today=date===localDate(),inWindow=today&&currentLesson()===hour&&now>=minutes(lesson[0])&&now<minutes(lesson[1]);
  const unlocked=await pool.query("SELECT 1 FROM dp_unlocks WHERE attendance_date=$1 AND class_name=$2 AND lesson_hour=$3 AND unlocked_until>NOW() ORDER BY id DESC LIMIT 1",[date,cls,hour]);
  if(!inWindow&&!unlocked.rowCount)return res.status(403).json({error:"Davomat vaqti yopilgan. Direktor ruxsati kerak."});
  const client=await pool.connect();
  try{await client.query("BEGIN");
    for(const e of entries){const sid=Number(e.studentId);if(!Number.isSafeInteger(sid)||!STATUSES.includes(e.status))throw new Error("O‘quvchi yoki holat noto‘g‘ri");
      const exists=await client.query("SELECT 1 FROM dp_students WHERE id=$1 AND class_name=$2 AND active=TRUE",[sid,cls]);if(!exists.rowCount)throw new Error("O‘quvchi ushbu sinfga tegishli emas");
      await client.query(`INSERT INTO dp_attendance(student_id,attendance_date,lesson_hour,status,note,marked_by)
      VALUES($1,$2,$3,$4,$5,$6) ON CONFLICT(student_id,attendance_date,lesson_hour) DO UPDATE
      SET status=EXCLUDED.status,note=EXCLUDED.note,marked_by=EXCLUDED.marked_by,updated_at=NOW()`,[sid,date,hour,e.status,clean(e.note).slice(0,200),req.session.user.id]);
    }
    await client.query("COMMIT");await audit(req.session.user.id,"hourly_attendance_saved",{date,className:cls,hour,count:entries.length});res.json({saved:entries.length});
  }catch(e){await client.query("ROLLBACK");res.status(400).json({error:e.message});}finally{client.release();}
});
app.post("/api/attendance/reopen",requireAuth,allow("director"),async(req,res)=>{
  const date=clean(req.body.date),cls=clean(req.body.className),hour=Number(req.body.hour),reason=clean(req.body.reason),duration=Number(req.body.minutes)||30;
  if(!validDate(date)||!CLASSES.includes(cls)||!Number.isInteger(hour)||hour<1||hour>7||reason.length<5||duration<1||duration>60)return res.status(400).json({error:"Sana, sinf, dars, sabab yoki muddat noto‘g‘ri"});
  if(!isTeachingDay(date))return res.status(400).json({error:"Yakshanba dam olish kuni."});
  const until=new Date(Date.now()+duration*60000);
  await pool.query("INSERT INTO dp_unlocks(attendance_date,class_name,lesson_hour,unlocked_by,unlocked_until,reason) VALUES($1,$2,$3,$4,$5,$6)",[date,cls,hour,req.session.user.id,until,reason]);
  await audit(req.session.user.id,"attendance_reopened",{date,className:cls,hour,reason,minutes:duration});res.json({ok:true,unlockedUntil:until});
});
app.get("/api/daily-attendance",requireAuth,allow("director","zavuch","homeroom"),async(req,res)=>{
  const date=clean(req.query.date),cls=clean(req.query.className);if(!validDate(date)||!CLASSES.includes(cls))return res.status(400).json({error:"Sana yoki sinf noto‘g‘ri"});
  if(!isTeachingDay(date))return res.status(400).json({error:"Yakshanba dam olish kuni. Kunlik davomat yo‘q."});
  if(req.session.user.role==="homeroom"){const h=await pool.query("SELECT 1 FROM dp_homerooms WHERE class_name=$1 AND teacher_id=$2",[cls,req.session.user.id]);if(!h.rowCount)return res.status(403).json({error:"Bu sinf sizga biriktirilmagan"});}
  const q=await pool.query(`SELECT s.id,s.surname,s.given_name,d.status,d.note FROM dp_students s LEFT JOIN dp_daily_attendance d
  ON d.student_id=s.id AND d.attendance_date=$1 WHERE s.class_name=$2 AND s.active=TRUE ORDER BY s.surname,s.given_name`,[date,cls]);
  res.json({date,className:cls,rows:q.rows});
});
app.post("/api/daily-attendance",requireAuth,allow("homeroom"),async(req,res)=>{
  const date=clean(req.body.date),cls=clean(req.body.className),entries=req.body.entries;
  if(!validDate(date)||!CLASSES.includes(cls)||!Array.isArray(entries))return res.status(400).json({error:"Kunlik davomat ma’lumotlari noto‘g‘ri"});
  if(!isTeachingDay(date))return res.status(400).json({error:"Yakshanba dam olish kuni. Kunlik davomat saqlanmaydi."});
  const h=await pool.query("SELECT 1 FROM dp_homerooms WHERE class_name=$1 AND teacher_id=$2",[cls,req.session.user.id]);if(!h.rowCount)return res.status(403).json({error:"Bu sinf sizga biriktirilmagan"});
  const c=await pool.connect();try{await c.query("BEGIN");for(const e of entries){const sid=Number(e.studentId);if(!Number.isSafeInteger(sid)||!STATUSES.includes(e.status))throw new Error("Davomat holati noto‘g‘ri");
    await c.query(`INSERT INTO dp_daily_attendance(student_id,attendance_date,status,note,marked_by) SELECT id,$2,$3,$4,$5 FROM dp_students WHERE id=$1 AND class_name=$6 AND active=TRUE
    ON CONFLICT(student_id,attendance_date) DO UPDATE SET status=EXCLUDED.status,note=EXCLUDED.note,marked_by=EXCLUDED.marked_by,updated_at=NOW()`,[sid,date,e.status,clean(e.note).slice(0,200),req.session.user.id,cls]);}
    await c.query("COMMIT");await audit(req.session.user.id,"daily_attendance_saved",{date,className:cls,count:entries.length});res.json({saved:entries.length});
  }catch(e){await c.query("ROLLBACK");res.status(400).json({error:e.message});}finally{c.release();}
});
app.get("/api/monthly-alerts",requireAuth,allow("director","zavuch"),async(req,res)=>{
  const month=clean(req.query.month)||localDate().slice(0,7);if(!/^\d{4}-\d{2}$/.test(month))return res.status(400).json({error:"Oy formati noto‘g‘ri"});
  const q=await pool.query(`SELECT s.id AS student_id,s.surname,s.given_name,s.class_name,
    COUNT(*) FILTER(WHERE a.status='Kelmagan')::int AS absence_hours,
    COUNT(*) FILTER(WHERE a.status='Kechikdi')::int AS late_count,
    t1.id AS absence_task,t2.id AS late_task
    FROM dp_students s LEFT JOIN dp_attendance a ON a.student_id=s.id AND to_char(a.attendance_date,'YYYY-MM')=$1
    LEFT JOIN dp_alert_tasks t1 ON t1.student_id=s.id AND t1.month_key=$1 AND t1.alert_type='absence'
    LEFT JOIN dp_alert_tasks t2 ON t2.student_id=s.id AND t2.month_key=$1 AND t2.alert_type='late'
    WHERE s.active=TRUE GROUP BY s.id,t1.id,t2.id ORDER BY s.class_name,s.surname`,[month]);
  const alerts=[];for(const r of q.rows){if(r.absence_hours>=3)alerts.push({...r,type:"absence",count_value:r.absence_hours,task_id:r.absence_task});if(r.late_count>=7)alerts.push({...r,type:"late",count_value:r.late_count,task_id:r.late_task});}
  res.json({month,alerts});
});
app.post("/api/monthly-alerts/:studentId/:type/assign",requireAuth,allow("director"),async(req,res)=>{
  const sid=Number(req.params.studentId),type=req.params.type,month=clean(req.body.month),count=Number(req.body.count),cls=clean(req.body.className);
  if(!Number.isSafeInteger(sid)||!["absence","late"].includes(type)||! /^\d{4}-\d{2}$/.test(month)||count<1)return res.status(400).json({error:"Ogohlantirish ma’lumoti noto‘g‘ri"});
  const h=await pool.query("SELECT teacher_id FROM dp_homerooms WHERE class_name=$1",[cls]);if(!h.rowCount)return res.status(400).json({error:"Bu sinfga sinf rahbari biriktirilmagan"});
  const q=await pool.query(`INSERT INTO dp_alert_tasks(student_id,month_key,alert_type,count_value,created_by,assigned_to)
    VALUES($1,$2,$3,$4,$5,$6) ON CONFLICT(student_id,month_key,alert_type) DO UPDATE SET count_value=EXCLUDED.count_value,created_by=EXCLUDED.created_by,assigned_to=EXCLUDED.assigned_to,status='pending',delivered_at=NULL RETURNING id`,[sid,month,type,count,req.session.user.id,h.rows[0].teacher_id]);
  await audit(req.session.user.id,"parent_reminder_assigned",{studentId:sid,type,month,taskId:q.rows[0].id});res.json({ok:true,taskId:q.rows[0].id});
});
app.get("/api/reminder-tasks",requireAuth,allow("director","zavuch","homeroom"),async(req,res)=>{
  let q;if(req.session.user.role==="homeroom")q=await pool.query(`SELECT t.*,s.surname,s.given_name,s.class_name FROM dp_alert_tasks t JOIN dp_students s ON s.id=t.student_id WHERE t.assigned_to=$1 ORDER BY t.created_at DESC`,[req.session.user.id]);
  else q=await pool.query(`SELECT t.*,s.surname,s.given_name,s.class_name FROM dp_alert_tasks t JOIN dp_students s ON s.id=t.student_id ORDER BY t.created_at DESC LIMIT 250`);
  res.json({tasks:q.rows});
});
app.post("/api/reminder-tasks/:id/delivered",requireAuth,allow("homeroom"),async(req,res)=>{
  const id=Number(req.params.id),q=await pool.query("UPDATE dp_alert_tasks SET status='delivered',delivered_at=NOW() WHERE id=$1 AND assigned_to=$2 RETURNING id",[id,req.session.user.id]);
  if(!q.rowCount)return res.status(404).json({error:"Topshiriq topilmadi"});await audit(req.session.user.id,"parent_reminder_marked_delivered",{taskId:id});res.json({ok:true});
});
app.get("/api/stats",requireAuth,allow("director","zavuch"),async(req,res)=>{
  const date=clean(req.query.date);if(!validDate(date))return res.status(400).json({error:"Sana noto‘g‘ri"});
  const [totals,students,classes]=await Promise.all([
    pool.query("SELECT status,COUNT(*)::int AS count FROM dp_attendance WHERE attendance_date=$1 GROUP BY status",[date]),
    pool.query("SELECT COUNT(*)::int AS count FROM dp_students WHERE active=TRUE"),
    pool.query("SELECT COUNT(DISTINCT class_name)::int AS count FROM dp_students WHERE active=TRUE")
  ]);
  res.json({stats:totals.rows,studentCount:students.rows[0].count,classCount:classes.rows[0].count});
});
app.get("/api/my-attendance",requireAuth,async(req,res)=>{
  let q;if(req.session.user.role==="student")q=await pool.query("SELECT attendance_date,lesson_hour,status,note FROM dp_attendance WHERE student_id=$1 ORDER BY attendance_date DESC,lesson_hour",[req.session.user.studentId]);
  else if(req.session.user.role==="parent")q=await pool.query(`SELECT a.attendance_date,a.lesson_hour,a.status,a.note,s.surname,s.given_name FROM dp_parent_links p JOIN dp_attendance a ON a.student_id=p.student_id JOIN dp_students s ON s.id=p.student_id WHERE p.parent_id=$1 ORDER BY a.attendance_date DESC,a.lesson_hour`,[req.session.user.id]);
  else return res.status(403).json({error:"Bu sahifa o‘quvchi va ota-onalar uchun"});
  res.json({attendance:q.rows});
});
app.get("/api/audit",requireAuth,allow("director","zavuch"),async(req,res)=>{
  const q=await pool.query("SELECT a.action,a.details,a.created_at,u.username FROM dp_audit a LEFT JOIN dp_users u ON u.id=a.actor_id ORDER BY a.created_at DESC LIMIT 100");res.json({events:q.rows});
});
const port=process.env.PORT||3000;
initDb().then(()=>app.listen(port,"0.0.0.0",()=>{console.log("DAVOMAT PRO listening on "+port);require("./telegram-bot")(pool);})).catch(err=>{console.error("Database initialization failed:",err);process.exit(1);});
