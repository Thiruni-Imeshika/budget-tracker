import os
import re
import unittest
from unittest.mock import patch

import app


class EmptyCursor:
    def fetchall(self):
        return []

    def fetchone(self):
        return None


class RecordingPostgresConnection:
    def __init__(self):
        self.statements = []

    def execute(self, query, parameters=()):
        self.statements.append(query)
        return EmptyCursor()

    def commit(self):
        pass

    def close(self):
        pass


class AnonymousStorageTests(unittest.TestCase):
    def setUp(self):
        self.env_patch = patch.dict(os.environ, {"DATABASE_URL": "postgresql://test"})
        self.env_patch.start()
        self.connections = []

        def connect(*args, **kwargs):
            connection = RecordingPostgresConnection()
            self.connections.append(connection)
            return connection

        self.connect_patch = patch("app.postgres_connect", side_effect=connect)
        self.connect_patch.start()
        app.app.config["TESTING"] = True

    def tearDown(self):
        self.connect_patch.stop()
        self.env_patch.stop()

    def schemas_for(self, connection_start):
        schemas = set()
        for connection in self.connections[connection_start:]:
            for statement in connection.statements:
                match = re.match(r'CREATE SCHEMA IF NOT EXISTS "(user_[a-f0-9]{32})"', statement)
                if match:
                    schemas.add(match.group(1))
        return schemas

    def test_browser_profiles_use_separate_persistent_schemas(self):
        first_user = app.app.test_client()
        first_user.get("/")
        first_user_schema = self.schemas_for(0)
        self.assertEqual(len(first_user_schema), 1)
        first_schema_connections = self.connections[:1]
        self.assertTrue(any(
            "CREATE TABLE IF NOT EXISTS category_budgets" in statement
            for connection in first_schema_connections
            for statement in connection.statements
        ))

        first_connection_count = len(self.connections)
        first_user.get("/?tab=more")
        self.assertEqual(self.schemas_for(first_connection_count), first_user_schema)

        second_user = app.app.test_client()
        second_user.get("/")
        second_user_schema = self.schemas_for(first_connection_count + 1)
        self.assertEqual(len(second_user_schema), 1)
        self.assertNotEqual(first_user_schema, second_user_schema)

    def test_delete_actions_require_post(self):
        client = app.app.test_client()
        self.assertEqual(client.get("/delete/1").status_code, 405)
        self.assertEqual(client.get("/delete-recurring/1").status_code, 405)
        self.assertEqual(client.get("/delete-goal/1").status_code, 405)


if __name__ == "__main__":
    unittest.main()
