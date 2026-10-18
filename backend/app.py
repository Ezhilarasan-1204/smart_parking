import json
import re
from datetime import datetime
from decimal import Decimal, InvalidOperation
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from urllib.parse import urlparse, parse_qs

import mysql.connector

from billing import calculate_fee, format_duration, money
from db import run_query, transaction

VEHICLE_TYPES = ("Bike", "Car", "Cycle")
PAYMENT_METHODS = ("Cash", "UPI", "Card", "Other")


class ApiError(Exception):
    """An error we want to show to the user, with a proper HTTP status code."""
    def __init__(self, status, message):
        super().__init__(message)
        self.status = status
        self.message = message


# ======================================================================
# Validation helpers
# ======================================================================
def normalize_vehicle_no(value):
    """'tn 01-ab 1234' -> 'TN01AB1234'"""
    if not isinstance(value, str):
        raise ApiError(400, "Vehicle number is required")
    cleaned = re.sub(r"[\s\-]", "", value).upper()
    if not re.fullmatch(r"[A-Z0-9]{4,12}", cleaned):
        raise ApiError(400, "Vehicle number must be 4-12 letters/digits (example: TN01AB1234)")
    return cleaned


def clean_owner_name(value):
    if not isinstance(value, str):
        raise ApiError(400, "Owner name is required")
    name = re.sub(r"\s+", " ", value).strip()
    if len(name) < 2 or len(name) > 100:
        raise ApiError(400, "Owner name must be 2-100 characters")
    if re.search(r"[<>\x00-\x1f]", name):
        raise ApiError(400, "Owner name contains invalid characters")
    return name


def clean_vehicle_type(value):
    if value not in VEHICLE_TYPES:
        raise ApiError(400, "Vehicle type must be Bike, Car or Cycle")
    return value


def clean_rate(value, label):
    try:
        rate = Decimal(str(value))
    except (InvalidOperation, ValueError):
        raise ApiError(400, f"{label} must be a number")
    if not rate.is_finite() or rate < 0 or rate > 100000:
        raise ApiError(400, f"{label} must be between 0 and 100000")
    return money(rate)


def positive_int(value, label):
    try:
        number = int(value)
    except (TypeError, ValueError):
        raise ApiError(400, f"{label} is required")
    if number <= 0:
        raise ApiError(400, f"{label} is invalid")
    return number


# ======================================================================
# Vehicles
# ======================================================================
def get_vehicles(data, query):
    return 200, run_query("SELECT * FROM vehicles ORDER BY vehicle_id DESC", fetch=True)


def add_vehicle(data, query):
    vehicle_no = normalize_vehicle_no(data.get("vehicle_no"))
    owner = clean_owner_name(data.get("owner_name"))
    vtype = clean_vehicle_type(data.get("vehicle_type"))
    try:
        new_id = run_query(
            "INSERT INTO vehicles (vehicle_no, owner_name, vehicle_type) VALUES (%s,%s,%s)",
            (vehicle_no, owner, vtype))
    except mysql.connector.IntegrityError as e:
        if e.errno == 1062:
            raise ApiError(409, f"Vehicle {vehicle_no} is already registered")
        raise
    return 201, {"message": f"Vehicle {vehicle_no} registered", "vehicle_id": new_id}


# ======================================================================
# Slots, rates and dashboard statistics
# ======================================================================
def get_slots(data, query):
    rows = run_query(
        """SELECT p.slot_id, p.slot_name, p.slot_type, p.zone, p.row_no, p.col_no,
                  p.is_occupied, v.vehicle_no
           FROM parking_slots p
           LEFT JOIN parking_records r ON r.slot_id = p.slot_id AND r.exit_time IS NULL
           LEFT JOIN vehicles v ON v.vehicle_id = r.vehicle_id
           ORDER BY p.zone, p.row_no, p.col_no""", fetch=True)
    for r in rows:
        r["is_occupied"] = bool(r["is_occupied"])
    return 200, rows


def get_rates(data, query):
    return 200, run_query("SELECT * FROM parking_rates ORDER BY vehicle_type", fetch=True)


def update_rates(data, query):
    vtype = clean_vehicle_type(data.get("vehicle_type"))
    first = clean_rate(data.get("first_hour_rate"), "First-hour rate")
    extra = clean_rate(data.get("additional_hour_rate"), "Additional-hour rate")
    daily = clean_rate(data.get("daily_rate"), "Daily rate")
    if daily < first:
        raise ApiError(400, "Daily rate cannot be lower than the first-hour rate")
    run_query(
        """UPDATE parking_rates SET first_hour_rate=%s, additional_hour_rate=%s, daily_rate=%s
           WHERE vehicle_type=%s""", (first, extra, daily, vtype))
    return 200, {"message": f"{vtype} rates updated (new rates apply to vehicles that exit from now on)"}


def get_stats(data, query):
    rows = run_query(
        """SELECT slot_type, COUNT(*) AS total, SUM(is_occupied) AS occupied
           FROM parking_slots GROUP BY slot_type""", fetch=True)
    by_type = {t: {"total": 0, "occupied": 0, "available": 0} for t in VEHICLE_TYPES}
    for r in rows:
        total, occupied = int(r["total"]), int(r["occupied"] or 0)
        by_type[r["slot_type"]] = {"total": total, "occupied": occupied, "available": total - occupied}

    total = sum(v["total"] for v in by_type.values())
    occupied = sum(v["occupied"] for v in by_type.values())
    # Completed sessions = vehicles that have exited. Revenue only counts completed
    # sessions that have a calculated fee (old records created before billing have none).
    money_row = run_query(
        """SELECT
             COUNT(CASE WHEN exit_time IS NOT NULL THEN 1 END) AS completed_sessions,
             COUNT(CASE WHEN exit_time IS NOT NULL AND fee IS NOT NULL THEN 1 END) AS billed_sessions,
             COALESCE(SUM(CASE WHEN exit_time IS NOT NULL AND fee IS NOT NULL THEN fee END), 0) AS total_revenue,
             COALESCE(SUM(CASE WHEN exit_time IS NOT NULL AND fee IS NOT NULL
                                AND payment_status = 'Paid' THEN fee END), 0) AS paid_revenue,
             COALESCE(SUM(CASE WHEN DATE(exit_time) = CURDATE() THEN fee END), 0) AS billed_today,
             COALESCE(SUM(CASE WHEN payment_status = 'Paid' AND DATE(paid_at) = CURDATE() THEN fee END), 0) AS paid_today
           FROM parking_records""", fetch=True)[0]
    vehicles = run_query("SELECT COUNT(*) AS n FROM vehicles", fetch=True)[0]["n"]
    return 200, {
        "total": total,
        "occupied": occupied,
        "available": total - occupied,
        "occupancy_percent": round(occupied * 100 / total, 1) if total else 0,
        "by_type": by_type,
        "total_vehicles": int(vehicles),
        "completed_sessions": int(money_row["completed_sessions"]),
        "billed_sessions": int(money_row["billed_sessions"]),
        "total_revenue": float(money_row["total_revenue"]),
        "paid_revenue": float(money_row["paid_revenue"]),
        "billed_today": float(money_row["billed_today"]),
        "paid_today": float(money_row["paid_today"]),
    }


# ======================================================================
# Parking entry
# ======================================================================
def park(data, query):
    vehicle_no = normalize_vehicle_no(data.get("vehicle_no"))

    with transaction() as cur:
        # Lock this vehicle's row so two clicks at the same time cannot park it twice
        cur.execute("SELECT * FROM vehicles WHERE vehicle_no=%s FOR UPDATE", (vehicle_no,))
        vehicle = cur.fetchone()
        if not vehicle:
            raise ApiError(404, "Vehicle not registered. Please register it first.")

        cur.execute("SELECT 1 FROM parking_records WHERE vehicle_id=%s AND exit_time IS NULL",
                    (vehicle["vehicle_id"],))
        if cur.fetchone():
            raise ApiError(409, "This vehicle is already parked")

        # Lock the first free slot of the right type
        cur.execute(
            """SELECT * FROM parking_slots
               WHERE slot_type=%s AND is_occupied=FALSE
               ORDER BY zone, row_no, col_no, slot_id LIMIT 1 FOR UPDATE""",
            (vehicle["vehicle_type"],))
        slot = cur.fetchone()
        if not slot:
            raise ApiError(409, f"No free {vehicle['vehicle_type']} slot is available right now")

        cur.execute("INSERT INTO parking_records (vehicle_id, slot_id) VALUES (%s,%s)",
                    (vehicle["vehicle_id"], slot["slot_id"]))
        record_id = cur.lastrowid
        record_no = f"PR-{record_id:06d}"
        cur.execute("UPDATE parking_records SET record_no=%s WHERE record_id=%s", (record_no, record_id))

        cur.execute("UPDATE parking_slots SET is_occupied=TRUE WHERE slot_id=%s AND is_occupied=FALSE",
                    (slot["slot_id"],))
        if cur.rowcount != 1:
            raise ApiError(409, "Slot was just taken. Please try again.")

        cur.execute("SELECT entry_time FROM parking_records WHERE record_id=%s", (record_id,))
        entry_time = cur.fetchone()["entry_time"]

    return 201, {
        "message": f"Parked in slot {slot['slot_name']} (Zone {slot['zone']}, Row {slot['row_no']})",
        "record_id": record_id,
        "record_no": record_no,
        "entry_time": entry_time,
        "slot": {k: slot[k] for k in ("slot_id", "slot_name", "slot_type", "zone", "row_no", "col_no")},
    }


# ======================================================================
# Receipts
# ======================================================================
def build_receipt(cur, record_id):
    cur.execute(
        """SELECT r.*, v.vehicle_no, v.owner_name, v.vehicle_type, p.slot_name, p.zone
           FROM parking_records r
           JOIN vehicles v ON v.vehicle_id = r.vehicle_id
           JOIN parking_slots p ON p.slot_id = r.slot_id
           WHERE r.record_id=%s""", (record_id,))
    r = cur.fetchone()
    if not r:
        raise ApiError(404, "Parking record not found")
    if r["exit_time"] is None:
        raise ApiError(400, "This vehicle has not exited yet, so there is no receipt")

    receipt = {
        "record_id": r["record_id"], "record_no": r["record_no"],
        "vehicle_no": r["vehicle_no"], "owner_name": r["owner_name"],
        "vehicle_type": r["vehicle_type"], "slot_name": r["slot_name"], "zone": r["zone"],
        "entry_time": r["entry_time"], "exit_time": r["exit_time"],
        "duration_minutes": r["duration_minutes"],
        "duration_text": format_duration(r["duration_minutes"]),
        "fee": float(r["fee"]) if r["fee"] is not None else None,
        "billed": r["fee"] is not None,
        "payment_status": r["payment_status"], "payment_method": r["payment_method"],
        "payment_reference": r["payment_reference"], "paid_at": r["paid_at"],
        "generated_at": datetime.now(),
        "breakdown": [], "rates": None, "billable_hours": None,
    }
    if r["fee"] is not None:
        # Rebuild the breakdown from the rates that were used on the day of exit
        result = calculate_fee(r["duration_minutes"], r["applied_first_hour"],
                               r["applied_additional_hour"], r["applied_daily"])
        receipt["breakdown"] = [{"label": l["label"], "amount": float(l["amount"])} for l in result["lines"]]
        receipt["billable_hours"] = result["billable_hours"]
        receipt["rates"] = {"first_hour_rate": float(r["applied_first_hour"]),
                            "additional_hour_rate": float(r["applied_additional_hour"]),
                            "daily_rate": float(r["applied_daily"])}
    return receipt


def get_receipt(data, query):
    record_id = positive_int((query.get("record_id") or [None])[0], "record_id")
    with transaction() as cur:
        return 200, build_receipt(cur, record_id)


# ======================================================================
# Parking exit + fee calculation
# ======================================================================
def exit_vehicle(data, query):
    vehicle_no = normalize_vehicle_no(data.get("vehicle_no"))

    with transaction() as cur:
        cur.execute(
            """SELECT r.record_id, r.slot_id, r.entry_time, v.vehicle_type
               FROM parking_records r
               JOIN vehicles v ON v.vehicle_id = r.vehicle_id
               WHERE v.vehicle_no=%s AND r.exit_time IS NULL FOR UPDATE""", (vehicle_no,))
        rec = cur.fetchone()
        if not rec:
            raise ApiError(404, "No active parking found for this vehicle")

        cur.execute("SELECT * FROM parking_rates WHERE vehicle_type=%s", (rec["vehicle_type"],))
        rates = cur.fetchone()
        if not rates:
            raise ApiError(500, "Parking rates are not configured for this vehicle type")

        # One clock (the database) is used for both entry and exit times
        cur.execute("SELECT NOW() AS now_time")
        exit_time = cur.fetchone()["now_time"].replace(microsecond=0)
        minutes = int((exit_time - rec["entry_time"]).total_seconds() // 60)

        result = calculate_fee(minutes, rates["first_hour_rate"],
                               rates["additional_hour_rate"], rates["daily_rate"])

        cur.execute(
            """UPDATE parking_records
               SET exit_time=%s, duration_minutes=%s, fee=%s,
                   applied_first_hour=%s, applied_additional_hour=%s, applied_daily=%s,
                   payment_status='Pending'
               WHERE record_id=%s AND exit_time IS NULL""",
            (exit_time, minutes, result["total"], rates["first_hour_rate"],
             rates["additional_hour_rate"], rates["daily_rate"], rec["record_id"]))
        if cur.rowcount != 1:
            raise ApiError(409, "This parking record was already closed")

        cur.execute("UPDATE parking_slots SET is_occupied=FALSE WHERE slot_id=%s", (rec["slot_id"],))
        receipt = build_receipt(cur, rec["record_id"])

    return 200, {
        "message": f"Vehicle exited. Parking fee: Rs. {result['total']} (payment pending)",
        "receipt": receipt,
    }


# ======================================================================
# Payment status (manual: there is no payment gateway in this project)
# ======================================================================
def update_payment(data, query):
    record_id = positive_int(data.get("record_id"), "record_id")
    status = data.get("status")
    if status not in ("Pending", "Paid"):
        raise ApiError(400, "Status must be Pending or Paid")

    method = reference = None
    if status == "Paid":
        method = data.get("payment_method")
        if method not in PAYMENT_METHODS:
            raise ApiError(400, "Choose a payment method: " + ", ".join(PAYMENT_METHODS))
        reference = (data.get("payment_reference") or "").strip()[:60] or None

    with transaction() as cur:
        cur.execute("SELECT exit_time, fee FROM parking_records WHERE record_id=%s FOR UPDATE", (record_id,))
        rec = cur.fetchone()
        if not rec:
            raise ApiError(404, "Parking record not found")
        if rec["exit_time"] is None or rec["fee"] is None:
            raise ApiError(400, "Only exited vehicles with a calculated fee can have a payment status")

        paid_at = datetime.now().replace(microsecond=0) if status == "Paid" else None
        cur.execute(
            """UPDATE parking_records SET payment_status=%s, payment_method=%s,
                      payment_reference=%s, paid_at=%s WHERE record_id=%s""",
            (status, method, reference, paid_at, record_id))
        receipt = build_receipt(cur, record_id)

    note = ("Marked as paid by the operator (not verified by a payment gateway)"
            if status == "Paid" else "Payment status set back to Pending")
    return 200, {"message": note, "receipt": receipt}


# ======================================================================
# History with search / filters
# ======================================================================
def get_records(data, query):
    def arg(name):
        return (query.get(name) or [""])[0].strip()

    where, params = [], []

    vehicle_no = re.sub(r"[^A-Za-z0-9]", "", arg("vehicle_no")).upper()
    if vehicle_no:
        where.append("v.vehicle_no LIKE %s")
        params.append(f"%{vehicle_no}%")

    date_text = arg("date")
    if date_text:
        try:
            datetime.strptime(date_text, "%Y-%m-%d")
        except ValueError:
            raise ApiError(400, "Date must look like 2026-10-12")
        where.append("DATE(r.entry_time) = %s")
        params.append(date_text)

    vtype = arg("vehicle_type")
    if vtype:
        where.append("v.vehicle_type = %s")
        params.append(clean_vehicle_type(vtype))

    status = arg("status")
    if status == "Parked":
        where.append("r.exit_time IS NULL")
    elif status == "Exited":
        where.append("r.exit_time IS NOT NULL")
    elif status:
        raise ApiError(400, "Status must be Parked or Exited")

    sql = """SELECT r.record_id, r.record_no, r.slot_id, v.vehicle_no, v.owner_name, v.vehicle_type,
                    p.slot_name, p.zone, r.entry_time, r.exit_time,
                    COALESCE(r.duration_minutes, TIMESTAMPDIFF(MINUTE, r.entry_time, NOW())) AS duration_minutes,
                    r.fee, r.payment_status,
                    CASE WHEN r.exit_time IS NULL THEN 'Parked' ELSE 'Exited' END AS status
             FROM parking_records r
             JOIN vehicles v ON v.vehicle_id = r.vehicle_id
             JOIN parking_slots p ON p.slot_id = r.slot_id"""
    if where:
        sql += " WHERE " + " AND ".join(where)
    sql += " ORDER BY r.entry_time DESC, r.record_id DESC LIMIT 200"

    rows = run_query(sql, tuple(params), fetch=True)
    for r in rows:
        r["duration_text"] = format_duration(r["duration_minutes"])
        r["fee"] = float(r["fee"]) if r["fee"] is not None else None
    return 200, rows


# ======================================================================
# Routes: (method, path) -> function
# ======================================================================
ROUTES = {
    ("GET",  "/api/vehicles"): get_vehicles,
    ("POST", "/api/vehicles"): add_vehicle,
    ("GET",  "/api/slots"):    get_slots,
    ("GET",  "/api/stats"):    get_stats,
    ("GET",  "/api/rates"):    get_rates,
    ("POST", "/api/rates"):    update_rates,
    ("POST", "/api/park"):     park,
    ("POST", "/api/exit"):     exit_vehicle,
    ("GET",  "/api/records"):  get_records,
    ("GET",  "/api/receipt"):  get_receipt,
    ("POST", "/api/payment"):  update_payment,
}


def json_default(obj):
    """Make datetimes and Decimals safe to send as JSON."""
    if isinstance(obj, datetime):
        return obj.isoformat()
    if isinstance(obj, Decimal):
        return float(obj)
    raise TypeError(f"Cannot convert {type(obj)}")


class Handler(BaseHTTPRequestHandler):

    def send_json(self, status, payload):
        body = json.dumps(payload, default=json_default).encode("utf-8")
        self.send_response(status)
        self.send_header("Content-Type", "application/json; charset=utf-8")
        self.send_header("Content-Length", str(len(body)))
        # CORS headers so the frontend (another port) can call this server
        self.send_header("Access-Control-Allow-Origin", "*")
        self.send_header("Access-Control-Allow-Headers", "Content-Type")
        self.send_header("Access-Control-Allow-Methods", "GET, POST, OPTIONS")
        self.end_headers()
        self.wfile.write(body)

    def handle_request(self, method):
        parsed = urlparse(self.path)
        func = ROUTES.get((method, parsed.path))
        if func is None:
            return self.send_json(404, {"error": "Not found"})

        try:
            data = {}
            if method == "POST":
                length = int(self.headers.get("Content-Length", 0))
                try:
                    data = json.loads(self.rfile.read(length) or b"{}")
                except ValueError:
                    raise ApiError(400, "Request body must be valid JSON")
                if not isinstance(data, dict):
                    raise ApiError(400, "Request body must be a JSON object")
            status, payload = func(data, parse_qs(parsed.query))
            self.send_json(status, payload)
        except ApiError as e:
            self.send_json(e.status, {"error": e.message})
        except mysql.connector.Error as e:
            # Details go to the terminal only, never to the browser
            print(f"[database error] {e}")
            self.send_json(500, {"error": "Database error. Check that MySQL is running and the migration was applied."})
        except Exception as e:
            print(f"[server error] {type(e).__name__}: {e}")
            self.send_json(500, {"error": "Something went wrong on the server"})

    def do_GET(self):
        self.handle_request("GET")

    def do_POST(self):
        self.handle_request("POST")

    def do_OPTIONS(self):
        # Browser sends this first before a POST request
        self.send_json(200, {})



if __name__ == "__main__":
    import os

    port = int(os.environ.get("PORT", "8080"))
    server = ThreadingHTTPServer(("0.0.0.0", port), Handler)
    print(f"Server running on port {port}")
    server.serve_forever()
