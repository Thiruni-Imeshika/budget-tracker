# Budget Tracker

## Run locally

```powershell
python -m pip install -r requirements.txt
python app.py
```

Open <http://127.0.0.1:5000>. Local development uses `budget.db`.

## Features

- Set monthly spending limits for individual expense categories from **More**.
- Review current-month category spending on **Home** and export transactions as CSV.
- CSV text cells are escaped to reduce spreadsheet formula-injection risk.

## Free public test deployment

GitHub stores the source code; it does not run this Flask application. The included `render.yaml` configures a free Render web service. Render's free filesystem is temporary, so the app stores cloud data in Neon PostgreSQL instead.

1. Push this repository to GitHub. Do not commit `.env`, `budget.db`, or database credentials.
2. Create a free Neon project and database. Copy its pooled PostgreSQL connection string; Neon credentials must remain private.
3. In Render, create a Blueprint from the GitHub repository and select the free web service.
4. When prompted for `DATABASE_URL`, paste the Neon pooled connection string. Render generates and stores `SECRET_KEY`.
5. Deploy and wait for the Render service to finish building. The first request may take about a minute after the free service has been idle.

The app creates a separate PostgreSQL schema for each anonymous browser profile. Users do not need accounts, but their data is tied to that browser and its cookies. Clearing cookies, using a different browser/device, or changing the Render `SECRET_KEY` makes the previous data inaccessible. There is no cross-device recovery.

Free services have usage limits and may sleep when idle. Neon Free has storage and compute limits; Render Free may suspend services after included usage is exhausted. This setup is for testing, not production financial data. Do not add a payment method if you want to avoid charges.
