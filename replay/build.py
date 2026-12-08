"""把 1 分钟 K 线 + 买卖点打包进单文件回放页。

用法：
    python3 replay/build.py            # 生成 replay.html
数据源：
    data/raw/binance/1m/<SYMBOL>_1m_*.csv    行情
    examples/demo_trades.csv                 买卖点（不存在则无标记）

买卖点 CSV 必需列：symbol, side(buy/sell), qty, price, time(北京时间 YYYY-MM-DD HH:MM), fee(可选), note(可选)
"""
import argparse
import base64
import gzip
import json
import re
from datetime import timedelta, timezone
from pathlib import Path

import pandas as pd

ROOT = Path(__file__).resolve().parent.parent
TPL = ROOT / "replay" / "replay_template.html"
CSS = ROOT / "replay" / "style.css"
APP = ROOT / "replay" / "app.js"
OUT = ROOT / "replay.html"
TRADES = ROOT / "examples" / "demo_trades.csv"
SYMBOLS = ["BTCUSDT", "ETHUSDT"]
BJ = timezone(timedelta(hours=8))


def load_rows(symbol: str) -> tuple[int, list[tuple[float, float, float, float, float]]]:
    """读出 1 分钟 K 线，校验连续性，返回 (起始毫秒, [(o,h,l,c,v), ...])"""
    files = sorted((ROOT / "data" / "raw" / "binance" / "1m").glob(f"{symbol}_1m_*.csv"))
    if not files:
        raise SystemExit(f"找不到 {symbol} 的数据，先放到 data/raw/binance/1m/")
    start, rows = None, []
    for f in files:
        df = pd.read_csv(f)
        if start is None:
            start = int(df.open_time_ms.iloc[0])
        # 校验 1 分钟连续，避免时间轴错位
        step = df.open_time_ms.diff().dropna()
        assert (step == 60000).all(), f"{f.name} 存在缺口，回放会错位"
        rows.extend(zip(df.open, df.high, df.low, df.close, df.volume))
    return start, rows


def rows_to_text(rows) -> str:
    return ";".join(f"{o:.1f},{h:.1f},{l:.1f},{c:.1f},{v:.3f}" for o, h, l, c, v in rows)


def pack(symbol: str) -> dict:
    start, rows = load_rows(symbol)
    raw = rows_to_text(rows)
    blob = base64.b64encode(gzip.compress(raw.encode("utf-8"), 9, mtime=0)).decode("ascii")
    return {"start": start, "n": len(rows), "b64": blob}


def pack_split(symbol: str, tile: int, data_dir: Path) -> dict:
    """分片：每 tile 根写一个 .gz，页面按需 fetch 解压"""
    start, rows = load_rows(symbol)
    d = data_dir / "klines" / symbol
    d.mkdir(parents=True, exist_ok=True)
    parts = []
    for ti, i0 in enumerate(range(0, len(rows), tile)):
        chunk = rows[i0:i0 + tile]
        name = f"part-{ti:03d}.gz"
        blob = gzip.compress(rows_to_text(chunk).encode("utf-8"), 9, mtime=0)
        (d / name).write_bytes(blob)
        parts.append([len(chunk), name])
    return {"start": start, "n": len(rows), "tile": tile, "parts": parts}


def pack_trades(kline: dict[str, dict], trades_path: Path, summary_path: Path | None) -> dict[str, list]:
    """把买卖点按标的切成紧凑数组：[毫秒时间戳, 方向(1买/-1卖), 数量, 价格, 手续费, 备注]"""
    if not trades_path.exists():
        print(f"未找到 {trades_path}，页面将不带买卖点")
        return {}

    df = pd.read_csv(trades_path)
    # 若给了交易概要表，把「T+编号 方向杠杆」写进备注，悬停即可对上哪一笔
    if summary_path and summary_path.exists():
        sm = pd.read_csv(summary_path).set_index("编号")
        tag = lambda i: f"T{int(i)} {sm.at[int(i), '方向']}{int(sm.at[int(i), '杠杆'])}x" if int(i) in sm.index else f"T{int(i)}"
        df["note"] = [f"{tag(i)} {n}" for i, n in zip(df["交易编号"], df["note"].fillna(""))]
    df["ts"] = pd.to_datetime(df["time"], format="%Y-%m-%d %H:%M").dt.tz_localize(BJ)
    df["ms"] = (df["ts"].astype("int64") // 1_000_000)

    out: dict[str, list] = {}
    for sym, g in df.groupby("symbol"):
        if sym not in kline:
            print(f"跳过 {sym}：没有对应行情数据")
            continue
        base = kline[sym]["start"]
        rows = []
        for _, r in g.sort_values("ms").iterrows():
            # 对齐到 K 线：成交必须落在已有一分钟 K 线内，否则回放时会错位
            offset = int(r.ms) - base
            assert offset >= 0 and offset % 60000 == 0, f"{sym} {r.time} 不在 1 分钟网格上"
            rows.append([
                int(r.ms), 1 if r.side == "buy" else -1,
                float(r.qty), float(r.price),
                float(r.fee) if pd.notna(r.fee) else 0,
                "" if pd.isna(r.note) else str(r.note),
            ])
        out[sym] = rows
        print(f"{sym}: {len(rows)} 个买卖点")
    return out


def main() -> None:
    ap = argparse.ArgumentParser(description="打包回放页")
    ap.add_argument("--trades", default=str(TRADES), help="买卖点 CSV 路径")
    ap.add_argument("--summary", default=None, help="交易概要 CSV（可选，用于备注标注 T编号）")
    ap.add_argument("--out", default=str(OUT), help="输出 html 路径")
    ap.add_argument("--split", action="store_true", help="数据外置为 data/klines/ 分片，按需加载")
    ap.add_argument("--tile", type=int, default=14400, help="每片 K 线根数（默认 14400 = 10 天）")
    a = ap.parse_args()

    out = Path(a.out)
    if a.split:
        payload = {s: pack_split(s, a.tile, out.parent / "data") for s in SYMBOLS}
    else:
        payload = {s: pack(s) for s in SYMBOLS}
    trades = pack_trades(
        {s: {"n": payload[s]["n"], "start": payload[s]["start"]} for s in payload},
        Path(a.trades), Path(a.summary) if a.summary else None,
    )

    html = TPL.read_text(encoding="utf-8")
    html, cnt = re.subn(r"/\*__STYLE__\*/", CSS.read_text(encoding="utf-8"), html, count=1)
    assert cnt == 1, "模板里的样式占位符不见了"
    html, cnt = re.subn(r"/\*__APP__\*/", APP.read_text(encoding="utf-8"), html, count=1)
    assert cnt == 1, "模板里的逻辑占位符不见了"
    html, cnt = re.subn(r"/\*__SPLIT__\*/\s*false", "true" if a.split else "false", html, count=1)
    assert cnt == 1, "模板里的数据模式占位符不见了"

    blob = json.dumps(payload, ensure_ascii=False, separators=(",", ":"))
    html, cnt = re.subn(r"/\*__DATA__\*/\s*null", blob, html, count=1)
    assert cnt == 1, "模板里的数据占位符不见了"

    tblob = json.dumps(trades, ensure_ascii=False, separators=(",", ":"))
    html, cnt = re.subn(r"/\*__TRADES__\*/\s*null", tblob, html, count=1)
    assert cnt == 1, "模板里的买卖点占位符不见了"

    out.write_text(html, encoding="utf-8")
    for k, d in payload.items():
        if a.split:
            total = sum(len(p[1]) and 0 for p in d["parts"])
            print(f"{k}: {d['n']} 根, {len(d['parts'])} 片, 每片约 {d['tile']} 根")
        else:
            print(f"{k}: {d['n']} 根, 压缩后 {len(d['b64']) / 1e6:.2f} MB")
    print(f"输出 {out}  {out.stat().st_size / 1e6:.2f} MB")


if __name__ == "__main__":
    main()
