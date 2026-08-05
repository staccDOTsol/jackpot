import { useEffect, useState, type MouseEvent } from "react";
import type { CurrencyBoard, GameKind, MiniGame } from "../lib/types";
import { fmtAmount, shortAddr } from "../lib/format";
import { logoFromCache, resolveLogo } from "../lib/logos";
import { Countdown } from "./Countdown";
import { zeroAddress } from "viem";

function GameCell({
  symbol,
  game,
  now,
  onPlay,
}: {
  symbol: string;
  game: MiniGame;
  now: number;
  onPlay: (kind: GameKind) => void;
}) {
  const open = game.deadline === 0;
  return (
    <button
      className={`gamecell gamecell--${game.kind}`}
      data-component="game-cell"
      data-kind={game.kind}
      onClick={() => onPlay(game.kind)}
      aria-label={`play ${game.kind} game for ${symbol}`}
    >
      <span className="gamecell__head" data-el="gamecell-head">
        <span className="gamecell__kind" data-el="gamecell-kind">
          {game.kind === "swap" ? "SWAP" : "DONATE"}
        </span>
        <Countdown deadline={game.deadline} now={now} />
      </span>

      {open ? (
        <span className="gamecell__empty" data-el="gamecell-empty">
          open — <em data-el="gamecell-empty-em">any size crowns you</em>
        </span>
      ) : (
        <span className="gamecell__record num" data-el="gamecell-record" key={game.highScore}>
          {fmtAmount(game.highScore)} <small data-el="gamecell-sym">{symbol}</small>
        </span>
      )}

      <span className="gamecell__meta" data-el="gamecell-meta">
        <span className="gamecell__leader" data-el="gamecell-leader">
          {open ? " " : `lead ${shortAddr(game.leader)}`}
        </span>
        {game.incumbent && (
          <span className="gamecell__stream" data-el="gamecell-stream">
            <i className="dot dot--live" data-el="live-dot" aria-hidden="true" />
            {shortAddr(game.incumbent)} earns
            {game.streamed > 0 && (
              <span className="gamecell__streamed num" data-el="gamecell-streamed">
                {" "}
                · {fmtAmount(game.streamed)} {symbol}
              </span>
            )}
          </span>
        )}
      </span>
    </button>
  );
}

export function BoardRow({
  board,
  now,
  onPlay,
  featured = false,
  onOpenMint,
}: {
  board: CurrencyBoard;
  now: number;
  onPlay: (currency: CurrencyBoard, kind: GameKind) => void;
  featured?: boolean;
  onOpenMint?: (currency: CurrencyBoard) => void;
}) {
  const [logo, setLogo] = useState<string | null>(() => logoFromCache(board.address));
  const [copied, setCopied] = useState(false);
  const isEth = board.address.toLowerCase() === zeroAddress;
  const ca = board.address;

  useEffect(() => {
    let cancelled = false;
    const cached = logoFromCache(board.address);
    if (cached) {
      setLogo(cached);
      return;
    }
    resolveLogo(board.address).then((url) => {
      if (!cancelled) setLogo(url);
    });
    return () => {
      cancelled = true;
    };
  }, [board.address]);

  async function copyCa(e: MouseEvent) {
    e.stopPropagation();
    try {
      await navigator.clipboard.writeText(ca);
      setCopied(true);
      window.setTimeout(() => setCopied(false), 1200);
    } catch {
      /* ignore */
    }
  }

  return (
    <article
      className={`boardrow${featured ? " boardrow--featured" : ""}`}
      data-component="board-row"
      data-currency={board.symbol}
      data-featured={featured ? "1" : "0"}
      id={`mint-${ca.toLowerCase()}`}
    >
      <header className="boardrow__head" data-el="boardrow-head">
        <div className="boardrow__titleblock" data-el="boardrow-titleblock">
          <h3 className="boardrow__symbol" data-el="boardrow-symbol">
            {logo ? (
              <img
                className="boardrow__logo"
                data-el="boardrow-logo"
                src={logo}
                alt=""
                width={22}
                height={22}
              />
            ) : (
              <span className="boardrow__logo boardrow__logo--ph" data-el="boardrow-logo-ph" aria-hidden="true">
                {board.symbol.slice(0, 1)}
              </span>
            )}
            {onOpenMint ? (
              <button
                type="button"
                className="boardrow__sym-btn"
                data-el="boardrow-sym-link"
                data-testid={`mint-link-${board.symbol}`}
                onClick={() => onOpenMint(board)}
              >
                {board.symbol}
              </button>
            ) : (
              board.symbol
            )}
            {featured && (
              <span className="boardrow__badge" data-el="boardrow-badge">
                flagship
              </span>
            )}
          </h3>
          <div className="boardrow__ca" data-el="boardrow-ca" data-component="mint-ca">
            <code className="boardrow__ca-val num" data-el="boardrow-ca-val" title={ca}>
              {isEth ? "native ETH" : shortAddr(ca)}
            </code>
            {!isEth && (
              <button
                type="button"
                className="boardrow__ca-copy"
                data-el="boardrow-ca-copy"
                data-testid={`copy-mint-${board.symbol}`}
                onClick={(e) => void copyCa(e)}
                aria-label={`copy ${board.symbol} contract address`}
              >
                {copied ? "copied" : "copy"}
              </button>
            )}
          </div>
        </div>
        <span className="boardrow__pools num" data-el="boardrow-pools">
          {board.pools.length} pools · rd {board.swap.round}/{board.donation.round}
        </span>
      </header>
      <div className="boardrow__games" data-el="boardrow-games">
        <GameCell symbol={board.symbol} game={board.swap} now={now} onPlay={(k) => onPlay(board, k)} />
        <GameCell symbol={board.symbol} game={board.donation} now={now} onPlay={(k) => onPlay(board, k)} />
      </div>
    </article>
  );
}
