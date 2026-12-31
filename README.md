# Budget Tracker

## Open the app online

Use the live GitHub Pages app: **[Open Budget Tracker](https://thiruni-imeshika.github.io/budget-tracker/)**.

The link above is for the public website. Your data stays in the browser you use unless cloud sync is enabled; see [Enable accounts and sync](#enable-accounts-and-sync) below.

## Run the Flask version locally

```powershell
python -m pip install -r requirements.txt
python app.py
```

After starting Flask, open <http://127.0.0.1:8003> on the same computer. This address only works on your computer and is not the public website link above. Local development uses `budget.db`.

## Build the Android app

The Android app packages the existing `docs/` interface and keeps budget data on that device. Uninstalling the app removes its local data; export a copy first from **More → Save or restore your data**. Install Node.js 24 and Android Studio with Android SDK Platform 37, Build Tools 37.0.0, and Platform Tools. The Android Emulator is not required. Then run:

```powershell
npm install
npm run android:apk
```

The APK is written to `android/app/build/outputs/apk/debug/app-debug.apk`. Copy it to your Android phone, open the file, allow installs from that file source if Android asks, and install it. This installs the app directly without publishing it to Google Play.

## Features

- Add expenses, income, and transfers using the streamlined **Quick Entry** form.
- Review recent transactions on **Home**, with income and expenses shown in distinct colors.
- Manage account balances and bank details, spending limits, and savings goals in their own bottom-navigation tabs.
- Manage custom categories, recurring entries, and data backups from **More**.
- Review category charts, search and filter transactions, and export a summary or CSV.
- CSV text cells are escaped to reduce spreadsheet formula-injection risk.

## User guide

1. Open the [live Budget Tracker](https://thiruni-imeshika.github.io/budget-tracker/).
2. On **Home**, select **+ Add** in **Quick Entry**. Choose expense, income, or transfer; enter the amount, category (when applicable), and account. Select **Save transaction**. For a transfer, choose a different destination account. Use **Date, note, and other details** for an earlier date or extra details.
3. Recent transactions appear on **Home**. Select **View all transactions** to see the full list, or open **Search and filter transactions** to find entries. Use a transaction's three-dot menu to edit or delete it.
4. Use **Accounts** to review balances, add your bank name and account number, and update starting balances. The account number is masked in app labels; the full number is in its input field and backup data. Use **Budgets** to set a monthly limit or category limits; spending progress and warnings appear there.
5. Use **Charts** to review expense or income by category. Use **Goals** to add and track savings goals. **More** contains custom categories, recurring entries, and data backups.
6. To protect or move your data, go to **More → Save or restore your data → Save a copy**. To bring data back, choose **Restore a saved copy** and select a Budget Tracker backup file. Restoring replaces the data currently in that browser.

The public website saves data in the browser you use unless cloud sync is configured. Bank details are stored with your budget and included in backups; if cloud sync is enabled, they sync to Supabase. Only the last four account-number digits appear in account labels. Enter these details only if you are comfortable storing them in the browser or, when enabled, in your Supabase account. Save a backup before clearing browser data or changing devices.

## Free public deployment with GitHub Pages

The static site in `docs/` runs on GitHub Pages and can use Supabase for email/password accounts and cloud sync. Flask remains available for local use. GitHub Pages on GitHub Free requires this repository to be public, so the source code will be visible to everyone.

### Enable accounts and sync

1. Create a Supabase project on its Free plan. If signup asks you to add a payment card and you do not have one, stop; do not enter payment details.
2. In Supabase **SQL Editor**, run [`supabase/schema.sql`](./supabase/schema.sql). It creates the per-user data table, row-level security policies, and a version-checked save function.
3. In Supabase **Authentication → URL Configuration**, set the Site URL and allowed redirect URL to your GitHub Pages address, for example `https://thiruni-imeshika.github.io/budget-tracker/`.
4. Copy the Supabase **Project URL** and the public **anon/publishable key** into [`docs/supabase-config.js`](./docs/supabase-config.js). These two browser settings are public; do not put a database password or `service_role` key there.
5. In GitHub, open the repository and choose **Settings → Pages → Build and deployment → Deploy from a branch**. Select branch `main` and folder `/docs`.
6. After deployment, create an account with an email address, confirm it from the email, and sign in. Use the same account on other devices to sync.

The public browser key is safe to publish only with the included row-level security rules enabled. Never publish a database connection string, password, or service-role key. Free plans have usage limits and Supabase may pause inactive free projects; this is for testing, not sensitive financial records. If Supabase requires a card or paid upgrade, do not continue if you want to keep the project free.

If `docs/supabase-config.js` is left blank, the Pages site remains in local-only mode: data stays in that browser and does not sync. Existing local-only data is kept separately; after signing in, use **Import this device's data** only if you intend to replace that account's cloud copy with it. Concurrent edits from another device are detected; download an unsynced backup before choosing **Use cloud copy**.

Use **More → Save a copy** to download your transactions and settings, then **Restore a saved copy** to bring them back if needed. GitHub Pages does not use the Flask app's Neon or Render configuration.
