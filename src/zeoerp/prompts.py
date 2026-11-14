"""Canonical ERP-owned draft prompt; no customer body or phone is rendered."""


def display_money(currency, minor, scale):
    if type(minor) is not int or minor < 0 or type(scale) is not int or not 0 <= scale <= 4:
        raise ValueError("INVALID_MONEY")
    divisor = 10 ** scale
    whole, fraction = divmod(minor, divisor)
    return currency + " " + (f"{whole:,}.{fraction:0{scale}d}" if scale else f"{whole:,}")


def confirmation_prompt(order_id, version, lines, currency, scale, total_minor, prompt_event_id):
    text = [f"Order {order_id} (draft version {version})"]
    for line in lines:
        unit = display_money(currency, line["unit_price_minor"], scale)
        total = display_money(currency, line["quantity"] * line["unit_price_minor"], scale)
        text.append(f"{line['quantity']} x {line['product_id']} at {unit} = {total}")
    text += ["Total: " + display_money(currency, total_minor, scale),
             "Reply YES or CONFIRM to reserve this exact order.",
             "Reference: " + prompt_event_id]
    result = "\n".join(text)
    if len(result) > 1600:
        raise ValueError("PROMPT_TOO_LONG")
    return result
