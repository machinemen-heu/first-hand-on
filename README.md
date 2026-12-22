# RPECB SHOP server

Orders, stock, staff/admin logins and printer queue for the in-shop ordering system. Node 20+ and a disk that persists (the data is the file `shop.db`).

## Run
    npm install
    ADMIN_PASSWORD='choose-a-long-password' PRINTER_KEY='a-long-random-string' npm start

First start creates the administrator (`ADMIN_USER`, default `admin`). Optional: `PORT`, `DB_FILE`, `SHOP_TZ` (default Asia/Dubai). Put it behind HTTPS (any hosting platform or a reverse proxy does this); login cookies are HttpOnly and SameSite=Strict.

## Screens
The storefront, staff orders screen and admin Stock screen are one page (`public/index.html`) served by this server. Open it on the counter tablet with `#kiosk` on the end of the address (e.g. `https://YOUR-DOMAIN/#kiosk`) so it resets for the next customer 30 seconds after an order. Phones use the same address without `#kiosk` (QR code).

## Roles
- Administrator: everything, including products, prices, stock, reports, staff accounts, cancelling orders, approving or rejecting cancellation requests, category codes.
- Staff: see orders, advance status, mark paid and collected (recorded by name), reprint, and request cancellation. Nothing else; the server rejects any other call.

## Printer (Star CloudPRNT style)
Set the printer's server URL to `https://YOUR-DOMAIN/cloudprnt/YOUR-PRINTER_KEY`. It polls, fetches each new ticket as plain text, and confirms. Check the polling settings and text options against your printer model's CloudPRNT manual before going live.

## Backups
Copy `shop.db` daily (or `sqlite3 shop.db ".backup backup.db"`). Keep copies off the server.

## API summary
Public: `GET /api/products`, `POST /api/orders {items:[{id,qty}],device}`, `GET /api/orders/:code/status`.
Login: `POST /api/login {name,password}`, `POST /api/logout`, `GET /api/me`.
Staff+admin: `GET /api/orders`, `POST /api/orders/:id/{advance,request-cancel,reprint}`.
Admin: `POST /api/orders/:id/{cancel,reject-cancel}`, products `POST/PATCH/DELETE /api/products`, `GET /api/categories`, `POST /api/categories/regenerate`, users `GET/POST/PATCH /api/users`, `GET /api/reports/summary`.
