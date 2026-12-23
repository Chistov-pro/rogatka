"""Private, self-contained view for the workshop owner."""
import base64
import hashlib
from datetime import datetime, timedelta, timezone
from html import escape

TITLE = "Заявки мастерской — ВСЕРОГАТКИ.РФ"
PRODUCT_NAMES = {
    "side:plastik": "Боковое крепление — пластик PETG",
    "side:fanera": "Боковое крепление — фанера",
    "vertical:plastik": "Вертикальное крепление — пластик PETG",
    "vertical:fanera": "Вертикальное крепление — фанера",
}
MOSCOW = timezone(timedelta(hours=3))
COLUMNS = ("Дата и время (МСК)", "Имя покупателя", "Телефон", "Товар", "Количество, шт.")
STYLE = """
:root{color-scheme:light;font:16px/1.5 system-ui,sans-serif;color:#14263a;background:#f3f7fb}
*{box-sizing:border-box}
body{margin:0}
main{width:min(100% - 2rem,75rem);margin:clamp(1.5rem,5vw,4rem) auto}
header{display:flex;flex-wrap:wrap;justify-content:space-between;align-items:end;gap:1rem;margin-bottom:1.5rem}
h1{font-size:clamp(1.5rem,4vw,2.4rem);line-height:1.15;letter-spacing:-.03em;margin:0 0 .45rem}
header p{margin:0;color:#465b71}
.refresh,.copy{font:inherit;font-weight:650;border-radius:.6rem;cursor:pointer}
.refresh{display:inline-block;padding:.65rem .95rem;text-decoration:none;background:#1b5fa8;color:#fff}
.refresh:hover{background:#154c87}
.copy{display:block;margin-top:.25rem;padding:.25rem .55rem;border:1px solid #bdd5eb;background:#f0f7ff;color:#154c87;font-size:.875rem}
.copy:hover{background:#e2effd}
:focus-visible{outline:2px solid #a8420c;outline-offset:3px}
table,.message{width:100%;border:1px solid #d5e0ec;border-radius:.85rem;background:#fff}
table{border-spacing:0;overflow:hidden}
th,td{text-align:left;padding:.8rem;vertical-align:top}
th{background:#e8f3fc;font-size:.875rem}
tbody tr+tr td{border-top:1px solid #e4ecf4}
td{overflow-wrap:anywhere}
time,.phone{font-variant-numeric:tabular-nums}
.message{padding:1.25rem}
.status{margin:.75rem 0 0;color:#465b71;min-height:1.5em}
@media(max-width:48rem){
 table,tbody,tr,td{display:block}
 table{border:0;background:transparent;overflow:visible}
 thead{position:absolute;width:1px;height:1px;overflow:hidden;clip-path:inset(50%);white-space:nowrap}
 tbody{display:grid;gap:.75rem}
 tr{border:1px solid #d5e0ec;border-radius:.85rem;background:#fff;padding:.35rem .7rem}
 td{display:grid;grid-template-columns:minmax(0,7rem) minmax(0,1fr);gap:.65rem;padding:.45rem 0}
 td::before{content:attr(data-label);font-size:.875rem;color:#465b71}
 tbody tr+tr td{border:0}
}
"""
SCRIPT = """
document.addEventListener('click', async (event) => {
  const button = event.target.closest('button.copy');
  if (!button) return;
  const phone = button.previousElementSibling;
  const status = document.getElementById('copy-status');
  try {
    await navigator.clipboard.writeText(phone.textContent);
    status.textContent = 'Номер скопирован.';
    button.textContent = 'Скопировано';
    setTimeout(() => { button.textContent = 'Копировать'; }, 1800);
  } catch {
    const range = document.createRange();
    range.selectNodeContents(phone);
    const selection = window.getSelection();
    selection.removeAllRanges();
    selection.addRange(range);
    status.textContent = 'Номер выделен. Скопируйте его вручную.';
  }
});
"""


def asset_hash(content):
    return "'sha256-" + base64.b64encode(hashlib.sha256(content.encode()).digest()).decode() + "'"


CSP = ("default-src 'none'; frame-ancestors 'none'; base-uri 'none'; form-action 'none'; "
       f"style-src {asset_hash(STYLE)}; script-src {asset_hash(SCRIPT)}")


def timestamp(row):
    try:
        value = datetime.fromisoformat(row["created_at"])
        return value if value.tzinfo else value.replace(tzinfo=timezone.utc)
    except (ValueError, TypeError, KeyError):
        return datetime.min.replace(tzinfo=timezone.utc)


def render_row(row):
    date = timestamp(row)
    display = '<time datetime="' + date.isoformat() + '">' + date.astimezone(MOSCOW).strftime(
        "%d.%m.%Y, %H:%M") + "</time>" if date.year > 1 else "—"
    phone = '<span class="phone">' + escape(str(row["phone"])) + "</span>"
    values = (display, escape(str(row["name"])),
              phone + '<button type="button" class="copy" aria-label="Копировать номер телефона">Копировать</button>',
              PRODUCT_NAMES.get(row["product"], "Неизвестный товар"), escape(str(row["quantity"])))
    return '<tr role="row">' + "".join(
        f'<td role="cell" data-label="{label}"><div>{value}</div></td>'
        for label, value in zip(COLUMNS, values)
    ) + "</tr>"


def dashboard(order_rows=(), *, failed=False):
    if failed:
        body = '<p class="message" role="alert">Не удалось загрузить заявки. Нажмите «Обновить заявки», чтобы повторить попытку.</p>'
    elif order_rows:
        headings = "".join(f'<th role="columnheader" scope="col">{label}</th>' for label in COLUMNS)
        rows = "".join(render_row(row) for row in sorted(order_rows, key=timestamp, reverse=True))
        body = (f'<table role="table" aria-label="Заявки мастерской"><thead role="rowgroup"><tr role="row">{headings}'
                f'</tr></thead><tbody role="rowgroup">{rows}</tbody></table><p id="copy-status" class="status" role="status"></p>')
    else:
        body = '<p class="message">Пока заявок нет. Новые заявки появятся здесь.</p>'
    count = "" if failed else f"<p>Загружено заявок: {len(order_rows)}</p>"
    return (f'<!doctype html><html lang="ru"><head><meta charset="utf-8">'
            f'<meta name="viewport" content="width=device-width, initial-scale=1">'
            f'<title>{TITLE}</title><style>{STYLE}</style></head><body><main>'
            f'<header><div><h1>{TITLE}</h1>{count}</div>'
            '<a class="refresh" href="">Обновить заявки</a></header>'
            f'{body}</main><script>{SCRIPT}</script></body></html>')
