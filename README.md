# Recipe Box

Node.js + SQLite. One server serves the site, the API and the database.

## Run locally
```
npm install
ADMIN_PASSWORD="pick-a-long-password" npm start
```
Site: http://localhost:3000   Approvals: http://localhost:3000/admin.html

## How it works
- Anyone can submit a recipe or suggest an edit. Nothing goes live until you approve it at /admin.html.
- Likes are public and instant (one per browser, toggleable). "Most liked" is the default sort.
- Filters: search (name or ingredient), category, total time, sort.
- Import: paste a recipe link from budgetbytes.com, feelgoodfoodie.net, dinneratthezoo.com or recipetineats.com.
  It reads the page's structured recipe data and fills the form for review. Imported recipes keep a link to the source.

## Deploy on your domain
Use a host that runs Node and has a persistent disk (Render, Railway, Fly.io, or a VPS).
1. Upload this folder (or push it to GitHub and connect it).
2. Build command `npm install`, start command `npm start`.
3. Set env vars: `ADMIN_PASSWORD`, and `DATA_DIR` pointing at the persistent disk (e.g. `/data`).
4. Add your domain in the host's dashboard and create the DNS records it shows you. HTTPS is automatic on these hosts.
Without a persistent disk the database is wiped on every deploy.

## Notes
- Back up the `recipes.db` file in DATA_DIR regularly.
- Only republish scraped recipes where the original site's terms allow it. Keep the source link and consider rewriting the text in your own words.
- Spam protection is a basic per-IP rate limit plus your approval step.
