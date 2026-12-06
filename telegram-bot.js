const TZ = "Asia/Tashkent";
const CLASSES = ["5-A","5-B","6-A","6-B","7-A","7-B","8-A","8-B","9-A","9-B","10-A","10-B","11-A","11-B"];
const STATUS = { Keldi: "✅ Keldi", Kelmagan: "❌ Kelmagan", Kechikdi: "⏰ Kechikdi", Sababli: "📝 Sababli" };

function displayDate(value) {
  const p = String(value).slice(0, 10).split("-");
  return p[2] + "." + p[1] + "." + p[0];
}
function normalize(value) {
  return String(value || "").toLocaleLowerCase("uz").normalize("NFD")
    .replace(/[\u0300-\u036f]/g, "").replace(/[’‘ʻ\`]/g, "'")
    .replace(/[^a-z0-9' -]/g, " ").replace(/\s+/g, " ").trim();
}
function parseDate(value) {
  const raw = String(value || "").trim();
  let m = raw.match(/^(\d{2})[.\/-](\d{2})[.\/-](\d{4})$/);
  if (m) return validDateParts(Number(m[3]), Number(m[2]), Number(m[1]));
  m = raw.match(/^(\d{4})-(\d{2})-(\d{2})$/);
  if (m) return validDateParts(Number(m[1]), Number(m[2]), Number(m[3]));
  return null;
}
function validDateParts(y, m, d) {
  const date = new Date(Date.UTC(y, m - 1, d));
  if (date.getUTCFullYear() !== y || date.getUTCMonth() !== m - 1 || date.getUTCDate() !== d) return null;
  return [y, String(m).padStart(2, "0"), String(d).padStart(2, "0")].join("-");
}
function normalizeClass(value) {
  const v = String(value || "").toUpperCase().replace(/\s+/g, "").replace(/(\d+)([A-Z])$/, "$1-$2");
  return CLASSES.includes(v) ? v : null;
}

module.exports = function startTelegramBot(pool) {
  const token = process.env.TELEGRAM_BOT_TOKEN;
  if (!token) { console.log("Telegram bot disabled: TELEGRAM_BOT_TOKEN is not set."); return; }
  const api = "https://api.telegram.org/bot" + token;
  let offset = 0;
  let stopped = false;
  const lastRequest = new Map();
  const sessions = new Map();

  async function call(method, body) {
    const response = await fetch(api + "/" + method, {
      method: "POST", headers: { "content-type": "application/json" },
      body: JSON.stringify(body), signal: AbortSignal.timeout(35000)
    });
    const data = await response.json();
    if (!response.ok || !data.ok) throw new Error(data.description || ("Telegram API " + response.status));
    return data.result;
  }
  async function send(chatId, text) { return call("sendMessage", { chat_id: chatId, text }); }
  async function askClass(chatId) {
    sessions.set(chatId, { step: "class" });
    await send(chatId, "🏫 O‘quvchining sinfini kiriting.\nMasalan: 8-A\n\nMavjud sinflar: " + CLASSES.join(", ") + "\n\nBekor qilish: /cancel");
  }

  async function findStudents(className, rawName) {
    const q = await pool.query(
      "SELECT id,surname,given_name,class_name FROM dp_students WHERE active=TRUE AND class_name=$1 ORDER BY surname,given_name",
      [className]
    );
    const wanted = normalize(rawName);
    const exact = q.rows.filter(s => normalize(s.surname + " " + s.given_name) === wanted);
    if (exact.length) return exact;
    return q.rows.filter(s => {
      const full = normalize(s.surname + " " + s.given_name);
      return full.includes(wanted) || wanted.includes(full);
    }).slice(0, 10);
  }

  async function attendanceText(student, date) {
    const results = await Promise.all([
      pool.query("SELECT lesson_hour,status FROM dp_attendance WHERE student_id=$1 AND attendance_date=$2 ORDER BY lesson_hour", [student.id, date]),
      pool.query("SELECT status,note FROM dp_daily_attendance WHERE student_id=$1 AND attendance_date=$2", [student.id, date])
    ]);
    const byHour = new Map(results[0].rows.map(r => [Number(r.lesson_hour), r.status]));
    const lines = [
      "📚 DAVOMAT PRO",
      "👤 " + student.surname + " " + student.given_name,
      "🏫 Sinf: " + student.class_name,
      "📅 Sana: " + displayDate(date),
      "",
      "SOATLIK DAVOMAT:"
    ];
    for (let hour = 1; hour <= 7; hour++) {
      const status = byHour.get(hour);
      lines.push(hour + "-dars: " + (status ? (STATUS[status] || status) : "➖ Belgilanmagan"));
    }
    const day = results[1].rows[0];
    lines.push("", "KUNLIK DAVOMAT:", day ? (STATUS[day.status] || day.status) : "➖ Belgilanmagan");
    if (day && day.note) lines.push("Izoh: " + day.note.slice(0, 180));
    lines.push("", "Ma’lumotlar DAVOMAT PRO bazasidan olindi.");
    return lines.join("\n");
  }

  async function handle(update) {
    const message = update.message;
    if (!message || !message.chat || typeof message.text !== "string") return;
    const chatId = message.chat.id;
    const text = message.text.trim();

    if (text === "/cancel") {
      sessions.delete(chatId);
      await send(chatId, "So‘rov bekor qilindi. Yangi qidiruv uchun /start ni bosing.");
      return;
    }
    if (text.startsWith("/start") || text.startsWith("/help")) {
      await askClass(chatId);
      return;
    }
    if (text.startsWith("/")) {
      await send(chatId, "Qidiruvni boshlash uchun /start ni bosing.");
      return;
    }
    const previous = lastRequest.get(chatId) || 0;
    if (Date.now() - previous < 1200) return;
    lastRequest.set(chatId, Date.now());
    if (text.length > 100) { await send(chatId, "Kiritilgan ma’lumot juda uzun. Qayta urinib ko‘ring."); return; }

    const state = sessions.get(chatId);
    if (!state) {
      await send(chatId, "Avval sinf, sana va ism-familiyani ketma-ket kiriting.");
      await askClass(chatId);
      return;
    }
    try {
      if (state.step === "class") {
        const cls = normalizeClass(text);
        if (!cls) { await send(chatId, "Sinf noto‘g‘ri. Masalan, 8-A shaklida kiriting."); return; }
        sessions.set(chatId, { step: "date", className: cls });
        await send(chatId, "📅 Davomat sanasini kiriting.\nFormat: KK.OO.YYYY\nMasalan: 06.12.2026");
        return;
      }
      if (state.step === "date") {
        const date = parseDate(text);
        if (!date) { await send(chatId, "Sana noto‘g‘ri. Masalan: 06.12.2026 shaklida kiriting."); return; }
        if (new Date(date + "T12:00:00Z").getUTCDay() === 0) {
          await send(chatId, "Yakshanba kuni dars bo‘lmaydi. Boshqa sanani kiriting.");
          return;
        }
        sessions.set(chatId, { step: "name", className: state.className, date });
        await send(chatId, "👤 Endi o‘quvchining ism-familiyasini to‘liq kiriting.\nMasalan: Ziyodullayev Musurmon");
        return;
      }
      if (state.step === "choose") {
        const n = Number(text);
        if (!Number.isInteger(n) || n < 1 || n > state.matches.length) {
          await send(chatId, "Ro‘yxatdan mos o‘quvchining raqamini yuboring.");
          return;
        }
        const student = state.matches[n - 1];
        sessions.delete(chatId);
        await send(chatId, await attendanceText(student, state.date));
        await send(chatId, "Yana boshqa o‘quvchi uchun /start ni bosing.");
        return;
      }
      if (state.step === "name") {
        const students = await findStudents(state.className, text);
        if (!students.length) {
          await send(chatId, "Bu sinfda bunday o‘quvchi topilmadi. Ism-familiyani tekshirib qayta kiriting.");
          return;
        }
        if (students.length > 1) {
          sessions.set(chatId, { step: "choose", className: state.className, date: state.date, matches: students });
          await send(chatId, "Bir sinfda ham bir nechta mos o‘quvchi topildi. Keraklisining raqamini yuboring:\n\n" +
            students.map((s, i) => (i + 1) + ". " + s.surname + " " + s.given_name).join("\n"));
          return;
        }
        sessions.delete(chatId);
        await send(chatId, await attendanceText(students[0], state.date));
        await send(chatId, "Yana boshqa o‘quvchi uchun /start ni bosing.");
      }
    } catch (error) {
      console.error("Telegram bot request failed:", error.message);
      await send(chatId, "Hozircha davomatni olib bo‘lmadi. Birozdan keyin /start orqali qayta urinib ko‘ring.").catch(() => {});
    }
  }

  async function poll() {
    while (!stopped) {
      try {
        const updates = await call("getUpdates", { offset, timeout: 25, allowed_updates: ["message"] });
        for (const update of updates) { offset = update.update_id + 1; await handle(update); }
      } catch (error) {
        console.error("Telegram polling error:", error.message);
        await new Promise(resolve => setTimeout(resolve, 4000));
      }
    }
  }

  async function acquirePollingLock() {
    while (!stopped) {
      let client;
      try {
        client = await pool.connect();
        const result = await client.query("SELECT pg_try_advisory_lock(152202612) AS locked");
        if (result.rows[0].locked) { console.log("Telegram polling lock acquired."); return client; }
        client.release(); client = null;
        console.log("Another instance is polling Telegram; waiting for its lock.");
      } catch (error) {
        if (client) client.release();
        console.error("Telegram polling lock error:", error.message);
      }
      await new Promise(resolve => setTimeout(resolve, 5000));
    }
    return null;
  }

  acquirePollingLock().then(async client => {
    if (!client) return;
    try {
      await call("deleteWebhook", { drop_pending_updates: false });
      console.log("DAVOMAT PRO Telegram bot polling started.");
      await poll();
    } catch (error) {
      console.error("Telegram bot could not start:", error.message);
    } finally { client.release(); }
  });
};
