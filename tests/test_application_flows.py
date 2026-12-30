from contextlib import closing
import csv
import io
import os
import sqlite3
import tempfile
import unittest
from datetime import datetime, timedelta
from unittest.mock import patch

import app


class ApplicationFlowTests(unittest.TestCase):
    def setUp(self):
        self.temp_dir = tempfile.TemporaryDirectory()
        self.db_path = os.path.join(self.temp_dir.name, "test.db")
        self.db_path_patch = patch.dict(os.environ, {"DB_PATH": self.db_path})
        self.db_path_patch.start()
        app.init_db(self.db_path)
        app.app.config["TESTING"] = True
        self.client = app.app.test_client()

    def tearDown(self):
        self.db_path_patch.stop()
        self.temp_dir.cleanup()

    def database(self):
        return sqlite3.connect(self.db_path)

    def test_empty_state_and_transaction_lifecycle(self):
        home = self.client.get("/")
        self.assertEqual(home.status_code, 200)
        html = home.get_data(as_text=True)
        self.assertIn("Start tracking your money", html)
        self.assertNotIn("Load Sample Data", html)
        self.assertNotIn("Load Demo Data", html)

        self.client.post("/add", data={
            "type": "income",
            "category": "Salary",
            "account": "Bank",
            "amount": "1000",
            "tx_date": "2026-12-01",
        })
        home = self.client.get("/")
        self.assertIn("Salary", home.get_data(as_text=True))
        self.assertNotIn("Start tracking your money", home.get_data(as_text=True))

        self.assertEqual(self.client.get("/delete/1").status_code, 405)
        self.assertEqual(self.client.post("/delete/1").status_code, 302)
        self.assertIn("transactions will appear here", self.client.get("/").get_data(as_text=True))

    def test_settings_and_custom_categories_persist(self):
        self.client.post("/set-opening-balances", data={
            "tab": "more",
            "opening_cash": "125",
            "opening_bank": "250",
            "opening_card": "-50",
            "opening_savings": "75",
        })
        self.client.post("/set-budget", data={"monthly_limit": "12000"})
        self.client.post("/add-category", data={
            "cat_type": "expense",
            "cat_name": "Pet care",
            "cat_icon": "🐾",
        })

        response = self.client.get("/?tab=more")
        html = response.get_data(as_text=True)
        self.assertEqual(response.status_code, 200)
        self.assertIn('value="12000"', html)
        self.assertIn('value="125"', html)
        with closing(self.database()) as conn:
            category = conn.execute(
                "SELECT name FROM categories WHERE cat_type = 'expense' AND name = 'Pet care'"
            ).fetchone()
        self.assertIsNotNone(category)

    def test_category_budget_upsert_monthly_spend_and_delete(self):
        today = datetime.now()
        self.client.post("/add", data={
            "type": "expense",
            "category": "Food",
            "account": "Cash",
            "amount": "125",
            "tx_date": today.strftime("%Y-%m-%d"),
        })
        self.client.post("/add", data={
            "type": "expense",
            "category": "Food",
            "account": "Cash",
            "amount": "500",
            "tx_date": (today.replace(day=1) - timedelta(days=1)).strftime("%Y-%m-%d"),
        })
        self.client.post("/set-category-budget", data={
            "category": "Food",
            "monthly_limit": "500",
        })
        home = self.client.get("/").get_data(as_text=True)
        self.assertIn("Category spending limits (1)", home)
        self.assertIn("Rs. 375 remaining", home)

        self.client.post("/set-category-budget", data={
            "category": "Food",
            "monthly_limit": "100",
        })
        with closing(self.database()) as conn:
            budget_count = conn.execute("SELECT COUNT(*) FROM category_budgets").fetchone()[0]
            limit_amount = conn.execute(
                "SELECT monthly_limit FROM category_budgets WHERE category = 'Food'"
            ).fetchone()[0]
        self.assertEqual(budget_count, 1)
        self.assertEqual(limit_amount, 100)
        more = self.client.get("/?tab=more")
        self.assertEqual(more.status_code, 200)
        self.assertIn("Over by Rs. 25", more.get_data(as_text=True))

        self.assertEqual(self.client.get("/delete-category-budget").status_code, 405)
        self.assertEqual(self.client.post(
            "/delete-category-budget", data={"category": "Food"}
        ).status_code, 302)
        self.assertEqual(self.client.post(
            "/set-category-budget", data={"category": "Not a category", "monthly_limit": "100"}
        ).status_code, 400)
        with closing(self.database()) as conn:
            self.assertEqual(conn.execute("SELECT COUNT(*) FROM category_budgets").fetchone()[0], 0)

    def test_csv_export_downloads_sanitized_user_entries(self):
        self.client.post("/add", data={
            "type": "expense",
            "category": "=HYPERLINK(\"bad\")",
            "account": "Cash",
            "amount": "25",
            "tx_date": datetime.now().strftime("%Y-%m-%d"),
            "remark": "=1+1",
        })
        response = self.client.get("/export.csv")
        self.assertEqual(response.status_code, 200)
        self.assertIn("attachment; filename=budget-transactions.csv", response.headers["Content-Disposition"])
        self.assertIn("no-store", response.headers["Cache-Control"])

        rows = list(csv.reader(io.StringIO(response.get_data(as_text=True).lstrip("\ufeff"))))
        self.assertEqual(rows[0], ["Type", "Category", "From account", "To account", "Amount", "Date", "Note"])
        self.assertTrue(rows[1][1].startswith("'="))
        self.assertTrue(rows[1][6].startswith("'="))

    def test_recurring_rules_goals_and_clear_preserve_settings(self):
        self.client.post("/set-opening-balances", data={
            "opening_cash": "500",
            "opening_bank": "0",
            "opening_card": "0",
            "opening_savings": "0",
        })
        self.client.post("/set-budget", data={"monthly_limit": "9000"})
        self.client.post("/add-recurring", data={
            "rec_type": "expense",
            "rec_category": "Rent",
            "rec_amount": "300",
            "day_of_month": "1",
            "rec_account": "Cash",
        })
        self.client.post("/add-goal", data={
            "goal_title": "Holiday",
            "target_amount": "1000",
            "saved_amount": "100",
        })

        more = self.client.get("/?tab=more")
        html = more.get_data(as_text=True)
        self.assertEqual(more.status_code, 200)
        self.assertIn("Automatic monthly entries", html)
        self.assertIn("Holiday", html)
        self.assertEqual(self.client.get("/delete-recurring/1").status_code, 405)
        self.assertEqual(self.client.get("/delete-goal/1").status_code, 405)
        self.client.get("/")
        self.client.get("/")

        with closing(self.database()) as conn:
            recurring_count = conn.execute(
                "SELECT COUNT(*) FROM transactions WHERE category = 'Rent'"
            ).fetchone()[0]
        self.assertEqual(recurring_count, 1)

        self.client.post("/topup-goal/1", data={
            "add_saved": "50",
            "from_account": "Bank",
            "sync_account": "1",
        })
        with closing(self.database()) as conn:
            saved = conn.execute("SELECT saved_amount FROM savings_goals WHERE id = 1").fetchone()[0]
            transaction_count = conn.execute("SELECT COUNT(*) FROM transactions").fetchone()[0]
        self.assertEqual(saved, 150)
        self.assertEqual(transaction_count, 2)

        self.client.post("/clear-data")
        with closing(self.database()) as conn:
            self.assertEqual(conn.execute("SELECT COUNT(*) FROM transactions").fetchone()[0], 0)
            self.assertEqual(conn.execute("SELECT COUNT(*) FROM savings_goals").fetchone()[0], 0)
            self.assertEqual(conn.execute("SELECT COUNT(*) FROM recurring_rules").fetchone()[0], 0)
            self.assertEqual(conn.execute("SELECT opening_balance FROM account_balances WHERE account = 'Cash'").fetchone()[0], 500)
            self.assertEqual(conn.execute("SELECT value FROM settings WHERE key = 'monthly_limit'").fetchone()[0], "9000.0")


if __name__ == "__main__":
    unittest.main()
