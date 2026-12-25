import * as DM from "@radix-ui/react-dropdown-menu";
import { Check, ChartCandlestick, ChartColumn, ChartLine, Download, Flag, RotateCcw, Sigma, Table2 } from "lucide-react";
import { useId, useMemo, useState, type ReactNode } from "react";
import { Panel } from "@/components/ui/Panel";
import { Segmented } from "@/components/ui/Segmented";
import { IconButton } from "@/components/ui/Button";
import { ErrorState, EmptyState, InlineNotice, Skeleton } from "@/components/ui/States";
import { FreshnessBadge } from "@/components/ui/Badges";
import { errorMessage } from "@/lib/api/client";
import { formatMoney, formatNumber, formatSessionDate, formatVolume, splitLabel } from "@/lib/format";
import { useMediaQuery } from "@/lib/hooks";
import { INDICATORS, type IndicatorKey } from "@/lib/indicators";
import { resample, type Frequency } from "@/lib/resample";
import { ChangeText } from "@/components/ui/Change";
import { RANGES, useActions, useHistory, useIntraday, type IntradayRange, type Range } from "./api";
import { useEarnings } from "@/features/earnings/api";
import { usePrefs } from "@/features/settings/api";
import { EVENT_LETTER, PriceChart, barLabel, cleanBars, placeEvents, summarizeBars, type ChartEvent, type ChartKind } from "./PriceChart";

/** Daily bars as CSV (session, OHLC, volume). Cells are numbers or ISO dates only, so no formula can be injected. */
function downloadBars(symbol: string, range: string, bars: { time: string; open: number | null; high: number | null; low: number | null; close: number; volume: number | null }[], freq = "daily") {
  const rows = [["session", "open", "high", "low", "close", "volume"], ...bars.map((b) => [b.time, b.open ?? "", b.high ?? "", b.low ?? "", b.close, b.volume ?? ""])];
  const blob = new Blob([rows.map((r) => r.join(",")).join("\n") + "\n"], { type: "text/csv" });
  const a = document.createElement("a");
  a.href = URL.createObjectURL(blob);
  a.download = `${symbol.replace(/[^A-Za-z0-9.^-]/g, "_")}_${range}_${freq}.csv`;
  a.click();
  setTimeout(() => URL.revokeObjectURL(a.href), 1000);
}

export function ChartPanel({
  symbol,
  currency,
  title,
  headerExtra,
  height = 360,
  className,
  defaultRange = "6M",
}: {
  symbol: string;
  currency: string | null | undefined;
  title: ReactNode;
  headerExtra?: ReactNode;
  height?: number;
  className?: string;
  defaultRange?: Range;
}) {
  const [range, setRange] = useState<Range | IntradayRange>(defaultRange);
  const intraday = range === "1D" || range === "5D";
  const { data: prefs } = usePrefs();
  const tz = prefs?.display_timezone ?? "Asia/Kolkata";
  const [kind, setKind] = useState<ChartKind>("line");
  const [volume, setVolume] = useState(true);
  const [table, setTable] = useState(false);
  const [freq, setFreq] = useState<Frequency>("daily");
  const [reset, setReset] = useState(0);
  const [indicators, setIndicators] = useState<IndicatorKey[]>(() => {
    try {
      return JSON.parse(localStorage.getItem("md-indicators") ?? "[]").filter((k: string) => INDICATORS.some((i) => i.key === k));
    } catch {
      return [];
    }
  });
  const toggleIndicator = (k: IndicatorKey) =>
    setIndicators((cur) => {
      const next = cur.includes(k) ? cur.filter((x) => x !== k) : [...cur, k];
      try {
        localStorage.setItem("md-indicators", JSON.stringify(next));
      } catch {
        /* per-browser convenience only */
      }
      return next;
    });
  const titleId = useId();
  const phone = useMediaQuery("(max-width: 639px)");
  const chartHeight = phone ? Math.min(height, 280) : height;
  const qd = useHistory(intraday ? null : symbol, intraday ? "6M" : (range as Range));
  const qi = useIntraday(intraday ? symbol : null, intraday ? (range as IntradayRange) : "1D");
  const q = intraday ? qi : qd;
  const supported = (qd.data?.supported_ranges ?? RANGES) as Range[];
  const adjustment = intraday ? qi.data?.note : qd.data?.adjustment;
  const clean = useMemo(() => cleanBars(q.data?.bars ?? []), [q.data]);
  const summary = useMemo(() => {
    if (!intraday) return summarizeBars(clean.bars, currency);
    const b = clean.bars;
    if (b.length < 2) return "Not enough intraday data to summarize.";
    const prev = qi.data?.previous_close != null ? Number(qi.data.previous_close) : null;
    const base = prev ?? b[0].open ?? b[0].close;
    const last = b[b.length - 1];
    return `${range === "1D" ? "5-minute" : "15-minute"} bars from ${barLabel(b[0].time, tz)} to ${barLabel(last.time, tz)} (${b.length} bars): last ${formatMoney(last.close, currency)}, ${((last.close - base) / base * 100).toFixed(2)}% from ${prev != null ? "the previous close" : "the first bar's open"}.`;
  }, [intraday, clean.bars, currency, qi.data, range, tz]);
  const hasVolume = clean.bars.some((b) => b.volume !== null);
  // Weekly/monthly views aggregate the validated daily bars (first open, high, low, last close, summed volume).
  const shownBars = useMemo(() => resample(clean.bars, intraday ? "daily" : freq), [clean.bars, freq, intraday]);
  const freqWord = intraday ? (range === "1D" ? "5-minute" : "15-minute") : freq === "daily" ? "daily" : freq === "weekly" ? "weekly" : "monthly";
  // Event markers: dividends and splits (corporate actions) and results releases (SEC filings, US filers).
  const [showEvents, setShowEvents] = useState(() => {
    try {
      return localStorage.getItem("md-chart-events") !== "off";
    } catch {
      return true;
    }
  });
  const wantEvents = showEvents && !intraday && !table;
  const actions = useActions(wantEvents ? symbol : undefined);
  const earnings = useEarnings(symbol, wantEvents);
  const events = useMemo<ChartEvent[]>(() => {
    if (!wantEvents) return [];
    const out: ChartEvent[] = [];
    for (const a of actions.data?.actions ?? []) {
      if (a.kind === "DIVIDEND") out.push({ date: a.date, kind: "dividend", label: `Dividend ${formatMoney(a.value, currency)} per share` });
      else if (a.kind === "SPLIT") out.push({ date: a.date, kind: "split", label: `Split ${splitLabel(a.value)}` });
    }
    for (const r of earnings.data?.calendar?.past ?? []) {
      // Only a filing date is a release date; a quarter's last day (all that is known for Indian listings) is not.
      if (r.basis === "filing") out.push({ date: r.date.slice(0, 10), kind: "results", label: "Results released" });
    }
    return out;
  }, [wantEvents, actions.data, earnings.data, currency]);
  const placed = useMemo(() => placeEvents(events, shownBars), [events, shownBars]);
  const toggleEvents = () =>
    setShowEvents((v) => {
      try {
        localStorage.setItem("md-chart-events", v ? "off" : "on");
      } catch {
        /* per-browser convenience only */
      }
      return !v;
    });

  return (
    <Panel
      title={title}
      titleId={titleId}
      className={className}
      beam
      refreshing={q.isFetching && !q.isLoading}
      wrapHeader
      meta={
        q.data ? (
          <span className="inline-flex items-center gap-2">
            <FreshnessBadge meta={q.data.meta} />
            {clean.bars.length > 0 && (
              <span className="max-sm:hidden">
                {barLabel(clean.bars[0].time, tz)} – {barLabel(clean.bars[clean.bars.length - 1].time, tz)} · {freqWord}
              </span>
            )}
          </span>
        ) : null
      }
      actions={headerExtra}
      bodyClassName="flex flex-col p-0"
    >
      <div className="flex flex-wrap items-center gap-2 border-b border-line-subtle px-[var(--panel-pad)] py-2">
        <Segmented
          label="Chart range"
          value={range}
          onChange={setRange}
          options={[
            { value: "1D" as const, label: "1D", title: "Today's session in 5-minute bars (or the latest session)" },
            { value: "5D" as const, label: "5D", title: "Five sessions in 15-minute bars" },
            ...RANGES.map((r) => ({ value: r, label: r, disabled: !supported.includes(r), title: supported.includes(r) ? undefined : "Not supported by the provider" })),
          ]}
        />
        <Segmented
          label="Chart type"
          value={kind}
          onChange={setKind}
          options={[
            { value: "line", label: <><ChartLine className="size-3.5" aria-hidden /><span>Line</span></> },
            {
              value: "candle",
              label: <><ChartCandlestick className="size-3.5" aria-hidden /><span>Candles</span></>,
              disabled: clean.bars.length > 0 && clean.candleGaps === clean.bars.length,
              title: clean.candleGaps === clean.bars.length && clean.bars.length > 0 ? "Open/high/low not available" : undefined,
            },
          ]}
        />
        <Segmented
          label="Interval"
          value={intraday ? "daily" : freq}
          onChange={setFreq}
          options={[{ value: "daily", label: "D", title: "Daily bars", disabled: intraday }, { value: "weekly", label: "W", title: intraday ? "Not for intraday ranges" : "Weekly bars (last session of each week)", disabled: intraday }, { value: "monthly", label: "M", title: intraday ? "Not for intraday ranges" : "Monthly bars (last session of each month)", disabled: intraday }]}
        />
        <div className="ml-auto flex items-center gap-1">
          <DM.Root>
            <DM.Trigger asChild>
              <button type="button" disabled={table} className="md-btn inline-flex h-8 items-center gap-1.5 rounded-[var(--radius-control)] border border-line-subtle px-2.5 text-xs text-fg-2 hover:text-fg disabled:opacity-40">
                <Sigma className="size-3.5" aria-hidden />
                Indicators{indicators.length ? <span className="num rounded-full bg-accent-soft px-1.5 text-accent-text">{indicators.length}</span> : null}
              </button>
            </DM.Trigger>
            <DM.Portal>
              <DM.Content align="end" sideOffset={6} className="anim-pop z-50 w-72 rounded-[var(--radius-control)] border border-line bg-elevated p-1">
                {INDICATORS.map((ind) => (
                  <DM.CheckboxItem key={ind.key} checked={indicators.includes(ind.key)} onSelect={(e) => { e.preventDefault(); toggleIndicator(ind.key); }}
                    className="flex cursor-pointer items-start gap-2 rounded-md px-2.5 py-1.5 text-[13px] text-fg-2 outline-none data-[highlighted]:bg-hover data-[highlighted]:text-fg">
                    <span className="mt-0.5 flex size-4 shrink-0 items-center justify-center rounded border border-line">
                      <DM.ItemIndicator><Check className="size-3 text-accent-text" aria-hidden /></DM.ItemIndicator>
                    </span>
                    <span>
                      <span className="block text-fg">{ind.label}</span>
                      <span className="block text-xs text-fg-3">{ind.help}</span>
                    </span>
                  </DM.CheckboxItem>
                ))}
                {indicators.length > 0 && (
                  <DM.Item onSelect={() => { setIndicators([]); try { localStorage.setItem("md-indicators", "[]"); } catch { /* ignore */ } }}
                    className="mt-1 cursor-pointer rounded-md border-t border-line-subtle px-2.5 py-1.5 text-xs text-fg-3 outline-none data-[highlighted]:bg-hover">
                    Clear indicators
                  </DM.Item>
                )}
              </DM.Content>
            </DM.Portal>
          </DM.Root>
          {table && (
            <IconButton size="sm" label="Download these prices as CSV" disabled={!clean.bars.length} onClick={() => downloadBars(symbol, range, shownBars, freqWord)}>
              <Download className="size-4" aria-hidden />
            </IconButton>
          )}
          <IconButton
            size="sm"
            label={volume ? "Hide volume" : "Show volume"}
            aria-pressed={volume}
            active={volume && hasVolume}
            disabled={!hasVolume}
            title={hasVolume ? undefined : "Volume is not reported for this instrument"}
            onClick={() => setVolume((v) => !v)}
          >
            <ChartColumn className="size-4" aria-hidden />
          </IconButton>
          <IconButton
            size="sm"
            label={showEvents ? "Hide event markers" : "Show event markers"}
            aria-pressed={showEvents}
            active={showEvents && !intraday}
            disabled={intraday || table}
            title={intraday ? "Event markers are shown on daily, weekly and monthly charts" : "Dividends (D), splits (S) and results releases (R) on the chart"}
            onClick={toggleEvents}
          >
            <Flag className="size-4" aria-hidden />
          </IconButton>
          <IconButton size="sm" label="Reset zoom" onClick={() => setReset((n) => n + 1)} disabled={table || !clean.bars.length}>
            <RotateCcw className="size-4" aria-hidden />
          </IconButton>
          <IconButton size="sm" label={table ? "Show chart" : "Show data table"} aria-pressed={table} active={table} onClick={() => setTable((t) => !t)}>
            <Table2 className="size-4" aria-hidden />
          </IconButton>
        </div>
      </div>
      <figure aria-labelledby={titleId} aria-describedby={`${titleId}-sum`} className="m-0 flex min-h-0 flex-1 flex-col">
        <figcaption id={`${titleId}-sum`} className="sr-only">
          {summary} {adjustment}
        </figcaption>
        {q.isLoading ? (
          <div className="p-[var(--panel-pad)]" style={{ height: chartHeight }}>
            <Skeleton className="h-full w-full" />
          </div>
        ) : q.isError ? (
          <ErrorState message={errorMessage(q.error)} onRetry={() => q.refetch()} />
        ) : !clean.bars.length ? (
          <EmptyState title="No price history" className="py-16">
            {q.data?.meta.message ?? `The provider returned no ${intraday ? "intraday" : "daily"} bars for this range.`}
          </EmptyState>
        ) : table ? (
          <div className="scrollbar-thin relative overflow-auto" style={{ height: chartHeight }}>
            <table className="w-full text-[13px]">
              <caption className="sr-only">{freqWord[0].toUpperCase() + freqWord.slice(1)} prices for {symbol}</caption>
              <thead className="sticky top-0 bg-panel">
                <tr className="border-b border-line-subtle text-xs text-fg-3">
                  {[intraday ? "Time" : freq === "daily" ? "Session" : freq === "weekly" ? "Week to" : "Month to", "Open", "High", "Low", "Close", "Change", "Volume"].map((h, i) => (
                    <th key={h} scope="col" className={i === 0 ? "px-4 py-2 text-left font-medium" : "px-3 py-2 text-right font-medium"}>
                      {h}
                    </th>
                  ))}
                </tr>
              </thead>
              <tbody>
                {shownBars.map((b, i) => ({ b, prev: shownBars[i - 1] })).reverse().map(({ b, prev }) => (
                  <tr key={b.time} className="border-b border-line-subtle">
                    <td className="num px-4 py-1.5 text-fg-2" title={b.sessions > 1 ? `${b.sessions} sessions` : undefined}>{barLabel(b.time, tz)}</td>
                    <td className="num px-3 text-right">{formatNumber(b.open)}</td>
                    <td className="num px-3 text-right">{formatNumber(b.high)}</td>
                    <td className="num px-3 text-right">{formatNumber(b.low)}</td>
                    <td className="num px-3 text-right text-fg">{formatMoney(b.close, currency)}</td>
                    <td className="px-3 text-right">{prev ? <ChangeText percent={String(((b.close - prev.close) / prev.close) * 100)} className="text-xs" /> : <span className="text-fg-3">—</span>}</td>
                    <td className="num px-3 pr-4 text-right text-fg-2">{formatVolume(b.volume)}</td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        ) : (
          <PriceChart bars={shownBars} kind={kind} showVolume={volume && hasVolume} currency={currency} height={chartHeight + indicators.filter((k) => k === "rsi" || k === "macd").length * Math.round(chartHeight * 0.25)} resetSignal={reset} indicators={indicators} timeZone={intraday ? tz : undefined} events={events} className="mx-1 my-2 flex-1" />
        )}
      </figure>
      {wantEvents && placed.length > 0 && (
        <p className="border-t border-line-subtle px-[var(--panel-pad)] py-2 text-xs text-fg-3" aria-label="Events on the chart">
          <span className="font-medium text-fg-2">Events in this range: </span>
          {placed.slice(-6).reverse().map(({ event }, i) => (
            <span key={`${event.kind}-${event.date}`}>
              {i > 0 && " · "}
              <span className="num">{EVENT_LETTER[event.kind]}</span> {formatSessionDate(event.date)} {event.label.toLowerCase()}
            </span>
          ))}
          {placed.length > 6 && ` · and ${placed.length - 6} earlier`}
        </p>
      )}
      {(adjustment || clean.dropped > 0 || q.data?.meta.status === "stale") && (
        <div className="space-y-2 border-t border-line-subtle px-[var(--panel-pad)] py-2 text-xs text-fg-3">
          {q.data?.meta.status === "stale" && <InlineNotice tone="warn">{q.data.meta.message}</InlineNotice>}
          <p>
            {adjustment}
            {clean.dropped > 0 && ` ${clean.dropped} invalid or duplicate bar(s) were excluded.`}
            {kind === "candle" && clean.candleGaps > 0 && ` ${clean.candleGaps} session(s) lack open/high/low and are not drawn as candles.`}
          </p>
        </div>
      )}
    </Panel>
  );
}
