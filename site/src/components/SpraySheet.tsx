import { useEffect, useMemo, useState } from "react";
import { parseEther, zeroAddress, type Address, parseAbi } from "viem";
import type { CurrencyBoard, GameKind, PoolRef } from "../lib/types";
import { client, SPRAY_BATCH } from "../lib/chain";
import {
  batchSprayDonate,
  batchSprayDump,
  batchSprayFlashEqual,
  connect,
  hasWallet,
} from "../lib/wallet";
import { shortAddr } from "../lib/format";

type Phase = "idle" | "connecting" | "running" | "done" | "error";
type SprayMode = "flash" | "donate" | "dump";
type TargetKey = string;

const balAbi = parseAbi(["function balanceOf(address) view returns (uint256)"]);
const WETH = "0x0bd7d308f8e1639fab988df18a8011f41eacad73";

function bestNativeEthPool(board: CurrencyBoard) {
  const ranked = [...board.pools].sort((a, b) => b.depth - a.depth);
  return ranked.find((p) => p.currency0.toLowerCase() === zeroAddress) ?? null;
}

function keyOf(addr: string, kind: GameKind): TargetKey {
  return `${addr.toLowerCase()}:${kind}`;
}

function isNativeMint(addr: string) {
  const a = addr.toLowerCase();
  return a === zeroAddress || a === WETH;
}

function pinRank(_addr: string) {
  return 100; // no major pins (form / allowlist posture)
}

export function SpraySheet({
  boards,
  onClose,
  onDone,
}: {
  boards: CurrencyBoard[];
  onClose: () => void;
  onDone: () => void;
}) {
  const [mode, setMode] = useState<SprayMode>("flash");
  const [budget, setBudget] = useState("0.001");
  const [boost, setBoost] = useState(8);
  const [selected, setSelected] = useState<Set<TargetKey>>(new Set());
  const [account, setAccount] = useState<Address | null>(null);
  const [phase, setPhase] = useState<Phase>("idle");
  const [log, setLog] = useState<string[]>([]);
  const [message, setMessage] = useState<string | null>(null);

  useEffect(() => {
    const onKey = (e: KeyboardEvent) => e.key === "Escape" && phase !== "running" && onClose();
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, [onClose, phase]);

  /** Flash/donate need ETH-native Jackpot pools. Dump can list any non-ETH mint with a pool. */
  const targets = useMemo(() => {
    const out: { board: CurrencyBoard; kind: GameKind; key: TargetKey; flashable: boolean }[] = [];
    for (const b of boards) {
      if (isNativeMint(b.address)) continue;
      const ethPool = bestNativeEthPool(b);
      const flashable = !!ethPool;
      // flash/donate: only show if we can actually play (ETH-native pool)
      if ((mode === "flash" || mode === "donate") && !flashable) continue;
      const kind: GameKind = mode === "donate" ? "donation" : "swap";
      out.push({ board: b, kind, key: keyOf(b.address, kind), flashable });
    }
    out.sort((a, b) => pinRank(a.board.address) - pinRank(b.board.address));
    return out;
  }, [boards, mode]);

  const skippedNoEth = useMemo(() => {
    if (mode === "dump") return [] as string[];
    return boards
      .filter((b) => !isNativeMint(b.address) && !bestNativeEthPool(b))
      .map((b) => b.symbol);
  }, [boards, mode]);

  // Preselect ALL flashable targets (not a silent top-6 cap). Re-run when mode/targets change.
  useEffect(() => {
    setSelected(new Set(targets.map((t) => t.key)));
  }, [mode, targets]);

  const picked = targets.filter((t) => selected.has(t.key));
  const n = picked.length;
  const budgetEth = parseFloat(budget) || 0;
  const perTarget = n > 0 ? budgetEth / n : 0;
  const busy = phase === "connecting" || phase === "running";

  function toggle(k: TargetKey) {
    setSelected((prev) => {
      const next = new Set(prev);
      if (next.has(k)) next.delete(k);
      else next.add(k);
      return next;
    });
  }

  function selectAll() {
    setSelected(new Set(targets.map((t) => t.key)));
  }

  function pushLog(line: string) {
    setLog((L) => [...L.slice(-48), line]);
  }

  async function tokenBal(acct: Address, token: Address): Promise<bigint> {
    return client.readContract({
      address: token,
      abi: balAbi,
      functionName: "balanceOf",
      args: [acct],
    });
  }

  async function run() {
    if (n === 0 || budgetEth <= 0) {
      setMessage("pick targets and set a budget");
      setPhase("error");
      return;
    }
    try {
      setMessage(null);
      setLog([]);
      let acct = account;
      if (!acct) {
        setPhase("connecting");
        acct = await connect();
        setAccount(acct);
      }
      setPhase("running");

      const ready: { board: CurrencyBoard; pool: PoolRef }[] = [];
      for (const t of picked) {
        const pool = bestNativeEthPool(t.board);
        if (!pool) {
          pushLog("skip " + t.board.symbol + ": no ETH-native pool");
          continue;
        }
        ready.push({ board: t.board, pool });
      }
      if (ready.length === 0) {
        setPhase("error");
        setMessage("no valid ETH Jackpot pools");
        return;
      }

      const totalWei = parseEther(budgetEth.toFixed(18));
      pushLog("batch " + SPRAY_BATCH.slice(0, 12) + " ... " + ready.length + " targets / 1 confirm");

      let tx: `0x${string}`;
      if (mode === "flash") {
        const boostN = Math.max(1, Math.min(boost, 50));
        tx = await batchSprayFlashEqual(
          acct,
          ready.map((r) => r.pool),
          totalWei,
          boostN,
          acct,
        );
        pushLog("ok FLASH x" + boostN + " " + ready.map((r) => r.board.symbol).join(",") + " " + tx.slice(0, 14));
      } else if (mode === "donate") {
        const stake = totalWei / BigInt(ready.length);
        const stakes = ready.map(() => stake);
        tx = await batchSprayDonate(
          acct,
          ready.map((r) => r.pool),
          stakes,
          9000,
          acct,
        );
        pushLog("ok DONATE " + ready.map((r) => r.board.symbol).join(",") + " " + tx.slice(0, 14));
      } else {
        const poolsDump: PoolRef[] = [];
        const amounts: bigint[] = [];
        for (const { board, pool } of ready) {
          const bal = await tokenBal(acct, board.address as Address);
          const slice = bal / BigInt(Math.max(ready.length, 1));
          if (slice === 0n) {
            pushLog("skip " + board.symbol + ": no bag");
            continue;
          }
          poolsDump.push(pool);
          amounts.push(slice);
        }
        if (poolsDump.length === 0) {
          setPhase("error");
          setMessage("no bags to dump");
          return;
        }
        pushLog("token approve (once each) then 1 dump tx");
        tx = await batchSprayDump(acct, poolsDump, amounts, acct);
        pushLog("ok DUMP " + tx.slice(0, 14));
      }

      setPhase("done");
      setMessage("spray done -- 1 batch tx " + tx.slice(0, 18));
      onDone();
    } catch (e) {
      setPhase("error");
      const msg = e instanceof Error ? e.message.split("\n")[0].slice(0, 160) : "spray failed";
      setMessage(msg);
      pushLog("fail " + msg.slice(0, 100));
    }
  }

  return (
    <div className="sheetveil" data-component="spray-veil" onClick={() => !busy && onClose()} role="presentation">
      <div
        className="sheet sheet--spray"
        data-component="spray-sheet"
        role="dialog"
        aria-modal="true"
        aria-label="multi game spray"
        onClick={(e) => e.stopPropagation()}
      >
        <div className="sheet__grab" data-el="spray-grab" aria-hidden="true" />
        <header className="sheet__head" data-el="spray-head">
          <h2 className="sheet__title" data-el="spray-title">
            SPRAY
          </h2>
          <button className="sheet__close" data-el="spray-close" onClick={onClose} aria-label="close" disabled={busy}>
            X
          </button>
        </header>

        <p className="board__rule" data-el="spray-explainer">
          multi-mint batch via <span className="num" data-el="spray-addr">{SPRAY_BATCH.slice(0, 10)}...</span>.{" "}
          <b data-el="spray-b">FLASH</b> = in+out score. <b data-el="spray-b2">DONATE</b> = buy then feed crown.{" "}
          <b data-el="spray-b3">one wallet confirm</b> (dump needs one max-approve per token).
        </p>

        <div className="seg seg--3" data-component="spray-mode" role="tablist" aria-label="spray mode">
          <button
            type="button"
            className={`seg__btn${mode === "flash" ? " seg__btn--on" : ""}`}
            data-el="mode-flash"
            data-testid="spray-mode-flash"
            onClick={() => setMode("flash")}
            disabled={busy}
          >
            FLASH
          </button>
          <button
            type="button"
            className={`seg__btn${mode === "donate" ? " seg__btn--on" : ""}`}
            data-el="mode-don"
            data-testid="spray-mode-donate"
            onClick={() => setMode("donate")}
            disabled={busy}
          >
            DONATE
          </button>
          <button
            type="button"
            className={`seg__btn${mode === "dump" ? " seg__btn--on" : ""}`}
            data-el="mode-dump"
            data-testid="spray-mode-dump"
            onClick={() => setMode("dump")}
            disabled={busy}
          >
            DUMP
          </button>
        </div>

        <p className="sheet__fine" data-el="spray-mode-hint">
          {mode === "flash" &&
            "You pay the total spend below (split as max-cost stake). Boost only changes how large the scored flash is — not how much you spend. Leftover ETH refunded."}
          {mode === "donate" && "Total spend buys across targets then donates ~90%. Leftover refunded."}
          {mode === "dump" && "Sells bag slices — no ETH spend here (approve each token once)."}
        </p>

        <label className="field" data-component="spray-budget">
          <span className="field__label" data-el="budget-label">
            total spend (ETH)
            {mode !== "dump" && (
              <>
                {" "}
                · {n} targets · ~{perTarget > 0 ? perTarget.toFixed(6) : "0"} each
              </>
            )}
          </span>
          <div className="amt" data-el="budget-wrap">
            <input
              className="amt__input num"
              data-el="budget-input"
              data-testid="spray-budget"
              inputMode="decimal"
              value={budget}
              disabled={busy}
              onChange={(e) => setBudget(e.target.value.replace(/[^0-9.]/g, ""))}
              aria-label="total spend eth"
            />
            <span className="amt__sym" data-el="budget-sym">
              ETH
            </span>
          </div>
        </label>

        {mode === "flash" && (
          <label className="field" data-component="spray-boost">
            <span className="field__label" data-el="boost-label">
              score size (not spend) · boost ×{boost} · ~{(perTarget * boost).toFixed(5)} ETH flash / target
            </span>
            <input
              type="range"
              min={2}
              max={25}
              step={1}
              value={boost}
              disabled={busy}
              onChange={(e) => setBoost(Number(e.target.value))}
              data-el="boost-range"
              data-testid="spray-boost"
              className="spray-range"
              aria-label="flash boost multiplier"
            />
          </label>
        )}

        <div className="spray-tools" data-component="spray-tools">
          <button type="button" className="spray-chip" data-el="sel-all" onClick={selectAll} disabled={busy}>
            select all
          </button>
          <button
            type="button"
            className="spray-chip spray-chip--ghost"
            data-el="sel-clear"
            onClick={() => setSelected(new Set())}
            disabled={busy}
          >
            clear
          </button>
        </div>

        <div className="spray-grid" data-component="spray-grid" role="group" aria-label="select mints">
          {targets.map((t) => {
            const on = selected.has(t.key);
            const open =
              mode === "donate" ? t.board.donation.deadline === 0 : t.board.swap.deadline === 0;
            const leader = mode === "donate" ? t.board.donation.leader : t.board.swap.leader;
            return (
              <button
                type="button"
                key={t.key}
                className={`spray-pill${on ? " spray-pill--on" : ""}${mode === "donate" ? " spray-pill--don" : ""}`}
                data-component="spray-pill"
                data-testid={`spray-${t.board.symbol}`}
                data-selected={on ? "1" : "0"}
                onClick={() => toggle(t.key)}
                disabled={busy}
                aria-pressed={on}
              >
                <span className="spray-pill__sym" data-el="pill-sym">
                  {t.board.symbol}
                </span>
                <span className="spray-pill__kind" data-el="pill-kind">
                  {mode === "flash" ? "FLASH" : mode === "donate" ? "DONATE" : "DUMP"}
                </span>
                <span className="spray-pill__meta num" data-el="pill-meta">
                  {open ? "open" : shortAddr(leader || "")}
                </span>
              </button>
            );
          })}
          {targets.length === 0 && (
            <p className="sheet__fine" data-el="spray-empty">
              no mint boards with ETH-native Jackpot pools yet
            </p>
          )}
        </div>

        {skippedNoEth.length > 0 && (
          <p className="sheet__fine" data-el="spray-skipped">
            not flashable (no ETH/token Jackpot pool): {skippedNoEth.join(", ")}
          </p>
        )}

        {log.length > 0 && (
          <div className="spray-log num" data-component="spray-log" aria-live="polite">
            {log.map((line, i) => (
              <div key={`${i}-${line.slice(0, 16)}`} data-el={`log-${i}`}>
                {line}
              </div>
            ))}
          </div>
        )}

        {message && (
          <p className={phase === "error" ? "sheet__warn" : "cp-done"} data-el="spray-msg" role="status">
            {message}
          </p>
        )}

        {!hasWallet() ? (
          <p className="sheet__warn" data-el="spray-nowallet">
            no wallet detected
          </p>
        ) : (
          <button
            className="cta"
            data-el="spray-go"
            data-testid="spray-go"
            disabled={busy || n === 0 || budgetEth <= 0}
            onClick={run}
          >
            {phase === "connecting"
              ? "connecting..."
              : phase === "running"
                ? `batching ${n}...`
                : phase === "done"
                  ? mode === "flash"
                    ? `spray again · flash ${n} x${boost}`
                    : mode === "donate"
                      ? `spray again · donate ${n}`
                      : `spray again · dump ${n}`
                  : account
                    ? mode === "flash"
                      ? `1-tx flash ${n} · spend ${budgetEth} eth`
                      : mode === "donate"
                        ? `1-tx donate ${n} · spend ${budgetEth} eth`
                        : `dump ${n} (1 approve each)`
                    : "connect & spray"}
          </button>
        )}
        <p className="sheet__fine" data-el="spray-fine">
          JackpotSprayBatch {SPRAY_BATCH.slice(0, 10)}... · failed legs skip · leftover ETH refunded
        </p>
      </div>
    </div>
  );
}
