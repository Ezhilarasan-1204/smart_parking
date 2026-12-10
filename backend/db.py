import os
from contextlib import contextmanager
import mysql.connector

# Change the password here, OR set the DB_PASSWORD environment variable
# (better, because then the password is not written inside 

DB_CONFIG = {
    "host": os.environ["DB_HOST"],
    "port": int(os.environ.get("DB_PORT", "4000")),
    "user": os.environ["DB_USER"],
    "password": os.environ["DB_PASSWORD"],
    "database": os.environ.get("DB_NAME", "parking_db"),
    "ssl_disabled": False,
    "ssl_verify_cert": True,
    "ssl_verify_identity": True,
    "ssl_ca": "/etc/ssl/certs/ca-certificates.crt",
}

def get_connection():
    return mysql.connector.connect(**DB_CONFIG)



def run_query(sql, params=(), fetch=False):
    """Run ONE query. Returns rows if fetch=True, else the last inserted id."""
    conn = get_connection()
    cur = conn.cursor(dictionary=True)
    try:
        cur.execute(sql, params)
        if fetch:
            return cur.fetchall()
        conn.commit()
        return cur.lastrowid
    finally:
        cur.close()
        conn.close()


@contextmanager
def transaction():
    """
    Run several queries as ONE unit. If anything fails, everything is undone.

        with transaction() as cur:
            cur.execute(...)
            cur.execute(...)
    """
    conn = get_connection()
    cur = conn.cursor(dictionary=True)
    try:
        conn.start_transaction()
        yield cur
        conn.commit()
    except Exception:
        conn.rollback()
        raise
    finally:
        cur.close()
        conn.close()
