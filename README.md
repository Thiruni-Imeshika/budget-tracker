# Budget Tracker

## Run locally

```powershell
python -m pip install -r requirements.txt
python app.py
```

While Flask is running, open <http://127.0.0.1:5000> on the same computer. This local-only address is not the public GitHub Pages URL. Local development uses `budget.db`.

## Features

- Set monthly spending limits for individual expense categories from **More**.
- Review current-month category spending on **Home** and export transactions as CSV.
- CSV text cells are escaped to reduce spreadsheet formula-injection risk.

## Free public deployment with GitHub Pages

The static site in `docs/` runs without Flask, a database, or a payment card. The Flask app above remains available for local use. GitHub Pages on GitHub Free requires this repository to be public, so the source code will be visible to everyone.

1. Push the project to GitHub. Do not commit `.env`, `budget.db`, or database credentials.
2. On GitHub, open the repository and go to **Settings → Pages**.
3. Under **Build and deployment**, choose **Deploy from a branch**.
4. Choose branch `main` and folder `/docs`, then save.
5. Wait for the Pages deployment to finish. The site URL will be shown on the Pages settings screen.

The Pages version stores each visitor's data in that visitor's browser storage. Data is not sent to GitHub, but it does not sync to another device or browser and cannot be recovered if browser data is cleared. Use **More → Backup and restore** to download a private backup. The Neon database and Render configuration are not used by the Pages version; never publish their connection strings or secrets.
