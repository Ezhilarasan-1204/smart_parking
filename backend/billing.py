"""
Parking fee calculation (kept in its own file so it is easy to read and test).

RULES
1. Duration = exit time - entry time, in minutes.
2. Partial hours are rounded UP: any started hour is charged as a full hour.
   Example: 1 min -> 1 hour, 61 min -> 2 hours, 125 min -> 3 hours.
3. The minimum charge is 1 hour (so a very quick exit still pays the first-hour rate).
4. Hourly fee = first_hour_rate + (hours - 1) * additional_hour_rate.
5. The daily rate is a cap: a single day (24 hours) never costs more than daily_rate.
6. Every complete 24 hours is charged daily_rate; the remaining part of the
   last day follows rules 2-5.
"""
import math
from decimal import Decimal, ROUND_HALF_UP

MONEY = Decimal("0.01")


def money(value):
    return Decimal(str(value)).quantize(MONEY, rounding=ROUND_HALF_UP)


def format_duration(minutes):
    minutes = int(minutes or 0)
    days, rest = divmod(minutes, 1440)
    hours, mins = divmod(rest, 60)
    parts = []
    if days:
        parts.append(f"{days}d")
    if hours:
        parts.append(f"{hours}h")
    parts.append(f"{mins}m")
    return " ".join(parts)


def calculate_fee(minutes, first_hour_rate, additional_hour_rate, daily_rate):
    """Return {'total': Decimal, 'lines': [{'label', 'amount'}], 'billable_hours': int, 'days': int}"""
    minutes = max(int(minutes), 0)
    first = money(first_hour_rate)
    extra = money(additional_hour_rate)
    daily = money(daily_rate)

    days, remainder = divmod(minutes, 1440)
    lines = []
    total = Decimal("0.00")

    if days:
        amount = daily * days
        lines.append({"label": f"{days} full day(s) x {daily}", "amount": amount})
        total += amount

    billable_hours = 0
    # Charge the remaining part of the day (or the 1-hour minimum when nothing is left and no full day)
    if remainder > 0 or days == 0:
        billable_hours = max(1, math.ceil(remainder / 60))
        hourly = first + extra * (billable_hours - 1)
        lines.append({"label": f"First hour", "amount": first})
        if billable_hours > 1:
            lines.append({
                "label": f"{billable_hours - 1} additional hour(s) x {extra}",
                "amount": extra * (billable_hours - 1)})
        if hourly > daily:
            lines.append({"label": "Daily cap applied", "amount": daily - hourly})
            hourly = daily
        total += hourly

    return {"total": money(total), "lines": lines,
            "billable_hours": billable_hours, "days": days}