import csv
import io
import math
import os
import re
import secrets
import sqlite3
import threading
import uuid
from datetime import datetime, timedelta
from difflib import SequenceMatcher
from flask import Flask, Response, abort, g, redirect, render_template, request, session, url_for
from psycopg import connect as postgres_connect
from psycopg.rows import dict_row

app = Flask(__name__)
app.config.update(
    SECRET_KEY=os.environ.get("SECRET_KEY") or secrets.token_hex(32),
    PERMANENT_SESSION_LIFETIME=timedelta(days=365),
    SESSION_COOKIE_HTTPONLY=True,
    SESSION_COOKIE_SAMESITE="Lax",
    SESSION_COOKIE_SECURE=os.environ.get("SESSION_COOKIE_SECURE", "").lower() == "true",
)

if os.environ.get("APP_ENV") == "production":
    if not os.environ.get("SECRET_KEY"):
        raise RuntimeError("SECRET_KEY must be configured for production.")
    if not os.environ.get("DATABASE_URL"):
        raise RuntimeError("DATABASE_URL must be configured for production.")


@app.after_request
def disable_html_caching(response):
    if request.path in ("/", "/export.csv") or request.path.startswith("/static/"):
        response.headers["Cache-Control"] = "no-store, no-cache, must-revalidate, max-age=0"
        response.headers["Pragma"] = "no-cache"
        response.headers["Expires"] = "0"
    return response

DEFAULT_ACCOUNTS = ["Cash", "Bank", "Card/Wallet", "Savings"]

DEFAULT_EXPENSE_CATS = [
    ("Food", "🍽️"),
    ("Travel", "🚌"),
    ("Bills", "💡"),
    ("Shopping", "🛍️"),
    ("Health", "💊"),
    ("Education", "📚"),
]

DEFAULT_INCOME_CATS = [
    ("Salary", "💼"),
    ("Allowance", "🎁"),
    ("Freelance", "💻"),
    ("Bonus", "🎉"),
]

_db_initialized = False
_initialized_pg_schemas = set()
_pg_init_lock = threading.Lock()


def get_db_path() -> str:
    return os.environ.get("DB_PATH", "budget.db")


def _connect_sqlite(db_path: str) -> sqlite3.Connection:
    parent = os.path.dirname(db_path)
    if parent:
        os.makedirs(parent, exist_ok=True)

    conn = sqlite3.connect(db_path, timeout=10)
    conn.row_factory = sqlite3.Row
    conn.execute("PRAGMA busy_timeout = 10000")
    return conn


class PostgresConnection:
    def __init__(self, connection):
        self.connection = connection

    def execute(self, query: str, parameters=()):
        return self.connection.execute(query.replace("?", "%s"), parameters)

    def commit(self):
        self.connection.commit()

    def close(self):
        self.connection.close()


def _init_postgres_schema(conn):
    conn.execute("""
        CREATE TABLE IF NOT EXISTS transactions (
            id BIGSERIAL PRIMARY KEY,
            type TEXT NOT NULL,
            category TEXT NOT NULL,
            account TEXT NOT NULL,
            to_account TEXT NOT NULL DEFAULT '',
            amount DOUBLE PRECISION NOT NULL,
            tx_date TEXT NOT NULL,
            remark TEXT NOT NULL DEFAULT '',
            goal_id BIGINT,
            created_at TEXT NOT NULL DEFAULT (CURRENT_TIMESTAMP::text)
        )
    """)
    conn.execute("""
        CREATE TABLE IF NOT EXISTS savings_goals (
            id BIGSERIAL PRIMARY KEY,
            title TEXT NOT NULL,
            target_amount DOUBLE PRECISION NOT NULL,
            saved_amount DOUBLE PRECISION NOT NULL DEFAULT 0
        )
    """)
    conn.execute("""
        CREATE TABLE IF NOT EXISTS recurring_rules (
            id BIGSERIAL PRIMARY KEY,
            type TEXT NOT NULL,
            category TEXT NOT NULL,
            account TEXT NOT NULL,
            amount DOUBLE PRECISION NOT NULL,
            day_of_month INTEGER NOT NULL DEFAULT 1,
            remark TEXT NOT NULL DEFAULT '',
            last_applied TEXT NOT NULL DEFAULT ''
        )
    """)
    conn.execute("""
        CREATE TABLE IF NOT EXISTS categories (
            id BIGSERIAL PRIMARY KEY,
            cat_type TEXT NOT NULL,
            name TEXT NOT NULL,
            icon TEXT NOT NULL DEFAULT '⭐',
            UNIQUE(cat_type, name)
        )
    """)
    conn.execute("""
        CREATE TABLE IF NOT EXISTS settings (
            key TEXT PRIMARY KEY,
            value TEXT NOT NULL
        )
    """)
    conn.execute("""
        CREATE TABLE IF NOT EXISTS account_balances (
            account TEXT PRIMARY KEY,
            opening_balance DOUBLE PRECISION NOT NULL DEFAULT 0
        )
    """)
    conn.execute("""
        CREATE TABLE IF NOT EXISTS category_budgets (
            category TEXT PRIMARY KEY,
            monthly_limit DOUBLE PRECISION NOT NULL CHECK (monthly_limit >= 0)
        )
    """)
    conn.execute("ALTER TABLE transactions ADD COLUMN IF NOT EXISTS goal_id BIGINT")
    conn.execute("ALTER TABLE recurring_rules ADD COLUMN IF NOT EXISTS last_applied TEXT NOT NULL DEFAULT ''")
    for acc in DEFAULT_ACCOUNTS:
        conn.execute(
            "INSERT INTO account_balances (account, opening_balance) VALUES (?, 0) ON CONFLICT(account) DO NOTHING",
            (acc,),
        )
    conn.execute(
        "INSERT INTO settings (key, value) VALUES ('monthly_limit', '50000') ON CONFLICT(key) DO NOTHING"
    )
    for cat_type, categories in (("expense", DEFAULT_EXPENSE_CATS), ("income", DEFAULT_INCOME_CATS)):
        for name, icon in categories:
            conn.execute(
                "INSERT INTO categories (cat_type, name, icon) VALUES (?, ?, ?) ON CONFLICT(cat_type, name) DO NOTHING",
                (cat_type, name, icon),
            )
    conn.commit()


@app.before_request
def ensure_anonymous_user():
    if os.environ.get("DATABASE_URL"):
        anonymous_id = session.get("anonymous_user_id")
        if not isinstance(anonymous_id, str) or not re.fullmatch(r"[a-f0-9]{32}", anonymous_id):
            session["anonymous_user_id"] = uuid.uuid4().hex
        session.permanent = True


def get_db():
    if os.environ.get("DATABASE_URL"):
        anonymous_id = session.get("anonymous_user_id")
        if not isinstance(anonymous_id, str) or not re.fullmatch(r"[a-f0-9]{32}", anonymous_id):
            raise RuntimeError("Anonymous browser session was not initialized.")
        schema = f"user_{anonymous_id}"
        if "db" not in g or g.get("db_schema") != schema:
            database_url = os.environ["DATABASE_URL"]
            if database_url.startswith("postgres://"):
                database_url = "postgresql://" + database_url[len("postgres://"):]
            raw_conn = postgres_connect(database_url, connect_timeout=10, row_factory=dict_row)
            conn = PostgresConnection(raw_conn)
            conn.execute(f'CREATE SCHEMA IF NOT EXISTS "{schema}"')
            conn.execute(f'SET search_path TO "{schema}"')
            if schema not in _initialized_pg_schemas:
                with _pg_init_lock:
                    if schema not in _initialized_pg_schemas:
                        _init_postgres_schema(conn)
                        _initialized_pg_schemas.add(schema)
            g.db = conn
            g.db_schema = schema
        return g.db

    db_path = get_db_path()
    if "db" not in g or g.get("db_path") != db_path:
        conn = _connect_sqlite(db_path)
        g.db = conn
        g.db_path = db_path
    return g.db


@app.teardown_appcontext
def close_db(error=None):
    conn = g.pop("db", None)
    if conn is not None:
        conn.close()


def init_db(db_path: str | None = None):
    global _db_initialized
    target_path = db_path or get_db_path()

    conn = _connect_sqlite(target_path)
    cur = conn.cursor()

    try:
        cur.execute("PRAGMA journal_mode = WAL")
    except sqlite3.OperationalError:
        pass

    cur.execute("""
        CREATE TABLE IF NOT EXISTS transactions (
            id INTEGER PRIMARY KEY AUTOINCREMENT,
            type TEXT NOT NULL,
            category TEXT NOT NULL,
            account TEXT NOT NULL,
            to_account TEXT NOT NULL DEFAULT '',
            amount REAL NOT NULL,
            tx_date TEXT NOT NULL,
            remark TEXT NOT NULL DEFAULT '',
            goal_id INTEGER,
            created_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP
        )
    """)

    cur.execute("""
        CREATE TABLE IF NOT EXISTS savings_goals (
            id INTEGER PRIMARY KEY AUTOINCREMENT,
            title TEXT NOT NULL,
            target_amount REAL NOT NULL,
            saved_amount REAL NOT NULL DEFAULT 0
        )
    """)

    cur.execute("""
        CREATE TABLE IF NOT EXISTS recurring_rules (
            id INTEGER PRIMARY KEY AUTOINCREMENT,
            type TEXT NOT NULL,
            category TEXT NOT NULL,
            account TEXT NOT NULL,
            amount REAL NOT NULL,
            day_of_month INTEGER NOT NULL DEFAULT 1,
            remark TEXT NOT NULL DEFAULT '',
            last_applied TEXT NOT NULL DEFAULT ''
        )
    """)

    cur.execute("""
        CREATE TABLE IF NOT EXISTS categories (
            id INTEGER PRIMARY KEY AUTOINCREMENT,
            cat_type TEXT NOT NULL,
            name TEXT NOT NULL,
            icon TEXT NOT NULL DEFAULT '⭐',
            UNIQUE(cat_type, name)
        )
    """)

    cur.execute("""
        CREATE TABLE IF NOT EXISTS settings (
            key TEXT PRIMARY KEY,
            value TEXT NOT NULL
        )
    """)

    cur.execute("""
        CREATE TABLE IF NOT EXISTS account_balances (
            account TEXT PRIMARY KEY,
            opening_balance REAL NOT NULL DEFAULT 0
        )
    """)
    cur.execute("""
        CREATE TABLE IF NOT EXISTS category_budgets (
            category TEXT PRIMARY KEY,
            monthly_limit REAL NOT NULL CHECK (monthly_limit >= 0)
        )
    """)

    # Auto-migrate old settings table if it has monthly_limit instead of key/value
    s_cols = [r[1] for r in cur.execute("PRAGMA table_info(settings)").fetchall()]
    if s_cols and "key" not in s_cols:
        old_val = "50000"
        if "monthly_limit" in s_cols:
            row = cur.execute("SELECT monthly_limit FROM settings LIMIT 1").fetchone()
            if row and row[0] is not None:
                old_val = str(row[0])
        cur.execute("DROP TABLE IF EXISTS settings_old")
        cur.execute("ALTER TABLE settings RENAME TO settings_old")
        cur.execute("""
            CREATE TABLE settings (
                key TEXT PRIMARY KEY,
                value TEXT NOT NULL
            )
        """)
        cur.execute(
            "INSERT OR REPLACE INTO settings (key, value) VALUES ('monthly_limit', ?)",
            (old_val,),
        )

    # Auto-migrate missing columns on old tables
    tx_cols = [r[1] for r in cur.execute("PRAGMA table_info(transactions)").fetchall()]
    if tx_cols and "goal_id" not in tx_cols:
        cur.execute("ALTER TABLE transactions ADD COLUMN goal_id INTEGER")

    rec_cols = [r[1] for r in cur.execute("PRAGMA table_info(recurring_rules)").fetchall()]
    if rec_cols and "last_applied" not in rec_cols:
        cur.execute("ALTER TABLE recurring_rules ADD COLUMN last_applied TEXT NOT NULL DEFAULT ''")

    for acc in DEFAULT_ACCOUNTS:
        cur.execute(
            "INSERT OR IGNORE INTO account_balances (account, opening_balance) VALUES (?, 0)",
            (acc,),
        )

    cur.execute("INSERT OR IGNORE INTO settings (key, value) VALUES ('monthly_limit', '50000')")

    for name, icon in DEFAULT_EXPENSE_CATS:
        cur.execute(
            "INSERT OR IGNORE INTO categories (cat_type, name, icon) VALUES ('expense', ?, ?)",
            (name, icon),
        )
    for name, icon in DEFAULT_INCOME_CATS:
        cur.execute(
            "INSERT OR IGNORE INTO categories (cat_type, name, icon) VALUES ('income', ?, ?)",
            (name, icon),
        )

    conn.commit()
    conn.close()
    _db_initialized = True


@app.before_request
def ensure_db():
    if os.environ.get("DATABASE_URL"):
        get_db()
    elif not _db_initialized:
        init_db()


def base_account_name(acc_label: str) -> str:
    if not acc_label:
        return "Cash"
    for acc in DEFAULT_ACCOUNTS:
        if acc_label == acc or acc_label.startswith(acc + " "):
            return acc
    return acc_label


def format_account_label(acc: str, tag: str = "") -> str:
    acc = (acc or "Cash").strip()
    tag = (tag or "").strip()
    if not tag:
        return acc
    if tag.lower().startswith(acc.lower()):
        return tag
    return f"{acc} ({tag})"


def get_opening_balances(conn: sqlite3.Connection) -> dict[str, float]:
    balances = {acc: 0.0 for acc in DEFAULT_ACCOUNTS}
    rows = conn.execute("SELECT account, opening_balance FROM account_balances").fetchall()
    for r in rows:
        acc = r["account"]
        if acc in balances:
            balances[acc] = float(r["opening_balance"] or 0.0)
    return balances


def apply_recurring_for_today(conn: sqlite3.Connection):
    today = datetime.now()
    today_str = today.strftime("%Y-%m-%d")
    month_key = today.strftime("%Y-%m")
    day_num = today.day

    rules = conn.execute("SELECT * FROM recurring_rules").fetchall()
    for r in rules:
        if r["last_applied"] == month_key:
            continue
        if int(r["day_of_month"]) <= day_num:
            conn.execute(
                """
                INSERT INTO transactions (type, category, account, to_account, amount, tx_date, remark)
                VALUES (?, ?, ?, '', ?, ?, ?)
                """,
                (
                    r["type"],
                    r["category"],
                    r["account"],
                    float(r["amount"]),
                    today_str,
                    (r["remark"] or "Recurring").strip(),
                ),
            )
            conn.execute(
                "UPDATE recurring_rules SET last_applied = ? WHERE id = ?",
                (month_key, r["id"]),
            )


def find_duplicate_ids(rows) -> set[int]:
    seen = {}
    dup_ids = set()
    for r in rows:
        key = (
            r["type"],
            r["tx_date"],
            r["account"],
            r["to_account"],
            r["category"].strip().lower(),
            round(float(r["amount"]), 2),
        )
        if key in seen:
            dup_ids.add(seen[key])
            dup_ids.add(r["id"])
        else:
            seen[key] = r["id"]
    return dup_ids


def parse_search_query(query: str):
    q = (query or "").strip()
    if not q:
        return None, ""
    if re.fullmatch(r"\d{4}-\d{2}-\d{2}", q):
        return ("exact_date", q), f"Date: {q}"
    if re.fullmatch(r"\d{4}-\d{2}", q):
        return ("month", q), f"Month: {q}"
    return ("text", q.lower()), f"Search: {q}"


def matches_search(row, parsed) -> bool:
    if not parsed:
        return True
    kind, val = parsed
    tx_date = str(row["tx_date"] or "")
    if kind == "exact_date":
        return tx_date == val
    if kind == "month":
        return tx_date.startswith(val)
    haystack = " ".join([
        str(row["type"] or ""),
        str(row["category"] or ""),
        str(row["account"] or ""),
        str(row["to_account"] or ""),
        tx_date,
        str(row["remark"] or ""),
    ]).lower()
    if val in haystack:
        return True
    for token in haystack.split():
        if SequenceMatcher(None, val, token).ratio() >= 0.82:
            return True
    return False


def csv_safe_text(value) -> str:
    text = "" if value is None else str(value)
    if text and (text[0] in ("=", "+", "-", "@", "\t", "\r") or text.lstrip().startswith(("=", "+", "-", "@"))):
        return "'" + text
    return text


@app.route("/")
def index():
    conn = get_db()
    apply_recurring_for_today(conn)
    conn.commit()

    tab = request.args.get("tab", "home")
    if tab not in ("home", "charts", "more"):
        tab = "home"

    view = request.args.get("view", "all")
    selected_cat = request.args.get("category", "all")
    search_date = (request.args.get("search_date") or "").strip()
    show_report = request.args.get("report", "0") == "1"

    edit_id = request.args.get("edit_id", type=int)
    edit_goal_id = request.args.get("edit_goal_id", type=int)
    edit_rec_id = request.args.get("edit_rec_id", type=int)

    all_tx = conn.execute(
        "SELECT * FROM transactions ORDER BY tx_date DESC, id DESC"
    ).fetchall()

    opening_balances = get_opening_balances(conn)
    tx_account_balances = {acc: 0.0 for acc in DEFAULT_ACCOUNTS}
    savings_used_this_month = 0.0
    current_month = datetime.now().strftime("%Y-%m")

    for t in all_tx:
        t_type = t["type"]
        amt = float(t["amount"] or 0.0)
        from_base = base_account_name(t["account"])
        to_base = base_account_name(t["to_account"])

        if t_type == "income":
            if from_base in tx_account_balances:
                tx_account_balances[from_base] += amt
        elif t_type == "expense":
            if from_base in tx_account_balances:
                tx_account_balances[from_base] -= amt
            if from_base == "Savings" and str(t["tx_date"]).startswith(current_month):
                savings_used_this_month += amt
        elif t_type == "transfer":
            if from_base in tx_account_balances:
                tx_account_balances[from_base] -= amt
            if to_base in tx_account_balances:
                tx_account_balances[to_base] += amt
            if from_base == "Savings" and str(t["tx_date"]).startswith(current_month):
                savings_used_this_month += amt

    account_balances = {
        acc: opening_balances.get(acc, 0.0) + tx_account_balances.get(acc, 0.0)
        for acc in DEFAULT_ACCOUNTS
    }
    balance = sum(account_balances.values())

    parsed_search, search_hint = parse_search_query(search_date)
    searched_tx = [t for t in all_tx if matches_search(t, parsed_search)]

    filtered_tx = []
    for t in searched_tx:
        if view in ("expense", "income", "transfer") and t["type"] != view:
            continue
        if selected_cat != "all":
            default_exp_names = {c[0] for c in DEFAULT_EXPENSE_CATS}
            default_inc_names = {c[0] for c in DEFAULT_INCOME_CATS}
            if selected_cat == "other_expense":
                if not (t["type"] == "expense" and t["category"] not in default_exp_names):
                    continue
            elif selected_cat == "other_income":
                if not (t["type"] == "income" and t["category"] not in default_inc_names):
                    continue
            elif t["category"] != selected_cat:
                continue
        filtered_tx.append(t)

    scope_tx = searched_tx if search_date else all_tx
    total_income = sum(float(t["amount"]) for t in scope_tx if t["type"] == "income")
    total_expense = sum(float(t["amount"]) for t in scope_tx if t["type"] == "expense")
    if search_date:
        balance = total_income - total_expense

    setting_row = conn.execute(
        "SELECT value FROM settings WHERE key = 'monthly_limit'"
    ).fetchone()
    monthly_limit = float(setting_row["value"]) if setting_row else 50000.0
    month_expense = sum(
        float(t["amount"])
        for t in all_tx
        if t["type"] == "expense" and str(t["tx_date"]).startswith(current_month)
    )
    month_expenses_by_cat = {}
    for t in all_tx:
        if t["type"] == "expense" and str(t["tx_date"]).startswith(current_month):
            cat_name = t["category"]
            month_expenses_by_cat[cat_name] = month_expenses_by_cat.get(cat_name, 0.0) + float(t["amount"])
    category_budget_rows = []
    for row in conn.execute("SELECT category, monthly_limit FROM category_budgets ORDER BY category").fetchall():
        limit_amount = float(row["monthly_limit"])
        spent_amount = month_expenses_by_cat.get(row["category"], 0.0)
        category_budget_rows.append({
            "category": row["category"],
            "monthly_limit": limit_amount,
            "spent": spent_amount,
            "remaining": max(0.0, limit_amount - spent_amount),
            "overspent": max(0.0, spent_amount - limit_amount),
            "percent": min(100.0, spent_amount / limit_amount * 100.0) if limit_amount > 0 else 0.0,
            "over_limit": spent_amount > limit_amount,
        })
    budget_percent = min(100.0, (month_expense / monthly_limit * 100.0)) if monthly_limit > 0 else 0.0
    if month_expense > monthly_limit:
        alert_level = "danger"
        alert_text = f"Over budget! Rs. {month_expense:,.0f} / Rs. {monthly_limit:,.0f} this month"
    elif budget_percent >= 80:
        alert_level = "warning"
        alert_text = f"Near limit ({budget_percent:.0f}%): Rs. {month_expense:,.0f} / Rs. {monthly_limit:,.0f}"
    else:
        alert_level = "ok"
        alert_text = f"On track: Rs. {month_expense:,.0f} / Rs. {monthly_limit:,.0f} this month"

    exp_map = {}
    inc_map = {}
    for t in scope_tx:
        amt = float(t["amount"])
        cat = t["category"]
        if t["type"] == "expense":
            exp_map[cat] = exp_map.get(cat, 0.0) + amt
        elif t["type"] == "income":
            inc_map[cat] = inc_map.get(cat, 0.0) + amt

    expense_by_cat = [
        {"category": k, "total_amt": v}
        for k, v in sorted(exp_map.items(), key=lambda x: x[1], reverse=True)
    ]
    income_by_cat = [
        {"category": k, "total_amt": v}
        for k, v in sorted(inc_map.items(), key=lambda x: x[1], reverse=True)
    ]

    expense_cats = [
        (r["name"], r["icon"])
        for r in conn.execute("SELECT name, icon FROM categories WHERE cat_type = 'expense' ORDER BY id").fetchall()
    ]
    income_cats = [
        (r["name"], r["icon"])
        for r in conn.execute("SELECT name, icon FROM categories WHERE cat_type = 'income' ORDER BY id").fetchall()
    ]

    all_cat_names = set()
    for name, _ in DEFAULT_EXPENSE_CATS:
        all_cat_names.add(name)
    for name, _ in DEFAULT_INCOME_CATS:
        all_cat_names.add(name)
    for name, _ in expense_cats:
        all_cat_names.add(name)
    for name, _ in income_cats:
        all_cat_names.add(name)
    for t in all_tx:
        if t["type"] in ("expense", "income") and t["category"]:
            all_cat_names.add(t["category"])

    distinct_tx_cats = sorted(all_cat_names)

    saved_tags = set()
    saved_accounts = set()
    for t in all_tx:
        for lbl in (t["account"], t["to_account"]):
            if not lbl:
                continue
            m = re.search(r"\(([^)]+)\)", lbl)
            if m:
                saved_tags.add(m.group(1).strip())
                saved_accounts.add(lbl.strip())

    savings_goals = conn.execute("SELECT * FROM savings_goals ORDER BY id DESC").fetchall()
    goals_total_saved = sum(float(g["saved_amount"] or 0.0) for g in savings_goals)
    recurring_rules = conn.execute("SELECT * FROM recurring_rules ORDER BY day_of_month ASC, id DESC").fetchall()

    editing_tx = conn.execute("SELECT * FROM transactions WHERE id = ?", (edit_id,)).fetchone() if edit_id else None
    editing_goal = conn.execute("SELECT * FROM savings_goals WHERE id = ?", (edit_goal_id,)).fetchone() if edit_goal_id else None
    editing_rec = conn.execute("SELECT * FROM recurring_rules WHERE id = ?", (edit_rec_id,)).fetchone() if edit_rec_id else None

    dup_ids = find_duplicate_ids(all_tx)

    return render_template(
        "index.html",
        tab=tab,
        view=view,
        selected_cat=selected_cat,
        search_date=search_date,
        search_hint=search_hint,
        show_report=show_report,
        has_transactions=bool(all_tx),
        today_str=datetime.now().strftime("%Y-%m-%d"),
        accounts=DEFAULT_ACCOUNTS,
        expense_cats=expense_cats,
        income_cats=income_cats,
        distinct_tx_cats=distinct_tx_cats,
        saved_tags=sorted(saved_tags),
        saved_accounts=sorted(saved_accounts),
        transactions=filtered_tx,
        report_transactions=scope_tx,
        total_income=total_income,
        total_expense=total_expense,
        balance=balance,
        opening_balances=opening_balances,
        account_balances=account_balances,
        savings_used_this_month=savings_used_this_month,
        monthly_limit=monthly_limit,
        category_budget_rows=category_budget_rows,
        budget_percent=budget_percent,
        alert_level=alert_level,
        alert_text=alert_text,
        expense_by_cat=expense_by_cat,
        income_by_cat=income_by_cat,
        savings_goals=savings_goals,
        goals_total_saved=goals_total_saved,
        recurring_rules=recurring_rules,
        editing_tx=editing_tx,
        editing_goal=editing_goal,
        editing_rec=editing_rec,
        dup_ids=dup_ids,
    )


@app.route("/export.csv")
def export_csv():
    conn = get_db()
    rows = conn.execute(
        "SELECT type, category, account, to_account, amount, tx_date, remark FROM transactions ORDER BY tx_date DESC, id DESC"
    ).fetchall()
    output = io.StringIO(newline="")
    writer = csv.writer(output)
    writer.writerow(("Type", "Category", "From account", "To account", "Amount", "Date", "Note"))
    for row in rows:
        writer.writerow((
            csv_safe_text(row["type"]),
            csv_safe_text(row["category"]),
            csv_safe_text(row["account"]),
            csv_safe_text(row["to_account"]),
            row["amount"],
            csv_safe_text(row["tx_date"]),
            csv_safe_text(row["remark"]),
        ))
    return Response(
        "\ufeff" + output.getvalue(),
        mimetype="text/csv",
        headers={"Content-Disposition": "attachment; filename=budget-transactions.csv"},
    )


@app.route("/set-opening-balances", methods=["POST"])
def set_opening_balances():
    conn = get_db()
    field_map = {
        "Cash": "opening_cash",
        "Bank": "opening_bank",
        "Card/Wallet": "opening_card",
        "Savings": "opening_savings",
    }
    for acc, field_name in field_map.items():
        raw_val = (request.form.get(field_name) or "0").strip()
        try:
            val = float(raw_val)
        except ValueError:
            val = 0.0

        conn.execute(
            """
            INSERT INTO account_balances (account, opening_balance)
            VALUES (?, ?)
            ON CONFLICT(account) DO UPDATE SET opening_balance = excluded.opening_balance
            """,
            (acc, val),
        )

    conn.commit()
    tab = request.form.get("tab", "more")
    return redirect(f"/?tab={tab}#opening-balances")


@app.route("/add", methods=["POST"])
def add_tx():
    conn = get_db()
    tx_type = (request.form.get("type") or "expense").strip()
    from_acc = (request.form.get("account") or "Cash").strip()
    from_tag = (request.form.get("account_tag") or "").strip()
    from_label = format_account_label(from_acc, from_tag)

    to_acc = (request.form.get("to_account") or "").strip()
    to_tag = (request.form.get("to_account_tag") or "").strip()
    savings_source = (request.form.get("savings_source") or "").strip()
    goal_id_raw = (request.form.get("goal_id") or "").strip()
    goal_id = int(goal_id_raw) if goal_id_raw.isdigit() else None

    if tx_type == "transfer":
        if to_acc == "Savings":
            src = savings_source if savings_source in ("Cash", "Bank") else (
                base_account_name(from_label) if base_account_name(from_label) in ("Cash", "Bank") else "Bank"
            )
            to_label = f"Savings ({src})"
        else:
            to_label = format_account_label(to_acc, to_tag)
        category = "Transfer"
    else:
        to_label = ""
        category = (request.form.get("category") or "General").strip()

    try:
        amount = float(request.form.get("amount") or 0)
    except ValueError:
        amount = 0.0
    if amount <= 0:
        return redirect(url_for("index"))

    tx_date = (request.form.get("tx_date") or datetime.now().strftime("%Y-%m-%d")).strip()
    remark = (request.form.get("remark") or "").strip()

    conn.execute(
        """
        INSERT INTO transactions (type, category, account, to_account, amount, tx_date, remark, goal_id)
        VALUES (?, ?, ?, ?, ?, ?, ?, ?)
        """,
        (tx_type, category, from_label, to_label, amount, tx_date, remark, goal_id),
    )

    if tx_type == "transfer" and goal_id is not None:
        conn.execute(
            "UPDATE savings_goals SET saved_amount = saved_amount + ? WHERE id = ?",
            (amount, goal_id),
        )

    conn.commit()
    return redirect(url_for("index"))


@app.route("/update/<int:tx_id>", methods=["POST"])
def update_tx(tx_id: int):
    conn = get_db()
    tx_type = (request.form.get("type") or "expense").strip()
    from_acc = (request.form.get("account") or "Cash").strip()
    from_tag = (request.form.get("account_tag") or "").strip()
    from_label = format_account_label(from_acc, from_tag)

    to_acc = (request.form.get("to_account") or "").strip()
    to_tag = (request.form.get("to_account_tag") or "").strip()
    to_label = format_account_label(to_acc, to_tag) if tx_type == "transfer" else ""

    category = (request.form.get("category") or "General").strip()
    amount = float(request.form.get("amount") or 0)
    tx_date = (request.form.get("tx_date") or datetime.now().strftime("%Y-%m-%d")).strip()
    remark = (request.form.get("remark") or "").strip()

    conn.execute(
        """
        UPDATE transactions
        SET type = ?, category = ?, account = ?, to_account = ?, amount = ?, tx_date = ?, remark = ?
        WHERE id = ?
        """,
        (tx_type, category, from_label, to_label, amount, tx_date, remark, tx_id),
    )
    conn.commit()
    return redirect(url_for("index"))


@app.route("/delete/<int:tx_id>", methods=["POST"])
def delete_tx(tx_id: int):
    conn = get_db()
    conn.execute("DELETE FROM transactions WHERE id = ?", (tx_id,))
    conn.commit()
    return redirect(url_for("index"))


@app.route("/set-budget", methods=["POST"])
def set_budget():
    conn = get_db()
    limit_val = float(request.form.get("monthly_limit") or 50000)
    conn.execute(
        "INSERT INTO settings (key, value) VALUES ('monthly_limit', ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value",
        (str(limit_val),),
    )
    conn.commit()
    return redirect("/?tab=more#budget")


@app.route("/set-category-budget", methods=["POST"])
def set_category_budget():
    category = (request.form.get("category") or "").strip()
    raw_limit = (request.form.get("monthly_limit") or "").strip()
    try:
        limit_amount = float(raw_limit)
    except ValueError:
        abort(400, description="Enter a valid monthly category limit.")
    if not category or not math.isfinite(limit_amount) or limit_amount <= 0:
        abort(400, description="Choose an expense category and enter a limit greater than zero.")

    conn = get_db()
    category_row = conn.execute(
        "SELECT 1 FROM categories WHERE cat_type = 'expense' AND name = ?",
        (category,),
    ).fetchone()
    if category_row is None:
        abort(400, description="Choose a valid expense category.")

    conn.execute(
        """
        INSERT INTO category_budgets (category, monthly_limit)
        VALUES (?, ?)
        ON CONFLICT(category) DO UPDATE SET monthly_limit = excluded.monthly_limit
        """,
        (category, limit_amount),
    )
    conn.commit()
    return redirect("/?tab=more#category-budgets")


@app.route("/delete-category-budget", methods=["POST"])
def delete_category_budget():
    category = (request.form.get("category") or "").strip()
    if not category:
        abort(400, description="Choose a category budget to remove.")
    conn = get_db()
    result = conn.execute("DELETE FROM category_budgets WHERE category = ?", (category,))
    if result.rowcount == 0:
        abort(404, description="Category budget not found.")
    conn.commit()
    return redirect("/?tab=more#category-budgets")


@app.route("/add-category", methods=["POST"])
def add_category():
    conn = get_db()
    cat_type = (request.form.get("cat_type") or "expense").strip()
    name = (request.form.get("cat_name") or "").strip()
    icon = (request.form.get("cat_icon") or "⭐").strip()
    if name:
        conn.execute(
            "INSERT INTO categories (cat_type, name, icon) VALUES (?, ?, ?) ON CONFLICT(cat_type, name) DO NOTHING",
            (cat_type, name, icon),
        )
        conn.commit()
    return redirect("/?tab=more#categories")


@app.route("/add-recurring", methods=["POST"])
def add_recurring():
    conn = get_db()
    conn.execute(
        """
        INSERT INTO recurring_rules (type, category, account, amount, day_of_month, remark)
        VALUES (?, ?, ?, ?, ?, ?)
        """,
        (
            request.form.get("rec_type", "expense"),
            (request.form.get("rec_category") or "Bills").strip(),
            request.form.get("rec_account", "Bank"),
            float(request.form.get("rec_amount") or 0),
            int(request.form.get("day_of_month") or 1),
            (request.form.get("rec_remark") or "").strip(),
        ),
    )
    conn.commit()
    return redirect("/?tab=more#recurring")


@app.route("/update-recurring/<int:rec_id>", methods=["POST"])
def update_recurring(rec_id: int):
    conn = get_db()
    conn.execute(
        """
        UPDATE recurring_rules
        SET type = ?, category = ?, account = ?, amount = ?, day_of_month = ?, remark = ?
        WHERE id = ?
        """,
        (
            request.form.get("rec_type", "expense"),
            (request.form.get("rec_category") or "Bills").strip(),
            request.form.get("rec_account", "Bank"),
            float(request.form.get("rec_amount") or 0),
            int(request.form.get("day_of_month") or 1),
            (request.form.get("rec_remark") or "").strip(),
            rec_id,
        ),
    )
    conn.commit()
    return redirect("/?tab=more#recurring")


@app.route("/delete-recurring/<int:rec_id>", methods=["POST"])
def delete_recurring(rec_id: int):
    conn = get_db()
    conn.execute("DELETE FROM recurring_rules WHERE id = ?", (rec_id,))
    conn.commit()
    return redirect("/?tab=more#recurring")


@app.route("/add-goal", methods=["POST"])
def add_goal():
    conn = get_db()
    title = (request.form.get("goal_title") or "").strip()
    target = float(request.form.get("target_amount") or 0)
    saved = float(request.form.get("saved_amount") or 0)
    if title and target > 0:
        conn.execute(
            "INSERT INTO savings_goals (title, target_amount, saved_amount) VALUES (?, ?, ?)",
            (title, target, saved),
        )
        conn.commit()
    return redirect("/?tab=more#goals")


@app.route("/update-goal/<int:goal_id>", methods=["POST"])
def update_goal(goal_id: int):
    conn = get_db()
    conn.execute(
        "UPDATE savings_goals SET title = ?, target_amount = ?, saved_amount = ? WHERE id = ?",
        (
            (request.form.get("goal_title") or "").strip(),
            float(request.form.get("target_amount") or 0),
            float(request.form.get("saved_amount") or 0),
            goal_id,
        ),
    )
    conn.commit()
    return redirect("/?tab=more#goals")


@app.route("/delete-goal/<int:goal_id>", methods=["POST"])
def delete_goal(goal_id: int):
    conn = get_db()
    conn.execute("DELETE FROM savings_goals WHERE id = ?", (goal_id,))
    conn.commit()
    return redirect("/?tab=more#goals")


@app.route("/topup-goal/<int:goal_id>", methods=["POST"])
def topup_goal(goal_id: int):
    conn = get_db()
    add_saved = float(request.form.get("add_saved") or 0)
    from_acc = (request.form.get("from_account") or "Bank").strip()
    sync_account = request.form.get("sync_account") == "1"

    if add_saved > 0:
        conn.execute(
            "UPDATE savings_goals SET saved_amount = saved_amount + ? WHERE id = ?",
            (add_saved, goal_id),
        )
        if sync_account:
            goal_row = conn.execute("SELECT title FROM savings_goals WHERE id = ?", (goal_id,)).fetchone()
            title = goal_row["title"] if goal_row else "Goal"
            conn.execute(
                """
                INSERT INTO transactions (type, category, account, to_account, amount, tx_date, remark, goal_id)
                VALUES ('transfer', 'Transfer', ?, ?, ?, ?, ?, ?)
                """,
                (
                    from_acc,
                    f"Savings ({from_acc})",
                    add_saved,
                    datetime.now().strftime("%Y-%m-%d"),
                    f"Top-up: {title}",
                    goal_id,
                ),
            )
        conn.commit()
    return redirect("/?tab=more#goals")


@app.route("/clear-data", methods=["POST"])
def clear_data():
    conn = get_db()
    conn.execute("DELETE FROM transactions")
    conn.execute("DELETE FROM savings_goals")
    conn.execute("DELETE FROM recurring_rules")
    conn.commit()
    return redirect(url_for("index"))


if __name__ == "__main__":
    if not os.environ.get("DATABASE_URL"):
        init_db()
    app.run(
        host="0.0.0.0",
        port=int(os.environ.get("PORT", "5000")),
        debug=os.environ.get("APP_ENV") != "production",
    )