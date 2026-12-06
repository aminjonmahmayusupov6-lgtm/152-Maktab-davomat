const TZ = "Asia/Tashkent";
const CLASSES = ["5-A","5-B","6-A","6-B","7-A","7-B","8-A","8-B","9-A","9-B","10-A","10-B","11-A","11-B"];
const STATUS = { Keldi: "✅ Keldi", Kelmagan: "❌ Kelmagan", Kechikdi: "⏰ Kechikdi", Sababli: "📝 Sababli" };
function today() { return new Intl.DateTimeFormat("en-CA", { timeZone: TZ, year:"numeric", month:"2-digit", day:"2-digit" }).format(new Date()); }
function displayDate(value) { const p=String(value).slice(0,10).split("-"); return p[2]+"."+p[1]+"."+p[0]; }
function normalize(value) { return String(value||"").toLocaleLowerCase("uz").normalize("NFD").replace(/[\u0300-\u036f]/g,"").replace(/[’‘ʻ]/g,"'").replace(/[^a-z0-9' -]/g," ").replace(/\s+/g," ").trim(); }
module.exports = function startTelegramBot(pool) {
  const token=process.env.TELEGRAM_BOT_TOKEN;
  if(!token){console.log("Telegram bot disabled: TELEGRAM_BOT_TOKEN is not set.");return;}
  const api="https://api.telegram.org/bot"+token; let offset=0; let stopped=false; const lastRequest=new Map();
  async function call(method,body){const response=await fetch(api+"/"+method,{method:"POST",headers:{"content-type":"application/json"},body:JSON.stringify(body),signal:AbortSignal.timeout(35000)});const data=await response.json();if(!response.ok||!data.ok)throw new Error(data.description||("Telegram API "+response.status));return data.result;}
  async function send(chatId,text){return call("sendMessage",{chat_id:chatId,text});}
  async function findStudent(raw){const name=normalize(raw),parts=name.split(" ").filter(Boolean);if(parts.length<2||name.length<5)return [];const surname=parts[0],given=parts.slice(1).join(" ");
    const exact=await pool.query("SELECT id,surname,given_name,class_name FROM dp_students WHERE active=TRUE AND class_name=ANY($1) AND lower(surname)=lower($2) AND lower(given_name)=lower($3) ORDER BY class_name LIMIT 10",[CLASSES,raw.trim().split(/\s+/)[0],raw.trim().split(/\s+/).slice(1).join(" ")]);
    if(exact.rowCount)return exact.rows;
    const partial=await pool.query("SELECT id,surname,given_name,class_name FROM dp_students WHERE active=TRUE AND class_name=ANY($1) AND lower(surname) LIKE $2 AND lower(given_name) LIKE $3 ORDER BY class_name,surname,given_name LIMIT 10",[CLASSES,"%"+surname+"%","%"+given+"%"]);return partial.rows;
  }
  async function attendanceText(student){const date=today();const results=await Promise.all([pool.query("SELECT lesson_hour,status FROM dp_attendance WHERE student_id=$1 AND attendance_date=$2 ORDER BY lesson_hour",[student.id,date]),pool.query("SELECT status,note FROM dp_daily_attendance WHERE student_id=$1 AND attendance_date=$2",[student.id,date])]);
    const byHour=new Map(results[0].rows.map(r=>[Number(r.lesson_hour),r.status]));const lines=["📚 DAVOMAT PRO","👤 "+student.surname+" "+student.given_name,"🏫 Sinf: "+student.class_name,"📅 Sana: "+displayDate(date),"","SOATLIK DAVOMAT:"];
    for(let hour=1;hour<=7;hour++){const status=byHour.get(hour);lines.push(hour+"-dars: "+(status?(STATUS[status]||status):"➖ Belgilanmagan"));}
    const day=results[1].rows[0];lines.push("","KUNLIK DAVOMAT:",day?(STATUS[day.status]||day.status):"➖ Belgilanmagan");if(day&&day.note)lines.push("Izoh: "+day.note.slice(0,180));lines.push("","Ma’lumotlar DAVOMAT PRO bazasidan olindi.");return lines.join("\n");
  }
  async function handle(update){const message=update.message;if(!message||!message.chat||typeof message.text!=="string")return;const chatId=message.chat.id,text=message.text.trim();
    if(text.startsWith("/start")||text.startsWith("/help")){await send(chatId,"Assalomu alaykum! 👋\n\nDAVOMAT PRO botiga xush kelibsiz.\n\nO‘quvchining davomatini ko‘rish uchun uning ism-familiyasini to‘liq yozing.\nMasalan: Shudgorov Kessak\n\nEslatma: ism-familiya orqali qidiruv ochiq. Boshqa foydalanuvchilar ham o‘quvchi davomatini ko‘rishi mumkin.");return;}
    if(text.startsWith("/")){await send(chatId,"Davomatni tekshirish uchun o‘quvchining ism-familiyasini yozing.");return;}
    const previous=lastRequest.get(chatId)||0;if(Date.now()-previous<2500)return;lastRequest.set(chatId,Date.now());if(text.length>100){await send(chatId,"Ism-familiyani qisqaroq va to‘liq yozing.");return;}
    try{const students=await findStudent(text);if(!students.length){await send(chatId,"O‘quvchi topilmadi. Ism va familiyani to‘liq yozing. Masalan: Shudgorov Kessak.");}else if(students.length>1){await send(chatId,"Bir nechta mos o‘quvchi topildi. Sinfini ham qo‘shib aniqlashtiring:\n\n"+students.map(s=>"• "+s.surname+" "+s.given_name+" — "+s.class_name).join("\n"));}else{await send(chatId,await attendanceText(students[0]));}}catch(error){console.error("Telegram bot request failed:",error.message);await send(chatId,"Hozircha davomatni olib bo‘lmadi. Birozdan keyin qayta urinib ko‘ring.").catch(()=>{});}
  }
  async function poll(){while(!stopped){try{const updates=await call("getUpdates",{offset,timeout:25,allowed_updates:["message"]});for(const update of updates){offset=update.update_id+1;await handle(update);}}catch(error){console.error("Telegram polling error:",error.message);await new Promise(resolve=>setTimeout(resolve,4000));}}}
  // A PostgreSQL session-level advisory lock ensures only one Render instance polls Telegram,
  // including during overlapping zero-downtime deploys. The lock releases automatically when
  // the old process exits or its database connection closes.
  async function acquirePollingLock(){while(!stopped){let client;try{client=await pool.connect();const result=await client.query("SELECT pg_try_advisory_lock(152202612) AS locked");if(result.rows[0].locked){console.log("Telegram polling lock acquired.");return client;}client.release();client=null;console.log("Another instance is polling Telegram; waiting for its lock.");}catch(error){if(client)client.release();console.error("Telegram polling lock error:",error.message);}await new Promise(resolve=>setTimeout(resolve,5000));}return null;}
  acquirePollingLock().then(async client=>{if(!client)return;try{await call("deleteWebhook",{drop_pending_updates:false});console.log("DAVOMAT PRO Telegram bot polling started.");await poll();}catch(error){console.error("Telegram bot could not start:",error.message);}finally{client.release();}});
};