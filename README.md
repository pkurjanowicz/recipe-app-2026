# Health Food Sponsors

Node.js + SQLite. The whole site is behind a login. Anyone with an account can add, edit and like recipes.

## Run locally
```
npm install
FIRST_USER_PASSWORD="a-long-password" npm start
```
Open http://localhost:3000 and log in as pkurjanowicz5@gmail.com (or the address in FIRST_USER_EMAIL).

## Accounts
- The first user is created from the `FIRST_USER_EMAIL` (default pkurjanowicz5@gmail.com) and `FIRST_USER_PASSWORD` environment variables, and is the administrator.
- The administrator adds people at /users.html and tells them their password. Entering an existing email there resets that person's password.
- To reset your own password, change `FIRST_USER_PASSWORD` in your host's settings and redeploy.
- Passwords are stored hashed (scrypt). Logins last 30 days. Login attempts are rate-limited.

## Features
- Add recipes, or import by link from budgetbytes.com, feelgoodfoodie.net, dinneratthezoo.com or recipetineats.com.
- Anyone logged in can edit any recipe. The previous version is saved in the `edits` table.
- One like per person per recipe, tied to the account. Sort by most liked or newest. Filters: search, category, total time.

## Deploy (Render)
Build `npm install`, start `npm start`, paid instance with a persistent disk. Environment variables:
`FIRST_USER_PASSWORD` (10+ characters), `DATA_DIR` (the disk's mount path). Then add your custom domain.
