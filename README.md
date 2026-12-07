# Recipe Box

Node.js + SQLite. One server serves the site, the API and the database. No accounts, no approvals: anyone can add, edit and like recipes.

## Run locally
```
npm install
npm start
```
Open http://localhost:3000

## Features
- Add recipes, or import one by pasting a link from budgetbytes.com, feelgoodfoodie.net, dinneratthezoo.com or recipetineats.com.
- Anyone can edit any recipe. The previous version is saved in the `edits` table of the database.
- Likes (one per browser, toggleable). Default sort is most liked. Filters: search, category, total time.
- Basic per-IP rate limits on adding, editing, importing and liking.

## Deploy (Render)
Build command `npm install`, start command `npm start`, a paid instance with a persistent disk,
and the environment variable `DATA_DIR` set to the disk's mount path. Then add your custom domain.

## Cleaning up spam
There is no admin page. Use the Render **Shell** tab on your service:
```
sqlite3 $DATA_DIR/recipes.db "SELECT id,title FROM recipes ORDER BY id DESC LIMIT 20;"
sqlite3 $DATA_DIR/recipes.db "DELETE FROM recipes WHERE id=123;"
```
(If `sqlite3` isn't installed there, tell Claude and it can add a delete tool.)
