"""把 1 分钟行情聚合成概览图，供 README 展示与人工核对数据质量。

用法：
    python3 scripts/plot_overview.py                     # 处理 data/raw/binance/1m 下全部 CSV
    python3 scripts/plot_overview.py --symbol BTCUSDT    # 只画一个

输出：data/processed/<SYMBOL>_1m_overview.png
四宫格：日线 K 线 / 最近 1440 根 1 分钟 / 日成交量 / 小时收盘趋势。
"""
import argparse
from pathlib import Path

import matplotlib
matplotlib.use("Agg")
import matplotlib.pyplot as plt
import pandas as pd

ROOT = Path(__file__).resolve().parent.parent
RAW = ROOT / "data" / "raw" / "binance" / "1m"
OUT = ROOT / "data" / "processed"
C_UP, C_DOWN = "#0ecb81", "#f6465d"


def load(path: Path) -> pd.DataFrame:
    df = pd.read_csv(path, usecols=["open_time_ms", "open", "high", "low", "close", "volume"])
    df["dt"] = pd.to_datetime(df["open_time_ms"], unit="ms", utc=True)
    return df


def draw_candles(ax, df, width):
    up = df["close"] >= df["open"]
    ax.vlines(df.index, df["low"], df["high"], color="#9aa4b2", linewidth=0.6, alpha=0.55)
    ax.bar(df.index, (df["close"] - df["open"]).abs(), bottom=df[["open", "close"]].min(axis=1),
           width=width, color=[C_UP if u else C_DOWN for u in up], linewidth=0)


def plot_one(sym: str, csv_path: Path) -> Path:
    df = load(csv_path)
    daily = df.set_index("dt").resample("1D").agg(
        {"open": "first", "high": "max", "low": "min", "close": "last", "volume": "sum"}
    ).dropna()

    fig = plt.figure(figsize=(14, 10))
    gs = fig.add_gridspec(3, 2, height_ratios=[2.1, 2.1, 1.25], hspace=0.55, wspace=0.10)

    ax1 = fig.add_subplot(gs[0, :])
    d = daily.reset_index()
    draw_candles(ax1, d, width=0.6)
    ax1.set_title(f"{sym} 1m raw data aggregated to 1D | {df['dt'].iloc[0]:%Y-%m-%d} ~ {df['dt'].iloc[-1]:%Y-%m-%d} (UTC)", fontsize=13)
    ax1.set_ylabel("USDT")
    ax1.text(0.01, 0.04, f"high {daily['high'].max():,.0f}  low {daily['low'].min():,.0f}",
             transform=ax1.transAxes, fontsize=10, color="#666")
    ax1.set_xticks(range(0, len(d), max(1, len(d) // 12)))
    ax1.set_xticklabels([d["dt"][i].strftime("%m-%d") for i in range(0, len(d), max(1, len(d) // 12))], rotation=45)
    ax1.grid(alpha=0.25, linestyle="--")

    ax2 = fig.add_subplot(gs[1, :])
    tail = df.tail(1440).reset_index(drop=True)
    draw_candles(ax2, tail, width=0.7)
    ax2.set_title(f"Zoom: last 1,440 minutes (1m bars) | {tail['dt'].iloc[0]:%Y-%m-%d %H:%M} ~ {tail['dt'].iloc[-1]:%Y-%m-%d %H:%M} UTC", fontsize=13)
    ax2.set_ylabel("USDT")
    ax2.set_xticks(range(0, len(tail), 120))
    ax2.set_xticklabels([tail['dt'][i].strftime("%m-%d %H:%M") for i in range(0, len(tail), 120)], rotation=45, fontsize=9)
    ax2.grid(alpha=0.25, linestyle="--")

    ax3 = fig.add_subplot(gs[2, 0])
    ax3.bar(range(len(daily)), daily["volume"], color="#41506a")
    ax3.set_title(f"Daily volume ({sym[:-4]})", fontsize=11)
    ax3.set_xticks(range(0, len(daily), max(1, len(daily) // 12)))
    ax3.set_xticklabels([daily.index[i].strftime("%m-%d") for i in range(0, len(daily), max(1, len(daily) // 12))], rotation=45, fontsize=8)

    ax4 = fig.add_subplot(gs[2, 1])
    ax4.plot(daily.index, daily["close"], color="#4c9be8", linewidth=1)
    ax4.set_title("Hourly close trend", fontsize=11)
    ax4.tick_params(labelsize=8)

    OUT.mkdir(parents=True, exist_ok=True)
    out = OUT / f"{sym}_1m_overview.png"
    fig.savefig(out, dpi=110, bbox_inches="tight")
    plt.close(fig)
    return out


def main() -> None:
    ap = argparse.ArgumentParser()
    ap.add_argument("--symbol")
    args = ap.parse_args()
    for csv_path in sorted(RAW.glob("*_1m_*.csv")):
        sym = csv_path.name.split("_1m_")[0]
        if args.symbol and sym != args.symbol:
            continue
        print("写入", plot_one(sym, csv_path))


if __name__ == "__main__":
    main()
