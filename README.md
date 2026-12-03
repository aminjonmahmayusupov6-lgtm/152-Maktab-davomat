# DAVOMAT PRO

Dark UI bilan soatlik maktab davomat tizimi.

## Xususiyatlar
- Cheklanmagan miqdorda o‘quvchi qo‘shish
- Admin va o‘quvchi kabinetlari
- Har bir kun va dars soati uchun davomat
- Keldi / Kelmagan / Kechikdi / Sababli holatlari
- O‘quvchi loginini yaratish va birinchi kirishda parolni almashtirish
- Kunlik statistika
- PostgreSQL orqali saqlash

## Render sozlamalari
Build: `npm install`
Start: `npm start`
Health check: `/health`

Environment: `DATABASE_URL`, `SESSION_SECRET`, `ADMIN_SETUP_KEY`, `NODE_ENV=production`.
