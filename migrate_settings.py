import os, shutil, sqlite3

db = "/data/budget.db"
if not os.path.exists(db):
    print("No budget.db found")
    raise SystemExit(0)

shutil.copy2(db, "/data/budget.db.before_fix")
conn = sqlite3.connect(db)
cur = conn.cursor()

cols = [r[1] for r in cur.execute("PRAGMA table_info(settings)").fetchall()]
print("Old settings cols:", cols)

limit_val = "50000"
if "key" in cols and "value" in cols:
    row = cur.execute("SELECT value FROM settings WHERE key='monthly_limit'").fetchone()
    if row and row[0]:
        limit_val = str(row[0])
elif "monthly_limit" in cols:
    row = cur.execute("SELECT monthly_limit FROM settings LIMIT 1").fetchone()
    if row and row[0] is not None:
        limit_val = str(row[0])

cur.execute("DROP TABLE IF EXISTS settings_old")
cur.execute("ALTER TABLE settings RENAME TO settings_old")
cur.execute("CREATE TABLE settings (key TEXT PRIMARY KEY, value TEXT NOT NULL)")
cur.execute("INSERT OR REPLACE INTO settings (key, value) VALUES ('monthly_limit', ?)", (limit_val,))
conn.commit()
conn.close()
print("Fixed! monthly_limit =", limit_val)
